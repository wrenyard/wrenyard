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

export interface TicketSessionLink {
  sessionId: string
  title: string
  status: TicketSessionStatus
  model: string
  /** When the session was created; a running session has run since then across resumes. */
  createdAt: string
  elapsedMs?: number
}
