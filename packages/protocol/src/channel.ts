/**
 * Channel IPC contract: Slack-style channels with a mandatory Owner Bot, a main
 * message feed with one level of threads, and typed rich cards.
 *
 * The daemon binds one default channel to each root project. Topic channels
 * may also exist without a binding. Every channel
 * names exactly one `ownerBotId`, the bot that answers when a message mentions
 * no bot. The daemon owns channel storage, so no method accepts a filesystem
 * location.
 */
import type { BotActivity, BotActivityStatus } from './common/bot-activity.ts'
import type { MessageOrigin } from './common/message-origin.ts'
import type { RpcMethod } from './common/methods.ts'
import { canPlanTicket, type TicketStatus, type TicketType } from './common/ticket-status.ts'
import { TICKET_ATTACHMENT_TYPES, TICKET_IMAGE_TYPES } from './common/ticket-attachment.ts'

// ─── Channel ────────────────────────────────────────────────────────

/** Workspace project ids use slash-separated segments. */
export function rootProjectOf(project: string | null | undefined): string | undefined {
  const segments = project?.trim().split('/')
  if (segments?.every(segment => segment.trim() && segment !== '.' && segment !== '..')) return segments[0]
  return undefined
}

/** The bot id of a root project channel, preserving its exact project id. */
export function projectBotId(rootProject: string): string {
  return `${rootProject}-bot`
}

type ReviewTicket = {
  proposals?: readonly { status: string }[]; type?: TicketType;
  status: string; labels?: readonly string[]; spec_summary?: { pending: number }; inboxVisible?: false;
  meta?: { worktree_id?: string | null; escalation?: { threadRootId: string; reason?: string }; pending_instruction?: unknown;
    review_required?: boolean; review_summary?: { decisionNeeded: boolean; channelMessageId?: string } } | null
}

/** Review requests are recorded after verification. */
export function isRequestedTicketReview(ticket: ReviewTicket): boolean {
  const { meta } = ticket
  if (ticket.type === 'story' || ticket.status !== 'in_review' || meta?.review_required || meta?.pending_instruction) return false
  if (ticket.spec_summary?.pending && !meta?.worktree_id) return false
  // A stored verdict can survive without its channel escalation metadata.
  if (meta?.review_summary) return meta.review_summary.decisionNeeded
  return meta?.escalation?.reason === 'review_requested'
}

/** Whether the ticket is at a stage where it can receive a human decision. */
export function canRequestHumanDecision(ticket: ReviewTicket): boolean {
  if (ticket.proposals?.some(p => p.status === 'pending')) return true
  if (ticket.meta?.pending_instruction || ticket.meta?.review_required) return false
  if (ticket.type && canPlanTicket(ticket.type)) return ticket.status === 'backlog' || ticket.status === 'in_progress'
  if (ticket.status === 'in_review') return !ticket.spec_summary?.pending || isRequestedTicketReview(ticket)
  return ['backlog', 'todo', 'blocked'].includes(ticket.status)
}

export function needsReview(ticket: ReviewTicket): boolean {
  // A review handed to the project Owner enters the inbox when the Owner posts a pending card.
  return ticket.inboxVisible !== false && !ticket.meta?.review_summary?.channelMessageId && isRequestedTicketReview(ticket)
}

export function hasInboxDecision(ticket: ReviewTicket & {
  needsHumanDecision?: boolean; decisionCard?: { card: Pick<DecisionCardPayload, 'resolvedOptionId'> };
}): boolean {
  if (ticket.inboxVisible === false || !canRequestHumanDecision(ticket)) return false
  if (ticket.decisionCard) return ticket.decisionCard.card.resolvedOptionId === undefined
  return ticket.needsHumanDecision === true
}

export type ExternalChatType = 'dm' | 'group'

export interface ExternalChannelMeta {
  readonly connectorId: string
  readonly platform: string
  readonly chatType: ExternalChatType
  readonly chatId: string
  readonly chatTitle?: string
}

export interface ChannelRecord {
  readonly id: string
  readonly name: string
  readonly topic?: string
  /** Present on the daemon-managed default channel for this root. */
  readonly rootProject?: string
  /** Present on a read-only external connector conversation. */
  readonly external?: ExternalChannelMeta
  /** Required, non-empty. The bot that replies when no bot is mentioned. */
  readonly ownerBotId: string
  /** Bots taking part in the channel. Always contains `ownerBotId`. */
  readonly memberBotIds: readonly string[]
  readonly createdAt: string
  readonly updatedAt?: string
}

