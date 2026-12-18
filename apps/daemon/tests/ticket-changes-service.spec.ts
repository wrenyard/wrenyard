// Ticket changes contract, sections 5.1–5.5. Only the Git process boundary is replaced.
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import type { TicketChangesResult, TicketDiffParams, TicketDiffResult, TicketView } from '@wrenyard/protocol/workspace'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { RouterStateStore } from '../lib/core/router/state-store.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { CHANGE_LIMITS } from '../lib/core/vcs/change-set.mts'
import { runGit, type GitRunResult } from '../lib/core/vcs/git.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

vi.mock('../lib/core/vcs/git.mts', () => ({ runGit: vi.fn(), runGitSync: () => { throw new Error('Unexpected synchronous Git call') } }))

const project = 'sample'
const id = 'a1b2c3d4'
const branch = `wrenyard/${id}`
const base = 'b'.repeat(40)
const head = 'a'.repeat(40)
const first = 'c'.repeat(40)
const success = (stdout: string): GitRunResult => ({ code: 0, stdout, stderr: '' })
const missing = { code: 1, stdout: '', stderr: '' }
const record = (sha: string, path: string) => `${sha}\x1f2026-12-12T10:00:00Z\x1fedit ${path}\x1e\0\n:100644 100644 1234567 7654321 M\0${path}\0` + `1\t1\t${path}\0`
const patch = (path: string) => `diff --git a/${path} b/${path}\n@@ -1 +1 @@\n-before\n+after\n`
let root: string
let workspace: string
let checkout: string
let tree: string
let rpc: RpcRouter
let key: string
let refs: Map<string, string>
let intercept: ((args: readonly string[], signal: AbortSignal) => Promise<GitRunResult> | undefined) | undefined
const calls = (arg: string) => vi.mocked(runGit).mock.calls.map(([, args]) => args).filter(args => args.includes(arg))
const changes = (signal?: AbortSignal) => rpc.invoke('ticket.changes', { key }, { signal }) as Promise<TicketChangesResult>
const diff = (params: Omit<TicketDiffParams, 'key'> = {}) => rpc.invoke('ticket.diff', { key, ...params }) as Promise<TicketDiffResult>

function gate() {
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  return { waiting, release }
}

async function create(params: object = {}) {
  const ticket = await rpc.invoke('ticket.create', { project, title: 'Change the ledger', ...params }) as TicketView
  key = ticket.key
  return ticket
}

async function bound() {
  await create()
  await rpc.invoke('ticket.update', { key, worktree_id: id })
  await rpc.invoke('ticket.transition', { key, to: 'in_progress' })
}

async function delivered(start: string | null = base) {
  await create()
  await rpc.invoke('ticket.transition', { key, to: 'in_progress' })
  await rpc.invoke('ticket.transition', { key, to: 'in_review' })
  await TicketBoard.mutateAsync(workspace, board => board.completeDelivery(key, {}, {
    commit: head, candidate: head, base: start, mergedBranch: 'main', pushed: false, released: true, evidence: [],
  }))
}

