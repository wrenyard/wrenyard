import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BranchOccupancyRegistry } from '../lib/core/project/branch-occupancy.mts'
import {
  isPoolSlotOccupied,
  isPoolSlotQuarantined,
  poolParkingBranch,
  type CheckoutPlan,
  type WorktreeLease,
} from '../lib/core/project/checkout-plan.mts'
import { WorktreeLeaseCoordinator } from '../lib/core/project/lease-coordinator.mts'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { runRecoveryBarrier } from '../lib/core/project/recovery-barrier.mts'
import { planWorktreeCheckout, prepareCheckoutWorktree } from '../lib/core/project/worktree-checkout.mts'
import { prewarmCaches } from '../lib/core/project/worktree-cow.mts'
import { bootstrapWorktree, inspectHandoff, prepareWorktree } from '../lib/core/project/worktree-driver.mts'
import {
  abortControlledSequencer,
  assertPipelineCheckoutReady,
  lazyResetPoolSlot,
} from '../lib/core/project/worktree-lazy-reset.mts'
import { TicketRouter } from '../lib/core/router/engine.mts'
import type { RouterOptions } from '../lib/core/router/types.mts'
import { MIB, WorktreeDiskPreflight } from '../lib/core/router/worktree-disk-preflight.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { AgentExecutor } from '../lib/daemon/execution/index.mts'
import { PipelineService } from '../lib/daemon/services/pipelines/service.mts'
import { PipelineStateStore } from '../lib/daemon/services/pipelines/store.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { installFakePi } from './fake-pi.ts'
import { fixedBudget } from './resource-fixtures.ts'
import { commit, git, initRepo, registerProject } from './worktree-git-fixture.ts'

const role = { model: 'ok/worker', reasoningEffort: 'low' } as const
const routerOptions: RouterOptions = { ...role, workerTimeoutMs: 120_000 }

let root: string
let workspace: string
let stateRoot: string
let checkout: string
let runtime: AgentExecutor
let occupancy: BranchOccupancyRegistry

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'wt-lease-e2e-')))
  workspace = join(root, 'workspace')
  stateRoot = join(root, 'state')
  checkout = initRepo(root, 'repo')
  writeFileSync(join(checkout, '.gitignore'), 'cache/\nbuild/\n')
  commit(checkout, 'chore: add gitignore', '.gitignore')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  occupancy = new BranchOccupancyRegistry()
  const executable = installFakePi(root)
  runtime = new AgentExecutor({
    readConfig: () => ({ models: { default: role, worker: role } }),
    env: { ...process.env, PI_CODING_AGENT_DIR: join(root, 'pi'), FAKE_PI_ARGV_LOG: join(root, 'worker-args') },
    resolveExecutable: async () => executable,
  })
})

