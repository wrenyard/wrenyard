import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import * as worktrees from '../lib/core/project/worktree-driver.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { runGit } from '../lib/core/vcs/git.mts'
import * as acceptance from '../lib/core/router/acceptance.mts'
import * as registry from '../lib/daemon/execution/run-registry.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import type { MethodParams, MethodResult, WrenyardMethod } from '../lib/protocol/registry.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { registerProject } from './worktree-git-fixture.ts'

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, readFile: vi.fn(fs.readFile) }
})
vi.mock('../lib/core/vcs/git.mts', () => ({
  runGit: vi.fn(),
}))

const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
const project = 'sample'
const id = 'abcdef01'
const branch = `wrenyard/${id}`
const base = 'a'.repeat(40)
const candidate = 'b'.repeat(40)
const newer = 'c'.repeat(40)
let root: string
let checkout: string
let path: string
let service: TicketRouterService
let rpc: RpcRouter

function call<M extends WrenyardMethod>(method: M, params: MethodParams<M>) {
  return rpc.invoke(method, params) as Promise<MethodResult<M>>
}

function gate() {
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const released = new Promise<void>(resolve => { release = resolve })
  return { entered, release, async wait() { enter(); await released } }
}

beforeEach(async ({ onTestFinished }) => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'router-responsive-')))
  const workspace = join(root, 'workspace')
  const state = join(root, 'state')
  checkout = join(root, 'checkout')
  path = join(state, 'worktrees', id)
  const metadata = join(state, 'worktrees', WORKTREE_METADATA_DIR)
  await Promise.all([mkdir(metadata, { recursive: true }), mkdir(path, { recursive: true }), mkdir(join(checkout, '.git'), { recursive: true })])
  await writeFile(join(metadata, `${id}.json`), JSON.stringify({ id, project, path }))
  registerProject(workspace, project, checkout, { git: { default_branch: 'main' } })
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, envName: 'fixture', models: { default: { model: 'fixture/model' } } }, { configDir: workspace })
  const budget = await fixedBudget()
  const runtime = new AgentExecutor({ readConfig: config })
  service = new TicketRouterService(workspace, config, budget, runtime)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, config)
  onTestFinished(async () => {
    await service.stop()
    await runtime.shutdown()
    await budget.close()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })
})

afterEach(() => vi.resetAllMocks())

const success = (stdout = '') => ({ code: 0, stdout, stderr: '' })
const status = () => call('router.status', {})

