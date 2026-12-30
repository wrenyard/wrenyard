import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import * as worktrees from '../lib/core/project/worktree-driver.mts'
import type { ResourceBudgetManager } from '../lib/core/resources/budget-manager.mts'
import { TicketRouter, type TicketBotAgent } from '../lib/core/router/engine.mts'
import { workerFiles } from '../lib/core/router/state-store.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { TicketError } from '../lib/core/ticket/types.mts'
import { runGit } from '../lib/core/vcs/git.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { registerProject } from './worktree-git-fixture.ts'

// The clock, process table, Git and Pi are doubles. Router and ticket state persist across restarts.
const processes = vi.hoisted(() => vi.fn<(file: string, args?: readonly string[]) => Promise<{ stdout: string }>>())
vi.mock('node:child_process', async original => {
  const { promisify } = await import('node:util')
  return { ...await original<typeof import('node:child_process')>(), execFile: Object.assign(vi.fn(), { [promisify.custom]: processes }) }
})
vi.mock('../lib/core/vcs/git.mts', () => ({ runGit: vi.fn() }))

type MockProcess = { pid: number; comm: string; args: string; state?: string; winName?: string; winCommand?: string }

function queueProcessTable(...snapshots: readonly (readonly MockProcess[])[]) {
  const queue = [...snapshots]
  let posixStage: { comm: string; args: string; seen: Set<string> } | undefined
  processes.mockImplementation(async (file, args = []) => {
    if (process.platform === 'win32' || file === 'powershell.exe') {
      const next = queue.shift()
      if (!next) throw new Error('unexpected Windows process probe')
      return {
        stdout: JSON.stringify(next.map(row => ({
          Name: row.winName ?? `${row.comm}.exe`,
          CommandLine: row.winCommand ?? row.args,
        }))),
      }
    }
    const kind = args.includes('pid=,stat=,comm=') ? 'comm' : args.includes('pid=,stat=,args=') ? 'args' : undefined
    if (!kind) throw new Error(`unexpected ps args: ${args.join(' ')}`)
    if (!posixStage || posixStage.seen.has(kind)) {
      const next = queue.shift()
      if (!next) throw new Error('unexpected POSIX process probe')
      posixStage = {
        comm: next.map(row => `${row.pid} ${row.state ?? 'S'} ${row.comm}`).join('\n') + '\n',
        args: next.map(row => `${row.pid} ${row.state ?? 'S'} ${row.args}`).join('\n') + '\n',
        seen: new Set(),
      }
    }
    posixStage.seen.add(kind)
    return { stdout: posixStage[kind] }
  })
}
const options = { model: 'fixture/model', reasoningEffort: 'low', workerTimeoutMs: 120000 }
const id = 'abcdef12'
const branch = `wrenyard/${id}`
const base = 'a'.repeat(40)
const candidate = 'b'.repeat(40)
let root: string

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  processes.mockReset()
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

