import type { ChannelMessage } from '@wrenyard/protocol/channel'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor, type AgentRunOutcome, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { buildPiArgs } from '../lib/daemon/execution/drivers/pi/pi-args.mts'
import { RunRegistry } from '../lib/daemon/execution/run-registry.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { escalationEvent } from '../lib/core/ticket/event-bus.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { MAX_RELAY_HOPS } from '../lib/daemon/services/bot-agents/group.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { messageScope, messageTrigger } from '../lib/daemon/services/bot-agents/message-trigger.mts'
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
const current = (spec: AgentRunSpec) => spec.prompt.split('\nCurrent message: ').at(-1)!
const successful = { status: 'completed', finalText: '', model, exitCode: 0, outputStarted: true, timedOut: false, cancelled: false, reasoningEffort: 'default' } satisfies AgentRunOutcome
const ipc = { transport: 'ipc' }

let root: string, stateDir: string, checkout: string, channels: ChannelStore, rpc: RpcRouter, kernel: BotAgentKernel
let runtime: AgentExecutor, readConfig: () => ReturnType<typeof normalizeWrenyardServiceConfig>
let background: Map<string, (outcome?: Partial<AgentRunOutcome>) => void>, launches: AgentRunSpec[]
let logs: { level: 'info' | 'warn' | 'error'; message: string }[]
let ticketMessages: { key: string; text: string; author: string }[]
let respond: (spec: AgentRunSpec) => string | Promise<string>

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
  logs = []
  ticketMessages = []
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
  runtime = new AgentExecutor({ readConfig, resolveExecutable: async () => join(root, 'pi') })
  // Control Pi completion at the process boundary. The tool bridge, RPC, queue, stores and posts all run normally.
  vi.spyOn(runtime, 'run').mockImplementation(async (spec, options) => {
    launches.push(spec)
    const emit = (text: string) => options?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: text })
    const result = spec.meta.owner?.kind === 'bot-task' ? new Promise<AgentRunOutcome>(resolve => {
      options?.onEvent?.({ type: 'run.started', runId: spec.meta.runId, attempt: 0, ts: Date.now(), sessionHandle: spec.sessionHandle ?? sessionId })
      background.set(spec.meta.runId, (outcome = {}) => {
        const ok = !outcome.exitCode && !outcome.cancelled && !outcome.timedOut
        if (ok) emit(findings)
        resolve({ ...successful, status: outcome.cancelled ? 'cancelled' : outcome.timedOut ? 'timed_out' : outcome.exitCode ? 'failed' : 'completed', finalText: ok ? findings : '', sessionHandle: spec.sessionHandle ?? sessionId, ...outcome })
      })
    }) : Promise.resolve(respond(spec)).then(text => { emit(text); return { ...successful, finalText: text } })
    return { runId: spec.meta.runId, pid: 0, model, subscribe: () => () => {}, result,
      cancel: async cancelReason => { background.get(spec.meta.runId)?.({ cancelled: true, cancelReason }) } }
  })
  vi.spyOn(runtime, 'cancel').mockImplementation(async (id, cancelReason) => { background.get(id)?.({ cancelled: true, cancelReason }) })
  vi.spyOn(runtime, 'interrupt').mockImplementation(async id => { background.get(id)?.({ cancelled: true, cancelReason: 'shutdown' }) })
  kernel = createBotAgentKernel({ workspaceRoot: root, stateDir, workspaceBotsDir: join(root, 'bots'),
    deviceBotsDir: join(root, 'device'), channels, rpc, piRuntime: runtime, readConfig, nodeId: 'local-node',
    deliverTicketMessage: (ticket, trigger, author) => { ticketMessages.push({ key: ticket.key, text: trigger.text, author }) },
    log: (level, message) => { logs.push({ level, message }) } })
  await kernel.reconcileProjectBots(new Set(['reports']), new Set())
  registerAgentHandlers(rpc, { kernel })
  await kernel.start()
}

async function call(spec: AgentRunSpec, name: string, args: object, id = name) {
  const result = await fetch(spec.env!.WRENYARD_BOT_TOOL_URL, {
    method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id, name, arguments: JSON.stringify(args) }),
  })
  return { status: result.status, text: await result.text() }
}

