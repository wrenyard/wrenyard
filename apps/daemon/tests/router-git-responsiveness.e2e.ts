import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { autoRebaseWorktree } from '../lib/core/project/worktree-driver.mts'
import * as gitProcess from '../lib/core/vcs/git.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import type { MethodParams, MethodResult, WrenyardMethod } from '../lib/protocol/registry.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { commit, git, initRepo, registerProject } from './worktree-git-fixture.ts'

const project = 'sample'
let fixture: string
let checkout: string
let service: TicketRouterService
let rpc: RpcRouter

function call<M extends WrenyardMethod>(method: M, params: MethodParams<M>) {
  return rpc.invoke(method, params) as Promise<MethodResult<M>>
}

beforeEach(async ({ onTestFinished }) => {
  fixture = realpathSync(mkdtempSync(join(tmpdir(), 'router-git-')))
  const workspace = join(fixture, 'workspace')
  checkout = initRepo(fixture, 'checkout')
  registerProject(workspace, project, checkout, { git: { default_branch: 'main' } })
  vi.stubEnv('WRENYARD_STATE_HOME', join(fixture, 'state'))
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace } }, { configDir: workspace })
  const budget = await fixedBudget()
  const runtime = new AgentExecutor({ readConfig: config })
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
    rmSync(fixture, { recursive: true, force: true })
  })
})

async function prepareDelivery() {
  const tree = await service.engine.projects.createWorktree(project, undefined, { startRef: 'refs/heads/main' })
  const { key } = await call('ticket.create', { project, title: 'Deliver the reviewed change' })
  await call('ticket.update', { key, worktree_id: tree.worktree_id })
  await call('ticket.transition', { key, to: 'in_progress' })
  writeFileSync(join(tree.path, 'tracked.txt'), 'candidate\n')
  const candidate = commit(tree.path, 'feat: change tracked file', 'tracked.txt')
  return { tree, key, candidate }
}

async function expectProjectUnlocked() {
  const lock = await service.engine.state.tryDeliveryLock(project)
  expect(lock).not.toBeNull()
  await lock?.release()
}

// Daemon responsiveness spec, real Git snapshot and abort at the worktree boundary.
it('restores a dirty diverged worktree and leaves its changes available after close', async () => {
  const { tree, key, candidate } = await prepareDelivery()
  writeFileSync(join(checkout, 'tracked.txt'), 'upstream\n')
  const upstream = commit(checkout, 'fix: advance target', 'tracked.txt')
  writeFileSync(join(tree.path, 'tracked.txt'), 'staged draft\n')
  git(tree.path, 'add', 'tracked.txt')
  writeFileSync(join(tree.path, 'tracked.txt'), 'working draft\n')
  writeFileSync(join(tree.path, 'notes.txt'), 'untracked draft\n')
  const before = git(tree.path, 'status', '--porcelain', '-uall')
  await expect(call('ticket.deliver', { key })).rejects.toMatchObject({ data: { code: 'dirty_worktree' } })

  const lock = await service.engine.state.acquireDeliveryLock(project)
  try {
    await expect(autoRebaseWorktree(tree.path, 'main', undefined, lock.holdProcess, tree.branch)).resolves.toMatchObject({
      status: 'conflict', base: candidate, head: candidate, target: upstream, conflicts: ['tracked.txt'],
    })
  } finally { await lock.release() }

  expect(git(tree.path, 'status', '--porcelain', '-uall')).toBe(before)
  expect(git(tree.path, 'show', ':tracked.txt')).toBe('staged draft')
  expect(readFileSync(join(tree.path, 'tracked.txt'), 'utf8')).toBe('working draft\n')
  expect(readFileSync(join(tree.path, 'notes.txt'), 'utf8')).toBe('untracked draft\n')
  expect(git(checkout, 'rev-parse', tree.branch)).toBe(candidate)
  expect(git(checkout, 'rev-parse', 'main')).toBe(upstream)
  expect(existsSync(join(git(tree.path, 'rev-parse', '--absolute-git-dir'), 'rebase-merge'))).toBe(false)
  const closed = await call('ticket.close', { key, resolution: 'wontfix' })
  expect(closed.meta).toMatchObject({ worktree_id: null })
  expect(existsSync(tree.path)).toBe(false)
  const saved = join(service.engine.state.routerDir, 'retained', tree.worktree_id)
  const snapshot = join(saved, readdirSync(saved)[0])
  expect(readFileSync(join(snapshot, 'index.patch'), 'utf8')).toContain('+staged draft')
  expect(readFileSync(join(snapshot, 'files', 'tracked.txt'), 'utf8')).toBe('working draft\n')
  expect(readFileSync(join(snapshot, 'files', 'notes.txt'), 'utf8')).toBe('untracked draft\n')
  expect(git(checkout, 'rev-parse', tree.branch)).toBe(candidate)
  await expectProjectUnlocked()
})

