import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { signalProcessTree } from '@wrenyard/execution'
import type { PipelineRunSummary } from '@wrenyard/protocol/pipeline'
import { isTerminalRunStatus, type PipelineStateStore } from '../../daemon/services/pipelines/store.mts'
import { groupExists } from '../resources/budget-manager.mts'
import { cleanupWorktreeProcesses } from '../resources/worktree-processes.mts'
import { TicketBoard } from '../ticket/store.mts'
import { gitOperationInProgressAsync } from '../vcs/worktree-state.mts'
import {
  isPoolSlotOccupied,
  isPoolSlotQuarantined,
  resolveWorktreeOwnership,
  type PersistedPoolSlot,
  type PersistedWorktreeMetadata,
  type WorktreeLease,
} from './checkout-plan.mts'
import { discoverProjectsAsync } from './loader.mts'
import type { WorktreeLeaseCoordinator } from './lease-coordinator.mts'
import type { PoolSlot, WorktreeMetadata } from './manager.mts'
import { removeWorkerTemp } from './worker-temp.mts'
import {
  canonicalGitCommonDir,
  deleteEphemeralBranch,
  parkPoolSlot,
} from './worktree-checkout.mts'
import { abortControlledSequencer, cleanupManagedTempPaths, verifyWorktreeRepoIdentity } from './worktree-lazy-reset.mts'

export const RECOVERY_INTERRUPTED_PIPELINE_ERROR = '守护进程重启中断'

export interface ProcessTerminationTarget {
  readonly pid?: number
  readonly pgid?: number
  readonly worktreePath?: string
}

export interface RunRecoveryBarrierOptions {
  coordinator: WorktreeLeaseCoordinator
  pipelineStore?: PipelineStateStore
  /** Delegate `owner.kind === 'ticket'` records to existing Ticket recovery. */
  onTicketOwner?: (record: WorktreeMetadata | PoolSlot) => Promise<void> | void
  isProcessAlive?: (pid: number) => boolean
  terminateProcessTree?: (target: ProcessTerminationTarget) => Promise<boolean>
  now?: () => Date
  log?: (level: 'info' | 'warn', message: string, meta?: unknown) => void
  signal?: AbortSignal
}

export interface RecoveryBarrierReport {
  readonly delegatedTickets: string[]
  readonly recoveredPipelines: string[]
  readonly failedPipelineRuns: string[]
  readonly preservedCli: string[]
  readonly quarantined: Array<{ id: string; reason: string; detail?: string }>
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false
  if (groupExists(pid)) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

async function waitUntilExited(
  pids: readonly number[],
  isAlive: (pid: number) => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pids.every(pid => !isAlive(pid))) return true
    await new Promise<void>(resolve => setTimeout(resolve, 50))
  }
  return pids.every(pid => !isAlive(pid))
}

async function defaultTerminateProcessTree(
  target: ProcessTerminationTarget,
  isAlive: (pid: number) => boolean,
): Promise<boolean> {
  const pids = [...new Set([target.pgid, target.pid].filter((pid): pid is number =>
    typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid,
  ))]

  for (const pid of pids) {
    if (!isAlive(pid)) continue
    try {
      await signalProcessTree(pid, 'SIGTERM', () => {
        try {
          process.kill(pid, 'SIGTERM')
          return true
        } catch {
          return false
        }
      })
    } catch {
      // Fall through to SIGKILL confirmation.
    }
  }

  if (pids.length > 0 && !await waitUntilExited(pids, isAlive, 2_000)) {
    for (const pid of pids) {
      if (!isAlive(pid)) continue
      try {
        await signalProcessTree(pid, 'SIGKILL', () => {
          try {
            process.kill(pid, 'SIGKILL')
            return true
          } catch {
            return false
          }
        })
      } catch {
        // Check liveness below.
      }
    }
    await waitUntilExited(pids, isAlive, 1_500)
  }

  if (target.worktreePath && await lstat(target.worktreePath).then(info => info.isDirectory(), () => false)) {
    const metrics = await cleanupWorktreeProcesses(target.worktreePath)
    if (metrics.failures > 0) return false
  }

  return pids.every(pid => !isAlive(pid))
}