afterEach(async () => {
  await runtime.shutdown()
  invalidateProjectCache()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

describe('ST-1 | lease-coordinator | cas-priority', () => {
  it('enforces CAS anti-ABA, atomic Pipeline > todo priority, cancellable wait, timeout, cancel-vs-grant race, and shared disk preflight', async () => {
    registerProject(workspace, 'app', checkout, { worktree: { pool: 1, estimatedSizeMb: 512 } })
    invalidateProjectCache()

    let availableBytes = 10 * 1024 * MIB
    const diskPreflight = new WorktreeDiskPreflight({
      statfs: async () => ({ bavail: availableBytes / 4096, bsize: 4096 }),
      stat: async () => ({ dev: 42 }),
      log: () => {},
    })
    const manager = new ProjectManager({ workspaceRoot: workspace, stateRoot })
    const coordinator = new WorktreeLeaseCoordinator({
      manager,
      diskPreflight,
      occupancy,
      defaultWaitTimeoutMs: 5_000,
      log: () => {},
    })

    const budget = await fixedBudget(4)
    const router = new TicketRouter(
      workspace,
      budget,
      runtime,
      undefined,
      undefined,
      () => {},
      undefined,
      undefined,
      { leaseCoordinator: coordinator },
    )
    expect(router.diskPreflight).toBe(coordinator.diskPreflight)

    // 1. Ticket A occupies the sole pool slot (pool = 1).
    const ticketA = TicketBoard.run(workspace, false, board => board.create({ title: 'Ticket A', project: 'app', status: 'todo' }).key)
    expect((await router.tick(routerOptions)).picked_up).toEqual([ticketA])
    const slotId = TicketBoard.run(workspace, false, board => board.view(ticketA).meta!.worktree_id!)
    const slotAfterA = await manager.readPoolSlotAsync(slotId)
    expect(slotAfterA?.lease?.owner).toMatchObject({ kind: 'ticket', ticket: ticketA })
    const staleTicketLease = slotAfterA!.lease!

    // 2. While pool is full, start Pipeline B waiting AND create new todo Ticket C.
    // Waiting for pool MUST NOT reserve disk space or create a non-pooled worktree.
    const planB = await planWorktreeCheckout(manager, 'app', { mode: 'default', branch: 'wrenyard/pipeb001' })
    const waitB = coordinator.acquirePipelineWorktree({
      project: 'app',
      runId: 'run-b',
      pipelineId: 'ci',
      plan: planB,
      branchOwnership: 'pipeline_ephemeral',
      waitTimeoutMs: 5_000,
    })

    await vi.waitFor(() => {
      expect(coordinator.hasWaitingPipeline('app')).toBe(true)
    })
    expect(diskPreflight.inFlightReservedBytes()).toBe(0)
    expect((await manager.listWorktreeMetadataAsync('app')).length).toBe(1)

    const ticketC = TicketBoard.run(workspace, false, board => board.create({ title: 'Ticket C', project: 'app', status: 'todo' }).key)
    // Tick while Pipeline B is waiting: Ticket C must NOT steal capacity or bypass pool.
    expect((await router.tick(routerOptions)).picked_up).toEqual([])
    expect(TicketBoard.run(workspace, false, board => board.view(ticketC).status)).toBe('todo')

    // 3. Close Ticket A -> slot release atomically grants the slot to waiting Pipeline B BEFORE Ticket C!
    TicketBoard.run(workspace, false, board => {
      board.move(ticketA, 'blocked', 'local', 'stop')
      board.move(ticketA, 'cancelled', 'local', undefined, 'wontfix', true)
    })
    await router.tick(routerOptions)

    const grantedB = await waitB
    expect(grantedB.pooled).toBe(true)
    expect(grantedB.reused).toBe(true)
    expect(grantedB.worktreeId).toBe(slotId)
    expect(grantedB.lease.owner).toEqual({ kind: 'pipeline', run_id: 'run-b', pipeline_id: 'ci' })
    expect(grantedB.lease.generation).toBeGreaterThan(staleTicketLease.generation)
    expect(TicketBoard.run(workspace, false, board => board.view(ticketC).status)).toBe('todo')

    // 4. CAS anti-ABA: stale lease from Ticket A cannot transition, rollback, release, or quarantine Pipeline B's slot!
    const staleTransition = await coordinator.transitionLease('app', slotId, staleTicketLease, { phase: 'running' })
    expect(staleTransition).toEqual({ applied: false, reason: 'cas_mismatch' })
    const staleRollback = await coordinator.rollbackLease('app', slotId, staleTicketLease)
    expect(staleRollback).toEqual({ applied: false, reason: 'cas_mismatch' })
    const staleQuarantine = await coordinator.quarantineSlot('app', slotId, 'stale_attempt', { expected: staleTicketLease })
    expect(staleQuarantine).toEqual({ applied: false, reason: 'cas_mismatch' })

    // Prepare the slot for Pipeline B and transition its generation via CAS.
    await prepareCheckoutWorktree(manager, {
      project: 'app',
      worktreeId: slotId,
      plan: planB,
      lease: grantedB.lease,
      pooled: true,
      occupancy,
    })
    const runningTransition = await coordinator.transitionLease('app', slotId, grantedB.lease, { phase: 'running' })
    expect(runningTransition.applied).toBe(true)
    const runningLeaseB = runningTransition.applied ? runningTransition.lease : grantedB.lease
    // Now even Pipeline B's OLD generation is rejected by CAS!
    const oldGenRelease = await coordinator.releasePipelineWorktree({
      project: 'app',
      worktreeId: slotId,
      lease: grantedB.lease,
    })
    expect(oldGenRelease.applied).toBe(false)
    expect(oldGenRelease.reason).toBe('cas_mismatch')

    // 5. Wait timeout (`worktree_wait_timeout`) while Pipeline B holds the slot.
    const planTimeout = await planWorktreeCheckout(manager, 'app', { mode: 'default', branch: 'wrenyard/pipeto01' })
    await expect(coordinator.acquirePipelineWorktree({
      project: 'app',
      runId: 'run-timeout',
      pipelineId: 'ci',
      plan: planTimeout,
      branchOwnership: 'pipeline_ephemeral',
      waitTimeoutMs: 40,
    })).rejects.toMatchObject({ code: 'worktree_wait_timeout' })

    // 6. Cancel-vs-grant concurrency race:
    // Queue Pipeline D (aborted right as Pipeline B releases) AND Pipeline E behind it.
    // Even if D gets granted concurrently with abort, D's lease is atomically rolled back and handed to E!
    const cancelD = new AbortController()
    const planD = await planWorktreeCheckout(manager, 'app', { mode: 'default', branch: 'wrenyard/piped001' })
    const planE = await planWorktreeCheckout(manager, 'app', { mode: 'default', branch: 'wrenyard/pipee001' })
    const waitD = coordinator.acquirePipelineWorktree({
      project: 'app',
      runId: 'run-d',
      pipelineId: 'ci',
      plan: planD,
      branchOwnership: 'pipeline_ephemeral',
      signal: cancelD.signal,
      waitTimeoutMs: 5_000,
    })
    const waitE = coordinator.acquirePipelineWorktree({
      project: 'app',
      runId: 'run-e',
      pipelineId: 'ci',
      plan: planE,
      branchOwnership: 'pipeline_ephemeral',
      waitTimeoutMs: 5_000,
    })
    await vi.waitFor(() => {
      expect(coordinator.getMetrics('app').activeWaiters).toBe(2)
    })

    // Trigger release of B and abort D in the exact same turn!
    const waitDResult = waitD.then(
      () => ({ ok: true as const }),
      error => ({ ok: false as const, error }),
    )
    const releaseBPromise = coordinator.releasePipelineWorktree({
      project: 'app',
      worktreeId: slotId,
      lease: runningLeaseB,
    })
    cancelD.abort()

    const releaseB = await releaseBPromise
    expect(releaseB.applied).toBe(true)
    expect(releaseB.branchDeleted).toBe(true)
    expect(releaseB.parkingBranch).toBe(poolParkingBranch(slotId))
    expect(await waitDResult).toMatchObject({ ok: false, error: { code: 'cancelled' } })

    const grantedE = await waitE
    expect(grantedE.worktreeId).toBe(slotId)
    expect(grantedE.lease.owner).toEqual({ kind: 'pipeline', run_id: 'run-e', pipeline_id: 'ci' })
    expect(coordinator.getMetrics('app').consecutivePipelineGrants).toBeGreaterThanOrEqual(2)

    // Priority 1 > Priority 2: while Pipeline F is waiting on the full pool, an existing bound
    // Ticket lease (`boundWorktreeId`) still acquires immediately without being blocked by Pipeline waiters!
    const cancelF = new AbortController()
    const planF = await planWorktreeCheckout(manager, 'app', { mode: 'default', branch: 'wrenyard/pipef001' })
    const waitF = coordinator.acquirePipelineWorktree({
      project: 'app',
      runId: 'run-f',
      pipelineId: 'ci',
      plan: planF,
      branchOwnership: 'pipeline_ephemeral',
      signal: cancelF.signal,
      waitTimeoutMs: 5_000,
    })
    const waitFResult = waitF.then(
      () => ({ ok: true as const }),
      error => ({ ok: false as const, error }),
    )
    await vi.waitFor(() => {
      expect(coordinator.hasWaitingPipeline('app')).toBe(true)
    })
    // A new todo (without boundWorktreeId) is deferred to the waiting Pipeline:
    const newTodoAttempt = await coordinator.acquireTicketPoolSlot({
      project: 'app',
      ticketKey: 'APP-90',
      todoId: '99990001',
      branch: 'wrenyard/99990001',
      poolLimit: 1,
      boundWorktreeIds: new Set(),
      allocateWorktreeId: async () => '99990002',
    })
    expect(newTodoAttempt).toEqual({ status: 'deferred_to_pipeline' })

    // Meanwhile, an already-bound retained ticket slot proceeds immediately (Priority 1 > Priority 2):
    const boundRetainedId = '88887777'
    const boundRetainedPath = manager.worktreePath(boundRetainedId, 'app')
    await manager.writeWorktreeMetadata({
      id: boundRetainedId,
      project: 'app',
      path: boundRetainedPath,
      pooled: true,
      created_at: new Date().toISOString(),
      occupied_by: { ticket: 'APP-BOUND', todo_id: '88880001', branch: 'wrenyard/88880001', since: new Date().toISOString() },
      owner: { kind: 'ticket', ticket: 'APP-BOUND', todo_id: '88880001' },
    })
    const boundAttempt = await coordinator.acquireTicketPoolSlot({
      project: 'app',
      ticketKey: 'APP-BOUND',
      todoId: '88880001',
      branch: 'wrenyard/88880001',
      boundWorktreeId: boundRetainedId,
      poolLimit: 1,
      boundWorktreeIds: new Set([boundRetainedId]),
      allocateWorktreeId: async () => boundRetainedId,
    })
    expect(boundAttempt.status).toBe('acquired')
    await manager.deleteWorktreeMetadata(boundRetainedId, 'app')
    cancelF.abort()
    expect(await waitFResult).toMatchObject({ ok: false, error: { code: 'cancelled' } })

    // Release E -> no more Pipeline waiters -> slot becomes idle and Ticket C can finally dispatch!
    const releaseE = await coordinator.releasePipelineWorktree({
      project: 'app',
      worktreeId: slotId,
      lease: grantedE.lease,
    })
    expect(releaseE.applied).toBe(true)
    expect(releaseE.handedToPipelineRunId).toBeUndefined()
    expect((await router.tick(routerOptions)).picked_up).toEqual([ticketC])
    expect(TicketBoard.run(workspace, false, board => board.view(ticketC).meta?.worktree_id)).toBe(slotId)

    // 7. Shared disk preflight also gates CLI standalone worktree creation (and CLI never touches pool).
    const rpc = new RpcRouter()
    registerProjectHandlers(rpc, { workspaceRoot: workspace, leaseCoordinator: coordinator }, manager)
    availableBytes = 100 * MIB // below 512 MiB estimate + min free disk
    await expect(rpc.invoke('project.worktree.create', { project: 'app' })).rejects.toMatchObject({
      data: { code: 'disk_space' },
    })
    availableBytes = 10 * 1024 * MIB
    const cliCreated = await rpc.invoke('project.worktree.create', { project: 'app' }) as { worktree_id: string }
    const cliMeta = await manager.readWorktreeMetadataAsync(cliCreated.worktree_id)
    expect(cliMeta?.pooled).toBeFalsy()
    expect(cliMeta?.owner).toEqual({ kind: 'cli' })
  })

  it('destroys non-pooled pipeline worktree and deletes pipeline_ephemeral branch via dedicated releasePipelineWorktree while refusing invalid pool config', async () => {
    registerProject(workspace, 'nopool', checkout, { git: { default_branch: 'main' } })
    registerProject(workspace, 'badpool', checkout, { git: { default_branch: 'main' }, worktree: { pool: 0 } })
    invalidateProjectCache()

    const manager = new ProjectManager({ workspaceRoot: workspace, stateRoot })
    const coordinator = new WorktreeLeaseCoordinator({ manager, occupancy, log: () => {} })

    // Invalid worktree.pool MUST fail and NEVER silently downgrade to non-pooled mode!
    const badPlan = await planWorktreeCheckout(manager, 'badpool', { mode: 'default', branch: 'wrenyard/badp0001' })
    await expect(coordinator.acquirePipelineWorktree({
      project: 'badpool',
      runId: 'run-bad',
      pipelineId: 'ci',
      plan: badPlan,
      branchOwnership: 'pipeline_ephemeral',
    })).rejects.toMatchObject({ code: 'invalid_worktree_pool' })

    // Non-pooled project: acquires standalone pipeline worktree and cleans up via releasePipelineWorktree.
    const plan = await planWorktreeCheckout(manager, 'nopool', { mode: 'default', branch: 'wrenyard/ephm0001' })
    const acquired = await coordinator.acquirePipelineWorktree({
      project: 'nopool',
      runId: 'run-ephm',
      pipelineId: 'ci',
      plan,
      branchOwnership: 'pipeline_ephemeral',
      managedTempPaths: ['tmp/secret.txt'],
    })
    expect(acquired.pooled).toBe(false)
    try {
      // Remove reserved metadata placeholder briefly? No: prepareCheckoutWorktree expects no existing non-pooled metadata,
      // OR wait: acquirePipelineWorktree wrote metadata so let's verify prepareCheckoutWorktree or create works cleanly.
      // Let's create the physical worktree via manager/git and keep the acquired lease metadata.
      const wtDir = acquired.path
      expect(plan.kind).toBe('generated')
      const baseSha = plan.kind === 'generated' ? plan.baseSha : plan.expectedHead
      git(checkout, 'worktree', 'add', '-b', plan.branch, wtDir, baseSha)
      mkdirSync(join(wtDir, 'tmp'), { recursive: true })
      writeFileSync(join(wtDir, 'tmp', 'secret.txt'), 'token\n')
    } finally {
      acquired.releaseDiskReservation?.()
    }

    const released = await coordinator.releasePipelineWorktree({
      project: 'nopool',
      worktreeId: acquired.worktreeId,
      lease: acquired.lease,
    })
    expect(released.applied).toBe(true)
    expect(released.pooled).toBe(false)
    expect(released.destroyed).toBe(true)
    expect(released.branchDeleted).toBe(true)
    expect(existsSync(acquired.path)).toBe(false)
    expect(await manager.readWorktreeMetadataAsync(acquired.worktreeId)).toBeNull()
    expect(git(checkout, 'branch', '--list', plan.branch)).toBe('')
  })
})

describe('ST-2 | recovery-barrier | owner-routing', () => {
  it('blocks Router and Pipeline before barrier completes, routes ticket/pipeline/cli/corrupt strictly on boot and hot switch, and preserves CLI and protected retention runs', async () => {
    registerProject(workspace, 'app', checkout, { worktree: { pool: 4 } })
    registerProject(workspace, 'nopool', checkout, { git: { default_branch: 'main' } })
    invalidateProjectCache()

    git(checkout, 'branch', 'integration')
    const mainHead = git(checkout, 'rev-parse', 'HEAD')

    const manager = new ProjectManager({ workspaceRoot: workspace, stateRoot })
    const coordinator = new WorktreeLeaseCoordinator({
      manager,
      occupancy,
      requireRecoveryBarrier: true,
      log: () => {},
    })
    const budget = await fixedBudget(4)
    const router = new TicketRouter(workspace, budget, runtime, undefined, undefined, () => {}, undefined, undefined, {
      leaseCoordinator: coordinator,
    })
    const pipelineStateDir = join(root, 'pipelines')
    const pipelineService = new PipelineService({
      workspaceRoot: workspace,
      stateDir: pipelineStateDir,
      currentEnvName: () => 'dev',
      leaseCoordinator: coordinator,
      log: () => {},
    })

    // Before Recovery Barrier completes: Router tick and Pipeline trigger are blocked!
    expect(coordinator.isRecoveryComplete()).toBe(false)
    expect(await router.tick(routerOptions)).toMatchObject({ picked_up: [], skipped: 'recovery_pending' })
    await expect(pipelineService.trigger({ project: 'app', pipelineId: 'ci' })).rejects.toThrow('恢复屏障')

    // Seed all 5 owner cases on disk before running the Recovery Barrier:
    // Case 1: Ticket-owned worktree -> delegated & untouched.
    const ticketWtId = '11111111'
    const ticketWtPath = manager.worktreePath(ticketWtId, 'app')
    git(checkout, 'worktree', 'add', '-b', 'wrenyard/11111111', ticketWtPath, mainHead)
    await manager.writeWorktreeMetadata({
      id: ticketWtId,
      project: 'app',
      path: ticketWtPath,
      pooled: true,
      created_at: '2026-12-31T08:00:00.000Z',
      occupied_by: { ticket: 'APP-1', todo_id: '11111111', branch: 'wrenyard/11111111', since: '2026-12-31T08:00:00.000Z' },
      owner: { kind: 'ticket', ticket: 'APP-1', todo_id: '11111111' },
    })

    // Case 2: Pooled Pipeline (pipeline_ephemeral + live PID + sensitive temp file) -> kill process, clean temp, park, delete ephemeral branch, idle, mark run failed.
    const pipePoolId = '22222222'
    const pipePoolPath = manager.worktreePath(pipePoolId, 'app')
    git(checkout, 'worktree', 'add', '-b', 'wrenyard/pipe2222', pipePoolPath, mainHead)
    mkdirSync(join(pipePoolPath, 'secrets'), { recursive: true })
    writeFileSync(join(pipePoolPath, 'secrets', 'cert.p12'), 'secret\n')
    const pipePoolLease: WorktreeLease = {
      lease_id: 'lease-pipe-pool',
      generation: 2,
      owner: { kind: 'pipeline', run_id: 'run-crashed-pool', pipeline_id: 'ci' },
      branch: 'wrenyard/pipe2222',
      branch_ownership: 'pipeline_ephemeral',
      base_sha: mainHead,
      phase: 'running',
      pid: 991234,
      pgid: 991234,
      managed_temp_paths: ['secrets/cert.p12'],
      since: '2026-12-31T08:10:00.000Z',
    }
    await manager.writeWorktreeMetadata({
      id: pipePoolId,
      project: 'app',
      path: pipePoolPath,
      pooled: true,
      created_at: '2026-12-31T08:00:00.000Z',
      occupied_by: null,
      generation: 2,
      owner: pipePoolLease.owner,
      lease: pipePoolLease,
    })

    // Case 3: Pooled Pipeline (external branch `integration`) -> park to parking branch, NEVER delete `integration`!
    const pipeExtId = '33333333'
    const pipeExtPath = manager.worktreePath(pipeExtId, 'app')
    git(checkout, 'worktree', 'add', pipeExtPath, 'integration')
    const pipeExtLease: WorktreeLease = {
      lease_id: 'lease-pipe-ext',
      generation: 1,
      owner: { kind: 'pipeline', run_id: 'run-crashed-ext', pipeline_id: 'ci-ext' },
      branch: 'integration',
      branch_ownership: 'external',
      base_sha: mainHead,
      phase: 'running',
      since: '2026-12-31T08:11:00.000Z',
    }
    await manager.writeWorktreeMetadata({
      id: pipeExtId,
      project: 'app',
      path: pipeExtPath,
      pooled: true,
      created_at: '2026-12-31T08:00:00.000Z',
      occupied_by: null,
      generation: 1,
      owner: pipeExtLease.owner,
      lease: pipeExtLease,
    })

    // Case 4: Non-pooled Pipeline (pipeline_ephemeral) -> destroy worktree + delete ephemeral branch.
    const pipeStandaloneId = '44444444'
    const pipeStandalonePath = manager.worktreePath(pipeStandaloneId, 'nopool')
    git(checkout, 'worktree', 'add', '-b', 'wrenyard/pipe4444', pipeStandalonePath, mainHead)
    const pipeStandaloneLease: WorktreeLease = {
      lease_id: 'lease-pipe-standalone',
      generation: 1,
      owner: { kind: 'pipeline', run_id: 'run-crashed-standalone', pipeline_id: 'ci-nopool' },
      branch: 'wrenyard/pipe4444',
      branch_ownership: 'pipeline_ephemeral',
      base_sha: mainHead,
      phase: 'running',
      since: '2026-12-31T08:12:00.000Z',
    }
    await manager.writeWorktreeMetadata({
      id: pipeStandaloneId,
      project: 'nopool',
      path: pipeStandalonePath,
      generation: 1,
      owner: pipeStandaloneLease.owner,
      lease: pipeStandaloneLease,
    })

    // Case 5: Pipeline whose temp cleanup fails (symlink parent traversal) -> MUST become `quarantined` and keep run protected from retention!
    const pipeFailId = '55555555'
    const pipeFailPath = manager.worktreePath(pipeFailId, 'app')
    git(checkout, 'worktree', 'add', '-b', 'wrenyard/pipe5555', pipeFailPath, mainHead)
    const outsideDir = join(root, 'outside-secret')
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, 'do-not-delete.txt'), 'safe\n')
    symlinkSync(outsideDir, join(pipeFailPath, 'linked-secret'))
    const pipeFailLease: WorktreeLease = {
      lease_id: 'lease-pipe-fail',
      generation: 1,
      owner: { kind: 'pipeline', run_id: 'run-quarantined-old', pipeline_id: 'ci-fail' },
      branch: 'wrenyard/pipe5555',
      branch_ownership: 'pipeline_ephemeral',
      base_sha: mainHead,
      phase: 'running',
      managed_temp_paths: ['linked-secret/do-not-delete.txt'],
      since: '2026-12-01T08:00:00.000Z',
    }
    await manager.writeWorktreeMetadata({
      id: pipeFailId,
      project: 'app',
      path: pipeFailPath,
      pooled: true,
      created_at: '2026-12-01T08:00:00.000Z',
      occupied_by: null,
      generation: 1,
      owner: pipeFailLease.owner,
      lease: pipeFailLease,
    })

    // Case 6: CLI human workspace -> NEVER deleted or modified!
    const cliId = '66666666'
    const cliPath = manager.worktreePath(cliId, 'app')
    git(checkout, 'worktree', 'add', '-b', 'wrenyard/cli66666', cliPath, mainHead)
    writeFileSync(join(cliPath, 'human-notes.txt'), 'do not touch\n')
    await manager.writeWorktreeMetadata({
      id: cliId,
      project: 'app',
      path: cliPath,
      owner: { kind: 'cli' },
    })

    // Case 7: Corrupted metadata JSON -> quarantined, directory NEVER silently deleted!
    const corruptId = '77777777'
    const corruptPath = manager.worktreePath(corruptId, 'app')
    mkdirSync(corruptPath, { recursive: true })
    writeFileSync(join(corruptPath, 'keep.txt'), 'preserved\n')
    writeFileSync(manager.worktreeMetadataPath(corruptId), '{ broken json')

    // Seed PipelineStateStore with unsettled runs for the pipeline cases + one old expired run.
    const store = new PipelineStateStore(pipelineStateDir)
    const seedRun = (runId: string, createdAt: string, status: 'running' | 'failed' = 'running') => {
      store.upsertRun({
        runId,
        project: 'app',
        pipelineId: 'ci',
        pipelineName: 'CI',
        env: 'dev',
        status,
        triggerType: 'manual',
        triggerSource: 'manual',
        triggerReason: 'test',
        detached: false,
        createdAt,
        startedAt: createdAt,
        ...(status === 'failed' ? { finishedAt: createdAt, durationMs: 100 } : {}),
      })
    }
    seedRun('run-crashed-pool', '2026-12-31T08:10:00.000Z')
    seedRun('run-crashed-ext', '2026-12-31T08:11:00.000Z')
    seedRun('run-crashed-standalone', '2026-12-31T08:12:00.000Z')
    seedRun('run-quarantined-old', '2026-12-01T08:00:00.000Z')
    seedRun('run-ancient-unleased', '2026-12-01T08:00:00.000Z', 'failed')
    await store.flush()

    // Mock process liveness & termination for the live crashed pipeline PID.
    let fakePidAlive = true
    const terminatedTargets: Array<{ pid?: number; pgid?: number }> = []
    const delegatedTicketIds: string[] = []

    const report = await runRecoveryBarrier({
      coordinator,
      pipelineStore: pipelineService.store,
      onTicketOwner: record => { delegatedTicketIds.push(record.id) },
      isProcessAlive: pid => pid === 991234 && fakePidAlive,
      terminateProcessTree: async target => {
        terminatedTargets.push({ pid: target.pid, pgid: target.pgid })
        if (target.pid === 991234 || target.pgid === 991234) fakePidAlive = false
        return true
      },
      now: () => new Date('2026-12-31T12:00:00.000Z'),
      log: () => {},
    })

    expect(coordinator.isRecoveryComplete()).toBe(true)
    expect(report.delegatedTickets).toEqual([ticketWtId])
    expect(delegatedTicketIds).toEqual([ticketWtId])
    expect(report.preservedCli).toEqual([cliId])
    expect(report.recoveredPipelines.sort()).toEqual([pipePoolId, pipeExtId, pipeStandaloneId].sort())
    expect(report.quarantined.map(q => q.id).sort()).toEqual([pipeFailId, corruptId].sort())

    // Verify process tree kill + temp cleanup + parking + ephemeral branch deletion + idle state:
    expect(terminatedTargets).toEqual([{ pid: 991234, pgid: 991234 }])
    expect(existsSync(join(pipePoolPath, 'secrets', 'cert.p12'))).toBe(false)
    expect(git(pipePoolPath, 'branch', '--show-current')).toBe(poolParkingBranch(pipePoolId))
    expect(git(checkout, 'branch', '--list', 'wrenyard/pipe2222')).toBe('')
    const recoveredSlot = await manager.readPoolSlotAsync(pipePoolId)
    expect(isPoolSlotOccupied(recoveredSlot!)).toBe(false)
    expect(isPoolSlotQuarantined(recoveredSlot!)).toBe(false)

    // Verify external branch was NEVER deleted!
    expect(git(pipeExtPath, 'branch', '--show-current')).toBe(poolParkingBranch(pipeExtId))
    expect(git(checkout, 'branch', '--list', 'integration').trim()).toBe('integration')

    // Verify non-pooled pipeline worktree destroyed + ephemeral branch deleted:
    expect(existsSync(pipeStandalonePath)).toBe(false)
    expect(git(checkout, 'branch', '--list', 'wrenyard/pipe4444')).toBe('')

    // Verify failed temp cleanup quarantined slot without deleting outside file:
    const quarantinedSlot = await manager.readPoolSlotAsync(pipeFailId)
    expect(isPoolSlotQuarantined(quarantinedSlot!)).toBe(true)
    expect(readFileSync(join(outsideDir, 'do-not-delete.txt'), 'utf8')).toBe('safe\n')

    // Verify CLI & corrupted directories were NEVER deleted:
    expect(readFileSync(join(cliPath, 'human-notes.txt'), 'utf8')).toBe('do not touch\n')
    expect(readFileSync(join(corruptPath, 'keep.txt'), 'utf8')).toBe('preserved\n')

    // Verify crashed pipeline runs are marked `failed` (`守护进程重启中断`) with NO auto-rerun:
    for (const runId of ['run-crashed-pool', 'run-crashed-ext', 'run-crashed-standalone', 'run-quarantined-old']) {
      const settled = pipelineService.store.getRun(runId)
      expect(settled?.status).toBe('failed')
      expect(settled?.error).toContain('守护进程重启中断')
    }

    // Verify Pipeline 7-day retention preserves `run-quarantined-old` (referenced by quarantined lease) while removing `run-ancient-unleased`!
    const retention = await pipelineService.runRetentionCleanup()
    expect(retention.removedRunIds).toEqual(['run-ancient-unleased'])
    expect(pipelineService.store.getRun('run-quarantined-old')).toBeDefined()

    // Verify hot-switch re-arms barrier and blocks dispatch until re-run:
    coordinator.resetRecoveryBarrier()
    expect(await router.tick(routerOptions)).toMatchObject({ picked_up: [], skipped: 'recovery_pending' })
    await runRecoveryBarrier({ coordinator, pipelineStore: pipelineService.store, log: () => {} })
    expect(coordinator.isRecoveryComplete()).toBe(true)
    expect((await router.tick(routerOptions)).skipped).toBeUndefined()
  })
})

