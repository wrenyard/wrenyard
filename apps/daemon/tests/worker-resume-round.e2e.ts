import { ChildProcess, execFileSync, spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { ticketChannelKernel } from './ticket-pi-sandbox.ts'

vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>()
  return { ...original, spawn: vi.fn(original.spawn) }
})

const followUpPrompt = 'Make the final follow-up change. Preserve the existing output file. Check the generated file and rerun the acceptance gate.'
const followUpNote = '请补齐缺失的输出文件并复查。'

// Unified Bot / Worker messaging spec, section 3. Only the model is scripted.
const model = String.raw`
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const argv = process.argv.slice(2)
const prompt = argv.at(-1)
const arg = name => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined
const modelChoice = arg('--model')
const resumeFailure = process.env.ROUND_RESUME_FAILURE
const append = (file, value) => appendFileSync(join(process.env.ROUND_FIXTURE, file), JSON.stringify(value) + '\n')
const emit = value => console.log(JSON.stringify(value))
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
async function tool(name, args, id = name) {
  const response = await fetch(process.env.WRENYARD_BOT_TOOL_URL, { method: 'POST',
    headers: { authorization: process.env.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id, name, arguments: JSON.stringify(args) }) })
  const body = await response.text()
  append('tools.jsonl', { name, args, status: response.status, body })
  return response.ok
}
if (prompt.startsWith('[ticket-trigger-batch ')) {
  const { triggers, factPack, workerRounds } = JSON.parse(prompt.split('\n')[1])
  append('triggers.jsonl', { triggers, factPack, workerRounds })
  const failure = triggers.find(trigger => trigger.kind === 'gate.failed')?.failure
  const finished = triggers.find(trigger => trigger.kind === 'worker.finished')
  const instruction = triggers.find(trigger => trigger.instruction)?.instruction
  const human = triggers.find(trigger => trigger.kind === 'human.message')?.message
  if (instruction?.kind === 'rework') {
    await tool('ticket_rework', { brief: instruction.text })
  } else if (human?.text.startsWith('Retry the failed gate')) {
    await tool('pi_session', { op: 'resume', prompt: 'Recheck the current committed output. ' + human.text })
  } else if (failure) {
    const text = failure.code === 'commit_hygiene' ? 'Amend the commit subject and retain its tree.' : 'Recheck the current committed output.'
    if (!(await tool('pi_session', { op: 'resume', prompt: text }))) {
      await tool('message', { to: '#sample', text: 'The gate still fails and the Worker round budget is exhausted.' }, 'report')
    } else if (failure.code === 'commit_hygiene') {
      await tool('pi_session', { op: 'resume', prompt: text })
      await tool('pi_session', { op: 'resume', prompt: text }, 'duplicate-round')
    }
  } else if (finished && workerRounds.used === 0 && !factPack.sections.diff?.content.text.includes('+broken')) {
    const args = { op: 'resume', prompt: ${JSON.stringify(followUpPrompt)} }
    if (factPack.sections.ticket.content.title === 'Continue with a discussion note') {
      await tool('pi_session', { ...args, note: '字'.repeat(60) + '🧪' }, 'long-note')
      args.note = ${JSON.stringify(followUpNote)}
    }
    await tool('pi_session', args)
  } else if (finished) {
    await tool('ticket_approve_done', { whatChanged: 'Updated the output', whatVerified: 'The executable gate passed', reason: 'Ready' })
  }
} else if (!process.env.WRENYARD_BOT_TOOL_URL) {
  runWorker()
}
if (!process.exitCode) {
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Turn finished.' }], stopReason: 'stop' } })
  emit({ type: 'agent_end', messages: [] })
}

function runWorker() {
  const cwd = process.cwd()
  const session = arg('--session')
  append('worker-launches.jsonl', { cwd, session, model: modelChoice })
  if (session && resumeFailure === 'startup') {
    console.error('Error: worker process could not initialize (EAGAIN)')
    process.exitCode = 1
    return
  }
  if (session && resumeFailure === 'refused') {
    emit({ type: 'error', message: 'Cannot append to repaired session' })
    process.exitCode = 1
    return
  }
  const id = session ?? 'fixture-' + process.pid
  const dir = join(process.env.PI_CODING_AGENT_DIR, 'sessions', '--' + cwd.slice(1).replaceAll('/', '-') + '--')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'fixture_' + id + '.jsonl')
  if (session && !existsSync(file)) throw new Error('Missing prior pi session')
  if (!session) writeFileSync(file, JSON.stringify({ type: 'session', version: 3, id, cwd }) + '\n')
  else if (!readFileSync(file, 'utf8').includes('recorded initial context')) throw new Error('Missing prior Worker context')
  appendFileSync(file, JSON.stringify({ type: 'message', id: String(process.pid), parentId: null,
    message: { role: 'user', content: [{ type: 'text', text: prompt }] } }) + '\n')
  emit({ type: 'session', id })
  if (session && resumeFailure === 'provider') {
    emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Provider temporarily unavailable (503)' } })
    process.exitCode = 1
    return
  }
  if (prompt.includes('Amend the commit subject')) {
    git('commit', '--amend', '-m', 'fix: keep validated output')
  } else if (prompt.includes('Make the final follow-up change')) {
    writeFileSync('follow-up.txt', 'complete\n')
    git('add', 'follow-up.txt')
    git('commit', '-m', 'fix: finish the requested follow-up')
  } else if (!prompt.includes('Recheck the current committed output.')) {
    const failing = prompt.includes('Exhaust the budget') && !prompt.includes('Write passing output')
    writeFileSync('output.txt', failing ? 'broken\n' : 'ready\n')
    git('add', 'output.txt')
    const suffix = prompt.includes('Fix commit hygiene') ? ' for ' + process.env.WRENYARD_TICKET_KEY : ''
    git('commit', '--allow-empty', '-m', 'feat: record output' + suffix)
    appendFileSync(file, JSON.stringify({ type: 'message', id: 'context', parentId: String(process.pid),
      message: { role: 'assistant', content: [{ type: 'text', text: 'recorded initial context' }] } }) + '\n')
  }
  append('workers.jsonl', { cwd, id, session, file, prompt, system: arg('--append-system-prompt'), head: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}') })
}
`