export function projectChannelAuthor(channel: ChannelRecord, authorId: string): string | undefined {
  if (channel.rootProject && authorId === channel.ownerBotId) return `#${channel.rootProject}`
}

// ─── Rich cards ─────────────────────────────────────────────────────

export const RICH_CARD_KINDS = ['ticket', 'evidence', 'live-run', 'decision', 'diff-tbd'] as const
export type RichCardKind = (typeof RICH_CARD_KINDS)[number]

export type { TicketType } from './common/ticket-status.ts'

export interface TicketCardPayload {
  readonly kind: 'ticket'
  readonly ticketType?: TicketType
  readonly ticketKey: string
  readonly title: string
  readonly status: string
  /** The ticket's project, or null for a ticket bound to no project. */
  readonly project: string | null
  readonly escalation?: { reason: string; summary: string; suggestedOptions?: string[] }
  /** Plain-language first paragraph captured with an external reply; live channel cards omit it. */
  readonly summary?: string
  readonly specSummary: { readonly passed: number; readonly total: number }
}

export type EvidenceArtifactMediaType = 'image' | 'video'

export interface EvidenceCardPayload {
  readonly kind: 'evidence'
  readonly ticketKey: string
  readonly summary: string
  readonly artifacts: readonly { readonly uri: string; readonly mediaType: EvidenceArtifactMediaType }[]
}

export type LiveRunStatus = 'running' | 'done' | 'failed'

export interface LiveRunCardPayload {
  readonly kind: 'live-run'
  readonly runId: string
  readonly ticketKey?: string
  readonly actor: string
  readonly model: string
  readonly fallbackUsed?: boolean
  readonly status: LiveRunStatus
  readonly summary: string
  /** Wall-clock time of the run so far; ticket threads attach it to Worker and reviewer runs. */
  readonly elapsedMs?: number
}

export const PROPOSAL_DECISIONS = ['accept', 'reject'] as const
export type ProposalDecision = typeof PROPOSAL_DECISIONS[number]
export const PROPOSAL_LABELS: Record<ProposalDecision, string> = { accept: '同意修改', reject: '保持原样' }

export function proposalSummary(proposal: { summary?: string; reason: string; original: { title?: string }; base_type: string }, title: string): string {
  if (proposal.summary?.trim()) return proposal.summary.trim()
  const first = Array.from(proposal.reason.trim().split(/[。！？\r\n]/, 1)[0].trim())
  if (first.length > 40) return `${first.slice(0, 40).join('')}…`
  if (first.length) return first.join('')
  return `建议修改 ${proposal.base_type === 'epic' ? 'Epic' : 'Story'}：${proposal.original.title ?? title}`
}

/** The impact points of a proposal as the one explanation of its decision card; older proposals without impact give nothing. */
export function proposalImpact(proposal: { impact?: readonly string[] }): string | undefined {
  const points = proposal.impact?.map(point => point.trim()).filter(Boolean) ?? []
  return points.length ? points.join('；') : undefined
}

export interface DecisionOption {
  readonly id: string
  readonly label: string
  /** Applies to the enclosing card's ticket when this option is confirmed. */
  readonly action?: { readonly type: 'ticket.instruct'; readonly kind: 'approve'; readonly text?: string }
    | { readonly type: 'ticket.transition'; readonly to: TicketStatus; readonly reason?: string }
    | { readonly type: 'ticket.proposal.resolve'; readonly proposalId: string; readonly decision: ProposalDecision }
}

export const DECISION_PROMPT_MAX_LENGTH = 120
export const DECISION_SUMMARY_MAX_LENGTH = 200
export const DECISION_OPTION_LABEL_MAX_LENGTH = 16
export const DECISION_REPLY_MAX_LENGTH = 500

export interface DecisionCardPayload {
  readonly kind: 'decision'
  readonly decisionId: string
  readonly ticketKey?: string
  /** The escalation this decision belongs to, assigned by the daemon on posting. */
  readonly escalationThreadRootId?: string
  readonly reviewMessageId?: string
  readonly prompt: string
  readonly summary?: string
  readonly options: readonly DecisionOption[]
  /** Selected option, or 'stale' for a superseded proposal. */
  readonly resolvedOptionId?: string
}

/** Diff review is deferred (TBD); the card only reports what is pending. */
export interface DiffTbdCardPayload {
  readonly kind: 'diff-tbd'
  readonly ticketKey: string
  readonly commitCount: number
  readonly summary: string
}