beforeEach(async ({ onTestFinished }) => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ticket-changes-service-')))
  workspace = join(root, 'workspace')
  checkout = join(root, 'checkout')
  const state = join(root, 'state')
  tree = join(state, 'worktrees', id)
  await mkdir(checkout)
  await mkdir(tree, { recursive: true })
  await writeFile(join(tree, 'notes.txt'), 'first\nsecond')
  const metadata = join(state, 'worktrees', WORKTREE_METADATA_DIR)
  await mkdir(metadata)
  await writeFile(join(metadata, `${id}.json`), JSON.stringify({ id, project, path: tree }))
  for (const name of [project, 'plain', 'elsewhere']) {
    const dir = join(workspace, 'projects', name)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, `${name}.wyproj`), JSON.stringify({ name, description: 'Changes fixture',
      hosts: name === 'elsewhere' ? undefined : { [hostname()]: checkout, 'other-device': checkout }, git: name === 'plain' ? undefined : {} }))
  }
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace } }, { configDir: workspace })
  const budget = await fixedBudget()
  const runtime = new PiRuntimeService({ readConfig: config })
  const service = new TicketRouterService(workspace, config, budget, runtime)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, config)
  service.chat = undefined
  service.engine.ticketBot = undefined
  onTestFinished(async () => {
    await service.stop()
    await runtime.shutdown()
    budget.close()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })
  intercept = undefined
  refs = new Map([[head, head], [base, base], ['HEAD', head], [`refs/heads/${branch}`, head]])
  vi.mocked(runGit).mockReset().mockImplementation(async (cwd, args, options) => {
    const response = intercept?.(args, options!.signal!)
    if (response) return response
    if (args.includes('--show-toplevel')) return success(`${cwd}\n${join(checkout, '.git')}\n`)
    if (args.includes('--verify')) {
      const hash = refs.get(args.at(-1)!.replace(/\^\{commit\}$/u, ''))
      return hash ? success(hash) : missing
    }
    if (args[0] === 'branch') return success(branch)
    if (args[0] === 'merge-base') return success(base)
    if (args.includes('status')) return success('1 .M N... tracked.txt\0? notes.txt\0')
    if (args[0] === 'check-ignore') return missing
    if (args[0] === 'log') return success(record(head, 'feature.txt') + (args.includes('--max-count=1') ? '' : record(first, 'tracked.txt')))
    const paths = args.includes('show') ? ['feature.txt'] : args.includes(head) && !args.includes(base) ? ['tracked.txt'] : ['feature.txt', 'tracked.txt']
    if (args.includes('--name-status')) return success(paths.map(path => `M\0${path}\0`).join(''))
    if (args.includes('--numstat')) return success(paths.map(path => `1\t1\t${path}\0`).join(''))
    if (args.includes('--patch')) return success(paths.filter(path => args.includes(path)).map(patch).join(''))
    throw new Error('Unexpected Git command')
  })
})

it('shares simultaneous reads and releases the board while Git is pending', async () => {
  await bound()
  const entered = gate()
  const resume = gate()
  intercept = args => {
    if (args[0] !== 'log') return
    entered.release()
    return resume.waiting.then(() => success(record(head, 'feature.txt')))
  }
  const pending = Promise.all([changes(), changes()])
  try {
    await Promise.race([entered.waiting, pending])
    await expect(rpc.invoke('ticket.get', { key })).resolves.toMatchObject({ key, status: 'in_progress' })
    await expect(TicketBoard.readLatest(workspace, board => board.view(key))).resolves.toMatchObject({ key })
  } finally { resume.release() }
  const [one, two] = await pending
  expect(one).toEqual(two)
  expect(one).toMatchObject({ source: 'worktree', head, base, branch, totals: { files: 3, additions: 4, deletions: 2 } })
  expect(one.commits[0].changedFiles).toEqual([{ path: 'feature.txt', status: 'modified', additions: 1, deletions: 1 }])
  expect(one.uncommittedFiles).toEqual([{ path: 'tracked.txt', status: 'modified', additions: 1, deletions: 1 }, { path: 'notes.txt', status: 'untracked', additions: 2 }])
  expect(calls('log')).toHaveLength(1)
  await Promise.all([diff(), diff()])
  expect(calls('log')).toHaveLength(2)
  expect(calls('--patch')).toHaveLength(1)
  for (const [, args, options] of vi.mocked(runGit).mock.calls) {
    expect(options).toMatchObject({ work: 'git', signal: expect.any(AbortSignal), timeout: 20_000, maxBuffer: 8 * 1024 * 1024 })
    if (args.includes('diff') || args.includes('log')) expect(args).toEqual(expect.arrayContaining(['--no-color', '--no-ext-diff', '--no-textconv']))
  }
})

it('keeps paths private and never asks Git for binary, submodule or oversized patches', async () => {
  await bound()
  await writeFile(join(tree, 'notes.txt'), `${tree} ${hostname()} ${workspace}`)
  intercept = args => {
    if (args.includes('--name-status')) return Promise.resolve(success('M\0feature.txt\0M\0large\0M\0bin\0M\0mod\0'))
    if (args[0] === 'diff' && args.includes('--numstat')) return Promise.resolve(success(
      ':160000 160000 1234567 7654321 M\0mod\0' + '1\t1\tfeature.txt\0' + '30000\t0\tlarge\0-\t-\tbin\0' + '1\t1\tmod\0'))
  }
  const result = await diff()
  expect(result.files.map(file => file.omitted)).toEqual([undefined, 'too_large', 'binary', 'submodule', undefined])
  expect(calls('--patch').map(args => args.slice(args.indexOf('--')))).toEqual([['--', 'feature.txt']])
  for (const part of [root, hostname()]) expect(JSON.stringify([await changes(), result])).not.toContain(part)
})