async function startTask(spec: AgentRunSpec, args = { task: request, project: 'reports' }) {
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
const taskRuns = () => launches.filter(spec => spec.meta.owner?.kind === 'bot-task')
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
  expect(task).toMatchObject({ cwd: checkout, prompt: request, systemPrompt: expect.stringContaining('Do not modify repositories, tickets or messages') })
  expect(task).not.toHaveProperty('role')
  expect(task.tools?.customTools).toBeUndefined()
  expect(task.env).toBeUndefined()
  const args = buildPiArgs({ spec: task, candidate: { model, reasoningEffort: 'default' }, prompt: task.prompt, systemPrompt: task.systemPrompt, sessionDir: task.session?.storageDir })
  expect(args).toEqual(expect.arrayContaining(['--no-extensions', '--no-mcp', '--no-context-files', '--no-skills']))
  for (const flag of ['--continue', '--session', '--extension', '--tools']) expect(args).not.toContain(flag)
  background.get(task.meta.runId)!()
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
  const id = taskRuns()[0].meta.runId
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
async function saveSession(spec: AgentRunSpec) {
  const dir = spec.session?.storageMode === 'direct' ? spec.session.storageDir! : join(spec.session!.storageDir!, 'pi')
  const file = join(dir, `session_${sessionId}.jsonl`)
  await mkdir(dir, { recursive: true })
  await writeFile(file, [
    { type: 'session', version: 3, id: sessionId, cwd: spec.cwd },
    { type: 'message', id: 'a', parentId: null, message: { role: 'assistant', timestamp: Date.parse(started_at) + 1000,
      stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'read-config', name: 'read' }] } },
  ].map(entry => JSON.stringify(entry)).join('\n') + '\n{"type":')
  return file
}

async function interruptedRun(spec: AgentRunSpec, shutdown: boolean) {
  const file = await saveSession(spec)
  const dir = spec.session?.storageMode === 'direct' ? spec.session.storageDir! : join(spec.session!.storageDir!, 'pi')
  if (shutdown) await writeFile(spec.meta.resultFilePath!, JSON.stringify({ exit_code: 137, cancelled: true, cancel_reason: 'shutdown',
    timed_out: false, error: 'pi was killed by SIGKILL', started_at, finished_at: '2026-01-01T00:00:02.000Z' }))
  await new RunRegistry().write(root, { run_id: spec.meta.runId, owner: spec.meta.owner as never, daemon: { pid: 2147483647, started_at: '' },
    pgid: null, cwd: spec.cwd, session: { dir, id: sessionId }, started_at, state: shutdown ? 'interrupted' : 'running', result_file: spec.meta.resultFilePath! })
  return file
}

