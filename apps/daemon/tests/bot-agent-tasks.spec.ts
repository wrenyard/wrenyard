import type { ChannelMessage } from '@wrenyard/protocol/channel'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService, piArgs, type PiLaunchSpec, type PiRunResult } from '../lib/daemon/execution/pi-runtime-service.mts'
import { RunRegistry } from '../lib/daemon/execution/run-registry.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { MAX_RELAY_HOPS } from '../lib/daemon/services/bot-agents/group.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(), spawn: vi.fn(),
  execFile: vi.fn((_file, _args, _options, callback) => callback(null, 'S Mon Jan 1 00:00:00 2024', '')),
}))
vi.mock('node:os', async original => ({
  ...await original<typeof import('node:os')>(), getPriority: () => 0, setPriority: vi.fn(),
}))
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const model = 'fixture/bot'
const request = 'Find where export retries are configured.'
const acknowledgement = 'I will check the export settings and report back.'
const findings = 'Retry ceiling is 3 in settings.ts:12.'
const summary = 'Exports try again up to three times.'
const current = (spec: PiLaunchSpec) => spec.prompt.split('\nCurrent message: ').at(-1)!
const successful = { model, exitCode: 0, outputStarted: true, timedOut: false, cancelled: false, reasoningEffort: 'default' } satisfies PiRunResult
const ipc = { transport: 'ipc' }

let root: string, stateDir: string, checkout: string, channels: ChannelStore, rpc: RpcRouter, kernel: BotAgentKernel
let runtime: PiRuntimeService, readConfig: () => ReturnType<typeof normalizeWrenyardServiceConfig>
let background: Map<string, (outcome?: Partial<PiRunResult>) => void>, launches: PiLaunchSpec[]
let respond: (spec: PiLaunchSpec) => string | Promise<string>

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'bot-agent-tasks-'))
  stateDir = join(root, 'state', 'bots')
  checkout = join(root, 'checkout')
  const projects = join(root, 'projects', 'reports')
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  await mkdir(projects, { recursive: true })
  await mkdir(checkout)
  await writeFile(join(projects, 'reports.wyproj'), JSON.stringify({ name: 'reports', description: 'Export reports', hosts: { [hostname()]: checkout } }))
  await mkdir(join(root, 'bots'))
  await createBotDirectory(join(root, 'bots', 'helper'), { name: 'Helper', body: '' }, false, { agent: true })
  readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root }, models: { bots: { model } } }, { configDir: root })
  background = new Map()
  launches = []
  respond = async spec => {
    if (current(spec).startsWith('[wake:agent-task ')) return summary
    if (!current(spec).includes('Check retries')) return 'Yes, I can still chat.'
    await startTask(spec, { task: request, project: 'reports' })
    return acknowledgement
  }
  channels = new ChannelStore({ workspaceRoot: root, stateRoot: join(root, 'state') })
  rpc = new RpcRouter()
  registerChannelHandlers(rpc, channels)
  registerProjectHandlers(rpc, { workspaceRoot: root })
  await startKernel()
})

afterEach(async () => {
  await kernel?.stop()
  await runtime?.shutdown()
  Object.defineProperty(process, 'platform', platform)
  vi.useRealTimers()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

async function startKernel() {
  runtime = new PiRuntimeService({ readConfig, resolveExecutable: async () => join(root, 'pi') })
  // Control Pi completion at the process boundary. The tool bridge, RPC, queue, stores and posts all run normally.
  vi.spyOn(runtime, 'launch').mockImplementation(async (spec, options) => {
    launches.push(spec)
    const emit = (text: string) => options?.onEvent?.({ type: 'record', runId: spec.runId, attempt: 0,
      record: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } } })
    const result = spec.owner?.kind === 'bot-task' ? new Promise<PiRunResult>(resolve => {
      options?.onEvent?.({ type: 'record', runId: spec.runId, attempt: 0, record: { type: 'session', id: spec.resumeSessionId ?? sessionId } })
      background.set(spec.runId, (outcome = {}) => {
        if (!outcome.exitCode && !outcome.cancelled && !outcome.timedOut) emit(findings)
        resolve({ ...successful, ...outcome })
      })
    }) : Promise.resolve(respond(spec)).then(text => { emit(text); return successful })
    return { runId: spec.runId, pid: 0, model, subscribe: () => () => {}, wait: () => result,
      kill: async cancelReason => { background.get(spec.runId)?.({ cancelled: true, cancelReason }) } }
  })
  vi.spyOn(runtime, 'cancel').mockImplementation(async (id, cancelReason) => { background.get(id)?.({ cancelled: true, cancelReason }) })
  vi.spyOn(runtime, 'interrupt').mockImplementation(async id => { background.get(id)?.({ cancelled: true, cancelReason: 'shutdown' }) })
  kernel = createBotAgentKernel({ workspaceRoot: root, stateDir, workspaceBotsDir: join(root, 'bots'),
    deviceBotsDir: join(root, 'device'), channels, rpc, piRuntime: runtime, nodeId: 'local-node', log: () => {} })
  await kernel.reconcileProjectBots(new Set(['reports']), new Set())
  registerAgentHandlers(rpc, { kernel })
  await kernel.start()
}