async function setup(error: string) {
  vi.useFakeTimers({ toFake: ['Date'] })
  root = realpathSync(mkdtempSync(join(tmpdir(), 'router-pause-')))
  vi.stubEnv('WRENYARD_STATE_HOME', root)
  const workspace = join(root, 'workspace')
  const worktree = join(root, 'worktrees', id)
  const metadata = join(root, 'worktrees', WORKTREE_METADATA_DIR)
  const checkout = join(root, 'checkout')
  const gitDir = join(checkout, '.git', 'worktrees', id)
  for (const path of [worktree, metadata, gitDir]) mkdirSync(path, { recursive: true })
  writeFileSync(join(worktree, '.git'), `gitdir: ${gitDir}\n`)
  writeFileSync(join(gitDir, 'gitdir'), `${join(worktree, '.git')}\n`)
  writeFileSync(join(gitDir, 'index'), 'fixture index')
  writeFileSync(join(metadata, `${id}.json`), JSON.stringify({ id, project: 'sample', path: worktree }))
  registerProject(workspace, 'sample', checkout, { git: { default_branch: 'main' } })
  const key = TicketBoard.run(workspace, false, board => {
    const ticket = board.create({ title: 'Export monthly totals', project: 'sample' })
    board.claim(ticket.key, { todo_id: id, worktree_id: id, branch })
    board.addSession(ticket.key, { sessionId: `router-${id}-1`, kind: 'router-worker', model: options.model, origin: { by: 'router' } }, 'router')
    return ticket.key
  })
  const view = () => TicketBoard.run(workspace, true, board => board.view(key))
  const launches: AgentRunSpec[] = []
  vi.mocked(runGit).mockImplementation(async (cwd, args) => {
    let stdout = ''
    if (args[0] === 'branch') stdout = cwd === worktree ? branch : 'main'
    if (args[0] === 'for-each-ref') stdout = `refs/heads/main\0${base}\0${checkout}\0`
    if (args[0] === 'rev-parse') stdout = args[1] === 'HEAD' ? launches.length ? candidate : base : join(checkout, '.git')
    if (args.includes('--absolute-git-dir') && cwd === worktree) stdout = gitDir
    if (args.includes('--show-toplevel')) stdout = cwd
    if (args[0] === 'rev-list') stdout = args.includes(`${base}..${candidate}`) ? '1' : '0'
    return { code: 0, stdout, stderr: '' }
  })
  const piId = 'original-session'
  vi.stubEnv('PI_CODING_AGENT_DIR', root)
  const sessionDir = join(root, 'sessions', `--${worktree.replace(/^[/\\]+/, '').replace(/[/\\:]/g, '-')}--`)
  mkdirSync(sessionDir, { recursive: true })
  writeFileSync(join(sessionDir, `session_${piId}.jsonl`), JSON.stringify({ type: 'session', id: piId }) + '\n')
  const start = async (budget?: ResourceBudgetManager, log?: ConstructorParameters<typeof TicketRouter>[5]) => {
    const pi = new AgentExecutor({ readConfig: () => ({}) })
    vi.spyOn(pi, 'run').mockImplementation(async (spec, launch) => {
      await launch?.beforeSpawn?.()
      launches.push(spec)
      writeFileSync(spec.meta.resultFilePath!, JSON.stringify({ run_id: spec.meta.runId, exit_code: 0, session_handle: spec.sessionHandle, model: options.model }))
      return { runId: spec.meta.runId, pid: 100, model: options.model, result: Promise.resolve({ status: 'completed', finalText: '', exitCode: 0, model: options.model, outputStarted: true, timedOut: false, cancelled: false }), cancel: vi.fn(), subscribe: vi.fn() }
    })
    return new TicketRouter(workspace, budget ?? await fixedBudget(), pi, undefined, undefined, log)
  }
  const now = new Date().toISOString()
  const { result_file } = workerFiles(key, id, 1)
  mkdirSync(dirname(result_file), { recursive: true })
  writeFileSync(result_file, JSON.stringify({ run_id: `router-${id}-1`, exit_code: 1, pi_session_id: piId, error, finished_at: now }))
  const router = await start()
  router.state.writeTodo({ id, ticket_key: key, project: 'sample', status: 'in_progress', attempt: 1, worktree_id: id,
    worktree_path: worktree, branch, base_sha: base, candidate_commit: null, verified_commit: null, merged_commit: null,
    worker: { client: 'pi', model: options.model, reasoning_effort: 'low', run_id: `router-${id}-1`, pid: null,
      started_at: now, finished_at: null, exit_code: null, result_file }, error: null, blocked_reason: null, created_at: now, updated_at: now })
  router.state.writeSlot({ todo_id: id, ticket_key: key, project: 'sample', started_at: now, continuation: false })
  return { router, start, view, launches, piId, gitDir, worktree, checkout, workspace, key }
}

function queueWorkerRound(workspace: string, key: string) {
  return TicketBoard.run(workspace, false, board => {
    board.recordGateFailure(key, { code: 'failed_spec_tests', detail: 'The previous Worker round failed.' })
    return board.requestWorkerRound(key, { id: 'round-rework', text: 'Retry the failed Worker round.' }, 3)
  })
}