let root: string
let workspace: string
let rpc: RpcRouter
let channels: ChannelStore
let service: TicketRouterService
let limit: number | undefined
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
const view = (key: string) => call('ticket.get', { key })
const advance = async (key: string) => { await call('router.tick', {}); return view(key) }
const poll = { timeout: 10_000, interval: 35 }
function records<T>(name: string): T[] {
  try { return readFileSync(join(root, name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
}
const workers = () => records<{ cwd: string; id: string; session?: string; file: string; prompt: string; system: string; head: string; tree: string }>('workers.jsonl')
const launches = () => records<{ cwd: string; session?: string; model: string }>('worker-launches.jsonl')
const tools = () => records<{ name: string; args: { to?: string }; status: number; body: string }>('tools.jsonl')
const batches = () => records<{ triggers: { kind: string; message?: { id: string; text: string }; failure?: { code: string; detail: string } }[]; factPack: { sections: Record<string, { content: { text: string } }> }; workerRounds: { used: number; limit: number } }>('triggers.jsonl')
const create = (title: string, description?: string) => call('ticket.create', { title, description, project: 'sample', spec_tests: [
  { feature: 'Output', rule: 'Ready', example: 'Read the committed result', status: 'pending', kind: 'example', command: 'grep -qx ready output.txt' },
] })

beforeEach(async ({ onTestFinished }) => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'worker-round-')))
  workspace = join(root, 'workspace')
  const checkout = join(root, 'checkout')
  const state = join(root, 'state')
  const project = join(workspace, 'projects', 'sample')
  limit = undefined
  mkdirSync(project, { recursive: true })
  git(root, 'init', '-q', '-b', 'main', checkout)
  git(checkout, '-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', 'chore: initialize fixture')
  writeFileSync(join(project, 'sample.fmproj'), JSON.stringify({ name: 'sample', description: 'Worker round fixture',
    hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
  const executable = join(root, 'model.mjs')
  writeFileSync(executable, `#!${process.execPath}\n${model}`, { mode: 0o700 })
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi'))
  vi.stubEnv('ROUND_FIXTURE', root)
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, router: { maxWorkerRounds: limit },
    models: { default: { model: 'fixture/model', reasoningEffort: 'low' }, worker: { model: 'fixture/model', reasoningEffort: 'low' } } }, { configDir: workspace })
  const runtime = new PiRuntimeService({ readConfig: config, resolveExecutable: async () => executable })
  rpc = new RpcRouter()
  channels = new ChannelStore({ workspaceRoot: workspace, stateRoot: state })
  await channels.reconcileProjectChannels(['sample'])
  const bridge = new ChannelTicketBridge(workspace, channels, error => { throw error })
  service = new TicketRouterService(workspace, config, await fixedBudget(), runtime, bridge)
  registerChannelHandlers(rpc, channels, bridge)
  const kernel = await ticketChannelKernel(service, channels, rpc, runtime, config, state, 'sample')
  registerTicketHandlers(rpc, service, runtime, config, kernel.deliverMessage)
  onTestFinished(async () => {
    await service.stop()
    await kernel.stop()
    await runtime.shutdown()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })
})

