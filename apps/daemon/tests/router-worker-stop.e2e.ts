import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketRouter } from '../lib/core/router/engine.mts'
import type { RouterOptions, RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import { installFakePi, processAlive, waitFor } from './fake-pi.ts'
import { fixedBudget } from './resource-fixtures.ts'

// Source: the 2026-12-10 investigation of a Router that stopped a live Worker while Git rebased the
// workspace. Only the model is scripted: a `hang` Worker never ends until the runtime kills its group.

let root: string
let workspace: string
let fakePi: string
const runtimes: PiRuntimeService[] = []

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const readConfig = () => ({ models: { worker: { model: 'hang/worker', reasoningEffort: 'medium' as const } } })
const options = (overrides: Partial<RouterOptions> = {}): RouterOptions => ({
  model: 'hang/worker', reasoningEffort: 'medium', workerTimeoutMs: 120_000, ...overrides,
})

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'router-worker-stop-')))
  workspace = join(root, 'workspace')
  fakePi = installFakePi(root)
  const checkout = join(root, 'checkout')
  mkdirSync(join(workspace, 'projects', 'app'), { recursive: true })
  git(root, 'init', '-q', '-b', 'main', checkout)
  git(checkout, '-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '-q', '--allow-empty', '-m', 'chore: initialize repository')
  writeFileSync(join(workspace, 'projects', 'app', 'app.fmproj'), JSON.stringify({ name: 'app', description: 'Test project',
    hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi-agent'))
})

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(runtime => runtime.shutdown()))
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function runtime(): PiRuntimeService {
  const created = new PiRuntimeService({ readConfig, env: { ...process.env, PI_CODING_AGENT_DIR: join(root, 'pi-agent') }, resolveExecutable: async () => fakePi })
  runtimes.push(created)
  return created
}

async function createRouter(pi: PiRuntimeService): Promise<TicketRouter> {
  return new TicketRouter(workspace, await fixedBudget(), pi)
}

const view = (key: string) => TicketBoard.run(workspace, true, board => board.view(key))

function createTicket(title: string): { key: string; file: string } {
  const key = TicketBoard.run(workspace, false, board => board.create({ title, project: 'app', type: 'task', status: 'todo' })).key
  return { key, file: join(workspace, 'tickets', `${key}.json`) }
}

/** Dispatch one ticket and wait until its Worker opened its pi session. `unclaimed` is its ticket file from before. */
async function startWorker(router: TicketRouter, pi: PiRuntimeService, title = 'Keep the Worker running') {
  const { key, file } = createTicket(title)
  const unclaimed = readFileSync(file, 'utf8')
  expect((await router.tick(options())).picked_up).toEqual([key])
  const [todo] = router.state.listTodos()
  await waitFor(async () => processAlive(todo!.worker.pid!) && !!(await pi.runRecord(workspace, todo!.worker.run_id!))?.session.id)
  expect(pi.get(todo!.worker.run_id!)).toBeDefined()
  return { key, file, todo: todo!, unclaimed }
}

/** The state marks Git keeps in its directory between the steps of a rebase or a merge. */
const GIT_STATES = [
  { layout: 'repository', mark: 'rebase-merge' }, { layout: 'repository', mark: 'rebase-apply' },
  { layout: 'repository', mark: 'MERGE_HEAD' }, { layout: 'linked worktree', mark: 'rebase-merge' },
] as const

/** Make the workspace a Git repository and return the directory that holds its state. */
function initWorkspace(layout: 'repository' | 'linked worktree'): string {
  if (layout === 'linked worktree') git(root, 'init', '-q', '--separate-git-dir=' + join(root, 'workspace-git'), '-b', 'main', workspace)
  else git(root, 'init', '-q', '-b', 'main', workspace)
  return git(workspace, 'rev-parse', '--absolute-git-dir')
}

function enterGitState(gitDir: string, mark: string): void {
  // A merge keeps a file that names the other head; a rebase keeps directories.
  if (mark === 'MERGE_HEAD') writeFileSync(join(gitDir, mark), `${'0'.repeat(40)}\n`)
  else mkdirSync(join(gitDir, mark))
}

describe('Router tick during a workspace rebase or merge', () => {
  it.each(GIT_STATES)('skips the tick while the workspace $layout holds $mark and keeps the live Worker', async ({ layout, mark }) => {
    const gitDir = initWorkspace(layout)
    const pi = runtime()
    const router = await createRouter(pi)
    const running = await startWorker(router, pi)
    const queued = createTicket('Waiting for a free slot')
    const waiting = readFileSync(queued.file, 'utf8')
    // While Git replays the workspace commits, tickets/ shows the ticket from before the Router claimed it.
    writeFileSync(running.file, running.unclaimed)
    enterGitState(gitDir, mark)

    expect(await router.tick({ ...options(), dryRun: true })).toMatchObject({ picked_up: [], skipped: 'git_operation' })
    expect(await router.tick(options())).toMatchObject({ picked_up: [], skipped: 'git_operation' })

    // The tick read no ticket: it dispatched nothing and left the Worker and its record as they were.
    expect(readFileSync(running.file, 'utf8')).toBe(running.unclaimed)
    expect(readFileSync(queued.file, 'utf8')).toBe(waiting)
    expect(router.state.listSlots()).toHaveLength(1)
    expect(router.state.readTodo(running.todo.id)).toMatchObject({ status: 'in_progress', worker: { run_id: running.todo.worker.run_id, pid: running.todo.worker.pid } })
    expect(pi.get(running.todo.worker.run_id!)).toBeDefined()
    expect(processAlive(running.todo.worker.pid!)).toBe(true)
  })

  it('schedules again once Git finished with the workspace', async () => {
    const gitDir = initWorkspace('repository')
    const pi = runtime()
    const router = await createRouter(pi)
    const running = await startWorker(router, pi)
    const queued = createTicket('Waiting for a free slot')
    enterGitState(gitDir, 'rebase-merge')
    expect(await router.tick(options())).toMatchObject({ picked_up: [], skipped: 'git_operation' })

    rmSync(join(gitDir, 'rebase-merge'), { recursive: true })

    expect(await router.tick(options())).toMatchObject({ picked_up: [queued.key] })
    expect(processAlive(running.todo.worker.pid!)).toBe(true)
    expect(router.state.readTodo(running.todo.id).status).toBe('in_progress')
    expect(router.state.listSlots()).toHaveLength(2)
  })
})

describe('Router worker stop reason', () => {
  const resultOf = (todo: RuntimeTodoRecord) => JSON.parse(readFileSync(todo.worker.result_file, 'utf8')) as Record<string, unknown>

  // Before the fix every Router stop was recorded as a user cancellation.
  it('records the stop of a Worker whose ticket left in progress as a system cancellation, not a user one', async () => {
    const pi = runtime()
    const router = await createRouter(pi)
    const { key, todo } = await startWorker(router, pi)
    TicketBoard.run(workspace, false, board => board.move(key, 'blocked', 'local', '人工暂停'))

    await router.tick(options())

    expect(resultOf(todo)).toMatchObject({ cancelled: true, cancel_reason: 'system' })
    expect(processAlive(todo.worker.pid!)).toBe(false)
    expect(pi.get(todo.worker.run_id!)).toBeUndefined()
    expect(router.state.readTodo(todo.id).status).toBe('blocked')
    expect(view(key).sessions).toMatchObject([{ sessionId: todo.worker.run_id, status: 'interrupted' }])
  })

  it('records the interrupt of a Worker session by a person as a user cancellation', async () => {
    const pi = runtime()
    const router = await createRouter(pi)
    const { key, todo } = await startWorker(router, pi)
    const sessions = new TicketSessionService(workspace, router.projects, pi,
      () => normalizeWrenyardServiceConfig({ models: { worker: { model: 'hang/worker' } } }, { configDir: workspace }))

    expect(await sessions.interrupt(key, todo.worker.run_id!)).toMatchObject({ status: 'interrupted', piSessionId: expect.stringMatching(/^pi-session-hang-/) })

    expect(resultOf(todo)).toMatchObject({ cancelled: true, cancel_reason: 'user' })
    expect(processAlive(todo.worker.pid!)).toBe(false)
  })
})
