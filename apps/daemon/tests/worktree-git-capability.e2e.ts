import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WRENYARD_PROTOCOL_VERSION } from '@wrenyard/control/transport'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runWrenyardCli } from '../../cli/src/index.mts'
import { createIpcServer, type IpcServer } from '../lib/control/ipc-server.mts'
import { discoverProjects } from '../lib/core/project/loader.mts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { nativeCowPlatform } from '../lib/core/project/worktree-cow.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { readProcessIdentity } from '../lib/server/handlers/core.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { addSubmodule, commit, git, initRepo, registerProject, useLocalSubmodules } from './worktree-git-fixture.ts'

let root: string
let workspace: string
let state: string
let checkout: string
let ipc: IpcServer | undefined
let rpc: RpcRouter
let manager: ProjectManager

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'git-capability-')))
  workspace = join(root, 'workspace')
  state = join(root, 'state')
  checkout = initRepo(root, 'checkout')
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  vi.stubEnv('WRENYARD_IPC_PATH', join(root, 'test.sock'))
  useLocalSubmodules()
  // This file covers the CLI and submodules; the copy-on-write probe is exercised by worktree-cow.e2e.ts.
  manager = new ProjectManager({ workspaceRoot: workspace, stateRoot: state, readWorktreeConfig: () => undefined,
    cow: { platform: { ...nativeCowPlatform, platform: 'linux', cloneFile: () => { throw Object.assign(new Error('reflink unsupported'), { code: 'ENOTSUP' }) } } } })
  rpc = new RpcRouter()
  registerProjectHandlers(rpc, { workspaceRoot: workspace }, manager)
})

afterEach(async () => {
  await ipc?.close()
  ipc = undefined
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

async function connectCli() {
  rpc.register('health.ping', () => ({ ok: true as const, uptimeMs: 0, protocolVersion: WRENYARD_PROTOCOL_VERSION, identity: readProcessIdentity() }))
  ipc = await createIpcServer({ path: process.env.WRENYARD_IPC_PATH!, onMessage: request => rpc.handleMessage(request) })
}

const cli = (...args: string[]) => runWrenyardCli(['project', 'worktree', ...args])
const metaDir = () => join(state, 'worktrees', WORKTREE_METADATA_DIR)

// Worktree pool and hierarchy spec, sections 2.2, 2.3 and 3.1 (A1): only a missing git block is a pure group.
it('loads the hierarchy and valid pools while reporting ignored worktree settings', () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  registerProject(workspace, 'group', checkout, { git: undefined, worktree: { pool: 4, bootstrap: 'invalid' } })
  registerProject(workspace, 'group/local', checkout, { git: { default_branch: 'main' }, worktree: { pool: 2 } })
  registerProject(workspace, 'group/bare', checkout, { git: {} })
  for (const [index, pool] of [0, 17, 1.5, '4', -2].entries()) {
    registerProject(workspace, `group/bad${index}`, checkout, { worktree: { pool, bootstrap: { copy: ['settings'] } } })
  }
  registerProject(workspace, 'group/app', checkout, { worktree: { pool: 4 } })
  registerProject(workspace, 'min', checkout, { worktree: { pool: 1 } })
  registerProject(workspace, 'max', checkout, { worktree: { pool: 16 } })
  const projects = discoverProjects(workspace)
  const group = projects.get('group')!
  expect(group.config.worktree).toBeUndefined()
  expect(group.children.map(child => child.id)).toContain('group/app')
  expect(projects.get('group/local')?.config).toMatchObject({ git: { remote: '', default_branch: 'main' }, worktree: { pool: 2 } })
  expect(projects.get('group/bare')?.config.git).toEqual({ remote: '' })
  expect(manager.getProject('group')).toMatchObject({ noWorktree: true })
  expect(manager.getProject('group/local')).toMatchObject({ worktreePool: 2, defaultBranch: 'main' })
  expect(manager.getProject('group/local').noWorktree).toBeUndefined()
  expect(manager.getProject('group/bare').noWorktree).toBeUndefined()
  for (let index = 0; index < 5; index++) {
    const child = projects.get(`group/bad${index}`)!
    expect(child.parent).toBe(group)
    expect(child.config.worktree).toEqual({ bootstrap: { copy: ['settings'] }, poolInvalid: true })
  }
  expect(projects.get('group/app')?.parent).toBe(group)
  expect(manager.getProject('group/app').worktreePool).toBe(4)
  expect(manager.getProject('min').worktreePool).toBe(1)
  expect(manager.getProject('max').worktreePool).toBe(16)
  expect(error.mock.calls.flat()).toHaveLength(6)
  expect(error).toHaveBeenCalledWith(expect.stringMatching(/Ignoring worktree config in .*group\.fmproj: pure group project has no git config/u))
  expect(error.mock.calls.slice(1).every(([line]) => /worktree\.pool in .*: must be an integer from 1 to 16/u.test(line))).toBe(true)
  expect(error.mock.calls.flat().join('\n')).not.toContain(root)
})

// Declarative prewarm paths share the worktree block with pool and bootstrap settings.
it('normalizes declared caches in order and rejects invalid prewarm configurations', () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const bootstrap = { copy: ['settings'], symlink: ['shared'] }
  const prewarm = ['build\\cache\\', 'target', './build//cache/', '.godot', 'target/']
  registerProject(workspace, 'app', checkout, { git: {}, worktree: { pool: 2, prewarm, bootstrap } })
  const dir = join(workspace, 'projects', 'app')
  renameSync(join(dir, 'app.fmproj'), join(dir, 'app.wyproj'))
  const invalid = ['cache', null, [1], [''], [' '], ['.'], ['a\0b'], ['/root'], ['C:\\root'], ['D:cache'], ['\\\\host\\share'],
    ['../cache'], ['a\\..\\b'], ['.git'], ['.git/config'], ['ok', 'nested/.GIT/objects']]
  for (const [i, value] of invalid.entries()) registerProject(workspace, `bad${i}`, checkout, { worktree: { prewarm: value } })
  const projects = discoverProjects(workspace)
  expect([...projects.keys()]).toEqual(['app'])
  const expected = ['build/cache', 'target', '.godot']
  expect(projects.get('app')?.config.worktree).toEqual({ pool: 2, prewarm: expected, bootstrap })
  expect(manager.getProject('app')).toMatchObject({ worktreePool: 2, prewarm: expected })
  expect(error).toHaveBeenCalledTimes(invalid.length)
  expect(error.mock.calls.every(([line]) => line.includes('worktree.prewarm'))).toBe(true)
})