// The review list is read before reap. A Bot turn that queues a Worker round or escalates afterwards leaves no candidate.
it('never reviews a ticket whose candidate was replaced by a Worker round or a channel escalation', async () => {
  const stage = (key: string, todoId: string, status: 'ready' | 'awaiting_bot', workerRoundId?: string) => {
    const timestamp = new Date().toISOString()
    service.engine.state.writeTodo({ id: todoId, ticket_key: key, project: 'sample', status, attempt: 1,
      worktree_id: todoId, worktree_path: join(root, 'absent-worktree'), branch: `wrenyard/${todoId}`, base_sha: '',
      candidate_commit: null, verified_commit: null, merged_commit: null, error: null, blocked_reason: null,
      created_at: timestamp, updated_at: timestamp, ...(workerRoundId && { worker_round_id: workerRoundId }),
      worker: { client: 'pi', model: 'fixture/model', reasoning_effort: 'low', pid: null, started_at: timestamp,
        finished_at: timestamp, exit_code: 0, events_log: join(root, `${todoId}-events.jsonl`), result_file: join(root, `${todoId}-result.json`) } })
  }

  // A ticket in progress without a candidate is excluded by the review list itself; the tick leaves it alone.
  const { key: roundKey } = await create('Round replaces the candidate')
  TicketBoard.run(workspace, false, board => board.claim(roundKey, { todo_id: 'aaaa0001', worktree_id: 'aaaa0001', branch: 'wrenyard/aaaa0001' }))
  TicketBoard.run(workspace, false, board => {
    board.handoff(roundKey, 'c'.repeat(40))
    board.requestWorkerRound(roundKey, { id: 'round-a', text: 'Improve the candidate.' }, 3)
  })
  stage(roundKey, 'aaaa0001', 'ready', 'round-a')
  await call('router.tick', {})
  const running = await view(roundKey)
  expect(running).toMatchObject({ status: 'in_progress', meta: { candidate_commit: null, worker_request: { id: 'round-a' } } })
  expect(running.meta?.last_failure).toBeUndefined()

  // The Bot queued its round and then escalated: the ticket waits in review with no candidate. The review loop
  // must not turn that into a candidate_changed gate failure and another Bot wake.
  const { key: reviewKey } = await create('Escalation follows the round')
  TicketBoard.run(workspace, false, board => board.claim(reviewKey, { todo_id: 'aaaa0002', worktree_id: 'aaaa0002', branch: 'wrenyard/aaaa0002' }))
  TicketBoard.run(workspace, false, board => {
    board.recordGateFailure(reviewKey, { code: 'failed_spec_tests', detail: 'The gate failed.' })
    board.requestWorkerRound(reviewKey, { id: 'round-b', text: 'Fix the gate.' }, 3)
    board.handOffFailure(reviewKey, 'The Owner must decide.')
  })
  stage(reviewKey, 'aaaa0002', 'awaiting_bot')
  await call('router.tick', {})
  const parked = await view(reviewKey)
  expect(parked).toMatchObject({ status: 'in_progress', meta: { awaiting_decision: { actor: 'ticket-bot', reason: 'The Owner must decide.' } } })
  expect(parked.meta?.last_failure).toBeUndefined()
  // Only the failure the Bot reported is on record: the tick adds no candidate_changed review failure.
  expect(parked.history.filter(entry => entry.field === 'last_failure').map(entry => entry.summary)).toEqual(['failed_spec_tests'])
  // The queued round survives while the ticket waits for the Owner; it resumes when automation takes over again.
  expect(parked.meta?.worker_request?.id).toBe('round-b')
  expect(parked.history.filter(entry => entry.to_status === 'in_progress').length).toBe(1)
})