it.for([1, 4])('handles %i unexpected fast-forward failures on a verified delivery', async (failures, { onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => { vi.useRealTimers(); vi.restoreAllMocks() })
  const { key } = await call('ticket.create', { project, title: 'Deliver a verified change' })
  const ticket = await TicketBoard.mutateAsync(service.workspace, board => {
    board.claim(key, { todo_id: id, worktree_id: id, branch })
    return board.handoff(key, candidate)
  })
  const hash = reviewIntentHash(ticket)
  const { engine } = service
  const now = new Date().toISOString()
  engine.state.writeTodo({ id, ticket_key: key, project, status: 'ready', attempt: 1, worktree_id: id, worktree_path: path,
    branch, base_sha: base, candidate_commit: candidate, verified_commit: candidate, verified_intent: hash, merged_commit: null,
    delivery_intent: { key: `deliver:${key}:${candidate}`, candidate, target_branch: 'main', target_before: base, rebased: candidate,
      step: 'verified', review_hash: hash, worktree_id: id, branch, input: {} },
    worker: { client: 'pi', model: 'fixture/model', reasoning_effort: 'low', pid: null, started_at: now, finished_at: now,
      exit_code: 0, result_file: join(root, 'result') }, error: null, blocked_reason: null, created_at: now, updated_at: now })
  const gitDir = join(checkout, '.git', 'worktrees', id)
  await mkdir(gitDir, { recursive: true })
  await writeFile(join(path, '.git'), `gitdir: ${gitDir}\n`)
  await writeFile(join(gitDir, 'gitdir'), `${join(path, '.git')}\n`)
  await writeFile(join(gitDir, 'index'), 'fixture index')
  vi.mocked(runGit).mockImplementation(async (_cwd, args) => {
    if (args.includes('--absolute-git-dir')) return success(gitDir)
    if (args.includes('--show-toplevel')) return success(checkout)
    if (args[0] === 'branch') return success(branch)
    if (args[0] === 'rev-parse') return success(candidate)
    if (args.includes('rev-parse') || args.includes('merge-base')) return success(base)
    return success()
  })
  const stored = engine.state.readTodo(id)
  Object.assign(stored.delivery_intent!, { push: true })
  engine.state.writeTodo(stored)
  expect((await call('ticket.runtime.get', { id })).delivery_intent).not.toHaveProperty('push')
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
  let attempts = 0
  const rebase = vi.fn()
  vi.spyOn(worktrees, 'openIntegration').mockResolvedValue({ targetBranch: 'main', targetHead: async () => base,
    contains: async () => false, matches: async () => true, restore: async () => true, rebase,
    async apply() {
      if (++attempts <= failures) throw Object.assign(new Error(`busy ${attempts} token=hidden at ${path}\nmore context`), { code: 'EAGAIN', exitCode: 75 })
    } })
  vi.spyOn(worktrees, 'cleanupWorktree').mockResolvedValue(null)
  await engine.reconcile()
  for (const [index, delay] of [15_000, 45_000, 90_000].slice(0, failures).entries()) {
    const due = Date.now() + delay
    expect(engine.state.readTodo(id)).toMatchObject({ status: 'ready', delivery_intent: { step: 'verified' },
      router_retry: { attempts: index + 1, retry_at: new Date(due).toISOString() } })
    expect(engine.state.activeSlots()).toHaveLength(0)
    const { meta } = await call('ticket.get', { key })
    expect(meta?.candidate_commit).toBe(candidate)
    expect(meta?.last_failure).toBeUndefined()
    vi.setSystemTime(due - 1)
    await engine.reconcile()
    expect(attempts).toBe(index + 1)
    vi.setSystemTime(due)
    await engine.reconcile()
  }
  expect(rebase).not.toHaveBeenCalled()
  expect(vi.mocked(runGit).mock.calls.some(([, args]) => args.includes('push'))).toBe(false)
  expect(engine.state.readTodo(id).router_retry).toBeUndefined()
  const updated = await call('ticket.get', { key })
  const history = updated.history.filter(entry => entry.field === 'last_failure')
  if (failures === 1) {
    expect(updated.status).toBe('done')
    expect(history).toHaveLength(0)
  } else {
    const detail = '[merge_ff] Error EAGAIN exit 75: busy 4 token=[REDACTED] at [path]'
    expect(updated.meta?.last_failure).toMatchObject({ code: 'router_failed', stage: 'merge_ff', error_type: 'Error',
      error_code: 'EAGAIN', exit_code: 75, detail })
    expect(history).toMatchObject([{ summary: 'router_failed', reason: detail }])
  }
  const logs = JSON.stringify(log.mock.calls)
  expect(logs).toContain('more context')
  expect(logs).not.toContain('hidden')
})

it('answers status and ticket reads before a tick finishes scanning a todo file', async () => {
  const { key } = await call('ticket.create', { title: 'Track the release', type: 'story' })
  const dir = service.engine.state.todosDir
  const name = join(dir, `${id}.json`)
  await mkdir(dir, { recursive: true })
  await writeFile(name, JSON.stringify({ id, status: 'done', ticket_key: key, worker: { result_file: join(root, 'result') } }))
  const scan = gate()
  vi.mocked(readFile).mockImplementation(async (file, options) => {
    if (file === name) await scan.wait()
    return fs.readFile(file, options)
  })
  vi.mocked(runGit).mockImplementation(async (_cwd, args) => {
    if (args[0] === 'worktree' && args[1] === 'list') return success()
    throw new Error(`Unexpected Git command: ${args.join(' ')}`)
  })
  const tick = call('router.tick', {})
  try {
    await Promise.race([scan.entered, tick.then(() => { throw new Error('Tick finished without reading the todo.') })])
    await expect(status()).resolves.toMatchObject({ active: 0, heartbeat: null })
    await expect(call('ticket.get', { key })).resolves.toMatchObject({ key, status: 'backlog' })
  } finally {
    scan.release()
    await tick
  }
  await expect(status()).resolves.toMatchObject({ heartbeat: expect.any(String) })
})