// Bootstrap paths must match Git's slash-separated status entries and never name the checkout root.
it('normalizes Windows bootstrap paths and rejects empty or rooted results', () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const bootstrap = { copy: [' .\\config\\local/ '], symlink: ['shared//.\\data\\'] }
  registerProject(workspace, 'app', checkout, { worktree: { bootstrap } })
  registerProject(workspace, 'empty', checkout, { worktree: { bootstrap: { copy: ['.\\./'] } } })
  registerProject(workspace, 'drive', checkout, { worktree: { bootstrap: { symlink: ['./C:\\data'] } } })
  const projects = discoverProjects(workspace)
  expect([...projects.keys()]).toEqual(['app'])
  expect(projects.get('app')?.config.worktree?.bootstrap).toEqual({ copy: ['config/local'], symlink: ['shared/data'] })
  expect(error).toHaveBeenCalledWith(expect.stringContaining('worktree.bootstrap.copy'))
  expect(error).toHaveBeenCalledWith(expect.stringContaining('worktree.bootstrap.symlink'))
})

// Worktree pool and hierarchy spec, sections 2.2 and 2.3 (A2, A3).
it('rejects all worktree commands on groups and refuses to create a worktree from a repository subdirectory', async () => {
  registerProject(workspace, 'group', checkout, { git: undefined })
  const childPath = join(checkout, 'child')
  mkdirSync(childPath)
  registerProject(workspace, 'group/app', childPath)
  mkdirSync(metaDir(), { recursive: true })
  const worktree_id = 'abcdef10'
  writeFileSync(join(metaDir(), `${worktree_id}.json`), JSON.stringify({ id: worktree_id, project: 'group', path: manager.worktreePath(worktree_id) }))
  const blocked = { data: { code: 'worktree_unsupported_group' }, message: expect.stringContaining('请对其下的 Git 子项目操作。') }
  for (const method of ['list', 'create', 'remove', 'merge', 'rebase']) {
    const params = method === 'list' ? { project: 'group' } : { project: 'group', worktree_id }
    await expect(rpc.invoke(`project.worktree.${method}`, params)).rejects.toMatchObject(blocked)
  }
  await expect(rpc.invoke('project.worktree.remove', { worktree_id })).rejects.toMatchObject(blocked)
  await expect(rpc.invoke('project.status', {})).resolves.toContainEqual(expect.objectContaining({ name: 'group', worktree_count: 0 }))
  await expect(rpc.invoke('project.worktree.create', { project: 'group/app', worktree_id: 'abcdef11' })).rejects.toMatchObject({
    data: { code: 'worktree_not_git_root' }, message: expect.stringContaining('不是 Git 仓库根目录'),
  })
  expect(existsSync(manager.worktreePath('abcdef11'))).toBe(false)
  expect(existsSync(join(metaDir(), 'abcdef11.json'))).toBe(false)
  expect(await manager.registeredWorktrees(checkout)).toEqual([{ path: checkout, branch: 'main' }])

  await connectCli()
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  for (const args of [['list', 'group'], ['create', 'group'], ['remove', worktree_id], ['merge', 'group', worktree_id], ['rebase', 'group', worktree_id]]) {
    expect(await cli(...args)).toBe(1)
    expect(error).toHaveBeenLastCalledWith(expect.stringContaining('请对其下的 Git 子项目操作。'))
  }
})