function computeDurationMs(startIso: string | undefined, endIso: string): number {
  if (!startIso) return 0
  const start = Date.parse(startIso)
  const end = Date.parse(endIso)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0
  return Math.max(0, Math.round(end - start))
}

function markPipelineRunFailed(
  pipelineStore: PipelineStateStore | undefined,
  runId: string,
  nowIso: string,
  report: RecoveryBarrierReport,
  cleanupError?: string,
): void {
  if (!pipelineStore) return
  const existing = pipelineStore.getRun(runId)
  if (!existing || isTerminalRunStatus(existing.status)) return
  const updated: PipelineRunSummary = {
    ...existing,
    status: 'failed',
    finishedAt: nowIso,
    durationMs: computeDurationMs(existing.startedAt ?? existing.createdAt, nowIso),
    error: cleanupError
      ? `${RECOVERY_INTERRUPTED_PIPELINE_ERROR} (${cleanupError})`
      : RECOVERY_INTERRUPTED_PIPELINE_ERROR,
    ...(cleanupError ? { cleanupError } : {}),
  }
  delete updated.phase
  pipelineStore.upsertRun(updated)
  if (!report.failedPipelineRuns.includes(runId)) {
    report.failedPipelineRuns.push(runId)
  }
}

async function persistCorruptMetadataQuarantine(
  metadataPath: string,
  id: string,
  nowIso: string,
  log: (level: 'info' | 'warn', message: string, meta?: unknown) => void,
): Promise<void> {
  let preview: string | undefined
  try {
    preview = (await readFile(metadataPath, 'utf8')).slice(0, 120)
  } catch {
    preview = undefined
  }
  log('warn', `Quarantined corrupted worktree metadata '${id}'; directory left untouched`, {
    id,
    since: nowIso,
    hasContent: Boolean(preview),
  })
}

/**
 * Unified startup and workspace hot-switch Recovery Barrier.
 *
 * Runs strictly BEFORE Router dispatch and Pipeline triggers/scheduling open:
 * - Routes persisted worktree metadata by `owner.kind`:
 *   - `ticket`: delegated to existing Ticket recovery (`WorktreeRecovery` / TicketBoard proof).
 *   - `pipeline`: verifies & terminates any surviving process tree, runs deterministic
 *     compensatory cleanup of `managed_temp_paths`, parks pooled slots to `wrenyard/pool/<slotId>`,
 *     atomically deletes `pipeline_ephemeral` branches (NEVER `external`), destroys non-pooled
 *     worktrees, and marks unsettled runs `failed` (`守护进程重启中断`) without auto-rerunning.
 *   - `cli`: preserved as human-owned workspace (NEVER deleted or modified).
 *   - corrupted / unverifiable ownership: marked `quarantined` and logged (NEVER silently deleted).
 */
