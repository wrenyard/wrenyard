import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { formatDetail } from '../../cli/src/ticket/format.mts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketView } from '../lib/core/ticket/types.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

const project = 'sample'
const target = 'feat/foo'
const targetRef = `refs/heads/${target}`
const input = { project, title: 'Deliver ledger changes' }
const poll = { timeout: 5_000 }
let root: string
let workspace: string
let checkout: string
let remote: string
let rpc: RpcRouter
let service: TicketRouterService
let runtime: AgentExecutor
let sessions: TicketSessionService

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
}

function commit(cwd: string, file: string, message = 'feat: update ledger') {
  writeFileSync(join(cwd, file), `${file}\n`)
  git(cwd, 'add', '--', file)
  git(cwd, 'commit', '-qm', message)
  return git(cwd, 'rev-parse', 'HEAD')
}

function configureProject(path = checkout, env?: Record<string, string>) {
  writeFileSync(join(workspace, 'projects', project, `${project}.wyproj`), JSON.stringify({
    name: project, description: 'Ledger project', hosts: { [hostname()]: path, 'other-device': path }, git: { remote, default_branch: 'trunk' }, env,
  }))
  invalidateProjectCache()
}

const call = <T>(method: string, params: object = {}) => rpc.invoke(method, params) as Promise<T>
const create = (params: object = {}) => call<TicketView>('ticket.create', { ...input, deliver_to: target, ...params })
const view = (key: string) => call<TicketView>('ticket.get', { key })
const transition = (key: string, to: string) => call('ticket.transition', { key, to })
const tick = () => call<{ picked_up: string[]; blocked: string[] }>('router.tick')
const todoFor = (key: string) => service.engine.state.listTodos().find(todo => todo.ticket_key === key)!
const targetHead = () => git(checkout, 'rev-parse', targetRef)
const trunkHead = () => git(checkout, 'rev-parse', 'refs/heads/trunk')
const remoteRefs = () => git(remote, 'for-each-ref', 'refs/heads')
const branchNames = () => git(checkout, 'for-each-ref', '--format=%(refname)', 'refs/heads').split('\n')
const workerRuns = () => existsSync(join(root, 'worker-heads')) ? readFileSync(join(root, 'worker-heads'), 'utf8').trim().split('\n') : []
const recorded = (key: string) => readFileSync(join(workspace, 'tickets', `${key}.json`), 'utf8')

async function bindWorktree(key: string) {
  const tree = await service.engine.projects.createWorktree(project, undefined, { startRef: targetRef })
  await call('ticket.update', { key, worktree_id: tree.worktree_id })
  return tree
}

async function dispatch(key: string) {
  expect(await tick()).toMatchObject({ picked_up: [key] })
  const todo = todoFor(key)
  await runtime.get(todo.worker.run_id!)?.result
  expect(existsSync(todo.worker.result_file)).toBe(true)
  return { ...todo, path: todo.worktree_path!, head: git(todo.worktree_path!, 'rev-parse', 'HEAD') }
}

function advanceTarget(path?: string, file = 'upstream.txt') {
  const tree = path ?? join(root, 'temporary-target')
  if (!path) git(checkout, 'worktree', 'add', '-q', tree, target)
  const head = commit(tree, file)
  if (!path) git(checkout, 'worktree', 'remove', tree)
  return head
}

beforeEach(async ({ onTestFinished }) => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'local-branch-delivery-')))
  workspace = join(root, 'workspace')
  checkout = join(root, 'checkout')
  remote = join(root, 'origin.git')
  mkdirSync(join(workspace, 'projects', project), { recursive: true })
  git(root, 'init', '-q', '-b', 'trunk', checkout)
  git(checkout, 'config', 'user.name', 'Fixture')
  git(checkout, 'config', 'user.email', 'noreply@github.com')
  commit(checkout, 'ledger.txt')
  git(checkout, 'switch', '-qc', target)
  commit(checkout, 'feature.txt', 'feat: prepare ledger RPT-19')
  git(checkout, 'switch', '-q', 'trunk')
  commit(checkout, 'trunk.txt')
  git(root, 'clone', '-q', '--bare', checkout, remote)
  git(checkout, 'remote', 'add', '-f', 'origin', remote)
  configureProject()
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi'))
  vi.stubEnv('FIXTURE_WORKER_HEADS', join(root, 'worker-heads'))
  const executable = join(root, 'model.mjs')
  writeFileSync(executable, `#!${process.execPath}
import { execFileSync } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
appendFileSync(process.env.FIXTURE_WORKER_HEADS, git('rev-parse', 'HEAD'))
writeFileSync('candidate.txt', 'ready\\n')
git('add', 'candidate.txt')
git('commit', '-qm', 'feat: record candidate')
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Committed.' }], stopReason: 'stop' } }))
`, { mode: 0o700 })
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace },
    models: { default: { model: 'fixture/model' } } }, { configDir: workspace })
  const budget = await fixedBudget()
  runtime = new AgentExecutor({ readConfig: config, resolveExecutable: async () => executable })
  service = new TicketRouterService(workspace, config, budget, runtime)
  sessions = new TicketSessionService(workspace, service.engine.projects, runtime, config)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, config, undefined, sessions)
  // Run the mechanical gates without a model reviewing each verified candidate.
  service.engine.ticketBot = undefined
  onTestFinished(async () => {
    await service.stop()
    await runtime.shutdown()
    budget.close()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })
})

