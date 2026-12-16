import { reviewIntentHash } from '../ticket/intent-tree.mts'
import type { TicketView } from '../ticket/types.mts'
import type { RuntimeTodoRecord, TransientFailureReason, TransientGateRetry, TransientGateStage } from './types.mts'

/** Default backoff before re-running a transiently failed gate (within the 5-15s spec window). */
export const DEFAULT_TRANSIENT_RETRY_BACKOFF_MS = 10_000
/** Maximum automatic retries for the same `(candidate_commit, target_head, gate_stage)` tuple. */
export const MAX_TRANSIENT_GATE_RETRIES = 1

export interface TransientGateTuple {
  candidate_commit: string
  target_head: string
  gate_stage: TransientGateStage
}

export interface GateFailureEvidence {
  status?: 'passed' | 'failed' | 'timeout' | 'skipped' | 'pending'
  exit?: number | string
  output?: string
}

const BOARD_LOCKED_PATTERN = /\bboard_locked\b|another board operation is in progress|ticket board is locked/i

/** Classifies a single failed gate command into a transient infrastructure failure, or undefined if deterministic. */
export function classifyTransientCommandFailure(item: GateFailureEvidence): TransientFailureReason | undefined {
  if (item.status === 'timeout' || item.exit === 'timeout' || item.exit === 'exit timeout') return 'timeout'
  if (item.output && BOARD_LOCKED_PATTERN.test(item.output)) return 'board_locked'
  return undefined
}

/**
 * Classifies a full gate run from all failed/timed-out command items.
 * Every failed item must be transient; any deterministic failure suppresses automatic retry.
 */
export function classifyTransientGateRun(items: readonly GateFailureEvidence[]): TransientFailureReason | undefined {
  const failed = items.filter(item => item.status === 'failed' || item.status === 'timeout')
  if (!failed.length) return undefined
  let reason: TransientFailureReason | undefined
  for (const item of failed) {
    const current = classifyTransientCommandFailure(item)
    if (!current) return undefined
    reason ??= current
  }
  return reason
}

export function sameTransientGateTuple(a: TransientGateTuple | undefined, b: TransientGateTuple): boolean {
  return Boolean(a && a.candidate_commit === b.candidate_commit && a.target_head === b.target_head && a.gate_stage === b.gate_stage)
}

/** Checks whether a scheduled transient retry for this tuple is still inside its backoff window or ready to run. */
export function evaluateTransientRetryWait(
  existing: TransientGateRetry | undefined,
  tuple: TransientGateTuple,
  nowMs: number,
): { action: 'wait'; retryAtMs: number } | { action: 'run'; consumePending: boolean } {
  if (!existing || !sameTransientGateTuple(existing, tuple) || !existing.pending) {
    return { action: 'run', consumePending: false }
  }
  const retryAtMs = Date.parse(existing.retry_at)
  if (Number.isFinite(retryAtMs) && nowMs < retryAtMs) {
    return { action: 'wait', retryAtMs }
  }
  return { action: 'run', consumePending: true }
}

/**
 * Decides whether a failed gate run schedules a bounded automatic retry or proceeds to normal failure persistence.
 * Retries are capped per `(candidate_commit, target_head, gate_stage)` tuple and persisted on the todo record.
 */
export function planTransientGateRetry(input: {
  existing: TransientGateRetry | undefined
  tuple: TransientGateTuple
  reason: TransientFailureReason | undefined
  nowMs: number
  backoffMs?: number
  maxRetries?: number
}): { action: 'retry'; next: TransientGateRetry } | { action: 'fail'; next?: TransientGateRetry } {
  const { existing, tuple, reason, nowMs, backoffMs = DEFAULT_TRANSIENT_RETRY_BACKOFF_MS, maxRetries = MAX_TRANSIENT_GATE_RETRIES } = input
  const matching = sameTransientGateTuple(existing, tuple) ? existing : undefined
  if (!reason) {
    return { action: 'fail', next: matching ? { ...matching, pending: false } : existing }
  }
  const used = matching?.attempts ?? 0
  if (used >= maxRetries) {
    return { action: 'fail', next: matching ? { ...matching, pending: false } : existing }
  }
  const next: TransientGateRetry = {
    candidate_commit: tuple.candidate_commit,
    target_head: tuple.target_head,
    gate_stage: tuple.gate_stage,
    attempts: used + 1,
    pending: true,
    reason,
    retry_at: new Date(nowMs + backoffMs).toISOString(),
  }
  return { action: 'retry', next }
}

