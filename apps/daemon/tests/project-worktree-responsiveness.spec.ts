import { cp, mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectManager, type WorktreeInfo } from '../lib/core/project/manager.mts'
import { nativeCowPlatform, type CowRuntime } from '../lib/core/project/worktree-cow.mts'
import { autoRebaseWorktree } from '../lib/core/project/worktree-driver.mts'
import { GitRepository } from '../lib/core/vcs/repository.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { runGit } from '../lib/core/vcs/git.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { registerProject } from './worktree-git-fixture.ts'

const cleanupWorktreeProcesses = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../lib/core/resources/worktree-processes.mts', () => ({ cleanupWorktreeProcesses }))
vi.mock('../lib/core/vcs/git.mts', () => ({
  runGit: vi.fn(),
}))

let root: string
let workspace: string
let checkout: string
let state: string
let rpc: RpcRouter
let manager: ProjectManager
const project = 'app'
const first = '00000001'
const second = '00000002'
const detached = '00000003'
const newId = '00000004'
const existingIds = [first, second, detached]
const branch = (id: string) => `wrenyard/${id}`
const treePath = (id: string) => join(state, 'worktrees', id)
const metadataPath = (id: string) => join(state, 'worktrees', WORKTREE_METADATA_DIR, `${id}.json`)
const trackedPath = (id: string) => join(treePath(id), 'tracked.txt')

function installProjectHandlers(cow?: Partial<CowRuntime>) {
  manager = new ProjectManager({
    workspaceRoot: workspace, stateRoot: state, gitBin: 'fixture-git', readWorktreeConfig: () => undefined, cow: {
      platform: { ...nativeCowPlatform, platform: 'darwin', deviceId: () => 1, mountType: () => undefined },
      run: async () => { throw new Error('Unexpected native copy command') },
      log: () => {},
      ...cow,
    },
  })
  rpc = new RpcRouter()
  registerProjectHandlers(rpc, { workspaceRoot: workspace }, manager)
}

function gate() {
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  return { waiting, release }
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'project-worktrees-')))
  workspace = join(root, 'workspace')
  checkout = join(root, 'checkout')
  state = join(root, 'state')
  await mkdir(join(checkout, '.git'), { recursive: true })
  await mkdir(join(state, 'worktrees', WORKTREE_METADATA_DIR), { recursive: true })
  registerProject(workspace, project, checkout, { git: {} })
  registerProject(workspace, 'group', checkout, { git: undefined })
  for (const id of [second, detached, first]) {
    await mkdir(treePath(id))
    await writeFile(metadataPath(id), JSON.stringify({ id, project, path: treePath(id) }))
    await writeFile(trackedPath(id), `Existing worktree ${id}\n`)
  }
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  installProjectHandlers()
  vi.mocked(runGit).mockReset()
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

const success = (stdout = '') => ({ code: 0, stdout, stderr: '' })
const failure = { code: 1, stdout: '', stderr: '' }

// Windows compatibility audit: these literal paths exceed CreateProcessW's command-line limit.
const longPaths = Array.from({ length: 650 }, (_, i) => `folder with spaces/${'long-name-'.repeat(i < 200 ? 16 : 6)}[${i}].txt`)
const pathInput = longPaths.join('\0') + '\0'

