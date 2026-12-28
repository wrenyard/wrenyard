import { reviewIntentHash } from '../../apps/daemon/lib/core/ticket/intent-tree.mts'
import type { TicketBoard } from '../../apps/daemon/lib/core/ticket/store.mts'
import type { AcceptanceArtifactMeta } from '../../apps/daemon/lib/core/ticket/types.mts'

/** Seed the persisted verdict for recovery tests that start after review and before CI. */
export function recordReviewedWork(board: TicketBoard, key: string) {
  const ticket = board.view(key)
  const commit = ticket.meta?.candidate_commit
  if (!commit) throw new Error(`No worker commit for ${key}`)
  return board.recordReview(key, commit, reviewIntentHash(ticket), {
    decisionNeeded: false, whatChanged: 'Recorded work', whatVerified: 'Inspected the worktree', reason: 'Fixture verdict',
  }, ticket.meta?.acceptance_evidence ?? [])
}

/** Apply the Router receipt for tests that start with an already merged execution ticket. */
export function recordMerge(board: TicketBoard, key: string, evidence: AcceptanceArtifactMeta[] = []) {
  return board.completeDelivery(key, {}, {
    candidate: 'abcd1234', commit: 'abcd1234', mergedBranch: 'main', released: true, evidence,
  })
}
