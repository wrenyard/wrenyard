// Source: 2026-12-12 ticket detail architecture and diff viewer spec, sections 5.1–5.3 (ST-3). Real temporary
// repositories through the registered RPC methods: a worktree in progress, a delivered ticket, and oversized changes.
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import type { TicketDiffResult } from '@wrenyard/protocol/workspace'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import type { MethodParams, MethodResult, WrenyardMethod } from '../lib/protocol/registry.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { commit, git, initRepo, registerProject } from './worktree-git-fixture.ts'

const project = 'sample'
let root: string
let workspace: string
let checkout: string
let service: TicketRouterService
let rpc: RpcRouter

const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
const changesOf = (key: string) => call('ticket.changes', { key })
const patchOf = (diff: TicketDiffResult, path: string) => diff.files.find(file => file.path === path)!.patch

beforeEach(async ({ onTestFinished }) => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ticket-changes-')))
  workspace = join(root, 'workspace')
  checkout = initRepo(root, 'checkout')
  registerProject(workspace, project, checkout, { git: { default_branch: 'main' } })
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace } }, { configDir: workspace })
  const budget = await fixedBudget()
  const runtime = new PiRuntimeService({ readConfig: config })
  service = new TicketRouterService(workspace, config, budget, runtime, undefined, undefined, undefined, () => {})
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, config)
  service.chat = undefined
  service.engine.ticketBot = undefined
  onTestFinished(async () => {
    await service.stop()
    await runtime.shutdown()
    await budget.close()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })
})

/** A ticket in progress with its bound worktree on top of the default branch. */
async function startedTicket() {
  const tree = await service.engine.projects.createWorktree(project, undefined, { startRef: 'refs/heads/main' })
  const { key } = await call('ticket.create', { project, title: 'Change the ledger' })
  await call('ticket.update', { key, worktree_id: tree.worktree_id })
  await call('ticket.transition', { key, to: 'in_progress' })
  return { tree, key, base: git(checkout, 'rev-parse', 'refs/heads/main') }
}