// Source: Concise Bot replies spec, section 5.4.
it.each([
  ['Continue with a discussion note', followUpNote],
  ['Continue a verified candidate', '已让 Worker 继续处理，要求见会话记录。'],
])('continues the main Worker and gives the discussion a short notice (%s)', async (title, notice) => {
  const { key } = await create(title)
  await expect.poll(() => advance(key), poll).toMatchObject({ status: 'done', spec_summary: { passed: 1 }, meta: { worker_rounds: 1, attempts: 1 } })
  const [first, second] = workers()
  expect(workers()).toHaveLength(2)
  expect(second).toMatchObject({ cwd: first.cwd, id: first.id, session: first.id, prompt: expect.stringContaining(followUpPrompt) })
  const discussion = (await call('ticket.chat.list', { key })).messages
  expect(discussion.filter(message => message.id.startsWith('round-'))).toMatchObject([{ text: notice }])
  expect(discussion.map(message => message.text).join('\n')).not.toContain(followUpPrompt)
  if (notice === followUpNote) {
    expect(tools().filter(entry => entry.name === 'pi_session')).toMatchObject([
      { status: 400, body: expect.stringContaining('Worker note is 61 characters; the limit is 60.') }, { status: 200 },
    ])
  }
  const ticket = await view(key)
  expect(ticket.meta?.commit).toBe(second.head)
  expect(git(join(root, 'checkout'), 'show', `${second.head}:follow-up.txt`)).toBe('complete')
  expect(batches().flatMap(batch => batch.triggers.map(trigger => trigger.kind))).toEqual(['worker.finished', 'worker.finished'])
  expect(batches()[0].workerRounds).toEqual({ used: 0, limit: 3 })
  // The follow-up round continues the Worker's own session: the ticket records one session on the same pi session
  // (unified durable session view spec, section 2).
  expect((await call('ticket.session.list', { key })).map(({ kind, piSessionId }) => ({ kind, piSessionId })))
    .toEqual([{ kind: 'router-worker', piSessionId: first.id }])
})

// Unified Bot / Worker messaging spec, section 3: an OS spawn error leaves the session unopened and intact.
it('reports a spawn failure of a resumed round instead of retrying on another model', async () => {
  const spawnMock = vi.mocked(spawn)
  const launch = spawnMock.getMockImplementation()!
  let refused = false
  spawnMock.mockImplementation((...args) => {
    const argv = args[1]
    if (!refused && Array.isArray(argv) && argv.includes('--session') && argv.includes('fixture/model') &&
      argv.at(-1)?.startsWith('[worker-round ')) {
      refused = true
      const child = new ChildProcess()
      queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' })))
      return child
    }
    return launch(...args)
  })
  try {
    const { key } = await create('Continue after a transient spawn failure')
    await expect.poll(async () => {
      const ticket = await advance(key)
      return ticket.status === 'done' || ticket.history.some(entry => entry.field === 'last_failure')
    }, poll).toBe(true)
    const ticket = await view(key)
    expect(refused).toBe(true)
    // The role has one model: the spawn failure is reported, not retried on another model.
    expect(ticket.meta?.last_failure?.code).toBe('router_failed')
    expect(launches()).toHaveLength(1)
    expect((await call('ticket.session.list', { key })).map(({ piSessionId }) => piSessionId)).toHaveLength(1)
  } finally {
    spawnMock.mockImplementation(launch)
  }
})