it('stages long path lists via stdin and rolls back a staged mismatch in bounded batches', async () => {
  const git = vi.mocked(runGit).mockImplementation(async (_, args) => {
    if (args.includes('status')) return success(longPaths.map(path => `?? ${path}\0`).join(''))
    // The empty cached diff after add forces rollback of the whole selection.
    return success()
  })
  await expect(new GitRepository(checkout).commitFiles({ message: 'test: add files', files: longPaths }))
    .rejects.toMatchObject({ code: 'staged_mismatch' })
  expect(git).toHaveBeenCalledWith(checkout, ['--literal-pathspecs', 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'],
    expect.objectContaining({ input: pathInput }))
  const resets = git.mock.calls.map(([, args]) => args).filter(args => args.includes('reset'))
  expect(resets.length).toBeGreaterThan(1)
  for (const args of resets) {
    expect(args.slice(0, 4)).toEqual(['--literal-pathspecs', 'reset', '-q', '--'])
    expect(['git', ...args].map(arg => `"${arg}"`).join(' ').length).toBeLessThan(32_767)
  }
  expect(resets.flatMap(args => args.slice(4))).toEqual(longPaths)
})

it('restores replayed paths via stdin without staging files previously removed from the index', async () => {
  const cwd = treePath(first)
  const dir = join(cwd, '.git')
  await mkdir(dir)
  await writeFile(join(dir, 'index'), 'saved index')
  const git = vi.mocked(runGit).mockImplementation(async (_, args) => {
    if (args[0] === 'branch') return success(branch(first))
    if (args[1] === '--absolute-git-dir') return success(dir)
    if (args[1] === '--git-path') return success(join(dir, 'index'))
    if (args[0] === 'rev-parse') return success('base')
    if (args[0] === 'for-each-ref') return success('refs/heads/main\0target\0\0')
    if (args[0] === 'rev-list') return success('1')
    if (args.includes('status')) return success('D  tracked.txt\0' + longPaths.map(path => ` D ${path}\0`).join(''))
    const output = args.find(arg => arg.startsWith('--output='))
    if (output) await writeFile(output.slice('--output='.length), args.includes('--cached') ? '' : 'unstaged patch')
    if (args[0] === 'write-tree') return success('staged')
    if (args.includes('--diff-filter=u')) return success(pathInput)
    return success()
  })
  await expect(autoRebaseWorktree(cwd, 'main')).resolves.toMatchObject({ status: 'rebased', preserved: longPaths.length + 1 })
  const restores = git.mock.calls.filter(([, args]) => args.includes('restore'))
  expect(restores.map(([, , opts]) => opts?.input)).toEqual(['tracked.txt\0', pathInput])
  const patchIndex = restores[0][2]?.env?.GIT_INDEX_FILE
  expect(patchIndex).toBe(join(dir, 'wrenyard', 'rebase-snapshot', 'patch-index'))
  expect(git.mock.calls.find(([, args]) => args.includes('--cached') && !args.includes('--name-only'))?.[2]?.env?.GIT_INDEX_FILE).toBe(patchIndex)
  expect(restores[1][2]?.env?.GIT_INDEX_FILE).not.toBe(patchIndex)
  expect(restores[1][1]).toEqual(['--literal-pathspecs', 'restore', '--staged', '--source=staged', '--pathspec-from-file=-', '--pathspec-file-nul'])
})

function existingTreeStatus(cwd: string, args: readonly string[]) {
  const id = existingIds.find(id => cwd === treePath(id))
  if (!id) throw new Error(`Unexpected worktree query: ${args.join(' ')}`)
  if (args[0] === 'symbolic-ref') {
    expect(args).toEqual(['symbolic-ref', '--quiet', '--short', 'HEAD'])
    return id === detached ? failure : success(`${branch(id)}\n`)
  }
  expect(args).toEqual(['--no-optional-locks', 'status', '--porcelain', '-unormal'])
  return id === second ? success('?? scratch.txt\n') : success()
}

it('keeps old pool slots at capacity without an expiry and retires excess slots', async () => {
  registerProject(workspace, project, checkout, { worktree: { pool: 1 } })
  const slot = { id: detached, project, path: treePath(detached), pooled: true, created_at: '2020-01-01T00:00:00.000Z', occupied_by: null } as const
  await writeFile(metadataPath(detached), JSON.stringify(slot))
  vi.mocked(runGit).mockImplementation(async (cwd, args) => existingTreeStatus(cwd, args))

  await expect(manager.poolSlotShouldRetire(slot)).resolves.toBe(false)
  await expect(rpc.invoke('project.worktree.list', { project })).resolves.toContainEqual(
    expect.objectContaining({ id: detached, state: 'idle', created_at: slot.created_at, expires_in_days: null }),
  )
  await writeFile(metadataPath(first), JSON.stringify({ ...slot, id: first, path: treePath(first) }))
  await expect(manager.poolSlotShouldRetire(slot)).resolves.toBe(true)
})

it('clears a replaced pool slot temporary directory before reserving it again', async () => {
  registerProject(workspace, project, checkout, { worktree: { pool: 1 } })
  const previous = { ticket: 'APP-1', todo_id: '10000001', branch: branch(first), since: '2026-01-01T00:00:00.000Z' }
  const replacement = { ticket: 'APP-2', todo_id: '10000002', branch: branch(first), since: '2026-01-02T00:00:00.000Z' }
  const slot = { id: first, project, path: treePath(first), pooled: true, created_at: null, occupied_by: previous } as const
  await writeFile(metadataPath(first), JSON.stringify(slot))
  const temporary = join(state, 'worker-tmp', first, 'browser-profile')
  await mkdir(temporary, { recursive: true })
  vi.mocked(runGit).mockImplementation(async (cwd, args) => {
    if (args.join(' ') === 'rev-parse --show-toplevel') return success(`${checkout}\n`)
    if (args.join(' ') === 'worktree list --porcelain -z') return success(`worktree ${checkout}\0HEAD ${'a'.repeat(40)}\0branch refs/heads/main\0\0`)
    if (args.join(' ') === 'worktree prune --expire now') return success()
    throw new Error(`Unexpected Git command: ${args.join(' ')}`)
  })

  await manager.destroyPoolSlot(slot, replacement)

  await expect(stat(temporary)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(manager.readPoolSlot(first)).toMatchObject({ occupied_by: replacement })
})

it('keeps branch, cleanliness and ID order while a later lightweight RPC passes the second tree’s Git status', async () => {
  const entered = gate()
  const resume = gate()
  vi.mocked(runGit).mockImplementation(async (cwd, args, options) => {
    expect(options?.gitBin).toBe('fixture-git')
    if (args.includes('status') && cwd === treePath(second)) {
      entered.release()
      await resume.waiting
    }
    return existingTreeStatus(cwd, args)
  })

  let listed = false
  const listing = rpc.invoke('project.worktree.list', { project }).finally(() => { listed = true })
  try {
    await entered.waiting
    await expect(rpc.invoke('project.describe', { project })).resolves.toMatchObject({ name: project, path: checkout })
    await expect(rpc.invoke('project.status', {})).resolves.toContainEqual({ name: project, path: checkout, worktree_count: 3 })
    expect(listed).toBe(false)
  } finally {
    resume.release()
    await listing.catch(() => {})
  }
  await expect(listing).resolves.toMatchObject([
    { id: first, path: treePath(first), branch: `wrenyard/${first}`, clean: true },
    { id: second, path: treePath(second), branch: `wrenyard/${second}`, clean: false },
    { id: detached, path: treePath(detached), branch: null, clean: true },
  ])
  await expect(rpc.invoke('project.status', { project })).resolves.toMatchObject({ worktrees: await listing })
})

it('shares a project scan, isolates cancellation and refreshes after five seconds or a write', async ({ onTestFinished }) => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
  onTestFinished(() => { now.mockRestore() })
  const entered = gate()
  const resume = gate()
  let modified = false
  const git = vi.mocked(runGit).mockImplementation(async (cwd, args, options) => {
    if (args.includes('status')) {
      entered.release()
      await resume.waiting
      options?.signal?.throwIfAborted()
      if (modified && cwd === treePath(first)) return success(' M tracked.txt\n')
    }
    return existingTreeStatus(cwd, args)
  })
  const scans = () => git.mock.calls.filter(([, args]) => args.includes('status')).length
  const controller = new AbortController()
  const cancelled = manager.listWorktrees(project, controller.signal)
  const listing = manager.listWorktrees(project)
  await entered.waiting
  controller.abort()
  await expect(cancelled).rejects.toThrow()
  resume.release()
  const trees = await listing
  expect(trees.map(tree => tree.clean)).toEqual([true, false, true])
  now.mockReturnValue(Date.now() + 4_999)
  expect(await manager.status(project)).toMatchObject({ worktrees: trees })
  expect(scans()).toBe(3)
  now.mockReturnValue(Date.now() + 1)
  await manager.listWorktrees(project)
  expect(scans()).toBe(6)
  await manager.withWorktreeLock(project, undefined, async () => { modified = true })
  expect((await manager.listWorktrees(project))[0].clean).toBe(false)
  expect(scans()).toBe(9)
})

it('forwards cancellation to Git during removal and retains the worktree and its metadata', async () => {
  const entered = gate()
  const controller = new AbortController()
  const before = await readFile(metadataPath(second), 'utf-8')
  await writeFile(join(treePath(second), '.git'), 'gitdir: fixture\n')
  vi.mocked(runGit).mockImplementation(async (cwd, args, options) => {
    expect(cwd).toBe(treePath(second))
    expect(args).toEqual(['--no-optional-locks', 'status', '--porcelain', '-unormal', '--ignore-submodules=none'])
    const signal = options?.signal
    expect(signal).toBe(controller.signal)
    const stopped = new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }))
    entered.release()
    await stopped
    return failure
  })

  const removing = rpc.invoke('project.worktree.remove', { worktree_id: second }, { signal: controller.signal })
  try {
    await entered.waiting
    await expect(rpc.invoke('project.list', {})).resolves.toHaveLength(2)
  } finally {
    controller.abort(new Error('cancelled by caller'))
    await removing.catch(() => {})
  }
  await expect(removing).resolves.toMatchObject({ removed: false, error: 'cancelled by caller' })
  expect(await readFile(metadataPath(second), 'utf-8')).toBe(before)
  expect(await readFile(join(treePath(second), '.git'), 'utf-8')).toBe('gitdir: fixture\n')
  expect(vi.mocked(runGit)).toHaveBeenCalledTimes(1)
})