it.for([false, true])('retries corrected and failed gates without a Worker (rebased: %s)', async (rebased, { onTestFinished }) => {
  onTestFinished(() => { vi.restoreAllMocks() })
  const commit = rebased ? newer : candidate
  const tests = ['heavy', 'broken', 'flaky', 'reset', 'recreated'].map(command => ({ id: command, command, feature: 'Export', rule: 'Validate',
    example: command, kind: 'example' as const, status: 'pending' as const }))
  const { key } = await call('ticket.create', { project, title: 'Deliver the reviewed change', spec_tests: tests })
  const now = new Date().toISOString()
  TicketBoard.run(service.workspace, false, board => {
    board.claim(key, { todo_id: id, worktree_id: id, branch })
    board.chargeWorkerRound(key, 1)
    const ticket = board.handoff(key, candidate)
    board.recordReview(key, candidate, reviewIntentHash(ticket), { whatChanged: 'Export', whatVerified: 'Review', reason: 'Check', decisionNeeded: true }, [])
  })
  service.engine.state.writeTodo({ id, ticket_key: key, project, status: 'ready', attempt: 1, worktree_id: id,
    worktree_path: path, branch, base_sha: base, candidate_commit: candidate, verified_commit: null, merged_commit: null,
    worker: { client: 'pi', model: 'fixture/model', reasoning_effort: 'low', pid: null, started_at: now, finished_at: now, exit_code: 0,
      result_file: join(root, 'result') }, error: null, blocked_reason: null, created_at: now, updated_at: now })
  const gitDir = join(checkout, '.git', 'worktrees', id)
  await mkdir(gitDir, { recursive: true })
  await writeFile(join(path, '.git'), `gitdir: ${gitDir}\n`)
  await writeFile(join(gitDir, 'gitdir'), `${join(path, '.git')}\n`)
  await writeFile(join(gitDir, 'index'), 'fixture index')
  vi.mocked(runGit).mockImplementation(async (_cwd, args) => {
    if (args.includes('--absolute-git-dir')) return success(gitDir)
    if (args[0] === 'merge-base') return { code: 1, stdout: '', stderr: '' }
    if (args[0] === 'branch') return success(branch)
    if (args[0] === 'for-each-ref') return success(`refs/heads/main\0${base}\0${checkout}\0`)
    if (args.includes('--show-toplevel')) return success(checkout)
    if (args[1] === 'rev-parse' || args[1] === 'merge-base') return success(base)
    if (args[0] === 'rev-parse') return success(candidate)
    return success()
  })
  const applyGate = gate()
  const cleanupGate = gate()
  const apply = vi.fn(async () => applyGate.wait())
  vi.spyOn(registry, 'processIdentity').mockImplementation(async pid => ({ pid, started_at: 'fixture' }))
  vi.spyOn(worktrees, 'cleanupWorktree').mockImplementation(async () => {
    await cleanupGate.wait()
    return null
  })
  vi.spyOn(worktrees, 'openIntegration').mockResolvedValue({ targetBranch: 'main', targetHead: async () => base, contains: async () => false,
    matches: async () => true, rebase: vi.fn(async () => commit).mockResolvedValueOnce(candidate), restore: async () => true, apply })
  let recovered = false
  const runCommand = vi.spyOn(acceptance, 'runCommand').mockImplementation(async (_, command) => {
    const passed = command !== 'broken' && (command !== 'flaky' || recovered)
    return { passed, exit: passed ? '0' : '1', matched: false, output: '', outputLength: 0 }
  })
  const failure = vi.spyOn(service.chat!, 'gateFailed').mockResolvedValue()
  await expect(call('ticket.deliver', { key })).rejects.toMatchObject({ data: { code: 'failed_spec_tests' } })
  const first = await call('ticket.get', { key })
  expect(first.spec_tests.map(test => test.status)).toEqual(['passed', 'failed', 'failed', 'passed', 'passed'])
  expect(first.meta?.candidate_commit).toBe(candidate)
  expect(failure).not.toHaveBeenCalled()
  expect(apply).not.toHaveBeenCalled()
  TicketBoard.run(service.workspace, false, board => {
    board.update(key, { specs: {
      changes: [{ id: 'reset', status: 'pending' }],
      remove: ['broken', 'recreated'],
      add: [{ ...tests[1], id: 'replacement', command: 'corrected' }, { ...tests[4], id: 'new-item' }],
    } }, 'bot:sample-bot')
  })
  recovered = true
  runCommand.mockClear()
  const delivery = call('ticket.deliver', { key })
  try {
    await Promise.race([applyGate.entered, delivery.then(result => { throw new Error('Delivery finished before integration apply.', { cause: result }) })])
    await expect(TicketBoard.mutateAsync(service.workspace, board => board.comment(key, 'Edited during integration', 'fixture'))).resolves.toBeDefined()
  } finally { applyGate.release() }
  try {
    await Promise.race([cleanupGate.entered, delivery.then(result => { throw new Error('Delivery finished before worktree cleanup.', { cause: result }) })])
    await expect(TicketBoard.mutateAsync(service.workspace, board => board.update(key, { worktree_id: 'abcdef02' }, 'fixture'))).rejects.toMatchObject({ code: 'cleanup_pending' })
    await expect(TicketBoard.mutateAsync(service.workspace, board => board.comment(key, 'Edited during cleanup', 'fixture'))).resolves.toBeDefined()
  } finally { cleanupGate.release() }
  const result = await delivery
  expect(result).toMatchObject({ status: 'done', spec_summary: { passed: 5 }, meta: { candidate_commit: candidate, worker_rounds: 1, commit } })
  expect(result.meta?.last_failure).toBeUndefined()
  expect(runCommand.mock.calls.map(([, command]) => command)).toEqual(['heavy', 'flaky', 'reset', 'corrected', 'recreated'])
  expect(apply).toHaveBeenCalledWith(commit, base, branch)
})