// Worktree pool and hierarchy spec, sections 3.9 and 4 (A4).
it('creates disposable worktrees through the CLI with recursive submodules and removes them only when clean', async () => {
  const leaf = initRepo(root, 'leaf')
  const child = initRepo(root, 'child')
  addSubmodule(child, leaf, 'nested')
  addSubmodule(checkout, child, 'module')
  registerProject(workspace, 'app', checkout, { worktree: { pool: 1 } })
  await connectCli()
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  expect(await cli('create', 'app', '--json')).toBe(0)
  const created = JSON.parse(output.mock.lastCall![0])
  expect(created).toMatchObject({ worktree_id: expect.stringMatching(/^[0-9a-f]{8}$/u), cow: false, lfs_cow: false, prewarmed: [] })
  const path: string = created.path
  expect(git(path, 'submodule', 'status', '--recursive').split('\n')).toEqual([
    expect.stringMatching(/^ [0-9a-f]+ module /u), expect.stringMatching(/^ [0-9a-f]+ module\/nested /u),
  ])
  expect(await cli('list', 'app', '--json')).toBe(0)
  expect(JSON.parse(output.mock.lastCall![0])).toMatchObject([{ id: created.worktree_id, clean: true, pooled: false, ticket: null, expires_in_days: null }])
  const dirty = join(path, 'module', 'nested', 'scratch.txt')
  writeFileSync(dirty, 'keep this\n')
  expect(await cli('remove', created.worktree_id)).toBe(1)
  expect(existsSync(dirty)).toBe(true)
  rmSync(dirty)
  expect(await cli('remove', created.worktree_id)).toBe(0)
  expect(existsSync(path)).toBe(false)
  expect(existsSync(join(metaDir(), `${created.worktree_id}.json`))).toBe(false)
  expect(await manager.registeredWorktrees(checkout)).toHaveLength(1)
})

// Worktree pool and hierarchy spec, section 4.2 (A4).
it('rolls back the linked checkout, Git registration, branch and metadata when a nested submodule fails', async () => {
  const leaf = initRepo(root, 'leaf')
  const child = initRepo(root, 'child')
  addSubmodule(child, leaf, 'nested')
  git(child, 'config', '-f', '.gitmodules', 'submodule.nested.url', join(root, 'missing'))
  commit(child, 'chore: change nested source', '.gitmodules')
  addSubmodule(checkout, child, 'module')
  registerProject(workspace, 'app', checkout)
  const id = 'abcdef12'
  const error = await rpc.invoke('project.worktree.create', { project: 'app', worktree_id: id }).catch(error => error)
  expect(error).toMatchObject({ data: { code: 'submodule_init_failed' } })
  expect(error instanceof Error && error.message).not.toContain(root)
  expect(existsSync(manager.worktreePath(id))).toBe(false)
  expect(existsSync(join(metaDir(), `${id}.json`))).toBe(false)
  expect(await manager.registeredWorktrees(checkout)).toHaveLength(1)
  expect(git(checkout, 'branch', '--list', `wrenyard/${id}`)).toBe('')
})