export async function runRecoveryBarrier(options: RunRecoveryBarrierOptions): Promise<RecoveryBarrierReport> {
  const { coordinator, pipelineStore, signal } = options
  const manager = coordinator.manager
  const now = options.now ?? (() => new Date())
  const log = options.log ?? ((level, message, meta) => console[level](message, meta))
  const isAlive = options.isProcessAlive ?? defaultIsProcessAlive
  const terminateTree = options.terminateProcessTree ?? (target => defaultTerminateProcessTree(target, isAlive))

  const report: RecoveryBarrierReport = {
    delegatedTickets: [],
    recoveredPipelines: [],
    failedPipelineRuns: [],
    preservedCli: [],
    quarantined: [],
  }

  if (pipelineStore) {
    await pipelineStore.load()
  }

  const projects = await discoverProjectsAsync(manager.workspaceRoot)
  const rawEntries = await manager.listRawWorktreeMetadataEntriesAsync()
  const boundTicketIds = await TicketBoard.readLatest(
    manager.workspaceRoot,
    board => new Set(board.list().flatMap(ticket => (ticket.meta?.worktree_id ? [ticket.meta.worktree_id] : []))),
  ).catch(() => new Set<string>())

  for (const rawEntry of rawEntries) {
    signal?.throwIfAborted()
    const { id, path: metadataFilePath, metadata } = rawEntry

    // 1. Corrupt/unparseable metadata JSON -> quarantine without deleting directory.
    if (!metadata) {
      await persistCorruptMetadataQuarantine(metadataFilePath, id, now().toISOString(), log)
      report.quarantined.push({ id, reason: 'corrupt_metadata' })
      continue
    }

    // Only process records belonging to projects in this workspace (unless corrupt/orphaned).
    const projectEntry = manager.findProject(metadata.project, projects)

    // 2. Already quarantined -> preserve quarantine state, never return to idle or delete.
    if (isPoolSlotQuarantined(metadata)) {
      const reason = metadata.quarantined?.reason ?? 'quarantined'
      report.quarantined.push({ id, reason, ...(metadata.quarantined?.detail ? { detail: metadata.quarantined.detail } : {}) })
      if (metadata.lease?.owner.kind === 'pipeline') {
        markPipelineRunFailed(pipelineStore, metadata.lease.owner.run_id, now().toISOString(), report)
      }
      continue
    }

    const ownership = resolveWorktreeOwnership(metadata)

    // 3. Human CLI workspace -> NEVER delete, park, or reclaim.
    if (ownership.owner?.kind === 'cli') {
      report.preservedCli.push(id)
      continue
    }

    // 4. Ticket workspace -> delegate strictly to existing Ticket recovery.
    if (ownership.owner?.kind === 'ticket') {
      await options.onTicketOwner?.(metadata)
      report.delegatedTickets.push(id)
      continue
    }

    // 5. Pipeline lease / workspace -> deterministic crash recovery.
    if (ownership.owner?.kind === 'pipeline') {
      const runId = ownership.owner.run_id
      const lease = ownership.lease
      await recoverCrashedPipelineWorktree({
        coordinator,
        metadata,
        lease,
        runId,
        projectEntry,
        pipelineStore,
        isAlive,
        terminateTree,
        now,
        log,
        report,
        signal,
      })
      continue
    }

    // 6. Unowned metadata (idle pool slot or legacy non-pooled worktree).
    if (!metadata.pooled) {
      if (boundTicketIds.has(id)) {
        await options.onTicketOwner?.(metadata)
        report.delegatedTickets.push(id)
      } else if (projectEntry && await lstat(metadata.path).then(info => info.isDirectory(), () => false)) {
        const sameRepo = await verifyWorktreeRepoIdentity(projectEntry.path, metadata.path, signal)
        if (sameRepo) {
          // Legacy standalone CLI worktree without explicit owner field: preserve safely.
          report.preservedCli.push(id)
        } else {
          await coordinator.quarantineSlot(metadata.project, id, 'ownership_unverifiable', {
            detail: 'Worktree directory does not match registered repository identity.',
          })
          report.quarantined.push({ id, reason: 'ownership_unverifiable' })
        }
      } else {
        await coordinator.quarantineSlot(metadata.project, id, 'ownership_unverifiable', {
          detail: 'Non-pooled worktree has no verifiable owner or project checkout.',
        })
        report.quarantined.push({ id, reason: 'ownership_unverifiable' })
      }
      continue
    }

    // Idle pooled slot: verify repo identity if created on disk; quarantine if corrupt/unverifiable.
    if (metadata.created_at !== null && projectEntry) {
      const dirExists = await lstat(metadata.path).then(info => info.isDirectory(), () => false)
      if (dirExists && !await verifyWorktreeRepoIdentity(projectEntry.path, metadata.path, signal)) {
        await coordinator.quarantineSlot(metadata.project, id, 'ownership_unverifiable', {
          detail: 'Idle pool slot does not match project Git repository.',
        })
        report.quarantined.push({ id, reason: 'ownership_unverifiable' })
      }
    }
  }

  if (pipelineStore) {
    await pipelineStore.flush()
  }

  coordinator.markRecoveryComplete()
  log('info', 'Unified worktree recovery barrier completed', {
    delegatedTickets: report.delegatedTickets.length,
    recoveredPipelines: report.recoveredPipelines.length,
    failedPipelineRuns: report.failedPipelineRuns.length,
    preservedCli: report.preservedCli.length,
    quarantined: report.quarantined.length,
  })
  return report
}

