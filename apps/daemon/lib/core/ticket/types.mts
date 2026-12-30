import { isEndedTicketSessionStatus } from '@wrenyard/protocol/common'
import { TICKET_PRIORITIES, type DeliveryInput as DeliveryRequest, type Ticket, type TicketPriority, type TicketSessionContinuation, type TicketSessionRef, type TicketView } from '@wrenyard/protocol/workspace'

/** Set only by the daemon, never accepted as a ticket.deliver parameter. */
export type DeliveryInput = DeliveryRequest & { authorizedProject?: string }

export { isTicketReviewFocusSelection, normalizeTicketReviewFocus, TICKET_AC_STATUSES, TICKET_REVIEW_FOCUSES, TICKET_STATUSES, TICKET_TYPES,
  ticketReviewFocusLabel, ticketReviewFocusList,
  type TicketAcDecision, type TicketACInput, type TicketACItem, type TicketAcStatus, type TicketReviewFocus, type TicketReviewFocusSelection, type TicketStatus, type TicketType } from '@wrenyard/protocol/common'
export { TICKET_PRIORITIES, TICKET_RESOLUTIONS, SPEC_TEST_STATUSES, TICKET_SESSION_KINDS, TICKET_ENRICHMENT_STATUSES,
  TICKET_SESSION_STATUSES, EXTERNAL_SESSION_ROLES, REOPEN_TARGETS, SYNC_WORK_TYPES, ACCEPTANCE_MODES, TICKET_WAITING_REASONS,
  TICKET_BLOCKED_KINDS, TICKET_BLOCKED_SEVERITY, TICKET_SEVERITIES } from '@wrenyard/protocol/workspace'
export type {
  AcceptanceArtifactMeta, CiItem, CiPhase, CreateInput, DeliveryResult, EscalationInput, EpicFields,
  ExternalSessionRole, IntegrationFailure, IntentChangeProposal, IntentChanges,
  PendingDeliveryCleanup, ProposalSpec, ReopenTarget, ReworkVerification, SpecEdits, SpecInput,
  SpecSummary, SpecTestItem, SpecTestStatus, StorySyncState, SyncIssue, SyncThread, SyncWorkInput, Ticket,
  TicketAcceptanceSpec, TicketAutoResume, TicketBlockedKind, TicketCiResult, TicketCiRun, TicketCiView, TicketComment, TicketDeliveryMeta,
  TicketEnrichment, TicketEnrichmentStatus,
  TicketEscalation, TicketFailure, TicketFile, TicketFilter, TicketHistoryEntry,
  TicketLinks, TicketPipelineFailureLink, TicketPriority, TicketResolution, TicketReviewOption,
  TicketReviewSummary, TicketRunPhase, TicketSessionContinuation, TicketSessionInput, TicketSessionKind, TicketSessionOrigin, TicketSessionRef, TicketSessionStatus, TicketSeverity, TicketSummary,
  TicketSyncRound, TicketView, TicketWaitingDetail, TicketWaitingReason, UpdateInput, StoryAcceptanceCriterion, StoryFields,
} from '@wrenyard/protocol/workspace'

/** Statuses a reopen may leave from. */
export const REOPEN_SOURCES = ['done', 'cancelled'] as const
/** Key prefix for tickets created without a project or an explicit prefix. */
export const DEFAULT_TICKET_PREFIX = 'TKT'

export class TicketError extends Error {
  readonly code: string
  constructor(code: string, message: string, readonly story?: string) {
    super(message)
    this.code = code
  }
}

export function choice<T extends string>(choices: readonly T[], value: string, field: string): T {
  const match = choices.find(option => option === value.trim().toLowerCase())
  if (!match) throw new TicketError('invalid_argument', `Invalid ${field} '${value}'. Choose one of ${choices.join(', ')}.`)
  return match
}

export function priority(value: string): TicketPriority {
  const alias = /^p([0-4])$/i.exec(value.trim())
  return alias ? (['highest', 'high', 'medium', 'low', 'lowest'] as const)[Number(alias[1])] : choice(TICKET_PRIORITIES, value, 'priority')
}

const ROUTER_SESSION = /^(router-([0-9a-f]{8})-([1-9]\d*))(?:-r[1-9]\d*)?$/

/**
 * The session a session ID belongs to. Every run that continues a Router Worker attempt (`-r1`, `-r2`, …)
 * is the same logical Pi session as the run it continues, whatever record was written for it at the time.
 */
export function logicalSessionId(sessionId: string): string {
  return ROUTER_SESSION.exec(sessionId)?.[1] ?? sessionId
}

/** The todo and attempt a Router Worker session belongs to; undefined for any other session. */
export function routerSessionAttempt(sessionId: string): { todoId: string; attempt: number } | undefined {
  const match = ROUTER_SESSION.exec(sessionId)
  return match ? { todoId: match[2], attempt: Number(match[3]) } : undefined
}

export function isRouterAttemptSession(sessionId: string): boolean {
  return ROUTER_SESSION.exec(sessionId)?.[1] === sessionId
}

/**
 * The sessions of a ticket, one per logical session. A Router Worker and the continuations recorded for it
 * read as one session that started with its first run and holds the state of its newest record.
 */
export function mergeTicketSessions(sessions: readonly TicketSessionRef[]): TicketSessionRef[] {
  const groups = new Map<string, TicketSessionRef[]>()
  for (const ref of sessions) {
    const id = logicalSessionId(ref.sessionId)
    const group = groups.get(id)
    if (group) group.push(ref)
    else groups.set(id, [ref])
  }
  return [...groups].map(([sessionId, group]) => {
    const [first] = group
    if (group.length === 1) return first
    const base = group.find(ref => ref.sessionId === sessionId) ?? first
    const latest = group.reduce((newest, ref) => newest.updatedAt <= ref.updatedAt ? ref : newest)
    const continuations: TicketSessionContinuation[] = group.flatMap(ref => ref === base ? [] : [{
      runId: ref.sessionId,
      createdAt: ref.createdAt,
      updatedAt: ref.updatedAt,
      status: ref.status,
      model: ref.model,
      ...(ref.origin?.by === 'ticket-bot' && { origin: ref.origin }),
    }])
    for (const ref of group) continuations.push(...ref.continuations ?? [])
    return {
      ...base,
      model: latest.model,
      status: latest.status,
      updatedAt: latest.updatedAt,
      initialStatus: base.initialStatus ?? (isEndedTicketSessionStatus(base.status) ? base.status : 'interrupted'),
      initialUpdatedAt: base.initialUpdatedAt ?? base.updatedAt,
      initialModel: base.initialModel ?? base.model,
      piSessionId: latest.piSessionId ?? base.piSessionId,
      ...(continuations.length && { continuations }),
    }
  })
}

/** Only automatic Router starts advance the round. Other sessions inherit the round active at creation. */
export function ticketSessionRounds(sessions: readonly TicketSessionRef[]) {
  let round = 0
  return sessions.toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).map(session => {
    const { kind, origin, sessionId } = session
    const startsRound = kind === 'router-worker' && (origin?.by === 'router' || !origin && isRouterAttemptSession(sessionId))
    if (startsRound) round++
    return { session, startsRound, round }
  })
}

export interface StoryWorkContext extends Pick<Ticket, 'key' | 'parent' | 'title' | 'status'> {
  tasks: NonNullable<TicketView['story_tasks']>
}

export function assertSessionTarget(ticket: TicketView): void {
  if (ticket.story_key) throw new TicketError('use_story', `该子任务随 ${ticket.story_key} 一起执行，请对 ${ticket.story_key} 操作。`, ticket.story_key)
}
