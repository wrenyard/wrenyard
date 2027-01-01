import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as worktrees from '../lib/core/project/worktree-driver.mts'
import { ResourceBudgetManager } from '../lib/core/resources/budget-manager.mts'
import * as acceptance from '../lib/core/router/acceptance.mts'
import { TicketRouter } from '../lib/core/router/engine.mts'
import { WorktreeRecovery } from '../lib/core/router/worktree-recovery.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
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
let budget: ResourceBudgetManager
let router: TicketRouter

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

async function pendingDelivery(project: string, id: string) {
  const { branch, path } = await worktree(project, id)
  const ticket = await TicketBoard.mutateAsync(workspace, board => {
    const { key } = board.create({ project, type: 'task', status: 'todo', title: `Deliver ${id}` })
    board.claim(key, { todo_id: id, worktree_id: id, branch })
    return board.handoff(key, candidate)
  }, undefined, undefined, { envName: hostname() })
  const now = new Date().toISOString()
  const hash = reviewIntentHash(ticket)
  router.state.writeTodo({
    id,
    ticket_key: ticket.key,
    project,
    status: 'ready',
    attempt: 1,
    worktree_id: id,
    worktree_path: path,
    branch,
    base_sha: base,
    candidate_commit: candidate,
    verified_commit: candidate,
    verified_intent: hash,
    merged_commit: null,
    delivery_intent: {
      key: `deliver:${ticket.key}:${candidate}`,
      candidate,
      target_branch: 'main',
      target_before: base,
      base,
      rebased: candidate,
      step: 'rebased',
      review_hash: hash,
      worktree_id: id,
      branch,
      input: {},
    },
    worker: {
      client: 'pi',
      model: 'fixture/model',
      reasoning_effort: 'low',
      pid: null,
      started_at: now,
      finished_at: now,
      exit_code: 0,
      result_file: join(root, 'result'),
    },
    error: null,
    blocked_reason: null,
    created_at: now,
    updated_at: now,
  })
  return ticket.key
}

const status = (key: string) => TicketBoard.readLatest(workspace, board => board.view(key).status)

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'delivery-budget-queue-')))
  workspace = join(root, 'workspace')
  await mkdir(join(root, 'state', 'worktrees', WORKTREE_METADATA_DIR), { recursive: true })
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  for (const project of ['alpha', 'beta']) {
    await mkdir(join(root, project, '.git'), { recursive: true })
    registerProject(workspace, project, join(root, project), { git: { default_branch: 'main' }, delivery: { checks: [{ command: `check ${project}` }] } })
  }
  budget = new ResourceBudgetManager(
    { sample: async () => ({ machine: fixedMachine({ cpuBusyPct: 10, rawCpuBusyPct: 10 }), processes: [], stateDiskMB: 0 }) },
    undefined,
    { initialLimit: 2 },
  )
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
  vi.spyOn(worktrees, 'openIntegration').mockImplementation(async () => ({
    targetBranch: 'main',
    targetHead: async () => base,
    contains: async () => false,
    matches: async () => true,
    restore: async () => true,
    rebase: async () => candidate,
    apply: async () => {},
  }))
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