export type RichCardPayload =
  | TicketCardPayload
  | EvidenceCardPayload
  | LiveRunCardPayload
  | DecisionCardPayload
  | DiffTbdCardPayload

// ─── Messages and threads ───────────────────────────────────────────

export type ChannelAuthorKind = 'user' | 'bot' | 'system'

export const TICKET_BOT_AUTHOR_PREFIX = 'ticket-bot:'

export const MAX_CHANNEL_ATTACHMENT_BYTES = 20 * 1024 * 1024
export const MAX_CHANNEL_VIDEO_BYTES = 50 * 1024 * 1024
export const CHANNEL_ATTACHMENT_TYPES = [
  ...TICKET_ATTACHMENT_TYPES, 'application/json', 'text/csv', 'image/svg+xml', 'application/zip',
] as const

export interface ChannelAttachment {
  name: string
  mime: typeof CHANNEL_ATTACHMENT_TYPES[number]
  /** Required only for raster images. SVG is a downloadable file. */
  width?: number
  height?: number
  bytes: number
  sha256: string
}

export function channelAttachmentUrl(channelId: string, messageId: string, sha256: string): string {
  return `/api/channel-media/${encodeURIComponent(channelId)}/${encodeURIComponent(messageId)}/${sha256}`
}

export interface ChannelMessage {
  readonly id: string
  readonly channelId: string
  /** Absent on a main-feed message; the root message id on a thread reply. */
  readonly threadRootId?: string
  readonly authorId: string
  /** Channel identity used to display replies from a root project Owner Bot. */
  readonly authorName?: string
  readonly authorKind: ChannelAuthorKind
  readonly origin?: MessageOrigin
  readonly text: string
  readonly cards?: readonly RichCardPayload[]
  /** Ticket association carried by older channel messages. */
  readonly ticketKey?: string
  readonly attachments?: readonly ChannelAttachment[]
  /** Set when an external platform reply expired before delivery. */
  readonly deliveryError?: string
  readonly createdAt: string
}

/** Reply statistics for one main-feed message that has a thread. */
export interface ChannelThreadSummary {
  readonly threadRootId: string
  readonly replyCount: number
  readonly lastReplyAt: string
}

// ─── RPC params/results ─────────────────────────────────────────────

export interface ChannelCreateParams {
  name: string
  topic?: string
  ownerBotId: string
  memberBotIds?: string[]
}
export interface ChannelCreateResult { channel: ChannelRecord }

export interface ChannelDecision {
  channelName: string
  channelId: string
  messageId: string
  threadRootId: string
  cardIndex: number
  card: DecisionCardPayload
  text: string
  createdAt: string
  evidence: EvidenceCardPayload[]
}

export type ChannelListParams = { includeDecisions?: boolean } | undefined
export interface ChannelListResult {
  channels: ChannelRecord[]
  decisions?: ChannelDecision[]
  /** Channels with a non-user message after the read cursor. */
  unreadChannelIds?: string[]
}

export interface ChannelReadCursor { messageId: string; createdAt: string }
export interface ChannelReadMarkParams { channelId: string }
export interface ChannelReadMarkResult { channelId: string; cursor: ChannelReadCursor | null }

export function channelMessageSummary(message: ChannelMessage): string {
  const card = message.cards?.[0]
  const escalation = card?.kind === 'ticket' ? card.escalation?.summary.trim() : undefined
  const fallback = card?.kind === 'ticket' ? card.title : card?.kind === 'decision' ? card.prompt : card?.summary
  const attachment = message.attachments?.length && (message.attachments.every(file => TICKET_IMAGE_TYPES.some(type => type === file.mime)) ? '发送了图片' : '发送了附件')
  const summary = (escalation || message.text.trim() || fallback || attachment || '发送了一张卡片').replace(/\s+/g, ' ')
  return Array.from(summary).slice(0, 120).join('')
}

export interface ChannelGetParams { channelId: string }
export interface ChannelGetResult { channel: ChannelRecord }

/** Root project channels have a fixed name and ownerBotId. Pass topic: null to clear the topic. */
export interface ChannelUpdateParams {
  channelId: string
  name?: string
  topic?: string | null
  ownerBotId?: string
  memberBotIds?: string[]
}
export interface ChannelUpdateResult { channel: ChannelRecord }

