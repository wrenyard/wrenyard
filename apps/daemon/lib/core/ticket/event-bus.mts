import type { EscalationInput, TicketComment, TicketStatus, TicketView } from './types.mts'

export const TICKET_EVENT_NAMES = ['ticket.created', 'ticket.chat.report', 'ticket.status_changed', 'ticket.escalated', 'ticket.commented'] as const
export type TicketEventName = typeof TICKET_EVENT_NAMES[number]
export type TicketCommentEvent = { type: 'ticket.commented'; ticket: TicketView; commentId: string; author: string; body: string }
export type TicketEvent = { ticket: TicketView } & (
  | TicketCommentEvent
  | ({ type: 'ticket.escalated'; ticketKey: string; project: string | null; title: string } & EscalationInput)
  | { type: 'ticket.created' }
  | { type: 'ticket.status_changed'; from: TicketStatus; to: TicketStatus }
  | { type: 'ticket.chat.report'; report: string; messageId: string }
)

export function commentEvent(ticket: TicketView, { id, author, body }: TicketComment): TicketCommentEvent {
  return { type: 'ticket.commented', ticket, commentId: id, author, body }
}

/** The same committed escalation drives observers and root-channel delivery retries. */
export function escalationEvent(ticket: TicketView): Extract<TicketEvent, { type: 'ticket.escalated' }> {
  const { reason, summary, suggestedOptions } = ticket.meta!.escalation!
  return { type: 'ticket.escalated', ticket, ticketKey: ticket.key, project: ticket.project, title: ticket.title,
    reason, summary, suggestedOptions }
}

/** Owned by one daemon workspace. A subscriber failure cannot undo a committed mutation. */
export class TicketEventBus {
  private readonly listeners = new Set<(event: TicketEvent) => void>()

  subscribe(listener: (event: TicketEvent) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  publish(event: TicketEvent) {
    for (const listener of this.listeners) {
      try { listener(event) } catch (error) { console.warn(`Could not handle ${event.type} for ${event.ticket.key}`, error) }
    }
  }
}