it.each([false, true])('resumes the same worker session at the deadline and completes handoff (restart: %s)', async restart => {
  const { router, start, view, launches, piId, gitDir } = await setup('HTTP 429 quota exceeded, Retry-After: 300')
  const due = Date.now() + 300000
  await router.tick(options)
  expect(router.state.readTodo(id).paused).toMatchObject({ reason: 'upstream_paused', pause_kind: 'upstream_quota',
    pi_session_id: piId, resume_after: new Date(due).toISOString() })
  expect(router.state.activeSlots()).toHaveLength(0)
  vi.setSystemTime(due - 1)
  const next = restart ? await start() : router
  if (restart) await next.reconcile()
  await next.tick(options)
  expect(launches).toHaveLength(0)
  expect(view().status).toBe('in_progress')
  expect(view().meta?.last_failure).toBeUndefined()
  expect(view().meta?.worker_rounds ?? 0).toBe(0)
  vi.setSystemTime(due)
  await next.tick(options)
  expect(view().meta?.last_failure).toBeUndefined()
  expect(launches).toMatchObject([{ sessionHandle: piId }])
  expect(next.state.readTodo(id).paused).toBeUndefined()
  if (restart) {
    const lock = join(gitDir, 'index.lock')
    writeFileSync(lock, '')
    utimesSync(lock, new Date(), new Date())
    await next.tick(options)
    expect(next.state.readTodo(id).infra_retry?.retry_at).toBe(Date.now() + 5_000)
    vi.setSystemTime(Date.now() + 120_001)
    queueProcessTable([{ pid: 10, comm: 'node', args: 'node server.js' }])
  }
  await next.tick(options)
  expect(next.state.readTodo(id).infra_retry).toBeUndefined()
  expect(launches).toHaveLength(1)
  expect(view().meta?.last_failure).toBeUndefined()
  expect(view().meta).toMatchObject({ attempts: 1, candidate_commit: candidate })
  expect(view().meta?.worker_rounds ?? 0).toBe(0)
  expect(view().sessions).toMatchObject([{ status: 'completed', piSessionId: piId }])
})

it('caps transient Git lock retries at 3 short attempts and immediately blocks as error once exhausted', async () => {
  const { router, start, view, launches, gitDir } = await setup('HTTP 429 quota exceeded, Retry-After: 300')
  await router.tick(options)
  const since = Date.now() + 300_000
  vi.setSystemTime(since)
  const lock = join(gitDir, 'index.lock')
  writeFileSync(lock, '')
  utimesSync(lock, new Date(), new Date(since + 900_000)) // A live writer keeps this lock fresh.
  await router.tick(options)
  const retry = () => router.state.readTodo(id).infra_retry
  expect(retry()).toMatchObject({ since, code: 'git_failed', attempts: 1, retry_at: since + 5_000 })
  const restarted = await start()
  await restarted.reconcile()
  await restarted.tick(options)
  expect(retry()?.attempts).toBe(1)
  for (const [index, delay] of [15_000, 30_000].entries()) {
    vi.setSystemTime(retry()!.retry_at)
    await restarted.tick(options)
    expect(retry()).toMatchObject({ attempts: index + 2, retry_at: Date.now() + delay })
    expect(view().status).toBe('in_progress')
    expect(view().meta?.last_failure).toBeUndefined()
    expect(view().meta?.escalation).toBeUndefined()
  }
  vi.setSystemTime(retry()!.retry_at)
  await restarted.tick(options)
  expect(view()).toMatchObject({
    status: 'blocked',
    blocked_kind: 'system_error',
    blocked_severity: 'error',
    meta: { escalation: { escalatedBy: 'router', reason: '环境阻塞', summary: expect.stringContaining('Git lock') } },
  })
  expect(view().meta?.worker_rounds ?? 0).toBe(0)
  expect(launches).toEqual([])
  expect(retry()).toBeUndefined()
})

it('immediately blocks with warning and auto_resume on overlapping dirty shared checkout without retrying', async () => {
  const { router, view, launches, checkout, workspace, key } = await setup('interrupted')
  const intent = TicketBoard.run(workspace, false, board => {
    // Match completeHandoff: a verified candidate belongs to a finished Worker.
    board.updateSession(key, { sessionId: `router-${id}-1`, status: 'completed' }, 'router')
    return reviewIntentHash(board.handoff(key, candidate, []))
  })
  await router.state.updateTodo(id, todo => Object.assign(todo, { status: 'ready', candidate_commit: candidate,
    verified_commit: candidate, verified_intent: intent, verified_evidence: [],
    delivery_intent: { key: `deliver:${key}:${candidate}`, candidate, target_branch: 'main', target_before: base, rebased: candidate,
      step: 'verified', review_hash: intent, worktree_id: id, branch, input: {} } }))
  const git = vi.mocked(runGit)
  const normal = git.getMockImplementation()!
  git.mockImplementation(async (cwd, args, opts) => {
    if (args[1] === 'HEAD') return { code: 0, stdout: candidate, stderr: '' }
    if (args[0] === 'merge-base' && args[1] === candidate && args[2] === base) return { code: 0, stdout: base, stderr: '' }
    if (args[0] === 'merge-base' && args[1] === base && args[2] === candidate) return { code: 0, stdout: '', stderr: '' }
    if (args[0] === 'diff' && args.includes('--name-only')) return { code: 0, stdout: 'shared.txt\0', stderr: '' }
    if (cwd === checkout && args.includes('status')) return { code: 0, stdout: ' M shared.txt\0', stderr: '' }
    return normal(cwd, args, opts)
  })
  await router.tick(options)
  expect(router.state.readTodo(id).infra_retry).toBeUndefined()
  expect(router.state.readTodo(id)).toMatchObject({ status: 'blocked', delivery_intent: { candidate, step: 'verified' } })
  expect(view()).toMatchObject({
    status: 'blocked',
    blocked_kind: 'dirty_target',
    blocked_severity: 'warning',
    auto_resume: { kind: 'checkout_ready', branch: 'main', paths: ['shared.txt'] },
    meta: { candidate_commit: candidate },
  })
  expect(view().blocked_reason).toContain('shared.txt')
  expect(view().meta?.last_failure).toBeUndefined()
  expect(view().meta?.worker_rounds ?? 0).toBe(0)
  expect(launches).toEqual([])
})

