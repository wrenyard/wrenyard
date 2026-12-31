import { lstat, mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { nativeRealpathAsync, sameResolvedPath } from '../../config/worktree-roots.mts'
import { groupExists } from '../resources/budget-manager.mts'
import { removeWorkerTemp } from './worker-temp.mts'
import { TicketError } from '../ticket/types.mts'
import { runGit } from '../vcs/git.mts'
import { gitOperationInProgressAsync } from '../vcs/worktree-state.mts'
import { readOptionalText } from '../workspace/file-io.mts'
import { branchOccupancyRegistry, type BranchOccupancyRegistry } from './branch-occupancy.mts'
import {
  assertBranchOwnershipMatchesPlan,
  assertExternalBranchProtected,
  canDeleteBranchOnRollback,
  isPoolParkingBranch,
  MANAGED_BRANCH_PREFIX,
  parsePorcelainWorktrees,
  poolParkingBranch,
  validateExternalBranchName,
  validateGeneratedBranchName,
  validateLocalBranchForCheckout,
  type BranchOwnership,
  type CheckoutPlan,
  type DetailedRegisteredWorktree,
  type WorktreeLease,
} from './checkout-plan.mts'
import { GitCommandError } from './git-failure.mts'
import { localBranchAsync } from './local-branch.mts'
import { ProjectManager, type PoolOccupant, type PoolSlot, type WorktreeMetadata } from './manager.mts'
import { cowWorktreeAdd, finishCowCheckout, planCowCheckout, prewarmCaches, type CheckoutTarget, type CowCheckoutPlan } from './worktree-cow.mts'
import { bootstrapWorktree, resolveProjectAsync, retainWorktreeBranch } from './worktree-driver.mts'
import { abortControlledSequencer, cleanupManagedTempPaths, lazyResetPoolSlot } from './worktree-lazy-reset.mts'

export type CheckoutPlanRequest =
  | { mode: 'default'; branch: string }
  | { mode: 'ref'; branch: string; ref: string }
  | { mode: 'branch'; branch: string }

export interface ExternalBranchCheckOptions {
  leaseId?: string
  occupancy?: BranchOccupancyRegistry
  isProcessAlive?: (pid: number) => boolean
  signal?: AbortSignal
}

export interface PrepareCheckoutWorktreeInput {
  project: string
  worktreeId: string
  plan: CheckoutPlan
  lease: WorktreeLease
  pooled?: boolean
  occupancy?: BranchOccupancyRegistry
  isProcessAlive?: (pid: number) => boolean
  signal?: AbortSignal
}

export interface PreparedCheckoutWorktree {
  worktreeId: string
  path: string
  branch: string
  head: string
  commonDir: string
  pooled: boolean
  created: boolean
  recoveredSlots: string[]
  cow?: boolean
  lfsCow?: boolean
  prewarmed: string[]
}

export interface ReleaseCheckoutWorktreeInput {
  project: string
  worktreeId: string
  lease: WorktreeLease
  mergedBranch?: string
  expectedHead?: string
  destroySlot?: boolean
  occupancy?: BranchOccupancyRegistry
  signal?: AbortSignal
}

export interface ReleaseCheckoutWorktreeResult {
  worktreeId: string
  pooled: boolean
  destroyed: boolean
  parkingBranch?: string
  branchDeleted: boolean
  retainedBranch: string | null
  warning?: string
}

async function git(cwd: string, args: string[], signal?: AbortSignal, gitBin?: string): Promise<string> {
  const result = await runGit(cwd, args, { env: { ...process.env, LC_ALL: 'C' }, work: 'git', signal, ...(gitBin ? { gitBin } : {}) })
  signal?.throwIfAborted()
  if (result.code !== 0) throw new GitCommandError(args[0] ?? 'git', result.stderr)
  return result.stdout.trimEnd()
}

async function diskEntry(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    return undefined
  }
}

async function resolveGitDir(worktreePath: string): Promise<string | undefined> {
  const dotGit = join(worktreePath, '.git')
  const entry = await diskEntry(dotGit)
  if (!entry) return undefined
  if (entry.isDirectory()) return dotGit
  if (!entry.isFile()) return undefined
  const text = await readOptionalText(dotGit)
  const match = text?.match(/^gitdir:\s*(.+?)\s*$/m)
  return match?.[1] ? resolve(worktreePath, match[1]) : undefined
}

