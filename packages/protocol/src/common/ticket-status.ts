export const TICKET_TYPES = ['epic', 'story', 'task', 'bug', 'subtask'] as const
export const TICKET_STATUSES = ['backlog', 'todo', 'in_progress', 'blocked', 'done', 'cancelled'] as const
export const TICKET_CREATION_STATUSES = ['backlog', 'todo'] as const
export const TICKET_STATUS_LABELS = {
  backlog: '未启动', todo: '待处理', in_progress: '进行中', blocked: '受阻', done: '已完成', cancelled: '已取消',
} as const satisfies Record<TicketStatus, string>

export type TicketType = typeof TICKET_TYPES[number]

const taskOutcome = { label: '任务单', done: '任务已完成', closed: '任务已关闭' }
export const ticketOutcomeLabels = {
  story: { label: '用户故事', done: '用户故事已完成', closed: '用户故事已关闭' },
  bug: { label: '缺陷单', done: '缺陷已修复', closed: '缺陷已关闭' },
  task: taskOutcome,
  subtask: taskOutcome,
  epic: { label: '史诗', done: '史诗已完成', closed: '史诗已关闭' },
} as const satisfies Record<TicketType, { label: string; done: string; closed: string }>
export type TicketStatus = typeof TICKET_STATUSES[number]
export type TicketCreationStatus = typeof TICKET_CREATION_STATUSES[number]

/** Older ticket files, history entries and devices can still carry the retired review status. */
export type RecordedTicketStatus = TicketStatus | 'in_review'
/** Retired transition targets that callers can still send. */
export const RETIRED_TICKET_TARGETS = ['in_review', 'awaiting_acceptance'] as const

export function currentTicketStatus(status: RecordedTicketStatus): TicketStatus
export function currentTicketStatus(status: string): string
export function currentTicketStatus(status: string): string {
  return status === 'in_review' ? 'in_progress' : status
}

export function isRetiredTicketTarget(status: string): status is typeof RETIRED_TICKET_TARGETS[number] {
  return (RETIRED_TICKET_TARGETS as readonly string[]).includes(status)
}

export function retiredTicketTargetMessage(status: string): string {
  return `状态 ${status} 已移除。单据保持进行中（in_progress），验收通过后直接流转到 done。`
}

/** The status change to show for a history entry. Undefined when both ends are the same status today. */
export function shownTransition(entry: { from_status?: RecordedTicketStatus; to_status?: RecordedTicketStatus }): { from: TicketStatus; to: TicketStatus } | undefined {
  if (!entry.from_status || !entry.to_status) return undefined
  const from = currentTicketStatus(entry.from_status)
  const to = currentTicketStatus(entry.to_status)
  return from === to ? undefined : { from, to }
}

/** Set while the candidate or failure of a Router ticket waits for the project channel or a person. */
export interface AwaitingDecision {
  at: string
  actor: string
  reason?: string
}

/** Whether automation must leave the ticket alone until its pending decision is made. */
export function isAwaitingDecision(ticket: { status: string; meta?: { awaiting_decision?: unknown } | null }): boolean {
  return ticket.status === 'in_progress' && !!ticket.meta?.awaiting_decision
}

type ReviewableTicket = { type?: TicketType; status: string; meta?: { todo_id?: string | null; awaiting_decision?: unknown } | null }

/** Whether a verdict applies now: the ticket awaits a decision, or a person runs its work without the Router. */
export function acceptsVerdict(ticket: ReviewableTicket): boolean {
  return isAwaitingDecision(ticket) ||
    ticket.status === 'in_progress' && !(ticket.type && canPlanTicket(ticket.type)) && !ticket.meta?.todo_id
}

type LegacyTicket = ReviewableTicket & { updated_at?: string; history?: unknown }

/** Reads a record that still carries the review status. The input stays unchanged. */
export function currentTicket<T extends LegacyTicket>(ticket: T): T {
  if (ticket.status !== 'in_review') return ticket
  const current = { ...ticket, status: 'in_progress' }
  if (!ticket.meta?.todo_id || ticket.type && canPlanTicket(ticket.type)) return current
  const entry = Array.isArray(ticket.history) ? ticket.history.findLast(item => item?.action === 'transition' && item.to_status === 'in_review') : undefined
  const awaiting: AwaitingDecision = { at: entry?.timestamp ?? ticket.updated_at ?? '', actor: entry?.actor ?? 'system',
    ...(entry?.reason && { reason: entry.reason }) }
  return { ...current, meta: { ...ticket.meta, awaiting_decision: ticket.meta.awaiting_decision ?? awaiting } }
}

export function canPlanTicket(type: TicketType): boolean {
  return type === 'story' || type === 'epic'
}

export function defaultTicketStatus(type: TicketType): TicketCreationStatus {
  return canPlanTicket(type) ? 'backlog' : 'todo'
}

const transitions: Record<TicketStatus, readonly TicketStatus[]> = {
  backlog: ['todo', 'blocked'],
  todo: ['backlog', 'in_progress', 'blocked', 'cancelled'],
  in_progress: ['todo', 'blocked', 'done', 'cancelled'],
  blocked: ['backlog', 'todo', 'in_progress', 'cancelled'],
  done: ['todo', 'in_progress'],
  cancelled: ['todo', 'in_progress'],
}

export const storyTransitions: Record<TicketStatus, readonly TicketStatus[]> = {
  backlog: ['in_progress', 'done', 'cancelled'],
  in_progress: ['done', 'cancelled'],
  done: [],
  cancelled: [],
  todo: [],
  blocked: [],
}

/** Epics keep the reversible planning lifecycle so their Stories can be replanned. */
export const epicTransitions: Record<TicketStatus, readonly TicketStatus[]> = {
  backlog: ['in_progress', 'done', 'cancelled'],
  in_progress: ['backlog', 'done', 'cancelled'],
  done: ['in_progress', 'backlog'],
  cancelled: ['in_progress', 'backlog'],
  todo: [],
  blocked: [],
}

export function ticketStatusDestinations(type: TicketType, status: TicketStatus): readonly TicketStatus[] {
  if (type === 'story') return storyTransitions[status]
  if (type === 'epic') return epicTransitions[status]
  // Existing execution tickets can leave backlog without a data migration.
  if (status === 'backlog') return ['todo', 'in_progress', 'blocked', 'done', 'cancelled']
  return transitions[status].filter(to => to !== 'backlog')
}
