import { TicketError } from '../ticket/types.mts'
import type { BranchOwnership, WorktreeOwner } from './checkout-plan.mts'

export interface BranchOccupancyEntry {
  readonly key: string
  readonly commonDir: string
  readonly ref: string
  readonly branch: string
  readonly worktreeId: string
  readonly worktreePath: string
  readonly leaseId: string
  readonly owner: WorktreeOwner
  readonly branchOwnership: BranchOwnership
  readonly since: string
}

export interface BranchOccupancyAcquireInput {
  commonDir: string
  branch: string
  worktreeId: string
  worktreePath: string
  leaseId: string
  owner: WorktreeOwner
  branchOwnership: BranchOwnership
  since?: string
}

export type BranchOccupancyAcquireResult =
  | { readonly acquired: true; readonly entry: BranchOccupancyEntry; readonly release: () => boolean }
  | { readonly acquired: false; readonly existing: BranchOccupancyEntry }

export class BranchBusyError extends TicketError {
  readonly reason = 'branch_busy' as const
  readonly branch: string

  constructor(branch: string, detail?: string) {
    super('delivery_deferred', detail ?? `Branch '${branch}' is currently occupied by an active checkout (branch_busy).`)
    this.branch = branch
  }
}

export function normalizeBranchRef(branch: string): string {
  return branch.startsWith('refs/heads/') ? branch : `refs/heads/${branch}`
}

export function canonicalBranchOccupancyKey(
  canonicalCommonDir: string,
  branch: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalizedDir = platform === 'win32'
    ? canonicalCommonDir.replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase()
    : canonicalCommonDir.replace(/\/+$/u, '')
  return `${normalizedDir}\0${normalizeBranchRef(branch)}`
}

/**
 * In-process branch-level write occupancy table keyed by
 * `canonical(git-common-dir) + refs/heads/<branch>`.
 *
 * External branch checkouts register occupancy here so concurrent checkouts are
 * rejected (`branch_in_use`) and Router delivery (`probeCheckoutReady` and
 * `openIntegration.apply`) defers delivery (`delivery_deferred` / `branch_busy`)
 * without ever executing `git merge --ff-only` into a running checkout.
 */
export class BranchOccupancyRegistry {
  private readonly entries = new Map<string, BranchOccupancyEntry>()

  constructor(private readonly platform: NodeJS.Platform = process.platform) {}

  key(canonicalCommonDir: string, branch: string): string {
    return canonicalBranchOccupancyKey(canonicalCommonDir, branch, this.platform)
  }

  acquire(input: BranchOccupancyAcquireInput): BranchOccupancyAcquireResult {
    const ref = normalizeBranchRef(input.branch)
    const branch = ref.slice('refs/heads/'.length)
    const key = this.key(input.commonDir, branch)
    const existing = this.entries.get(key)
    if (existing && existing.leaseId !== input.leaseId) {
      return { acquired: false, existing }
    }
    const entry: BranchOccupancyEntry = {
      key,
      commonDir: input.commonDir,
      ref,
      branch,
      worktreeId: input.worktreeId,
      worktreePath: input.worktreePath,
      leaseId: input.leaseId,
      owner: input.owner,
      branchOwnership: input.branchOwnership,
      since: input.since ?? new Date().toISOString(),
    }
    this.entries.set(key, entry)
    return {
      acquired: true,
      entry,
      release: () => this.release(input.commonDir, branch, input.leaseId),
    }
  }

  release(canonicalCommonDir: string, branch: string, leaseId: string): boolean {
    const key = this.key(canonicalCommonDir, branch)
    const existing = this.entries.get(key)
    if (!existing || existing.leaseId !== leaseId) return false
    return this.entries.delete(key)
  }

  releaseByLeaseId(leaseId: string): number {
    let removed = 0
    for (const [key, entry] of this.entries) {
      if (entry.leaseId === leaseId) {
        this.entries.delete(key)
        removed += 1
      }
    }
    return removed
  }

  get(canonicalCommonDir: string, branch: string): BranchOccupancyEntry | undefined {
    return this.entries.get(this.key(canonicalCommonDir, branch))
  }

  isOccupied(canonicalCommonDir: string, branch: string, excludeLeaseId?: string): boolean {
    const existing = this.get(canonicalCommonDir, branch)
    return existing !== undefined && existing.leaseId !== excludeLeaseId
  }

  list(): BranchOccupancyEntry[] {
    return [...this.entries.values()]
  }

  clear(): void {
    this.entries.clear()
  }
}

export const branchOccupancyRegistry = new BranchOccupancyRegistry()