it.each(['rebase-merge', 'rebase-apply', 'MERGE_HEAD'])('protects live Git then removes an orphan lock and aborts %s', async mark => {
  const { router, gitDir } = await setup('interrupted')
  const lock = join(gitDir, 'index.lock')
  writeFileSync(lock, '')
  utimesSync(lock, 0, 0)
  if (mark === 'MERGE_HEAD') writeFileSync(join(gitDir, mark), base)
  else {
    mkdirSync(join(gitDir, mark))
    writeFileSync(join(gitDir, mark, 'head-name'), `refs/heads/${branch}`)
    writeFileSync(join(gitDir, mark, 'orig-head'), base)
  }
  const todo = router.state.readTodo(id)
  queueProcessTable(
    [{ pid: 10, comm: 'git', args: 'git status' }],
    [{ pid: 11, comm: 'node', args: 'node server.js' }],
  )
  await expect(worktrees.preflightWorktree(router.projects, todo)).rejects.toMatchObject({ code: 'worktree_busy' })
  expect(existsSync(lock)).toBe(true)
  await worktrees.preflightWorktree(router.projects, todo)
  expect(existsSync(lock)).toBe(false)
  expect(runGit).toHaveBeenCalledWith(todo.worktree_path, [mark === 'MERGE_HEAD' ? 'merge' : 'rebase', '--abort'], expect.anything())
})

it('rebuilds a damaged managed index only at the verified candidate', async () => {
  const { router, worktree, checkout } = await setup('interrupted')
  const todo = router.state.readTodo(id)
  const git = vi.mocked(runGit)
  const normal = git.getMockImplementation()!
  let rebuilt = false
  git.mockImplementation(async (cwd, args, opts) => {
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' })
    if (!rebuilt && args.includes('status')) return { code: 128, stdout: '', stderr: 'fatal: index file corrupt' }
    if (args.includes(`${candidate}^{commit}`) || args[1] === 'HEAD') return ok(candidate)
    if (args[0] === 'for-each-ref') return ok(`refs/heads/${branch}\0${candidate}\0${worktree}\0`)
    if (args[0] === 'worktree' && args[1] === 'list') return ok(`worktree ${worktree}\0branch refs/heads/${branch}\0\0`)
    if (args[0] === 'worktree' && args[1] === 'add') {
      expect(cwd).toBe(checkout)
      expect(args.slice(-2)).toEqual([worktree, branch])
      expect(existsSync(worktree)).toBe(false)
      mkdirSync(worktree)
      rebuilt = true
    }
    return normal(cwd, args, opts)
  })
  queueProcessTable([{ pid: 10, comm: 'node', args: 'node server.js' }])
  await expect(worktrees.preflightWorktree(router.projects, todo)).resolves.toBeUndefined()
  expect(rebuilt).toBe(false)
  await worktrees.preflightWorktree(router.projects, todo, candidate)
  expect(rebuilt).toBe(true)
})

it('consumes a failed worker request so later ticks settle the same gate failure', async () => {
  const { router, view, workspace, key } = await setup('interrupted')
  queueWorkerRound(workspace, key)
  await router.state.updateTodo(id, todo => { todo.candidate_commit = candidate })
  const failureIds: string[] = []
  router.ticketBot = { gateFailed: (_ticket: unknown, failureId: string) => failureIds.push(failureId), isActive: () => false } as unknown as TicketBotAgent
  vi.spyOn(router.projects, 'withWorktreeLock').mockRejectedValue(new TicketError('worktree_mismatch', 'Expected a managed worktree branch.'))

  await router.tick(options)
  expect(view().meta?.worker_request).toBeUndefined()
  expect(view().meta?.last_failure?.code).toBe('worktree_mismatch')
  expect(view().history.filter(entry => entry.field === 'last_failure')).toHaveLength(2)
  const failureId = view().history.findLast(entry => entry.field === 'last_failure')!.id

  await router.tick(options)
  await router.tick(options)
  expect(view().history.filter(entry => entry.field === 'last_failure')).toHaveLength(2)
  expect(new Set(failureIds)).toEqual(new Set([failureId]))
})

