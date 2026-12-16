import { hasInboxDecision, needsReview } from '../channel.ts'
import type { TicketQueueRow, TicketSummary } from './ticket-types.ts'

/** The fields the queue uses, shared by daemon reads and confirmed Web writes. */
export function ticketQueueRow(ticket: TicketSummary & { activeKind?: 'ci' | 'bot' }): TicketQueueRow {
  const { key, title, project, type, status, priority, env, updated_at, completed_at, labels, syncState, inboxVisible, meta, decisionCard } = ticket
  const activeSessions = ticket.sessions?.filter(session => session.status === 'running' &&
    (session.kind === 'router-worker' || session.kind === 'worker' || session.kind === 'reviewer')).length ?? 0
  const automation = !activeSessions && status === 'in_progress' && (meta?.todo_id || meta?.pending_instruction?.kind === 'approve')
  const bot = ticket.sessions?.some(session => session.status === 'running' && session.kind === 'story-bot')
  const activeKind = ticket.activeKind ?? (bot ? 'bot' : activeSessions ? 'agent' : automation ? 'ci' : undefined)
  const pending = ticket.proposals?.filter(proposal => proposal.status === 'pending').map(proposal => proposal.created_at).sort()[0]
  const reviewNeeded = inboxVisible !== false && (needsReview(ticket) || hasInboxDecision(ticket) || pending !== undefined)
  const blockedReason = ticket.blocked_reason || meta?.escalation?.summary
  const attentionSince = pending ?? meta?.escalation?.escalatedAt
  return {
    key, title, project, type, status, priority, env, updated_at, labels, syncState, inboxVisible, activeSessions,
    ...(activeKind && { activeKind }),
    ...(automation && { automation: true }),
    ...(ticket.upstream_paused ? { upstream_paused: ticket.upstream_paused } : meta?.last_failure && { gateFailed: true }),
    ...(reviewNeeded && { reviewNeeded: true }),
    ...(decisionCard && { decision: { channelId: decisionCard.channelId, messageId: decisionCard.messageId,
      cardIndex: decisionCard.cardIndex, prompt: decisionCard.card.prompt } }),
    ...(attentionSince && { attentionSince }),
    ...(completed_at && { completed_at }),
    ...(ticket.blocked_by.length > 0 && { blockedBy: ticket.blocked_by }),
    ...(status === 'blocked' && blockedReason && { blockedReason: blockedReason.slice(0, 240) }),
    ...(status === 'cancelled' && ticket.cancelled_reason && { cancelledReason: ticket.cancelled_reason.slice(0, 240) }),
  }
}
