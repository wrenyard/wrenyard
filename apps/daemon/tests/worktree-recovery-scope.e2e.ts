import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TicketRouter } from '../lib/core/router/engine.mts'
import { WorktreeRecovery } from '../lib/core/router/worktree-recovery.mts'
import type { RouterOptions, RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { drainManagedCleanup, scheduleManagedCleanup } from '../lib/core/storage/cleanup.mts'
import { closeDb, initDb } from '../lib/db/connection.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { fixedBudget } from './resource-fixtures.ts'

// Source for every case below: the worktree recovery and CI health probe spec
// (2026-12-07), Daemon side.

let root: string
let workspace: string
let checkout: string
let managedRoot: string
const logs: { level: string; message: string; meta?: unknown }[] = []
const log = (level: 'info' | 'warn', message: string, meta?: unknown) => { logs.push({ level, message, meta }) }

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

const options = (): RouterOptions => ({ model: 'stub/worker', reasoningEffort: 'medium', workerTimeoutMs: 120_000, drainMode: 'turn' })

async function createRouter(): Promise<TicketRouter> { return new TicketRouter(workspace, await fixedBudget(), undefined, undefined, undefined, log) }

/** A Router that already ran its startup sweep. */
async function startedRouter(): Promise<TicketRouter> {
  const router = await createRouter()
  await router.tick(options())
  return router
}

/** The sweep under test, driven directly so that the Router tick's own record reads stay out of the counts. */
function recovery(router: TicketRouter) {
  const worktrees = new WorktreeRecovery(router.projects, router.state, () => false, log)
  return {
    requestSweep: () => worktrees.requestSweep(),
    async sweep() {
      const release = await router.state.tryRouterLock()
      if (!release) throw new Error('Router lock is held')
      try { await worktrees.sweep() } finally { await release() }
    },
  }
}

const sweeps = () => logs.filter(entry => entry.message === 'Managed worktree sweep finished')
const warnings = () => logs.filter(entry => entry.level === 'warn')
const reports = (id: string) => warnings().filter(entry => entry.message.includes(id))
const meta = (key: string) => TicketBoard.run(workspace, true, board => board.view(key).meta)

/** A plain directory under the managed root: no registration, no metadata, and unless `gitState` no `.git` entry. */
function leftoverDirectory(id: string, gitState = false): string {
  const path = join(managedRoot, id)
  mkdirSync(gitState ? join(path, '.git') : join(path, 'apps', 'out'), { recursive: true })
  writeFileSync(join(path, 'note.txt'), 'left behind\n')
  return path
}

const head = () => git(checkout, 'rev-parse', 'HEAD')

/** A delivered ticket as the board keeps it: the dispatch record stays bound, the worktree binding was released. */
function deliveredTicket(id: string, title = 'A delivered ledger item'): string {
  const commit = head()
  return TicketBoard.run(workspace, false, board => {
    const { key } = board.create({ title, project: 'app' })
    board.claim(key, { todo_id: id, worktree_id: id, branch: `wrenyard/${id}` })
    return board.completeDelivery(key, {}, { commit, candidate: commit, mergedBranch: 'main', released: true, evidence: [] }).key
  })
}

/** The execution record of a finished dispatch that still names its worktree path. */
function todo(id: string, key: string, path: string | null, commit = head()): RuntimeTodoRecord {
  const timestamp = new Date().toISOString()
  return { id, ticket_key: key, project: 'app', status: 'done', attempt: 1, worktree_id: id, worktree_path: path, branch: `wrenyard/${id}`,
    base_sha: commit, candidate_commit: commit, verified_commit: commit, merged_commit: commit, error: null, blocked_reason: null,
    created_at: timestamp, updated_at: timestamp,
    worker: { client: 'pi', model: 'stub/worker', reasoning_effort: 'medium', pid: null, started_at: timestamp, finished_at: timestamp,
      exit_code: 0, events_log: 'events.jsonl', result_file: 'result.json' } }
}

async function liveProcessGroup(): Promise<{ pid: number; stop: () => Promise<void> }> {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' })
  await once(child, 'spawn')
  return { pid: child.pid!, stop: async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    process.kill(process.platform === 'win32' ? child.pid! : -child.pid!, 'SIGKILL')
    await exited
  } }
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-recovery-')))
  workspace = join(root, 'workspace')
  checkout = join(root, 'checkout')
  const remote = join(root, 'origin.git')
  mkdirSync(join(workspace, 'projects', 'app'), { recursive: true })
  mkdirSync(join(workspace, 'tickets'), { recursive: true })
  git(root, 'init', '-q', '--bare', '-b', 'main', remote)
  git(root, 'init', '-q', '-b', 'main', checkout)
  git(checkout, '-c', 'user.name=Test', '-c', 'user.email=noreply@example.org', 'commit', '-q', '--allow-empty', '-m', 'chore: initialize repository')
  writeFileSync(join(workspace, 'projects', 'app', 'app.fmproj'), JSON.stringify({ name: 'app', description: 'Test project',
    hosts: { [hostname()]: checkout, 'other-device': checkout }, git: { remote, default_branch: 'main' } }))
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  managedRoot = join(root, 'state', 'worktrees')
  mkdirSync(managedRoot, { recursive: true })
  logs.length = 0
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

// Spec D1: the sweep runs after startup and after each storage cleanup round, inside a Router tick.
describe('Worktree recovery schedule', () => {
  it('sweeps once on the first scheduled tick after startup and not on the ticks that follow', async () => {
    const router = await createRouter()
    expect(sweeps()).toEqual([])
    await router.tick(options())
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.advanceTimersByTime(11 * 60_000)
    await router.tick(options())
    await router.tick(options())
    expect(sweeps()).toMatchObject([{ level: 'info', meta: { removed: 0, retained: [] } }])
  })

  it('sweeps once on the next scheduled tick after the six-hour storage cleanup timer fires', async () => {
    const router = await startedRouter()
    const db = await initDb(join(root, 'state', 'wrenyard.db'))
    const failures: unknown[] = []
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    const timer = scheduleManagedCleanup(() => workspace, (_category, error) => failures.push(error), () => router.requestWorktreeSweep())
    try {
      vi.advanceTimersByTime(6 * 60 * 60_000 - 1)
      await router.tick(options())
      expect(sweeps()).toHaveLength(1)
      vi.advanceTimersByTime(1)
      expect(await drainManagedCleanup(5_000)).toBe(true)
      expect(failures).toEqual([])
      expect((await db.query("SELECT id FROM storage_cleanup_run WHERE trigger = 'scheduled'")).length).toBeGreaterThan(0)
      expect(sweeps()).toHaveLength(1)
      await router.tick(options())
      expect(sweeps()).toHaveLength(2)
      await router.tick(options())
      expect(sweeps()).toHaveLength(2)
    } finally {
      clearInterval(timer)
      await closeDb()
    }
  })

  it('runs a sweep requested during a drain on the first scheduled tick after the resume', async () => {
    const router = await startedRouter()
    router.draining = true
    router.requestWorktreeSweep()
    router.requestWorktreeSweep()
    await router.tick(options())
    expect(sweeps()).toHaveLength(1)
    router.draining = false
    await router.tick(options())
    await router.tick(options())
    expect(sweeps()).toHaveLength(2)
  })
})

// Spec D2: a sweep starts from the directories on disk and the Git registrations, never from history.
describe('Worktree recovery scope', () => {
  it('reads no execution record and no board while the managed root and Git hold no worktree, however much history ended', async () => {
    const router = await createRouter()
    const finished = TicketBoard.run(workspace, false, board => Array.from({ length: 300 }, (_, index) => {
      const id = index.toString(16).padStart(8, '0')
      const { key } = board.create({ title: `Finished ledger item ${index}`, project: 'app' })
      board.claim(key, { todo_id: id, worktree_id: id, branch: `wrenyard/${id}` })
      board.completeDelivery(key, { actor: 'router' }, { candidate: 'abcd1234', commit: 'abcd1234', released: true, evidence: [] })
      return { id, key }
    }))
    // Every record still names a worktree path, and none of those directories exists.
    const commit = head()
    for (const { id, key } of finished) router.state.writeTodo(todo(id, key, join(managedRoot, id), commit))
    const listTodos = vi.spyOn(router.state, 'listTodos')
    const readTodo = vi.spyOn(router.state, 'readTodo')
    const board = vi.spyOn(TicketBoard, 'run')
    const mutate = vi.spyOn(TicketBoard, 'mutateAsync')
    await recovery(router).sweep()
    expect(sweeps()).toMatchObject([{ meta: { removed: 0, retained: [] } }])
    expect(warnings()).toEqual([])
    expect(listTodos).not.toHaveBeenCalled()
    expect(readTodo).not.toHaveBeenCalled()
    expect(board).not.toHaveBeenCalled()
    expect(mutate).not.toHaveBeenCalled()
    // History that only lives in records keeps its fields.
    expect(router.state.listTodos().every(record => record.worktree_path === join(managedRoot, record.id))).toBe(true)
    expect(TicketBoard.run(workspace, true, board => finished.every(({ key, id }) => board.view(key).meta?.todo_id === id))).toBe(true)
  })

  it('clears finished worktrees that only exist in Git even when pruning the first clears both registrations', async () => {
    const router = await createRouter()
    const ids = ['aa000006', 'aa000007']
    for (const id of ids) {
      const tree = await router.projects.createWorktree('app', undefined, { id })
      router.state.writeTodo(todo(id, deliveredTicket(id), tree.path))
    }
    rmSync(managedRoot, { recursive: true })
    await router.tick(options())
    for (const id of ids) {
      expect(git(checkout, 'branch', '--list', `wrenyard/${id}`)).toBe('')
      expect(router.state.readTodo(id).worktree_path).toBeNull()
    }
    expect(sweeps()).toMatchObject([{ meta: { removed: 2, retained: [] } }])
  })
})

// Source: on-demand ticket loading and daemon performance spec (2026-12-11), ST-2.
describe('Closed ticket worktrees', () => {
  it('skips a foreign binding and reclaims a local worktree once its checkout is restored', async () => {
    const router = await startedRouter()
    const local = await router.projects.createWorktree('app', undefined, { id: 'aa000021' })
    const foreign = await router.projects.createWorktree('app', undefined, { id: 'aa000022' })
    const reopened = await router.projects.createWorktree('app', undefined, { id: 'aa000023' })
    const localKey = closeWithWorktree(local.worktree_id)
    const foreignKey = closeWithWorktree(foreign.worktree_id, 'other-device')
    const reopenedKey = closeWithWorktree(reopened.worktree_id)
    const remove = vi.spyOn(router.projects, 'removeTicketWorktree')
    const deliveryLock = vi.spyOn(router.state, 'tryDeliveryLock')
    const parked = join(root, 'parked-checkout')
    renameSync(checkout, parked)
    for (let round = 0; round < 3; round++) await router.tick(options())
    expect(deliveryLock).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    for (const id of [local.worktree_id, reopened.worktree_id]) expect(reports(id)).toHaveLength(1)
    expect(reports(foreign.worktree_id)).toHaveLength(0)
    expect(meta(localKey)).toMatchObject({ worktree_id: local.worktree_id, close_cleanup_requested: true })

    const closed = TicketBoard.run(workspace, false, board => {
      const previous = board.view(reopenedKey)
      expect(() => board.reopen(reopenedKey, 'todo', 'local')).toThrow('Complete worktree cleanup')
      return previous
    })
    renameSync(parked, checkout)
    await router.reclaimClosed(closed)
    await router.tick(options())
    await router.tick(options())
    expect(remove.mock.calls.map(([, id]) => id)).toEqual([reopened.worktree_id, local.worktree_id])
    expect(existsSync(local.path)).toBe(false)
    expect(git(checkout, 'rev-parse', local.branch)).toBe(head())
    expect(meta(localKey)).toMatchObject({ worktree_id: null })
    expect(meta(localKey)).not.toHaveProperty('close_cleanup_requested')
    expect(meta(foreignKey)).toMatchObject({ worktree_id: foreign.worktree_id, close_cleanup_requested: true })
    expect(TicketBoard.run(workspace, false, board => board.reopen(reopenedKey, 'todo', 'local'))).toMatchObject({ status: 'todo', meta: { worktree_id: null } })
    expect(existsSync(foreign.path)).toBe(true)
    expect(existsSync(reopened.path)).toBe(false)
  })

  it('requires proof of a legacy local binding and preserves it while a lease is held', async () => {
    const router = await startedRouter()
    const local = await router.projects.createWorktree('app', undefined, { id: 'aa000024' })
    const localKey = closeWithWorktree(local.worktree_id)
    const unknownKey = closeWithWorktree('aa000025')
    for (const key of [localKey, unknownKey]) {
      const file = join(workspace, 'tickets', `${key}.json`)
      const { env, ...legacy } = JSON.parse(readFileSync(file, 'utf8'))
      writeFileSync(file, JSON.stringify(legacy))
    }
    const closed = TicketBoard.run(workspace, true, board => board.view(localKey))
    router.state.writeSlot({ todo_id: 'aa000024', ticket_key: localKey, project: 'app', started_at: new Date().toISOString() })
    await router.reclaimClosed(closed)
    expect(meta(localKey)).toMatchObject({ worktree_id: local.worktree_id, close_cleanup_requested: true })
    expect(existsSync(local.path)).toBe(true)

    await router.state.removeSlot('aa000024')
    await router.tick(options())
    expect(meta(localKey)).toMatchObject({ worktree_id: null })
    expect(existsSync(local.path)).toBe(false)
    expect(meta(unknownKey)).toMatchObject({ worktree_id: 'aa000025', close_cleanup_requested: true })
    expect(reports('aa000025')).toHaveLength(1)
  })
})

function closeWithWorktree(id: string, env?: string): string {
  return TicketBoard.run(workspace, false, board => {
    const { key } = board.create({ title: `Close worktree ${id}`, project: 'app', env })
    board.update(key, { worktree_id: id }, 'fixture')
    return board.move(key, 'cancelled', 'local', undefined, 'wontfix', true).key
  })
}

// Spec D3: a leftover directory is deleted once its ownership is proven; everything else stays and is reported once.
describe('Leftover worktree directories', () => {
  it('deletes a directory that a finished ticket provably left behind, clears the record path and drops its merged branch and metadata', async () => {
    // A leftover directory as the Router finds it: plain files, no `.git`, no registration, no metadata.
    const plain = 'aa000001'
    const plainPath = leftoverDirectory(plain)
    const plainKey = deliveredTicket(plain)
    git(checkout, 'branch', `wrenyard/${plain}`)
    // The same leftover with a managed metadata file beside it.
    const described = 'aa000002'
    const describedPath = leftoverDirectory(described)
    const describedKey = deliveredTicket(described, 'Another delivered ledger item')
    const metadata = join(managedRoot, WORKTREE_METADATA_DIR, `${described}.json`)
    mkdirSync(dirname(metadata), { recursive: true })
    writeFileSync(metadata, JSON.stringify({ id: described, project: 'app', path: describedPath }))
    const router = await createRouter()
    router.state.writeTodo(todo(plain, plainKey, plainPath))
    router.state.writeTodo(todo(described, describedKey, describedPath))
    const sweep = recovery(router)
    await sweep.sweep()
    for (const path of [plainPath, describedPath, metadata]) expect(existsSync(path)).toBe(false)
    expect(git(checkout, 'branch', '--list', `wrenyard/${plain}`)).toBe('')
    expect(router.state.readTodo(plain).worktree_path).toBeNull()
    expect(router.state.readTodo(described).worktree_path).toBeNull()
    expect(meta(plainKey)).toMatchObject({ todo_id: plain, worktree_id: null })
    expect(sweeps()).toMatchObject([{ meta: { removed: 2, retained: [] } }])
    expect(warnings()).toEqual([])
    // The directories are gone: the next round has nothing to report.
    sweep.requestSweep()
    await sweep.sweep()
    expect(warnings()).toEqual([])
  })

  it('keeps a directory that holds Git state without a registration and one that no record of this workspace owns, reporting each once', async () => {
    const router = await createRouter()
    const gitState = leftoverDirectory('11111111', true)
    const unowned = leftoverDirectory('22222222')
    // A worktree Git registers but no ticket or record of this workspace claims stays as silent as before.
    const unrelated = await router.projects.createWorktree('app')
    const sweep = recovery(router)
    for (let round = 0; round < 2; round++) {
      await sweep.sweep()
      sweep.requestSweep()
    }
    for (const path of [gitState, unowned, unrelated.path]) expect(existsSync(path)).toBe(true)
    expect(reports('11111111').map(entry => entry.message)).toEqual([expect.stringContaining('Git state')])
    expect(reports('22222222').map(entry => entry.message)).toEqual([expect.stringContaining('cannot prove')])
    expect(reports(unrelated.worktree_id)).toEqual([])
    expect(git(checkout, 'worktree', 'list', '--porcelain')).toContain(unrelated.branch)
  })

  it('retains a linked directory, a directory with a dangling .git entry and a directory with a mismatched record path', async () => {
    const router = await createRouter()
    const external = join(root, 'external')
    mkdirSync(external)
    const linked = join(managedRoot, 'aa000003')
    symlinkSync(external, linked, 'junction')
    const danglingGit = leftoverDirectory('aa000004')
    symlinkSync(join(root, 'missing'), join(danglingGit, '.git'), 'file')
    const mismatched = leftoverDirectory('aa000005')
    router.state.writeTodo(todo('aa000003', deliveredTicket('aa000003'), linked))
    router.state.writeTodo(todo('aa000004', deliveredTicket('aa000004'), danglingGit))
    router.state.writeTodo(todo('aa000005', deliveredTicket('aa000005'), external))
    await recovery(router).sweep()
    for (const path of [external, linked, danglingGit, mismatched]) expect(existsSync(path)).toBe(true)
    expect(reports('aa000004')).toHaveLength(1)
    expect(reports('aa000005')).toHaveLength(1)
  })

  it('keeps the directory of a finished ticket while its Worker holds a slot or a live process group, then deletes it', async () => {
    const router = await createRouter()
    const leased = leftoverDirectory('33333333')
    const running = leftoverDirectory('44444444')
    const leasedRecord = todo('33333333', deliveredTicket('33333333'), leased)
    const runningRecord = todo('44444444', deliveredTicket('44444444', 'Another delivered ledger item'), running)
    const group = await liveProcessGroup()
    try {
      router.state.writeTodo(leasedRecord)
      router.state.writeTodo({ ...runningRecord, worker: { ...runningRecord.worker, pid: group.pid } })
      router.state.writeSlot({ todo_id: leasedRecord.id, ticket_key: leasedRecord.ticket_key, project: 'app', started_at: new Date().toISOString() })
      const sweep = recovery(router)
      await sweep.sweep()
      for (const path of [leased, running]) expect(existsSync(path)).toBe(true)
      expect(warnings()).toEqual([])
      await router.state.removeSlot(leasedRecord.id)
      await group.stop()
      sweep.requestSweep()
      await sweep.sweep()
      for (const path of [leased, running]) expect(existsSync(path)).toBe(false)
      expect(router.state.readTodo(leasedRecord.id).worktree_path).toBeNull()
      expect(router.state.readTodo(runningRecord.id).worktree_path).toBeNull()
      expect(warnings()).toEqual([])
    } finally { await group.stop() }
  })
})