it('cleans matching processes before removing a validated worktree', async () => {
  const cwd = treePath(first)
  await writeFile(join(cwd, '.git'), 'gitdir: fixture\n')
  const temp = join(state, 'worker-tmp', first)
  const otherTemp = join(state, 'worker-tmp', second)
  for (const dir of [temp, otherTemp]) await mkdir(join(dir, 'profile'), { recursive: true })
  cleanupWorktreeProcesses.mockClear()
  const git = vi.mocked(runGit).mockImplementation(async (current, args) => {
    if (args.includes('status')) return success()
    if (args.join(' ') === `worktree remove --force ${cwd}`) {
      expect(current).toBe(checkout)
      await rm(cwd, { recursive: true, force: true })
    }
    return success()
  })

  await expect(rpc.invoke('project.worktree.remove', { worktree_id: first })).resolves.toMatchObject({ removed: true })
  expect(cleanupWorktreeProcesses).toHaveBeenCalledWith(cwd)
  await expect(stat(temp)).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await stat(otherTemp)).isDirectory()).toBe(true)
  const removal = git.mock.calls.findIndex(([, args]) => args.join(' ') === `worktree remove --force ${cwd}`)
  expect(cleanupWorktreeProcesses.mock.invocationCallOrder[0]).toBeLessThan(git.mock.invocationCallOrder[removal])
})

