import { canPlanTicket } from '../common/index.ts'
import type { TicketQueueRow } from './ticket-types.ts'

/** How long a ticket in progress may stay without any activity before a person has to look at it. */
export const TICKET_IDLE_GRACE_MS = 60_000

/** What the device of a ticket can observe while it moves on or will continue on its own. */
export const TICKET_RUN_PHASES = ['coding', 'verifying', 'delivering', 'reviewing', 'bot_working', 'paused_recoverable'] as const

/** The progress of an execution ticket in progress. Only the device that owns the ticket reports it. */
export interface TicketRunState {
  /** Absent while nothing works on the ticket and nothing is scheduled to continue it. */
  phase?: typeof TICKET_RUN_PHASES[number]
  /** When the last activity ended or the current cooldown ends. Absent while the ticket is not waiting for anybody. */
  idle_since?: string
  /** The channel topic in which the project Bot handles the ticket. */
  topic?: { channelId: string; threadRootId: string }
}

/** `advancing` is a ticket in progress whose current work is unknown, or that became idle within the grace period. */
export type TicketPhase = NonNullable<TicketRunState['phase']> | 'decision' | 'error' | 'stalled_idle' | 'advancing'

type PhaseRow = Pick<TicketQueueRow, 'type' | 'status' | 'decision' | 'gateFailed' | 'run_state'>

/** The last moment at which an idle ticket still counts as advancing. */
export function ticketIdleDeadline(row: Pick<PhaseRow, 'status' | 'run_state'>): number | undefined {
  const since = row.status === 'in_progress' ? row.run_state?.idle_since : undefined
  return since === undefined ? undefined : Date.parse(since) + TICKET_IDLE_GRACE_MS
}

/** The one phase of an unfinished execution ticket at `now`. Undefined for a ticket that has not started, is closed or only plans work. */
export function ticketPhase(row: PhaseRow, now: number): TicketPhase | undefined {
  if (canPlanTicket(row.type) || row.status !== 'in_progress' && row.status !== 'blocked') return undefined
  if (row.decision) return 'decision'
  if (row.status === 'blocked') return 'error'
  const deadline = ticketIdleDeadline(row)
  if (deadline !== undefined && now > deadline) return row.gateFailed ? 'error' : 'stalled_idle'
  return row.run_state?.phase ?? 'advancing'
}