// Unified Bot / Worker messaging spec, section 3: a failed round is reported, and the healthy pi session is kept.
it.each(['startup', 'provider'])('reports a %s failure of a Bot-requested round without rotating the healthy pi session', async failure => {
  limit = 1
  vi.stubEnv('ROUND_RESUME_FAILURE', failure)
  const { key } = await create('Keep the session after round failure')
  await expect.poll(async () => {
    const ticket = await advance(key)
    return { ticket, reported: tools().some(tool => tool.args.to === '#sample' && tool.status === 200) }
  }, poll).toMatchObject({ ticket: { status: 'in_progress', meta: { worker_rounds: 1, last_failure: { code: 'worker_failed' } } }, reported: true })
  const [first] = workers()
  // The role has one model: the failed round is not launched again on another one.
  expect(launches()).toEqual([{ cwd: first.cwd, model: 'fixture/model' }, { cwd: first.cwd, session: first.id, model: 'fixture/model' }])
  expect(workers()).toHaveLength(1)
  expect((await call('ticket.session.list', { key })).map(({ piSessionId }) => piSessionId)).toEqual([first.id])
})

// Unified Bot / Worker messaging spec, section 3: recovery reads the outcome of the run that refused the session.
it('continues on a fresh session when a repaired session refusal blocks the follow-up round', async () => {
  vi.stubEnv('ROUND_RESUME_FAILURE', 'refused')
  const description = 'Preserve the existing output while completing the follow-up.'
  const { key } = await create('Continue after a repaired session refusal', description)
  await advance(key)
  await expect.poll(() => workers().length, poll).toBe(1)
  const [first] = workers()
  appendFileSync(first.file, '{"type":"message","id":"torn-tail')
  await expect.poll(() => advance(key), poll).toMatchObject({ status: 'done', spec_summary: { passed: 1 }, meta: { attempts: 1, worker_rounds: 1 } })
  const [, resumed] = workers()
  expect(workers()).toHaveLength(2)
  expect(launches()).toEqual([{ cwd: first.cwd, model: 'fixture/model' },
    { cwd: first.cwd, session: first.id, model: 'fixture/model' }, { cwd: first.cwd, model: 'fixture/model' }])
  expect(resumed.cwd).toBe(first.cwd)
  expect(readFileSync(first.file, 'utf8')).not.toContain('torn-tail')
  expect(batches().flatMap(batch => batch.triggers.map(trigger => trigger.kind))).toEqual(['worker.finished', 'worker.finished'])
  expect(resumed.id).not.toBe(first.id)
  expect(resumed.session).toBeUndefined()
  for (const detail of [description, 'Make the final follow-up change.']) expect(resumed.prompt).toContain(detail)
  for (const detail of ['Current git log:', first.head.slice(0, 7), 'feat: record output', 'Current git status:']) expect(resumed.system).toContain(detail)
})

it('reports commit hygiene and ignores historical counters while the resumed Worker amends its commit', async () => {
  const { key } = await create('Fix commit hygiene')
  await advance(key)
  await expect.poll(() => workers().length, poll).toBe(1)
  const file = join(workspace, 'tickets', `${key}.json`)
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  Object.assign(stored.meta, { auto_repair_attempts: 99, hygiene_repairs: 99 })
  writeFileSync(file, JSON.stringify(stored))
  expect((await view(key)).meta).not.toHaveProperty('auto_repair_attempts')
  expect((await view(key)).meta).not.toHaveProperty('hygiene_repairs')
  await expect.poll(() => advance(key), poll).toMatchObject({ status: 'done', spec_summary: { passed: 1 }, meta: { worker_rounds: 1 } })
  const [first, second] = workers()
  expect(workers()).toHaveLength(2)
  expect(second).toMatchObject({ cwd: first.cwd, session: first.id, tree: first.tree })
  expect(second.head).not.toBe(first.head)
  expect(git(join(root, 'checkout'), 'show', '-s', '--format=%s', second.head)).toBe('fix: keep validated output')
  expect(batches()[0].triggers).toMatchObject([{ kind: 'gate.failed', failure: { code: 'commit_hygiene', detail: expect.stringContaining(first.head.slice(0, 12)) } }])
  expect(batches()[0].factPack.sections.gates.content.text).toContain('Commit hygiene: 1 violation')
  expect(tools().map(tool => [tool.name, tool.status])).toEqual([['pi_session', 200], ['pi_session', 200], ['pi_session', 400], ['ticket_approve_done', 200]])
  expect(tools()[1].body).toBe(tools()[0].body)
})