it('rejects foreign commits, paths and unknown scopes before reading patches', async () => {
  await bound()
  for (const params of [{ scope: 'commit', commit: base }, { scope: 'bad' }, { paths: Array(51).fill('tracked.txt') },
    { scope: 'uncommitted', paths: ['feature.txt'] }, { paths: ['.git/config'] }, { paths: ['../notes.txt'] }, { paths: [checkout] }]) {
    await expect(rpc.invoke('ticket.diff', { key, ...params })).rejects.toMatchObject({ data: { code: 'invalid_argument' } })
  }
  expect(calls('--patch')).toHaveLength(0)
})

it('reuses worktree summaries for five seconds and refreshes after a project write', async ({ onTestFinished }) => {
  await bound()
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
  onTestFinished(() => { now.mockRestore() })
  const before = await changes()
  now.mockReturnValue(Date.now() + 4_999)
  expect(await changes()).toEqual(before)
  expect(calls('status')).toHaveLength(1)
  now.mockReturnValue(Date.now() + 1)
  await changes()
  expect(calls('status')).toHaveLength(2)
  const lock = await new RouterStateStore(workspace).acquireDeliveryLock(project)
  try { await writeFile(join(tree, 'notes.txt'), 'updated') } finally { await lock.release() }
  expect((await changes()).totals.additions).toBe(before.totals.additions - 1)
  expect(calls('status')).toHaveLength(3)
})

it('lists and patches nested source files while excluding ignored paths and nested repositories', async () => {
  await bound()
  await mkdir(join(tree, 'new', 'src'), { recursive: true })
  await mkdir(join(tree, 'new', 'vendor', '.git'), { recursive: true })
  await writeFile(join(tree, 'new', 'vendor', 'private.ts'), 'private')
  await writeFile(join(tree, 'new', 'ignored.txt'), 'ignored')
  await writeFile(join(tree, 'new', 'main.ts'), 'export {}')
  await writeFile(join(tree, 'new', 'src', 'view.tsx'), 'export const View = () => null\n')
  intercept = args => {
    if (args.includes('status')) return Promise.resolve(success('? new/\0? notes.txt\0'))
    if (args[0] === 'check-ignore') return Promise.resolve(success('./new/ignored.txt\0'))
  }
  const summary = await changes()
  expect(calls('status')).toEqual([['--no-optional-locks', 'status', '--porcelain=v2', '-z', '-unormal', '--ignore-submodules=none']])
  expect(summary.worktree?.untracked).toBe(3)
  expect(summary.uncommittedFiles?.map(file => file.path)).toEqual(['new/main.ts', 'new/src/view.tsx', 'notes.txt'])
  const result = await diff({ scope: 'uncommitted', paths: ['new/src/view.tsx'] })
  expect(result.files[0].patch).toContain('+export const View')
  expect(result.fingerprint).toBe(summary.fingerprint)
})

it('stops expanding at the remaining file limit without opening later directories', async () => {
  await bound()
  const tracked = Array.from({ length: CHANGE_LIMITS.files - 2 }, (_, i) => `tracked-${i}.ts`)
  await mkdir(join(tree, 'bulk'))
  for (const name of ['a', 'b', 'c']) await writeFile(join(tree, 'bulk', name), 'draft')
  intercept = args => {
    if (args.includes('status')) return Promise.resolve(success('? bulk/\0? unopened/\0'))
    if (args.includes('--name-status')) return Promise.resolve(success(tracked.map(path => `M\0${path}\0`).join('')))
    if (args[0] === 'diff') return Promise.resolve(success(tracked.map(path => `1\t0\t${path}\0`).join('')))
  }
  const result = await changes()
  expect(result.files).toHaveLength(CHANGE_LIMITS.files)
  expect(result.files.slice(-2).every(file => file.path.startsWith('bulk/'))).toBe(true)
  expect(result.filesTruncated).toBeGreaterThan(0)
  const input = vi.mocked(runGit).mock.calls.find(([, args]) => args[0] === 'check-ignore')?.[2]?.input
  expect(input?.split('\0').filter(Boolean)).toHaveLength(2)
})

