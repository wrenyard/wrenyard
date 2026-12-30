import { canPlanTicket, defaultTicketStatus, isAwaitingDecision, ticketStatusDestinations } from '@wrenyard/protocol/common'
import { REOPEN_SOURCES, TicketError, type ReopenTarget, type Ticket, type TicketHistoryEntry, type TicketStatus, type TicketResolution, type TicketType } from './types.mts'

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

export function transition(ticket: Ticket, to: TicketStatus, lookup: (key: string) => Ticket, resolution?: TicketResolution, reason?: string, delivering = false, completing?: ReadonlySet<string>, ignoreChecks = false): void {
  guardBacklog(ticket.type, to)
  const destinations = ticketStatusDestinations(ticket.type, ticket.status)
  if (ticket.type === 'story' && (ticket.status === to || !destinations.includes(to))) {
    throw new TicketError('invalid_transition', `Story 流转为强制单向，${ticket.status} 不可流转到 ${to}。允许目标：${destinations.join('、') || '无'}。`)
  }
  if (resolution && to !== 'done' && !(to === 'cancelled' && exceptionalClose(resolution))) {
    throw new TicketError('invalid_resolution', 'A resolution requires a transition to done.')
  }
  const awaiting = isAwaitingDecision(ticket)
  if (to === 'done' && !canPlanTicket(ticket.type) && !delivering) {
    throw new TicketError('invalid_transition', 'Use ticket.deliver to complete execution work.')
  }
  // Confirmed planning branches can include paused or unstarted planning tickets.
  const branchClose = completing?.has(ticket.key) && to === 'done' && (ticket.status === 'todo' || ticket.status === 'blocked')
  if (ticket.status === to || (!branchClose && !destinations.includes(to))) {
    throw new TicketError('invalid_transition', `Cannot move ${ticket.key} from ${ticket.status} to ${to}. Allowed destinations: ${destinations.join(', ')}.`)
  }
  if (to === 'done') {
    const open = ticket.blocked_by.filter(key => {
      if (completing?.has(key)) return false
      const status = lookup(key).status
      return status !== 'done' && status !== 'cancelled'
    })
    if (open.length) throw new TicketError('unresolved_blockers', `Resolve blocking tickets first: ${open.join(', ')}.`)
    const failed = ignoreChecks ? [] : ticket.spec_tests.filter(item => item.status === 'failed')
    if (failed.length) throw new TicketError('failed_spec_tests', `Resolve failed spec tests first: ${failed.map(item => item.id).join(', ')}.`)
    if (!ignoreChecks && (awaiting || delivering) && ticket.spec_tests.some(item => item.status === 'pending')) {
      throw new TicketError('pending_spec_tests', 'Resolve pending spec tests before delivery.')
    }
  }
  if (ticket.status === 'cancelled' && to !== 'cancelled') ticket.cancelled_reason = null
  ticket.status = to
  ticket.resolution = to === 'done' ? resolution ?? 'done' : to === 'cancelled' ? (resolution === 'duplicate' ? 'duplicate' : 'wontfix') : null
  ticket.blocked_reason = to === 'blocked' ? reason ?? null : null
  if (to !== 'blocked') {
    delete ticket.blocked_kind
    delete ticket.blocked_severity
    delete ticket.auto_resume
  }
}

/** Closed execution tickets start a new dispatch. Only Epics can resume planning. */
export function reopen(ticket: Ticket, to: ReopenTarget): void {
  if (ticket.type === 'story') {
    throw new TicketError('invalid_transition', 'Story 流转为强制单向，已关闭的 Story 不可重新打开；如需变更需求，请新建 Story 并通过 supersedes 取代旧 Story。')
  }
  guardBacklog(ticket.type, to)
  if (!(REOPEN_SOURCES as readonly TicketStatus[]).includes(ticket.status)) {
    throw new TicketError('invalid_transition', `Cannot reopen ${ticket.key} from ${ticket.status}. Reopen a ticket from ${REOPEN_SOURCES.join(', ')}.`)
  }
  const destinations = ticket.type === 'epic' ? ticketStatusDestinations(ticket.type, ticket.status) : ['todo']
  if (!(destinations as readonly string[]).includes(to)) {
    throw new TicketError('invalid_transition', `Cannot reopen ${ticket.key} to ${to}. Choose one of ${destinations.join(', ')}.`)
  }
  ticket.status = to
  ticket.resolution = null
  if (ticket.cancelled_reason !== undefined) ticket.cancelled_reason = null
  ticket.blocked_reason = null
  delete ticket.blocked_kind
  delete ticket.blocked_severity
  delete ticket.auto_resume
}
