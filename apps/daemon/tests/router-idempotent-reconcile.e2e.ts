import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveWrenyardStateRoot, workspaceHash } from '@wrenyard/paths'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { workerFiles } from '../lib/core/router/state-store.mts'
import type { RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { processIdentity, RunRegistry } from '../lib/daemon/execution/run-registry.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { installFakePi, processAlive, waitFor } from './fake-pi.ts'
import { fixedBudget } from './resource-fixtures.ts'

// Source: the Router level-triggered reconcile spec (2026-12-10), invariants 1 and 2. Only pi is scripted.

let root: string
let workspace: string
let runtime: PiRuntimeService
let service: TicketRouterService

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, models: { worker: { model: 'hang/worker', reasoningEffort: 'medium' } } },
  { configDir: workspace })
const tick = () => service.operations['router.tick']({ model: 'hang/worker', reasoningEffort: 'medium', workerTimeoutMs: 120_000 })
const ticketFile = (key: string) => join(workspace, 'tickets', `${key}.json`)
const filesOf = (keys: string[]) => keys.map(key => readFileSync(ticketFile(key), 'utf8'))
const view = (key: string) => TicketBoard.run(workspace, true, board => board.view(key))
const running = (key: string) => (view(key).sessions ?? []).filter(ref => ref.status === 'running').map(ref => ref.sessionId)
const sessionStatus = (key: string, sessionId: string) => view(key).sessions?.find(ref => ref.sessionId === sessionId)?.status

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'router-reconcile-')))
  workspace = join(root, 'workspace')
  const fakePi = installFakePi(root)
  const checkout = join(root, 'checkout')
  mkdirSync(join(workspace, 'projects', 'app'), { recursive: true })
  git(root, 'init', '-q', '-b', 'main', checkout)
  git(checkout, '-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '-q', '--allow-empty', '-m', 'chore: initialize repository')
  writeFileSync(join(workspace, 'projects', 'app', 'app.fmproj'), JSON.stringify({ name: 'app', description: 'Test project',
    hosts: { [hostname()]: checkout, 'other-device': checkout }, git: { remote: checkout, default_branch: 'main' } }))
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi-agent'))
  // The daemon's own wiring: the Router service, the ticket handlers and the session service they register.
  runtime = new PiRuntimeService({ readConfig, env: { ...process.env, PI_CODING_AGENT_DIR: join(root, 'pi-agent') }, resolveExecutable: async () => fakePi })
  service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
  registerTicketHandlers(new RpcRouter(), service, runtime, readConfig)
})

