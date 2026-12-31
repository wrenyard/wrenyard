import { randomUUID } from 'node:crypto'
import { access, lstat } from 'node:fs/promises'
import { matchesWorktreePath, nativeRealpathAsync, sameResolvedPath } from '../../config/worktree-roots.mts'
import { WorktreeDiskPreflight } from '../router/worktree-disk-preflight.mts'
import { TicketBoard } from '../ticket/store.mts'
import { TicketError } from '../ticket/types.mts'
import { gitOperationInProgressAsync } from '../vcs/worktree-state.mts'
import { FileMutationQueue } from '../workspace/file-io.mts'
import { branchOccupancyRegistry, type BranchOccupancyRegistry } from './branch-occupancy.mts'
import {
  assertBranchOwnershipMatchesPlan,
  isPoolSlotOccupied,
  isPoolSlotQuarantined,
  MANAGED_BRANCH_PREFIX,
  poolParkingBranch,
  validateGeneratedBranchName,
  validateLocalBranchForCheckout,
  type BranchOwnership,
  type CheckoutPlan,
  type LegacyPoolOccupant,
  type PersistedPoolSlot,
  type PersistedWorktreeMetadata,
  type WorktreeLease,
  type WorktreeLeasePhase,
  type WorktreeOwner,
  type WorktreeQuarantineRecord,
} from './checkout-plan.mts'
import { discoverProjectsAsync } from './loader.mts'
import { localBranchAsync } from './local-branch.mts'
import { ProjectConfigError, ProjectManager, WORKTREE_ID_RE, type PoolSlot, type WorktreeCreateResult, type WorktreeMetadata } from './manager.mts'
import { removeWorkerTemp } from './worker-temp.mts'
import {
  canonicalGitCommonDir,
  deleteEphemeralBranch,
  parkPoolSlot,
  planWorktreeCheckout,
  prepareCheckoutWorktree,
} from './worktree-checkout.mts'
import { classifyWorktreeError, verifySlotUnrecoverableCorruption } from './worktree-errors.mts'
import { abortControlledSequencer, cleanupManagedTempPaths } from './worktree-lazy-reset.mts'

export const DEFAULT_WORKTREE_WAIT_TIMEOUT_MS = 10 * 60_000

export interface WorktreeLeaseCoordinatorOptions {
  manager: ProjectManager
  diskPreflight?: WorktreeDiskPreflight
  occupancy?: BranchOccupancyRegistry
  readMinFreeDiskMb?: () => number | undefined
  /** Optional override for checking whether a worktree ID is currently bound on TicketBoard. */
  listBoundWorktreeIds?: () => Promise<ReadonlySet<string>>
  /** Invoked when a pool slot becomes idle with no waiting Pipeline waiter. */
  onSlotAvailable?: (project: string, worktreeId: string) => void
  /** Returns true when Daemon is draining/stopping/switching; refuses new grants and wakes waiters. */
  isDraining?: () => boolean
  /** When true, `isRecoveryComplete()` starts false until the Recovery Barrier completes. */
  requireRecoveryBarrier?: boolean
  defaultWaitTimeoutMs?: number
  now?: () => number
  log?: (level: 'info' | 'warn', message: string, meta?: unknown) => void
}

export interface LeaseCasToken {
  readonly lease_id: string
  readonly generation: number
}

export type LeaseCasResult<T = WorktreeLease> =
  | { readonly applied: true; readonly lease: T }
  | { readonly applied: false; readonly reason: 'cas_mismatch' | 'not_found' }

export interface AcquirePipelineWorktreeInput {
  project: string
  runId: string
  pipelineId: string
  plan: CheckoutPlan
  branchOwnership: BranchOwnership
  managedTempPaths?: string[]
  waitTimeoutMs?: number
  signal?: AbortSignal
}

export interface AcquiredPipelineWorktree {
  readonly worktreeId: string
  readonly path: string
  readonly pooled: boolean
  readonly reused: boolean
  readonly lease: WorktreeLease
  readonly waitDurationMs: number
  /** Must be invoked once new worktree creation finishes or fails (undefined when reusing an existing slot). */
  readonly releaseDiskReservation?: () => void
}

export interface AcquireTicketPoolSlotInput {
  project: string
  ticketKey: string
  todoId: string
  branch: string
  baseSha?: string
  boundWorktreeId?: string
  targetWorktreeId?: string
  poolLimit?: number
  registrations?: Awaited<ReturnType<ProjectManager['registeredWorktrees']>>
  boundWorktreeIds: ReadonlySet<string>
  allocateWorktreeId: () => Promise<string>
}

export type AcquireTicketPoolSlotResult =
  | {
      readonly status: 'acquired'
      readonly worktreeId: string
      readonly path: string
      readonly reused: boolean
      readonly lease: WorktreeLease
      readonly slot?: PoolSlot
      readonly retireSlot?: PoolSlot
    }
  | { readonly status: 'deferred_to_pipeline' }
  | { readonly status: 'pool_full' }
  | { readonly status: 'slot_unavailable'; readonly reason: string }

export interface ReleasePipelineWorktreeInput {
  project: string
  worktreeId: string
  lease: WorktreeLease
  expectedHead?: string
  destroySlot?: boolean
  signal?: AbortSignal
}

export interface ReleasePipelineWorktreeResult {
  readonly applied: boolean
  readonly reason?: 'cas_mismatch' | 'not_found'
  readonly pooled: boolean
  readonly destroyed: boolean
  readonly quarantined: boolean
  readonly parkingBranch?: string
  readonly branchDeleted: boolean
  readonly retainedBranch: string | null
  readonly handedToPipelineRunId?: string
  readonly warning?: string
  readonly cleanupError?: string
}

export interface CreateCliWorktreeInput {
  project: string
  ref?: string
  branch?: string
  worktreeId?: string
  startRef?: string
  signal?: AbortSignal
}

export interface CoordinatorProjectMetrics {
  readonly activeWaiters: number
  readonly totalWaitCount: number
  readonly totalWaitDurationMs: number
  readonly lastWaitDurationMs: number
  readonly consecutivePipelineGrants: number
  readonly totalPipelineGrants: number
  readonly totalTicketGrants: number
  readonly totalWaitTimeouts: number
  readonly totalWaitCancellations: number
}

interface MutableProjectMetrics {
  totalWaitCount: number
  totalWaitDurationMs: number
  lastWaitDurationMs: number
  consecutivePipelineGrants: number
  totalPipelineGrants: number
  totalTicketGrants: number
  totalWaitTimeouts: number
  totalWaitCancellations: number
}

interface PipelineWaiter {
  readonly id: string
  readonly project: string
  readonly owner: Extract<WorktreeOwner, { kind: 'pipeline' }>
  readonly plan: CheckoutPlan
  readonly branchOwnership: BranchOwnership
  readonly managedTempPaths?: string[]
  readonly enqueuedAt: number
  readonly signal?: AbortSignal
  state: 'pending' | 'granted' | 'cancelled' | 'timed_out'
  grantedWorktreeId?: string
  grantedLease?: WorktreeLease
  timer?: ReturnType<typeof setTimeout>
  onAbort?: () => void
  resolve: (result: AcquiredPipelineWorktree) => void
  reject: (error: unknown) => void
}

