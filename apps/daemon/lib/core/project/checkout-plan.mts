import { isAbsolute, resolve } from 'node:path'
import { isValidLocalBranchName } from '@wrenyard/protocol/pipeline'
import { TicketError } from '../ticket/types.mts'

export const MANAGED_BRANCH_PREFIX = 'wrenyard/'
export const POOL_PARKING_BRANCH_PREFIX = 'wrenyard/pool/'

export const BRANCH_OWNERSHIPS = [
  'pipeline_ephemeral',
  'ticket_managed',
  'cli_managed',
  'external',
  'pool_parking',
] as const

export type BranchOwnership = typeof BRANCH_OWNERSHIPS[number]

export const WORKTREE_LEASE_PHASES = [
  'reserved',
  'preparing',
  'reviewing',
  'running',
  'releasing',
  'quarantined',
] as const

export type WorktreeLeasePhase = typeof WORKTREE_LEASE_PHASES[number]

export type CheckoutPlan =
  | { kind: 'generated'; branch: string; baseRef: string; baseSha: string }
  | { kind: 'existing'; branch: string; expectedHead: string }

export type WorktreeOwner =
  | { kind: 'ticket'; ticket: string; todo_id: string }
  | { kind: 'pipeline'; run_id: string; pipeline_id: string }
  | { kind: 'cli' }

export interface WorktreeLease {
  lease_id: string
  generation: number
  owner: WorktreeOwner
  branch: string
  branch_ownership: BranchOwnership
  base_sha: string
  phase: WorktreeLeasePhase
  pid?: number
  pgid?: number
  managed_temp_paths?: string[]
  since: string
}

export interface LegacyPoolOccupant {
  ticket: string
  todo_id: string
  branch: string
  since: string
}

export interface WorktreeQuarantineRecord {
  reason: string
  since: string
  detail?: string
}

export interface PersistedWorktreeMetadata {
  id: string
  project: string
  path: string
  pooled?: false
  generation?: number
  owner?: WorktreeOwner | null
  lease?: WorktreeLease | null
  quarantined?: WorktreeQuarantineRecord | null
}

export interface PersistedPoolSlot extends Omit<PersistedWorktreeMetadata, 'pooled'> {
  pooled: true
  created_at: string | null
  root?: string
  released_at?: string
  occupied_by: LegacyPoolOccupant | null
  parking_branch?: string
}

export interface DetailedRegisteredWorktree {
  path: string
  head?: string
  branch?: string
  detached: boolean
  locked: boolean
  prunable: boolean
  rebasingBranch?: string
}

const COMMIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu
const LEASE_SHA_RE = /^[0-9a-f]{7,64}$/iu
const LEGACY_TODO_ID_RE = /^[0-9a-f]{8}$/u
const BRANCH_OWNERSHIP_SET = new Set<string>(BRANCH_OWNERSHIPS)
const LEASE_PHASE_SET = new Set<string>(WORKTREE_LEASE_PHASES)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim().length > 0
}

export function poolParkingBranch(slotId: string): string {
  return `${POOL_PARKING_BRANCH_PREFIX}${slotId}`
}

export function isPoolParkingBranch(branch: string): boolean {
  return branch.startsWith(POOL_PARKING_BRANCH_PREFIX) && branch.length > POOL_PARKING_BRANCH_PREFIX.length
}

export function isValidBranchOwnership(value: unknown): value is BranchOwnership {
  return typeof value === 'string' && BRANCH_OWNERSHIP_SET.has(value)
}

export function isValidWorktreeLeasePhase(value: unknown): value is WorktreeLeasePhase {
  return typeof value === 'string' && LEASE_PHASE_SET.has(value)
}

export function parseWorktreeOwner(value: unknown): WorktreeOwner | null {
  if (!isRecord(value) || typeof value.kind !== 'string') return null
  if (value.kind === 'cli') {
    return Object.keys(value).length === 1 ? { kind: 'cli' } : null
  }
  if (value.kind === 'ticket') {
    if (!isNonEmptyString(value.ticket) || !isNonEmptyString(value.todo_id)) return null
    return { kind: 'ticket', ticket: value.ticket, todo_id: value.todo_id }
  }
  if (value.kind === 'pipeline') {
    if (!isNonEmptyString(value.run_id) || !isNonEmptyString(value.pipeline_id)) return null
    return { kind: 'pipeline', run_id: value.run_id, pipeline_id: value.pipeline_id }
  }
  return null
}