it('cleans inactive worker temporary directories at the disk brake while retaining active and unrelated worktrees', async () => {
  const activeTodo = '10000002'
  const inactiveTodo = '10000003'
  const inactiveKey = TicketBoard.run(workspace, false, board => board.create({ type: 'task', title: 'Inactive Worker', project })).key
  const activeKey = TicketBoard.run(workspace, false, board => board.create({ type: 'task', title: 'Active Worker', project })).key
  TicketBoard.run(workspace, false, board => board.claim(inactiveKey, { todo_id: inactiveTodo, worktree_id: first, branch: branch(first) }))
  TicketBoard.run(workspace, false, board => board.claim(activeKey, { todo_id: activeTodo, worktree_id: second, branch: branch(second) }))
  await mkdir(join(state, 'worker-tmp', first), { recursive: true })
  await mkdir(join(state, 'worker-tmp', second), { recursive: true })
  await mkdir(join(state, 'worker-tmp', detached), { recursive: true })

  await manager.sweepInactiveWorkerTemps(new Set(), new Set([activeKey]))

  await expect(stat(join(state, 'worker-tmp', first))).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await stat(join(state, 'worker-tmp', second))).isDirectory()).toBe(true)
  expect((await stat(join(state, 'worker-tmp', detached))).isDirectory()).toBe(true)
})

it('sweeps only the Worker temporary directories whose worktree is gone', async () => {
  const held = '00000005'
  const orphan = '00000006'
  const { key } = TicketBoard.run(workspace, false, board => board.create({ type: 'task', title: 'Held', project }))
  TicketBoard.run(workspace, false, board => board.claim(key, { todo_id: held, worktree_id: held, branch: branch(held) }))
  // Metadata alone and a directory alone each still prove a worktree.
  await rm(treePath(first), { recursive: true })
  await rm(metadataPath(second))
  const outside = join(root, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'keep.txt'), 'keep')
  for (const id of [first, second, held, orphan]) await mkdir(join(state, 'worker-tmp', id), { recursive: true })
  await symlink(outside, join(state, 'worker-tmp', orphan, 'link'), 'junction')

  await manager.sweepWorkerTemps()
  expect((await readdir(join(state, 'worker-tmp'))).sort()).toEqual([first, second, held])
  expect(await readFile(join(outside, 'keep.txt'), 'utf-8')).toBe('keep')
})

