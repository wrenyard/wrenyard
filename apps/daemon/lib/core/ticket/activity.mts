import { hasInboxDecision } from '@wrenyard/protocol/channel'
import { isAwaitingDecision } from '@wrenyard/protocol/common'
import type { ActivityItem, BotAlertActivity, TicketActivityParams, TicketActivityResult } from '@wrenyard/protocol/daemon'
import { entersReview } from './state-machine.mts'
import { TicketError, type Ticket, type TicketSummary } from './types.mts'

export function ticketActivity(tickets: readonly { ticket: Ticket; review: TicketSummary }[],
  { since, limit = 50 }: TicketActivityParams, now = Date.now(), alerts: readonly BotAlertActivity[] = []): TicketActivityResult {
  const cutoff = since === undefined ? now - 7 * 86_400_000 : Date.parse(since)
  if (!Number.isFinite(cutoff)) throw new TicketError('invalid_argument', 'Activity since must be an ISO timestamp.')
  const items: ActivityItem[] = alerts.filter(alert => Date.parse(alert.at) >= cutoff)
  for (const { ticket, review } of tickets) {
    if (ticket.type === 'epic') continue
    const fields = { ticketKey: ticket.key, ticketType: ticket.type, title: ticket.title }
    const awaiting = isAwaitingDecision(ticket)
    let entered: (typeof ticket.history)[number] | undefined
    for (const entry of ticket.history) {
      if (awaiting ? entersReview(entry) : entry.action === 'transition' && entry.to_status === ticket.status) entered = entry
      if (entry.action !== 'transition') continue
      if (entry.to_status !== 'done' || !(Date.parse(entry.timestamp) >= cutoff)) continue
      const closed = entry.resolution === 'wontfix' || entry.resolution === 'duplicate'
      items.push({ ...fields, id: `${ticket.key}:${entry.id}`, at: entry.timestamp, kind: 'done', detail: closed ? '已关闭' : '已完成' })
    }
    if (!hasInboxDecision(review)) continue
    const at = entered?.timestamp ?? ticket.updated_at
    if (!(Date.parse(at) >= cutoff)) continue
    const card = review.decisionCard
    const escalation = ticket.meta?.escalation
    const identity = card ? `${card.messageId}:${card.cardIndex}` : escalation?.threadRootId ?? entered?.id ?? at
    items.push({ ...fields, id: `${ticket.key}:review:${identity}`, kind: 'review', at, detail: escalation?.summary || '待验收' })
  }
  return { items: items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, Math.min(limit, 200)) }
}
