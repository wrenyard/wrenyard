import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketRouter } from '../lib/core/router/engine.mts'
import { fixedBudget } from './resource-fixtures.ts'
import type { RouterOptions, RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { AgentExecutor, type AgentEvent } from '../lib/daemon/execution/index.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'

// Source for every case below: the pi pause-and-resume cutover spec
// (formal unit tests PAU_1a-PAU_1f and PAU_1i-PAU_1k).

/**
 * Turn-based stand-in for pi: the model adapter is the only nondeterministic
 * boundary. Each turn appends to work.txt in its cwd and emits turn_start,
 * tool execution, an assistant message and turn_end. After the last turn it
 * commits the worktree and exits 0. A session file is written where pi keeps
 * sessions for the cwd, so a later `--session <id>` can find it, and it stores
 * each message the run completes, as pi does.
 */
const STUB = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const argv = process.argv.slice(2)
const emit = (record) => process.stdout.write(JSON.stringify(record) + '\n')
// The review bot only reads the worktree; it never changes it. Its tool list
// is read-only (read,grep,find,ls...), unlike a coding Worker's tool list.
const tools = argv.includes('--tools') ? argv[argv.indexOf('--tools') + 1] : ''
if (tools.startsWith('read,grep,find,ls')) {
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'reviewed' }], stopReason: 'stop' } })
  process.exit(0)
}
fs.appendFileSync(process.env.FAKE_PI_ARGV_LOG, JSON.stringify({ argv, cwd: process.cwd() }) + '\n')
const resume = argv.includes('--session') ? argv[argv.indexOf('--session') + 1] : undefined
if (resume && process.env.FAKE_PI_RESUME_FAIL === '1') {
  emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'cannot open session ' + resume } })
  process.exit(1)
}
const id = resume || 'sess-' + process.pid + '-' + Date.now()
const group = path.join(process.env.PI_CODING_AGENT_DIR, 'sessions', '--' + process.cwd().replace(/^[\/\\]+/, '').replace(/[\/\\:]/g, '-') + '--')
fs.mkdirSync(group, { recursive: true })
const sessionFile = path.join(group, '2026-12-03T00-00-00-000Z_' + id + '.jsonl')
fs.appendFileSync(sessionFile, JSON.stringify({ type: 'session', id }) + '\n')
let stored = 0
const say = (message) => {
  emit({ type: 'message_end', message })
  fs.appendFileSync(sessionFile, JSON.stringify({ type: 'message', id: 'm' + ++stored, parentId: null, timestamp: new Date().toISOString(), message: { timestamp: Date.now(), ...message } }) + '\n')
}
emit({ type: 'session', id })
const turns = Number(process.env.FAKE_PI_TURNS || '4')
const turnMs = Number(process.env.FAKE_PI_TURN_MS || '250')
;(async () => {
  for (let n = 0; n < turns; n++) {
    emit({ type: 'turn_start' })
    emit({ type: 'tool_execution_start', toolName: 'bash' })
    await new Promise((resolve) => setTimeout(resolve, turnMs))
    fs.appendFileSync(path.join(process.cwd(), 'work.txt'), 'turn ' + n + '\n')
    emit({ type: 'tool_execution_end', toolName: 'bash' })
    say({ role: 'assistant', content: [{ type: 'text', text: 'turn ' + n }], stopReason: 'toolUse' })
    emit({ type: 'turn_end' })
  }
  execFileSync('git', ['add', '-A'])
  execFileSync('git', ['-c', 'user.name=Stub', '-c', 'user.email=stub@example.org', 'commit', '-q', '-m', 'feat: record stub work'])
  say({ role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop' })
  emit({ type: 'agent_end', messages: [] })
  process.exit(0)
})()
`

let root: string
let workspace: string
let piHome: string
let argvLog: string
let stub: string
const runtimes: AgentExecutor[] = []

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cutover-pause-'))
  workspace = join(root, 'workspace')
  piHome = join(root, 'pi-agent')
  argvLog = join(root, 'argv.jsonl')
  stub = join(root, 'pi')
  writeFileSync(stub, `#!${process.execPath}\n${STUB}\n`)
  chmodSync(stub, 0o755)
  const checkout = join(root, 'checkout')
  mkdirSync(join(workspace, 'projects', 'app'), { recursive: true })
  mkdirSync(join(workspace, 'tickets'), { recursive: true })
  const remote = join(root, 'origin.git')
  git(root, 'init', '-q', '--bare', '-b', 'main', remote)
  git(root, 'init', '-q', '-b', 'main', checkout)
  git(checkout, '-c', 'user.name=Test', '-c', 'user.email=noreply@example.org', 'commit', '-q', '--allow-empty', '-m', 'chore: initialize repository')
  writeFileSync(join(workspace, 'projects', 'app', 'app.fmproj'), JSON.stringify({ name: 'app', description: 'Test project', hosts: { [hostname()]: checkout }, git: { remote, default_branch: 'main' } }))
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  vi.stubEnv('PI_CODING_AGENT_DIR', piHome)
})

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(runtime => runtime.shutdown()))
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function runtime(env: Record<string, string> = {}): AgentExecutor {
  const created = new AgentExecutor({
    readConfig: () => ({ models: { worker: { model: 'stub/worker', reasoningEffort: 'medium' } } }),
    env: { ...process.env, FAKE_PI_ARGV_LOG: argvLog, PI_CODING_AGENT_DIR: piHome, ...env },
    resolveExecutable: async () => stub,
  })
  runtimes.push(created)
  return created
}