async function readRebasingLocalBranch(worktreePath: string): Promise<string | undefined> {
  const gitDir = await resolveGitDir(worktreePath)
  if (!gitDir) return undefined
  for (const state of ['rebase-merge', 'rebase-apply']) {
    const ref = (await readOptionalText(join(gitDir, state, 'head-name')))?.trim()
    if (ref?.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length)
  }
  return undefined
}

export async function canonicalGitCommonDir(path: string, signal?: AbortSignal, gitBin?: string): Promise<string> {
  const raw = await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir'], signal, gitBin)
  return nativeRealpathAsync(raw)
}

/**
 * Inspect all Git worktrees registered for a repository, including locked/detached/prunable
 * attributes and the original local branch of any worktree currently detached mid-rebase.
 */
export async function inspectRegisteredWorktrees(
  checkout: string,
  signal?: AbortSignal,
): Promise<DetailedRegisteredWorktree[]> {
  const stdout = await git(checkout, ['worktree', 'list', '--porcelain', '-z'], signal)
  const entries = parsePorcelainWorktrees(stdout)
  for (const entry of entries) {
    if (!entry.detached || entry.prunable) continue
    const rebasingBranch = await readRebasingLocalBranch(entry.path)
    if (rebasingBranch) entry.rebasingBranch = rebasingBranch
  }
  return entries
}

/**
 * Build a strongly-typed `CheckoutPlan` against a local Git repository (without
 * requiring any remote) while validating local branch names strictly against `refs/heads/`.
 */
