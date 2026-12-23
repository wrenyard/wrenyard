import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { WRENYARD_PROTOCOL_VERSION } from '@wrenyard/control/transport'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runWrenyardCli } from '../../cli/src/index.mts'
import type { WorktreeRootConfig } from '../lib/config/worktree-roots.mts'
import { discoverProjects, invalidateProjectCache } from '../lib/core/project/loader.mts'
import { bootstrapWorktree } from '../lib/core/project/worktree-driver.mts'
import { TicketRouter } from '../lib/core/router/engine.mts'
import type { RouterOptions } from '../lib/core/router/types.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { TicketError } from '../lib/core/ticket/types.mts'
import { createIpcServer, type IpcServer } from '../lib/control/ipc-server.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { readProcessIdentity } from '../lib/server/handlers/core.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { installFakePi, waitFor } from './fake-pi.ts'
import { fixedBudget } from './resource-fixtures.ts'
import { addSubmodule, commit, git, initRepo, registerProject, useLocalSubmodules } from './worktree-git-fixture.ts'

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, symlink: vi.fn(fs.symlink) }
})

const role = { model: 'ok/worker', reasoningEffort: 'low' } as const
const options: RouterOptions = { ...role, workerTimeoutMs: 120_000 }
const day = 24 * 60 * 60 * 1000
let root: string
let workspace: string
let checkout: string
let state: string
let router: TicketRouter
let runtime: PiRuntimeService
let rpc: RpcRouter
let ipc: IpcServer | undefined
let worktreeConfig: WorktreeRootConfig | undefined
let log: ReturnType<typeof vi.fn<(level: 'info' | 'warn', message: string, meta?: unknown) => void>>

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-pool-')))
  workspace = join(root, 'workspace')
  state = join(root, 'state')
  worktreeConfig = undefined
  checkout = initRepo(root, 'checkout')
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  useLocalSubmodules()
  const executable = installFakePi(root)
  runtime = new PiRuntimeService({
    readConfig: () => ({ models: { default: role, worker: role } }),
    env: { ...process.env, PI_CODING_AGENT_DIR: join(root, 'pi'), FAKE_PI_ARGV_LOG: join(root, 'worker-args') },
    resolveExecutable: async () => executable,
  })
  log = vi.fn()
  router = new TicketRouter(workspace, await fixedBudget(4), runtime, undefined, undefined, log, () => worktreeConfig)
  rpc = new RpcRouter()
  registerProjectHandlers(rpc, { workspaceRoot: workspace }, router.projects)
  rpc.register('health.ping', () => ({ ok: true as const, uptimeMs: 0, protocolVersion: WRENYARD_PROTOCOL_VERSION, identity: readProcessIdentity() }))
  vi.stubEnv('WRENYARD_IPC_PATH', join(root, 'test.sock'))
})