async function call(spec: PiLaunchSpec, name: string, args: object, id = name) {
  const result = await fetch(spec.env!.WRENYARD_BOT_TOOL_URL, {
    method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id, name, arguments: JSON.stringify(args) }),
  })
  return { status: result.status, text: await result.text() }
}

async function startTask(spec: PiLaunchSpec, args = { task: request, project: 'reports' }) {
  expect(await call(spec, 'load_tools', { groups: ['agent'] })).toEqual({ status: 200, text: '{"tools":["agent"]}' })
  const response = await call(spec, 'agent', { op: 'start', ...args })
  expect(response.status).toBe(200)
  const task = JSON.parse(response.text) as { taskId: string; nodeId: string }
  expect(task).toEqual({ taskId: expect.stringMatching(/^task-/), nodeId: 'local-node' })
  return task.taskId
}

async function openThread(channelId?: string) {
  channelId ??= (await channels.createChannel({ name: 'Export planning', ownerBotId: 'helper' })).id
  const parent = await channels.postMessage({ channelId, text: 'Exports', authorKind: 'system', authorId: 'system' })
  const threadRootId = parent.id
  return {
    channelId,
    send: (text: string) => rpc.invoke('channel.thread.reply', { channelId, threadRootId, text, authorKind: 'user', authorId: 'local' }),
    replies: async () => (await rpc.invoke('channel.thread.list', { channelId, threadRootId }) as { replies: ChannelMessage[] }).replies
      .filter(message => message.authorKind === 'bot').map(message => message.text),
  }
}

const state = async () => JSON.parse(await readFile(join(stateDir, 'kernel.json'), 'utf8'))
const taskRuns = () => launches.filter(spec => spec.owner?.kind === 'bot-task')
const poll = { interval: 10, timeout: 2_000 }

// Independent Bot Harness, section 13.4 D.
it('acknowledges a project thread task, accepts a follow-up and posts one Bot summary to that thread', async () => {
  await kernel.updatePermission({ id: 'reports-bot', permission: 'agent', enabled: true })
  await channels.reconcileProjectChannels(['reports'])
  const thread = await openThread((await channels.getChannelByRootProject('reports'))!.id)
  await thread.send('Check retries')
  await expect.poll(thread.replies, poll).toEqual([acknowledgement])
  await expect.poll(() => background.size, poll).toBe(1)
  await thread.send('Can we still chat?')
  await expect.poll(thread.replies, poll).toEqual([acknowledgement, 'Yes, I can still chat.'])
  const task = taskRuns()[0]
  expect(launches.find(spec => current(spec).includes('Can we still chat?'))?.prompt).toContain('Pending background tasks: ')
  expect(task).toMatchObject({ cwd: checkout, role: 'bots', prompt: request, systemPrompt: expect.stringContaining('Do not modify repositories, tickets or messages') })
  expect(task).not.toHaveProperty('bot')
  expect(task).not.toHaveProperty('env')
  const args = piArgs({ ...task, model, reasoningEffort: 'default' })
  expect(args).toEqual(expect.arrayContaining(['--no-extensions', '--no-mcp', '--no-context-files', '--no-skills']))
  for (const flag of ['--continue', '--session', '--extension', '--tools']) expect(args).not.toContain(flag)
  background.get(task.runId)!()
  await expect.poll(thread.replies, poll).toEqual([acknowledgement, 'Yes, I can still chat.', summary])
  expect((await channels.listMessages({ channelId: thread.channelId })).messages.map(message => message.text)).toEqual(['Exports'])
  expect(launches.find(spec => current(spec).startsWith('[wake:agent-task '))?.prompt).toContain(findings)
  expect(taskRuns()).toHaveLength(1)
})

