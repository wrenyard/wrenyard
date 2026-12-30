import type { TicketSessionRef, TicketSessionStatus } from '../workspace/ticket-types.ts'
import { ticketReviewFocusLabel } from './ticket-thread.ts'

export function ticketSessionTitle(session: Pick<TicketSessionRef, 'kind' | 'focus' | 'sessionId' | 'origin'>, rework?: boolean): string {
  switch (session.kind) {
    case 'router-worker': {
      const continued = rework ?? (session.origin?.by === 'ticket-bot' || !session.origin && /-r[1-9]\d*$/.test(session.sessionId))
      return continued ? '执行员返工' : '执行员'
    }
    case 'worker': return '执行员'
    case 'planner': return '规划员'
    case 'reviewer': return session.focus ? `${ticketReviewFocusLabel(session.focus)}评审` : '评审'
    case 'manual': return '工作会话'
    case 'story-bot': return 'Story 编排'
  }
}

export const ticketSessionStatuses = {
  queued: '排队中', running: '运行中', completed: '已完成', failed: '失败', interrupted: '未完成',
} as const satisfies Record<TicketSessionStatus, string>

export function isEndedTicketSessionStatus(status: TicketSessionStatus | undefined): boolean {
  return status === 'completed' || status === 'failed' || status === 'interrupted'
}

export function ticketSessionRunElapsedMs(startedAt: string | undefined, endedAt: string | undefined): number | undefined {
  if (!startedAt || !endedAt) return undefined
  const start = Date.parse(startedAt)
  const end = Date.parse(endedAt)
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : undefined
}

/**
 * Total active runtime recorded for runs prior to the currently active continuation.
 * Returns `undefined` when no prior run carries a recorded end timestamp.
 */
export function ticketSessionPriorElapsedMs(
  session: Pick<TicketSessionRef, 'createdAt' | 'initialUpdatedAt' | 'continuations'>,
): number | undefined {
  const continuations = session.continuations
  if (!continuations?.length) return undefined
  let total = 0
  let measured = false
  const initial = ticketSessionRunElapsedMs(session.createdAt, session.initialUpdatedAt)
  if (initial !== undefined) {
    total += initial
    measured = true
  }
  for (let i = 0; i < continuations.length - 1; i++) {
    const run = continuations[i]!
    const runMs = ticketSessionRunElapsedMs(run.createdAt, run.updatedAt)
    if (runMs !== undefined) {
      total += runMs
      measured = true
    }
  }
  return measured ? total : undefined
}

/** Start timestamp of the active continuation while running, or undefined on a single-run session. */
export function ticketSessionActiveStartedAt(
  session: Pick<TicketSessionRef, 'status' | 'continuations'>,
): string | undefined {
  if (session.status !== 'running') return undefined
  const active = session.continuations?.at(-1)
  return active?.createdAt && Number.isFinite(Date.parse(active.createdAt)) ? active.createdAt : undefined
}

export interface TicketSessionLink {
  sessionId: string
  title: string
  status: TicketSessionStatus
  model: string
  /** When this run started; a running card ticks from this timestamp. */
  createdAt: string
  elapsedMs?: number
}