it.each(['before', 'after'])('AGT_D1a repairs a crash %s saving the session ID and delivers only the final result to the original thread', async timing => {
  const thread = await openThread()
  await thread.send('Check retries')
  await expect.poll(thread.replies, poll).toEqual([acknowledgement])
  await expect.poll(taskRuns, poll).toHaveLength(1)
  const original = taskRuns()[0]
  const id = original.meta.runId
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
  expect(resumed).toMatchObject({ meta: { runId: id }, sessionHandle: sessionId, session: { storageDir: original.session?.storageDir, repairMode: 'session' },
    cwd: checkout, prompt: request, timeoutMs: original.timeoutMs! - 1000 })
  expect(buildPiArgs({ spec: resumed, candidate: { model, reasoningEffort: 'default' }, prompt: resumed.prompt, sessionDir: resumed.session?.storageDir, resumeHandle: resumed.sessionHandle })).toEqual(expect.arrayContaining(['--session', sessionId]))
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
  const scripted = vi.mocked(runtime.run).getMockImplementation()!
  vi.mocked(runtime.cancel).mockRestore()
  vi.mocked(runtime.interrupt).mockRestore()
  vi.mocked(runtime.run).mockImplementation((spec, options) => {
    if (spec.meta.owner?.kind !== 'bot-task') return scripted(spec, options)
    launches.push(spec)
    return AgentExecutor.prototype.run.call(runtime, spec, options)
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
      background.set(taskRuns().at(-1)!.meta.runId, () => {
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
  expect(await runtime.runRecord(root, original.meta.runId)).toMatchObject({ state: 'interrupted', session: { id: sessionId } })
  expect((await state()).tasks[original.meta.runId].status).toBe('running')
  background.clear()
  vi.setSystemTime(Date.now() + original.timeoutMs! * 2)
  if (mode === 'drain and resume') await router.operations['router.resume']({})
  else {
    await kernel.stop()
    await startKernel()
  }
  await expect.poll(() => background.size, poll).toBe(1)
  expect(taskRuns()).toHaveLength(2)
  expect(taskRuns()[1]).toMatchObject({ meta: { runId: original.meta.runId }, sessionHandle: sessionId, timeoutMs: original.timeoutMs! - 2000 })
  background.get(original.meta.runId)!()
  await expect.poll(async () => (await events()).filter(event => event.type === 'reply.sent').map(event => event.text), poll)
    .toEqual([acknowledgement, summary])
  expect(await runtime.runRecord(root, original.meta.runId)).toBeUndefined()
  expect(resultWakes()).toEqual([`[wake:agent-task ${original.meta.runId} completed]\n${findings}`])
  await router.stop()
})

it('AGT_D1c keeps one pending task across two shutdowns and falls back when the session is missing', async () => {
  const thread = await openThread()
  await thread.send('Check retries')
  await expect.poll(thread.replies, poll).toEqual([acknowledgement])
  await expect.poll(taskRuns, poll).toHaveLength(1)
  const original = taskRuns()[0]
  const id = original.meta.runId
  await interruptedRun(original, true)
  await kernel.stop()
  await startKernel()
  await expect.poll(taskRuns, poll).toHaveLength(2)
  const file = await interruptedRun(taskRuns()[1], true)
  await kernel.stop()
  await rm(file)
  await startKernel()
  await expect.poll(taskRuns, poll).toHaveLength(3)
  expect(taskRuns()[2]).toMatchObject({ meta: { runId: id }, cwd: checkout, prompt: request, timeoutMs: original.timeoutMs! - 4000 })
  expect(taskRuns()[2].sessionHandle).toBeUndefined()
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
  expect(taskRuns()[1].sessionHandle).toBe(sessionId)
  background.get(original.meta.runId)!({ exitCode: 1, outputStarted: false, error: 'Cannot open session' })
  await expect.poll(taskRuns, poll).toHaveLength(3)
  expect(taskRuns()[2].sessionHandle).toBeUndefined()
  expect(await kernel.remoteTasks.status({ taskId }, caller)).toMatchObject({ taskId, status: 'running' })
  background.get(original.meta.runId)!({ exitCode: 1, outputStarted: false, error: 'Provider unavailable' })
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
    expect(taskRuns()[0]).toMatchObject({ meta: { runId: id }, timeoutMs: remainingMs, prompt: request })
    background.get(id)!()
  }
  await expect.poll(async () => (await state()).tasks[id]?.delivered, poll).toBe(true)
  expect(resultWakes()).toEqual([remainingMs ? `[wake:agent-task ${id} completed]\n${findings}` : `[wake:agent-task ${id} timed_out]\n后台任务已超时。`])
  expect(taskRuns()).toHaveLength(remainingMs ? 1 : 0)
})

it('rechecks the current grant on tool calls and hides agent for the next turn', async () => {
  const thread = await openThread()
  respond = async spec => {
    if (!spec.tools?.customTools?.some(tool => tool.name === 'agent')) {
      expect(spec.systemPrompt).toContain('Background agent permission is disabled.')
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
    background.get(taskRuns()[hop].meta.runId)!()
  }
  await expect.poll(async () => (await thread.replies()).at(-1), poll).toBe('The background task chain has reached its limit.')
  expect(taskRuns()).toHaveLength(MAX_RELAY_HOPS)
})

it('wakes a project bot without DM when a background task started from a bot-message private report completes', async () => {
  await kernel.updatePermission({ id: 'reports-bot', permission: 'agent', enabled: true })
  await kernel.updatePermission({ id: 'reports-bot', permission: 'message', enabled: true })
  await channels.reconcileProjectChannels(['reports'])
  const projectChannel = (await channels.getChannelByRootProject('reports'))!
  const ticket = TicketBoard.run(root, false, board => {
    const created = board.create({ project: 'reports', title: 'Investigate export retry cap' })
    board.move(created.key, 'in_progress', 'local')
    return created
  })

  const callbackPrompts: string[] = []
  respond = async spec => {
    const prompt = current(spec)
    if (prompt.startsWith('[wake:agent-task ')) {
      callbackPrompts.push(prompt)
      await call(spec, 'message', { text: `Verified ${ticket.key}: ${summary}` }, 'post-update')
      return 'Private conclusion stays internal.'
    }
    await startTask(spec, { task: request, project: 'reports' })
    return acknowledgement
  }

  const sender = { kind: 'ticket' as const, key: ticket.key }
  await kernel.deliverMessage(
    sender,
    messageTrigger(
      { to: '@reports-bot', text: 'Check retries before ruling on this ticket.' },
      messageScope({ ...sender, root: 'reports' }),
      { runId: 'ticket-report', callId: 'report-1' },
    ),
  )

  await expect.poll(() => background.size, poll).toBe(1)
  const taskId = taskRuns()[0].meta.runId
  expect((await state()).tasks[taskId]).toMatchObject({
    botId: 'reports-bot',
    privateEscalation: true,
    subjects: [ticket.key],
  })
  expect((await state()).tasks[taskId].channel).toBeUndefined()

  background.get(taskId)!()
  await expect.poll(async () => (await state()).tasks[taskId]?.delivered, poll).toBe(true)
  await expect.poll(async () => (await state()).bots['reports-bot']?.queue ?? [], poll).toEqual([])

  expect(callbackPrompts).toEqual([`[wake:agent-task ${taskId} completed]\n${findings}`])
  const callbackSpec = launches.find(spec => current(spec).startsWith('[wake:agent-task '))
  expect(callbackSpec?.meta.labels).toMatchObject({ ticketKey: ticket.key })
  expect(callbackSpec?.retentionTicketKeys).toEqual([ticket.key])
  expect((await channels.listMessages({ channelId: projectChannel.id })).messages.map(m => m.text)).toEqual([
    `Verified ${ticket.key}: ${summary}`,
  ])
  expect(logs.filter(entry => entry.level === 'error')).toEqual([])
})

it('wakes a project bot without DM when a background task started from a ticket-trigger escalation completes across restart', async () => {
  await kernel.updatePermission({ id: 'reports-bot', permission: 'agent', enabled: true })
  await channels.reconcileProjectChannels(['reports'])
  const projectChannel = (await channels.getChannelByRootProject('reports'))!
  const ticket = TicketBoard.run(root, false, board => {
    const created = board.create({ project: 'reports', title: 'Resolve blocked export job' })
    board.move(created.key, 'in_progress', 'local')
    return board.environmentBlocked(created.key, 'Check retries in checkout')
  })

  const callbackPrompts: string[] = []
  respond = async spec => {
    const prompt = current(spec)
    if (prompt.startsWith('[wake:agent-task ')) {
      callbackPrompts.push(prompt)
      return 'Escalation follow-up complete.'
    }
    await startTask(spec, { task: request, project: 'reports' })
    return acknowledgement
  }

  expect(await kernel.wakeEscalation(projectChannel, escalationEvent(ticket))).toBe(true)
  await expect.poll(() => background.size, poll).toBe(1)
  const taskId = taskRuns()[0].meta.runId
  expect((await state()).tasks[taskId]).toMatchObject({
    botId: 'reports-bot',
    privateEscalation: true,
    subjects: [ticket.key],
  })

  // Restart between persisting task completion and delivering the callback wake.
  const ackSpy = vi.spyOn(runtime, 'acknowledge').mockImplementation(async (_workspace, runId) => {
    if (runId === taskId) void kernel.stop()
  })
  background.get(taskId)!()
  await expect.poll(async () => (await state()).tasks[taskId]?.status, poll).toBe('completed')
  await expect.poll(() => ackSpy.mock.calls.some(([, runId]) => runId === taskId), poll).toBe(true)
  await kernel.stop()
  ackSpy.mockRestore()

  await startKernel()
  await expect.poll(async () => (await state()).tasks[taskId]?.delivered, poll).toBe(true)
  await expect.poll(async () => (await state()).bots['reports-bot']?.queue ?? [], poll).toEqual([])

  expect(callbackPrompts).toEqual([`[wake:agent-task ${taskId} completed]\n${findings}`])
  expect(callbackPrompts[0]).not.toContain('[ticket.escalated]')
  expect(logs.filter(entry => entry.level === 'error')).toEqual([])
})

it('logs an error and falls back to private project-bot delivery for an anomalous channel-less agent-task callback', async () => {
  await channels.reconcileProjectChannels(['reports'])
  await kernel.stop()

  const taskId = `task-${'c'.repeat(32)}`
  const saved = await state()
  saved.tasks[taskId] = {
    id: taskId,
    wakeId: 'legacy-origin',
    nodeId: 'local-node',
    cwd: checkout,
    botId: 'reports-bot',
    task: request,
    status: 'completed',
    conclusion: findings,
  }
  saved.bots['reports-bot'] = {
    ...(saved.bots['reports-bot'] ?? {}),
    queue: [{
      id: `result-${taskId}`,
      botId: 'reports-bot',
      source: 'agent-task',
      agentTaskId: taskId,
      text: `[wake:agent-task ${taskId} completed]\n${findings}`,
      createdAt: new Date().toISOString(),
    }],
  }
  await writeFile(join(stateDir, 'kernel.json'), JSON.stringify(saved))

  const callbackPrompts: string[] = []
  respond = async spec => {
    const prompt = current(spec)
    if (prompt.startsWith('[wake:agent-task ')) callbackPrompts.push(prompt)
    return summary
  }

  await startKernel()
  await expect.poll(async () => (await state()).tasks[taskId]?.delivered, poll).toBe(true)
  await expect.poll(async () => (await state()).bots['reports-bot']?.queue ?? [], poll).toEqual([])

  expect(callbackPrompts).toEqual([`[wake:agent-task ${taskId} completed]\n${findings}`])
  expect(logs.some(entry => entry.level === 'error' && entry.message.includes(taskId))).toBe(true)
})

it('logs an error and emits an alert instead of silently dropping an unroutable channel-less agent-task callback', async () => {
  await kernel.stop()

  const taskId = `task-${'d'.repeat(32)}`
  const saved = await state()
  saved.tasks[taskId] = {
    id: taskId,
    wakeId: 'legacy-origin',
    nodeId: 'local-node',
    cwd: checkout,
    botId: 'reports-bot',
    task: request,
    status: 'completed',
    conclusion: findings,
  }
  saved.bots['reports-bot'] = {
    ...(saved.bots['reports-bot'] ?? {}),
    queue: [{
      id: `result-${taskId}`,
      botId: 'reports-bot',
      source: 'agent-task',
      agentTaskId: taskId,
      text: `[wake:agent-task ${taskId} completed]\n${findings}`,
      createdAt: new Date().toISOString(),
    }],
  }
  await writeFile(join(stateDir, 'kernel.json'), JSON.stringify(saved))

  await startKernel()
  await expect.poll(async () => (await state()).tasks[taskId]?.delivered, poll).toBe(true)
  await expect.poll(async () => (await state()).bots['reports-bot']?.queue ?? [], poll).toEqual([])

  expect(logs.some(entry => entry.level === 'error' && entry.message.includes(taskId))).toBe(true)
  expect(kernel.alerts()).toEqual([
    expect.objectContaining({
      botId: 'reports-bot',
      severity: 'warning',
      detail: expect.stringContaining(taskId),
    }),
  ])
  expect((await state()).bots['reports-bot']?.lastError).toContain(taskId)
})

it('distinguishes human acknowledgement from silent waiting on private ticket reports in tool and system prompts', async () => {
  await kernel.updatePermission({ id: 'reports-bot', permission: 'agent', enabled: true })
  await kernel.updatePermission({ id: 'reports-bot', permission: 'message', enabled: true })
  await channels.reconcileProjectChannels(['reports'])
  const projectChannel = (await channels.getChannelByRootProject('reports'))!
  const ticket = TicketBoard.run(root, false, board => {
    const created = board.create({ project: 'reports', title: 'Audit retry policy' })
    board.move(created.key, 'in_progress', 'local')
    return board.environmentBlocked(created.key, 'Verify retry ceiling in checkout')
  })

  respond = async () => 'Noted.'

  const thread = await openThread(projectChannel.id)
  await thread.send('Please check retries.')
  await expect.poll(thread.replies, poll).toEqual(['Noted.'])
  const humanTurn = launches.at(-1)!

  const sender = { kind: 'ticket' as const, key: ticket.key }
  await kernel.deliverMessage(
    sender,
    messageTrigger(
      { to: '@reports-bot', text: 'Need verification before delivery.' },
      messageScope({ ...sender, root: 'reports' }),
      { runId: 'prompt-check', callId: 'report-1' },
    ),
  )
  await expect.poll(() => launches.length, poll).toBe(2)
  const botMessageTurn = launches.at(-1)!

  expect(await kernel.wakeEscalation(projectChannel, escalationEvent(ticket))).toBe(true)
  await expect.poll(() => launches.length, poll).toBe(3)
  const escalationTurn = launches.at(-1)!

  const agentTool = humanTurn.tools?.customTools?.find(tool => tool.name === 'agent')
  expect(agentTool?.description).toContain('After start succeeds in a human conversation, briefly tell the user what you will check and end your reply immediately.')
  expect(agentTool?.description).toContain('For a private ticket Bot report or escalation (bot-message / ticket-trigger), do not call message to reply that you are checking; end this turn silently and wait for the agent-task result wake before sending one final reply or acting on the ticket.')

  expect(humanTurn.systemPrompt).toContain('For human conversations, after start succeeds, briefly tell the user what you will check and end your reply immediately.')
  expect(humanTurn.systemPrompt).not.toContain('This is a private background message.')

  for (const privateTurn of [botMessageTurn, escalationTurn]) {
    expect(privateTurn.systemPrompt).toContain('This is a private background message.')
    expect(privateTurn.systemPrompt).toContain('If you start a background agent task to investigate this private report or escalation, do not call message to reply that you are checking; end this turn silently and wait for the agent-task result wake before sending one final reply or acting on the ticket.')
    expect(privateTurn.systemPrompt).toContain('do not call message to tell the ticket Bot you are checking')
  }
})

it('preserves prior private report context and reply target on agent-task callback without premature ticket messages', async () => {
  await kernel.updatePermission({ id: 'reports-bot', permission: 'agent', enabled: true })
  await kernel.updatePermission({ id: 'reports-bot', permission: 'message', enabled: true })
  await channels.reconcileProjectChannels(['reports'])
  const projectChannel = (await channels.getChannelByRootProject('reports'))!
  const ticket = TicketBoard.run(root, false, board => {
    const created = board.create({ project: 'reports', title: 'Confirm retry cap' })
    board.move(created.key, 'in_progress', 'local')
    return created
  })

  const reportText = 'Please verify the retry cap in checkout before I continue.'
  let callbackSpec: AgentRunSpec | undefined
  respond = async spec => {
    const prompt = current(spec)
    if (prompt.startsWith('[wake:agent-task ')) {
      callbackSpec = spec
      const reply = await call(spec, 'message', { to: `#${ticket.key}`, text: `Confirmed: ${summary}` }, 'reply-ticket')
      expect(reply.status).toBe(200)
      return ''
    }
    await startTask(spec, { task: request, project: 'reports' })
    return ''
  }

  const sender = { kind: 'ticket' as const, key: ticket.key }
  await kernel.deliverMessage(
    sender,
    messageTrigger(
      { to: '@reports-bot', text: reportText },
      messageScope({ ...sender, root: 'reports' }),
      { runId: 'private-report-async', callId: 'report-1' },
    ),
  )

  await expect.poll(() => background.size, poll).toBe(1)
  const taskId = taskRuns()[0].meta.runId
  // Silent wait: no premature message to the ticket Bot or project channel while investigation runs.
  expect(ticketMessages).toEqual([])
  expect((await channels.listMessages({ channelId: projectChannel.id })).messages).toEqual([])

  expect((await state()).tasks[taskId]).toMatchObject({
    botId: 'reports-bot',
    privateEscalation: true,
    privateContext: {
      author: `ticket-bot:${ticket.key}`,
      replyTarget: `#${ticket.key}`,
      text: expect.stringContaining(reportText),
    },
  })

  background.get(taskId)!()
  await expect.poll(async () => (await state()).tasks[taskId]?.delivered, poll).toBe(true)
  await expect.poll(async () => (await state()).bots['reports-bot']?.queue ?? [], poll).toEqual([])

  expect(callbackSpec).toBeDefined()
  expect(callbackSpec!.prompt).toContain(`Private report from ticket-bot:${ticket.key}`)
  expect(callbackSpec!.prompt).toContain(`reply target: #${ticket.key}`)
  expect(callbackSpec!.prompt).toContain('project channel: #reports')
  expect(callbackSpec!.prompt).toContain(reportText)
  expect(callbackSpec!.prompt).toContain(`[report from #${ticket.key}]`)
  expect(callbackSpec!.prompt).toContain(`Started background task: ${request}`)
  expect(current(callbackSpec!)).toBe(`[wake:agent-task ${taskId} completed]\n${findings}`)
  expect(callbackSpec!.systemPrompt).toContain('Use the task findings together with the prior private report context and reply target to send one final reply with message or act on the ticket with ticket tools.')

  expect(ticketMessages).toEqual([
    { key: ticket.key, text: `Confirmed: ${summary}`, author: '#reports' },
  ])
  expect(logs.filter(entry => entry.level === 'error')).toEqual([])
})

it('preserves ticket-trigger escalation context and reply target across restart on agent-task callback', async () => {
  await kernel.updatePermission({ id: 'reports-bot', permission: 'agent', enabled: true })
  await channels.reconcileProjectChannels(['reports'])
  const projectChannel = (await channels.getChannelByRootProject('reports'))!
  const blocker = 'Check export retry ceiling in checkout before rework'
  const ticket = TicketBoard.run(root, false, board => {
    const created = board.create({ project: 'reports', title: 'Unblock export retry check' })
    board.move(created.key, 'in_progress', 'local')
    return board.environmentBlocked(created.key, blocker)
  })

  let callbackSpec: AgentRunSpec | undefined
  respond = async spec => {
    if (current(spec).startsWith('[wake:agent-task ')) {
      callbackSpec = spec
      return ''
    }
    await startTask(spec, { task: request, project: 'reports' })
    return ''
  }

  expect(await kernel.wakeEscalation(projectChannel, escalationEvent(ticket))).toBe(true)
  await expect.poll(() => background.size, poll).toBe(1)
  const taskId = taskRuns()[0].meta.runId
  expect(ticketMessages).toEqual([])

  const ackSpy = vi.spyOn(runtime, 'acknowledge').mockImplementation(async (_workspace, runId) => {
    if (runId === taskId) void kernel.stop()
  })
  background.get(taskId)!()
  await expect.poll(async () => (await state()).tasks[taskId]?.status, poll).toBe('completed')
  await expect.poll(() => ackSpy.mock.calls.some(([, runId]) => runId === taskId), poll).toBe(true)
  await kernel.stop()
  ackSpy.mockRestore()

  await startKernel()
  await expect.poll(async () => (await state()).tasks[taskId]?.delivered, poll).toBe(true)
  await expect.poll(async () => (await state()).bots['reports-bot']?.queue ?? [], poll).toEqual([])

  expect(callbackSpec).toBeDefined()
  expect(callbackSpec!.prompt).toContain('Private report from ticket.escalated')
  expect(callbackSpec!.prompt).toContain(`reply target: #${ticket.key}`)
  expect(callbackSpec!.prompt).toContain(blocker)
  expect(callbackSpec!.prompt).toContain(`Started background task: ${request}`)
  expect(current(callbackSpec!)).toBe(`[wake:agent-task ${taskId} completed]\n${findings}`)
  expect(logs.filter(entry => entry.level === 'error')).toEqual([])
})