async function createRouter(pi: AgentExecutor): Promise<TicketRouter> {
  return new TicketRouter(workspace, await fixedBudget(), pi)
}

const options = (overrides: Partial<RouterOptions> = {}): RouterOptions => ({
  model: 'stub/worker', reasoningEffort: 'medium', workerTimeoutMs: 120_000, drainMode: 'turn', pauseGraceMs: 30_000, ...overrides,
})

function invocations(): { argv: string[]; cwd: string }[] {
  if (!existsSync(argvLog)) return []
  return readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

function createTicket(): string {
  return TicketBoard.run(workspace, false, board => board.create({ title: '切槽时暂停并续跑在跑的单据', project: 'app', type: 'task', status: 'todo' })).key
}

const view = (key: string) => TicketBoard.run(workspace, true, board => board.view(key))
/** The worker's commit was handed off for review (the review bot then runs in the same tick). */
const handedOff = (key: string, worktree: string) => view(key).meta?.candidate_commit === git(worktree, 'rev-parse', 'HEAD')
const onlyTodo = (router: TicketRouter): RuntimeTodoRecord => {
  const todos = router.state.listTodos()
  expect(todos).toHaveLength(1)
  return todos[0]!
}

async function waitFor(check: () => boolean, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await delay(50)
  }
}

/** Dispatch one ticket and wait until its worker has started its first turn. */
async function startWorker(router: TicketRouter, pi: AgentExecutor) {
  const key = createTicket()
  let turns = 0
  const unsubscribe = pi.subscribe(event => { if (event.type === 'turn.started') turns++ })
  expect((await router.tick(options())).picked_up).toEqual([key])
  await waitFor(() => turns > 0)
  unsubscribe()
  return key
}

/** Drain, then tick until the worker stopped and its lease is held as paused. */
async function drainUntilPaused(router: TicketRouter, pi: AgentExecutor) {
  router.draining = true
  await router.tick(options())
  const { run_id } = onlyTodo(router).worker
  await waitFor(() => !pi.get(run_id!))
  await router.tick(options())
}