export async function planWorktreeCheckout(
  manager: ProjectManager,
  project: string,
  request: CheckoutPlanRequest,
  signal?: AbortSignal,
): Promise<CheckoutPlan> {
  const entry = await manager.assertWorktreeGitRoot(project, signal)
  if (request.mode === 'branch') {
    const branch = validateExternalBranchName(request.branch)
    const local = await localBranchAsync(entry.path, branch, signal, manager.gitBin)
    if (!local) throw new TicketError('branch_not_found', `Local branch '${branch}' does not exist.`)
    return { kind: 'existing', branch, expectedHead: local.head }
  }
  const branch = validateGeneratedBranchName(request.branch)
  const baseRef = validateLocalBranchForCheckout(request.mode === 'ref' ? request.ref : (entry.defaultBranch ?? 'main'))
  const local = await localBranchAsync(entry.path, baseRef, signal, manager.gitBin)
  if (!local) throw new TicketError('branch_not_found', `Local branch '${baseRef}' does not exist.`)
  return { kind: 'generated', branch, baseRef, baseSha: local.head }
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  if (groupExists(pid)) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

function isLeaseProcessAlive(lease: WorktreeLease, isProcessAlive: (pid: number) => boolean): boolean {
  if (lease.pgid !== undefined && isProcessAlive(lease.pgid)) return true
  if (lease.pid !== undefined && isProcessAlive(lease.pid)) return true
  return false
}

/**
 * Switch a pool slot onto its dedicated parking branch `wrenyard/pool/<slotId>`
 * without detaching HEAD or mutating the previously checked-out branch pointer.
 */
export async function parkPoolSlot(
  manager: ProjectManager,
  slot: PoolSlot,
  options: { checkout?: string; signal?: AbortSignal } = {},
): Promise<{ parkingBranch: string; head: string }> {
  const checkout = options.checkout ?? (await resolveProjectAsync(manager.workspaceRoot, slot.project)).checkout
  const { path, branch: currentBranch } = await manager.resolvePoolCheckout(slot)
  const parkingBranch = poolParkingBranch(slot.id)
  const head = await git(path, ['rev-parse', 'HEAD'], options.signal)
  if (currentBranch === parkingBranch) {
    return { parkingBranch, head }
  }
  const existingParking = await localBranchAsync(checkout, parkingBranch, options.signal)
  if (existingParking?.worktree && !sameResolvedPath(existingParking.worktree, path)) {
    throw new TicketError('branch_recovery_required', `Parking branch '${parkingBranch}' is attached to another worktree.`)
  }
  // Only update the slot-owned parking ref; never touch the previously checked-out branch.
  await git(checkout, ['update-ref', `refs/heads/${parkingBranch}`, head], options.signal)
  await git(path, ['checkout', '--force', parkingBranch], options.signal)
  const switched = await git(path, ['branch', '--show-current'], options.signal)
  if (switched !== parkingBranch) {
    throw new TicketError('branch_recovery_required', `Could not switch pool slot '${slot.id}' to parking branch '${parkingBranch}'.`)
  }
  return { parkingBranch, head }
}

/**
 * Atomically delete a `pipeline_ephemeral` (or `pool_parking`) branch using
 * `git update-ref -d refs/heads/<branch> <expectedSha>` after verifying no
 * worktree is attached. External branches are unconditionally protected.
 */
export async function deleteEphemeralBranch(
  checkout: string,
  branch: string,
  ownership: BranchOwnership,
  options: { expectedSha?: string; baseSha?: string; signal?: AbortSignal } = {},
): Promise<{ deleted: boolean; warning?: string; reason?: string }> {
  assertExternalBranchProtected(ownership, 'delete')
  if (ownership !== 'pipeline_ephemeral' && ownership !== 'pool_parking') {
    return { deleted: false, reason: 'ownership_not_ephemeral' }
  }
  if (ownership === 'pipeline_ephemeral' && (!branch.startsWith(MANAGED_BRANCH_PREFIX) || isPoolParkingBranch(branch))) {
    throw new TicketError('worktree_mismatch', `Refusing to delete non-ephemeral branch '${branch}'.`)
  }
  if (ownership === 'pool_parking' && !isPoolParkingBranch(branch)) {
    throw new TicketError('worktree_mismatch', `Refusing to delete non-parking branch '${branch}'.`)
  }
  const local = await localBranchAsync(checkout, branch, options.signal)
  if (!local) return { deleted: false, reason: 'not_found' }
  if (local.worktree) return { deleted: false, reason: 'branch_in_use' }
  if (options.expectedSha && local.head !== options.expectedSha) {
    return {
      deleted: false,
      reason: 'sha_mismatch',
      warning: `Ephemeral branch '${branch}' moved from expected commit ${options.expectedSha.slice(0, 7)} to ${local.head.slice(0, 7)}.`,
    }
  }
  const warning = options.baseSha && local.head !== options.baseSha
    ? `Ephemeral branch '${branch}' had additional commits beyond ${options.baseSha.slice(0, 7)} and was cleaned up on lease release.`
    : undefined
  const deletion = await runGit(checkout, ['update-ref', '-d', `refs/heads/${branch}`, local.head], {
    env: { ...process.env, LC_ALL: 'C' },
    work: 'git',
    signal: options.signal,
  })
  options.signal?.throwIfAborted()
  if (deletion.code === 0) {
    return { deleted: true, ...(warning ? { warning } : {}) }
  }
  const remaining = await localBranchAsync(checkout, branch, options.signal)
  if (!remaining) return { deleted: true, ...(warning ? { warning } : {}) }
  if (remaining.head !== local.head || remaining.worktree) {
    return {
      deleted: false,
      reason: remaining.worktree ? 'branch_in_use' : 'sha_mismatch',
      warning: `Ephemeral branch '${branch}' changed concurrently during cleanup.`,
    }
  }
  throw new GitCommandError('update-ref', deletion.stderr)
}

/**
 * Evaluate the external branch occupancy rejection matrix under the shared
 * repository write lock:
 * - missing branch -> `branch_not_found`
 * - main checkout, non-pool worktree, active lease, or locked/rebasing worktree -> `branch_in_use`
 * - interrupted pool slot still attached -> safely park to `wrenyard/pool/<slotId>`,
 *   or reject with `branch_recovery_required` when safety cannot be proven.
 */
export async function assertExternalBranchAvailable(
  manager: ProjectManager,
  project: string,
  checkout: string,
  branch: string,
  options: ExternalBranchCheckOptions = {},
): Promise<{ head: string; commonDir: string; recoveredSlots: string[] }> {
  validateExternalBranchName(branch)
  const local = await localBranchAsync(checkout, branch, options.signal)
  if (!local) throw new TicketError('branch_not_found', `Local branch '${branch}' does not exist.`)

  const commonDir = await canonicalGitCommonDir(checkout, options.signal)
  const occupancy = options.occupancy ?? branchOccupancyRegistry
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive

  if (occupancy.isOccupied(commonDir, branch, options.leaseId)) {
    throw new TicketError('branch_in_use', `Branch '${branch}' is currently occupied by another checkout.`)
  }

  const allMetadata = await manager.listWorktreeMetadataAsync()
  const poolSlots = allMetadata.filter((item): item is PoolSlot => item.pooled === true)
  const registrations = await inspectRegisteredWorktrees(checkout, options.signal)

  // Check persisted leases targeting the same branch in this repository even if no worktree is attached yet.
  for (const metadata of allMetadata) {
    const lease = metadata.lease
    if (!lease || lease.branch !== branch || lease.lease_id === options.leaseId) continue
    const sameProject = metadata.project === project
    let sameRepo = sameProject
    if (!sameRepo && await diskEntry(metadata.path)) {
      const candidateCommon = await canonicalGitCommonDir(metadata.path, options.signal).catch(() => undefined)
      sameRepo = Boolean(candidateCommon && sameResolvedPath(candidateCommon, commonDir))
    }
    if (!sameRepo) continue
    if (!metadata.pooled) {
      throw new TicketError('branch_in_use', `Branch '${branch}' is leased by worktree '${metadata.id}'.`)
    }
    if (lease.phase === 'quarantined') {
      throw new TicketError('branch_recovery_required', `Pool slot '${metadata.id}' holding '${branch}' is quarantined.`)
    }
    if (isLeaseProcessAlive(lease, isProcessAlive)) {
      throw new TicketError('branch_in_use', `Branch '${branch}' is actively used by pool slot '${metadata.id}'.`)
    }
    const attachedInGit = registrations.some(entry =>
      sameResolvedPath(entry.path, metadata.path) && (entry.branch === branch || entry.rebasingBranch === branch))
    if (!attachedInGit) {
      throw new TicketError('branch_recovery_required', `Pool slot '${metadata.id}' still holds an unrecovered lease on '${branch}'.`)
    }
  }

  const recoveredSlots: string[] = []
  for (const entry of registrations) {
    if (entry.branch !== branch && entry.rebasingBranch !== branch) continue
    if (sameResolvedPath(entry.path, checkout)) {
      throw new TicketError('branch_in_use', `Branch '${branch}' is checked out in the main repository.`)
    }
    const slot = poolSlots.find(candidate => sameResolvedPath(candidate.path, entry.path))
    if (!slot) {
      throw new TicketError('branch_in_use', `Branch '${branch}' is already checked out in another worktree.`)
    }
    if (slot.lease?.lease_id === options.leaseId) continue
    if (slot.occupied_by !== null) {
      throw new TicketError('branch_in_use', `Branch '${branch}' is occupied by ticket '${slot.occupied_by.ticket}'.`)
    }
    if (slot.lease && isLeaseProcessAlive(slot.lease, isProcessAlive)) {
      throw new TicketError('branch_in_use', `Branch '${branch}' is actively used by pool slot '${slot.id}'.`)
    }
    if (entry.locked || entry.rebasingBranch === branch || slot.lease?.phase === 'quarantined') {
      throw new TicketError('branch_recovery_required', `Interrupted pool slot '${slot.id}' holding '${branch}' cannot be safely detached.`)
    }
    if (await gitOperationInProgressAsync(entry.path)) {
      throw new TicketError('branch_recovery_required', `Interrupted pool slot '${slot.id}' holding '${branch}' has an unfinished Git operation.`)
    }
    const status = await git(entry.path, ['--no-optional-locks', 'status', '--porcelain', '-unormal', '--ignore-submodules=none'], options.signal)
    if (status.trim()) {
      throw new TicketError('branch_recovery_required', `Interrupted pool slot '${slot.id}' holding '${branch}' has uncommitted changes and requires recovery.`)
    }
    const { parkingBranch } = await parkPoolSlot(manager, slot, { checkout, signal: options.signal })
    if (slot.lease) occupancy.release(commonDir, branch, slot.lease.lease_id)
    await manager.releasePoolSlot(slot, { parkingBranch })
    const afterPark = await localBranchAsync(checkout, branch, options.signal)
    if (!afterPark || afterPark.worktree && sameResolvedPath(afterPark.worktree, entry.path)) {
      throw new TicketError('branch_recovery_required', `Pool slot '${slot.id}' remained attached to '${branch}' after parking.`)
    }
    recoveredSlots.push(slot.id)
  }

  const latest = await localBranchAsync(checkout, branch, options.signal)
  if (!latest) throw new TicketError('branch_not_found', `Local branch '${branch}' does not exist.`)
  return { head: latest.head, commonDir, recoveredSlots }
}

function legacyOccupantForLease(lease: WorktreeLease): PoolOccupant | null {
  if (lease.owner.kind !== 'ticket' || !/^[0-9a-f]{8}$/u.test(lease.owner.todo_id)) return null
  return {
    ticket: lease.owner.ticket,
    todo_id: lease.owner.todo_id,
    branch: lease.branch,
    since: lease.since,
  }
}

/**
 * Prepare a pooled or standalone worktree according to a strongly-typed
 * `CheckoutPlan` and `WorktreeLease`. Never uses `--ignore-other-worktrees` or
 * `-B`, never moves or deletes an `external` branch, and registers branch-level
 * write occupancy for `external` checkouts so Router defers concurrent delivery.
 */
export async function prepareCheckoutWorktree(
  manager: ProjectManager,
  input: PrepareCheckoutWorktreeInput,
): Promise<PreparedCheckoutWorktree> {
  const { project, worktreeId, plan, lease, signal } = input
  assertBranchOwnershipMatchesPlan(plan, lease.branch_ownership)
  if (lease.branch !== plan.branch) {
    throw new TicketError('invalid_checkout_plan', `Lease branch '${lease.branch}' does not match checkout plan branch '${plan.branch}'.`)
  }

  const entry = await manager.assertWorktreeGitRoot(project, signal)
  const { checkout, bootstrap, prewarm } = await resolveProjectAsync(manager.workspaceRoot, project)
  const occupancy = input.occupancy ?? branchOccupancyRegistry
  const existingSlot = input.pooled ? await manager.readPoolSlotAsync(worktreeId) : undefined
  const reuseExistingSlot = Boolean(existingSlot && existingSlot.created_at !== null)
  const targetSha = plan.kind === 'generated' ? plan.baseSha : plan.expectedHead

  let commonDir = ''
  let worktreePath = existingSlot?.path ?? manager.worktreePath(worktreeId, project)
  let recoveredSlots: string[] = []
  let occupancyAcquired = false
  let attemptedAdd = false
  let createdWorktree = false
  let createdBranch = false
  let previousMetadata: WorktreeMetadata | PoolSlot | null = null
  let metadataWritten = false
  let target: CheckoutTarget | undefined
  let cowPlan: CowCheckoutPlan | undefined
  let prewarmed: string[] = []

  try {
    if (reuseExistingSlot && existingSlot) {
      const resolvedSlot = await manager.resolvePoolCheckout(existingSlot)
      worktreePath = resolvedSlot.path
      await abortControlledSequencer(worktreePath, { preserveTicketSnapshot: false, signal })
      await manager.withWorktreeLock(project, signal, async () => {
        previousMetadata = await manager.readWorktreeMetadataAsync(worktreeId)
        commonDir = await canonicalGitCommonDir(checkout, signal)
        if (plan.kind === 'existing') {
          const checked = await assertExternalBranchAvailable(manager, project, checkout, plan.branch, {
            leaseId: lease.lease_id,
            occupancy,
            isProcessAlive: input.isProcessAlive,
            signal,
          })
          recoveredSlots = checked.recoveredSlots
          if (checked.head !== plan.expectedHead) {
            throw new TicketError('checkout_changed', `Branch '${plan.branch}' moved from expected commit before checkout.`)
          }
          const acquired = occupancy.acquire({
            commonDir,
            branch: plan.branch,
            worktreeId,
            worktreePath,
            leaseId: lease.lease_id,
            owner: lease.owner,
            branchOwnership: lease.branch_ownership,
            since: lease.since,
          })
          if (!acquired.acquired) {
            throw new TicketError('branch_in_use', `Branch '${plan.branch}' is already occupied.`)
          }
          occupancyAcquired = true
        } else {
          const existingRef = await localBranchAsync(checkout, plan.branch, signal)
          if (existingRef?.worktree && !sameResolvedPath(existingRef.worktree, worktreePath)) {
            throw new TicketError('branch_in_use', `Generated branch '${plan.branch}' is attached to another worktree.`)
          }
          createdBranch = !existingRef
          await git(checkout, ['update-ref', `refs/heads/${plan.branch}`, plan.baseSha], signal)
        }
        await manager.writeWorktreeMetadata({
          ...existingSlot,
          generation: Math.max(existingSlot.generation ?? 0, lease.generation),
          occupied_by: legacyOccupantForLease(lease),
          owner: lease.owner,
          lease,
          quarantined: null,
        })
        metadataWritten = true
      })

      const resetResult = await lazyResetPoolSlot(manager, {
        project,
        worktreeId,
        worktreePath,
        plan,
        consumer: lease.owner.kind === 'pipeline' ? 'pipeline' : 'ticket',
        preserveTicketSnapshot: false,
        signal,
      })
      prewarmed = resetResult.prewarmed
      return {
        worktreeId,
        path: worktreePath,
        branch: resetResult.branch,
        head: resetResult.head,
        commonDir,
        pooled: true,
        created: false,
        recoveredSlots,
        cow: false,
        lfsCow: false,
        prewarmed,
      }
    }

    // Create a brand-new worktree (standalone or first-time pool slot).
    await manager.withWorktreeLock(project, signal, async () => {
      previousMetadata = await manager.readWorktreeMetadataAsync(worktreeId)
      const isOwnedNonPooledReservation = Boolean(
        !input.pooled
        && previousMetadata
        && !previousMetadata.pooled
        && previousMetadata.project === project
        && previousMetadata.lease?.lease_id === lease.lease_id
        && (previousMetadata.lease.phase === 'reserved' || previousMetadata.lease.phase === 'preparing'),
      )
      const isOwnedUncreatedPoolReservation = Boolean(
        input.pooled
        && previousMetadata
        && previousMetadata.pooled
        && previousMetadata.created_at === null
        && previousMetadata.project === project
        && (!previousMetadata.lease || previousMetadata.lease.lease_id === lease.lease_id),
      )
      if (previousMetadata && !isOwnedNonPooledReservation && !isOwnedUncreatedPoolReservation) {
        throw new TicketError('worktree_mismatch', `Worktree '${worktreeId}' already exists.`)
      }
      commonDir = await canonicalGitCommonDir(checkout, signal, manager.gitBin)
      worktreePath = existingSlot?.path ?? manager.worktreePath(worktreeId, project)
      if (await diskEntry(worktreePath)) {
        throw new TicketError('worktree_mismatch', `Worktree path for '${worktreeId}' already exists on disk.`)
      }

      if (plan.kind === 'existing') {
        const checked = await assertExternalBranchAvailable(manager, project, checkout, plan.branch, {
          leaseId: lease.lease_id,
          occupancy,
          isProcessAlive: input.isProcessAlive,
          signal,
        })
        recoveredSlots = checked.recoveredSlots
        if (checked.head !== plan.expectedHead) {
          throw new TicketError('checkout_changed', `Branch '${plan.branch}' moved from expected commit before checkout.`)
        }
        const acquired = occupancy.acquire({
          commonDir,
          branch: plan.branch,
          worktreeId,
          worktreePath,
          leaseId: lease.lease_id,
          owner: lease.owner,
          branchOwnership: lease.branch_ownership,
          since: lease.since,
        })
        if (!acquired.acquired) {
          throw new TicketError('branch_in_use', `Branch '${plan.branch}' is already occupied.`)
        }
        occupancyAcquired = true
      } else {
        const existingRef = await localBranchAsync(checkout, plan.branch, signal, manager.gitBin)
        if (existingRef) {
          throw new TicketError('branch_in_use', `Generated branch '${plan.branch}' already exists.`)
        }
        createdBranch = true
      }

      const parentDir = dirname(worktreePath)
      await mkdir(parentDir, { recursive: true })
      if (!(await lstat(parentDir)).isDirectory()) {
        throw new TicketError('worktree_mismatch', 'Managed worktree root is unsafe.')
      }

      // Preserve Git's native branch occupancy checks: never pass --ignore-other-worktrees or -B.
      const add = cowWorktreeAdd(plan.kind === 'existing'
        ? { attach: true, branch: plan.branch, path: worktreePath }
        : { attach: false, branch: plan.branch, path: worktreePath, startRef: plan.baseSha })
      attemptedAdd = true
      const result = await manager.cow.git(entry.path, add.args, add.env ? { env: { ...process.env, ...add.env } } : undefined)
      if (result.code !== 0) {
        if (/is already (?:used by|checked out at) worktree/iu.test(result.stderr)) {
          throw new TicketError('branch_in_use', `Branch '${plan.branch}' is already checked out in another worktree.`)
        }
        throw new GitCommandError('worktree add', result.stderr)
      }
      createdWorktree = true

      const realRoot = await nativeRealpathAsync(parentDir)
      const nextGeneration = Math.max(previousMetadata?.generation ?? 0, lease.generation)
      if (input.pooled) {
        await manager.writeWorktreeMetadata({
          id: worktreeId,
          project,
          path: worktreePath,
          pooled: true,
          root: realRoot,
          created_at: new Date().toISOString(),
          generation: nextGeneration,
          occupied_by: legacyOccupantForLease(lease),
          owner: lease.owner,
          lease,
          quarantined: null,
        })
      } else {
        await manager.writeWorktreeMetadata({
          id: worktreeId,
          project,
          path: worktreePath,
          generation: nextGeneration,
          owner: lease.owner,
          lease,
          quarantined: null,
        })
      }
      metadataWritten = true

      target = {
        checkout,
        commonDir,
        worktreePath,
        prewarm,
        fingerprintPath: manager.worktreePrewarmFingerprintPath(worktreeId),
      }
    })

    if (target) {
      cowPlan = await planCowCheckout(manager.cow, target, targetSha)
      await finishCowCheckout(manager.cow, cowPlan, target, targetSha)
    }
    await manager.updateWorktreeSubmodules(worktreePath)
    if (cowPlan && target) {
      prewarmed = await prewarmCaches(manager.cow, cowPlan.probe, target)
    }
    await bootstrapWorktree(checkout, worktreePath, bootstrap, {
      manifestPath: manager.worktreeBootstrapManifestPath(worktreeId),
    })

    const currentBranch = await git(worktreePath, ['branch', '--show-current'], signal, manager.gitBin)
    const currentHead = await git(worktreePath, ['rev-parse', 'HEAD'], signal, manager.gitBin)
    if (currentBranch !== plan.branch || currentHead !== targetSha) {
      throw new TicketError('worktree_mismatch', 'The prepared worktree does not match its checkout plan.')
    }

    return {
      worktreeId,
      path: worktreePath,
      branch: currentBranch,
      head: currentHead,
      commonDir,
      pooled: Boolean(input.pooled),
      created: true,
      recoveredSlots,
      cow: cowPlan?.probe.supported ?? false,
      lfsCow: cowPlan !== undefined && cowPlan.mode !== 'standard',
      prewarmed,
    }
  } catch (error) {
    if (occupancyAcquired && commonDir) {
      occupancy.release(commonDir, plan.branch, lease.lease_id)
    }
    await manager.withWorktreeLock(project, undefined, async () => {
      const partialWorktree = attemptedAdd && !createdWorktree && Boolean(
        await diskEntry(worktreePath)
        || (await manager.registeredWorktrees(checkout).catch(() => [])).some(reg => sameResolvedPath(reg.path, worktreePath)),
      )
      if (createdWorktree || partialWorktree) {
        const roots = await manager.managedWorktreeRootsAsync()
        await manager.destroyManagedWorktree(checkout, worktreeId, worktreePath, roots).catch(() => {})
      }
      if (canDeleteBranchOnRollback(plan, lease.branch_ownership, createdBranch)) {
        const local = await localBranchAsync(checkout, plan.branch, undefined, manager.gitBin).catch(() => undefined)
        if (local && !local.worktree) {
          await runGit(checkout, ['update-ref', '-d', `refs/heads/${plan.branch}`, local.head], { work: 'git', gitBin: manager.gitBin }).catch(() => {})
        }
      }
      if (metadataWritten) {
        if (previousMetadata) await manager.writeWorktreeMetadata(previousMetadata).catch(() => {})
        else await manager.deleteWorktreeMetadata(worktreeId, project).catch(() => {})
      }
    }).catch(() => {})
    throw error
  }
}

/**
 * Release a pooled or standalone worktree according to its `WorktreeLease` and
 * `BranchOwnership`:
 * - Pooled slots switch to `wrenyard/pool/<slotId>` (zero `detached HEAD`).
 * - `external` branches are released from occupancy and NEVER moved or deleted.
 * - `pipeline_ephemeral` branches are atomically deleted with `git update-ref -d`.
 * - `ticket_managed` branches preserve existing `retainWorktreeBranch` protection.
 * - `cli_managed` branches are left intact.
 */
export async function releaseCheckoutWorktree(
  manager: ProjectManager,
  input: ReleaseCheckoutWorktreeInput,
): Promise<ReleaseCheckoutWorktreeResult> {
  const { project, worktreeId, lease, signal } = input
  const occupancy = input.occupancy ?? branchOccupancyRegistry
  const { checkout } = await resolveProjectAsync(manager.workspaceRoot, project)
  const commonDir = await canonicalGitCommonDir(checkout, signal)

  return manager.withWorktreeLock(project, signal, async () => {
    const metadata = await manager.readWorktreeMetadataAsync(worktreeId)
    if (!metadata || metadata.project !== project) {
      throw new TicketError('worktree_mismatch', `Worktree '${worktreeId}' metadata does not match project '${project}'.`)
    }

    if (metadata.pooled) {
      const { path } = await manager.resolvePoolCheckout(metadata)
      if (lease.managed_temp_paths?.length) {
        const tempCleanup = await cleanupManagedTempPaths(path, lease.managed_temp_paths)
        if (!tempCleanup.ok) {
          throw new TicketError(
            'temp_cleanup_failed',
            `Failed to clean managed temporary paths: ${tempCleanup.failed.map(item => `${item.path} (${item.reason})`).join(', ')}`,
          )
        }
      }
      if (lease.branch_ownership === 'external' && await gitOperationInProgressAsync(path)) {
        throw new TicketError('branch_recovery_required', `Pool slot '${worktreeId}' holding '${lease.branch}' has an unfinished Git operation.`)
      }
      if (lease.branch_ownership !== 'external') {
        await abortControlledSequencer(path, { preserveTicketSnapshot: false, signal })
      }
      const { parkingBranch } = await parkPoolSlot(manager, metadata, { checkout, signal })
      occupancy.release(commonDir, lease.branch, lease.lease_id)

      const branchOutcome = await settleReleasedBranch(checkout, lease, {
        mergedBranch: input.mergedBranch,
        expectedHead: input.expectedHead,
        signal,
      })

      const shouldDestroy = Boolean(input.destroySlot) || await manager.poolSlotShouldRetire(metadata)
      if (shouldDestroy) {
        await manager.destroyPoolSlot(metadata)
        return {
          worktreeId,
          pooled: true,
          destroyed: true,
          parkingBranch,
          ...branchOutcome,
        }
      }

      await manager.releasePoolSlot(metadata, { parkingBranch })
      return {
        worktreeId,
        pooled: true,
        destroyed: false,
        parkingBranch,
        ...branchOutcome,
      }
    }

    if (lease.managed_temp_paths?.length) {
      const tempCleanup = await cleanupManagedTempPaths(metadata.path, lease.managed_temp_paths)
      if (!tempCleanup.ok) {
        throw new TicketError(
          'temp_cleanup_failed',
          `Failed to clean managed temporary paths: ${tempCleanup.failed.map(item => `${item.path} (${item.reason})`).join(', ')}`,
        )
      }
    }
    const roots = await manager.managedWorktreeRootsAsync()
    await manager.destroyManagedWorktree(checkout, worktreeId, metadata.path, roots)
    await removeWorkerTemp(worktreeId, manager.stateRoot)
    await manager.deleteWorktreeMetadata(worktreeId, project)
    occupancy.release(commonDir, lease.branch, lease.lease_id)

    const branchOutcome = await settleReleasedBranch(checkout, lease, {
      mergedBranch: input.mergedBranch,
      expectedHead: input.expectedHead,
      signal,
    })
    return {
      worktreeId,
      pooled: false,
      destroyed: true,
      ...branchOutcome,
    }
  })
}

async function settleReleasedBranch(
  checkout: string,
  lease: WorktreeLease,
  options: { mergedBranch?: string; expectedHead?: string; signal?: AbortSignal },
): Promise<{ branchDeleted: boolean; retainedBranch: string | null; warning?: string }> {
  switch (lease.branch_ownership) {
    case 'external':
      // External branches are never modified or deleted on release.
      return { branchDeleted: false, retainedBranch: lease.branch }
    case 'pipeline_ephemeral': {
      const result = await deleteEphemeralBranch(checkout, lease.branch, 'pipeline_ephemeral', {
        baseSha: lease.base_sha,
        expectedSha: options.expectedHead,
        signal: options.signal,
      })
      return {
        branchDeleted: result.deleted,
        retainedBranch: result.deleted ? null : lease.branch,
        ...(result.warning ? { warning: result.warning } : {}),
      }
    }
    case 'ticket_managed': {
      const retained = await retainWorktreeBranch(checkout, lease.branch, options.mergedBranch, options.expectedHead)
      return { branchDeleted: retained === null, retainedBranch: retained }
    }
    case 'cli_managed':
      return { branchDeleted: false, retainedBranch: lease.branch }
    case 'pool_parking':
      return { branchDeleted: false, retainedBranch: lease.branch }
  }
}