export function sameWorktreeOwner(
  left: WorktreeOwner | null | undefined,
  right: WorktreeOwner | null | undefined,
): boolean {
  if (!left && !right) return true
  if (!left || !right || left.kind !== right.kind) return false
  if (left.kind === 'cli' && right.kind === 'cli') return true
  if (left.kind === 'ticket' && right.kind === 'ticket') {
    return left.ticket === right.ticket && left.todo_id === right.todo_id
  }
  if (left.kind === 'pipeline' && right.kind === 'pipeline') {
    return left.run_id === right.run_id && left.pipeline_id === right.pipeline_id
  }
  return false
}

export function isBranchCompatibleWithOwnership(branch: string, ownership: BranchOwnership): boolean {
  if (!isValidLocalBranchName(branch)) return false
  switch (ownership) {
    case 'pool_parking':
      return isPoolParkingBranch(branch)
    case 'pipeline_ephemeral':
    case 'ticket_managed':
    case 'cli_managed':
      return branch.startsWith(MANAGED_BRANCH_PREFIX) && !isPoolParkingBranch(branch)
    case 'external':
      return !branch.startsWith(MANAGED_BRANCH_PREFIX)
  }
}

export function parseWorktreeLease(value: unknown): WorktreeLease | null {
  if (!isRecord(value)) return null
  if (!isNonEmptyString(value.lease_id)) return null
  if (typeof value.generation !== 'number' || !Number.isSafeInteger(value.generation) || value.generation < 0) return null
  const owner = parseWorktreeOwner(value.owner)
  if (!owner) return null
  if (typeof value.branch !== 'string' || !isValidBranchOwnership(value.branch_ownership)) return null
  if (!isBranchCompatibleWithOwnership(value.branch, value.branch_ownership)) return null
  if (typeof value.base_sha !== 'string' || !LEASE_SHA_RE.test(value.base_sha)) return null
  if (!isValidWorktreeLeasePhase(value.phase)) return null
  if (typeof value.since !== 'string' || !Number.isFinite(Date.parse(value.since))) return null
  if (value.pid !== undefined && (typeof value.pid !== 'number' || !Number.isSafeInteger(value.pid) || value.pid <= 0)) return null
  if (value.pgid !== undefined && (typeof value.pgid !== 'number' || !Number.isSafeInteger(value.pgid) || value.pgid <= 0)) return null
  if (value.managed_temp_paths !== undefined) {
    if (!Array.isArray(value.managed_temp_paths) || !value.managed_temp_paths.every(isNonEmptyString)) return null
  }
  return {
    lease_id: value.lease_id,
    generation: value.generation,
    owner,
    branch: value.branch,
    branch_ownership: value.branch_ownership,
    base_sha: value.base_sha,
    phase: value.phase,
    ...(value.pid !== undefined ? { pid: value.pid } : {}),
    ...(value.pgid !== undefined ? { pgid: value.pgid } : {}),
    ...(value.managed_temp_paths !== undefined ? { managed_temp_paths: [...value.managed_temp_paths] } : {}),
    since: value.since,
  }
}

function parseLegacyOccupant(value: unknown): LegacyPoolOccupant | null {
  if (!isRecord(value)) return null
  if (typeof value.ticket !== 'string' || !value.ticket.trim()) return null
  if (typeof value.branch !== 'string' || !value.branch.trim()) return null
  if (typeof value.todo_id !== 'string' || !LEGACY_TODO_ID_RE.test(value.todo_id)) return null
  if (typeof value.since !== 'string') return null
  return {
    ticket: value.ticket,
    todo_id: value.todo_id,
    branch: value.branch,
    since: value.since,
  }
}

export function isPoolSlotQuarantined(
  slot: Pick<PersistedWorktreeMetadata, 'lease' | 'quarantined'>,
): boolean {
  return slot.quarantined != null || slot.lease?.phase === 'quarantined'
}

export function isPoolSlotOccupied(slot: Pick<PersistedPoolSlot, 'occupied_by' | 'owner' | 'lease'>): boolean {
  return slot.occupied_by !== null || slot.owner != null || slot.lease != null
}