async function recoverCrashedPipelineWorktree(input: {
  coordinator: WorktreeLeaseCoordinator
  metadata: PersistedWorktreeMetadata | PersistedPoolSlot
  lease: WorktreeLease | null
  runId: string
  projectEntry: ReturnType<WorktreeLeaseCoordinator['manager']['findProject']>
  pipelineStore?: PipelineStateStore
  isAlive: (pid: number) => boolean
  terminateTree: (target: ProcessTerminationTarget) => Promise<boolean>
  now: () => Date
  log: (level: 'info' | 'warn', message: string, meta?: unknown) => void
  report: RecoveryBarrierReport
  signal?: AbortSignal
}): Promise<void> {
  const { coordinator, metadata, lease, runId, projectEntry, pipelineStore, isAlive, terminateTree, now, log, report, signal } = input
  const manager = coordinator.manager
  const nowIso = now().toISOString()

  const storedRun = pipelineStore?.getRun(runId)
  const pid = lease?.pid ?? storedRun?.pid
  const pgid = lease?.pgid

  const quarantineAndFail = async (reason: string, detail: string) => {
    await coordinator.quarantineSlot(metadata.project, metadata.id, reason, {
      ...(lease ? { expected: lease } : {}),
      detail,
    })
    report.quarantined.push({ id: metadata.id, reason, detail })
    markPipelineRunFailed(pipelineStore, runId, nowIso, report, detail)
  }

  // Step 1: Verify & terminate any surviving process tree before touching worktree files.
  const hasLivePid = (pid !== undefined && isAlive(pid)) || (pgid !== undefined && isAlive(pgid))
  if (hasLivePid || (await lstat(metadata.path).then(info => info.isDirectory(), () => false) && pid !== undefined)) {
    const exited = await terminateTree({
      pid,
      pgid,
      worktreePath: metadata.path,
    })
    const stillAlive = (pid !== undefined && isAlive(pid)) || (pgid !== undefined && isAlive(pgid))
    if (!exited || stillAlive) {
      await quarantineAndFail(
        'process_exit_unconfirmed',
        `Could not confirm process exit for crashed pipeline run '${runId}'.`,
      )
      return
    }
  }

  // Step 2: Deterministic compensatory cleanup of sensitive temporary paths.
  const dirExists = await lstat(metadata.path).then(info => info.isDirectory(), () => false)
  if (lease?.managed_temp_paths?.length && dirExists) {
    const tempCleanup = await cleanupManagedTempPaths(metadata.path, lease.managed_temp_paths)
    if (!tempCleanup.ok) {
      const detail = tempCleanup.failed.map(item => `${item.path} (${item.reason})`).join(', ')
      await quarantineAndFail('temp_cleanup_failed', `Managed temp cleanup failed during recovery: ${detail}`)
      return
    }
  }

  // Step 3: Verify project Git checkout exists.
  if (!projectEntry || projectEntry.noWorktree) {
    await quarantineAndFail('ownership_unverifiable', `Project '${metadata.project}' has no local Git checkout on this host.`)
    return
  }

  let checkout: string
  let commonDir: string
  try {
    const root = await manager.assertWorktreeGitRoot(metadata.project, signal)
    checkout = root.path
    commonDir = await canonicalGitCommonDir(checkout, signal)
  } catch (error) {
    await quarantineAndFail(
      'ownership_unverifiable',
      error instanceof Error ? error.message : String(error),
    )
    return
  }

  // Step 4: Recover pooled slot vs destroy non-pooled pipeline worktree.
  if (metadata.pooled) {
    if (metadata.created_at === null) {
      // Crashed while reserved before physical worktree creation.
      await manager.withWorktreeLock(metadata.project, signal, async () => {
        if (dirExists) {
          const roots = await manager.managedWorktreeRootsAsync()
          await manager.destroyManagedWorktree(checkout, metadata.id, metadata.path, roots)
        }
        if (lease) {
          coordinator.occupancy.release(commonDir, lease.branch, lease.lease_id)
          if (lease.branch_ownership === 'pipeline_ephemeral') {
            await deleteEphemeralBranch(checkout, lease.branch, 'pipeline_ephemeral', {
              baseSha: lease.base_sha,
              signal,
            }).catch(() => {})
          }
        }
        await manager.deleteWorktreeMetadata(metadata.id, metadata.project)
      })
      markPipelineRunFailed(pipelineStore, runId, nowIso, report)
      report.recoveredPipelines.push(metadata.id)
      return
    }

    try {
      const { path: slotPath } = await manager.resolvePoolCheckout(metadata)
      if (!await verifyWorktreeRepoIdentity(checkout, slotPath, signal)) {
        await quarantineAndFail('ownership_unverifiable', 'Pool slot repository identity mismatch during recovery.')
        return
      }
      let parkingBranch: string | undefined
      await manager.withWorktreeLock(metadata.project, signal, async () => {
        if (lease?.branch_ownership === 'external' && await gitOperationInProgressAsync(slotPath)) {
          throw new Error(`External branch '${lease.branch}' has an unfinished Git operation.`)
        }
        if (lease?.branch_ownership !== 'external') {
          await abortControlledSequencer(slotPath, { preserveTicketSnapshot: false, signal })
        }
        const parked = await parkPoolSlot(manager, metadata, { checkout, signal })
        parkingBranch = parked.parkingBranch
        if (lease) {
          coordinator.occupancy.release(commonDir, lease.branch, lease.lease_id)
          if (lease.branch_ownership === 'pipeline_ephemeral') {
            await deleteEphemeralBranch(checkout, lease.branch, 'pipeline_ephemeral', {
              baseSha: lease.base_sha,
              signal,
            })
          }
        }
        if (await manager.poolSlotShouldRetire(metadata)) {
          await manager.destroyPoolSlot(metadata)
        } else {
          await removeWorkerTemp(metadata.id, manager.stateRoot)
          await manager.writeWorktreeMetadata({
            ...metadata,
            generation: Math.max(metadata.generation ?? 0, lease?.generation ?? 0) + 1,
            occupied_by: null,
            owner: null,
            lease: null,
            quarantined: null,
            ...(parkingBranch ? { parking_branch: parkingBranch } : {}),
            released_at: nowIso,
          })
        }
      })
      markPipelineRunFailed(pipelineStore, runId, nowIso, report)
      report.recoveredPipelines.push(metadata.id)
    } catch (error) {
      log('warn', `Failed to recover crashed pipeline pool slot '${metadata.id}'`, error)
      await quarantineAndFail(
        'branch_recovery_required',
        error instanceof Error ? error.message : String(error),
      )
    }
    return
  }

  // Non-pooled pipeline worktree: destroy worktree + delete pipeline_ephemeral branch (NEVER external).
  try {
    await manager.withWorktreeLock(metadata.project, signal, async () => {
      if (dirExists) {
        const roots = await manager.managedWorktreeRootsAsync()
        await manager.destroyManagedWorktree(checkout, metadata.id, metadata.path, roots)
      }
      await removeWorkerTemp(metadata.id, manager.stateRoot)
      await manager.deleteWorktreeMetadata(metadata.id, metadata.project)
      if (lease) {
        coordinator.occupancy.release(commonDir, lease.branch, lease.lease_id)
        if (lease.branch_ownership === 'pipeline_ephemeral') {
          await deleteEphemeralBranch(checkout, lease.branch, 'pipeline_ephemeral', {
            baseSha: lease.base_sha,
            signal,
          })
        }
      }
    })
    markPipelineRunFailed(pipelineStore, runId, nowIso, report)
    report.recoveredPipelines.push(metadata.id)
  } catch (error) {
    log('warn', `Failed to recover crashed non-pooled pipeline worktree '${metadata.id}'`, error)
    await quarantineAndFail(
      'branch_recovery_required',
      error instanceof Error ? error.message : String(error),
    )
  }
}

export { isPoolSlotOccupied, join }