it('supplements the thread once after shutdown between storing the result and queueing delivery', async () => {
  const thread = await openThread()
  await thread.send('Check retries')
  await expect.poll(thread.replies, poll).toEqual([acknowledgement])
  await expect.poll(() => background.size, poll).toBe(1)
  const id = taskRuns()[0].runId
  const completed = vi.spyOn(runtime, 'acknowledge').mockImplementation(async (_workspace, runId) => {
    if (runId === id) void kernel.stop()
  })
  background.get(id)!()
  await expect.poll(async () => (await state()).tasks[id]?.status, poll).toBe('completed')
  await expect.poll(() => completed.mock.calls.some(([, runId]) => runId === id), poll).toBe(true)
  await kernel.stop()
  completed.mockRestore()
  expect((await state()).bots.helper.queue).toEqual([])
  expect((await state()).tasks[id]).not.toHaveProperty('delivered')
  expect(await thread.replies()).toEqual([acknowledgement])
  await startKernel()
  await expect.poll(thread.replies, poll).toEqual([acknowledgement, summary])
  await kernel.stop()
  await startKernel()
  expect((await state()).tasks[id]).toMatchObject({ delivered: true })
  expect(await thread.replies()).toEqual([acknowledgement, summary])
  expect(taskRuns()).toHaveLength(1)
})

it.each([
  ['failed', { exitCode: 1, error: 'Export settings are inaccessible.' }, 'Export settings are inaccessible.'],
  ['timed_out', { exitCode: 1, timedOut: true }, '后台任务已超时。'],
  ['cancelled', { exitCode: 1, cancelled: true }, '后台任务已取消。'],
] as const)('explains a %s task in the original conversation', async (status, result, reason) => {
  const thread = await openThread()
  let id = ''
  respond = async spec => {
    if (current(spec).startsWith('[wake:agent-task ')) {
      expect(current(spec)).toContain(`${status}]\n${reason}`)
      return `Result: ${reason}`
    }
    if (current(spec).includes('Cancel from another thread')) {
      await call(spec, 'load_tools', { groups: ['agent'] })
      expect(await call(spec, 'agent', { op: 'list' })).toEqual({ status: 200, text: '[]' })
      const denied = await call(spec, 'agent', { op: 'cancel', taskId: id }, 'cancel')
      expect(denied).toEqual({ status: 400, text: 'No such task in this conversation.' })
      return denied.text
    }
    if (current(spec).includes('Cancel the task')) {
      await call(spec, 'load_tools', { groups: ['agent'] })
      expect(await call(spec, 'agent', { op: 'list' }, 'list')).toMatchObject({ status: 200, text: expect.stringContaining(id) })
      expect(await call(spec, 'agent', { op: 'cancel', taskId: id })).toEqual({ status: 200, text: '{"cancelled":true}' })
      return 'Cancellation requested.'
    }
    id = await startTask(spec)
    return acknowledgement
  }
  await thread.send('Check retries')
  await expect.poll(thread.replies, poll).toEqual([acknowledgement])
  await expect.poll(() => background.size, poll).toBe(1)
  const expected = [acknowledgement]
  if (status === 'cancelled') {
    const other = await openThread(thread.channelId)
    await other.send('Cancel from another thread')
    await expect.poll(other.replies, poll).toEqual(['No such task in this conversation.'])
    // The origin remains the only place where the task's cancel and result belong.
    await thread.send('Cancel the task')
    expected.push('Cancellation requested.')
  } else background.get(id)!(result)
  await expect.poll(thread.replies, poll).toEqual([...expected, `Result: ${reason}`])
  await kernel.stop()
  await startKernel()
  expect(taskRuns()).toHaveLength(1)
})

