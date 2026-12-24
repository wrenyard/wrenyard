import { acceptsVerdict, canPlanTicket, defaultTicketStatus, isAwaitingDecision, ticketStatusDestinations } from '@wrenyard/protocol/common'
import { REOPEN_SOURCES, REOPEN_TARGETS, TicketError, type ReopenTarget, type Ticket, type TicketHistoryEntry, type TicketStatus, type TicketResolution, type TicketType } from './types.mts'

/** Epics and Stories are planned in backlog; a caller that asks for todo gets the same. */
export function initialStatus(type: TicketType, status: TicketStatus = defaultTicketStatus(type)): TicketStatus {
  if (status !== 'todo' && status !== 'backlog') throw new TicketError('invalid_transition', 'Create tickets in backlog or todo.')
  return canPlanTicket(type) ? 'backlog' : 'todo'
}

function guardBacklog(type: TicketType, to: TicketStatus): void {
  if (to === 'backlog' && !canPlanTicket(type)) {
    throw new TicketError('invalid_transition', 'Backlog is only available for Story and Epic. Use blocked to pause a Task, Bug or Subtask.')
  }
}

/** Legacy resolutions for work closed without delivery. */
export function exceptionalClose(resolution: TicketResolution | null | undefined): boolean {
  return resolution === 'duplicate' || resolution === 'wontfix'
}

/** Whether a history entry handed the ticket to the project channel or a person. Older records moved it to `in_review`. */
export function entersReview(entry: TicketHistoryEntry): boolean {
  return entry.action === 'transition' && entry.to_status === 'in_review' || entry.field === 'awaiting_decision' && !!entry.to
}

export function transition(ticket: Ticket, to: TicketStatus, lookup: (key: string) => Ticket, resolution?: TicketResolution, reason?: string, close = false, delivering = false): void {
  guardBacklog(ticket.type, to)
  const destinations = ticketStatusDestinations(ticket.type, ticket.status)
  if (ticket.type === 'story' && (ticket.status === to || !destinations.includes(to))) {
    throw new TicketError('invalid_transition', `Story 流转为强制单向，${ticket.status} 不可流转到 ${to}。允许目标：${destinations.join('、') || '无'}。`)
  }
  if (resolution && to !== 'done' && !(to === 'cancelled' && exceptionalClose(resolution))) {
    throw new TicketError('invalid_resolution', 'A resolution requires a transition to done.')
  }
  const exceptional = exceptionalClose(resolution)
  const managed = !canPlanTicket(ticket.type) && ticket.meta?.todo_id != null
  const awaiting = isAwaitingDecision(ticket)
  // A managed ticket is delivered only through its delivery gate. One that awaits a decision can also close without delivery.
  if (managed && to === 'done' && !(awaiting ? delivering || exceptional : ticket.status === 'in_progress' ? delivering : close && exceptional)) {
    throw new TicketError('delivery_gate_unmet', 'Complete the managed ticket through its delivery gate.')
  }
  const legacyClose = !canPlanTicket(ticket.type) && close && exceptional && to === 'done' && ticket.status !== 'cancelled'
  if (ticket.status === to || (!legacyClose && !destinations.includes(to))) {
    throw new TicketError('invalid_transition', `Cannot move ${ticket.key} from ${ticket.status} to ${to}. Allowed destinations: ${destinations.join(', ')}.`)
  }
  if (to === 'done' && !(close && exceptional)) {
    const open = ticket.blocked_by.filter(key => {
      const status = lookup(key).status
      return status !== 'done' && status !== 'cancelled'
    })
    if (open.length) throw new TicketError('unresolved_blockers', `Resolve blocking tickets first: ${open.join(', ')}.`)
    const failed = ticket.spec_tests.filter(item => item.status === 'failed')
    if (failed.length) throw new TicketError('failed_spec_tests', `Resolve failed spec tests first: ${failed.map(item => item.id).join(', ')}.`)
    if ((awaiting || (managed && delivering)) && ticket.spec_tests.some(item => item.status === 'pending')) {
      throw new TicketError('pending_spec_tests', 'Resolve pending spec tests before delivery.')
    }
  }
  if (ticket.status === 'cancelled' && to !== 'cancelled') ticket.cancelled_reason = null
  ticket.status = to
  ticket.resolution = to === 'done' ? resolution ?? 'done' : to === 'cancelled' ? (resolution === 'duplicate' ? 'duplicate' : 'wontfix') : null
  ticket.blocked_reason = to === 'blocked' ? reason ?? null : null
}

/**
 * Sends a reviewed, delivered, blocked or cancelled ticket back for rework. Unlike an ordinary
 * transition it bypasses the Kanban matrix and the delivery gates, and leaves the
 * delivery bindings (todo, worktree, branch) for the caller to keep.
 */
export function reopen(ticket: Ticket, to: ReopenTarget): void {
  if (ticket.type === 'story') {
    throw new TicketError('invalid_transition', 'Story 流转为强制单向，已关闭的 Story 不可重新打开；如需变更需求，请新建 Story 并通过 supersedes 取代旧 Story。')
  }
  guardBacklog(ticket.type, to)
  if (!(REOPEN_SOURCES as readonly TicketStatus[]).includes(ticket.status) && !isAwaitingDecision(ticket) && !(to !== ticket.status && acceptsVerdict(ticket))) {
    throw new TicketError('invalid_transition', `Cannot reopen ${ticket.key} from ${ticket.status}. Reopen a ticket from ${REOPEN_SOURCES.join(', ')}.`)
  }
  const destinations = canPlanTicket(ticket.type) ? ticketStatusDestinations(ticket.type, ticket.status) : REOPEN_TARGETS
  if (!(destinations as readonly string[]).includes(to)) {
    throw new TicketError('invalid_transition', `Cannot reopen ${ticket.key} to ${to}. Choose one of ${destinations.join(', ')}.`)
  }
  ticket.status = to
  ticket.resolution = null
  if (ticket.cancelled_reason !== undefined) ticket.cancelled_reason = null
  ticket.blocked_reason = null
}
