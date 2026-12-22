export const TICKET_TYPES = ['epic', 'story', 'task', 'bug', 'subtask'] as const
export const TICKET_STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done', 'cancelled'] as const
export const TICKET_CREATION_STATUSES = ['backlog', 'todo'] as const
export const TICKET_STATUS_LABELS = {
  backlog: '未启动', todo: '待处理', in_progress: '进行中', in_review: '待审核', blocked: '受阻', done: '已完成', cancelled: '已取消',
} as const satisfies Record<TicketStatus, string>

export type TicketType = typeof TICKET_TYPES[number]
export type TicketStatus = typeof TICKET_STATUSES[number]
export type TicketCreationStatus = typeof TICKET_CREATION_STATUSES[number]

export function canPlanTicket(type: TicketType): boolean {
  return type === 'story' || type === 'epic'
}

export function defaultTicketStatus(type: TicketType): TicketCreationStatus {
  return canPlanTicket(type) ? 'backlog' : 'todo'
}

const transitions: Record<TicketStatus, readonly TicketStatus[]> = {
  backlog: ['todo', 'blocked'],
  todo: ['backlog', 'in_progress', 'blocked', 'cancelled'],
  in_progress: ['todo', 'in_review', 'blocked', 'done', 'cancelled'],
  in_review: ['in_progress', 'blocked', 'done', 'cancelled'],
  blocked: ['backlog', 'todo', 'in_progress', 'in_review', 'cancelled'],
  done: ['todo', 'in_progress'],
  cancelled: ['todo', 'in_progress'],
}

export const storyTransitions: Record<TicketStatus, readonly TicketStatus[]> = {
  backlog: ['in_progress', 'done', 'cancelled'],
  in_progress: ['done', 'cancelled'],
  done: [],
  cancelled: [],
  todo: [],
  in_review: [],
  blocked: [],
}

/** Epics keep the reversible planning lifecycle so their Stories can be replanned. */
export const epicTransitions: Record<TicketStatus, readonly TicketStatus[]> = {
  backlog: ['in_progress', 'done', 'cancelled'],
  in_progress: ['backlog', 'done', 'cancelled'],
  done: ['in_progress', 'backlog'],
  cancelled: ['in_progress', 'backlog'],
  todo: [],
  in_review: [],
  blocked: [],
}

export function ticketStatusDestinations(type: TicketType, status: TicketStatus): readonly TicketStatus[] {
  if (type === 'story') return storyTransitions[status]
  if (type === 'epic') return epicTransitions[status]
  // Existing execution tickets can leave backlog without a data migration.
  if (status === 'backlog') return ['todo', 'in_progress', 'blocked', 'done', 'cancelled']
  return transitions[status].filter(to => to !== 'backlog')
}