it('starts a fresh pi session over the same worktree when the original session is corrupt', async () => {
  const description = 'Preserve the committed output and complete the follow-up.'
  const { key } = await create('Continue after a damaged session', description)
  await advance(key)
  await expect.poll(() => workers().length, poll).toBe(1)
  const [first] = workers()
  writeFileSync(first.file, 'damaged session header\n')
  await expect.poll(() => advance(key), poll).toMatchObject({ status: 'done', meta: { worker_rounds: 1 }, spec_summary: { passed: 1 } })
  const [, second] = workers()
  expect(workers()).toHaveLength(2)
  expect(second.cwd).toBe(first.cwd)
  expect(second.id).not.toBe(first.id)
  expect(second.session).toBeUndefined()
  for (const detail of ['Continue after a damaged session', description, 'Make the final follow-up change.']) expect(second.prompt).toContain(detail)
  for (const detail of ['Current git log:', 'feat: record output', 'Current git status:']) expect(second.system).toContain(detail)
})

it('rejects a round beyond the configured budget, reports to the root channel, and resets on human rework and reopening', async () => {
  limit = 1
  const { key } = await create('Exhaust the budget')
  const channel = (await channels.getChannelByRootProject('sample'))!
  await expect.poll(async () => {
    await advance(key)
    return tools().find(tool => tool.name === 'pi_session' && tool.body.includes('budget exhausted'))
  }, poll).toMatchObject({ status: 400 })
  expect(workers()).toHaveLength(2)
  // The tool refusal reaches the Worker before the Bot's review handoff is persisted.
  await expect.poll(() => view(key), poll).toMatchObject({ status: 'in_progress', meta: { worker_rounds: 1, last_failure: { code: 'failed_spec_tests' } } })
  const thread = async () => {
    const feed = await channels.listMessages({ channelId: channel.id })
    const rootMessage = feed.messages.find(message => message.cards?.some(card => card.kind === 'ticket' && card.ticketKey === key))
    return rootMessage ? (await channels.listThread({ channelId: channel.id, threadRootId: rootMessage.id })).replies : []
  }
  // The project Bot can finish its reply before the first thread read.
  await expect.poll(thread, poll).toMatchObject([
    { authorKind: 'bot', authorId: `ticket-bot:${key}`, text: expect.stringContaining('budget is exhausted') },
    { authorKind: 'bot', authorId: channel.ownerBotId, text: 'Turn finished.' },
  ])
  expect(batches().flatMap(batch => batch.triggers).filter(trigger => trigger.kind === 'gate.failed')).toHaveLength(2)
  await expect(call('ticket.instruct', { key, kind: 'approve' })).rejects.toMatchObject({ data: { code: 'approval_unavailable' } })
  await call('ticket.instruct', { key, kind: 'rework', text: 'Write passing output' })
  await expect.poll(() => view(key), poll).toMatchObject({ status: 'todo' })
  expect((await view(key)).meta?.worker_rounds).toBeUndefined()
  await expect.poll(() => advance(key), poll).toMatchObject({ status: 'done', meta: { attempts: 2, worker_rounds: 1 }, spec_summary: { passed: 1 } })
  const done = await view(key)
  const reopened = await call('ticket.reopen', { key })
  expect(reopened).toMatchObject({ status: 'todo', meta: { todo_id: null, worktree_id: null } })
  expect(reopened.meta?.worker_rounds).toBeUndefined()
  await advance(key)
  await expect.poll(() => workers().length, poll).toBe(5)
  expect(workers()[4].cwd).not.toBe(workers()[3].cwd)
  expect((await view(key)).meta?.todo_id).not.toBe(done.meta?.todo_id)
}, 30_000)

