import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import * as worktrees from '../lib/core/project/worktree-driver.mts'
import { ResourceBudgetManager } from '../lib/core/resources/budget-manager.mts'
import * as acceptance from '../lib/core/router/acceptance.mts'
import { TicketRouter } from '../lib/core/router/engine.mts'
import { WorktreeRecovery } from '../lib/core/router/worktree-recovery.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { TicketError } from '../lib/core/ticket/types.mts'
import { runGit } from '../lib/core/vcs/git.mts'
import { fixedMachine } from './resource-fixtures.ts'
import { registerProject } from './worktree-git-fixture.ts'

vi.mock('../lib/core/vcs/git.mts', () => ({ runGit: vi.fn() }))

const base = 'a'.repeat(40)
const candidate = 'b'.repeat(40)
const success = (stdout = '') => ({ code: 0, stdout, stderr: '' })
const poll = { workerTimeoutMs: 60_000, model: 'fixture/model', reasoningEffort: 'low' as const, backgroundDispatch: true }
let root: string
let workspace: string
let cpuBusyPct: number
let budget: ResourceBudgetManager
let router: TicketRouter
let apply: ReturnType<typeof vi.fn<(project: string) => Promise<void>>>

function gate() {
  let release!: () => void
  const released = new Promise<void>(resolve => { release = resolve })
  return { release, released }
}

async function worktree(project: string, id: string) {
  const branch = `wrenyard/${id}`
  const checkout = join(root, project)
  const path = join(root, 'state', 'worktrees', id)
  const gitDir = join(checkout, '.git', 'worktrees', id)
  await Promise.all([mkdir(path, { recursive: true }), mkdir(gitDir, { recursive: true })])
  await writeFile(join(root, 'state', 'worktrees', WORKTREE_METADATA_DIR, `${id}.json`), JSON.stringify({ id, project, path }))
  await writeFile(join(path, '.git'), `gitdir: ${gitDir}\n`)
  await writeFile(join(gitDir, 'gitdir'), `${join(path, '.git')}\n`)
  await writeFile(join(gitDir, 'index'), 'fixture index')
  return { branch, path }
}

/** A ticket whose approved delivery stopped after its rebase and now waits to resume. */
async function pendingDelivery(project: string, id: string) {
  const { branch, path } = await worktree(project, id)
  const ticket = await TicketBoard.mutateAsync(workspace, board => {
    const { key } = board.create({ project, type: 'task', status: 'todo', title: `Deliver ${id}` })
    board.claim(key, { todo_id: id, worktree_id: id, branch })
    return board.handoff(key, candidate)
  }, undefined, undefined, { envName: hostname() })
  const now = new Date().toISOString()
  const hash = reviewIntentHash(ticket)
  router.state.writeTodo({ id, ticket_key: ticket.key, project, status: 'ready', attempt: 1, worktree_id: id, worktree_path: path,
    branch, base_sha: base, candidate_commit: candidate, verified_commit: candidate, verified_intent: hash, merged_commit: null,
    delivery_intent: { key: `deliver:${ticket.key}:${candidate}`, candidate, target_branch: 'main', target_before: base, base, rebased: candidate,
      step: 'rebased', review_hash: hash, push: false, worktree_id: id, branch, input: { todo_id: id } },
    worker: { client: 'pi', model: 'fixture/model', reasoning_effort: 'low', pid: null, started_at: now, finished_at: now, exit_code: 0,
      result_file: join(root, 'result') }, error: null, blocked_reason: null, created_at: now, updated_at: now })
  return ticket.key
}

/** A Router attempt whose Worker has finished and whose candidate has not been checked. */
async function finishedWorker(project: string, id: string) {
  const { branch, path } = await worktree(project, id)
  const { key } = await TicketBoard.mutateAsync(workspace, board => {
    const { key } = board.create({ project, type: 'task', status: 'todo', title: `Check ${id}` })
    return board.claim(key, { todo_id: id, worktree_id: id, branch })!
  }, undefined, undefined, { envName: hostname() })
  const now = new Date().toISOString()
  const run = `router-${id}-1`
  router.state.writeTodo({ id, ticket_key: key, project, status: 'verifying', attempt: 1, worktree_id: id, worktree_path: path,
    branch, base_sha: base, candidate_commit: null, verified_commit: null, merged_commit: null,
    worker: { client: 'pi', model: 'fixture/model', reasoning_effort: 'low', run_id: run, completed_run_id: run, pid: null, started_at: now, finished_at: now,
      exit_code: 0, result_file: join(root, `${id}-result`) }, error: null, blocked_reason: null, created_at: now, updated_at: now })
  router.state.writeSlot({ todo_id: id, ticket_key: key, project, started_at: now, continuation: false })
  return key
}

