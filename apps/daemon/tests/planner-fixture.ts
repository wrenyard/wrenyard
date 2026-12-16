import { randomUUID } from 'node:crypto'
import type { TicketBoard } from '../lib/core/ticket/store.mts'

/** A running planner at the board boundary, without starting an external process. */
export function openPlanner(board: TicketBoard, key: string) {
  const sessionId = randomUUID()
  const { stories } = board.sync(key, 'local', undefined, undefined, { sessionId, model: 'fixture/planner', entry: 'ui' })
  const ticket = board.updateSession(key, { sessionId, status: 'running' }, 'session')
  return { ticket, stories, actor: `planner:${key}`, plannerSessionId: sessionId }
}