// Background task durable resume. Reproduce the files left by Pi and the daemon at each stop boundary.
const resultWakes = () => launches.map(current).filter(text => text.startsWith('[wake:agent-task '))
const sessionId = 'investigation'
const started_at = '2026-01-01T00:00:00.000Z'
async function saveSession(spec: PiLaunchSpec) {
  const dir = spec.sessionDirectory!
  const file = join(dir, `session_${sessionId}.jsonl`)
  await mkdir(dir, { recursive: true })
  await writeFile(file, [
    { type: 'session', version: 3, id: sessionId, cwd: spec.cwd },
    { type: 'message', id: 'a', parentId: null, message: { role: 'assistant', timestamp: Date.parse(started_at) + 1000,
      stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'read-config', name: 'read' }] } },
  ].map(entry => JSON.stringify(entry)).join('\n') + '\n{"type":')
  return file
}

async function interruptedRun(spec: PiLaunchSpec, shutdown: boolean) {
  const file = await saveSession(spec)
  const dir = spec.sessionDirectory!
  if (shutdown) await writeFile(spec.resultFilePath, JSON.stringify({ exit_code: 137, cancelled: true, cancel_reason: 'shutdown',
    timed_out: false, error: 'pi was killed by SIGKILL', started_at, finished_at: '2026-01-01T00:00:02.000Z' }))
  await new RunRegistry().write(root, { run_id: spec.runId, owner: spec.owner!, daemon: { pid: 2147483647, started_at: '' },
    pgid: null, cwd: spec.cwd, session: { dir, id: sessionId }, started_at, state: shutdown ? 'interrupted' : 'running', result_file: spec.resultFilePath })
  return file
}

it.each(['before', 'after'])('AGT_D1a repairs a crash %s saving the session ID and delivers only the final result to the original thread', async timing => {
  const thread = await openThread()
  await thread.send('Check retries')
  await expect.poll(thread.replies, poll).toEqual([acknowledgement])
  await expect.poll(taskRuns, poll).toHaveLength(1)
  const original = taskRuns()[0]
  const id = original.runId
  await expect.poll(async () => (await state()).tasks[id]?.piSessionId, poll).toBe(sessionId)
  await kernel.stop()
  const file = await interruptedRun(original, false)
  if (timing === 'before') {
    const saved = await state()
    delete saved.tasks[id].piSessionId
    await writeFile(join(stateDir, 'kernel.json'), JSON.stringify(saved))
    const record = (await runtime.runRecord(root, id))!
    delete record.session.id
    await new RunRegistry().write(root, record)
  }
  await startKernel()
  await expect.poll(taskRuns, poll).toHaveLength(2)
  const resumed = taskRuns()[1]
  expect(resumed).toMatchObject({ runId: id, resumeSessionId: sessionId, sessionDirectory: original.sessionDirectory,
    cwd: checkout, prompt: request, repairMode: 'session', timeoutMs: original.timeoutMs! - 1000 })
  expect(piArgs({ ...resumed, model, reasoningEffort: 'default' })).toEqual(expect.arrayContaining(['--session', sessionId]))
  expect(JSON.parse((await readFile(file, 'utf8')).trim().split('\n').at(-1)!)).toMatchObject({
    wrenyardRepair: id, parentId: 'a', message: { role: 'toolResult', toolCallId: 'read-config' },
  })
  expect((await state()).tasks).toEqual({ [id]: expect.objectContaining({ status: 'running', piSessionId: sessionId }) })
  expect(resultWakes()).toEqual([])
  background.get(id)!()
  await expect.poll(thread.replies, poll).toEqual([acknowledgement, summary])
  await kernel.stop()
  await startKernel()
  expect(resultWakes()).toEqual([`[wake:agent-task ${id} completed]\n${findings}`])
  expect(await thread.replies()).toEqual([acknowledgement, summary])
  expect(taskRuns()).toHaveLength(2)
})

// Let the real runtime register and terminate the investigation. Only the OS child is simulated.
function taskProcess() {
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
  const scripted = vi.mocked(runtime.launch).getMockImplementation()!
  vi.mocked(runtime.cancel).mockRestore()
  vi.mocked(runtime.interrupt).mockRestore()
  vi.mocked(runtime.launch).mockImplementation((spec, options) => {
    if (spec.owner?.kind !== 'bot-task') return scripted(spec, options)
    launches.push(spec)
    return PiRuntimeService.prototype.launch.call(runtime, spec, options)
  })
  const pid = 2_147_480_000
  let child: EventEmitter
  vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (target === -pid && signal === 'SIGKILL') child.emit('close', null, signal)
    return true
  })
  vi.mocked(spawn).mockImplementation(() => {
    const proc = Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null,
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
    child = proc
    queueMicrotask(() => proc.emit('spawn'))
    proc.stdin.once('finish', () => {
      proc.stdout.write(JSON.stringify({ type: 'session', id: sessionId }) + '\n')
      background.set(taskRuns().at(-1)!.runId, () => {
        proc.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: findings } }) + '\n')
        proc.emit('close', 0, null)
      })
    })
    return proc as unknown as ReturnType<typeof spawn>
  })
}