it('lists the commits, the uncommitted modification, the untracked files and the binary files of a worktree, and patches each scope', async () => {
  const { tree, key, base } = await startedTicket()
  writeFileSync(join(tree.path, 'tracked.txt'), 'first\nsecond\n')
  const first = commit(tree.path, 'feat: update tracked file', 'tracked.txt')
  writeFileSync(join(tree.path, 'logo.bin'), Buffer.from([0, 1, 2, 0]))
  writeFileSync(join(tree.path, 'feature.txt'), 'feature\n')
  const second = commit(tree.path, 'feat: add feature and logo', 'feature.txt', 'logo.bin')
  writeFileSync(join(tree.path, 'tracked.txt'), 'uncommitted\n')
  writeFileSync(join(tree.path, 'notes.txt'), 'first\nsecond')
  writeFileSync(join(tree.path, 'blob.bin'), Buffer.from([0, 1, 2]))

  const changes = await changesOf(key)
  expect(changes).toMatchObject({ source: 'worktree', base, head: second, target: 'main', branch: tree.branch,
    worktree: { state: 'dirty', uncommitted: 1, untracked: 2 } })
  expect(changes.commits.map(item => [item.sha, item.subject, item.files])).toEqual([
    [second, 'feat: add feature and logo', 2], [first, 'feat: update tracked file', 1],
  ])
  expect(changes.files).toEqual([
    { path: 'feature.txt', status: 'added', additions: 1, deletions: 0 },
    { path: 'logo.bin', status: 'added', binary: true },
    { path: 'tracked.txt', status: 'modified', additions: 1, deletions: 1 },
    { path: 'blob.bin', status: 'untracked', binary: true },
    { path: 'notes.txt', status: 'untracked', additions: 2 },
  ])
  expect(changes.commits.map(commit => commit.changedFiles)).toEqual([
    changes.files.slice(0, 2), [{ path: 'tracked.txt', status: 'modified', additions: 2, deletions: 1 }],
  ])
  expect(changes.uncommittedFiles).toEqual([
    { path: 'tracked.txt', status: 'modified', additions: 1, deletions: 2 }, ...changes.files.slice(3),
  ])
  expect(changes.totals).toEqual({ files: 5, additions: 4, deletions: 1 })
  expect(changes.fingerprint).toMatch(/^[0-9a-f]{16}$/u)

  const all = await call('ticket.diff', { key })
  expect(all.fingerprint).toBe(changes.fingerprint)
  expect(all.files.map(file => [file.path, file.omitted])).toEqual([
    ['feature.txt', undefined], ['logo.bin', 'binary'], ['tracked.txt', undefined], ['blob.bin', 'binary'], ['notes.txt', undefined],
  ])
  expect(all.omittedFiles).toBe(2)
  expect(patchOf(all, 'feature.txt')).toContain('@@ -0,0 +1 @@\n+feature\n')
  expect(patchOf(all, 'tracked.txt')).toContain('+uncommitted\n')
  expect(patchOf(all, 'tracked.txt')).toContain('-initial\n')
  expect(patchOf(all, 'notes.txt')).toBe('@@ -0,0 +1,2 @@\n+first\n+second\n\\ No newline at end of file\n')
  expect(patchOf(all, 'feature.txt')).toMatch(/^diff --git a\/feature\.txt b\/feature\.txt\n/u)

  const uncommitted = await call('ticket.diff', { key, scope: 'uncommitted' })
  expect(uncommitted.files.map(file => file.path)).toEqual(['tracked.txt', 'blob.bin', 'notes.txt'])
  expect(patchOf(uncommitted, 'tracked.txt')).toContain('+uncommitted\n')
  const single = await call('ticket.diff', { key, scope: 'commit', commit: first })
  expect(single.files.map(file => file.path)).toEqual(['tracked.txt'])
  expect(patchOf(single, 'tracked.txt')).not.toContain('uncommitted')
  const filtered = await call('ticket.diff', { key, paths: ['notes.txt'] })
  expect(filtered.files.map(file => file.path)).toEqual(['notes.txt'])

  // Only a commit of this ticket and a file of the scope are read; nothing names the repository's location.
  for (const params of [{ commit: second }, { scope: 'commit' }, { scope: 'commit', commit: 'a'.repeat(40) }, { paths: ['.git/config'] },
    { paths: ['../checkout/tracked.txt'] }]) {
    await expect(rpc.invoke('ticket.diff', { key, ...params })).rejects.toMatchObject({ data: { code: 'invalid_argument' } })
  }
  expect(JSON.stringify([changes, all, uncommitted, single])).not.toContain(root)
  expect(JSON.stringify([changes, all])).not.toContain(workspace)
  expect(git(tree.path, 'diff', '--cached', '--name-only')).toBe('')

  git(tree.path, 'restore', 'tracked.txt')
  for (const name of ['notes.txt', 'blob.bin']) rmSync(join(tree.path, name))
  await call('ticket.close', { key, resolution: 'wontfix' })
  expect(existsSync(tree.path)).toBe(false)
  expect(await changesOf(key)).toMatchObject({ source: 'branch', branch: tree.branch, base, head: second })
  expect((await call('ticket.diff', { key })).files.map(file => file.path)).toEqual(['feature.txt', 'logo.bin', 'tracked.txt'])
  git(checkout, 'branch', '-D', tree.branch)
  expect(await changesOf(key)).toMatchObject({ source: 'unavailable', notice: 'branch_missing' })
})