// Deliver to any local branch spec, sections 3–4 (ST-1).
describe('Setting a local delivery branch', () => {
  it('creates and updates an exact existing local target and displays its name', async () => {
    const { key, delivery_target } = await create({ prefix: 'RPT' })
    expect(delivery_target).toEqual({ branch: target, isDefault: false })
    expect(formatDetail(await view(key))).toContain(`交付到 ${target}\n`)
    git(checkout, 'branch', 'release')
    expect(await call('ticket.update', { key, deliver_to: 'release' })).toMatchObject({ deliver_to: 'release', delivery_target: { branch: 'release', isDefault: false } })
    git(checkout, 'branch', 'origin/release')
    git(checkout, 'branch', 'wrenyard/managed')
    const saved = recorded(key)
    for (const [branch, reason] of [['Feat/foo', 'does not exist'], ['feat/missing', 'does not exist'], ['feat/bad name', 'not a valid'],
      ['HEAD', 'not a valid'], ['origin/release', 'remote delivery target'], ['wrenyard/managed', 'reserved']]) {
      const error = { data: { code: 'unsupported_delivery_target' }, message: expect.stringContaining(reason) }
      await expect(create({ deliver_to: branch })).rejects.toMatchObject(error)
      await expect(call('ticket.update', { key, deliver_to: branch, title: 'Keep the original title' })).rejects.toMatchObject(error)
      expect(recorded(key)).toBe(saved)
    }
    for (const branch of [undefined, 'main']) {
      await expect(create({ project: 'unregistered', deliver_to: branch })).rejects.toMatchObject({ data: { code: 'unknown_project' } })
    }
    expect(await call('ticket.list')).toHaveLength(1)
    git(checkout, 'branch', '-D', 'release')
    expect(await call('ticket.update', { key, title: 'Rename the ticket' })).toMatchObject({ deliver_to: 'release' })
  })

  it('checks the execution device and its Git checkout for local targets', async () => {
    const wrongDevice = { data: { code: 'unsupported_delivery_target' }, message: expect.stringContaining('other-device') }
    await expect(create({ env: 'other-device' })).rejects.toMatchObject(wrongDevice)
    const { key } = await create()
    const saved = recorded(key)
    await expect(call('ticket.update', { key, env: 'other-device' })).rejects.toMatchObject(wrongDevice)
    expect(recorded(key)).toBe(saved)
    const parent = await create({ env: 'other-device', deliver_to: 'trunk' })
    await expect(create({ type: 'subtask', parent: parent.key, env: hostname() })).rejects.toMatchObject(wrongDevice)
    const child = await create({ type: 'subtask', parent: key, env: 'other-device' })
    expect(child.delivery_target?.branch).toBe(target)
    const localParent = await create({ deliver_to: 'trunk' })
    await create({ type: 'subtask', parent: localParent.key })
    await expect(call('ticket.update', { key: localParent.key, env: 'other-device' })).rejects.toMatchObject(wrongDevice)
    configureProject(join(checkout, 'nested'))
    mkdirSync(join(checkout, 'nested'))
    await expect(create()).rejects.toMatchObject({ data: { code: 'unsupported_delivery_target' }, message: expect.stringContaining('no Git checkout') })
    expect(await create({ deliver_to: 'trunk', env: 'other-device' })).toMatchObject({ delivery_target: { branch: 'trunk', isDefault: true } })
  })

  it('locks the branch after a binding or dispatch and rejects remote targets', async () => {
    const local = await create()
    await bindWorktree(local.key)
    const locked = { data: { code: 'delivery_target_locked' } }
    await expect(call('ticket.update', { key: local.key, deliver_to: null })).rejects.toMatchObject(locked)
    await transition(local.key, 'blocked')
    const { key } = await create({ deliver_to: 'trunk' })
    await dispatch(key)
    await expect(call('ticket.update', { key, deliver_to: target })).rejects.toMatchObject(locked)
    await expect(call('ticket.update', { key, deliver_to: 'origin/trunk' })).rejects.toMatchObject({ data: { code: 'unsupported_delivery_target' } })
    expect(await call('ticket.update', { key, deliver_to: null })).toMatchObject({ delivery_target: { branch: 'trunk', isDefault: true } })
  })
})

