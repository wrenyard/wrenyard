import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { loadWrenyardServiceConfig } from '../lib/config/reader.mts'
import { configuredWorktreeRoots, resolveWorktreeRoot } from '../lib/config/worktree-roots.mts'
import { commitMessageToken } from '../lib/core/project/commit-hygiene.mts'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { inspectHandoff, prepareWorktree } from '../lib/core/project/worktree-driver.mts'
import { RouterStateStore } from '../lib/core/router/state-store.mts'
import type { RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { WorktreeRecovery } from '../lib/core/router/worktree-recovery.mts'
import { previewManagedCleanup } from '../lib/core/storage/cleanup.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

// Custom worktree root spec (2026-12-07), Daemon side: `router.worktreeRoot` and
// `router.worktreeRoots` move managed worktrees out of `<state root>/worktrees`
// for creation, listing, merge, reclaim, the fallback sweep and storage cleanup.

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const commit = (cwd: string, ...options: string[]) =>
  git(cwd, '-c', 'user.name=Test', '-c', 'user.email=noreply@example.org', 'commit', '-q', ...options)
const normalize = (router: unknown, warn?: (message: string) => void) => normalizeWrenyardServiceConfig({ router }, { configDir: tmpdir(), env: {}, warn }).router

let root: string
let workspaceRoot: string
let checkout: string
let stateRoot: string
let configHome: string
const metadata = (id: string) => join(stateRoot, 'worktrees', WORKTREE_METADATA_DIR, `${id}.json`)
const configure = (router: unknown) => writeFileSync(join(configHome, 'config.json'), JSON.stringify({ router }))

/** A delivered ticket as the board keeps it: the dispatch record stays bound, the worktree binding was released. */
function deliveredTicket(id: string): string {
  const head = git(checkout, 'rev-parse', 'HEAD')
  return TicketBoard.run(workspaceRoot, false, board => {
    const { key } = board.create({ title: 'A delivered ledger item', project: 'app' })
    board.claim(key, { todo_id: id, worktree_id: id, branch: `wrenyard/${id}` })
    return board.completeDelivery(key, {}, { commit: head, candidate: head, mergedBranch: 'main', pushed: false, released: true, evidence: [] }).key
  })
}

/** The execution record of a finished dispatch that still names its worktree path. */
function todo(id: string, key: string, path: string): RuntimeTodoRecord {
  const timestamp = new Date().toISOString()
  const head = git(checkout, 'rev-parse', 'HEAD')
  return { id, ticket_key: key, project: 'app', status: 'done', attempt: 1, worktree_id: id, worktree_path: path, branch: `wrenyard/${id}`,
    base_sha: head, candidate_commit: head, verified_commit: head, merged_commit: head, error: null, blocked_reason: null,
    created_at: timestamp, updated_at: timestamp,
    worker: { client: 'pi', model: 'stub/worker', reasoning_effort: 'medium', pid: null, started_at: timestamp, finished_at: timestamp,
      exit_code: 0, events_log: 'events.jsonl', result_file: 'result.json' } }
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-root-')))
  workspaceRoot = join(root, 'workspace')
  checkout = join(root, 'checkout')
  stateRoot = join(root, 'state')
  configHome = join(root, 'config')
  for (const name of ['app', 'big']) {
    mkdirSync(join(workspaceRoot, 'projects', name), { recursive: true })
    writeFileSync(join(workspaceRoot, 'projects', name, `${name}.fmproj`), JSON.stringify({ name, description: 'Test project',
      hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
  }
  mkdirSync(join(workspaceRoot, 'tickets'), { recursive: true })
  mkdirSync(configHome, { recursive: true })
  git(root, 'init', '-q', '-b', 'main', checkout)
  commit(checkout, '--allow-empty', '-m', 'chore: initialize repository')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  vi.stubEnv('WRENYARD_CONFIG_HOME', configHome)
  invalidateProjectCache()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  invalidateProjectCache()
  rmSync(root, { recursive: true, force: true })
})

describe('Worktree root configuration', () => {
  it('keeps the state root default and accepts a global POSIX root with project overrides', () => {
    expect(normalize({ workerTimeoutMs: 5_400_000 })).toEqual({ workerTimeoutMs: 5_400_000 })
    const warn = vi.fn()
    expect(normalize({ worktreeRoot: ' /srv/worktrees ', worktreeRoots: { 'gol/tools': '/srv/gol', app: '/srv/app' } }, warn))
      .toEqual({ worktreeRoot: '/srv/worktrees', worktreeRoots: { 'gol/tools': '/srv/gol', app: '/srv/app' } })
    expect(warn).toHaveBeenCalledTimes(process.platform === 'win32' ? 3 : 0)
  })

  it('accepts a Windows drive path on every platform and normalizes it with Windows semantics', () => {
    const warn = vi.fn()
    expect(normalize({ worktreeRoot: 'V:\\wrenyard-worktrees', worktreeRoots: { app: 'W:/app-worktrees', big: '\\\\host\\share\\worktrees' } }, warn))
      .toEqual({ worktreeRoot: 'V:\\wrenyard-worktrees', worktreeRoots: { app: 'W:\\app-worktrees', big: '\\\\host\\share\\worktrees' } })
    // Such a root only has an effect on Windows; elsewhere it is reported, so the default root is not a surprise.
    expect(warn.mock.calls.filter(call => String(call[0]).includes('no effect here'))).toHaveLength(process.platform === 'win32' ? 0 : 3)
  })

  it.each(['', ' \t ', 'relative/root', 'V:drive-relative'])('rejects an invalid root %j during config loading and worktree creation', async value => {
    const global = join(root, 'global')
    const cases = [
      { router: { worktreeRoot: value }, key: 'router.worktreeRoot' },
      { router: { worktreeRoot: global, worktreeRoots: { app: value } }, key: "router.worktreeRoots['app']" },
    ]
    const rpc = new RpcRouter()
    registerProjectHandlers(rpc, { workspaceRoot })
    for (const { router, key } of cases) {
      configure(router)
      const message = `${key} must be a non-empty absolute path`
      expect(() => loadWrenyardServiceConfig()).toThrow(new Error(message))
      await expect(rpc.invoke('project.worktree.create', { project: 'app' })).rejects.toMatchObject({ message })
      expect(existsSync(join(stateRoot, 'worktrees'))).toBe(false)
      expect(existsSync(global)).toBe(false)
      expect(git(checkout, 'worktree', 'list', '--porcelain')).not.toContain('wrenyard/')
    }
  })

  it('rejects a malformed project root map without exposing its contents', () => {
    configure({ worktreeRoots: [join(root, 'private-root')] })
    expect(() => loadWrenyardServiceConfig()).toThrow(new Error('router.worktreeRoots must map project names to absolute paths'))
  })

  it('resolves a project root by its override, then the global root, and uses only roots absolute on this platform', () => {
    const global = join(root, 'global')
    const app = join(root, 'app')
    const foreign = process.platform === 'win32' ? '/srv/other' : 'V:\\other'
    const config = { worktreeRoot: global, worktreeRoots: { app, big: global, other: foreign } }
    expect(resolveWorktreeRoot(config, 'app')).toBe(app)
    expect(resolveWorktreeRoot(config, 'big')).toBe(global)
    expect(resolveWorktreeRoot(config, 'other')).toBe(global)
    expect(resolveWorktreeRoot({ worktreeRoots: { app: foreign } }, 'app')).toBeUndefined()
    expect(resolveWorktreeRoot(undefined, 'app')).toBeUndefined()
    expect(configuredWorktreeRoots(config)).toEqual([global, app])
  })
})

describe('Managed worktrees under a custom root', () => {
  it('keeps the default worktree available for listing, reuse and removal after configuring a custom root', async () => {
    configure({})
    const manager = new ProjectManager({ workspaceRoot })
    const tree = await manager.createWorktree('app', undefined, { id: 'aa000001' })
    expect(tree.path).toBe(join(stateRoot, 'worktrees', 'aa000001'))
    expect(existsSync(metadata('aa000001'))).toBe(true)
    configure({ worktreeRoot: join(root, 'new-root') })
    expect(await manager.listWorktrees('app')).toEqual([expect.objectContaining({ id: 'aa000001', path: tree.path })])
    expect((await prepareWorktree(manager, 'app', tree.worktree_id, tree.branch, true)).path).toBe(tree.path)
    expect(await manager.removeWorktree(tree.worktree_id)).toMatchObject({ removed: true })
    expect(existsSync(tree.path)).toBe(false)
  })

  it('creates, lists and removes a worktree under the global custom root while the metadata stays in the state root', async () => {
    const custom = join(root, 'refs', 'worktrees')
    configure({ worktreeRoot: custom })
    const manager = new ProjectManager({ workspaceRoot })
    expect(existsSync(custom)).toBe(false)
    expect(manager.worktreesRoot('app')).toBe(custom)
    const tree = await manager.createWorktree('app', undefined, { id: 'aa000001' })
    // The root is created recursively before git adds the worktree.
    expect(tree).toMatchObject({ path: join(custom, 'aa000001'), branch: 'wrenyard/aa000001' })
    expect(existsSync(join(custom, 'aa000001', '.git'))).toBe(true)
    expect(existsSync(join(stateRoot, 'worktrees', 'aa000001'))).toBe(false)
    expect(JSON.parse(readFileSync(metadata('aa000001'), 'utf8'))).toEqual({ id: 'aa000001', project: 'app', path: tree.path })
    expect(await manager.listWorktrees('app')).toEqual([expect.objectContaining({ id: 'aa000001', path: tree.path, branch: 'wrenyard/aa000001', clean: true })])
    expect(await manager.resolveWorktreePath('aa000001', 'app')).toBe(tree.path)
    expect(await manager.removeWorktree('aa000001')).toMatchObject({ worktree_id: 'aa000001', removed: true })
    expect(existsSync(tree.path)).toBe(false)
    expect(existsSync(metadata('aa000001'))).toBe(false)
    expect(git(checkout, 'worktree', 'list', '--porcelain')).not.toContain('aa000001')
  })

  it('gives one project its own root, merges its worktree from there and keeps another project on the global root', async () => {
    const global = join(root, 'global')
    const big = join(root, 'big-drive')
    configure({ worktreeRoot: global, worktreeRoots: { big } })
    const manager = new ProjectManager({ workspaceRoot })
    const small = await manager.createWorktree('app', undefined, { id: 'aa000002' })
    const large = await manager.createWorktree('big', undefined, { id: 'bb000002' })
    expect(small.path).toBe(join(global, 'aa000002'))
    expect(large.path).toBe(join(big, 'bb000002'))
    // The Router's dispatch path prepares a new worktree in the project's own root and reuses one that already exists.
    const prepared = await prepareWorktree(manager, 'big', 'bb000003', 'wrenyard/bb000003', false)
    expect(prepared.path).toBe(join(big, 'bb000003'))
    expect((await prepareWorktree(manager, 'big', 'bb000002', 'wrenyard/bb000002', true)).path).toBe(large.path)

    writeFileSync(join(large.path, 'feature.txt'), 'feature\n')
    git(large.path, 'add', 'feature.txt')
    commit(large.path, '-m', 'feat: add the feature')
    const feature = git(large.path, 'rev-parse', 'HEAD')
    expect(await manager.mergeWorktree('big', large.worktree_id)).toMatchObject({ merged: true, removed: true, branch_deleted: true, worktree_path: large.path })
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(feature)
    expect(existsSync(large.path)).toBe(false)
    expect(existsSync(metadata(large.worktree_id))).toBe(false)
    expect(git(checkout, 'branch', '--list', large.branch)).toBe('')
    expect(await manager.listWorktrees('app')).toMatchObject([{ id: small.worktree_id, path: small.path }])
    expect(await manager.listWorktrees('big')).toMatchObject([{ id: 'bb000003', path: prepared.path }])
  })

  it('still creates worktrees for other projects when an override points to a file', async () => {
    const file = join(root, 'file')
    writeFileSync(file, 'keep\n')
    configure({ worktreeRoots: { big: file } })
    const manager = new ProjectManager({ workspaceRoot })
    const tree = await manager.createWorktree('app')
    expect(tree.path).toBe(join(stateRoot, 'worktrees', tree.worktree_id))
    await expect(manager.createWorktree('big')).rejects.toThrow()
    expect(readFileSync(file, 'utf8')).toBe('keep\n')
  })

  it('sweeps a finished ticket’s worktree from a custom root and keeps every directory no record of this workspace owns', async () => {
    const custom = join(root, 'refs')
    configure({ worktreeRoot: custom })
    const manager = new ProjectManager({ workspaceRoot })
    const state = new RouterStateStore(workspaceRoot)
    const logs: { level: string; message: string; meta?: unknown }[] = []
    const recovery = new WorktreeRecovery(manager, state, () => false, (level, message, meta) => logs.push({ level, message, meta }))
    const id = 'cc000003'
    const tree = await manager.createWorktree('app', undefined, { id })
    state.writeTodo(todo(id, deliveredTicket(id), tree.path))
    // A directory beside it that no ticket, record, metadata or Git registration claims.
    const unowned = join(custom, 'dd000004')
    mkdirSync(join(unowned, 'out'), { recursive: true })
    writeFileSync(join(unowned, 'note.txt'), 'left behind\n')
    // The same id outside every managed root.
    const external = join(root, 'external', id)
    mkdirSync(external, { recursive: true })
    writeFileSync(join(external, 'keep.txt'), 'keep\n')
    const leftoverId = 'ee000005'
    const leftover = join(custom, leftoverId)
    const otherRoot = join(stateRoot, 'worktrees', leftoverId)
    for (const path of [leftover, otherRoot]) mkdirSync(path)
    state.writeTodo(todo(leftoverId, deliveredTicket(leftoverId), leftover))

    const release = await state.tryRouterLock()
    if (!release) throw new Error('Router lock is held')
    try { await recovery.sweep() } finally { await release() }
    expect(existsSync(tree.path)).toBe(false)
    expect(existsSync(metadata(id))).toBe(false)
    expect(git(checkout, 'branch', '--list', `wrenyard/${id}`)).toBe('')
    expect(git(checkout, 'worktree', 'list', '--porcelain')).not.toContain(id)
    expect(state.readTodo(id).worktree_path).toBeNull()
    expect(existsSync(unowned)).toBe(true)
    expect(existsSync(external)).toBe(true)
    expect(existsSync(leftover)).toBe(false)
    expect(existsSync(otherRoot)).toBe(true)
    expect(logs).toMatchObject([{ level: 'warn', message: expect.stringContaining('dd000004') }, { level: 'info', message: 'Managed worktree sweep finished', meta: { removed: 2, retained: [] } }])
  })

  it('inventories custom-root worktrees in the storage cleanup preview and protects a metadata path outside every managed root', async () => {
    const custom = join(root, 'refs')
    configure({ worktreeRoot: custom })
    const manager = new ProjectManager({ workspaceRoot, stateRoot })
    const tree = await manager.createWorktree('app', undefined, { id: 'aa000005' })
    writeFileSync(join(tree.path, 'payload.txt'), 'x'.repeat(4096))
    // Metadata that names a directory no managed root holds.
    const stray = join(root, 'elsewhere', 'aa000006')
    mkdirSync(stray, { recursive: true })
    writeFileSync(join(stray, 'keep.txt'), 'keep\n')
    mkdirSync(join(stateRoot, 'worktrees', WORKTREE_METADATA_DIR), { recursive: true })
    writeFileSync(metadata('aa000006'), JSON.stringify({ id: 'aa000006', project: 'app', path: stray }))

    const preview = await previewManagedCleanup({ stateRoot, workspaceRoot, projectManager: manager, categories: ['worktrees'], now: new Date() })
    const [kept, strayCandidate] = preview.candidates.sort((left, right) => left.id.localeCompare(right.id))
    expect(kept).toMatchObject({ id: 'aa000005', category: 'worktrees', path: join(custom, 'aa000005'), eligible: false,
      reason: 'worktree removal is managed by ticket delivery; protected' })
    expect(kept?.logicalBytes).toBeGreaterThan(4096)
    expect(strayCandidate).toMatchObject({ id: 'aa000006', category: 'worktrees', path: join(stateRoot, 'worktrees', 'aa000006'), eligible: false,
      reason: 'metadata path is not the managed worktree root; protected', logicalBytes: 0 })
    expect(existsSync(join(stray, 'keep.txt'))).toBe(true)
  })

  it('treats the configured root as a private path in committed text', async () => {
    const custom = join(root, 'refs')
    configure({ worktreeRoot: custom })
    const manager = new ProjectManager({ workspaceRoot })
    const tree = await manager.createWorktree('app', undefined, { id: 'aa000007' })
    writeFileSync(join(tree.path, 'notes.txt'), `Built under ${custom}/${tree.worktree_id}\n`)
    git(tree.path, 'add', 'notes.txt')
    commit(tree.path, '-m', 'feat: describe the build location', '-m', `The worktrees live under ${custom}.`)
    const rules = { prefixes: [], privateRoots: manager.privateWorktreeRoots() }
    expect(await inspectHandoff(tree.path, git(checkout, 'rev-parse', 'main'), 'main', rules)).toMatchObject({ ok: false, code: 'private_path_leak' })
    expect(commitMessageToken(`docs: mention ${custom}.`, rules)).toBe('[private path]')
    expect(commitMessageToken(`docs: mention ${custom}-sibling`, rules)).toBeUndefined()
  })

  it('uses an explicit daemon config for project worktree RPC and storage cleanup preview', async () => {
    const configPath = join(root, 'daemon.json')
    const custom = join(root, 'selected')
    writeFileSync(configPath, JSON.stringify({ router: { worktreeRoot: custom } }))
    configure({ worktreeRoot: join(root, 'ignored') })
    const budget = await fixedBudget()
    const service = new TicketRouterService(workspaceRoot, () => loadWrenyardServiceConfig(configPath), budget)
    const rpc = new RpcRouter()
    registerProjectHandlers(rpc, { workspaceRoot }, service.engine.projects)
    try {
      const tree = await rpc.invoke('project.worktree.create', { project: 'app' }) as { path: string; worktree_id: string }
      expect(tree.path).toBe(join(custom, tree.worktree_id))
      const preview = await previewManagedCleanup({ stateRoot, configPath, categories: ['worktrees'] })
      expect(preview.candidates).toMatchObject([{ path: tree.path, reason: 'worktree removal is managed by ticket delivery; protected' }])
      expect(await rpc.invoke('project.worktree.remove', { worktree_id: tree.worktree_id })).toMatchObject({ removed: true })
      expect(existsSync(tree.path)).toBe(false)
    } finally {
      await service.stop()
      budget.close()
    }
  })
})