function emptyMetrics(): MutableProjectMetrics {
  return {
    totalWaitCount: 0,
    totalWaitDurationMs: 0,
    lastWaitDurationMs: 0,
    consecutivePipelineGrants: 0,
    totalPipelineGrants: 0,
    totalTicketGrants: 0,
    totalWaitTimeouts: 0,
    totalWaitCancellations: 0,
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function legacyOccupantForTicket(
  owner: WorktreeOwner,
  branch: string,
  since: string,
): LegacyPoolOccupant | null {
  if (owner.kind !== 'ticket' || !/^[0-9a-f]{8}$/u.test(owner.todo_id)) return null
  return { ticket: owner.ticket, todo_id: owner.todo_id, branch, since }
}

function matchesLeaseCas(
  metadata: WorktreeMetadata | PoolSlot | null | undefined,
  expected: LeaseCasToken,
): boolean {
  return metadata?.lease?.lease_id === expected.lease_id && metadata.lease.generation === expected.generation
}

const VALID_PLACEHOLDER_SHA = '0'.repeat(40)

function validateCliWorktreeId(value: string): string {
  const id = value.trim()
  if (!WORKTREE_ID_RE.test(id)) {
    throw new TicketError('invalid_worktree_id', 'worktree id must be 8 letters, numbers, underscores, or dashes')
  }
  return id
}

/**
 * Single shared worktree lease coordinator per workspace.
 *
 * - Owns all lease reservations, transitions, rollbacks, releases, quarantines,
 *   and controlled destruction via serialized critical sections with disk-read
 *   CAS (`lease_id` + `generation`) to eliminate ABA races.
 * - Shares one `WorktreeDiskPreflight` instance across Router, PipelineService,
 *   and CLI handlers.
 * - Enforces strict lock ordering: waiting for a pool slot NEVER holds
 *   `router.lock`, `board.lock`, delivery lock, `projectPrepareQueue`, worker
 *   execution budget, or disk preflight reservations, and NEVER nests
 *   `withWorktreeLock`.
 * - Enforces atomic scheduling priority:
 *   `existing bound lease > waiting Pipeline > new todo`.
 */
export class WorktreeLeaseCoordinator {
  readonly manager: ProjectManager
  readonly diskPreflight: WorktreeDiskPreflight
  readonly occupancy: BranchOccupancyRegistry

  private readonly readMinFreeDiskMb: () => number | undefined
  private readonly listBoundWorktreeIdsFn: () => Promise<ReadonlySet<string>>
  private readonly onSlotAvailable?: (project: string, worktreeId: string) => void
  private readonly isDraining: () => boolean
  private readonly defaultWaitTimeoutMs: number
  private readonly now: () => number
  private readonly log: (level: 'info' | 'warn', message: string, meta?: unknown) => void

  private readonly criticalSections = new FileMutationQueue()
  private readonly generationFloor = new Map<string, number>()
  private readonly pipelineWaiters = new Map<string, PipelineWaiter[]>()
  private readonly metricsByProject = new Map<string, MutableProjectMetrics>()
  private readonly inFlightCliCreations = new Set<string>()

  private recoveryCompleted: boolean

  constructor(options: WorktreeLeaseCoordinatorOptions) {
    this.manager = options.manager
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? ((level, message, meta) => console[level](message, meta))
    this.diskPreflight = options.diskPreflight ?? new WorktreeDiskPreflight({ now: this.now, log: this.log })
    this.occupancy = options.occupancy ?? branchOccupancyRegistry
    this.readMinFreeDiskMb = options.readMinFreeDiskMb ?? (() => undefined)
    this.listBoundWorktreeIdsFn = options.listBoundWorktreeIds ?? (async () => {
      try {
        return await TicketBoard.readLatest(
          this.manager.workspaceRoot,
          board => new Set(board.list().flatMap(ticket => (ticket.meta?.worktree_id ? [ticket.meta.worktree_id] : []))),
        )
      } catch {
        return new Set<string>()
      }
    })
    this.onSlotAvailable = options.onSlotAvailable
    this.isDraining = options.isDraining ?? (() => false)
    this.defaultWaitTimeoutMs = options.defaultWaitTimeoutMs ?? DEFAULT_WORKTREE_WAIT_TIMEOUT_MS
    this.recoveryCompleted = options.requireRecoveryBarrier ? false : true
  }

  isRecoveryComplete(): boolean {
    return this.recoveryCompleted
  }

  markRecoveryComplete(): void {
    this.recoveryCompleted = true
  }

  resetRecoveryBarrier(): void {
    this.recoveryCompleted = false
  }

  private getOrCreateMetrics(project: string): MutableProjectMetrics {
    let entry = this.metricsByProject.get(project)
    if (!entry) {
      entry = emptyMetrics()
      this.metricsByProject.set(project, entry)
    }
    return entry
  }

  getMetrics(project: string): CoordinatorProjectMetrics {
    const entry = this.metricsByProject.get(project) ?? emptyMetrics()
    const activeWaiters = (this.pipelineWaiters.get(project) ?? []).filter(waiter => waiter.state === 'pending').length
    return {
      activeWaiters,
      ...entry,
    }
  }

  hasWaitingPipeline(project: string): boolean {
    const waiters = this.pipelineWaiters.get(project)
    if (!waiters?.length) return false
    return waiters.some(waiter => waiter.state === 'pending' && !waiter.signal?.aborted)
  }

  /**
   * Cancel all currently queued Pipeline waiters (e.g., on Daemon drain/shutdown
   * or workspace switch). Does not preempt running leases.
   */
  cancelAllWaiters(reason = 'Coordinator is draining.'): void {
    for (const [project, queue] of [...this.pipelineWaiters.entries()]) {
      for (const waiter of [...queue]) {
        this.settleWaiterFailure(waiter, 'cancelled', new TicketError('cancelled', reason))
      }
      if ((this.pipelineWaiters.get(project)?.length ?? 0) === 0) {
        this.pipelineWaiters.delete(project)
      }
    }
  }

  /**
   * Return the set of pipeline `run_id` values currently referenced by any
   * persisted worktree metadata (active, unrecovered, or quarantined), so
   * 7-day retention cleanup never deletes run records still tied to a lease.
   */
  async protectedPipelineRunIds(): Promise<Set<string>> {
    const protectedIds = new Set<string>()
    const records = await this.manager.listWorktreeMetadataAsync()
    for (const record of records) {
      if (record.lease?.owner.kind === 'pipeline') {
        protectedIds.add(record.lease.owner.run_id)
      } else if (record.owner?.kind === 'pipeline') {
        protectedIds.add(record.owner.run_id)
      }
    }
    return protectedIds
  }

  private runCritical<T>(project: string, action: () => Promise<T>): Promise<T> {
    return this.criticalSections.run(`${this.manager.workspaceRoot}\0${project}`, action)
  }

  private nextGeneration(worktreeId: string, metadata?: WorktreeMetadata | PoolSlot | null): number {
    const floor = Math.max(
      metadata?.generation ?? 0,
      metadata?.lease?.generation ?? 0,
      this.generationFloor.get(worktreeId) ?? 0,
    )
    const next = floor + 1
    this.generationFloor.set(worktreeId, next)
    return next
  }

  private buildLease(input: {
    worktreeId: string
    previous?: WorktreeMetadata | PoolSlot | null
    owner: WorktreeOwner
    branch: string
    branchOwnership: BranchOwnership
    baseSha: string
    phase: WorktreeLeasePhase
    managedTempPaths?: string[]
  }): WorktreeLease {
    const generation = this.nextGeneration(input.worktreeId, input.previous)
    return {
      lease_id: randomUUID(),
      generation,
      owner: input.owner,
      branch: input.branch,
      branch_ownership: input.branchOwnership,
      base_sha: input.baseSha,
      phase: input.phase,
      ...(input.managedTempPaths?.length ? { managed_temp_paths: [...input.managedTempPaths] } : {}),
      since: new Date(this.now()).toISOString(),
    }
  }

  private async allocateFreshWorktreeId(project: string, checkout?: string, signal?: AbortSignal): Promise<string> {
    return this.manager.allocateUniqueWorktreeId(project, checkout, signal)
  }

  /**
   * Transition an existing lease in-place using disk-read CAS (`lease_id` + `generation`).
   * Stale/late callers become safe no-ops and never overwrite a newer lease.
   */
  async transitionLease(
    project: string,
    worktreeId: string,
    expected: LeaseCasToken,
    patch: Partial<Pick<WorktreeLease, 'phase' | 'pid' | 'pgid' | 'base_sha' | 'branch' | 'managed_temp_paths'>>,
  ): Promise<LeaseCasResult> {
    return this.runCritical(project, async () => {
      const current = await this.manager.readWorktreeMetadataAsync(worktreeId)
      if (!current) return { applied: false, reason: 'not_found' }
      if (!matchesLeaseCas(current, expected)) return { applied: false, reason: 'cas_mismatch' }
      const previousLease = current.lease!
      const nextGeneration = this.nextGeneration(worktreeId, current)
      const nextLease: WorktreeLease = {
        ...previousLease,
        ...patch,
        generation: nextGeneration,
      }
      if (current.pooled) {
        const nextOccupied = nextLease.owner.kind === 'ticket'
          ? legacyOccupantForTicket(nextLease.owner, nextLease.branch, nextLease.since)
          : null
        await this.manager.writeWorktreeMetadata({
          ...current,
          generation: nextGeneration,
          occupied_by: nextOccupied,
          owner: nextLease.owner,
          lease: nextLease,
        })
      } else {
        await this.manager.writeWorktreeMetadata({
          ...current,
          generation: nextGeneration,
          owner: nextLease.owner,
          lease: nextLease,
        })
      }
      return { applied: true, lease: nextLease }
    })
  }

  /**
   * Mark a worktree/slot as `quarantined` without deleting its directory.
   * When `expected` is provided, verifies CAS so a stale caller cannot quarantine
   * a slot already owned by a newer lease.
   */
  async quarantineSlot(
    project: string,
    worktreeId: string,
    reason: string,
    options: { expected?: LeaseCasToken; detail?: string } = {},
  ): Promise<{ applied: boolean; reason?: 'cas_mismatch' | 'not_found'; quarantine?: WorktreeQuarantineRecord }> {
    return this.runCritical(project, async () => {
      const current = await this.manager.readWorktreeMetadataAsync(worktreeId)
      if (!current) return { applied: false, reason: 'not_found' }
      if (options.expected && !matchesLeaseCas(current, options.expected)) {
        return { applied: false, reason: 'cas_mismatch' }
      }
      if (current.lease) {
        this.occupancy.releaseByLeaseId(current.lease.lease_id)
      }
      const nextGeneration = this.nextGeneration(worktreeId, current)
      const quarantine: WorktreeQuarantineRecord = {
        reason,
        since: new Date(this.now()).toISOString(),
        ...(options.detail ? { detail: options.detail } : {}),
      }
      const nextLease = current.lease
        ? { ...current.lease, generation: nextGeneration, phase: 'quarantined' as const }
        : current.lease
      await this.manager.writeWorktreeMetadata({
        ...current,
        generation: nextGeneration,
        ...(nextLease !== undefined ? { lease: nextLease } : {}),
        quarantined: quarantine,
      })
      this.log('warn', `Quarantined worktree '${worktreeId}' for project '${project}'`, quarantine)
      return { applied: true, quarantine }
    })
  }

  /**
   * CAS-verified rollback of a reserved/unstarted lease (e.g. failed preparation,
   * failed board claim, or cancel-vs-grant concurrency race).
   * - Stale `lease_id` / `generation` -> safe no-op.
   * - Non-pooled or uncreated pool slot (`created_at === null`) -> deletes reservation metadata.
   * - Existing pool slot -> clears lease and atomically hands off to next waiting Pipeline or idle.
   */
  async rollbackLease(
    project: string,
    worktreeId: string,
    expected: LeaseCasToken,
    options: { parkingBranch?: string; restoreSlot?: PoolSlot } = {},
  ): Promise<{ applied: boolean; reason?: 'cas_mismatch' | 'not_found'; handedToPipelineRunId?: string }> {
    const boundIds = await this.listBoundWorktreeIdsFn()
    let notifyIdle = false
    const outcome = await this.runCritical(project, async () => {
      const current = await this.manager.readWorktreeMetadataAsync(worktreeId)
      if (!current) return { applied: false, reason: 'not_found' as const }
      if (!matchesLeaseCas(current, expected)) return { applied: false, reason: 'cas_mismatch' as const }
      this.occupancy.releaseByLeaseId(expected.lease_id)
      // Advance in-memory generation floor so subsequent leases never reuse the rolled-back generation.
      this.generationFloor.set(worktreeId, Math.max(this.generationFloor.get(worktreeId) ?? 0, expected.generation))

      if (!current.pooled || current.created_at === null) {
        await this.manager.deleteWorktreeMetadata(worktreeId, project)
        return { applied: true }
      }

      if (isPoolSlotQuarantined(current)) {
        return { applied: true }
      }

      const parkingBranch = options.parkingBranch ?? current.parking_branch
      const handoff = await this.settleIdleOrGrantWaiterLocked(project, current, boundIds, parkingBranch, options.restoreSlot)
      notifyIdle = !handoff.handedToPipelineRunId
      return { applied: true, ...(handoff.handedToPipelineRunId ? { handedToPipelineRunId: handoff.handedToPipelineRunId } : {}) }
    })

    if (notifyIdle) {
      this.onSlotAvailable?.(project, worktreeId)
    }
    return outcome
  }

  /**
   * CAS-verified controlled destruction of a pool slot.
   * - For `reason === 'corrupt_rebuild'`: explicitly verifies unrecoverable Git
   *   corruption AND checks shared `WorktreeDiskPreflight` before ever destroying.
   * - Never calls `withWorktreeLock` inside the short metadata critical section.
   */
  async destroySlot(
    project: string,
    worktreeId: string,
    options: {
      expected?: LeaseCasToken
      reason: 'retire' | 'corrupt_rebuild'
      signal?: AbortSignal
    },
  ): Promise<{ destroyed: boolean; reason?: string; releaseDiskReservation?: () => void }> {
    const snapshot = await this.runCritical(project, async () => {
      const current = await this.manager.readWorktreeMetadataAsync(worktreeId)
      if (!current || !current.pooled) return { ok: false as const, reason: 'not_found' }
      if (options.expected && !matchesLeaseCas(current, options.expected)) {
        return { ok: false as const, reason: 'cas_mismatch' }
      }
      if (!options.expected && isPoolSlotOccupied(current)) {
        return { ok: false as const, reason: 'slot_occupied' }
      }
      return { ok: true as const, slot: current }
    })
    if (!snapshot.ok) return { destroyed: false, reason: snapshot.reason }

    const entry = await this.manager.assertWorktreeGitRoot(project, options.signal)
    let releaseDiskReservation: (() => void) | undefined

    if (options.reason === 'corrupt_rebuild') {
      const corruption = await verifySlotUnrecoverableCorruption(entry.path, snapshot.slot.path, options.signal)
      if (!corruption.corrupt) {
        return { destroyed: false, reason: 'slot_healthy' }
      }
      const preflight = await this.diskPreflight.checkAndReserve({
        project,
        worktreeRoot: this.manager.worktreesRoot(project),
        configuredSizeMb: entry.worktreeEstimatedSizeMb,
        configuredMinFreeDiskMb: this.readMinFreeDiskMb(),
      })
      if (!preflight.allowed) {
        throw new TicketError(
          'disk_space',
          `Insufficient disk space to rebuild corrupted pool slot '${worktreeId}' (${preflight.availableBytes} < ${preflight.requiredBytes}).`,
        )
      }
      releaseDiskReservation = preflight.release
    }

    try {
      await this.manager.withWorktreeLock(project, options.signal, async () => {
        const latest = await this.manager.readPoolSlotAsync(worktreeId)
        if (!latest) return
        if (options.expected && !matchesLeaseCas(latest, options.expected)) {
          throw new TicketError('cas_mismatch', 'Pool slot lease changed before destruction.')
        }
        if (latest.lease) {
          this.occupancy.releaseByLeaseId(latest.lease.lease_id)
        }
        await this.manager.destroyPoolSlot(latest)
      })
      return { destroyed: true, ...(releaseDiskReservation ? { releaseDiskReservation } : {}) }
    } catch (error) {
      releaseDiskReservation?.()
      if (error instanceof TicketError && error.code === 'cas_mismatch') {
        return { destroyed: false, reason: 'cas_mismatch' }
      }
      throw error
    }
  }

  /**
   * Acquire a worktree lease for a Pipeline run:
   * - Invalid `worktree.pool` -> rejects with `invalid_worktree_pool` (never downgrades to non-pooled).
   * - Non-pooled project -> runs shared `WorktreeDiskPreflight`, reserves standalone non-pooled worktree.
   * - Pooled project -> reuses idle healthy slot, or creates new pool slot (after disk preflight) up to
   *   pool limit, or enters cancellable FIFO wait queue (never creating non-pooled fallback, never
   *   holding locks or disk reservations while waiting).
   */
  async acquirePipelineWorktree(input: AcquirePipelineWorktreeInput): Promise<AcquiredPipelineWorktree> {
    assertBranchOwnershipMatchesPlan(input.plan, input.branchOwnership)
    if (input.signal?.aborted) {
      throw new TicketError('cancelled', 'Pipeline worktree acquisition was cancelled.')
    }
    if (this.isDraining()) {
      throw new TicketError('cancelled', 'Daemon is draining and cannot acquire a pipeline worktree.')
    }

    const entry = await this.manager.assertWorktreeGitRoot(input.project, input.signal)
    if (entry.worktreePoolInvalid) {
      throw new ProjectConfigError(
        'invalid_worktree_pool',
        `Project '${input.project}' declares an invalid worktree.pool value; refusing to fall back to non-pooled mode.`,
      )
    }

    const owner: Extract<WorktreeOwner, { kind: 'pipeline' }> = {
      kind: 'pipeline',
      run_id: input.runId,
      pipeline_id: input.pipelineId,
    }
    const baseSha = input.plan.kind === 'generated' ? input.plan.baseSha : input.plan.expectedHead

    // Non-pooled project: standalone ephemeral pipeline worktree with shared disk preflight.
    if (entry.worktreePool === undefined) {
      const preflight = await this.diskPreflight.checkAndReserve({
        project: input.project,
        worktreeRoot: this.manager.worktreesRoot(input.project),
        configuredSizeMb: entry.worktreeEstimatedSizeMb,
        configuredMinFreeDiskMb: this.readMinFreeDiskMb(),
      })
      if (!preflight.allowed) {
        throw new TicketError(
          'disk_space',
          `Insufficient disk space to create pipeline worktree for '${input.project}' (${preflight.availableBytes} < ${preflight.requiredBytes}).`,
        )
      }
      try {
        return await this.runCritical(input.project, async () => {
          input.signal?.throwIfAborted()
          const worktreeId = await this.allocateFreshWorktreeId(input.project, entry.path, input.signal)
          const path = this.manager.worktreePath(worktreeId, input.project)
          const lease = this.buildLease({
            worktreeId,
            owner,
            branch: input.plan.branch,
            branchOwnership: input.branchOwnership,
            baseSha,
            phase: 'reserved',
            managedTempPaths: input.managedTempPaths,
          })
          await this.manager.writeWorktreeMetadata({
            id: worktreeId,
            project: input.project,
            path,
            generation: lease.generation,
            owner,
            lease,
            quarantined: null,
          })
          return {
            worktreeId,
            path,
            pooled: false,
            reused: false,
            lease,
            waitDurationMs: 0,
            releaseDiskReservation: preflight.release,
          }
        })
      } catch (error) {
        preflight.release()
        throw error
      }
    }

    // Pooled project: never fall back to non-pooled worktrees when full.
    const poolLimit = entry.worktreePool
    const [boundIds, registrations] = await Promise.all([
      this.listBoundWorktreeIdsFn(),
      this.manager.registeredWorktrees(entry.path, input.signal),
    ])

    const attempt = await this.runCritical(input.project, async () => {
      if (input.signal?.aborted || this.isDraining()) {
        throw new TicketError('cancelled', 'Pipeline worktree acquisition was cancelled.')
      }
      const slots = await this.manager.listPoolSlotsAsync(input.project)
      const idle = this.selectBestIdleSlot(slots, registrations, boundIds)
      if (idle) {
        const lease = this.buildLease({
          worktreeId: idle.id,
          previous: idle,
          owner,
          branch: input.plan.branch,
          branchOwnership: input.branchOwnership,
          baseSha,
          phase: 'reserved',
          managedTempPaths: input.managedTempPaths,
        })
        await this.manager.writeWorktreeMetadata({
          ...idle,
          generation: lease.generation,
          occupied_by: null,
          owner,
          lease,
          quarantined: null,
        })
        const metrics = this.getOrCreateMetrics(input.project)
        metrics.totalPipelineGrants += 1
        metrics.consecutivePipelineGrants += 1
        return {
          kind: 'acquired' as const,
          result: {
            worktreeId: idle.id,
            path: idle.path,
            pooled: true,
            reused: true,
            lease,
            waitDurationMs: 0,
          },
        }
      }
      if (slots.length < poolLimit) {
        return { kind: 'need_create' as const }
      }
      // Pool is full: enqueue waiter atomically inside critical section so no concurrent release is missed.
      return {
        kind: 'wait' as const,
        promise: this.enqueuePipelineWaiterLocked({
          project: input.project,
          owner,
          plan: input.plan,
          branchOwnership: input.branchOwnership,
          managedTempPaths: input.managedTempPaths,
          waitTimeoutMs: input.waitTimeoutMs ?? this.defaultWaitTimeoutMs,
          signal: input.signal,
        }),
      }
    })

    if (attempt.kind === 'acquired') return attempt.result

    if (attempt.kind === 'need_create') {
      const preflight = await this.diskPreflight.checkAndReserve({
        project: input.project,
        worktreeRoot: this.manager.worktreesRoot(input.project),
        configuredSizeMb: entry.worktreeEstimatedSizeMb,
        configuredMinFreeDiskMb: this.readMinFreeDiskMb(),
      })
      if (!preflight.allowed) {
        throw new TicketError(
          'disk_space',
          `Insufficient disk space to create pool slot for '${input.project}' (${preflight.availableBytes} < ${preflight.requiredBytes}).`,
        )
      }
      let handedOffDisk = false
      let waitPromise: Promise<AcquiredPipelineWorktree> | undefined
      try {
        const secondAttempt = await this.runCritical(input.project, async () => {
          if (input.signal?.aborted || this.isDraining()) {
            throw new TicketError('cancelled', 'Pipeline worktree acquisition was cancelled.')
          }
          const latestBound = await this.listBoundWorktreeIdsFn()
          const slots = await this.manager.listPoolSlotsAsync(input.project)
          const idle = this.selectBestIdleSlot(slots, registrations, latestBound)
          if (idle) {
            const lease = this.buildLease({
              worktreeId: idle.id,
              previous: idle,
              owner,
              branch: input.plan.branch,
              branchOwnership: input.branchOwnership,
              baseSha,
              phase: 'reserved',
              managedTempPaths: input.managedTempPaths,
            })
            await this.manager.writeWorktreeMetadata({
              ...idle,
              generation: lease.generation,
              occupied_by: null,
              owner,
              lease,
              quarantined: null,
            })
            const metrics = this.getOrCreateMetrics(input.project)
            metrics.totalPipelineGrants += 1
            metrics.consecutivePipelineGrants += 1
            return {
              kind: 'acquired' as const,
              result: {
                worktreeId: idle.id,
                path: idle.path,
                pooled: true,
                reused: true,
                lease,
                waitDurationMs: 0,
              },
            }
          }
          if (slots.length < poolLimit) {
            const worktreeId = await this.allocateFreshWorktreeId(input.project, entry.path, input.signal)
            const path = this.manager.worktreePath(worktreeId, input.project)
            const root = this.manager.managedWorktreeRoots().find(candidate => matchesWorktreePath(candidate, worktreeId, path))?.real
            const lease = this.buildLease({
              worktreeId,
              owner,
              branch: input.plan.branch,
              branchOwnership: input.branchOwnership,
              baseSha,
              phase: 'reserved',
              managedTempPaths: input.managedTempPaths,
            })
            await this.manager.writeWorktreeMetadata({
              id: worktreeId,
              project: input.project,
              path,
              root,
              pooled: true,
              created_at: null,
              occupied_by: null,
              generation: lease.generation,
              owner,
              lease,
              quarantined: null,
            })
            handedOffDisk = true
            const metrics = this.getOrCreateMetrics(input.project)
            metrics.totalPipelineGrants += 1
            metrics.consecutivePipelineGrants += 1
            return {
              kind: 'acquired' as const,
              result: {
                worktreeId,
                path,
                pooled: true,
                reused: false,
                lease,
                waitDurationMs: 0,
                releaseDiskReservation: preflight.release,
              },
            }
          }
          // Pool filled concurrently: release disk reservation immediately before waiting!
          return {
            kind: 'wait' as const,
            promise: this.enqueuePipelineWaiterLocked({
              project: input.project,
              owner,
              plan: input.plan,
              branchOwnership: input.branchOwnership,
              managedTempPaths: input.managedTempPaths,
              waitTimeoutMs: input.waitTimeoutMs ?? this.defaultWaitTimeoutMs,
              signal: input.signal,
            }),
          }
        })
        if (secondAttempt.kind === 'acquired') return secondAttempt.result
        waitPromise = secondAttempt.promise
      } finally {
        if (!handedOffDisk) preflight.release()
      }
      return this.awaitPipelineWaiterWithCancelGuard(input.project, waitPromise!, input.signal)
    }

    return this.awaitPipelineWaiterWithCancelGuard(input.project, attempt.promise, input.signal)
  }

  private async awaitPipelineWaiterWithCancelGuard(
    project: string,
    waitPromise: Promise<AcquiredPipelineWorktree>,
    signal?: AbortSignal,
  ): Promise<AcquiredPipelineWorktree> {
    const granted = await waitPromise
    // Guard against cancel-vs-grant concurrency race: if the caller was cancelled
    // right as the slot was granted, atomically return this exact lease via CAS!
    if (signal?.aborted || this.isDraining()) {
      await this.rollbackLease(project, granted.worktreeId, granted.lease).catch(() => {})
      throw new TicketError('cancelled', 'Pipeline worktree wait was cancelled concurrently with grant.')
    }
    return granted
  }

  private enqueuePipelineWaiterLocked(input: {
    project: string
    owner: Extract<WorktreeOwner, { kind: 'pipeline' }>
    plan: CheckoutPlan
    branchOwnership: BranchOwnership
    managedTempPaths?: string[]
    waitTimeoutMs: number
    signal?: AbortSignal
  }): Promise<AcquiredPipelineWorktree> {
    const metrics = this.getOrCreateMetrics(input.project)
    metrics.totalWaitCount += 1

    return new Promise<AcquiredPipelineWorktree>((resolve, reject) => {
      const waiter: PipelineWaiter = {
        id: randomUUID(),
        project: input.project,
        owner: input.owner,
        plan: input.plan,
        branchOwnership: input.branchOwnership,
        managedTempPaths: input.managedTempPaths,
        enqueuedAt: this.now(),
        signal: input.signal,
        state: 'pending',
        resolve,
        reject,
      }

      if (Number.isFinite(input.waitTimeoutMs) && input.waitTimeoutMs >= 0) {
        waiter.timer = setTimeout(() => {
          this.settleWaiterFailure(
            waiter,
            'timed_out',
            new TicketError(
              'worktree_wait_timeout',
              `Timed out waiting for a pool slot in project '${input.project}' after ${input.waitTimeoutMs}ms.`,
            ),
          )
        }, input.waitTimeoutMs)
        waiter.timer.unref?.()
      }

      if (input.signal) {
        const onAbort = () => {
          if (waiter.state === 'granted' && waiter.grantedWorktreeId && waiter.grantedLease) {
            // Concurrent cancel after grant won in the same tick: immediately rollback that exact lease.
            void this.rollbackLease(waiter.project, waiter.grantedWorktreeId, waiter.grantedLease).catch(() => {})
            return
          }
          this.settleWaiterFailure(
            waiter,
            'cancelled',
            new TicketError('cancelled', 'Pipeline worktree wait was cancelled.'),
          )
        }
        waiter.onAbort = onAbort
        if (input.signal.aborted) {
          onAbort()
          return
        }
        input.signal.addEventListener('abort', onAbort, { once: true })
      }

      let queue = this.pipelineWaiters.get(input.project)
      if (!queue) {
        queue = []
        this.pipelineWaiters.set(input.project, queue)
      }
      queue.push(waiter)
    })
  }

  private cleanupWaiterHandles(waiter: PipelineWaiter): void {
    if (waiter.timer !== undefined) {
      clearTimeout(waiter.timer)
      waiter.timer = undefined
    }
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort)
      waiter.onAbort = undefined
    }
    const queue = this.pipelineWaiters.get(waiter.project)
    if (queue) {
      const idx = queue.indexOf(waiter)
      if (idx >= 0) queue.splice(idx, 1)
      if (queue.length === 0) this.pipelineWaiters.delete(waiter.project)
    }
  }

  private settleWaiterFailure(
    waiter: PipelineWaiter,
    targetState: 'cancelled' | 'timed_out',
    error: Error,
  ): void {
    if (waiter.state !== 'pending') return
    waiter.state = targetState
    this.cleanupWaiterHandles(waiter)
    const metrics = this.getOrCreateMetrics(waiter.project)
    if (targetState === 'timed_out') metrics.totalWaitTimeouts += 1
    else metrics.totalWaitCancellations += 1
    waiter.reject(error)
  }

  /**
   * Dedicated release path for Pipeline worktrees (both pooled and non-pooled).
   * - Verifies CAS (`lease_id` + `generation`) before any mutation.
   * - Runs deterministic compensatory cleanup of `managed_temp_paths`; failure
   *   quarantines the slot and NEVER returns it to `idle`.
   * - Non-pooled: destroys managed worktree & deletes `pipeline_ephemeral` branch
   *   (never `external`, never routes through CLI `removeWorktree`).
   * - Pooled: parks slot onto `wrenyard/pool/<slotId>`, deletes `pipeline_ephemeral`
   *   branch (never `external`), and atomically hands the freed slot to the next
   *   waiting Pipeline waiter before notifying Router.
   */
  async releasePipelineWorktree(input: ReleasePipelineWorktreeInput): Promise<ReleasePipelineWorktreeResult> {
    const { project, worktreeId, lease, signal } = input

    const startRelease = await this.runCritical(project, async () => {
      const current = await this.manager.readWorktreeMetadataAsync(worktreeId)
      if (!current) return { ok: false as const, reason: 'not_found' as const }
      if (!matchesLeaseCas(current, lease)) return { ok: false as const, reason: 'cas_mismatch' as const }
      const nextGeneration = this.nextGeneration(worktreeId, current)
      const releasingLease: WorktreeLease = {
        ...current.lease!,
        generation: nextGeneration,
        phase: 'releasing',
      }
      await this.manager.writeWorktreeMetadata({
        ...current,
        generation: nextGeneration,
        lease: releasingLease,
      })
      return { ok: true as const, metadata: current, releasingLease }
    })

    if (!startRelease.ok) {
      return {
        applied: false,
        reason: startRelease.reason,
        pooled: false,
        destroyed: false,
        quarantined: false,
        branchDeleted: false,
        retainedBranch: null,
      }
    }

    const { metadata, releasingLease } = startRelease
    const entry = await this.manager.assertWorktreeGitRoot(project, signal)
    const checkout = entry.path
    const commonDir = await canonicalGitCommonDir(checkout, signal)

    // Non-pooled ephemeral Pipeline worktree: dedicated destroy + ephemeral branch delete.
    if (!metadata.pooled) {
      if (releasingLease.managed_temp_paths?.length) {
        const tempCleanup = await cleanupManagedTempPaths(metadata.path, releasingLease.managed_temp_paths)
        if (!tempCleanup.ok) {
          const detail = tempCleanup.failed.map(item => `${item.path} (${item.reason})`).join(', ')
          await this.quarantineSlot(project, worktreeId, 'temp_cleanup_failed', {
            expected: releasingLease,
            detail,
          })
          return {
            applied: true,
            pooled: false,
            destroyed: false,
            quarantined: true,
            branchDeleted: false,
            retainedBranch: releasingLease.branch,
            cleanupError: `Failed to clean managed temp paths: ${detail}`,
          }
        }
      }

      const outcome = await this.manager.withWorktreeLock(project, signal, async () => {
        const roots = await this.manager.managedWorktreeRootsAsync()
        const pathExistsOnDisk = await lstat(metadata.path).then(() => true, () => false)
        if (pathExistsOnDisk) {
          await this.manager.destroyManagedWorktree(checkout, worktreeId, metadata.path, roots)
        }
        await removeWorkerTemp(worktreeId, this.manager.stateRoot)
        await this.manager.deleteWorktreeMetadata(worktreeId, project)
        this.occupancy.release(commonDir, releasingLease.branch, releasingLease.lease_id)

        if (releasingLease.branch_ownership === 'pipeline_ephemeral') {
          const deleted = await deleteEphemeralBranch(checkout, releasingLease.branch, 'pipeline_ephemeral', {
            baseSha: releasingLease.base_sha,
            expectedSha: input.expectedHead,
            signal,
          })
          return {
            branchDeleted: deleted.deleted,
            retainedBranch: deleted.deleted ? null : releasingLease.branch,
            warning: deleted.warning,
          }
        }
        // External and non-ephemeral branches are NEVER deleted on pipeline release.
        return {
          branchDeleted: false,
          retainedBranch: releasingLease.branch,
          warning: undefined,
        }
      })

      return {
        applied: true,
        pooled: false,
        destroyed: true,
        quarantined: false,
        branchDeleted: outcome.branchDeleted,
        retainedBranch: outcome.retainedBranch,
        ...(outcome.warning ? { warning: outcome.warning } : {}),
      }
    }

    // Pooled Pipeline worktree: clean temp paths -> park on wrenyard/pool/<slotId> -> delete ephemeral branch -> atomic waiter grant or idle.
    let slotPath = metadata.path
    try {
      slotPath = (await this.manager.resolvePoolCheckout(metadata)).path
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      await this.quarantineSlot(project, worktreeId, 'pool_checkout_invalid', {
        expected: releasingLease,
        detail,
      })
      return {
        applied: true,
        pooled: true,
        destroyed: false,
        quarantined: true,
        branchDeleted: false,
        retainedBranch: releasingLease.branch,
        cleanupError: detail,
      }
    }

    if (releasingLease.managed_temp_paths?.length) {
      const tempCleanup = await cleanupManagedTempPaths(slotPath, releasingLease.managed_temp_paths)
      if (!tempCleanup.ok) {
        const detail = tempCleanup.failed.map(item => `${item.path} (${item.reason})`).join(', ')
        await this.quarantineSlot(project, worktreeId, 'temp_cleanup_failed', {
          expected: releasingLease,
          detail,
        })
        return {
          applied: true,
          pooled: true,
          destroyed: false,
          quarantined: true,
          branchDeleted: false,
          retainedBranch: releasingLease.branch,
          cleanupError: `Failed to clean managed temp paths: ${detail}`,
        }
      }
    }

    let parkingBranch: string
    let branchDeleted = false
    let retainedBranch: string | null = releasingLease.branch
    let warning: string | undefined
    let shouldDestroy = false

    try {
      const gitOutcome = await this.manager.withWorktreeLock(project, signal, async () => {
        if (releasingLease.branch_ownership === 'external' && await gitOperationInProgressAsync(slotPath)) {
          throw new TicketError(
            'branch_recovery_required',
            `Pool slot '${worktreeId}' holding external branch '${releasingLease.branch}' has an unfinished Git operation.`,
          )
        }
        if (releasingLease.branch_ownership !== 'external') {
          await abortControlledSequencer(slotPath, { preserveTicketSnapshot: false, signal })
        }
        const parked = await parkPoolSlot(this.manager, metadata, { checkout, signal })
        this.occupancy.release(commonDir, releasingLease.branch, releasingLease.lease_id)

        let deleted = false
        let retained: string | null = releasingLease.branch
        let warn: string | undefined
        if (releasingLease.branch_ownership === 'pipeline_ephemeral') {
          const del = await deleteEphemeralBranch(checkout, releasingLease.branch, 'pipeline_ephemeral', {
            baseSha: releasingLease.base_sha,
            expectedSha: input.expectedHead,
            signal,
          })
          deleted = del.deleted
          retained = del.deleted ? null : releasingLease.branch
          warn = del.warning
        }

        const retire = Boolean(input.destroySlot) || await this.manager.poolSlotShouldRetire(metadata)
        if (retire) {
          const latest = await this.manager.readPoolSlotAsync(worktreeId)
          if (latest && matchesLeaseCas(latest, releasingLease)) {
            await this.manager.destroyPoolSlot(latest)
          }
        }
        return {
          parkingBranch: parked.parkingBranch,
          branchDeleted: deleted,
          retainedBranch: retained,
          warning: warn,
          destroyed: retire,
        }
      })

      parkingBranch = gitOutcome.parkingBranch
      branchDeleted = gitOutcome.branchDeleted
      retainedBranch = gitOutcome.retainedBranch
      warning = gitOutcome.warning
      shouldDestroy = gitOutcome.destroyed
    } catch (error) {
      const classified = classifyWorktreeError(error)
      const detail = error instanceof Error ? error.message : String(error)
      await this.quarantineSlot(project, worktreeId, classified.code, {
        expected: releasingLease,
        detail,
      })
      return {
        applied: true,
        pooled: true,
        destroyed: false,
        quarantined: true,
        branchDeleted: false,
        retainedBranch: releasingLease.branch,
        cleanupError: detail,
      }
    }

    if (shouldDestroy) {
      return {
        applied: true,
        pooled: true,
        destroyed: true,
        quarantined: false,
        parkingBranch,
        branchDeleted,
        retainedBranch,
        ...(warning ? { warning } : {}),
      }
    }

    await removeWorkerTemp(worktreeId, this.manager.stateRoot)
    const boundIds = await this.listBoundWorktreeIdsFn()

    let notifyIdle = false
    const settled = await this.runCritical(project, async () => {
      const latest = await this.manager.readPoolSlotAsync(worktreeId)
      if (!latest || !matchesLeaseCas(latest, releasingLease)) {
        return { applied: false as const }
      }
      const handoff = await this.settleIdleOrGrantWaiterLocked(project, latest, boundIds, parkingBranch)
      notifyIdle = !handoff.handedToPipelineRunId
      return { applied: true as const, handedToPipelineRunId: handoff.handedToPipelineRunId }
    })

    if (notifyIdle) {
      this.onSlotAvailable?.(project, worktreeId)
    }

    return {
      applied: settled.applied,
      pooled: true,
      destroyed: false,
      quarantined: false,
      parkingBranch,
      branchDeleted,
      retainedBranch,
      ...(settled.applied && settled.handedToPipelineRunId ? { handedToPipelineRunId: settled.handedToPipelineRunId } : {}),
      ...(warning ? { warning } : {}),
    }
  }

  /**
   * Acquire or reserve a pool slot for a Ticket dispatch inside the coordinator's
   * serialized critical section.
   *
   * Priority order:
   * 1. Existing bound lease (`boundWorktreeId`) -> proceeds ahead of waiting Pipelines.
   * 2. Waiting Pipeline -> blocks new `todo` from taking idle slots or new pool capacity.
   * 3. New `todo` -> reserves idle slot or new pool slot capacity with CAS metadata.
   */
  async acquireTicketPoolSlot(input: AcquireTicketPoolSlotInput): Promise<AcquireTicketPoolSlotResult> {
    return this.runCritical(input.project, async () => {
      const owner: WorktreeOwner = { kind: 'ticket', ticket: input.ticketKey, todo_id: input.todoId }
      const baseSha = input.baseSha ?? VALID_PLACEHOLDER_SHA

      // Priority 1: existing bound ticket worktree continues without being preempted by Pipelines.
      if (input.boundWorktreeId) {
        const bound = await this.manager.readPoolSlotAsync(input.boundWorktreeId)
        if (!bound) {
          return { status: 'slot_unavailable', reason: 'bound_slot_missing' }
        }
        if (bound.project !== input.project) {
          return { status: 'slot_unavailable', reason: 'project_mismatch' }
        }
        if (isPoolSlotQuarantined(bound)) {
          return { status: 'slot_unavailable', reason: 'slot_quarantined' }
        }
        if (isPoolSlotOccupied(bound) && bound.occupied_by?.ticket !== input.ticketKey &&
            !(bound.owner?.kind === 'ticket' && bound.owner.ticket === input.ticketKey)) {
          return { status: 'slot_unavailable', reason: 'slot_occupied_by_other' }
        }
        if (bound.lease && bound.lease.owner.kind === 'ticket' && bound.lease.owner.ticket === input.ticketKey && bound.lease.owner.todo_id === input.todoId) {
          return {
            status: 'acquired',
            worktreeId: bound.id,
            path: bound.path,
            reused: true,
            lease: bound.lease,
            slot: bound,
          }
        }
        const lease = this.buildLease({
          worktreeId: bound.id,
          previous: bound,
          owner,
          branch: input.branch,
          branchOwnership: 'ticket_managed',
          baseSha,
          phase: 'reserved',
        })
        await this.manager.writeWorktreeMetadata({
          ...bound,
          generation: lease.generation,
          occupied_by: legacyOccupantForTicket(owner, input.branch, lease.since),
          owner,
          lease,
        })
        return {
          status: 'acquired',
          worktreeId: bound.id,
          path: bound.path,
          reused: true,
          lease,
          slot: bound,
        }
      }

      // Priority 2: waiting Pipeline takes strictly higher priority than new todo tickets.
      if (this.hasWaitingPipeline(input.project)) {
        return { status: 'deferred_to_pipeline' }
      }

      const limit = input.poolLimit
      const slots = limit ? await this.manager.listPoolSlotsAsync(input.project) : []
      const registrations = input.registrations ?? []
      const occupied = slots.filter(slot => isPoolSlotOccupied(slot) || isPoolSlotQuarantined(slot))
      const available = slots.filter(slot =>
        !isPoolSlotOccupied(slot)
        && !isPoolSlotQuarantined(slot)
        && !input.boundWorktreeIds.has(slot.id)
        && this.manager.poolSlotAvailable(slot, registrations),
      )
      const inCurrentRoot = available.filter(slot => this.manager.poolSlotInCurrentRoot(slot))
      const requested = input.targetWorktreeId
        ? inCurrentRoot.find(slot => slot.id === input.targetWorktreeId)
        : undefined
      const selected = requested
        ?? inCurrentRoot.sort((a, b) => (b.released_at ?? '').localeCompare(a.released_at ?? ''))[0]
      if (input.targetWorktreeId && slots.some(slot => slot.id === input.targetWorktreeId) && !requested) {
        return { status: 'slot_unavailable', reason: 'target_slot_unavailable' }
      }
      const retireSlot = !selected
        ? available.filter(slot => !inCurrentRoot.includes(slot)).sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''))[0]
        : undefined

      if (limit && (occupied.length >= limit || (!selected && occupied.length + available.length - (retireSlot ? 1 : 0) >= limit))) {
        return { status: 'pool_full' }
      }

      const worktreeId = selected ? selected.id : (input.targetWorktreeId ?? await input.allocateWorktreeId())
      const path = selected ? selected.path : this.manager.worktreePath(worktreeId, input.project)
      const root = selected
        ? selected.root
        : this.manager.managedWorktreeRoots().find(candidate => matchesWorktreePath(candidate, worktreeId, path))?.real
      const lease = this.buildLease({
        worktreeId,
        previous: selected,
        owner,
        branch: input.branch,
        branchOwnership: 'ticket_managed',
        baseSha,
        phase: 'reserved',
      })
      const occupant = legacyOccupantForTicket(owner, input.branch, lease.since)
      const nextSlot: PoolSlot = selected
        ? {
            ...selected,
            generation: lease.generation,
            occupied_by: occupant,
            owner,
            lease,
            quarantined: null,
          }
        : {
            id: worktreeId,
            project: input.project,
            path,
            root,
            pooled: true,
            created_at: null,
            occupied_by: occupant,
            generation: lease.generation,
            owner,
            lease,
            quarantined: null,
          }
      await this.manager.writeWorktreeMetadata(nextSlot)

      const metrics = this.getOrCreateMetrics(input.project)
      metrics.consecutivePipelineGrants = 0
      metrics.totalTicketGrants += 1

      return {
        status: 'acquired',
        worktreeId,
        path,
        reused: Boolean(selected),
        lease,
        slot: selected,
        ...(retireSlot ? { retireSlot } : {}),
      }
    })
  }

  /**
   * Called after a Ticket (or recovery) releases a pool slot to idle:
   * atomically grants the slot to the highest-priority waiting Pipeline waiter
   * if one exists and the slot is unbound/healthy, otherwise leaves it idle and
   * triggers `onSlotAvailable`.
   */
  async notifyPoolSlotReleased(
    project: string,
    worktreeId: string,
    options: { parkingBranch?: string } = {},
  ): Promise<{ handedToPipelineRunId?: string }> {
    const boundIds = await this.listBoundWorktreeIdsFn()
    let notifyIdle = false
    const outcome = await this.runCritical(project, async () => {
      const slot = await this.manager.readPoolSlotAsync(worktreeId)
      if (!slot || slot.project !== project) return {}
      if (isPoolSlotOccupied(slot) || isPoolSlotQuarantined(slot)) return {}
      if (boundIds.has(slot.id)) return {}
      const handoff = await this.settleIdleOrGrantWaiterLocked(project, slot, boundIds, options.parkingBranch ?? slot.parking_branch)
      notifyIdle = !handoff.handedToPipelineRunId
      return handoff
    })
    if (notifyIdle) {
      this.onSlotAvailable?.(project, worktreeId)
    }
    return outcome
  }

  /**
   * Create a standalone human-owned (`owner.kind = 'cli'`) worktree through the
   * shared `WorktreeDiskPreflight` instance without ever touching `worktree.pool`.
   *
   * Modes:
   * - Default (neither `ref` nor `branch`): generated `wrenyard/<id>` from `git.default_branch` (or `main`; fails if missing).
   * - `ref`: generated `wrenyard/<id>` from existing local branch `ref` without moving `ref`.
   * - `branch` (external local branch): attaches existing unoccupied local branch with `branch_ownership = 'external'`.
   * - `branch` starting with `wrenyard/` (legacy RPC compatibility path): creates/attaches managed `cli_managed` branch (never `external`).
   */
  async createCliWorktree(input: CreateCliWorktreeInput): Promise<WorktreeCreateResult> {
    if (input.ref !== undefined && input.branch !== undefined) {
      throw new TicketError('invalid_checkout_plan', 'Cannot specify both ref and branch.')
    }
    const entry = await this.manager.assertWorktreeGitRoot(input.project, input.signal)

    const id = input.worktreeId !== undefined
      ? validateCliWorktreeId(input.worktreeId)
      : await this.allocateFreshWorktreeId(entry.name, entry.path, input.signal)
    const creationKey = this.manager.worktreeMetadataPath(id)
    if (this.inFlightCliCreations.has(creationKey)) {
      throw new TicketError('worktree_mismatch', `Worktree '${id}' is already being created.`)
    }
    this.inFlightCliCreations.add(creationKey)

    try {
      const requestedBranch = input.branch
      const isLegacyManagedBranch = typeof requestedBranch === 'string' && requestedBranch.startsWith(MANAGED_BRANCH_PREFIX)

      if (isLegacyManagedBranch) {
        const managedBranch = validateGeneratedBranchName(requestedBranch)
        const existingManaged = await localBranchAsync(entry.path, managedBranch, input.signal, this.manager.gitBin)
        if (existingManaged?.worktree) {
          throw new TicketError('branch_in_use', `Branch '${managedBranch}' is already checked out in another worktree.`)
        }
        let startRef: string | undefined
        let baseSha = existingManaged?.head
        if (!existingManaged) {
          const baseRef = validateLocalBranchForCheckout(input.startRef ?? (entry.defaultBranch?.trim() || 'main'))
          const localBase = await localBranchAsync(entry.path, baseRef, input.signal, this.manager.gitBin)
          if (!localBase) {
            throw new TicketError('branch_not_found', `Local branch '${baseRef}' does not exist.`)
          }
          startRef = localBase.head
          baseSha = localBase.head
        }

        const preflight = await this.diskPreflight.checkAndReserve({
          project: entry.name,
          worktreeRoot: this.manager.worktreesRoot(entry.name),
          configuredSizeMb: entry.worktreeEstimatedSizeMb,
          configuredMinFreeDiskMb: this.readMinFreeDiskMb(),
        })
        if (!preflight.allowed) {
          throw new TicketError(
            'disk_space',
            `Insufficient disk space to create worktree for '${entry.name}' (${preflight.availableBytes} < ${preflight.requiredBytes}).`,
          )
        }
        try {
          const created = await this.manager.createWorktree(entry.name, managedBranch, {
            id,
            startRef,
            signal: input.signal,
          })
          await this.runCritical(entry.name, async () => {
            const current = await this.manager.readWorktreeMetadataAsync(created.worktree_id)
            if (!current || current.pooled) return
            const lease = this.buildLease({
              worktreeId: created.worktree_id,
              previous: current,
              owner: { kind: 'cli' },
              branch: created.branch,
              branchOwnership: 'cli_managed',
              baseSha: baseSha ?? VALID_PLACEHOLDER_SHA,
              phase: 'running',
            })
            await this.manager.writeWorktreeMetadata({
              ...current,
              generation: lease.generation,
              owner: { kind: 'cli' },
              lease,
              quarantined: null,
            })
          })
          return {
            ...created,
            branch_ownership: 'cli_managed',
          }
        } finally {
          preflight.release()
        }
      }

      const plan = input.branch !== undefined
        ? await planWorktreeCheckout(this.manager, entry.name, { mode: 'branch', branch: input.branch }, input.signal)
        : input.ref !== undefined
          ? await planWorktreeCheckout(this.manager, entry.name, { mode: 'ref', branch: `${MANAGED_BRANCH_PREFIX}${id}`, ref: input.ref }, input.signal)
          : await planWorktreeCheckout(this.manager, entry.name, { mode: 'default', branch: `${MANAGED_BRANCH_PREFIX}${id}` }, input.signal)

      const preflight = await this.diskPreflight.checkAndReserve({
        project: entry.name,
        worktreeRoot: this.manager.worktreesRoot(entry.name),
        configuredSizeMb: entry.worktreeEstimatedSizeMb,
        configuredMinFreeDiskMb: this.readMinFreeDiskMb(),
      })
      if (!preflight.allowed) {
        throw new TicketError(
          'disk_space',
          `Insufficient disk space to create worktree for '${entry.name}' (${preflight.availableBytes} < ${preflight.requiredBytes}).`,
        )
      }

      try {
        const branchOwnership: 'cli_managed' | 'external' = plan.kind === 'existing' ? 'external' : 'cli_managed'
        const baseSha = plan.kind === 'existing' ? plan.expectedHead : plan.baseSha
        const lease = this.buildLease({
          worktreeId: id,
          owner: { kind: 'cli' },
          branch: plan.branch,
          branchOwnership,
          baseSha,
          phase: 'running',
        })
        const prepared = await prepareCheckoutWorktree(this.manager, {
          project: entry.name,
          worktreeId: id,
          plan,
          lease,
          pooled: false,
          occupancy: this.occupancy,
          signal: input.signal,
        })
        return {
          project: entry.name,
          worktree_id: prepared.worktreeId,
          path: prepared.path,
          branch: prepared.branch,
          ...(plan.kind === 'generated' ? { ref: plan.baseRef } : {}),
          branch_ownership: branchOwnership,
          cow: prepared.cow ?? false,
          lfs_cow: prepared.lfsCow ?? false,
          prewarmed: prepared.prewarmed,
        }
      } finally {
        preflight.release()
      }
    } finally {
      this.inFlightCliCreations.delete(creationKey)
    }
  }

  /**
   * Select the most recently released healthy idle pool slot in the current root.
   */
  private selectBestIdleSlot(
    slots: readonly PoolSlot[],
    registrations: Awaited<ReturnType<ProjectManager['registeredWorktrees']>>,
    boundIds: ReadonlySet<string>,
  ): PoolSlot | undefined {
    return slots
      .filter(slot =>
        slot.created_at !== null
        && !isPoolSlotOccupied(slot)
        && !isPoolSlotQuarantined(slot)
        && !boundIds.has(slot.id)
        && this.manager.poolSlotAvailable(slot, registrations)
        && this.manager.poolSlotInCurrentRoot(slot),
      )
      .sort((a, b) => (b.released_at ?? '').localeCompare(a.released_at ?? ''))[0]
  }

  /**
   * Inside `runCritical(project)`: either atomically grant the freed healthy
   * slot to the next live Pipeline waiter, or persist it as `idle`.
   */
  private async settleIdleOrGrantWaiterLocked(
    project: string,
    slot: PoolSlot,
    boundIds: ReadonlySet<string>,
    parkingBranch?: string,
    restoreSlot?: PoolSlot,
  ): Promise<{ handedToPipelineRunId?: string }> {
    const canGrantToWaiter = !this.isDraining()
      && slot.created_at !== null
      && !boundIds.has(slot.id)
      && !isPoolSlotQuarantined(slot)
      && this.manager.poolSlotInCurrentRoot(slot)
      && await access(slot.path).then(() => true, () => false)

    if (canGrantToWaiter) {
      const queue = this.pipelineWaiters.get(project)
      while (queue && queue.length > 0) {
        const waiter = queue.shift()!
        if (queue.length === 0) this.pipelineWaiters.delete(project)
        if (waiter.state !== 'pending') continue
        if (waiter.signal?.aborted) {
          this.settleWaiterFailure(waiter, 'cancelled', new TicketError('cancelled', 'Pipeline worktree wait was cancelled.'))
          continue
        }
        const baseSha = waiter.plan.kind === 'generated' ? waiter.plan.baseSha : waiter.plan.expectedHead
        const lease = this.buildLease({
          worktreeId: slot.id,
          previous: slot,
          owner: waiter.owner,
          branch: waiter.plan.branch,
          branchOwnership: waiter.branchOwnership,
          baseSha,
          phase: 'reserved',
          managedTempPaths: waiter.managedTempPaths,
        })
        await this.manager.writeWorktreeMetadata({
          ...slot,
          generation: lease.generation,
          occupied_by: null,
          owner: waiter.owner,
          lease,
          quarantined: null,
          ...(parkingBranch ? { parking_branch: parkingBranch } : {}),
        })

        // Atomically transition waiter to granted before resolving its promise.
        waiter.state = 'granted'
        waiter.grantedWorktreeId = slot.id
        waiter.grantedLease = lease
        if (waiter.timer !== undefined) {
          clearTimeout(waiter.timer)
          waiter.timer = undefined
        }
        if (waiter.signal && waiter.onAbort) {
          waiter.signal.removeEventListener('abort', waiter.onAbort)
          waiter.onAbort = undefined
        }

        const waitDurationMs = Math.max(0, this.now() - waiter.enqueuedAt)
        const metrics = this.getOrCreateMetrics(project)
        metrics.lastWaitDurationMs = waitDurationMs
        metrics.totalWaitDurationMs += waitDurationMs
        metrics.totalPipelineGrants += 1
        metrics.consecutivePipelineGrants += 1

        waiter.resolve({
          worktreeId: slot.id,
          path: slot.path,
          pooled: true,
          reused: true,
          lease,
          waitDurationMs,
        })
        return { handedToPipelineRunId: waiter.owner.run_id }
      }
    }

    if (restoreSlot) {
      await this.manager.writeWorktreeMetadata(restoreSlot)
      return {}
    }

    const nextGeneration = this.nextGeneration(slot.id, slot)
    await this.manager.writeWorktreeMetadata({
      ...slot,
      generation: nextGeneration,
      occupied_by: null,
      owner: null,
      lease: null,
      quarantined: null,
      ...(parkingBranch ? { parking_branch: parkingBranch } : {}),
      released_at: new Date(this.now()).toISOString(),
    })
    return {}
  }

  /**
   * Validate whether a given project's config allows creating/acquiring pool slots
   * (used by callers before planning checkouts).
   */
  async assertValidPoolConfig(project: string): Promise<{ pooled: boolean; limit?: number }> {
    const projects = await discoverProjectsAsync(this.manager.workspaceRoot)
    const entry = this.manager.getProject(project, projects)
    if (entry.worktreePoolInvalid) {
      throw new ProjectConfigError(
        'invalid_worktree_pool',
        `Project '${project}' declares an invalid worktree.pool value; refusing to fall back to non-pooled mode.`,
      )
    }
    return entry.worktreePool !== undefined
      ? { pooled: true, limit: entry.worktreePool }
      : { pooled: false }
  }
}

export { isAbortError, poolParkingBranch, sameResolvedPath, nativeRealpathAsync }