function parseQuarantineRecord(value: unknown): WorktreeQuarantineRecord | null {
  if (!isRecord(value)) return null
  if (!isNonEmptyString(value.reason)) return null
  if (typeof value.since !== 'string' || !Number.isFinite(Date.parse(value.since))) return null
  if (value.detail !== undefined && typeof value.detail !== 'string') return null
  return {
    reason: value.reason,
    since: value.since,
    ...(value.detail !== undefined ? { detail: value.detail } : {}),
  }
}

export function resolveWorktreeOwnership(metadata: PersistedWorktreeMetadata | PersistedPoolSlot): {
  owner: WorktreeOwner | null
  lease: WorktreeLease | null
  branchOwnership: BranchOwnership | null
} {
  if (metadata.lease) {
    return {
      owner: metadata.lease.owner,
      lease: metadata.lease,
      branchOwnership: metadata.lease.branch_ownership,
    }
  }
  if (metadata.owner) {
    return {
      owner: metadata.owner,
      lease: null,
      branchOwnership: metadata.owner.kind === 'ticket'
        ? 'ticket_managed'
        : metadata.owner.kind === 'cli'
          ? 'cli_managed'
          : null,
    }
  }
  if (metadata.pooled && metadata.occupied_by) {
    return {
      owner: { kind: 'ticket', ticket: metadata.occupied_by.ticket, todo_id: metadata.occupied_by.todo_id },
      lease: null,
      branchOwnership: 'ticket_managed',
    }
  }
  return { owner: null, lease: null, branchOwnership: null }
}

/**
 * Parse persisted worktree metadata (both pooled and non-pooled) while preserving
 * `owner` and `lease` fields and recognizing legacy `{ ticket, todo_id, branch, since }`
 * records as `owner.kind = 'ticket'`.
 */
export function parseWorktreeMetadataRecord(id: string, content: string): PersistedWorktreeMetadata | PersistedPoolSlot | null {
  let raw: unknown
  try {
    raw = JSON.parse(content)
  } catch {
    return null
  }
  if (!isRecord(raw)) return null
  if (raw.id !== id || typeof raw.project !== 'string' || typeof raw.path !== 'string' || !isAbsolute(raw.path)) {
    return null
  }

  let parsedOwner: WorktreeOwner | null | undefined
  if (raw.owner !== undefined) {
    if (raw.owner === null) parsedOwner = null
    else {
      const owner = parseWorktreeOwner(raw.owner)
      if (!owner) return null
      parsedOwner = owner
    }
  }

  let parsedLease: WorktreeLease | null | undefined
  if (raw.lease !== undefined) {
    if (raw.lease === null) parsedLease = null
    else {
      const lease = parseWorktreeLease(raw.lease)
      if (!lease) return null
      parsedLease = lease
    }
  }

  if (parsedOwner !== undefined && parsedLease) {
    if (!sameWorktreeOwner(parsedOwner, parsedLease.owner)) return null
  } else if (parsedOwner === undefined && parsedLease) {
    parsedOwner = parsedLease.owner
  }

  let parsedGeneration: number | undefined
  if (raw.generation !== undefined) {
    if (typeof raw.generation !== 'number' || !Number.isSafeInteger(raw.generation) || raw.generation < 0) return null
    parsedGeneration = raw.generation
  }

  let parsedQuarantined: WorktreeQuarantineRecord | null | undefined
  if (raw.quarantined !== undefined) {
    if (raw.quarantined === null) parsedQuarantined = null
    else {
      const record = parseQuarantineRecord(raw.quarantined)
      if (!record) return null
      parsedQuarantined = record
    }
  }

  const base: PersistedWorktreeMetadata = {
    id,
    project: raw.project,
    path: resolve(raw.path),
    ...(parsedGeneration !== undefined ? { generation: parsedGeneration } : {}),
    ...(parsedQuarantined !== undefined ? { quarantined: parsedQuarantined } : {}),
  }

  if (raw.pooled !== true) {
    let owner = parsedOwner
    // Recognize legacy top-level or nested ticket metadata on non-pooled worktrees as `owner.kind = 'ticket'`.
    if (owner === undefined) {
      const legacy = parseLegacyOccupant(raw.occupied_by ?? raw)
      if (legacy) {
        owner = { kind: 'ticket', ticket: legacy.ticket, todo_id: legacy.todo_id }
      }
    }
    return {
      ...base,
      ...(owner !== undefined ? { owner } : {}),
      ...(parsedLease !== undefined ? { lease: parsedLease } : {}),
    }
  }

  const created_at = raw.created_at
  const released_at = raw.released_at
  const poolRoot = typeof raw.root === 'string' && isAbsolute(raw.root) ? resolve(raw.root) : undefined
  if (created_at !== null && (typeof created_at !== 'string' || !Number.isFinite(Date.parse(created_at)))) return null
  if (released_at !== undefined && (typeof released_at !== 'string' || !Number.isFinite(Date.parse(released_at)))) return null

  let parking_branch: string | undefined
  if (raw.parking_branch !== undefined) {
    if (typeof raw.parking_branch !== 'string' || !isPoolParkingBranch(raw.parking_branch) || !isValidLocalBranchName(raw.parking_branch)) {
      return null
    }
    parking_branch = raw.parking_branch
  }

  let occupied_by: LegacyPoolOccupant | null
  if (raw.occupied_by === undefined || raw.occupied_by === null) {
    if (raw.occupied_by === undefined && parsedOwner === undefined && parsedLease === undefined) return null
    occupied_by = null
    if (parsedOwner?.kind === 'ticket' && parsedLease && LEGACY_TODO_ID_RE.test(parsedOwner.todo_id)) {
      occupied_by = {
        ticket: parsedOwner.ticket,
        todo_id: parsedOwner.todo_id,
        branch: parsedLease.branch,
        since: parsedLease.since,
      }
    }
  } else {
    const legacy = parseLegacyOccupant(raw.occupied_by)
    if (!legacy) return null
    occupied_by = legacy
  }

  let owner = parsedOwner
  if (occupied_by) {
    const legacyOwner: WorktreeOwner = { kind: 'ticket', ticket: occupied_by.ticket, todo_id: occupied_by.todo_id }
    if (owner !== undefined) {
      if (!sameWorktreeOwner(owner, legacyOwner)) return null
    } else {
      owner = legacyOwner
    }
    if (parsedLease && parsedLease.branch !== occupied_by.branch) return null
  }

  return {
    ...base,
    pooled: true,
    root: poolRoot,
    created_at,
    released_at,
    occupied_by,
    ...(owner !== undefined ? { owner } : {}),
    ...(parsedLease !== undefined ? { lease: parsedLease } : {}),
    ...(parking_branch !== undefined ? { parking_branch } : {}),
  }
}