/** A person's delivery that stopped after its rebase. No Router record exists for it. */
async function manualDelivery(project: string, id: string) {
  const { branch } = await worktree(project, id)
  const ticket = await TicketBoard.mutateAsync(workspace, board => {
    const { key } = board.create({ project, type: 'task', status: 'todo', title: `Deliver ${id} by hand` })
    board.update(key, { worktree_id: id }, 'local')
    board.move(key, 'in_progress', 'local')
    return board.move(key, 'in_review', 'local')
  }, undefined, undefined, { envName: hostname() })
  await router.state.writeManualDelivery(ticket.key, { key: `deliver:${ticket.key}:${candidate}`, candidate, target_branch: 'main', target_before: base, base,
    rebased: candidate, step: 'rebased', review_hash: reviewIntentHash(ticket), push: false, worktree_id: id, branch, input: { commit: candidate } })
  return ticket.key
}

const status = (key: string) => TicketBoard.readLatest(workspace, board => board.view(key).status)

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'drain-first-')))
  workspace = join(root, 'workspace')
  await mkdir(join(root, 'state', 'worktrees', WORKTREE_METADATA_DIR), { recursive: true })
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  for (const project of ['alpha', 'beta']) {
    await mkdir(join(root, project, '.git'), { recursive: true })
    registerProject(workspace, project, join(root, project), { git: { default_branch: 'main' }, automation: { ci: [{ command: `check ${project}` }] } })
  }
  cpuBusyPct = 10
  budget = new ResourceBudgetManager({ sample: async () => ({ machine: fixedMachine({ cpuBusyPct, rawCpuBusyPct: cpuBusyPct }), processes: [], stateDiskMB: 0 }) },
    undefined, { initialLimit: 2 })
  await budget.sample()
  router = new TicketRouter(workspace, budget, undefined, undefined, undefined, () => {}, undefined, () => hostname())
  vi.mocked(runGit).mockImplementation(async (cwd, args) => {
    const id = cwd.split(/[\\/]/).at(-1)!
    const project = ['alpha', 'beta'].find(name => cwd.startsWith(join(root, name))) ?? (id.startsWith('aa') ? 'alpha' : 'beta')
    if (args.includes('--absolute-git-dir')) return success(join(root, project, '.git', 'worktrees', id))
    if (args.includes('--show-toplevel')) return success(cwd)
    if (args[0] === 'for-each-ref') return success(`refs/heads/main\0${base}\0${cwd}\0`)
    if (args[0] === 'rev-list') return success(args.includes(`${base}..${candidate}`) ? '1' : '0')
    if (args[0] === 'branch') return success(`wrenyard/${id}`)
    if (args[0] === 'rev-parse') return success(candidate)
    if (args.includes('rev-parse') || args.includes('merge-base')) return success(base)
    return success()
  })
  apply = vi.fn(async () => {})
  vi.spyOn(worktrees, 'openIntegration').mockImplementation(async (_workspace, project) => ({ targetBranch: 'main', targetHead: async () => base,
    contains: async () => false, matches: async () => true, restore: async () => true, rebase: async () => candidate, apply: () => apply(project) }))
  vi.spyOn(worktrees, 'cleanupWorktree').mockResolvedValue(null)
  vi.spyOn(acceptance, 'runCommand').mockResolvedValue({ passed: true, exit: '0', matched: false, output: '', outputLength: 0 })
})