describe('active delivery budget wait queue', () => {
  it('queues active bot delivery when budget is transiently full, prioritizes it over worker bash, and completes on release', async () => {
    const key = await pendingDelivery('alpha', 'aa000010')
    // initialLimit = 2 => 2 * limit = 4 units. Hold an exit lease + worker bash to saturate budget and bypass first-exit guarantee.
    const heldExit = budget.tryAcquire('bash', { class: 'router', flow: 'exit', ticketKey: 'OTHER-1' })!
    const heldWorker = budget.tryAcquire('bash', { class: 'worker' })!
    const queuedWorker = budget.acquire('bash', { class: 'worker', priority: 'medium', runId: 'queued-worker' })
    try {
      const delivering = router.deliver(key, { actor: 'ticket-bot' })
      await expect.poll(() => budget.snapshot().pools.bash.queued).toBe(2)
      expect(router.state.currentStage(key)).toMatchObject({ kind: 'waiting_lock', phase: 'merging' })
      expect(vi.mocked(acceptance.runCommand)).not.toHaveBeenCalled()

      // Release one slot: active delivery beats the earlier equal-priority worker bash and completes without acceptance_busy.
      heldWorker.release()
      const delivered = await delivering
      expect(delivered.status).toBe('done')
      expect(vi.mocked(acceptance.runCommand).mock.calls.map(([, command]) => command)).toEqual(['check alpha'])
      // Delivery released its lease after finishing, unblocking the queued worker bash as well.
      const workerLease = await queuedWorker
      expect(workerLease.owner.runId).toBe('queued-worker')
      workerLease.release()
    } finally {
      heldExit.release()
      heldWorker.release()
    }
  })

  it('cancels a queued active delivery cleanly on AbortSignal without recording a failure', async () => {
    const key = await pendingDelivery('alpha', 'aa000011')
    const heldExit = budget.tryAcquire('bash', { class: 'router', flow: 'exit', ticketKey: 'OTHER-2' })!
    const heldWorker = budget.tryAcquire('bash', { class: 'worker' })!
    const controller = new AbortController()
    try {
      const delivering = router.deliver(key, { actor: 'local' }, controller.signal)
      await expect.poll(() => budget.snapshot().pools.bash.queued).toBe(1)
      controller.abort()
      await expect(delivering).rejects.toMatchObject({ name: 'AbortError' })
      expect(budget.snapshot().pools.bash.queued).toBe(0)
      expect(budget.takeWakeup()).toBe(false)
      const ticket = await TicketBoard.readLatest(workspace, board => board.view(key))
      expect(ticket.status).toBe('in_progress')
      expect(ticket.meta?.last_failure).toBeUndefined()
    } finally {
      heldExit.release()
      heldWorker.release()
    }
    // Subsequent delivery succeeds immediately once capacity is available.
    const delivered = await router.deliver(key, { actor: 'local' })
    expect(delivered.status).toBe('done')
  })

  it('runs cross-project active deliveries in parallel when budget allows and keeps Router tick non-blocking when full', async () => {
    const alphaKey = await pendingDelivery('alpha', 'aa000012')
    const betaKey = await pendingDelivery('beta', 'bb000012')
    const alphaGate = gate()
    const started: string[] = []
    vi.mocked(acceptance.runCommand).mockImplementation(async (_cwd, command) => {
      started.push(command)
      if (command === 'check alpha') await alphaGate.released
      return { passed: true, exit: '0', matched: false, output: '', outputLength: 0 }
    })
    // initialLimit = 2 => 2 * limit = 4 units => alpha and beta deliveries run concurrently.
    const alphaDelivery = router.deliver(alphaKey, { actor: 'ticket-bot' })
    try {
      await expect.poll(() => started).toContain('check alpha')
      const betaDelivered = await router.deliver(betaKey, { actor: 'ticket-bot' })
      expect(betaDelivered.status).toBe('done')
      expect(await status(alphaKey)).toBe('in_progress')

      // Now saturate the remaining bash slot while alpha is still running, and verify Router tick stays non-blocking.
      const held = budget.tryAcquire('bash', { class: 'worker' })!
      const tickKey = await pendingDelivery('beta', 'bb000013')
      try {
        vi.spyOn(WorktreeRecovery.prototype, 'sweep').mockResolvedValue()
        await router.tick({ ...poll, project: 'beta', backgroundDispatch: false })
        expect(await status(tickKey)).toBe('in_progress')
        expect(budget.snapshot().pools.bash.queued).toBe(0)
        expect(router.isQueued(tickKey)).toBe(true)
      } finally { held.release() }
      expect(budget.takeWakeup()).toBe(true)
      await router.tick({ ...poll, project: 'beta', backgroundDispatch: false })
      expect(await status(tickKey)).toBe('done')
    } finally { alphaGate.release() }
    expect((await alphaDelivery).status).toBe('done')
  })
})