/**
 * Normalize metadata for equality comparison so legacy in-memory PoolSlot objects
 * (without derived `owner`) compare equal to their parsed disk counterpart while
 * still catching any change in `owner`, `lease`, `generation`, or `parking_branch`.
 */
export function normalizeWorktreeMetadataForCompare(
  metadata: PersistedWorktreeMetadata | PersistedPoolSlot | null | undefined,
): unknown {
  if (!metadata) return metadata ?? null
  const owner = metadata.owner
    ?? metadata.lease?.owner
    ?? (metadata.pooled && metadata.occupied_by
      ? { kind: 'ticket' as const, ticket: metadata.occupied_by.ticket, todo_id: metadata.occupied_by.todo_id }
      : null)
  const lease = metadata.lease ?? null
  if (!metadata.pooled) {
    return {
      id: metadata.id,
      project: metadata.project,
      path: resolve(metadata.path),
      pooled: false,
      generation: metadata.generation ?? metadata.lease?.generation ?? 0,
      owner,
      lease,
      quarantined: metadata.quarantined ?? null,
    }
  }
  return {
    id: metadata.id,
    project: metadata.project,
    path: resolve(metadata.path),
    pooled: true,
    root: metadata.root ? resolve(metadata.root) : null,
    created_at: metadata.created_at,
    released_at: metadata.released_at ?? null,
    occupied_by: metadata.occupied_by,
    generation: metadata.generation ?? metadata.lease?.generation ?? 0,
    owner,
    lease,
    quarantined: metadata.quarantined ?? null,
    parking_branch: metadata.parking_branch ?? null,
  }
}

export function validateLocalBranchForCheckout(branch: string): string {
  if (!branch || branch !== branch.trim() || !isValidLocalBranchName(branch)) {
    throw new TicketError('invalid_branch', `Branch '${branch}' is not a valid local branch name.`)
  }
  return branch
}