it.skipIf(process.platform === 'win32')('answers requests during a real Git rebase, rolls back stale intent, and delivers once on retry', async () => {
  const { tree, key, candidate } = await prepareDelivery()
  writeFileSync(join(checkout, 'upstream.txt'), 'upstream\n')
  const upstream = commit(checkout, 'fix: advance target', 'upstream.txt')
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a local test listener.')
  const hook = join(checkout, '.git', 'hooks', 'pre-rebase')
  writeFileSync(hook, `#!${process.execPath}\nconst socket = require('node:net').connect(${address.port}, '127.0.0.1');\nsocket.resume();\n`, { mode: 0o700 })
  const arrived = once(server, 'connection') as Promise<[Socket]>
  const delivery = call('ticket.deliver', { key }).catch(error => error)
  try {
    const [socket] = await Promise.race([arrived, delivery.then(result => { throw new Error('Delivery finished before reaching Git rebase.', { cause: result }) })])
    try {
      await expect(call('router.status', {})).resolves.toMatchObject({ active: 0 })
      await expect(call('ticket.get', { key })).resolves.toMatchObject({ status: 'in_progress' })
      expect(await service.engine.state.tryDeliveryLock(project)).toBeNull()
      await call('ticket.update', { key, description: 'Review the adjusted requirements.' })
    } finally { socket.end() }
  } finally {
    server.close()
    rmSync(hook, { force: true })
  }

  expect(await delivery).toMatchObject({ data: { code: 'candidate_changed' } })
  expect(git(tree.path, 'rev-parse', 'HEAD')).toBe(candidate)
  expect(git(checkout, 'rev-parse', 'main')).toBe(upstream)
  await expectProjectUnlocked()
  const retries = await Promise.allSettled([call('ticket.deliver', { key }), call('ticket.deliver', { key })])
  expect(retries.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  const delivered = await call('ticket.get', { key })
  expect(delivered).toMatchObject({ status: 'done', description: 'Review the adjusted requirements.', meta: { worktree_id: null } })
  expect(git(checkout, 'rev-parse', 'main')).toBe(delivered.meta?.commit)
  expect(git(checkout, 'rev-list', '--count', `${upstream}..main`)).toBe('1')
  expect(git(checkout, 'branch', '--list', tree.branch)).toBe('')
  await expectProjectUnlocked()
})

it('retains a managed branch that advances after cleanup checks its ancestry', async () => {
  const { tree, key, candidate } = await prepareDelivery()
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const released = new Promise<void>(resolve => { release = resolve })
  const run = gitProcess.runGit
  const gate = vi.spyOn(gitProcess, 'runGit').mockImplementation(async (cwd, args, options) => {
    if (args[0] === 'update-ref' && args[1] === '--stdin') {
      enter()
      await released
    }
    return run(cwd, args, options)
  })
  const delivery = call('ticket.deliver', { key })
  let advanced: string
  try {
    await Promise.race([entered, delivery.then(() => { throw new Error('Delivery completed without checking the managed ref.') })])
    expect(await service.engine.state.tryDeliveryLock(project)).toBeNull()
    await expect(call('router.status', {})).resolves.toMatchObject({ active: 0 })
    advanced = git(checkout, 'commit-tree', `${candidate}^{tree}`, '-p', candidate, '-m', 'feat: retain newer work')
    git(checkout, 'update-ref', `refs/heads/${tree.branch}`, advanced, candidate)
  } finally {
    release()
    try { await delivery } finally { gate.mockRestore() }
  }
  await expect(delivery).resolves.toMatchObject({ status: 'done', meta: { commit: candidate, worktree_id: null } })
  expect(git(checkout, 'rev-parse', tree.branch)).toBe(advanced)
  expect(git(checkout, 'rev-parse', 'main')).toBe(candidate)
  await expectProjectUnlocked()
})