it('rejects pure group worktree commands while its project overview remains empty', async () => {
  await expect(rpc.invoke('project.worktree.list', { project: 'group' })).rejects.toMatchObject({
    data: { code: 'worktree_unsupported_group' },
  })
  await expect(rpc.invoke('project.status', { project: 'group' })).resolves.toMatchObject({ worktrees: [] })
  expect(vi.mocked(runGit)).not.toHaveBeenCalled()
})

it('omits a missing checkout from both lists and preserves its metadata and sibling results', async () => {
  vi.mocked(runGit).mockImplementation(async (cwd, args) => existingTreeStatus(cwd, args))
  const before = await rpc.invoke('project.worktree.list', { project }) as WorktreeInfo[]
  expect(before.map(tree => tree.id)).toEqual(existingIds)
  const metadata = await readFile(metadataPath(first), 'utf-8')
  await rm(treePath(first), { recursive: true })
  vi.mocked(runGit).mockClear()

  const siblings = before.filter(tree => tree.id !== first)
  expect(siblings.map(({ id, branch, clean }) => ({ id, branch, clean }))).toEqual([
    { id: second, branch: branch(second), clean: false },
    { id: detached, branch: null, clean: true },
  ])
  await expect(rpc.invoke('project.worktree.list', { project })).resolves.toEqual(siblings)
  await expect(rpc.invoke('project.status', { project })).resolves.toEqual({ name: project, path: checkout, worktrees: siblings })
  expect(vi.mocked(runGit).mock.calls.map(([cwd]) => cwd)).not.toContain(treePath(first))
  expect(await readFile(metadataPath(first), 'utf-8')).toBe(metadata)
})

function existingRegistrations(): Map<string, string | null> {
  return new Map([[checkout, 'main'], [treePath(first), branch(first)], [treePath(second), branch(second)], [treePath(detached), null]])
}

function existingBranches(): Set<string> {
  return new Set(['main', branch(first), branch(second)])
}

async function existingFiles() {
  return Promise.all(existingIds.map(async id => ({
    metadata: await readFile(metadataPath(id), 'utf-8'),
    contents: await readFile(trackedPath(id), 'utf-8'),
  })))
}

function createWorktree(id = newId, signal?: AbortSignal) {
  return rpc.invoke('project.worktree.create', { project, worktree_id: id }, { signal })
}