it('retains a worker request while an infrastructure failure is deferred', async () => {
  const { router, view, workspace, key } = await setup('interrupted')
  queueWorkerRound(workspace, key)
  await router.state.updateTodo(id, todo => { todo.candidate_commit = candidate })
  const request = view().meta?.worker_request
  const lock = vi.spyOn(router.projects, 'withWorktreeLock').mockRejectedValue(new TicketError('worktree_busy', 'The worktree is locked.'))

  await router.tick(options)
  expect(view().meta?.worker_request).toEqual(request)
  expect(view().meta?.last_failure).toBeUndefined()
  expect(router.state.readTodo(id).infra_retry).toMatchObject({ attempts: 1, code: 'worktree_busy' })

  vi.setSystemTime(router.state.readTodo(id).infra_retry!.retry_at)
  await router.tick(options)
  expect(lock).toHaveBeenCalledTimes(2)
  expect(view().meta?.worker_request).toEqual(request)
  expect(router.state.readTodo(id).infra_retry).toMatchObject({ attempts: 2, code: 'worktree_busy' })
})

it('hands a conflict to a single Worker under sustained event-loop delay after other work drains', async () => {
  const { start, workspace, key, view, launches } = await setup('interrupted')
  const budget = await fixedBudget()
  const log = vi.fn()
  const router = await start(budget, log)
  queueWorkerRound(workspace, key)
  await router.state.updateTodo(id, todo => { todo.candidate_commit = base })
  const other = budget.tryAcquire('pi-worker', { class: 'worker' })!
  const preflight = vi.spyOn(worktrees, 'preflightWorktree')
  const conflict: worktrees.WorktreeRebaseOutcome = { status: 'conflict', branch: 'main', base, head: base,
    target: candidate, behind: 1, ahead: 1, preserved: 0, conflicts: ['shared.txt'] }
  const rebase = vi.spyOn(worktrees, 'autoRebaseWorktree').mockResolvedValue(conflict)
  for (const sequence of [1, 2]) budget.observeEventLoop({ sequence, sampledAt: performance.now(), count: 100,
    p99Ms: 250, maxMs: 800, elapsedMs: 5_000, lagMs: 0 })
  const comments = () => view().comments.filter(comment => comment.author === 'router' && comment.body.includes('shared.txt'))
  await router.tick(options)
  await router.tick(options)
  expect(router.isQueued(key)).toBe(true)
  expect(log.mock.calls.filter(([, message]) => message === 'Worker admission deferred')).toEqual([
    ['info', 'Worker admission deferred', { key, reason: 'event_loop_delay' }],
  ])
  expect(budget.activePi).toBe(1)
  expect(launches).toEqual([])
  expect(comments()).toEqual([])
  expect(preflight).not.toHaveBeenCalled()
  expect(rebase).not.toHaveBeenCalled()
  const waiting = router.state.readTodo(id)
  expect(waiting.worker_round_id).toBeUndefined()
  expect(existsSync(join(dirname(waiting.worker.result_file), 'worker-prompt-r1.md'))).toBe(false)

  other.release()
  await router.tick(options)
  expect(launches).toHaveLength(1)
  expect(launches[0].systemPrompt).toContain('shared.txt')
  expect(comments()).toHaveLength(1)
  expect(router.isQueued(key)).toBe(false)
  expect(router.state.readTodo(id)).toMatchObject({ worker_round: 1, worker_round_id: 'round-rework' })
  expect(budget.snapshot()).toMatchObject({ controller: { open: false }, eventLoop: { reason: 'event_loop_delay' } })
  expect(budget.tryAcquire('pi-worker', { class: 'worker' })).toBeUndefined()
})

it('still records a worker failure for an ordinary assertion error', async () => {
  const { router, view } = await setup('AssertionError: expected 503 rows')
  await router.tick(options)
  expect(router.state.readTodo(id).paused).toBeUndefined()
  expect(view().meta?.last_failure?.code).toBe('worker_failed')
})