afterEach(async () => {
  vi.useRealTimers()
  await service.stop()
  await runtime.shutdown()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function createTicket(title: string, extra: Partial<Parameters<TicketBoard['create']>[0]> = {}): string {
  return TicketBoard.run(workspace, false, board => board.create({ title, project: 'app', type: 'task', status: 'todo', ...extra })).key
}

const CRASHED = 'The worker crashed before it could commit.'

/**
 * The execution record of the first dispatch of `key` as this device wrote it: a claimed ticket, a Worker process that
 * already exited, no lease and no registered run. `blocked` is the tear a crashed Router leaves behind.
 */
async function dispatchRecord(key: string, status: 'blocked' | 'done'): Promise<RuntimeTodoRecord> {
  const child = spawn(process.execPath, ['-e', ''])
  await once(child, 'exit')
  const id = randomBytes(4).toString('hex')
  const now = new Date().toISOString()
  const todo: RuntimeTodoRecord = { id, ticket_key: key, project: 'app', status, attempt: 1, worktree_id: id, worktree_path: join(root, 'state', 'worktrees', id),
    branch: `wrenyard/${id}`, base_sha: '', candidate_commit: null, verified_commit: null, merged_commit: null,
    error: status === 'blocked' ? CRASHED : null, blocked_reason: status === 'blocked' ? CRASHED : null, created_at: now, updated_at: now,
    worker: { client: 'pi', model: 'hang/worker', reasoning_effort: 'medium', pid: child.pid!, started_at: now, finished_at: null, exit_code: null,
      run_id: `router-${id}-1`, ...workerFiles(key, id, 1) } }
  TicketBoard.run(workspace, false, board => board.claim(key, { todo_id: id, worktree_id: id, branch: todo.branch }))
  service.engine.state.writeTodo(todo)
  return todo
}

/** A Worker session the board shows running, and nothing else: no file, no record and no registration on this device. */
function recordedRunning(key: string, sessionId: string, piSessionId?: string): void {
  TicketBoard.run(workspace, false, board => board.addSession(key, { sessionId, kind: 'router-worker', model: 'hang/worker', status: 'running',
    ...(piSessionId && { piSessionId }), origin: { by: 'router' } }, 'router'))
}

/** The Worker session of the first attempt of `todo`, still shown running, with the result its run left on this device, if any. */
function leftRunning(key: string, todoId: string, result?: Record<string, unknown>, piSessionId?: string): string {
  const sessionId = `router-${todoId}-1`
  if (result) {
    const { result_file } = workerFiles(key, todoId, 1)
    mkdirSync(dirname(result_file), { recursive: true })
    writeFileSync(result_file, JSON.stringify({ run_id: sessionId, started_at: new Date().toISOString(), finished_at: new Date().toISOString(), ...result }))
  }
  recordedRunning(key, sessionId, piSessionId)
  return sessionId
}

describe('Router Worker sessions whose runs stopped', () => {
  it('settles every zombie session of this device in one tick by the facts, and writes nothing on the next tick', async () => {
    const endings = [
      { ended: 'died without a result', result: undefined, status: 'interrupted' },
      { ended: 'exited with code 0', result: { exit_code: 0, pi_session_id: 'pi-session-finished' }, status: 'completed' },
      { ended: 'exited with code 1', result: { exit_code: 1 }, status: 'failed' },
    ]
    const settled: { key: string; sessionId: string; status: string }[] = []
    for (const ending of endings) {
      const key = createTicket(`Worker ${ending.ended}`)
      const todo = await dispatchRecord(key, 'blocked')
      settled.push({ key, sessionId: leftRunning(key, todo.id, ending.result), status: ending.status })
    }
    // A run the previous daemon slot still holds is alive, whatever this process knows about it.
    const held = createTicket('Worker under the previous slot')
    TicketBoard.run(workspace, false, board => board.move(held, 'in_progress', 'local'))
    const heldId = randomBytes(4).toString('hex')
    const heldSession = leftRunning(held, heldId)
    await new RunRegistry().write(workspace, { run_id: heldSession, owner: { kind: 'worker', ref: heldId }, daemon: await processIdentity(process.pid), cwd: root, pgid: null,
      session: { id: 'pi-session-held' }, started_at: new Date().toISOString(), state: 'running', result_file: workerFiles(held, heldId, 1).result_file })
    // A coding session a person opened in the ticket ends by its own result file.
    const external = createTicket('Working session opened in the ticket')
    TicketBoard.run(workspace, false, board => board.move(external, 'in_progress', 'local'))
    TicketBoard.run(workspace, false, board => board.addSession(external, { sessionId: 'working-session', kind: 'worker', model: 'hang/worker', status: 'running', origin: { by: 'user' } }, 'local'))
    const sessionRoot = join(resolveWrenyardStateRoot(), 'ticket-sessions', workspaceHash(workspace))
    const sessionDir = join(sessionRoot, external, createHash('sha256').update(JSON.stringify([sessionRoot, external, 'working-session'])).digest('hex'))
    mkdirSync(sessionDir, { recursive: true })
    writeFileSync(join(sessionDir, 'result.json'), JSON.stringify({ exit_code: 0, pi_session_id: 'pi-session-external', model: 'ok/worker' }))

    await tick()
    for (const { key, sessionId, status } of settled) expect(sessionStatus(key, sessionId)).toBe(status)
    expect(running(held)).toEqual([heldSession])
    expect(view(external).sessions).toMatchObject([{ sessionId: 'working-session', status: 'completed', piSessionId: 'pi-session-external' }])

    // A second tick finds everything settled and writes nothing.
    const keys = [...settled.map(item => item.key), held, external]
    const once = filesOf(keys)
    await tick()
    expect(filesOf(keys)).toEqual(once)
  })

  it('leaves the running sessions of cross-device tickets as they are', async () => {
    const elsewhere = createTicket('Runs on another device', { env: 'other-device' })
    const unassigned = createTicket('Names no device')
    for (const key of [elsewhere, unassigned]) {
      TicketBoard.run(workspace, false, board => board.move(key, 'in_progress', 'local'))
      recordedRunning(key, `router-${randomBytes(4).toString('hex')}-1`)
    }
    // A ticket written before devices were assigned carries no env at all.
    const record = JSON.parse(readFileSync(ticketFile(unassigned), 'utf8')) as Record<string, unknown>
    delete record.env
    writeFileSync(ticketFile(unassigned), JSON.stringify(record, null, 2) + '\n')
    const keys = [elsewhere, unassigned]
    const before = filesOf(keys)

    await tick()

    for (const key of keys) expect(view(key).sessions?.map(ref => ref.status)).toEqual(['running'])
    expect(filesOf(keys)).toEqual(before)
  })

  it('settles the stopped session of an earlier round before a new worker session starts', async () => {
    const key = createTicket('Second round in the same worktree')
    const earlier = await dispatchRecord(key, 'blocked')
    const stale = leftRunning(key, earlier.id)
    // The round went back to todo with its session still showing running.
    TicketBoard.run(workspace, false, board => board.move(key, 'todo', 'local', '退回待办'))

    await tick()

    const [todo] = service.engine.state.listTodos()
    await waitFor(async () => !!todo?.worker.pid && processAlive(todo.worker.pid) && !!(await runtime.runRecord(workspace, todo.worker.run_id!))?.session.id)
    expect(todo).toMatchObject({ id: earlier.id, attempt: 2, status: 'in_progress' })
    expect(view(key)).toMatchObject({ status: 'in_progress', meta: { attempts: 2, worktree_id: earlier.worktree_id, todo_id: earlier.id } })
    expect(sessionStatus(key, stale)).toBe('interrupted')
    expect(running(key)).toEqual([todo!.worker.run_id])
  })
})

describe('Router ledger reconcile of a ticket and its execution record', () => {
  it('returns a stalled ticket to todo once the grace period passed, blocks it the next time, and leaves a record that recovered alone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T12:00:00Z'))
    // An open blocker keeps a ticket that returns to todo from being dispatched right away.
    const gate = createTicket('Holds the dispatch of the tickets below')
    const stalled = createTicket('Record stopped, ticket stuck', { blocked_by: [gate] })
    const record = await dispatchRecord(stalled, 'blocked')
    const finished = createTicket('Record finished, ticket stuck', { blocked_by: [gate] })
    await dispatchRecord(finished, 'done')
    const recovered = createTicket('Record recovered in time', { blocked_by: [gate] })
    const healing = await dispatchRecord(recovered, 'blocked')

    // The first sight only starts the clock.
    await tick()
    expect(service.engine.state.readTodo(record.id).ledger_stale_since).toBe('2026-12-10T12:00:00.000Z')
    expect(view(stalled).status).toBe('in_progress')

    // The record of the third ticket is consistent again before the grace period ends.
    service.engine.state.writeTodo({ ...service.engine.state.readTodo(healing.id), status: 'in_progress', error: null, blocked_reason: null })
    vi.setSystemTime(new Date('2026-12-10T12:01:00Z'))
    await tick()
    for (const key of [stalled, finished, recovered]) expect(view(key).status).toBe('in_progress')

    vi.setSystemTime(new Date('2026-12-10T12:02:00Z'))
    await tick()
    expect(view(stalled)).toMatchObject({ status: 'todo', meta: { attempts: 1, worktree_id: record.worktree_id, todo_id: record.id } })
    expect(view(stalled).comments.at(-1)).toMatchObject({ author: 'router', body: '本机执行记录已停止但单据仍在进行中，已自动退回待办续做，保留工作树。' })
    expect(service.engine.state.readTodo(record.id).ledger_stale_since).toBeUndefined()
    expect(view(finished)).toMatchObject({ status: 'blocked', blocked_reason: expect.stringContaining('缺少有效的合入提交') })
    expect(view(recovered).status).toBe('in_progress')
    expect(service.engine.state.readTodo(healing.id).ledger_stale_since).toBeUndefined()

    // The same stall again with no candidate since that return: the ticket is blocked with the record's own reason.
    TicketBoard.run(workspace, false, board => board.move(stalled, 'in_progress', 'local'))
    await tick()
    vi.setSystemTime(new Date('2026-12-10T12:04:00Z'))
    await tick()
    expect(view(stalled)).toMatchObject({ status: 'blocked', blocked_reason: CRASHED })
    expect(view(stalled).comments.at(-1)).toMatchObject({ author: 'router', body: '本机执行记录已停止，退回待办后仍未产出新候选，单据转为受阻。' })
  })

  // A restored board snapshot can still hold the pre-rebase candidate after delivery and cleanup.
  it('restores finished tickets only when their delivery branch contains the recorded commit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const checkout = join(root, 'checkout')
    const base = git(checkout, 'rev-parse', 'main')
    git(checkout, 'checkout', '-qb', 'release')
    git(checkout, '-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '-q', '--allow-empty', '-m', 'fix: deliver change')
    const merged = git(checkout, 'rev-parse', '--short=8', 'HEAD')
    git(checkout, '-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '-q', '--allow-empty', '-m', 'fix: advance release')
    git(checkout, 'checkout', '-q', 'main')

    // A custom delivery target reads Git, so only an asynchronous transaction accepts it.
    const { key: review } = await TicketBoard.mutateAsync(workspace, board =>
      board.create({ title: 'Delivered to release', project: 'app', type: 'task', status: 'todo', deliver_to: 'release' }))
    const progress = createTicket('Delivered to main')
    const missing = createTicket('Only delivered to another branch')
    const unknown = createTicket('Recorded commit unavailable')
    for (const [key, commit] of [[review, merged], [progress, base], [missing, merged], [unknown, 'deadbeef']]) {
      const todo = await dispatchRecord(key, 'done')
      service.engine.state.writeTodo({ ...todo, worktree_path: null, merged_commit: commit })
      TicketBoard.run(workspace, false, board => {
        const candidate = board.handoff(key, key === progress ? merged : base)
        if (key === review) {
          board.recordReview(key, base, reviewIntentHash(candidate), {
            whatChanged: 'Changed the release', whatVerified: 'Checked the change', decisionNeeded: true, reason: 'Confirm delivery',
          }, [])
        } else if (key !== progress) board.handOffFailure(key, 'The candidate needs a decision.')
      })
    }

    await tick()
    expect(view(review).status).toBe('in_progress')
    expect(view(missing).status).toBe('in_progress')
    expect(service.engine.state.listTodos().every(todo => todo.status === 'done')).toBe(true)
    vi.setSystemTime(Date.now() + 120_000)
    await tick()

    expect(view(review)).toMatchObject({ status: 'done', resolution: 'done',
      meta: { commit: merged, merged_branch: 'release', candidate_commit: null, worktree_id: null } })
    expect(view(review).comments.at(-1)).toMatchObject({ author: 'system', body: expect.stringContaining(`release @${merged}`) })
    expect(view(progress)).toMatchObject({ status: 'done', meta: { commit: base, merged_branch: 'main', candidate_commit: null } })
    expect(view(missing)).toMatchObject({ status: 'blocked', blocked_reason: expect.stringContaining(`main 未包含提交 ${merged}`) })
    expect(view(unknown)).toMatchObject({ status: 'blocked', blocked_reason: expect.stringContaining('无法核验') })
    const keys = [review, progress, missing, unknown]
    const settled = filesOf(keys)
    await tick()
    expect(filesOf(keys)).toEqual(settled)
  })

  it('settles neither a paused session nor a stalled record while draining', async () => {
    // A Worker paused for a cutover: its record holds the pause checkpoint and its lease, and its session waits for the resume.
    const paused = createTicket('Paused for the cutover')
    const checkpoint = await dispatchRecord(paused, 'blocked')
    const now = new Date().toISOString()
    const pauseResult = { run_id: checkpoint.worker.run_id, exit_code: null, cancelled: true, cancel_reason: 'pause', pi_session_id: 'pi-session-paused',
      model: 'hang/worker', started_at: now, finished_at: now }
    mkdirSync(dirname(checkpoint.worker.result_file), { recursive: true })
    writeFileSync(checkpoint.worker.result_file, JSON.stringify(pauseResult))
    Object.assign(checkpoint, { status: 'in_progress', error: null, blocked_reason: null,
      paused: { reason: 'cutover_paused', phase: 'worker', paused_at: now, forced: false, elapsed_ms: 1000, pi_session_id: 'pi-session-paused' } })
    Object.assign(checkpoint.worker, { interrupted: true, finished_at: now, pi_session_id: 'pi-session-paused' })
    service.engine.state.writeTodo(checkpoint)
    service.engine.state.writeSlot({ todo_id: checkpoint.id, ticket_key: paused, project: 'app', started_at: now, paused: true })
    const pausedSession = leftRunning(paused, checkpoint.id, undefined, 'pi-session-paused')
    // A stalled record whose grace period already passed before the drain.
    const stalled = createTicket('Stalled before the drain')
    const record = await dispatchRecord(stalled, 'blocked')
    const staleSince = new Date(Date.now() - 180_000).toISOString()
    service.engine.state.writeTodo({ ...service.engine.state.readTodo(record.id), ledger_stale_since: staleSince })

    await service.drain()
    const keys = [paused, stalled]
    const before = filesOf(keys)
    await tick()

    expect(filesOf(keys)).toEqual(before)
    expect(view(paused).sessions).toMatchObject([{ sessionId: pausedSession, status: 'running' }])
    expect(view(stalled).status).toBe('in_progress')
    expect(service.engine.state.readTodo(record.id).ledger_stale_since).toBe(staleSince)
  })
})