// The Git boundary tracks registrations and refs independently of the metadata files.
function mockCreationGit(options: { fail?: 'add' | 'submodule'; beforeAdd?: () => Promise<void> } = {}) {
  const registrations = existingRegistrations()
  const branches = existingBranches()
  const newPath = treePath(newId)
  const newBranch = branch(newId)
  const head = 'a'.repeat(40)
  const git = vi.mocked(runGit).mockImplementation(async (cwd, args, opts) => {
    expect(opts?.gitBin).toBe('fixture-git')
    switch (args.join(' ')) {
      case 'rev-parse --show-toplevel':
        expect(cwd).toBe(checkout)
        return success(`${checkout}\n`)
      case 'rev-parse --path-format=absolute --git-common-dir':
        return success(`${join(checkout, '.git')}\n`)
      case 'rev-parse --verify HEAD':
      case 'rev-parse HEAD':
        return success(`${head}\n`)
      case 'for-each-ref --format=%(refname)%00%(objectname)%00%(worktreepath)%00 refs/heads/main':
        return branches.has('main') ? success(`refs/heads/main\0${head}\0${checkout}\0`) : success()
      case `for-each-ref --format=%(refname)%00%(objectname)%00%(worktreepath)%00 refs/heads/${newBranch}`: {
        if (!branches.has(newBranch)) return success()
        const wt = [...registrations].find(([, name]) => name === newBranch)?.[0] ?? ''
        return success(`refs/heads/${newBranch}\0${head}\0${wt}\0`)
      }
      case `rev-parse --verify refs/heads/${newBranch}`:
        return branches.has(newBranch) ? success(`${head}\n`) : failure
      case 'worktree list --porcelain -z':
        return success([...registrations].map(([path, name]) => {
          const ref = name === null ? 'detached' : `branch refs/heads/${name}`
          return `worktree ${path}\0HEAD ${head}\0${ref}\0\0`
        }).join(''))
      case `worktree add --no-checkout -b ${newBranch} ${newPath} ${head}`:
      case `worktree add --no-checkout -b ${newBranch} ${newPath}`:
        expect(cwd).toBe(checkout)
        await options.beforeAdd?.()
        // A post-checkout hook can fail after Git creates the directory, registration and branch.
        await mkdir(newPath)
        await writeFile(join(newPath, '.git'), 'gitdir: fixture\n')
        registrations.set(newPath, newBranch)
        branches.add(newBranch)
        return options.fail === 'add' ? { ...failure, stderr: 'post-checkout hook failed' } : success()
      case 'checkout --force':
        expect(cwd).toBe(newPath)
        return success()
      case 'cat-file -e HEAD:.gitmodules':
        expect(cwd).toBe(newPath)
        return options.fail === 'submodule' ? success() : failure
      case 'submodule update --init --recursive':
        expect(cwd).toBe(newPath)
        return { ...failure, stderr: 'submodule update failed' }
      case `worktree remove --force ${newPath}`:
        expect(cwd).toBe(checkout)
        expect(registrations.delete(newPath)).toBe(true)
        await rm(newPath, { recursive: true })
        return success()
      case 'worktree prune --expire now':
        return success()
      case `update-ref -d refs/heads/${newBranch} ${head}`:
      case `branch -D ${newBranch}`:
        expect(cwd).toBe(checkout)
        expect(registrations.has(newPath)).toBe(false)
        expect(branches.delete(newBranch)).toBe(true)
        return success()
      case 'ls-files -z -- :(icase,literal)node_modules':
        expect([checkout, newPath]).toContain(cwd)
        return success()
      case 'check-ignore -v -- node_modules/':
        expect(cwd).toBe(newPath)
        return success('.gitignore:1:node_modules/\tnode_modules/\n')
      case 'check-ignore --no-index -q -- node_modules':
        expect(cwd).toBe(checkout)
        return success()
      case 'branch --show-current':
        expect(cwd).toBe(newPath)
        return success(`${registrations.get(cwd)}\n`)
      default:
        throw new Error(`Unexpected Git command: ${args.join(' ')}`)
    }
  })
  return { registrations, branches, git }
}

it.each([
  { fail: 'add', message: 'Git worktree add failed' },
  { fail: 'submodule', message: 'Could not initialize the worktree submodules.' },
] as const)('rolls back only the new worktree after a $fail failure', async ({ fail, message }) => {
  const before = await existingFiles()
  const { git, registrations, branches } = mockCreationGit({ fail })
  const attempt = createWorktree()
  await expect(attempt).rejects.toThrow(message)
  if (fail === 'submodule') await expect(attempt).rejects.toMatchObject({ data: { code: 'submodule_init_failed' } })

  const changes = git.mock.calls.map(([, args]) => args).filter(args =>
    args[0] === 'worktree' && args[1] !== 'list' || args[0] === 'update-ref' && args[1] === '-d')
  expect(changes).toEqual([
    ['worktree', 'add', '--no-checkout', '-b', branch(newId), treePath(newId), 'a'.repeat(40)],
    ['worktree', 'remove', '--force', treePath(newId)],
    ['worktree', 'prune', '--expire', 'now'],
    ['update-ref', '-d', `refs/heads/${branch(newId)}`, 'a'.repeat(40)],
  ])
  expect(registrations).toEqual(existingRegistrations())
  expect(branches).toEqual(existingBranches())
  await expect(stat(treePath(newId))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(metadataPath(newId))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await existingFiles()).toEqual(before)
})

