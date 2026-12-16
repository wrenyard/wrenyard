import { TicketError, type Ticket } from './types.mts'

type Node = Pick<Ticket, 'key' | 'type' | 'parent'>

export function isHumanActor(actor: string, isRegisteredBot?: (id: string) => boolean): boolean {
  const id = actor.trim()
  if (id === 'local' || id === 'human') return true
  return Boolean(id) && !['system', 'router', 'ticket-bot', 'worker', 'session'].includes(id) &&
    !/^(?:bot|story-bot|ticket-bot|worker|planner):/.test(id) && !isRegisteredBot?.(id)
}

/** Only tasks, subtasks and bugs execute. A subtask runs inside its nearest task or bug. Epics and Stories never execute. */
export function executionUnitOf(ticket: Node, tickets: ReadonlyMap<string, Node>): string | undefined {
  if (ticket.type === 'epic' || ticket.type === 'story') return undefined
  if (ticket.type === 'subtask') {
    for (const ancestor of ancestors(ticket, tickets)) {
      if (ancestor.type === 'task' || ancestor.type === 'bug') return ancestor.key
      if (ancestor.type === 'story' || ancestor.type === 'epic') break
    }
  }
  return ticket.key
}

/** The Story a task, subtask or bug was planned under, when any. */
export function storyOf(ticket: Node, tickets: ReadonlyMap<string, Node>): string | undefined {
  if (ticket.type === 'epic' || ticket.type === 'story') return undefined
  for (const ancestor of ancestors(ticket, tickets)) {
    if (ancestor.type === 'story') return ancestor.key
    if (ancestor.type === 'epic') return undefined
  }
}

/** The parent chain of a ticket, nearest first. */
export function* ancestors<T extends Node>(ticket: T, tickets: ReadonlyMap<string, T>): Generator<T> {
  const seen = new Set([ticket.key])
  let ancestor = ticket.parent && tickets.get(ticket.parent)
  while (ancestor) {
    if (seen.has(ancestor.key)) throw new TicketError('link_cycle', `Cyclic ticket parent at ${ancestor.key}.`)
    seen.add(ancestor.key)
    yield ancestor
    ancestor = ancestor.parent && tickets.get(ancestor.parent)
  }
}