describe('pi turn-boundary pause', () => {
  it('stops at the next turn_end with cancel_reason pause and never falls back (PAU_1a)', async () => {
    const pi = runtime({ FAKE_PI_TURNS: '6' })
    const eventTypes: string[] = []
    const handle = await pi.run({ modelChain: ['pi:stub/worker'], cwd: root, prompt: 'work',
      meta: { runId: 'pause-1', resultFilePath: join(root, 'run', 'result.json') },
    }, { onEvent: (event: AgentEvent) => { eventTypes.push(event.type) } })
    await waitFor(() => eventTypes.includes('tool.started'))
    expect(pi.pause('pause-1', 30_000)).toBe(true)
    const result = await handle.result
    expect(result).toMatchObject({ cancelled: true, cancelReason: 'pause', pauseForced: false })
    // Only the first turn's tool finished: the run stopped at that turn boundary.
    expect(eventTypes.filter(type => type === 'turn.finished')).toHaveLength(1)
    expect(eventTypes.filter(type => type === 'tool.finished')).toHaveLength(1)
    expect(readFileSync(join(root, 'work.txt'), 'utf8')).toBe('turn 0\n')
    expect(JSON.parse(readFileSync(join(root, 'run', 'result.json'), 'utf8'))).toMatchObject({ cancel_reason: 'pause', pause_forced: false })
    expect(invocations()).toHaveLength(1)
  })

  it('forces the pause when a turn outlasts the grace period (PAU_1b)', async () => {
    const pi = runtime({ FAKE_PI_TURN_MS: '20000' })
    const handle = await pi.run({ modelChain: ['pi:stub/worker'], cwd: root, prompt: 'work',
      meta: { runId: 'pause-2', resultFilePath: join(root, 'run', 'result.json') } })
    await delay(300)
    const started = Date.now()
    pi.pause('pause-2', 400)
    const result = await handle.result
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(result).toMatchObject({ cancelled: true, cancelReason: 'pause', pauseForced: true })
    expect(JSON.parse(readFileSync(join(root, 'run', 'result.json'), 'utf8'))).toMatchObject({ cancel_reason: 'pause', pause_forced: true })
  })
})