it('reads a delivered ticket by its delivery base after the worktree is gone, and by a single commit', async () => {
  const { tree, key, base } = await startedTicket()
  await call('ticket.transition', { key, to: 'in_review' })
  writeFileSync(join(tree.path, 'entry.txt'), 'entry\n')
  const entry = commit(tree.path, 'feat: add an entry', 'entry.txt')
  writeFileSync(join(tree.path, 'tracked.txt'), 'candidate\n')
  const head = commit(tree.path, 'feat: change tracked file', 'tracked.txt')
  const delivered = await call('ticket.deliver', { key })
  expect(delivered).toMatchObject({ status: 'done', meta: { commit: head, delivery_base: base, merged_branch: 'main', worktree_id: null } })
  expect(existsSync(tree.path)).toBe(false)

  writeFileSync(join(checkout, 'tracked.txt'), 'unrelated edit\n')
  const changes = await changesOf(key)
  expect(changes).toMatchObject({ source: 'delivered', base, head, target: 'main' })
  expect(changes.commits.map(item => [item.sha, item.subject, item.files, item.additions, item.deletions])).toEqual([
    [head, 'feat: change tracked file', 1, 1, 1], [entry, 'feat: add an entry', 1, 1, 0],
  ])
  expect(changes.files).toEqual([
    { path: 'entry.txt', status: 'added', additions: 1, deletions: 0 },
    { path: 'tracked.txt', status: 'modified', additions: 1, deletions: 1 },
  ])
  const all = await call('ticket.diff', { key })
  expect(all.files.map(file => file.path)).toEqual(['entry.txt', 'tracked.txt'])
  expect(patchOf(all, 'tracked.txt')).toContain('+candidate\n')
  const single = await call('ticket.diff', { key, scope: 'commit', commit: changes.commits[1]!.sha })
  expect(single.files.map(file => [file.path, file.additions])).toEqual([['entry.txt', 1]])
  expect(patchOf(single, 'entry.txt')).toContain('+entry\n')
  await expect(rpc.invoke('ticket.diff', { key, scope: 'uncommitted' })).rejects.toMatchObject({ data: { code: 'invalid_argument' } })
})

it('omits a 30,000-line file and keeps the response within the patch budget, reading a budget file alone on request', async () => {
  const { tree, key } = await startedTicket()
  const bulky = Array.from({ length: 9 }, (_, index) => `bulk-${index}.txt`)
  writeFileSync(join(tree.path, 'huge.txt'), `${Array.from({ length: 30_000 }, (_, index) => `line ${index}`).join('\n')}\n`)
  for (const name of bulky) writeFileSync(join(tree.path, name), `${Array.from({ length: 4_500 }, (_, index) => `${name} ${index} ${'x'.repeat(90)}`).join('\n')}\n`)
  commit(tree.path, 'feat: add large files', 'huge.txt', ...bulky)

  const changes = await changesOf(key)
  expect(changes.files.find(file => file.path === 'huge.txt')).toMatchObject({ additions: 30_000, deletions: 0 })
  const diff = await call('ticket.diff', { key })
  const huge = diff.files.find(file => file.path === 'huge.txt')!
  expect(huge).toMatchObject({ additions: 30_000, deletions: 0, omitted: 'too_large' })
  expect(huge.patch).toBeUndefined()
  const budget = diff.files.filter(file => file.omitted === 'budget')
  expect(budget.length).toBeGreaterThan(0)
  expect(diff.omittedFiles).toBe(1 + budget.length)
  expect(diff.files.filter(file => file.patch !== undefined).length).toBe(9 - budget.length)
  expect(diff.files.reduce((bytes, file) => bytes + Buffer.byteLength(file.patch ?? ''), 0)).toBeLessThanOrEqual(4 * 1024 * 1024)
  expect(patchOf(diff, 'bulk-0.txt')).toContain('+bulk-0.txt 0 ')

  const again = await call('ticket.diff', { key, paths: [budget[0]!.path] })
  expect(again.files.map(file => [file.path, file.omitted])).toEqual([[budget[0]!.path, undefined]])
  expect(again.files[0]!.patch).toContain(`+${budget[0]!.path} 0 `)
})
