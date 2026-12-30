import { hasInboxDecision, needsReview } from '../channel.ts'
import { isAwaitingDecision } from '../common/index.ts'
import type { TicketLiveStage, TicketQueueRow, TicketSummary } from './ticket-types.ts'

const MERGE_CONFLICT_CODES: readonly string[] = ['integration_conflict', 'rebase_conflict']

type QueueActivity = Pick<TicketQueueRow, 'activeKind' | 'activeStage'>

export function ticketQueueActivity(kind: TicketLiveStage['kind']): QueueActivity {
  switch (kind) {
    case 'worker': case 'reviewer': case 'planner': return { activeKind: 'agent' }
    case 'ticket_bot': return { activeKind: 'bot' }
    case 'spec_tests': case 'project_ci': case 'acceptance': return { activeKind: 'ci' }
    case 'preflight': case 'rebase': case 'merge': case 'cleanup': return { activeKind: 'preparing', activeStage: kind }
    case 'waiting_lock': case 'waiting_backoff': return { activeKind: 'system_wait', activeStage: kind }
  }
}

/** The fields the queue uses, shared by daemon reads and confirmed Web writes. */
export function ticketQueueRow(ticket: TicketSummary & QueueActivity): TicketQueueRow {
  const { key, title, project, type, status, priority, env, parent, updated_at, completed_at, labels, syncState, inboxVisible, meta, decisionCard,
    projectChannelId, projectThreadRootId } = ticket
  const activeSessions = ticket.sessions?.filter(session => session.status === 'running' &&
    (session.kind === 'router-worker' || session.kind === 'worker' || session.kind === 'reviewer' || session.kind === 'planner')).length ?? 0
  const automation = !activeSessions && status === 'in_progress' && !isAwaitingDecision(ticket) && meta?.todo_id
  const bot = ticket.sessions?.some(session => session.status === 'running' && session.kind === 'story-bot')
  const activeKind = ticket.activeKind ?? (bot ? 'bot' : activeSessions ? 'agent' : undefined)
  const reviewNeeded = inboxVisible !== false && (needsReview(ticket) || hasInboxDecision(ticket))
  const blockedReason = ticket.blocked_reason || meta?.escalation?.summary
  const attentionSince = meta?.escalation?.escalatedAt
  return {
    key, title, project, type, status, priority, env, updated_at, labels, syncState, inboxVisible, activeSessions,
    ...(parent && { parent }),
    ...(activeKind && { activeKind }),
    ...(ticket.activeStage && { activeStage: ticket.activeStage }),
    ...(automation && { automation: true }),
    ...(ticket.run_state && { run_state: ticket.run_state }),
    ...(ticket.waitingReason && { waitingReason: ticket.waitingReason }),
    ...(ticket.waitingDetail && { waitingDetail: ticket.waitingDetail }),
    ...(ticket.upstream_paused ? { upstream_paused: ticket.upstream_paused } : meta?.last_failure && {
      gateFailed: true, ...(MERGE_CONFLICT_CODES.includes(meta.last_failure.code) && { mergeConflict: true }) }),
    ...(reviewNeeded && { reviewNeeded: true }),
    ...(decisionCard && { decision: { channelId: decisionCard.channelId, threadRootId: decisionCard.threadRootId, messageId: decisionCard.messageId,
      cardIndex: decisionCard.cardIndex, prompt: decisionCard.card.prompt } }),
    ...(projectChannelId && { projectChannelId }),
    ...(projectThreadRootId && { projectThreadRootId }),
    ...(attentionSince && { attentionSince }),
    ...(completed_at && { completed_at }),
    ...(ticket.blocked_by.length > 0 && { blockedBy: ticket.blocked_by }),
    ...(status === 'blocked' && blockedReason && { blockedReason: blockedReason.slice(0, 240) }),
    ...(status === 'blocked' && ticket.blocked_kind && { blocked_kind: ticket.blocked_kind }),
    ...(status === 'blocked' && ticket.blocked_severity && { blocked_severity: ticket.blocked_severity }),
    ...(status === 'blocked' && ticket.auto_resume && { auto_resume: ticket.auto_resume }),
    ...(status === 'cancelled' && ticket.cancelled_reason && { cancelledReason: ticket.cancelled_reason.slice(0, 240) }),
  }
}