interface ChannelPostBase {
  channelId: string
  authorId: string
  authorKind: ChannelAuthorKind
}

/** Stage one attachment for a message in this channel. */
export interface ChannelAttachmentUploadParams { channelId: string; name: string; data: string }
export interface ChannelAttachmentUploadResult { token: string }

/** Post to the channel's main feed with text, rich cards, or staged attachments. */
export interface ChannelMessagePostParams extends ChannelPostBase {
  origin?: MessageOrigin
  text?: string
  cards?: RichCardPayload[]
  uploads?: string[]
}
export interface ChannelMessagePostResult { message: ChannelMessage }

/** Reply in the thread of an existing main-feed message of the same channel. */
export interface ChannelThreadReplyParams extends ChannelMessagePostParams {
  threadRootId: string
}
export interface ChannelThreadReplyResult { message: ChannelMessage }

/** Post one rich card, to the main feed or (with `threadRootId`) into a thread. */
export interface ChannelCardPostParams extends ChannelPostBase {
  card: RichCardPayload
  text?: string
  threadRootId?: string
}
export interface ChannelCardPostResult { message: ChannelMessage }

/** Omit cardIndex for the first card. The daemon resolves the target from the stored message. */
export type ChannelCardActionParams = { channelId: string; messageId: string; cardIndex?: number } & (
  | { action: 'approve_todo' | 'reopen' }
  | { action: 'resolve_decision'; optionId: string; reply?: string }
)
export interface ChannelCardActionResult { card: TicketCardPayload | DecisionCardPayload }

/** Main feed only: thread replies never appear here. One page is the newest `limit` messages; `before`, a message id, pages back from it. */
export interface ChannelMessageListParams {
  channelId: string
  limit?: number
  before?: string
}
export type ChannelBotActivityStatus = BotActivityStatus

/** A Bot turn at work in one conversation scope: the main feed, or one thread under a root message. */
export interface ChannelBotActivity extends BotActivity {
  readonly threadRootId?: string
  readonly replyToMessageId?: string
}

export interface ChannelMessageListResult {
  activeRuns?: ChannelBotActivity[]
  /** One page of the main feed, oldest first. */
  messages: ChannelMessage[]
  /** Main-feed messages remain before this page. */
  hasMore: boolean
  /** One entry per returned message that has at least one reply. */
  threads: ChannelThreadSummary[]
}

export interface ChannelThreadListParams {
  channelId: string
  threadRootId: string
  limit?: number
  before?: string
}
export interface ChannelThreadListResult {
  activeRuns?: ChannelBotActivity[]
  root: ChannelMessage
  replies: ChannelMessage[]
  hasMore: boolean
  totalReplies: number
}

/** Stable refusal codes surfaced as error data `{ service: 'channel', code }`. */
export type ChannelErrorCode =
  | 'channel_not_found'
  | 'channel_name_invalid'
  | 'channel_name_taken'
  | 'channel_owner_required'
  | 'channel_member_invalid'
  | 'channel_field_invalid'
  | 'message_author_invalid'
  | 'message_empty'
  | 'thread_root_not_found'
  | 'thread_root_invalid'
  | 'card_invalid'
  | 'invalid_attachment'
  | 'attachment_write_failed'
  | 'channel_read_only'

export interface ChannelMethods {
  'channel.attachment.upload': RpcMethod<ChannelAttachmentUploadParams, ChannelAttachmentUploadResult>
  'channel.create': RpcMethod<ChannelCreateParams, ChannelCreateResult>
  'channel.list': RpcMethod<ChannelListParams, ChannelListResult>
  'channel.read.mark': RpcMethod<ChannelReadMarkParams, ChannelReadMarkResult>
  'channel.get': RpcMethod<ChannelGetParams, ChannelGetResult>
  'channel.update': RpcMethod<ChannelUpdateParams, ChannelUpdateResult>
  'channel.message.post': RpcMethod<ChannelMessagePostParams, ChannelMessagePostResult>
  'channel.message.list': RpcMethod<ChannelMessageListParams, ChannelMessageListResult>
  'channel.thread.reply': RpcMethod<ChannelThreadReplyParams, ChannelThreadReplyResult>
  'channel.thread.list': RpcMethod<ChannelThreadListParams, ChannelThreadListResult>
  'channel.card.action': RpcMethod<ChannelCardActionParams, ChannelCardActionResult>
  'channel.card.post': RpcMethod<ChannelCardPostParams, ChannelCardPostResult>
}
