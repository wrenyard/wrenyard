import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { TicketRouter } from '../lib/core/router/engine.mts'
import { workerFiles } from '../lib/core/router/state-store.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { runGit } from '../lib/core/vcs/git.mts'
import { PiRuntimeService, type PiLaunchSpec } from '../lib/daemon/execution/pi-runtime-service.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { registerProject } from './worktree-git-fixture.ts'

// Source: upstream quota pause and auto-resume spec. Only Git and Pi are doubles.
vi.mock('../lib/core/vcs/git.mts', () => ({ runGit: vi.fn(), runGitSync: vi.fn() }))
const options = { model: 'fixture/model', reasoningEffort: 'low', workerTimeoutMs: 120000 }
const id = 'abcdef12'
const branch = `wrenyard/${id}`
const base = 'a'.repeat(40)
const candidate = 'b'.repeat(40)
let root: string

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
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
  for (const path of [worktree, metadata, join(checkout, '.git')]) mkdirSync(path, { recursive: true })
  writeFileSync(join(metadata, `${id}.json`), JSON.stringify({ id, project: 'sample', path: worktree }))
  registerProject(workspace, 'sample', checkout, { git: { default_branch: 'main' } })
  const key = TicketBoard.run(workspace, false, board => {
    const ticket = board.create({ title: 'Export monthly totals', project: 'sample' })
    board.claim(ticket.key, { todo_id: id, worktree_id: id, branch })
    board.addSession(ticket.key, { sessionId: `router-${id}-1`, kind: 'router-worker', model: options.model, origin: { by: 'router' } }, 'router')
    return ticket.key
  })
  const view = () => TicketBoard.run(workspace, true, board => board.view(key))
  const launches: PiLaunchSpec[] = []
  vi.mocked(runGit).mockImplementation(async (cwd, args) => {
    let stdout = ''
    if (args[0] === 'branch') stdout = cwd === worktree ? branch : 'main'
    if (args[0] === 'for-each-ref') stdout = `refs/heads/main\0${base}\0${checkout}\0`
    if (args[0] === 'rev-parse') stdout = args[1] === 'HEAD' ? launches.length ? candidate : base : join(checkout, '.git')
    if (args.includes('--show-toplevel')) stdout = cwd
    if (args[0] === 'rev-list') stdout = args.includes(`${base}..${candidate}`) ? '1' : '0'
    return { code: 0, stdout, stderr: '' }
  })
  const piId = 'original-session'
  vi.stubEnv('PI_CODING_AGENT_DIR', root)
  const sessionDir = join(root, 'sessions', `--${worktree.replace(/^[/\\]+/, '').replace(/[/\\:]/g, '-')}--`)
  mkdirSync(sessionDir, { recursive: true })
  writeFileSync(join(sessionDir, `session_${piId}.jsonl`), JSON.stringify({ type: 'session', id: piId }) + '\n')
  const start = async () => {
    const pi = new PiRuntimeService({ readConfig: () => ({}) })
    vi.spyOn(pi, 'launch').mockImplementation(async spec => {
      launches.push(spec)
      writeFileSync(spec.resultFilePath, JSON.stringify({ run_id: spec.runId, exit_code: 0, pi_session_id: spec.resumeSessionId, model: options.model }))
      return { runId: spec.runId, pid: 100, model: options.model, wait: vi.fn(), kill: vi.fn(), subscribe: vi.fn() }
    })
    return new TicketRouter(workspace, await fixedBudget(), pi)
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
  return { router, start, view, launches, piId }
}

it.each([false, true])('resumes the same worker session at the deadline and completes handoff (restart: %s)', async restart => {
  const { router, start, view, launches, piId } = await setup('HTTP 429 quota exceeded, Retry-After: 300')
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
  expect(launches).toMatchObject([{ resumeSessionId: piId }])
  expect(next.state.readTodo(id).paused).toBeUndefined()
  await next.tick(options)
  expect(view().meta?.last_failure).toBeUndefined()
  expect(view().meta).toMatchObject({ attempts: 1, candidate_commit: candidate })
  expect(view().meta?.worker_rounds ?? 0).toBe(0)
  expect(view().sessions).toMatchObject([{ status: 'completed', piSessionId: piId }])
})

it('still records a worker failure for an ordinary assertion error', async () => {
  const { router, view } = await setup('AssertionError: expected 503 rows')
  await router.tick(options)
  expect(router.state.readTodo(id).paused).toBeUndefined()
  expect(view().meta?.last_failure?.code).toBe('worker_failed')
})