it('rejects a second create of the same ID while the first is waiting in Git', async () => {
  const before = await existingFiles()
  const entered = gate()
  const resume = gate()
  const { git, registrations, branches } = mockCreationGit({ beforeAdd: async () => {
    entered.release()
    await resume.waiting
  } })
  const creating = createWorktree()
  try {
    await Promise.race([entered.waiting, creating])
    await expect(createWorktree(newId, AbortSignal.timeout(1_000))).rejects.toThrow(/already being created|already exists/u)
    await expect(stat(metadataPath(newId))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(registrations).toEqual(existingRegistrations())
    expect(branches).toEqual(existingBranches())
  } finally {
    resume.release()
    await creating.catch(() => {})
  }

  await expect(creating).resolves.toMatchObject({ worktree_id: newId, path: treePath(newId), branch: branch(newId) })
  expect(git.mock.calls.filter(([, args]) => args[0] === 'worktree' && args[1] === 'add')).toHaveLength(1)
  expect(registrations).toEqual(existingRegistrations().set(treePath(newId), branch(newId)))
  expect(branches).toEqual(existingBranches().add(branch(newId)))
  expect(JSON.parse(await readFile(metadataPath(newId), 'utf-8'))).toMatchObject({
    id: newId,
    project,
    path: treePath(newId),
    owner: { kind: 'cli' },
    lease: { owner: { kind: 'cli' }, branch: branch(newId), branch_ownership: 'cli_managed' },
  })
  expect(await existingFiles()).toEqual(before)
})

it('rejects a checkout for a different todo and preserves the occupied pool slot', async () => {
  const owner = { ticket: 'APP-1', todo_id: '10000001', branch: branch(first), since: '2026-01-01T00:00:00.000Z' }
  await writeFile(metadataPath(first), JSON.stringify({
    id: first, project, path: treePath(first), pooled: true, created_at: null, occupied_by: owner,
  }))
  const before = await existingFiles()
  const { git, registrations, branches } = mockCreationGit()

  await expect(manager.createWorktree(project, branch(first), {
    id: first, occupant: { ...owner, ticket: 'APP-2', todo_id: '10000002' },
  })).rejects.toThrow('already exists')

  expect(git.mock.calls.map(([, args]) => args)).toEqual([['rev-parse', '--show-toplevel']])
  expect(registrations).toEqual(existingRegistrations())
  expect(branches).toEqual(existingBranches())
  expect(await existingFiles()).toEqual(before)
})

it('completes lightweight project requests while cache copying is paused and then publishes the new worktree', async () => {
  const entered = gate()
  const resume = gate()
  registerProject(workspace, project, checkout, { git: {}, worktree: { prewarm: ['node_modules'] } })
  const source = join(checkout, 'node_modules')
  const destination = join(treePath(newId), 'node_modules')
  await mkdir(source, { recursive: true })
  await writeFile(join(source, 'cache.txt'), 'cached data\n')
  const copyTree = vi.fn(async (from: string, to: string) => {
    entered.release()
    await resume.waiting
    await cp(from, to, { recursive: true })
  })
  installProjectHandlers({
    platform: { ...nativeCowPlatform, platform: 'darwin', deviceId: () => 1, mountType: () => 'apfs', copyTree },
  })
  mockCreationGit()

  let completed = false
  const creating = createWorktree().finally(() => { completed = true })
  try {
    await Promise.race([entered.waiting, creating])
    await expect(rpc.invoke('project.describe', { project })).resolves.toMatchObject({ name: project, path: checkout })
    await expect(rpc.invoke('project.status', {})).resolves.toContainEqual({ name: project, path: checkout, worktree_count: 4 })
    await expect(manager.withWorktreeLock(project, undefined, async () => 'available')).resolves.toBe('available')
    expect(completed).toBe(false)
    await expect(stat(metadataPath(newId))).resolves.toBeDefined()
  } finally {
    resume.release()
    await creating.catch(() => {})
  }

  await expect(creating).resolves.toMatchObject({ worktree_id: newId, branch: branch(newId), cow: true, prewarmed: ['node_modules'] })
  expect(copyTree).toHaveBeenCalledExactlyOnceWith(source, destination, expect.any(Function))
  expect(await readFile(join(destination, 'cache.txt'), 'utf-8')).toBe('cached data\n')
  expect(JSON.parse(await readFile(metadataPath(newId), 'utf-8'))).toMatchObject({
    id: newId,
    project,
    path: treePath(newId),
    owner: { kind: 'cli' },
    lease: { owner: { kind: 'cli' }, branch: branch(newId), branch_ownership: 'cli_managed' },
  })
})