it('limits untracked reads and supports an explicit path after the first 200 files', async () => {
  await bound()
  const files = Array.from({ length: 201 }, (_, i) => `note${i}`)
  await Promise.all(files.map(name => writeFile(join(tree, name), 'draft')))
  await writeFile(join(tree, files[0]), 'a'.repeat(512 * 1024 + 1))
  if (process.platform !== 'win32') await symlink(join(tree, 'notes.txt'), join(tree, 'link'))
  intercept = args => args.includes('status') ? Promise.resolve(success([...files, ...(process.platform === 'win32' ? [] : ['link'])].map(name => `? ${name}\0`).join(''))) : undefined
  const result = await diff()
  expect(result.files.find(file => file.path === files[0])).toMatchObject({ omitted: 'too_large' })
  expect(result.files.find(file => file.path === files[200])).toMatchObject({ omitted: 'budget' })
  expect((await diff({ paths: [files[200]] })).files[0].patch).toContain('+draft')
  if (process.platform !== 'win32') expect((await diff({ paths: ['link'] })).files[0].omitted).toBe('binary')
})

it.each(['timeout', 'overflow'] as const)('reports %s without exposing Git diagnostics', async failure => {
  await bound()
  intercept = () => Promise.resolve({ ...missing, failure, stderr: `fatal: ${checkout}` })
  const error = await changes().catch(reason => reason)
  expect(error).toMatchObject({ data: { code: 'vcs_error', service: 'ticket' } })
  expect(error.message).not.toContain(root)
})

it('cancels pending Git when its last caller leaves', async () => {
  await bound()
  const entered = gate()
  const controller = new AbortController()
  let stopped = false
  intercept = (_, signal) => new Promise(resolve => {
    entered.release()
    signal.addEventListener('abort', () => { stopped = true; resolve(missing) }, { once: true })
  })
  const pending = changes(controller.signal)
  await entered.waiting
  controller.abort()
  await expect(pending).rejects.toThrow()
  expect(stopped).toBe(true)
})

it('reuses immutable ranges, keys patches by path and notices deleted objects', async () => {
  await delivered()
  const summary = await changes()
  expect(summary.commits.map(item => item.sha)).toEqual([head, first])
  expect(calls('log')[0]).toContain(`${base}..${head}`)
  expect(await diff()).toEqual(await diff())
  expect(calls('log')).toHaveLength(1)
  expect(calls('--patch')).toHaveLength(1)
  expect((await diff({ paths: ['tracked.txt'] })).files[0].patch).toBe(patch('tracked.txt'))
  const params = { scope: 'commit' as const, commit: head }
  expect(await diff(params)).toEqual(await diff(params))
  expect(calls('--patch')).toHaveLength(3)
  refs.delete(head)
  expect(await changes()).toMatchObject({ source: 'unavailable', notice: 'objects_missing' })
})

it('restricts both the summary and default diff of a legacy delivery to its last commit', async () => {
  await delivered(null)
  expect(await changes()).toMatchObject({ source: 'delivered', notice: 'legacy_delivery', commits: [{ sha: head }] })
  const result = await diff()
  expect(result.files.map(file => file.patch)).toEqual([patch('feature.txt')])
  expect(calls('--patch')[0]).toEqual(expect.arrayContaining(['show', head]))
  await expect(diff({ scope: 'commit', commit: first })).rejects.toMatchObject({ data: { code: 'invalid_argument' } })
})

it('reads a retained branch and reports its removal even after a cache hit', async () => {
  await bound()
  await TicketBoard.mutateAsync(workspace, board => {
    board.move(key, 'done', 'local', 'Closed', 'wontfix', true)
    board.recordRetainedBranch(key, branch)
    board.releaseCompletedWorktree(key, id)
  })
  expect(await changes()).toMatchObject({ source: 'branch', base, head, branch })
  expect((await diff()).files.map(file => file.path)).toEqual(['feature.txt', 'tracked.txt'])
  expect(calls('log')).toHaveLength(1)
  refs.delete(`refs/heads/${branch}`)
  expect(await changes()).toMatchObject({ source: 'unavailable', notice: 'branch_missing' })
})

it.each([{ env: 'other-device' }, { project: 'elsewhere' }])('returns not_owner without Git for %o', async params => {
  await create(params)
  expect(await changes()).toMatchObject({ source: 'unavailable', notice: 'not_owner', files: [], commits: [] })
  expect(runGit).not.toHaveBeenCalled()
})

it('skips Git for groups and subtasks that execute with their parent', async () => {
  await create({ project: 'plain' })
  expect(await changes()).toMatchObject({ source: 'none' })
  const parent = await create()
  await create({ type: 'subtask', parent: parent.key })
  expect(await changes()).toMatchObject({ source: 'follows_parent' })
  expect(runGit).not.toHaveBeenCalled()
})