afterEach(async () => {
  await ipc?.close()
  ipc = undefined
  await runtime.shutdown()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

const board = <T,>(action: (board: TicketBoard) => T) => TicketBoard.run(workspace, false, action)
const view = (key: string) => board(board => board.view(key))
const tick = () => router.tick(options)
const slot = (id: string) => router.projects.readPoolSlot(id)
const metadata = (id: string) => join(state, 'worktrees', WORKTREE_METADATA_DIR, `${id}.json`)
const createTicket = (title: string, project = 'app') => board(board => board.create({ title, project, status: 'todo' })).key
const bound = (key: string) => {
  const { worktree_id, todo_id, branch } = view(key).meta!
  return { id: worktree_id!, todoId: todo_id!, branch: branch!, path: slot(worktree_id!)?.path ?? router.projects.worktreePath(worktree_id!) }
}

function configurePool(pool: number | undefined, bootstrap?: { copy?: string[]; symlink?: string[] }) {
  registerProject(workspace, 'app', checkout, { worktree: { pool, bootstrap } })
  invalidateProjectCache()
}

function age(id: string, days = 8) {
  writeFileSync(metadata(id), JSON.stringify({ ...slot(id), created_at: new Date(Date.now() - days * day).toISOString() }))
}

async function close(key: string) {
  board(board => {
    if (board.view(key).status === 'in_progress') board.move(key, 'blocked', 'local', 'Stop work before closing')
    board.move(key, 'done', 'local', undefined, 'wontfix', true)
  })
  await tick()
  expect(view(key).meta?.worktree_id).toBeNull()
}

async function expectDestroyed(id: string, path: string) {
  expect(existsSync(path)).toBe(false)
  expect(existsSync(metadata(id))).toBe(false)
  expect((await router.projects.registeredWorktrees(checkout)).some(entry => entry.path === path)).toBe(false)
}

async function connectCli() {
  ipc = await createIpcServer({ path: process.env.WRENYARD_IPC_PATH!, onMessage: request => rpc.handleMessage(request) })
}
const cli = (...args: string[]) => runWrenyardCli(['project', 'worktree', ...args])

// Windows allows directory junctions without the privilege required for file symlinks.
it('uses a junction for Windows bootstrap directories and explains file symlink permission failures', async () => {
  const path = join(root, 'target')
  mkdirSync(path)
  mkdirSync(join(checkout, 'shared'))
  const link = vi.mocked(symlink).mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EPERM' }))
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    await bootstrapWorktree(checkout, path, { symlink: ['shared'] })
    expect(link).toHaveBeenCalledWith(join(checkout, 'shared'), join(path, 'shared'), 'junction')
    await expect(bootstrapWorktree(checkout, path, { symlink: ['tracked.txt'] })).rejects.toMatchObject({
      code: 'bootstrap_failed', message: expect.stringContaining('Developer Mode'),
    })
    expect(link).toHaveBeenLastCalledWith(join(checkout, 'tracked.txt'), join(path, 'tracked.txt'))
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

// Worktree pool and hierarchy spec, sections 3.3, 3.5 and 3.9 (A5), with the bootstrap follow-up.
it('synchronizes a borrowed slot to the target and removes old changes before restoring bootstrap files', async () => {
  const leaf = initRepo(root, 'origin-leaf')
  const child = initRepo(root, 'origin-child')
  addSubmodule(child, leaf, 'nested')
  addSubmodule(checkout, child, 'module')
  const bootstrap = { copy: ['config\\local-settings.txt'], symlink: ['config\\shared-settings.txt'] }
  registerProject(workspace, 'app', checkout, { worktree: { pool: 1, bootstrap, prewarm: ['cache', 'build/cache'] } })
  const copyTree = vi.fn(async (source: string, destination: string) => cpSync(source, destination, { recursive: true }))
  Object.assign(router.projects.cow, { platform: { ...router.projects.cow.platform, platform: 'darwin', mountType: () => 'apfs', copyTree } })
  mkdirSync(join(checkout, 'config'))
  writeFileSync(join(checkout, 'config/local-settings.txt'), 'original settings\n')
  writeFileSync(join(checkout, 'config/shared-settings.txt'), 'shared data\n')
  const first = createTicket('Prepare reusable cache')
  expect((await tick()).picked_up).toEqual([first])
  const firstRun = bound(first)
  const { id, path } = firstRun
  expect(id).toMatch(/^[0-9a-f]{8}$/u)
  expect(basename(path)).toBe(id)
  expect(id).not.toBe(firstRun.todoId)
  expect(git(path, 'submodule', 'status', '--recursive').split('\n').every(line => line.startsWith(' '))).toBe(true)
  const listing = await rpc.invoke('project.worktree.list', { project: 'app' })
  expect(listing).toMatchObject([{ id, pooled: true, state: 'occupied', ticket: first, created_at: expect.any(String), expires_in_days: null }])
  await expect(rpc.invoke('project.worktree.remove', { worktree_id: id })).rejects.toMatchObject({ data: { code: 'pool_slot_occupied' } })
  for (const operation of ['merge', 'rebase']) {
    await expect(rpc.invoke(`project.worktree.${operation}`, { project: 'app', worktree_id: id })).rejects.toMatchObject({ data: { code: 'pool_slot_managed' } })
  }
  await connectCli()
  const cliError = vi.spyOn(console, 'error').mockImplementation(() => {})
  expect(await cli('remove', id)).toBe(1)
  expect(cliError).toHaveBeenLastCalledWith(expect.stringContaining('正在使用'))
  for (const operation of ['merge', 'rebase']) {
    expect(await cli(operation, 'app', id)).toBe(1)
    expect(cliError).toHaveBeenLastCalledWith(expect.stringContaining('由 Router 管理'))
  }
  await close(first)
  const { created_at } = slot(id)!
  expect(typeof slot(id)?.released_at).toBe('string')
  const nested = join(path, 'module', 'nested')
  for (const dir of [path, nested]) {
    mkdirSync(join(dir, 'cache'))
    writeFileSync(join(dir, 'cache', 'objects'), `compiled ${basename(dir)}\n`)
    writeFileSync(join(dir, 'scratch.txt'), 'old untracked file\n')
    writeFileSync(join(dir, 'tracked.txt'), 'old tracked edit\n')
  }
  rmSync(join(path, 'config/shared-settings.txt'))
  writeFileSync(join(path, 'config/local-settings.txt'), 'stale settings\n')
  // Both sources became available after the first dispatch. Refresh the existing cache and clone the missing one.
  for (const dir of ['cache', 'build/cache']) {
    mkdirSync(join(checkout, dir), { recursive: true })
    writeFileSync(join(checkout, dir, 'objects'), 'from main\n')
  }
  const snapshot = join(git(path, 'rev-parse', '--absolute-git-dir'), 'wrenyard')
  mkdirSync(snapshot, { recursive: true })
  writeFileSync(join(snapshot, 'snapshot.json'), 'previous dispatch state\n')
  writeFileSync(join(leaf, 'tracked.txt'), 'new leaf version\n')
  const leafHead = commit(leaf, 'feat: change the leaf', 'tracked.txt')
  git(child, 'submodule', 'update', '--remote', 'nested')
  const moduleHead = commit(child, 'chore: advance nested submodule', 'nested')
  git(checkout, 'submodule', 'update', '--remote', 'module')
  writeFileSync(join(checkout, 'tracked.txt'), 'latest target\n')
  writeFileSync(join(checkout, 'config/local-settings.txt'), 'current settings\n')
  const target = commit(checkout, 'feat: advance target', 'module', 'tracked.txt')

  const second = createTicket('Borrow reusable cache')
  expect((await tick()).picked_up).toEqual([second])
  const next = bound(second)
  expect(next).toMatchObject({ id, path, branch: `wrenyard/${next.todoId}` })
  expect(router.state.readTodo(next.todoId).base_sha).toBe(target)
  expect(git(path, 'branch', '--show-current')).toBe(next.branch)
  expect(git(path, 'rev-parse', 'HEAD')).toBe(target)
  expect(git(join(path, 'module'), 'rev-parse', 'HEAD')).toBe(moduleHead)
  expect(git(nested, 'rev-parse', 'HEAD')).toBe(leafHead)
  expect(readFileSync(join(path, 'tracked.txt'), 'utf8')).toBe('latest target\n')
  expect(readFileSync(join(nested, 'tracked.txt'), 'utf8')).toBe('new leaf version\n')
  for (const dir of [path, nested]) {
    expect(readFileSync(join(dir, 'cache', 'objects'), 'utf8')).toBe(dir === path ? 'from main\n' : `compiled ${basename(dir)}\n`)
    expect(existsSync(join(dir, 'scratch.txt'))).toBe(false)
  }
  expect(copyTree).toHaveBeenCalledExactlyOnceWith(join(checkout, 'build/cache'), join(path, 'build/cache'), expect.any(Function))
  expect(readFileSync(join(path, 'build/cache/objects'), 'utf8')).toBe('from main\n')
  expect(existsSync(snapshot)).toBe(false)
  expect(readFileSync(join(path, 'config/local-settings.txt'), 'utf8')).toBe('current settings\n')
  expect(realpathSync(join(path, 'config/shared-settings.txt'))).toBe(join(checkout, 'config/shared-settings.txt'))
  expect(git(path, 'status', '--porcelain', '-uall')).toBe('?? config/local-settings.txt\n?? config/shared-settings.txt')
  expect(slot(id)).toMatchObject({ created_at, occupied_by: { ticket: second, todo_id: next.todoId } })
})

// Worktree pool and hierarchy spec, section 3.4 (A6), including capacity before Git creation starts.
it('counts pre-reserved slots, skips the excess ticket without a lease and admits work for another project', async () => {
  configurePool(2)
  registerProject(workspace, 'other', initRepo(root, 'other'))
  const first = createTicket('First pool ticket')
  const second = createTicket('Second pool ticket')
  const third = createTicket('Third pool ticket')
  const fourth = createTicket('Fourth pool ticket')
  const other = createTicket('Ticket without a pool', 'other')
  let resumeCreate!: () => void
  const creationGate = new Promise<void>(resolve => { resumeCreate = resolve })
  const create = router.projects.createWorktree.bind(router.projects)
  vi.spyOn(router.projects, 'createWorktree').mockImplementationOnce(async (...args) => {
    await creationGate
    return create(...args)
  })
  const runningTick = tick()
  try {
    const latest = (key: string) => TicketBoard.readLatest(workspace, board => board.view(key))
    await expect.poll(async () => (await latest(other)).sessions?.some(session => session.status === 'running'),
      { interval: 25, timeout: 5_000 }).toBe(true)
    const { worktree_id: id, todo_id: todoId } = (await latest(first)).meta!
    const path = slot(id!)?.path ?? router.projects.worktreePath(id!)
    expect(existsSync(path)).toBe(false)
    expect(await router.projects.registeredWorktrees(checkout)).not.toContainEqual(expect.objectContaining({ path }))
    expect(slot(id!)).toMatchObject({ created_at: null, occupied_by: { ticket: first, todo_id: todoId } })
    await expect.poll(() => router.projects.listPoolSlots('app').length, { interval: 25, timeout: 5_000 }).toBe(2)
    for (const key of [third, fourth]) {
      expect(await latest(key)).toMatchObject({ status: 'todo', meta: null })
      expect(router.state.listSlots().some(lease => lease.ticket_key === key)).toBe(false)
    }
    // The excess tickets are counted once both reservations are on record.
    await expect.poll(() => log.mock.calls.filter(([, message]) => message === 'Worktree pool is full for app').length, { interval: 25, timeout: 5_000 }).toBe(1)
  } finally {
    resumeCreate()
    expect((await runningTick).picked_up).toEqual(expect.arrayContaining([first, second, other]))
  }
  const firstSlot = bound(first)
  await close(first)
  expect(bound(third)).toMatchObject({ id: firstSlot.id, path: firstSlot.path })
  expect(view(fourth).status).toBe('todo')
})

// Worktree pool and hierarchy spec, section 3.4 (A6).
it('rolls back a failed board claim and retries with the returned idle slot', async () => {
  configurePool(1)
  const first = createTicket('First pool ticket')
  const claim = vi.spyOn(TicketBoard.prototype, 'claim').mockImplementationOnce(() => { throw new TicketError('worktree_conflict', 'Claim rejected') })
  await expect(tick()).rejects.toMatchObject({ code: 'worktree_conflict' })
  expect(view(first).status).toBe('todo')
  expect(router.projects.listPoolSlots('app')).toEqual([])
  expect(router.state.listSlots()).toEqual([])
  expect(router.state.listTodos()).toEqual([])
  expect((await tick()).picked_up).toEqual([first])
  const { id } = bound(first)
  await close(first)
  const released = slot(id)
  const second = createTicket('Second pool ticket')
  claim.mockImplementationOnce(() => { throw new TicketError('worktree_conflict', 'Claim rejected') })
  await expect(tick()).rejects.toMatchObject({ code: 'worktree_conflict' })
  expect(slot(id)).toEqual(released)
  expect(view(second).status).toBe('todo')
  expect(router.state.listSlots()).toEqual([])
  expect((await tick()).picked_up).toEqual([second])
  expect(bound(second).id).toBe(id)
})

// Worktree pool and hierarchy spec, sections 3.4, 3.6 and 3.9 (A8, A9).
it('dispatches another project while a pool slot retires and a worktree initializes', async () => {
  configurePool(1)
  const seed = createTicket('Create a slot in the original root')
  await tick()
  await close(seed)
  worktreeConfig = { worktreeRoot: join(root, 'new-worktrees') }
  registerProject(workspace, 'other', initRepo(root, 'other'))

  let releaseRetirement!: () => void
  let releaseInitialization!: () => void
  const retirement = new Promise<void>(resolve => { releaseRetirement = resolve })
  const initialization = new Promise<void>(resolve => { releaseInitialization = resolve })
  const destroy = router.projects.destroyPoolSlot.bind(router.projects)
  vi.spyOn(router.projects, 'destroyPoolSlot').mockImplementation(async (...args) => {
    await retirement
    return destroy(...args)
  })
  const create = router.projects.createWorktree.bind(router.projects)
  vi.spyOn(router.projects, 'createWorktree').mockImplementation(async (...args) => {
    if (args[0] === 'app') await initialization
    return create(...args)
  })

  const app = createTicket('Initialize the slow worktree')
  const other = createTicket('Keep another project moving', 'other')
  await router.tick({ ...options, backgroundDispatch: true } as RouterOptions & { backgroundDispatch: true })

  expect(view(app)).toMatchObject({ status: 'in_progress', meta: { todo_id: expect.any(String) } })
  expect(view(other)).toMatchObject({ status: 'in_progress', meta: { todo_id: expect.any(String) } })
  await expect(router.tick(options)).resolves.not.toMatchObject({ skipped: 'locked' })

  releaseRetirement()
  releaseInitialization()
  await router.waitForDispatches()
  expect(router.dispatching).toBe(false)
})

it('preserves the closed branch and keeps old slots through a sweep and release', async () => {
  configurePool(2)
  const delivered = createTicket('Commit an accepted change')
  const closed = createTicket('Keep the closed branch')
  expect((await tick()).picked_up).toEqual(expect.arrayContaining([delivered, closed]))
  const accepted = bound(delivered)
  const rejected = bound(closed)
  writeFileSync(join(accepted.path, 'output.txt'), 'accepted\n')
  const candidate = commit(accepted.path, 'feat: record accepted change', 'output.txt')
  expect(await waitFor(() => existsSync(router.state.readTodo(accepted.todoId).worker.result_file))).toBe(true)
  await close(closed)
  await vi.waitFor(async () => {
    await tick()
    const ticket = view(delivered)
    expect(ticket, JSON.stringify(ticket.meta?.last_failure ?? ticket.meta?.integration_failure)).toMatchObject({
      status: 'done', meta: { commit: candidate, worktree_id: null },
    })
  })
  expect(existsSync(join(checkout, 'output.txt'))).toBe(true)
  expect(existsSync(accepted.path)).toBe(true)
  expect(slot(accepted.id)?.occupied_by).toBeNull()
  expect(git(checkout, 'branch', '--list', accepted.branch)).toBe('')
  expect(existsSync(rejected.path)).toBe(true)
  expect(slot(rejected.id)?.occupied_by).toBeNull()
  expect(git(checkout, 'branch', '--list', rejected.branch).trim()).toBe(rejected.branch)

  const activeTicket = createTicket('Keep an old occupied slot')
  expect((await tick()).picked_up).toEqual([activeTicket])
  const active = bound(activeTicket)
  const idle = active.id === accepted.id ? rejected : accepted
  age(idle.id, 7)
  age(active.id)
  router.requestWorktreeSweep()
  await tick()
  expect(existsSync(idle.path)).toBe(true)
  expect(slot(idle.id)?.occupied_by).toBeNull()
  expect(existsSync(active.path)).toBe(true)
  expect(slot(active.id)?.occupied_by?.ticket).toBe(activeTicket)
  await close(activeTicket)
  expect(existsSync(active.path)).toBe(true)
  expect(slot(active.id)?.occupied_by).toBeNull()
})

// Worktree pool and hierarchy spec, sections 3.4, 3.6 and 3.9 (A8, A9).
it('reuses an old healthy slot and rebuilds a broken slot under the same ID', async () => {
  // Exercise the observed POSIX group EPERM while keeping root-PID signaling real.
  const kill = process.kill.bind(process)
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid < 0 && signal === 'SIGKILL') throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
    return kill(pid, signal)
  })
  configurePool(1)
  const first = createTicket('Initialize a pool slot')
  await tick()
  const { id, path } = bound(first)
  await close(first)
  age(id)
  const { created_at } = slot(id)!
  const second = createTicket('Reuse the existing directory')
  expect((await tick()).picked_up).toEqual([second])
  expect(bound(second)).toMatchObject({ id, path })
  expect(slot(id)?.created_at).toBe(created_at)
  await close(second)

  // A broken index is a real Git failure while the slot still has a safe directory and a registration.
  const gitdir = git(path, 'rev-parse', '--absolute-git-dir')
  writeFileSync(join(gitdir, 'index'), 'invalid index')
  mkdirSync(join(path, 'cache'))
  writeFileSync(join(path, 'cache', 'broken'), 'discarded on rebuild\n')
  const last = createTicket('Rebuild the broken worktree')
  expect((await tick()).picked_up).toEqual([last])
  expect(bound(last)).toMatchObject({ id, path })
  expect(existsSync(join(path, 'cache', 'broken'))).toBe(false)
  expect(git(path, 'status', '--porcelain', '-uall')).toBe('')
  expect(slot(id)).toMatchObject({ occupied_by: { ticket: last } })
  expect(Date.now() - Date.parse(slot(id)!.created_at!)).toBeLessThan(day)
  await close(last)
  await expect(rpc.invoke('project.worktree.remove', { worktree_id: id })).resolves.toMatchObject({ removed: true })
  await expectDestroyed(id, path)
})

// Worktree pool and hierarchy spec, sections 3.7 and 3.8.
it('retires idle slots from an old custom root and drops the remaining slot when pooling is disabled', async () => {
  configurePool(1)
  const previousRoot = join(root, 'old-worktrees')
  worktreeConfig = { worktreeRoot: previousRoot }
  const first = createTicket('Use the old custom root')
  expect((await tick()).picked_up).toEqual([first])
  const retired = bound(first)
  expect(retired.path).toBe(join(previousRoot, retired.id))
  await close(first)

  const currentRoot = join(root, 'new-worktrees')
  worktreeConfig = { worktreeRoot: currentRoot }
  router.requestWorktreeSweep()
  await tick()
  await expectDestroyed(retired.id, retired.path)
  const second = createTicket('Use the new custom root')
  expect((await tick()).picked_up).toEqual([second])
  const current = bound(second)
  expect(current.path).toBe(join(currentRoot, current.id))
  configurePool(undefined)
  await close(second)
  await expectDestroyed(current.id, current.path)
})

// Worktree pool and hierarchy spec, sections 3.4 and 3.8.
it('reclaims stale reservations and excludes an unregistered directory from borrowing', async () => {
  configurePool(1)
  const orphan = 'abcdef50'
  await router.projects.reservePoolSlot('app', orphan, { ticket: 'APP-99', todo_id: 'abcdef51', branch: 'wrenyard/abcdef51', since: new Date().toISOString() })
  await tick()
  await expectDestroyed(orphan, router.projects.worktreePath(orphan))

  const first = createTicket('Initialize a slot to unregister')
  await tick()
  const abandoned = bound(first)
  await close(first)
  const otherDir = join(root, 'unregistered')
  renameSync(abandoned.path, otherDir)
  git(checkout, 'worktree', 'prune', '--expire', 'now')
  mkdirSync(abandoned.path)
  const next = createTicket('Borrow only registered worktrees')
  expect((await tick()).picked_up).toEqual([next])
  expect(bound(next).id).not.toBe(abandoned.id)
  expect(existsSync(abandoned.path)).toBe(true)
  age(abandoned.id)
  router.requestWorktreeSweep()
  await tick()
  await expectDestroyed(abandoned.id, abandoned.path)
})

// Worktree pool and hierarchy spec, section 2.2: a declared git block without git.remote is a Git project; only a missing block is a pure group.
it('lends, delivers and manages worktrees of a local-only Git repository while a project without a git block stays a pure group', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  registerProject(workspace, 'local', checkout, { git: { default_branch: 'main' }, worktree: { pool: 2 } })
  registerProject(workspace, 'bare', checkout, { git: {} })
  registerProject(workspace, 'group', checkout, { git: undefined, worktree: { pool: 2 } })
  invalidateProjectCache()
  const projects = discoverProjects(workspace)
  expect(projects.get('local')?.config).toMatchObject({ git: { remote: '', default_branch: 'main' }, worktree: { pool: 2 } })
  expect(projects.get('group')?.config.worktree).toBeUndefined()
  expect(error).toHaveBeenCalledWith(expect.stringMatching(/Ignoring worktree config in .*group\.fmproj: pure group project has no git config/u))
  expect(router.projects.getProject('local')).toMatchObject({ worktreePool: 2, defaultBranch: 'main' })
  expect(router.projects.getProject('local').noWorktree).toBeUndefined()
  expect(router.projects.getProject('bare').noWorktree).toBeUndefined()
  expect(router.projects.getProject('group').noWorktree).toBe(true)

  const key = createTicket('Deliver from a local-only repository', 'local')
  expect((await tick()).picked_up).toEqual([key])
  const { id, path, todoId } = bound(key)
  expect(id).toMatch(/^[0-9a-f]{8}$/u)
  expect(slot(id)).toMatchObject({ pooled: true, created_at: expect.any(String), occupied_by: { ticket: key, todo_id: todoId } })
  writeFileSync(join(path, 'output.txt'), 'local delivery\n')
  const candidate = commit(path, 'feat: deliver locally', 'output.txt')
  const worker = router.state.readTodo(todoId).worker
  await runtime.get(worker.run_id!)?.wait()
  expect(existsSync(worker.result_file)).toBe(true)
  // The handoff and the delivery each take a tick that runs dozens of real Git commands.
  await vi.waitFor(async () => {
    await tick()
    expect(view(key)).toMatchObject({ status: 'done', meta: { commit: candidate, worktree_id: null } })
  }, { timeout: 5_000 })
  expect(readFileSync(join(checkout, 'output.txt'), 'utf8')).toBe('local delivery\n')
  expect(git(checkout, 'branch', '--show-current')).toBe('main')
  expect(slot(id)?.occupied_by).toBeNull()

  await connectCli()
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  expect(await cli('create', 'local', '--json')).toBe(0)
  const created = JSON.parse(output.mock.lastCall![0])
  expect(await cli('create', 'bare', 'abcdef60', '--json')).toBe(0)
  expect(await cli('list', 'local', '--json')).toBe(0)
  expect(JSON.parse(output.mock.lastCall![0])).toEqual(expect.arrayContaining([
    expect.objectContaining({ id, pooled: true, state: 'idle', ticket: null }),
    expect.objectContaining({ id: created.worktree_id, pooled: false, state: null, ticket: null, expires_in_days: null }),
  ]))
  writeFileSync(join(created.path, 'merged.txt'), 'merged\n')
  commit(created.path, 'feat: merge locally', 'merged.txt')
  expect(await cli('merge', 'local', created.worktree_id)).toBe(0)
  expect(JSON.parse(output.mock.lastCall![0])).toMatchObject({ merged: true, removed: true, branch_deleted: true })
  expect(existsSync(created.path)).toBe(false)
  expect(readFileSync(join(checkout, 'merged.txt'), 'utf8')).toBe('merged\n')
  expect(await cli('remove', 'abcdef60')).toBe(0)
  expect(existsSync(router.projects.worktreePath('abcdef60'))).toBe(false)

  await expect(rpc.invoke('project.worktree.list', { project: 'group' })).rejects.toMatchObject({ data: { code: 'worktree_unsupported_group' } })
  for (const args of [['list', 'group'], ['create', 'group']]) {
    expect(await cli(...args)).toBe(1)
    expect(error).toHaveBeenLastCalledWith(expect.stringContaining('请对其下的 Git 子项目操作。'))
  }
  expect(readdirSync(join(state, 'worktrees', WORKTREE_METADATA_DIR))).toEqual([`${id}.json`])
})