// Unified Bot / Worker messaging spec, section 3: each new human instruction opens a new budget window.
it.each(['workbench', 'channel'] as const)('admits a Worker round after a new human instruction from the %s', async source => {
  limit = 1
  const { key } = await create('Exhaust the budget')
  const rejections = () => tools().filter(tool => tool.name === 'pi_session' && tool.status === 400 && tool.body.includes('budget exhausted'))
  const exhaust = async (count: number) => {
    await expect.poll(async () => {
      const ticket = await advance(key)
      return { ticket, rejections: rejections().length, botActive: service.chat!.isActive(key) }
    }, poll).toMatchObject({
      ticket: { status: 'in_progress', meta: { worker_rounds: 1, last_failure: { code: 'failed_spec_tests' } } }, rejections: count, botActive: false,
    })
  }
  await exhaust(1)
  expect(workers()).toHaveLength(2)
  const previous = await view(key)
  const text = `Retry the failed gate from the ${source}.`
  let replyId: string | undefined
  const channel = (await channels.getChannelByRootProject('sample'))!
  const threadRootId = `ticket-message:${key}`
  if (source === 'workbench') {
    await call('ticket.chat.send', { key, message: text })
  } else {
    const reply = await call('channel.thread.reply', { channelId: channel.id, threadRootId, authorKind: 'user', authorId: 'user', text })
    replyId = `channel-${reply.message.id}`
  }
  await expect.poll(() => view(key), poll).toMatchObject({ status: 'in_progress', meta: { worker_rounds: 1, worker_request: { text: expect.stringContaining(text) } } })
  expect((await view(key)).meta?.worker_request?.id).not.toBe(previous.meta?.worker_request?.id)
  const humanBatch = batches().find(batch => batch.triggers.some(trigger => trigger.message?.text === text))
  expect(humanBatch).toMatchObject({ workerRounds: { used: 0, limit: 1 }, triggers: [{ kind: 'human.message' }] })
  await exhaust(2)
  const [first, , resumed] = workers()
  expect(workers()).toHaveLength(3)
  expect(resumed).toMatchObject({ cwd: first.cwd, session: first.id, prompt: expect.stringContaining(text) })

  if (replyId) {
    // Replay the subscriber delivery ID after the new budget is spent.
    await service.chat!.receiveHumanMessage(key, replyId, text, [], 'user')
    for (const authorKind of ['system', 'bot'] as const) {
      await call('channel.thread.reply', { channelId: channel.id, threadRootId, authorKind, authorId: authorKind, text })
    }
    await call('ticket.update', { key, description: 'An update produces a system Trigger.' })
    await expect.poll(() => ({ triggers: batches().flatMap(batch => batch.triggers).map(trigger => trigger.kind), botActive: service.chat!.isActive(key) }), poll)
      .toMatchObject({ triggers: expect.arrayContaining(['ticket.updated']), botActive: false })
    const humanTriggers = batches().flatMap(batch => batch.triggers).filter(trigger => trigger.kind === 'human.message')
    expect(humanTriggers).toMatchObject([{ message: { id: replyId, text } }])
    expect((await view(key)).meta?.worker_rounds).toBe(1)
    expect(workers()).toHaveLength(3)
  }
})

// A budget reset must preserve an accepted Worker request until the Router has run it.
it('opens a new budget window without dropping an already queued Worker round', async () => {
  limit = 1
  const { key } = await create('Exhaust the budget')
  await expect.poll(() => advance(key), poll).toMatchObject({ status: 'in_progress', meta: { last_failure: { code: 'failed_spec_tests' } } })
  await expect.poll(() => view(key), poll).toMatchObject({ status: 'in_progress', meta: { worker_rounds: 1 } })
  const queued = (await view(key)).meta?.worker_request
  expect(queued).toBeDefined()
  expect(workers()).toHaveLength(1)

  await call('ticket.chat.send', { key, message: 'Keep the queued round.' })
  const updated = await view(key)
  expect(updated).toMatchObject({ status: 'in_progress', meta: { worker_request: queued } })
  expect(updated.meta?.worker_rounds).toBeUndefined()
  await advance(key)
  await expect.poll(() => workers().length, poll).toBe(2)
  const [first, resumed] = workers()
  expect(resumed).toMatchObject({ cwd: first.cwd, session: first.id, prompt: expect.stringContaining(queued!.text) })
})