// Deliver to any local branch spec, section 5 (ST-2 and ST-3).
describe('Executing and integrating into the selected branch', () => {
  it.each(['unchecked', 'main checkout', 'linked checkout'])('fast-forwards a target in %s and keeps the default branch and origin at their old tips', async occupancy => {
    const trunk = trunkHead()
    const origin = remoteRefs()
    const base = targetHead()
    const common = git(checkout, 'merge-base', trunk, base)
    let owner: string | undefined
    if (occupancy === 'main checkout') {
      git(checkout, 'switch', '-q', target)
      owner = checkout
    } else if (occupancy === 'linked checkout') {
      owner = join(root, 'linked')
      git(checkout, 'worktree', 'add', '-q', owner, target)
    }
    const { key } = await create({ prefix: 'RPT' })
    const candidate = await dispatch(key)
    expect(candidate.base_sha).toBe(base)
    expect(workerRuns()).toEqual([base])
    const upstream = advanceTarget(owner)
    await tick()
    await tick()
    const delivered = await view(key)
    expect(delivered.meta?.last_failure).toBeUndefined()
    expect(delivered).toMatchObject({ status: 'done', meta: { merged_branch: target, worktree_id: null } })
    expect(targetHead()).toBe(delivered.meta?.commit)
    expect(git(checkout, 'rev-parse', `${targetRef}^`)).toBe(upstream)
    expect(git(checkout, 'ls-tree', '--name-only', targetRef)).toBe('candidate.txt\nfeature.txt\nledger.txt\nupstream.txt')
    expect(git(checkout, 'merge-base', trunk, targetHead())).toBe(common)
    expect(trunkHead()).toBe(trunk)
    expect(remoteRefs()).toBe(origin)
    expect(git(checkout, 'status', '--porcelain', '-uall')).toBe('')
    if (owner) expect(git(owner, 'status', '--porcelain', '-uall')).toBe('')
    expect(existsSync(candidate.path)).toBe(false)
  })

  it('passes a spec test that reads a project variable in a real shell without an export', async () => {
    configureProject(checkout, { LEDGER_ROOT: '${worktree}', LEDGER_CHECKOUT: '${checkout}' })
    const command = 'test "$LEDGER_ROOT" -ef . && test "$LEDGER_CHECKOUT" -ef "' + checkout + '" && grep -qx ready "$LEDGER_ROOT/candidate.txt"'
    const { key } = await create({ spec_tests: [{ feature: 'Ledger', rule: 'Read the project variable', example: 'The current worktree', kind: 'example', status: 'pending', command }] })
    const candidate = await dispatch(key)
    await tick()
    await tick()
    const delivered = await view(key)
    expect(delivered.meta?.last_failure).toBeUndefined()
    expect(delivered).toMatchObject({ status: 'done', spec_tests: [{ status: 'passed' }],
      meta: { commit: candidate.head, ci_runs: [{ phase: 'integration', items: [{ source: 'ticket', status: 'passed', exit: 0 }] }] } })
  })

  it('rebases retained Router worktrees and Bot coding sessions onto the advanced target before starting', async () => {
    const task = await create()
    const retained = await bindWorktree(task.key)
    const upstream = advanceTarget()
    await dispatch(task.key)
    expect(workerRuns()).toEqual([upstream])
    expect(git(retained.path, 'rev-parse', 'HEAD^')).toBe(upstream)

    const { key } = await create()
    const tree = await bindWorktree(key)
    commit(tree.path, 'retained-work.txt')
    const newUpstream = advanceTarget(undefined, 'next.txt')
    await transition(key, 'in_progress')
    await sessions.start(key, { role: 'worker', message: 'Record the candidate.' })
    await expect.poll(() => workerRuns().length, poll).toBe(2)
    const sessionBase = workerRuns()[1]
    expect(git(tree.path, 'rev-parse', `${sessionBase}^`)).toBe(newUpstream)
    expect(git(tree.path, 'show', `${sessionBase}:retained-work.txt`)).toBe('retained-work.txt')
  })

  it('merges into a dirty checked-out target without losing non-overlapping edits and rejects overlapping edits', async () => {
    const trunk = trunkHead()
    const { key: nonOverlapKey } = await create()
    const nonOverlapTree = await bindWorktree(nonOverlapKey)
    const nonOverlapCandidate = commit(nonOverlapTree.path, 'entry.txt')
    await transition(nonOverlapKey, 'in_progress')
    const owner = join(root, 'occupied')
    git(checkout, 'worktree', 'add', '-q', owner, target)
    writeFileSync(join(owner, 'feature.txt'), 'edited by user\n')
    writeFileSync(join(owner, 'draft.txt'), 'unsaved draft\n')
    await call('ticket.deliver', { key: nonOverlapKey })
    expect(targetHead()).toBe(nonOverlapCandidate)
    expect(trunkHead()).toBe(trunk)
    expect(readFileSync(join(owner, 'entry.txt'), 'utf8')).toBe('entry.txt\n')
    expect(readFileSync(join(owner, 'feature.txt'), 'utf8')).toBe('edited by user\n')
    expect(readFileSync(join(owner, 'draft.txt'), 'utf8')).toBe('unsaved draft\n')

    const targetBeforeConflict = targetHead()
    const { key: overlapKey } = await create()
    const overlapTree = await bindWorktree(overlapKey)
    writeFileSync(join(overlapTree.path, 'feature.txt'), 'candidate feature edit\n')
    git(overlapTree.path, 'add', '--', 'feature.txt')
    git(overlapTree.path, 'commit', '-qm', 'feat: update feature')
    const overlapCandidate = git(overlapTree.path, 'rev-parse', 'HEAD')
    await transition(overlapKey, 'in_progress')
    const dirtyBefore = git(owner, 'status', '--porcelain', '-uall')
    await expect(call('ticket.deliver', { key: overlapKey })).rejects.toMatchObject({ data: { code: 'checkout_not_ready' } })
    expect(targetHead()).toBe(targetBeforeConflict)
    expect(trunkHead()).toBe(trunk)
    expect(git(checkout, 'rev-parse', overlapTree.branch)).toBe(overlapCandidate)
    expect(git(owner, 'status', '--porcelain', '-uall')).toBe(dirtyBefore)
    expect(readFileSync(join(owner, 'feature.txt'), 'utf8')).toBe('edited by user\n')
    expect(readFileSync(join(owner, 'draft.txt'), 'utf8')).toBe('unsaved draft\n')
  })

  it('blocks a missing branch before claiming work and dispatches after it is restored', async () => {
    const base = targetHead()
    const trunk = trunkHead()
    const { key } = await create()
    git(checkout, 'branch', '-D', target)
    expect(await tick()).toMatchObject({ picked_up: [], blocked: [key] })
    expect(await view(key)).toMatchObject({ status: 'blocked', blocked_reason: expect.stringContaining(target), meta: null })
    expect(service.engine.state.listSlots()).toEqual([])
    expect(service.engine.state.listTodos()).toEqual([])
    expect(await service.engine.projects.listWorktrees(project)).toEqual([])
    expect(branchNames()).not.toContain(targetRef)
    expect(trunkHead()).toBe(trunk)
    git(checkout, 'branch', target, base)
    await transition(key, 'todo')
    expect((await dispatch(key)).base_sha).toBe(base)
  })

  it('keeps a finished Worker’s commit and resumes handoff when the branch is restored', async () => {
    const base = targetHead()
    const { key } = await create()
    const candidate = await dispatch(key)
    git(checkout, 'branch', '-D', target)
    await tick()
    expect(await view(key)).toMatchObject({ status: 'blocked', blocked_reason: expect.stringContaining(target), meta: { attempts: 1 } })
    expect(service.engine.state.listSlots()).toEqual([])
    expect(git(candidate.path, 'rev-parse', 'HEAD')).toBe(candidate.head)
    git(checkout, 'branch', target, base)
    await transition(key, 'todo')
    await tick()
    await tick()
    await tick()
    expect(await view(key)).toMatchObject({ status: 'done', meta: { merged_branch: target, commit: candidate.head, attempts: 1 } })
    expect(workerRuns()).toHaveLength(1)
  })

  it('preserves the verified candidate when the target disappears during integration and continues without another Worker', async () => {
    const trunk = trunkHead()
    const ready = join(root, 'integration-ready')
    const proceed = join(root, 'integration-proceed')
    const command = `grep -qx ready candidate.txt && if test -f upstream.txt; then touch '${ready}'; while test ! -f '${proceed}'; do sleep 0.05; done; fi`
    const { key } = await create({ spec_tests: [{ feature: 'Ledger', rule: 'Review output', example: 'Read the committed candidate', kind: 'example', status: 'pending', command }] })
    const candidate = await dispatch(key)
    await tick()
    expect(await view(key)).toMatchObject({ meta: { candidate_commit: candidate.head, attempts: 1 }, spec_tests: [{ status: 'pending' }] })
    const upstream = advanceTarget()
    const integration = tick()
    try {
      await expect.poll(() => existsSync(ready), poll).toBe(true)
      expect(git(candidate.path, 'rev-parse', 'HEAD^')).toBe(upstream)
      git(checkout, 'branch', '-D', target)
    } finally { writeFileSync(proceed, '') }
    await integration
    expect(await view(key)).toMatchObject({ status: 'blocked', blocked_reason: expect.stringContaining(target), meta: { candidate_commit: candidate.head, attempts: 1 } })
    expect(service.engine.state.listSlots()).toEqual([])
    expect(todoFor(key)).toMatchObject({ status: 'blocked', candidate_commit: candidate.head, worktree_path: candidate.path })
    expect(git(candidate.path, 'rev-parse', 'HEAD')).toBe(candidate.head)
    expect(git(checkout, 'rev-parse', candidate.branch)).toBe(candidate.head)
    expect(branchNames()).not.toContain(targetRef)
    expect(trunkHead()).toBe(trunk)
    git(checkout, 'branch', target, upstream)
    await transition(key, 'todo')
    await tick()
    await tick()
    expect(await view(key)).toMatchObject({ status: 'done', meta: { attempts: 1, merged_branch: target } })
    expect(workerRuns()).toHaveLength(1)
  }, 12_000)

  // Ticket detail architecture and diff viewer spec 5.1: the delivery base is the target tip right before the fast-forward.
  it('records the delivery branch tip before the fast-forward as the delivery base, and clears it on reopen', async () => {
    const { key } = await create()
    const tree = await bindWorktree(key)
    commit(tree.path, 'entry.txt')
    await transition(key, 'in_progress')
    const before = advanceTarget()
    await call('ticket.deliver', { key })
    expect(await view(key)).toMatchObject({ status: 'done', meta: { commit: targetHead(), merged_branch: target, delivery_base: before } })
    expect(git(checkout, 'rev-list', '--count', `${before}..${targetRef}`)).toBe('1')
    await call('ticket.reopen', { key, to: 'todo', reason: 'Rework the ledger entry' })
    expect(await view(key)).toMatchObject({ status: 'todo', meta: { commit: null, merged_branch: null, delivery_base: null } })
  })

  it('retries manual delivery when the missing branch returns', async () => {
    const base = targetHead()
    const { key } = await create()
    const tree = await bindWorktree(key)
    const head = commit(tree.path, 'entry.txt')
    await transition(key, 'in_progress')
    git(checkout, 'branch', '-D', target)
    await expect(call('ticket.deliver', { key })).rejects.toMatchObject({ data: { code: 'missing_target_branch' } })
    expect(git(tree.path, 'rev-parse', 'HEAD')).toBe(head)
    git(checkout, 'branch', target, base)
    expect(await call('ticket.deliver', { key })).toMatchObject({ status: 'done', meta: { merged_branch: target, commit: head } })
  })

  it('finishes cleanup and retains the candidate branch when the integrated target is deleted', async () => {
    const { key } = await create()
    const tree = await bindWorktree(key)
    const head = commit(tree.path, 'entry.txt')
    await transition(key, 'in_progress')
    git(checkout, 'worktree', 'lock', tree.path)
    await expect(call('ticket.deliver', { key })).rejects.toMatchObject({ data: { code: 'cleanup_failed' } })
    expect(targetHead()).toBe(head)
    git(checkout, 'branch', '-D', target)
    git(checkout, 'worktree', 'unlock', tree.path)
    expect(await call('ticket.deliver', { key })).toMatchObject({ status: 'done', meta: { commit: head, merged_branch: target } })
    expect(existsSync(tree.path)).toBe(false)
    expect(git(checkout, 'rev-parse', tree.branch)).toBe(head)
    expect(branchNames()).not.toContain(targetRef)
  })
})