/** A claimed ticket whose dispatch waits in worktree preparation while it holds a Worker reservation. */
async function preparingDispatch() {
  const fixture = await setup('interrupted')
  const budget = await fixedBudget()
  const router = await fixture.start(budget)
  await router.state.updateTodo(id, todo => {
    Object.assign(todo, { status: 'queued', base_sha: '' })
    delete todo.worker.run_id
    todo.worker.started_at = null
  })
  let finish!: () => void
  const prepared = new Promise<void>(resolve => { finish = resolve })
  const prepare = vi.spyOn(worktrees, 'prepareWorktree').mockImplementation(async () => {
    await prepared
    return { path: fixture.worktree, branch, base_sha: base, created: false }
  })
  const poll = { ...options, backgroundDispatch: true }
  await router.tick(poll)
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce())
  expect(budget.activePi).toBe(1)
  return { ...fixture, router, budget, poll, finish }
}

it('releases the reservation of a dispatch that a drain stops before launch and reserves again on resume', async () => {
  const { router, budget, poll, finish, launches } = await preparingDispatch()
  router.draining = true
  const frozen = router.freeze()
  finish()
  await frozen
  expect(await router.state.readSlot(id)).toMatchObject({ paused: true })
  expect(router.state.readTodo(id).status).toBe('queued')
  expect(budget.activePi).toBe(0)
  expect(budget.snapshot().pools['pi-worker'].active).toBe(0)
  expect(launches).toEqual([])

  router.draining = false
  router.resumeStages()
  await router.tick(poll)
  await router.waitForBackground()
  expect(launches).toHaveLength(1)
  expect(budget.activePi).toBe(1)
  expect((await router.state.readSlot(id))?.paused).toBeUndefined()
})

it('releases the reservation when the ticket leaves progress before launch', async () => {
  const { router, budget, finish, launches, workspace, key } = await preparingDispatch()
  TicketBoard.run(workspace, false, board => board.move(key, 'blocked', 'local', 'Stopped by a person'))
  finish()
  await router.waitForBackground()
  expect(budget.activePi).toBe(0)
  expect(launches).toEqual([])
})

it('releases the reservation of a deferred launch and launches on a later poll', async () => {
  const { router, budget, poll, finish, launches } = await preparingDispatch()
  const admission = vi.spyOn(budget, 'canStartWorker').mockReturnValue(false)
  finish()
  await router.waitForBackground()
  expect(router.state.readTodo(id).status).toBe('queued')
  expect(launches).toEqual([])
  expect(budget.activePi).toBe(0)
  admission.mockRestore()
  await router.tick(poll)
  await router.waitForBackground()
  expect(launches).toHaveLength(1)
  expect(budget.activePi).toBe(1)
})

it('reconciles away the reservation of a paused slot', async () => {
  const { router: { state }, workspace } = await setup('interrupted')
  const budget = await fixedBudget()
  const router = new TicketRouter(workspace, budget)
  await state.updateTodo(id, todo => { todo.worker.pid = 4242 })
  rmSync(state.readTodo(id).worker.result_file)
  vi.spyOn(process, 'kill').mockReturnValue(true)
  await router.restoreResources()
  expect(budget.activePi).toBe(1)
  state.writeSlot({ ...(await state.readSlot(id))!, paused: true })
  await router.restoreResources()
  expect(budget.activePi).toBe(0)
})

it('keeps the reservation of a paused Worker while its resume prepares the worktree', async () => {
  const { start, launches } = await setup('HTTP 429 quota exceeded, Retry-After: 300')
  const budget = await fixedBudget()
  const router = await start(budget)
  await router.tick(options)
  vi.setSystemTime(Date.now() + 300_000)
  let finish!: () => void
  const prepared = new Promise<void>(resolve => { finish = resolve })
  const rebase = vi.spyOn(worktrees, 'autoRebaseWorktree').mockImplementationOnce(async () => {
    await prepared
    return { status: 'current', branch: 'main', target: base, base, head: base, behind: 0, ahead: 0, preserved: 0, conflicts: [] }
  })
  await router.tick({ ...options, backgroundDispatch: true })
  await vi.waitFor(() => expect(rebase).toHaveBeenCalledOnce())
  expect(await router.state.readSlot(id)).toMatchObject({ paused: true })
  await router.restoreResources()
  expect(budget.activePi).toBe(1)
  finish()
  await router.waitForBackground()
  expect(launches).toHaveLength(1)
})
