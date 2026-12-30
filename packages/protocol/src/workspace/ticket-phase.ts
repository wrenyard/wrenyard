import { canPlanTicket } from '../common/index.ts'
import { TICKET_BLOCKED_SEVERITY, type TicketQueueRow, type TicketSeverity } from './ticket-types.ts'

/** How long a ticket in progress may stay without any activity before a person has to look at it. */
export const TICKET_IDLE_GRACE_MS = 60_000

/** What the device of a ticket can observe while it moves on or waits to continue on its own. */
export const TICKET_RUN_PHASES = ['cooking', 'reviewing', 'merging', 'waiting'] as const
export type TicketRunPhase = typeof TICKET_RUN_PHASES[number]

const LEGACY_RUN_PHASE_MAP: Record<string, TicketRunPhase> = {
  cooking: 'cooking',
  coding: 'cooking',
  reviewing: 'reviewing',
  bot_working: 'reviewing',
  verifying: 'reviewing',
  merging: 'merging',
  delivering: 'merging',
  waiting: 'waiting',
  paused_recoverable: 'waiting',
}

/** Normalizes current and legacy device phase names onto the four canonical run phases. */
export function normalizeRunPhase(phase: string | undefined): TicketRunPhase | undefined {
  return phase ? LEGACY_RUN_PHASE_MAP[phase] : undefined
}

/** The progress of an execution ticket in progress. Only the device that owns the ticket reports it. */
export interface TicketRunState {
  /** Absent while nothing works on the ticket and nothing is scheduled to continue it. */
  phase?: TicketRunPhase
  /** When the last activity ended or the current cooldown ends. Absent while the ticket is not waiting for anybody. */
  idle_since?: string
  /** The channel topic in which the project Bot handles the ticket. */
  topic?: { channelId: string; threadRootId: string }
}

/** `advancing` is a ticket in progress whose current work is unknown, or that became idle within the grace period. */
export type TicketPhase = TicketRunPhase | 'decision' | 'warning' | 'error' | 'stalled_idle' | 'advancing'

type PhaseRow = Pick<TicketQueueRow, 'type' | 'status' | 'decision' | 'gateFailed' | 'mergeConflict' | 'run_state' | 'blocked_kind' | 'blocked_severity' | 'waitingReason'>

/** The last moment at which an idle ticket still counts as advancing. */
export function ticketIdleDeadline(row: Pick<PhaseRow, 'status' | 'run_state'>): number | undefined {
  const since = row.status === 'in_progress' ? row.run_state?.idle_since : undefined
  return since === undefined ? undefined : Date.parse(since) + TICKET_IDLE_GRACE_MS
}

/** Derives the attention severity (`warning` or `error`) for a ticket row, or undefined when normal. */
export function ticketSeverity(row: PhaseRow, now: number): TicketSeverity | undefined {
  if (canPlanTicket(row.type)) return undefined
  if (row.status === 'done' || row.status === 'cancelled' || row.status === 'backlog') return undefined
  if (row.decision) return 'warning'
  if (row.status === 'todo') return row.waitingReason === 'disk_space' ? 'warning' : undefined
  if (row.status === 'blocked') {
    if (row.blocked_severity) return row.blocked_severity
    if (row.blocked_kind) return TICKET_BLOCKED_SEVERITY[row.blocked_kind]
    return row.mergeConflict ? 'warning' : 'error'
  }
  const deadline = ticketIdleDeadline(row)
  if (deadline !== undefined && now > deadline) {
    if (row.gateFailed) return row.mergeConflict ? 'warning' : 'error'
    return 'warning'
  }
  return undefined
}

/** The one phase of an unfinished execution ticket at `now`. Undefined for a ticket that has not started, is closed or only plans work. */
export function ticketPhase(row: PhaseRow, now: number): TicketPhase | undefined {
  if (canPlanTicket(row.type) || row.status !== 'in_progress' && row.status !== 'blocked') return undefined
  if (row.decision) return 'decision'
  if (row.status === 'blocked') return ticketSeverity(row, now) === 'warning' ? 'warning' : 'error'
  const deadline = ticketIdleDeadline(row)
  if (deadline !== undefined && now > deadline) {
    if (row.gateFailed) return row.mergeConflict ? 'warning' : 'error'
    return 'stalled_idle'
  }
  return normalizeRunPhase(row.run_state?.phase) ?? 'advancing'
}
