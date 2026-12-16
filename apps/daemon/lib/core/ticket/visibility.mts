import { canPlanTicket } from '@wrenyard/protocol/common'
import { hostDisplayName } from '../project/loader.mts'
import { isProjectVisible } from '../project/visibility.mts'
import type { Ticket, TicketSessionRef } from './types.mts'

export function matchesTicketEnv(env: string | undefined, localEnv: string): boolean {
  return !env || hostDisplayName(env).toLowerCase() === hostDisplayName(localEnv).toLowerCase()
}

/** A shared Story without an env is visible everywhere, but an unowned planner cannot be resumed. */
export function isLocalPlanner(ref: TicketSessionRef, localEnv: string): boolean {
  const env = ref.planner?.env
  return ref.kind === 'planner' && typeof env === 'string' && !!env && matchesTicketEnv(env, localEnv)
}

export function isTicketNotificationVisible(ticket: Pick<Ticket, 'project' | 'type' | 'env'>,
  projects: ReadonlySet<string> | null, localEnv: string): boolean {
  return isProjectVisible(ticket.project, projects) && (canPlanTicket(ticket.type) || matchesTicketEnv(ticket.env, localEnv))
}