it.each(['intent', 'HEAD'] as const)('rejects a delivery when its %s changes during a Git probe', async changed => {
  const { key } = await call('ticket.create', { project, title: 'Deliver the reviewed change' })
  await call('ticket.update', { key, worktree_id: id })
  await call('ticket.transition', { key, to: 'in_progress' })
  const probe = gate()
  let head = candidate
  let paused = false
  vi.mocked(runGit).mockImplementation(async (cwd, args) => {
    switch (args[0]) {
      case 'rev-parse':
        if (args.includes('--show-toplevel')) return success(checkout)
        if (args.includes('--git-common-dir')) return success(join(checkout, '.git'))
        if (args[1] === 'HEAD') return success(head)
        break
      case 'for-each-ref': return success(`refs/heads/main\0${base}\0${checkout}\0`)
      case 'branch': return success(cwd === path ? branch : 'main')
      case 'merge-base': return { code: 1, stdout: '', stderr: '' }
      case 'log':
        if (args.includes('--patch') && args.includes(`${base}..${candidate}`)) return success('>Updated monthly totals')
        break
      case '--no-replace-objects': return success()
      case '--no-optional-locks':
        if (cwd === path && !paused) {
          paused = true
          await probe.wait()
        }
        return success()
    }
    throw new Error(`Unexpected Git command: ${args.join(' ')}`)
  })

  const delivery = call('ticket.deliver', { key }).catch(error => error)
  try {
    await Promise.race([probe.entered, delivery.then(result => { throw new Error('Delivery finished before the Git probe.', { cause: result }) })])
    expect(await service.engine.state.tryDeliveryLock(project)).toBeNull()
    await expect(status()).resolves.toMatchObject({ active: 0 })
    await expect(call('ticket.get', { key })).resolves.toMatchObject({ status: 'in_progress' })
    if (changed === 'intent') await call('ticket.update', { key, description: 'Review the adjusted requirements.' })
    else head = newer
  } finally { probe.release() }
  expect(await delivery).toMatchObject({ data: { code: 'candidate_changed' } })
  await expect(call('ticket.get', { key })).resolves.toMatchObject({ status: 'in_progress', meta: { worktree_id: id } })
  const released = await service.engine.state.tryDeliveryLock(project)
  expect(released).not.toBeNull()
  await released?.release()
})

it('releases the board lock before destroying an idle pool slot', async () => {
  const metadata = join(root, 'state', 'worktrees', WORKTREE_METADATA_DIR, `${id}.json`)
  await writeFile(metadata, JSON.stringify({ id, project, path, pooled: true, created_at: new Date().toISOString(), occupied_by: null }))
  const manager = new ProjectManager({ workspaceRoot: service.workspace })
  const destroyGate = gate()
  vi.spyOn(manager, 'destroyPoolSlot').mockImplementation(async () => { await destroyGate.wait() })
  const removal = manager.removeWorktree(id)
  try {
    await Promise.race([destroyGate.entered, removal.then(result => { throw new Error('Removal finished before pool destruction.', { cause: result }) })])
    await expect(TicketBoard.mutateAsync(service.workspace, board => board.list().length)).resolves.toBe(0)
  } finally { destroyGate.release() }
  await expect(removal).resolves.toMatchObject({ worktree_id: id, removed: true })
})