export type BlockerTicketSnapshot = Pick<TicketView, 'key' | 'status' | 'updated_at' | 'history' | 'meta'>

/**
 * Builds a deterministic signature when a ticket declares at least one `blocked_by` dependency
 * and every blocker is currently `done`. Returns undefined if there are no blockers or any is not `done`.
 */
export function doneBlockersSignature(
  blockedBy: readonly string[],
  lookup: (key: string) => BlockerTicketSnapshot | undefined,
): string | undefined {
  if (!blockedBy.length) return undefined
  const entries: string[] = []
  for (const key of [...new Set(blockedBy)].sort((a, b) => a.localeCompare(b, 'en'))) {
    const blocker = lookup(key)
    if (!blocker || blocker.status !== 'done') return undefined
    const doneEntry = blocker.history.findLast(entry => entry.action === 'transition' && entry.to_status === 'done')
    const receipt = doneEntry?.id ?? blocker.updated_at
    const commit = blocker.meta?.commit ?? ''
    entries.push(`${key}:${receipt}:${commit}`)
  }
  return entries.join(',')
}

export interface UnblockedIntegrationPlan {
  blockerSignature: string
  failureId: string
  commit: string
  intent: string
  needsUnblock: boolean
}

/**
 * Decides whether a ticket previously suspended or blocked by `integration_ci_failed` with
 * `blocked_by` dependencies should automatically re-enter clean rebase and formal gate re-verification.
 */
export function planUnblockedIntegrationReverify(input: {
  ticket: TicketView
  todo: Pick<RuntimeTodoRecord, 'id' | 'ticket_key' | 'status' | 'attempt' | 'worktree_id' | 'worktree_path' | 'candidate_commit' | 'worker_round_id' | 'spec_retry' | 'delivery_intent' | 'unblocked_reverify'>
  lookupBlocker: (key: string) => BlockerTicketSnapshot | undefined
  hasProjectCi: boolean
  worktreeIntact: boolean
}): UnblockedIntegrationPlan | undefined {
  const { ticket, todo, lookupBlocker, hasProjectCi, worktreeIntact } = input
  const meta = ticket.meta
  if (!meta || !worktreeIntact || !todo.worktree_path) return undefined
  if (!['blocked', 'in_progress', 'in_review'].includes(ticket.status)) return undefined
  if (todo.status !== 'blocked' && todo.status !== 'awaiting_bot') return undefined
  if (todo.spec_retry || todo.delivery_intent) return undefined
  if (ticket.key !== todo.ticket_key || meta.todo_id !== todo.id || meta.attempts !== todo.attempt || meta.worktree_id !== todo.worktree_id) {
    return undefined
  }
  if (meta.pending_cleanup || meta.pending_instruction || meta.review_summary) return undefined
  if (meta.worker_request && meta.worker_request.id !== todo.worker_round_id) return undefined
  if (ticket.status !== 'blocked' && meta.escalation) return undefined
  if (meta.last_failure?.code !== 'integration_ci_failed') return undefined
  const failureId = ticket.history.findLast(entry => entry.field === 'last_failure')?.id
  if (!failureId) return undefined
  const commit = todo.candidate_commit
  if (!commit) return undefined
  const hasExecutableGate = ticket.spec_tests.some(test => test.command?.trim()) || hasProjectCi
  if (!hasExecutableGate) return undefined
  const blockerSignature = doneBlockersSignature(ticket.blocked_by, lookupBlocker)
  if (!blockerSignature) return undefined
  if (todo.unblocked_reverify === blockerSignature) return undefined
  return {
    blockerSignature,
    failureId,
    commit,
    intent: reviewIntentHash(ticket),
    needsUnblock: ticket.status === 'blocked',
  }
}