describe('router drain pauses workers and a new daemon resumes them', () => {
  it('keeps the ticket, attempt and lease while active drops to zero (PAU_1c)', async () => {
    const pi = runtime({ FAKE_PI_TURNS: '20' })
    const router = await createRouter(pi)
    const key = await startWorker(router, pi)
    await drainUntilPaused(router, pi)
    expect(router.state.activeSlots()).toHaveLength(0)
    expect(router.state.listSlots()).toMatchObject([{ ticket_key: key, paused: true }])
    const todo = onlyTodo(router)
    expect(todo).toMatchObject({ status: 'in_progress', attempt: 1, paused: { reason: 'cutover_paused', phase: 'worker', forced: false } })
    expect(todo.paused!.pi_session_id).toMatch(/^sess-/)
    expect(todo.paused!.elapsed_ms).toBeGreaterThan(0)
    const ticket = view(key)
    expect(ticket.status).toBe('in_progress')
    expect(ticket.meta).toMatchObject({ attempts: 1 })
    expect(ticket.meta?.last_failure).toBeUndefined()
    expect(ticket.meta?.worker_rounds ?? 0).toBe(0)
    // Draining never resumes the paused worker.
    await router.tick(options())
    expect(invocations()).toHaveLength(1)
  })

  it('resumes the original pi session in the original worktree after a restart (PAU_1d)', async () => {
    const first = runtime({ FAKE_PI_TURNS: '20' })
    const before = await createRouter(first)
    const key = await startWorker(before, first)
    await drainUntilPaused(before, first)
    const paused = onlyTodo(before)
    const originalResult = paused.worker.result_file
    const pending = join(dirname(originalResult), 'current', 'preview.md')
    writeFileSync(pending, 'Pending capture')
    await first.shutdown()

    const pi = runtime({ FAKE_PI_TURNS: '2', FAKE_PI_TURN_MS: '50' })
    const router = await createRouter(pi)
    await router.tick(options())
    const resumed = onlyTodo(router)
    await waitFor(() => invocations().length === 2)
    const launch = invocations().at(-1)!
    expect(launch.argv).toContain('--session')
    expect(launch.argv[launch.argv.indexOf('--session') + 1]).toBe(paused.paused!.pi_session_id)
    expect(launch.cwd).toBe(paused.worktree_path)
    expect(readFileSync(pending, 'utf8')).toBe('Pending capture')
    expect(resumed.worker.run_id).toBe(`router-${resumed.id}-1-r1`)
    expect(resumed).toMatchObject({ attempt: 1, status: 'in_progress', worker: { resume_count: 1, resume_mode: 'session' } })
    expect(resumed.paused).toBeUndefined()
    expect(router.state.listSlots()[0]?.paused).toBeUndefined()
    expect(JSON.parse(readFileSync(originalResult, 'utf8'))).toMatchObject({ cancel_reason: 'pause' })
    await waitFor(() => !pi.get(resumed.worker.run_id!))
    await router.tick(options())
    expect(handedOff(key, paused.worktree_path!)).toBe(true)
    expect(git(paused.worktree_path!, 'log', '--format=%s')).toBe('feat: record stub work\nchore: initialize repository')
  })

  // Source: wrenyard-agent-execution-surface-unification spec. Beside the prompts and results, each Worker run writes its canonical event log before integration.
  it('leaves a Router Worker with its resumed run prompts, results, and canonical event logs before integration, each result naming the session and event log', async () => {
    const first = runtime({ FAKE_PI_TURNS: '20' })
    const before = await createRouter(first)
    const key = await startWorker(before, first)
    await drainUntilPaused(before, first)
    const paused = onlyTodo(before)
    const dir = dirname(paused.worker.result_file)
    const primary = JSON.parse(readFileSync(paused.worker.result_file, 'utf8'))
    expect(primary).toMatchObject({ driver: 'pi', model: 'stub/worker', cancel_reason: 'pause' })
    expect(primary).not.toHaveProperty('role')
    expect(primary).not.toHaveProperty('pi_session_file')
    expect(primary.attempts).toHaveLength(1)
    expect(primary.attempts[0].session_handle).toBe(primary.session_handle)
    expect(typeof primary.session_handle).toBe('string')
    expect(existsSync(primary.events_log)).toBe(true)
    await first.shutdown()

    const pi = runtime({ FAKE_PI_TURNS: '2', FAKE_PI_TURN_MS: '50' })
    const router = await createRouter(pi)
    await router.tick(options())
    await waitFor(() => invocations().length === 2)
    await waitFor(() => !pi.get(onlyTodo(router).worker.run_id!))
    await router.tick(options())
    expect(handedOff(key, paused.worktree_path!)).toBe(true)
    // The resumed run continued the same session and left the same kind of canonical record.
    const resumed = JSON.parse(readFileSync(onlyTodo(router).worker.result_file, 'utf8'))
    expect(resumed.attempts).toMatchObject([{ model: 'stub/worker', exit_code: 0, session_handle: primary.session_handle }])
    expect(resumed).not.toHaveProperty('pi_session_file')
    expect(existsSync(resumed.events_log)).toBe(true)
    expect(readdirSync(dir).sort()).toEqual([
      'current',
      'worker-events-1-r1.jsonl',
      'worker-events-1.jsonl',
      'worker-prompt-r1.md',
      'worker-prompt.md',
      'worker-result-1-r1.json',
      'worker-result-1.json',
    ])
  })

  // Source: unified durable session view spec, section 2.
  it('keeps one Worker session in progress across a paused run and its continuation, reading both runs as one transcript (PAU_1d)', async () => {
    const first = runtime({ FAKE_PI_TURNS: '20' })
    const before = await createRouter(first)
    const key = await startWorker(before, first)
    await drainUntilPaused(before, first)
    const paused = onlyTodo(before)
    const sessionId = paused.worker.run_id!
    // The pause leaves the session as it was: in progress, never reported as interrupted.
    expect(view(key).sessions).toMatchObject([{ sessionId, kind: 'router-worker', status: 'running' }])
    expect(view(key).history.filter(entry => entry.field === 'sessions' && entry.to === 'interrupted')).toEqual([])
    await first.shutdown()

    const pi = runtime({ FAKE_PI_TURNS: '2', FAKE_PI_TURN_MS: '50' })
    const router = await createRouter(pi)
    await router.tick(options())
    const resumed = onlyTodo(router)
    expect(resumed.worker.run_id).toBe(`${sessionId}-r1`)
    await waitFor(() => invocations().length === 2)
    // The continuation rejoins the same session instead of adding a record, and stays in progress.
    expect(view(key).sessions).toMatchObject([{ sessionId, kind: 'router-worker', status: 'running' }])
    await waitFor(() => !pi.get(resumed.worker.run_id!))
    const sessions = new TicketSessionService(workspace, router.projects, pi,
      () => normalizeWrenyardServiceConfig({ models: { worker: { model: 'stub/worker' } } }, { configDir: workspace }))
    expect(await sessions.list(key)).toMatchObject([{ sessionId, kind: 'router-worker', status: 'running' }])
    const events = (await sessions.events(key, sessionId)).events
    // One transcript: both runs continue the same session handle in canonical events.jsonl, ending with the continuation's answer.
    expect(new Set(events.filter(event => event.type === 'run.ended' && event.sessionHandle).map(event => event.sessionHandle)).size).toBe(1)
    const replies = events.flatMap(event => event.type === 'text.delta' && typeof event.delta === 'string' ? [event.delta] : [])
    expect(replies.length).toBeGreaterThanOrEqual(3)
    expect(replies.at(-1)).toBe('done')
    await router.tick(options())
    expect(handedOff(key, paused.worktree_path!)).toBe(true)
    expect(view(key).sessions).toMatchObject([{ sessionId, kind: 'router-worker', status: 'completed' }])
  })

  it('continues in a fresh session over the kept worktree when the pi session is gone (PAU_1e)', async () => {
    const first = runtime({ FAKE_PI_TURNS: '20' })
    const before = await createRouter(first)
    const key = await startWorker(before, first)
    await drainUntilPaused(before, first)
    const worktree = onlyTodo(before).worktree_path!
    const partial = readFileSync(join(worktree, 'work.txt'), 'utf8')
    await first.shutdown()
    rmSync(join(piHome, 'sessions'), { recursive: true, force: true })

    const pi = runtime({ FAKE_PI_TURNS: '1', FAKE_PI_TURN_MS: '50' })
    const router = await createRouter(pi)
    await router.tick(options())
    await waitFor(() => invocations().length === 2)
    const launch = invocations().at(-1)!
    expect(launch.argv).not.toContain('--session')
    expect(launch.argv[launch.argv.indexOf('--append-system-prompt') + 1]).toContain('partial work')
    expect(launch.argv.at(-1)).not.toContain('partial work')
    expect(readFileSync(join(worktree, 'work.txt'), 'utf8').startsWith(partial)).toBe(true)
    expect(onlyTodo(router).worker.resume_mode).toBe('degraded')
    expect(view(key).comments.at(-1)?.body).toContain('新开会话续跑')
  })

  it('resumes on router.resume in the same instance and treats a clean shutdown as a pause (PAU_1f)', async () => {
    const pi = runtime({ FAKE_PI_TURNS: '20' })
    const router = await createRouter(pi)
    await startWorker(router, pi)
    await drainUntilPaused(router, pi)
    router.draining = false
    await router.tick(options())
    const todo = onlyTodo(router)
    expect(todo.worker.run_id).toMatch(/-r1$/)
    expect(todo.paused).toBeUndefined()

    // A shutdown without drain leaves cancel_reason shutdown; the next daemon resumes it.
    await pi.shutdown()
    const next = runtime({ FAKE_PI_TURNS: '1', FAKE_PI_TURN_MS: '50' })
    const restarted = await createRouter(next)
    await restarted.tick(options())
    const resumed = onlyTodo(restarted)
    expect(resumed.worker.run_id).toMatch(/-r2$/)
    expect(resumed.worker.resume_mode).toBe('session')
    expect(view(resumed.ticket_key).meta?.last_failure).toBeUndefined()
  })

  it('charges the paused run time against the whole-attempt budget (PAU_1i)', async () => {
    const first = runtime({ FAKE_PI_TURNS: '20' })
    const before = await createRouter(first)
    const key = await startWorker(before, first)
    await drainUntilPaused(before, first)
    await first.shutdown()
    const todo = onlyTodo(before)
    todo.paused!.elapsed_ms = options().workerTimeoutMs
    before.state.writeTodo(todo)

    const router = await createRouter(runtime())
    await router.tick(options())
    expect(view(key).meta?.last_failure?.code).toBe('worker_timeout')
    expect(invocations()).toHaveLength(1)
  })

  it('falls back once to a fresh session when the session resume fails before any output (PAU_1j)', async () => {
    const first = runtime({ FAKE_PI_TURNS: '20' })
    const before = await createRouter(first)
    const key = await startWorker(before, first)
    await drainUntilPaused(before, first)
    await first.shutdown()

    const pi = runtime({ FAKE_PI_RESUME_FAIL: '1', FAKE_PI_TURNS: '1', FAKE_PI_TURN_MS: '50' })
    const router = await createRouter(pi)
    await router.tick(options())
    const failing = onlyTodo(router)
    await waitFor(() => !pi.get(failing.worker.run_id!))
    await router.tick(options())
    // Original run, the failed session resume and one fresh-session run.
    await waitFor(() => invocations().length === 3)
    const launches = invocations()
    expect(launches.at(-2)!.argv).toContain('--session')
    expect(launches.at(-1)!.argv).not.toContain('--session')
    const degraded = onlyTodo(router)
    expect(degraded.worker).toMatchObject({ resume_count: 2, resume_mode: 'degraded' })
    expect(view(key).meta?.last_failure).toBeUndefined()
    expect(view(key).meta?.worker_rounds ?? 0).toBe(0)
  })

  it('clears a pause the run outlived and hands the ticket to review (PAU_1k)', async () => {
    const pi = runtime({ FAKE_PI_TURNS: '2', FAKE_PI_TURN_MS: '100' })
    const router = await createRouter(pi)
    const key = await startWorker(router, pi)
    // The pause is recorded but the run ends with exit 0 before it takes effect.
    const todo = onlyTodo(router)
    todo.paused = { reason: 'cutover_paused', phase: 'worker', paused_at: new Date().toISOString(), forced: false, elapsed_ms: 0 }
    router.state.writeTodo(todo)
    await waitFor(() => !pi.get(todo.worker.run_id!))
    await router.tick(options())
    expect(handedOff(key, todo.worktree_path!)).toBe(true)
    expect(onlyTodo(router).paused).toBeUndefined()
  })

  it('does not resume a paused ticket a person moved away and releases its lease (PAU_1k)', async () => {
    const pi = runtime({ FAKE_PI_TURNS: '20' })
    const router = await createRouter(pi)
    const key = await startWorker(router, pi)
    await drainUntilPaused(router, pi)
    TicketBoard.run(workspace, false, board => board.move(key, 'blocked', 'local', '人工暂停'))
    router.draining = false
    await router.tick(options())
    const todo = onlyTodo(router)
    expect(todo.status).toBe('blocked')
    expect(todo.paused).toBeUndefined()
    expect(router.state.listSlots()).toHaveLength(0)
    expect(invocations()).toHaveLength(1)
  })
})