it.each(['drain and restart', 'drain and resume', 'service stop', 'signal shutdown'])('AGT_D1b resumes a private investigation after %s and sends one final reply', async mode => {
  vi.setSystemTime(new Date(started_at))
  taskProcess()
  const router = new TicketRouterService(root, readConfig, await fixedBudget(), runtime)
  router.backgroundTasks = kernel.backgroundTasks
  await rpc.invoke('agent.wake', { id: 'helper', text: 'Check retries' }, ipc)
  const events = async () => (await kernel.events('helper', 0)).events
  await expect.poll(async () => (await events()).at(-1)?.type, poll).toBe('turn.finished')
  await expect.poll(() => background.size, poll).toBe(1)
  const original = taskRuns()[0]
  await saveSession(original)
  vi.setSystemTime(Date.now() + 2000)
  if (mode.startsWith('drain')) await router.operations['router.drain']({})
  else if (mode === 'service stop') await kernel.stop()
  else await runtime.shutdown()
  expect(await runtime.runRecord(root, original.runId)).toMatchObject({ state: 'interrupted', session: { id: sessionId } })
  expect((await state()).tasks[original.runId].status).toBe('running')
  background.clear()
  vi.setSystemTime(Date.now() + original.timeoutMs! * 2)
  if (mode === 'drain and resume') await router.operations['router.resume']({})
  else {
    await kernel.stop()
    await startKernel()
  }
  await expect.poll(() => background.size, poll).toBe(1)
  expect(taskRuns()).toHaveLength(2)
  expect(taskRuns()[1]).toMatchObject({ runId: original.runId, resumeSessionId: sessionId, timeoutMs: original.timeoutMs! - 2000 })
  background.get(original.runId)!()
  await expect.poll(async () => (await events()).filter(event => event.type === 'reply.sent').map(event => event.text), poll)
    .toEqual([acknowledgement, summary])
  expect(await runtime.runRecord(root, original.runId)).toBeUndefined()
  expect(resultWakes()).toEqual([`[wake:agent-task ${original.runId} completed]\n${findings}`])
  await router.stop()
})

it('AGT_D1c keeps one pending task across two shutdowns and falls back when the session is missing', async () => {
  const thread = await openThread()
  await thread.send('Check retries')
  await expect.poll(thread.replies, poll).toEqual([acknowledgement])
  await expect.poll(taskRuns, poll).toHaveLength(1)
  const original = taskRuns()[0]
  const id = original.runId
  await interruptedRun(original, true)
  await kernel.stop()
  await startKernel()
  await expect.poll(taskRuns, poll).toHaveLength(2)
  const file = await interruptedRun(taskRuns()[1], true)
  await kernel.stop()
  await rm(file)
  await startKernel()
  await expect.poll(taskRuns, poll).toHaveLength(3)
  expect(taskRuns()[2]).toMatchObject({ runId: id, cwd: checkout, prompt: request, timeoutMs: original.timeoutMs! - 4000 })
  expect(taskRuns()[2].resumeSessionId).toBeUndefined()
  const previous = respond
  respond = async spec => {
    if (current(spec).includes('Still checking?')) {
      await call(spec, 'load_tools', { groups: ['agent'] })
      const list = JSON.parse((await call(spec, 'agent', { op: 'list' })).text)
      expect(list).toEqual([expect.objectContaining({ taskId: id, status: 'running' })])
    }
    return previous(spec)
  }
  await thread.send('Still checking?')
  await expect.poll(thread.replies, poll).toEqual([acknowledgement, 'Yes, I can still chat.'])
  const pending = launches.at(-1)!.prompt.split('Pending background tasks: ')[1].split('\n')[0]
  expect(JSON.parse(pending)).toEqual([expect.objectContaining({ taskId: id, status: 'running' })])
  background.get(id)!()
  await expect.poll(thread.replies, poll).toEqual([acknowledgement, 'Yes, I can still chat.', summary])
  expect(resultWakes()).toEqual([`[wake:agent-task ${id} completed]\n${findings}`])
})

