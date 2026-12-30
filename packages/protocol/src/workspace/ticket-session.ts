import type { BotActivity } from '../common/bot-activity.ts'
import type { RichCardPayload } from '../channel.ts'
import type { SessionPlanSummary, TicketReviewFocusSelection, TicketSessionLink, TicketThreadEvent } from '../common/index.ts'
import type { AcceptanceArtifactMeta, ExternalSessionRole, SyncTaskLists, TicketMessageAttachments, TicketSessionRef } from './ticket-types.ts'

interface TicketTarget { key: string; workspace?: string }
interface TicketChatListTarget extends TicketTarget { limit?: number; before?: string }
interface SessionTarget extends TicketTarget { sessionId: string }

/**
 * One entry of the ticket thread, shaped like `ChannelMessage` so the channel
 * timeline renders it: speech, rich cards or one system capsule of the timeline.
 */
export interface TicketThreadMessage extends Partial<SyncTaskLists> {
  id: string
  /** `user`, `ticket-bot`, `system` or the sender of a bot message (`#root`, `chief`). */
  authorId: string
  authorKind: 'user' | 'bot' | 'system'
  authorName?: string
  text: string
  cards?: RichCardPayload[]
  /** Set on the single-line system events only. */
  event?: TicketThreadEvent
  /** Ticket attachment ids, resolved through the ticket's files. */
  attachments?: string[]
  evidence?: AcceptanceArtifactMeta[]
  /** Sessions started or resumed in this assistant reply. */
  sessions?: TicketSessionLink[]
  createdAt: string
}
export interface TicketSessionEventOptions {
  cursor?: number
  limit?: number
  direction?: 'forward' | 'backward'
  view?: 'raw' | 'transcript'
}
export interface TicketSessionParams {
  'ticket.chat.list': TicketChatListTarget
  'ticket.chat.send': TicketTarget & TicketMessageAttachments & { message: string }
  /** `role` selects the external Pi session: a person's working session (`manual`), a coding Worker or a read-only reviewer. */
  'ticket.session.start': TicketTarget & { message: string; role?: ExternalSessionRole; focus?: TicketReviewFocusSelection }
  'ticket.session.send': SessionTarget & { message: string }
  'ticket.session.list': TicketTarget
  'ticket.session.events': SessionTarget & TicketSessionEventOptions
  'ticket.session.interrupt': SessionTarget
}
export type TicketSessionMethod = keyof TicketSessionParams
export interface TicketSessionEventPage {
  events: Record<string, unknown>[]
  /** Next unread byte for forward reads, or the exclusive right boundary for backward reads. */
  nextCursor: number
  startCursor: number
  offsets: number[]
  atStart: boolean
  /** The forward transcript read stopped at its event or byte limit. */
  hasMore?: boolean
}
/** The ticket discussion, shaped like a channel feed: the thread and the Bot at work in it. */
export interface TicketChatListResult {
  messages: TicketThreadMessage[]
  /** At most one: the ticket Bot (`ticket-bot`) while one of its turns runs. */
  activeRuns: BotActivity[]
  hasMore: boolean
  totalCount: number
}
/** List-only statistics are omitted when the native session record is unavailable. */
export interface TicketSessionSummary extends TicketSessionRef {
  /** The discussion round at creation, if the Router had started work. */
  readonly round?: number
  /** Number of assistant tool calls across all runs. */
  readonly toolCalls?: number
  /** Active runtime accumulated across runs once ended, excluding idle gaps between runs. */
  readonly elapsedMs?: number
  /** Active runtime accumulated by earlier runs before the currently running run. */
  readonly priorElapsedMs?: number
  /** Start timestamp of the currently running run when it differs from `createdAt`. */
  readonly activeStartedAt?: string
  /** Latest normalized step progress summary extracted from session events. */
  readonly plan?: SessionPlanSummary
}
export interface TicketSessionResults {
  'ticket.chat.list': TicketChatListResult
  'ticket.chat.send': TicketThreadMessage
  'ticket.session.start': TicketSessionRef
  'ticket.session.send': TicketSessionRef
  'ticket.session.list': TicketSessionSummary[]
  'ticket.session.events': TicketSessionEventPage
  'ticket.session.interrupt': TicketSessionRef
}