afterEach(async () => {
  router.draining = true
  await router.freezeStages()
  router.dropSlotResources()
  await budget.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

// Daemon nonblocking drain-first spec, principle 2.
it('delivers and keeps polling while worktree reclaim is still running', async () => {
  const removal = gate()
  const sweep = vi.spyOn(WorktreeRecovery.prototype, 'sweep').mockImplementation(() => removal.released)
  try {
    const first = await pendingDelivery('alpha', 'aa000001')
    await router.tick(poll)
    await expect.poll(() => status(first)).toBe('done')
    const second = await pendingDelivery('alpha', 'aa000002')
    await router.tick(poll)
    await expect.poll(() => status(second)).toBe('done')
    expect(sweep).toHaveBeenCalledOnce()
    expect(router.dispatching).toBe(true)
  } finally { removal.release() }
  await router.waitForBackground()
  expect(router.dispatching).toBe(false)
})

// Daemon nonblocking drain-first spec, principle 2: one slow merge gate is not the head of every other project's line.
it('delivers another project and the next poll while one delivery is held', async () => {
  vi.spyOn(WorktreeRecovery.prototype, 'sweep').mockResolvedValue()
  const merge = gate()
  apply.mockImplementation(project => project === 'alpha' ? merge.released : Promise.resolve())
  const held = await pendingDelivery('alpha', 'aa000001')
  try {
    await router.tick(poll)
    await expect.poll(() => apply.mock.calls.map(([project]) => project)).toContain('alpha')
    const other = await pendingDelivery('beta', 'bb000001')
    await expect.poll(async () => { await router.tick(poll); return status(other) }).toBe('done')
    expect(await status(held)).toBe('in_progress')
    // A delivery that outlives its tick still holds back new work.
    await router.tick(poll)
    expect(budget.dispatchCapacity([])).toBe(1)
    expect(apply.mock.calls.filter(([project]) => project === 'alpha')).toHaveLength(1)
  } finally { merge.release() }
  await expect.poll(() => status(held)).toBe('done')
})

// Daemon nonblocking drain-first spec, principle 3 and acceptance items 2 and 3.
it('finishes a pending delivery under a CPU brake while a new ticket waits', async () => {
  vi.spyOn(WorktreeRecovery.prototype, 'sweep').mockResolvedValue()
  const session = budget.tryAcquire('pi-worker', { class: 'worker' })!
  cpuBusyPct = 95
  await budget.sample()
  expect(budget.admission()).toMatchObject({ open: false, reason: 'cpu' })
  const delivery = await pendingDelivery('alpha', 'aa000001')
  const { key: fresh } = await TicketBoard.mutateAsync(workspace, board => board.create({ project: 'beta', type: 'task', status: 'todo', title: 'New work' }),
    undefined, undefined, { envName: hostname() })
  const result = await router.tick({ ...poll, backgroundDispatch: false })
  expect(result).toMatchObject({ delivered: [delivery], picked_up: [] })
  expect(await status(delivery)).toBe('done')
  expect(await status(fresh)).toBe('todo')
  // Only the brake held the new ticket back.
  session.release()
  cpuBusyPct = 10
  await budget.sample()
  expect(await router.tick({ ...poll, dryRun: true })).toMatchObject({ picked_up: [fresh] })
})

it('orders a waiting delivery before reclaim and new dispatch in one tick', async () => {
  const order: string[] = []
  apply.mockImplementation(async () => { order.push('deliver') })
  vi.spyOn(WorktreeRecovery.prototype, 'sweep').mockImplementation(async () => { order.push('reclaim') })
  const canDispatch = budget.canDispatch.bind(budget)
  vi.spyOn(budget, 'canDispatch').mockImplementation(() => { order.push('dispatch'); canDispatch([]); return false })
  await pendingDelivery('alpha', 'aa000001')
  await TicketBoard.mutateAsync(workspace, board => board.create({ project: 'beta', type: 'task', status: 'todo', title: 'New work' }),
    undefined, undefined, { envName: hostname() })
  await router.tick({ ...poll, backgroundDispatch: false })
  expect(order).toEqual(['deliver', 'reclaim', 'dispatch'])
})

// Daemon nonblocking drain-first spec, principle 2: a poll never waits for a reclaim or a long acceptance.
it('polls and delivers another project while a finished Worker waits for the project lock of a reclaim', async () => {
  vi.spyOn(WorktreeRecovery.prototype, 'sweep').mockResolvedValue()
  const reclaim = (await router.state.tryDeliveryLock('alpha'))!
  const checked = await finishedWorker('alpha', 'aa000001')
  const delivery = await pendingDelivery('beta', 'bb000001')
  try {
    await router.tick(poll)
    await expect.poll(() => status(delivery)).toBe('done')
    await router.tick(poll)
    expect(router.dispatching).toBe(true)
    expect(router.state.readTodo('aa000001')).toMatchObject({ status: 'verifying', candidate_commit: null })
  } finally { await reclaim.release() }
  await router.waitForBackground()
  expect(router.state.readTodo('aa000001')).toMatchObject({ status: 'ready', verified_commit: candidate })
  expect(await TicketBoard.readLatest(workspace, board => board.view(checked).meta?.candidate_commit)).toBe(candidate)
})

it('runs one acceptance across polls and checkpoints it when the Router freezes', async () => {
  vi.spyOn(WorktreeRecovery.prototype, 'sweep').mockResolvedValue()
  const capture = vi.spyOn(acceptance, 'captureAcceptance').mockImplementation(({ run }) => new Promise((_resolve, reject) => {
    run!.signal!.addEventListener('abort', () => reject(run!.signal!.reason), { once: true })
  }))
  await finishedWorker('alpha', 'aa000001')
  await router.tick(poll)
  await expect.poll(() => capture.mock.calls.length).toBe(1)
  await router.tick(poll)
  expect(capture).toHaveBeenCalledOnce()
  router.draining = true
  await router.freezeStages()
  expect(router.dispatching).toBe(false)
  expect(router.state.readTodo('aa000001')).toMatchObject({ status: 'in_progress', paused: { phase: 'acceptance' } })
  expect(await router.state.readSlot('aa000001')).toMatchObject({ paused: true })
})

it('leaves a finished Worker alone when its attempt changes before its turn', async () => {
  vi.spyOn(WorktreeRecovery.prototype, 'sweep').mockResolvedValue()
  const merge = gate()
  apply.mockImplementation(() => merge.released)
  await pendingDelivery('alpha', 'aa000001')
  const key = await finishedWorker('alpha', 'aa000002')
  const capture = vi.spyOn(acceptance, 'captureAcceptance')
  try {
    await router.tick(poll)
    await expect.poll(() => apply.mock.calls.length).toBe(1)
    await TicketBoard.mutateAsync(workspace, board => board.move(key, 'blocked', 'local', 'Stopped by a person'))
  } finally { merge.release() }
  await router.waitForBackground()
  expect(capture).not.toHaveBeenCalled()
  expect(await status(key)).toBe('blocked')
  expect(router.state.readTodo('aa000002').candidate_commit).toBeNull()
})

// Daemon nonblocking drain-first spec, principle 3: a delivery needs no Router record to count as exit work.
it('recovers a manual delivery before acceptance, reclaim and new dispatch', async () => {
  const order: string[] = []
  apply.mockImplementation(async () => { order.push('deliver') })
  vi.spyOn(WorktreeRecovery.prototype, 'sweep').mockImplementation(async () => { order.push('reclaim') })
  vi.spyOn(acceptance, 'captureAcceptance').mockImplementation(async () => { order.push('accept'); return [] })
  const canDispatch = budget.canDispatch.bind(budget)
  vi.spyOn(budget, 'canDispatch').mockImplementation(() => { order.push('dispatch'); canDispatch([]); return false })
  await finishedWorker('alpha', 'aa000002')
  const key = await manualDelivery('alpha', 'aa000001')
  await TicketBoard.mutateAsync(workspace, board => board.create({ project: 'beta', type: 'task', status: 'todo', title: 'New work' }),
    undefined, undefined, { envName: hostname() })
  expect(await router.tick({ ...poll, backgroundDispatch: false })).toMatchObject({ delivered: [key] })
  expect(order).toEqual(['deliver', 'accept', 'reclaim', 'dispatch'])
  expect(await status(key)).toBe('done')
  expect(await router.state.listManualDeliveries()).toEqual([])
})

it('holds back intake and the reclaim of its own project while a manual delivery runs', async () => {
  const closed = await finishedWorker('alpha', 'aa000009')
  await TicketBoard.mutateAsync(workspace, board => board.move(closed, 'cancelled', 'local', 'No longer needed'))
  const cleanup = vi.mocked(worktrees.cleanupWorktree)
  const running = gate()
  const deliver = vi.spyOn(router.delivery, 'deliver').mockImplementation(async key => {
    await running.released
    await router.state.writeManualDelivery(key)
    return TicketBoard.readLatest(workspace, board => board.view(key))
  })
  const manual = await manualDelivery('alpha', 'aa000001')
  const delivery = await pendingDelivery('beta', 'bb000001')
  try {
    await router.tick(poll)
    await expect.poll(() => deliver.mock.calls.map(([key]) => key).sort()).toEqual([manual, delivery].sort())
    expect(deliver).toHaveBeenCalledWith(manual, {}, expect.objectContaining({ recoverOnly: true }))
    expect(budget.dispatchCapacity([])).toBe(1)
    await router.tick(poll)
    expect(cleanup).not.toHaveBeenCalled()
  } finally { running.release() }
  await router.waitForBackground()
  await expect.poll(async () => { await router.tick(poll); return cleanup.mock.calls.map(([, project, id]) => [project, id]) }).toContainEqual(['alpha', 'aa000009'])
})

it('keeps retrying a failed manual recovery without holding back other work', async () => {
  vi.spyOn(WorktreeRecovery.prototype, 'sweep').mockResolvedValue()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const deliver = vi.spyOn(router.delivery, 'deliver').mockRejectedValue(new TicketError('recovery_required', 'Inspect the worktree.'))
  await manualDelivery('alpha', 'aa000001')
  const inline = { ...poll, backgroundDispatch: false }
  await router.tick(inline)
  await router.tick(inline)
  expect(deliver).toHaveBeenCalledTimes(2)
  expect(budget.dispatchCapacity([])).toBe(2)
})

it('leaves a manual delivery with a pending instruction to its approval', async () => {
  vi.spyOn(WorktreeRecovery.prototype, 'sweep').mockResolvedValue()
  const deliver = vi.spyOn(router.delivery, 'deliver')
  const key = await manualDelivery('alpha', 'aa000001')
  await TicketBoard.mutateAsync(workspace, board => board.instruct(key, { kind: 'follow_up', text: 'Wait for the figures.' }, 'local'))
  await router.tick({ ...poll, backgroundDispatch: false })
  expect(deliver).not.toHaveBeenCalled()
  expect(budget.dispatchCapacity([])).toBe(2)
  expect(await router.state.listManualDeliveries()).toEqual([key])
})
