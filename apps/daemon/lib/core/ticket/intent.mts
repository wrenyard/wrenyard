import { projectBotId, rootProjectOf } from '@wrenyard/protocol/channel'
import { TicketError, type Ticket } from './types.mts'

type Node = Pick<Ticket, 'key' | 'type' | 'parent'>

export function isHumanActor(actor: string, isRegisteredBot?: (id: string) => boolean): boolean {
  const id = actor.trim()
  if (id === 'local' || id === 'human') return true
  return Boolean(id) && !/^(?:system|router|agent|bot|story-bot|ticket-bot|worker|planner|reviewer|session)(?:$|:)/.test(id) && !isRegisteredBot?.(id)
}

export function requireHuman(actor: string, isRegisteredBot?: (id: string) => boolean) {
  if (!isHumanActor(actor, isRegisteredBot)) throw new TicketError('forbidden_actor', '此操作需要由人类确认。')
}

/** The Bot that owns the channel of the ticket's root project. */
export function isProjectBot(project: string | null, actor: string): boolean {
  const root = rootProjectOf(project)
  return root !== undefined && actor === `bot:${projectBotId(root)}`
}

export function guardIntent(ticket: Ticket, actor: string, isRegisteredBot?: (id: string) => boolean) {
  if (isHumanActor(actor, isRegisteredBot)) return
  if (ticket.type === 'epic') throw new TicketError('epic_requires_human', 'Epic 必须由人亲自编辑')
  if (ticket.type === 'story') throw new TicketError('forbidden_actor', 'Story 需求只能由人修改；本项目的频道 Bot 可修改未启动 Story 的标题、结构化字段和验收定义。')
}

/** Who sent an instruction, as recorded in the ticket history. */
export function instructionActor(ticket: Pick<Ticket, 'history'>, id: string): string | undefined {
  return ticket.history.findLast(entry => entry.instruction?.id === id)?.actor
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