export function validateExternalBranchName(branch: string): string {
  validateLocalBranchForCheckout(branch)
  if (branch.startsWith(MANAGED_BRANCH_PREFIX)) {
    throw new TicketError('invalid_branch', `External checkout branch '${branch}' must not use the reserved '${MANAGED_BRANCH_PREFIX}' prefix.`)
  }
  return branch
}

export function validateGeneratedBranchName(branch: string): string {
  validateLocalBranchForCheckout(branch)
  if (!branch.startsWith(MANAGED_BRANCH_PREFIX) || isPoolParkingBranch(branch)) {
    throw new TicketError('invalid_branch', `Generated checkout branch '${branch}' must be under '${MANAGED_BRANCH_PREFIX}' and outside '${POOL_PARKING_BRANCH_PREFIX}'.`)
  }
  return branch
}

export function assertCheckoutPlan(plan: CheckoutPlan): void {
  if (plan.kind === 'generated') {
    validateGeneratedBranchName(plan.branch)
    validateLocalBranchForCheckout(plan.baseRef)
    if (!COMMIT_SHA_RE.test(plan.baseSha)) {
      throw new TicketError('invalid_checkout_plan', 'Generated checkout plan requires a full commit SHA for baseSha.')
    }
    return
  }
  validateExternalBranchName(plan.branch)
  if (!COMMIT_SHA_RE.test(plan.expectedHead)) {
    throw new TicketError('invalid_checkout_plan', 'Existing checkout plan requires a full commit SHA for expectedHead.')
  }
}

export function assertBranchOwnershipMatchesPlan(plan: CheckoutPlan, ownership: BranchOwnership): void {
  assertCheckoutPlan(plan)
  if (plan.kind === 'existing') {
    if (ownership !== 'external') {
      throw new TicketError('invalid_checkout_plan', `Existing checkout plan requires 'external' branch ownership, got '${ownership}'.`)
    }
    return
  }
  if (ownership === 'external' || ownership === 'pool_parking') {
    throw new TicketError('invalid_checkout_plan', `Generated checkout plan cannot use '${ownership}' branch ownership.`)
  }
  if (!isBranchCompatibleWithOwnership(plan.branch, ownership)) {
    throw new TicketError('invalid_checkout_plan', `Branch '${plan.branch}' is incompatible with ownership '${ownership}'.`)
  }
}

export function canCreateBranchForPlan(plan: CheckoutPlan): boolean {
  return plan.kind === 'generated'
}

export function canMutateBranchPointer(plan: CheckoutPlan, ownership: BranchOwnership): boolean {
  return plan.kind === 'generated' && ownership !== 'external'
}

export function canDeleteBranchOnRollback(
  plan: CheckoutPlan,
  ownership: BranchOwnership,
  createdByCurrentAttempt: boolean,
): boolean {
  return plan.kind === 'generated' && ownership !== 'external' && createdByCurrentAttempt
}

export function canDeleteBranchOnRelease(ownership: BranchOwnership): boolean {
  return ownership === 'pipeline_ephemeral' || ownership === 'pool_parking'
}

export function assertExternalBranchProtected(ownership: BranchOwnership, action: string): void {
  if (ownership === 'external') {
    throw new TicketError('external_branch_protected', `Cannot ${action} an external branch.`)
  }
}

/**
 * Pure parser for `git worktree list --porcelain -z` output, preserving locked,
 * detached, and prunable attributes in addition to path and attached branch.
 */
export function parsePorcelainWorktrees(stdout: string): DetailedRegisteredWorktree[] {
  return stdout
    .split('\0\0')
    .filter(Boolean)
    .flatMap(record => {
      const fields = record.split('\0').filter(Boolean)
      const pathField = fields.find(field => field.startsWith('worktree '))
      if (!pathField) return []
      const path = pathField.slice('worktree '.length)
      const head = fields.find(field => field.startsWith('HEAD '))?.slice('HEAD '.length)
      const branch = fields.find(field => field.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length)
      const detached = fields.includes('detached')
      const locked = fields.some(field => field === 'locked' || field.startsWith('locked '))
      const prunable = fields.some(field => field === 'prunable' || field.startsWith('prunable '))
      return [{
        path,
        ...(head ? { head } : {}),
        ...(branch ? { branch } : {}),
        detached,
        locked,
        prunable,
      }]
    })
}