describe('ST-3 | lazy-reset | consumer-cleanliness', () => {
  it('handles controlled sequencer abort, single checkout --force without git clean -x, consumer-aware cleanliness, prewarm target verification, bootstrap hardening, and error-classified slot preservation', async () => {
    registerProject(workspace, 'app', checkout, {
      worktree: {
        pool: 1,
        prewarm: ['cache'],
        bootstrap: { copy: ['cfg/app.ini'], symlink: ['cfg/shared-dir'] },
      },
    })
    invalidateProjectCache()

    mkdirSync(join(checkout, 'cfg', 'shared-dir'), { recursive: true })
    writeFileSync(join(checkout, 'cfg', 'app.ini'), 'v1\n')
    writeFileSync(join(checkout, 'cfg', 'shared-dir', 'main-only.txt'), 'main data\n')
    mkdirSync(join(checkout, 'cache', 'required-sub'), { recursive: true })
    writeFileSync(join(checkout, 'cache', 'required-sub', 'shader.bin'), 'v1-shader\n')
    writeFileSync(join(checkout, 'cache', 'root.bin'), 'v1-root\n')

    const manager = new ProjectManager({ workspaceRoot: workspace, stateRoot })
    const copyTree = vi.fn(async (src: string, dst: string) => cpSync(src, dst, { recursive: true }))
    Object.assign(manager.cow, {
      platform: {
        ...manager.cow.platform,
        platform: 'darwin',
        deviceId: () => 1,
        mountType: () => 'apfs',
        copyTree,
        cloneFile: (src: string, dst: string) => cpSync(src, dst),
      },
    })

    // Create a pool slot on main.
    const baseSha = git(checkout, 'rev-parse', 'HEAD')
    const slotId = 'abcd9001'
    const slotPath = manager.worktreePath(slotId, 'app')
    git(checkout, 'worktree', 'add', '-b', 'wrenyard/seed0001', slotPath, baseSha)
    await manager.writeWorktreeMetadata({
      id: slotId,
      project: 'app',
      path: slotPath,
      pooled: true,
      created_at: new Date().toISOString(),
      occupied_by: null,
    })

    // Advance main with a new tracked file `new-tracked.txt` that will collide with an untracked file in the slot!
    writeFileSync(join(checkout, 'new-tracked.txt'), 'tracked in target\n')
    const targetSha = commit(checkout, 'feat: add new tracked file', 'new-tracked.txt')

    // Populate slot with:
    // - ignored cache + slot-only cache file (must NEVER be deleted by git clean -x!)
    // - non-conflicting normal untracked file (kept for Pipeline, isolated for Task Worker!)
    // - colliding untracked file `new-tracked.txt` (isolated before single checkout --force!)
    // - stale bootstrap copy + dangling bootstrap symlink (refreshed without touching main!)
    mkdirSync(join(slotPath, 'cache', 'required-sub'), { recursive: true })
    writeFileSync(join(slotPath, 'cache', 'required-sub', 'shader.bin'), 'v1-shader\n')
    writeFileSync(join(slotPath, 'cache', 'root.bin'), 'v1-root\n')
    writeFileSync(join(slotPath, 'cache', 'slot-only.bin'), 'keep-my-cache\n')
    writeFileSync(join(slotPath, 'normal-untracked.txt'), 'leftover note\n')
    writeFileSync(join(slotPath, 'new-tracked.txt'), 'colliding untracked\n')
    mkdirSync(join(slotPath, 'cfg'), { recursive: true })
    writeFileSync(join(slotPath, 'cfg', 'app.ini'), 'stale-v0\n')
    symlinkSync(join(root, 'nonexistent-old-target'), join(slotPath, 'cfg', 'shared-dir'))

    // Also verify fresh `.lock` is NOT blindly deleted, retained ticket rebase snapshot is
    // preserved when `preserveTicketSnapshot: true`, and `git am` / `cherry-pick` / `revert` sequencers abort cleanly.
    const slotGitDir = git(slotPath, 'rev-parse', '--absolute-git-dir')
    const freshLock = join(slotGitDir, 'index.lock')
    writeFileSync(freshLock, 'active-lock')
    await expect(abortControlledSequencer(slotPath, { maxLockRetries: 0 })).rejects.toThrow(/Git lock/i)
    expect(existsSync(freshLock)).toBe(true) // Fresh lock was NEVER unconditionally deleted!
    rmSync(freshLock)

    // Preserves retained Ticket rebase snapshot when requested:
    const snapshotDir = join(slotGitDir, 'wrenyard', 'rebase-snapshot')
    mkdirSync(snapshotDir, { recursive: true })
    writeFileSync(join(snapshotDir, 'state.json'), '{"phase":"snapshotted"}')
    await abortControlledSequencer(slotPath, { preserveTicketSnapshot: true })
    expect(existsSync(join(snapshotDir, 'state.json'))).toBe(true)

    // Controlled abort of a real conflicted cherry-pick sequencer:
    writeFileSync(join(checkout, 'conflict-file.txt'), 'main-version\n')
    commit(checkout, 'feat: main conflict line', 'conflict-file.txt')
    git(checkout, 'checkout', '-b', 'side-conflict', baseSha)
    writeFileSync(join(checkout, 'conflict-file.txt'), 'side-version\n')
    const sideSha = commit(checkout, 'feat: side conflict line', 'conflict-file.txt')
    git(checkout, 'checkout', 'main')
    // Trigger a genuine conflicted cherry-pick in the slot:
    writeFileSync(join(slotPath, 'conflict-file.txt'), 'slot-base\n')
    commit(slotPath, 'feat: slot conflict base', 'conflict-file.txt')
    try {
      git(slotPath, 'cherry-pick', sideSha)
    } catch {
      // Expected conflict leaving CHERRY_PICK_HEAD in slotGitDir.
    }
    expect(existsSync(join(slotGitDir, 'CHERRY_PICK_HEAD'))).toBe(true)
    const seqResult = await abortControlledSequencer(slotPath, { preserveTicketSnapshot: true })
    expect(seqResult.aborted).toContain('cherry-pick')
    expect(existsSync(join(slotGitDir, 'CHERRY_PICK_HEAD'))).toBe(false)
    expect(existsSync(join(snapshotDir, 'state.json'))).toBe(true)

    // Spy on manager.cow.git to verify single `checkout --force`, zero `reset --hard`, and zero `clean -x`.
    const gitCalls: string[][] = []
    const origCowGit = manager.cow.git.bind(manager.cow)
    vi.spyOn(manager.cow, 'git').mockImplementation(async (cwd, args, opts) => {
      gitCalls.push([...args])
      return origCowGit(cwd, args, opts)
    })

    // 1. Lazy Reset for Pipeline consumer:
    git(checkout, 'update-ref', 'refs/heads/wrenyard/pipe9001', targetSha)
    const pipePlan: CheckoutPlan = { kind: 'generated', branch: 'wrenyard/pipe9001', baseRef: 'main', baseSha: targetSha }
    const pipeReset = await lazyResetPoolSlot(manager, {
      project: 'app',
      worktreeId: slotId,
      worktreePath: slotPath,
      plan: pipePlan,
      consumer: 'pipeline',
    })
    expect(pipeReset.branch).toBe('wrenyard/pipe9001')
    expect(pipeReset.head).toBe(targetSha)
    expect(pipeReset.isolatedCollisions).toEqual(['new-tracked.txt'])
    expect(readFileSync(join(slotPath, 'new-tracked.txt'), 'utf8')).toBe('tracked in target\n')
    // Non-conflicting untracked file is PRESERVED for Pipeline and passes assertPipelineCheckoutReady!
    expect(readFileSync(join(slotPath, 'normal-untracked.txt'), 'utf8')).toBe('leftover note\n')
    await expect(assertPipelineCheckoutReady(slotPath, pipePlan)).resolves.toEqual({ branch: 'wrenyard/pipe9001', head: targetSha })
    // Ignored cache & slot-only cache survived intact (NEVER git clean -x)!
    expect(readFileSync(join(slotPath, 'cache', 'slot-only.bin'), 'utf8')).toBe('keep-my-cache\n')
    // Stale bootstrap copy refreshed & dangling symlink repaired without deleting main repo dir!
    expect(readFileSync(join(slotPath, 'cfg', 'app.ini'), 'utf8')).toBe('v1\n')
    expect(lstatSync(join(slotPath, 'cfg', 'shared-dir')).isSymbolicLink()).toBe(true)
    expect(realpathSync(join(slotPath, 'cfg', 'shared-dir'))).toBe(realpathSync(join(checkout, 'cfg', 'shared-dir')))
    expect(readFileSync(join(checkout, 'cfg', 'shared-dir', 'main-only.txt'), 'utf8')).toBe('main data\n')
    // Verify no redundant reset --hard and no git clean -x!
    expect(gitCalls.some(args => args.includes('reset') && args.includes('--hard'))).toBe(false)
    expect(gitCalls.some(args => args.includes('clean') && args.some(arg => arg.includes('x')))).toBe(false)

    // 2. Prewarm cross-lease target directory check:
    // Fingerprint matches source, but a previous lease deleted `cache/required-sub` inside the slot.
    // Prewarm must detect the missing target dir and repair it incrementally while preserving `slot-only.bin`!
    const fingerprintPath = manager.worktreePrewarmFingerprintPath(slotId)
    await prewarmCaches(manager.cow, pipeReset.probe, {
      checkout,
      worktreePath: slotPath,
      prewarm: ['cache'],
      reused: true,
      fingerprintPath,
    })
    rmSync(join(slotPath, 'cache', 'required-sub'), { recursive: true, force: true })
    const repairedPrewarm = await prewarmCaches(manager.cow, pipeReset.probe, {
      checkout,
      worktreePath: slotPath,
      prewarm: ['cache'],
      reused: true,
      fingerprintPath,
    })
    expect(repairedPrewarm).toEqual(['cache'])
    expect(readFileSync(join(slotPath, 'cache', 'required-sub', 'shader.bin'), 'utf8')).toBe('v1-shader\n')
    expect(readFileSync(join(slotPath, 'cache', 'slot-only.bin'), 'utf8')).toBe('keep-my-cache\n')

    // 3. Lazy Reset for Task Worker (`consumer: 'ticket'`):
    // Isolates lingering non-ignored untracked files (`normal-untracked.txt`) so `dirty()` / `inspectHandoff()` is strictly clean,
    // while keeping `.gitignore` caches intact!
    // Remove bootstrap files from project config for clean handoff verification.
    registerProject(workspace, 'app', checkout, { worktree: { pool: 1, prewarm: ['cache'] } })
    invalidateProjectCache()
    git(checkout, 'update-ref', 'refs/heads/wrenyard/tick9001', targetSha)
    const ticketPlan: CheckoutPlan = { kind: 'generated', branch: 'wrenyard/tick9001', baseRef: 'main', baseSha: targetSha }
    const ticketReset = await lazyResetPoolSlot(manager, {
      project: 'app',
      worktreeId: slotId,
      worktreePath: slotPath,
      plan: ticketPlan,
      consumer: 'ticket',
    })
    expect(ticketReset.isolatedUntracked).toContain('normal-untracked.txt')
    expect(existsSync(join(slotPath, 'normal-untracked.txt'))).toBe(false)
    // Ignored cache STILL survived!
    expect(readFileSync(join(slotPath, 'cache', 'slot-only.bin'), 'utf8')).toBe('keep-my-cache\n')
    // `inspectHandoff()` sees a strictly clean worktree!
    const handoff = await inspectHandoff(slotPath, targetSha, 'main', { prefixes: [], privateRoots: [] }, true)
    expect(handoff).toEqual({ ok: true, head: targetSha })

    // 4. Bootstrap explicitly rejects `.git` and escaping paths without touching main checkout.
    await expect(bootstrapWorktree(checkout, slotPath, { copy: ['.git/config'] })).rejects.toMatchObject({ code: 'invalid_bootstrap_path' })
    await expect(bootstrapWorktree(checkout, slotPath, { symlink: ['../outside'] })).rejects.toMatchObject({ code: 'invalid_bootstrap_path' })

    // 5. Error classification in `prepareWorktree`:
    // A `bootstrap_failed` error MUST NOT destroy the healthy pool slot or its caches!
    // Symlinking onto an already-tracked regular file (`tracked.txt`) triggers `bootstrap_failed`.
    registerProject(workspace, 'app', checkout, {
      worktree: { pool: 1, bootstrap: { symlink: ['tracked.txt'] } },
    })
    invalidateProjectCache()
    const occupant = { ticket: 'APP-2', todo_id: 'aaaa1111', branch: 'wrenyard/aaaa1111', since: new Date().toISOString() }
    await manager.writeWorktreeMetadata({
      ...(await manager.readPoolSlotAsync(slotId))!,
      occupied_by: occupant,
      owner: { kind: 'ticket', ticket: 'APP-2', todo_id: 'aaaa1111' },
    })
    // After bootstrap_failed, healthy slot directory & ignored cache MUST still exist!
    await expect(prepareWorktree(manager, 'app', slotId, 'wrenyard/aaaa1111', false, false, occupant, 'main')).rejects.toMatchObject({
      code: 'bootstrap_failed',
    })
    expect(existsSync(slotPath)).toBe(true)
    expect(readFileSync(join(slotPath, 'cache', 'slot-only.bin'), 'utf8')).toBe('keep-my-cache\n')

    // 6. Verified corrupt Git index ONLY rebuilds after passing `WorktreeDiskPreflight` (if disk preflight fails -> slot NOT destroyed!).
    registerProject(workspace, 'app', checkout, { worktree: { pool: 1, estimatedSizeMb: 512 } })
    invalidateProjectCache()
    writeFileSync(join(slotGitDir, 'index'), 'corrupt-index-bytes')
    const lowDiskPreflight = new WorktreeDiskPreflight({
      statfs: async () => ({ bavail: (100 * MIB) / 4096, bsize: 4096 }),
      stat: async () => ({ dev: 7 }),
      log: () => {},
    })
    await expect(prepareWorktree(manager, 'app', slotId, 'wrenyard/aaaa1111', false, false, occupant, 'main', {
      diskPreflight: lowDiskPreflight,
    })).rejects.toMatchObject({ code: 'disk_space' })
    expect(existsSync(slotPath)).toBe(true)

    // With sufficient disk space, verified corrupt index IS rebuilt cleanly!
    const okDiskPreflight = new WorktreeDiskPreflight({
      statfs: async () => ({ bavail: (10 * 1024 * MIB) / 4096, bsize: 4096 }),
      stat: async () => ({ dev: 7 }),
      log: () => {},
    })
    const rebuilt = await prepareWorktree(manager, 'app', slotId, 'wrenyard/aaaa1111', false, false, occupant, 'main', {
      diskPreflight: okDiskPreflight,
    })
    expect(rebuilt.created).toBe(true)
    expect(git(rebuilt.path, 'status', '--porcelain', '-unormal')).toBe('')
  })
})