it('restarts a remote investigation once on session refusal and preserves a real failure', async () => {
  const taskId = `task-${'a'.repeat(32)}`
  const caller = { nodeId: 'peer' }
  await kernel.remoteTasks.start({ taskId, task: request }, caller)
  await expect.poll(taskRuns, poll).toHaveLength(1)
  const original = taskRuns()[0]
  await interruptedRun(original, true)
  await kernel.stop()
  await startKernel()
  await expect.poll(taskRuns, poll).toHaveLength(2)
  expect(taskRuns()[1].resumeSessionId).toBe(sessionId)
  background.get(original.runId)!({ exitCode: 1, outputStarted: false, error: 'Cannot open session' })
  await expect.poll(taskRuns, poll).toHaveLength(3)
  expect(taskRuns()[2].resumeSessionId).toBeUndefined()
  expect(await kernel.remoteTasks.status({ taskId }, caller)).toMatchObject({ taskId, status: 'running' })
  background.get(original.runId)!({ exitCode: 1, outputStarted: false, error: 'Provider unavailable' })
  await expect.poll(() => kernel.remoteTasks.status({ taskId }, caller), poll).toMatchObject({ taskId, status: 'failed', conclusion: 'Provider unavailable' })
  expect(resultWakes()).toEqual([])
})

it.each([10000, 0])('AGT_D1c uses only the remaining %i ms after eight interruptions', async remainingMs => {
  await kernel.stop()
  const id = `task-${'b'.repeat(32)}`
  const saved = await state()
  saved.tasks[id] = { id, task: request, wakeId: 'original', nodeId: 'local-node', cwd: checkout, botId: 'helper', status: 'running', resumeCount: 8, remainingMs }
  await writeFile(join(stateDir, 'kernel.json'), JSON.stringify(saved))
  await startKernel()
  if (remainingMs) {
    await expect.poll(taskRuns, poll).toHaveLength(1)
    expect(taskRuns()[0]).toMatchObject({ runId: id, timeoutMs: remainingMs, prompt: request })
    background.get(id)!()
  }
  await expect.poll(async () => (await state()).tasks[id]?.delivered, poll).toBe(true)
  expect(resultWakes()).toEqual([remainingMs ? `[wake:agent-task ${id} completed]\n${findings}` : `[wake:agent-task ${id} timed_out]\n后台任务已超时。`])
  expect(taskRuns()).toHaveLength(remainingMs ? 1 : 0)
})

it('rechecks the current grant on tool calls and hides agent for the next turn', async () => {
  const thread = await openThread()
  respond = async spec => {
    if (!spec.bot?.tools.includes('agent')) {
      expect(spec.bot?.system).toContain('Background agent permission is disabled.')
      return 'Background agent permission is disabled.'
    }
    expect((await call(spec, 'load_tools', { groups: ['agent'] })).status).toBe(200)
    await kernel.updatePermission({ id: 'helper', permission: 'agent', enabled: false })
    const denied = await call(spec, 'agent', { op: 'start', task: request })
    expect(denied).toEqual({ status: 400, text: 'Permission disabled: agent' })
    return denied.text
  }
  await thread.send('Check retries')
  await expect.poll(thread.replies, poll).toEqual(['Permission disabled: agent'])
  await thread.send('Try checking again')
  await expect.poll(thread.replies, poll).toEqual(['Permission disabled: agent', 'Background agent permission is disabled.'])
  expect(taskRuns()).toHaveLength(0)
})

it('stops a chain of agent results from delegating again at the relay limit', async () => {
  const thread = await openThread()
  respond = async spec => {
    await call(spec, 'load_tools', { groups: ['agent'] })
    const response = await call(spec, 'agent', { op: 'start', task: request })
    return response.status === 200 ? 'Checking the next detail.' : response.text
  }
  await thread.send('Check retries')
  for (let hop = 0; hop < MAX_RELAY_HOPS; hop++) {
    await expect.poll(() => background.size, poll).toBe(hop + 1)
    background.get(taskRuns()[hop].runId)!()
  }
  await expect.poll(async () => (await thread.replies()).at(-1), poll).toBe('The background task chain has reached its limit.')
  expect(taskRuns()).toHaveLength(MAX_RELAY_HOPS)
})
