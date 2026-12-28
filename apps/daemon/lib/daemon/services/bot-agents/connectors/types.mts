/**
 * External connector contract and shared domain types.
 *
 * A connector only bridges transport, status, inbound messages and outbound
 * replies. Authorization, context isolation, ledger writes and model invocation
 * stay inside the daemon.
 */

import type { ConnectorStatus } from '@wrenyard/protocol/agent'
import type { ExternalChatType, RichCardPayload } from '@wrenyard/protocol/channel'

export type { ConnectorStatus, ExternalChatType }

export const UNAUTHORIZED_EXTERNAL_REPLY = '当前未在授权名单内，请联系管理员将你加入允许列表后再发起对话。'
export const EXTERNAL_REPLY_EXPIRY_MS = 24 * 60 * 60 * 1000
export const NON_MEMBER_NOTICE_WINDOW_MS = 24 * 60 * 60 * 1000
export const EXTERNAL_EXPIRED_DELIVERY_REASON = '连接断开超过 24 小时未送达，已放弃补发。'
/** Hard upper bound for a single read-only connector connectivity probe. */
export const CONNECTOR_TEST_TIMEOUT_MS = 10_000

/** A line appended to the text of an external message for each attachment the workshop could not receive. */
export function unreceivedAttachmentNote(name: string): string {
  return `附件 ${name} 过大或下载失败，未能接收`
}

/** The platform refused one request for good (a client error that is not a rate limit); sending it again cannot help. */
export class ExternalRequestRefused extends Error {
  constructor(readonly status: number) {
    super(`the platform refused the request (HTTP ${status})`)
  }
}

/** A file the connector downloaded from its platform, not yet checked or stored by the daemon. */
export interface ExternalIncomingAttachment {
  name: string
  data: Buffer
}

export interface ExternalConnectorStatusSnapshot {
  status: ConnectorStatus
  reason?: string
  /** The account the connector is logged in as on its platform, e.g. the bot's `@username`. */
  account?: string
}

export interface ExternalIncomingMessage {
  /** Platform-assigned unique message id used as the idempotency key. */
  messageId: string
  chatType: ExternalChatType
  /** Platform conversation id (peer id for dm, group/chat id for group). */
  chatId: string
  /** Optional platform conversation display name (e.g. group title). */
  chatTitle?: string
  /** Platform sender identifier checked against the member allowlist, and the sender's name when the platform gives none. */
  senderId: string
  /** Optional display name supplied by the platform. */
  senderName?: string
  text: string
  /** Media the connector downloaded; the daemon stores them with the message. */
  attachments?: ExternalIncomingAttachment[]
  /** Optional platform reply token/context (e.g. WeCom req_id). */
  replyContext?: Record<string, unknown>
  receivedAt?: string
  /** A message the connector cannot read (e.g. a sticker): the daemon answers with this fixed text and does not wake the Bot. */
  fixedReply?: string
}

/** A reply attachment the daemon resolved from the ledger for its platform to upload. */
export interface ExternalOutgoingAttachment {
  name: string
  mime: string
  path: string
}

export interface ExternalOutgoingMessage {
  /** Stable idempotency key of this outbound delivery. */
  deliveryId: string
  chatType: ExternalChatType
  chatId: string
  /** Keep the source intact when a connector needs the full markup to resume. */
  text: string
  sentTextParts?: number
  /** The rich cards still to send, after the text and before the attachments. */
  cards?: RichCardPayload[]
  /** The attachments still to send, after the text and cards. */
  attachments?: ExternalOutgoingAttachment[]
  replyToMessageId?: string
  replyContext?: Record<string, unknown>
}

export interface ExternalCallbackQuery {
  /** Platform id of the press; answering it once ends the client's loading state. */
  callbackId: string
  chatType: ExternalChatType
  chatId: string
  /** `<chat id>:<message id>` of the platform message the pressed button is attached to. */
  messageId: string
  /** Platform sender identifier checked against the member allowlist. */
  senderId: string
  senderName?: string
  /** The `data` the pressed button was sent with. */
  data: string
}

/** One button under a message; the platform sends `data` back when it is pressed. */
export interface ExternalButton {
  label: string
  data: string
}

export interface ExternalConnectorHandlers {
  onMessage(message: ExternalIncomingMessage): Promise<void>
  onStatusChange(snapshot: ExternalConnectorStatusSnapshot): void
  /** A user pressed a button of a message this connector sent. */
  onCallback?(callback: ExternalCallbackQuery): Promise<void>
}

export type SendProgress = (text: string, sentAttachments: number, sentCards?: number, sentTextParts?: number) => Promise<void>

/** The narrow transport boundary implemented by each external platform adapter. */
export interface ExternalConnector {
  start(handlers: ExternalConnectorHandlers): Promise<void>
  stop(): Promise<void>
  status(): ExternalConnectorStatusSnapshot
  /**
   * Send the text in parts, then each ticket card, then each attachment. After each acknowledged step
   * `onProgress` receives the remaining text or the full source with its acknowledged part count.
   */
  send(message: ExternalOutgoingMessage, onProgress?: SendProgress): Promise<void>
  /** Send a message to a listed member without an inbound reply token. */
  sendProactive(chatId: string, text: string, sentTextParts?: number, onProgress?: SendProgress): Promise<void>
  /** Show the platform's typing indicator in one conversation. Optional: platforms without one leave it out. */
  typing?(chatType: ExternalChatType, chatId: string): Promise<void>
  /** Send a text with one button per row into a private chat and return the platform's `<chat id>:<message id>` of it. */
  sendButtons?(chatId: string, text: string, buttons: readonly ExternalButton[]): Promise<string>
  /** Answer one button press with a short notice, which ends the client's loading state; an alert is shown as a dialog. */
  answerCallback?(callbackId: string, text: string, alert: boolean): Promise<void>
  /** Replace the text of a sent message and set its buttons; none removes them. */
  editMessage?(chatId: string, messageId: string, text: string, buttons?: readonly ExternalButton[]): Promise<void>
}

export interface ConnectorMember {
  id: string
  displayName: string
}

export interface ConnectorEntryConfig {
  id: string
  platform: string
  botId: string
  members: ConnectorMember[]
  credentials: Record<string, unknown>
  enabled: boolean
}

export interface LoadedConnectorEntry {
  id: string
  platform: string
  botId: string
  members: ConnectorMember[]
  credentials: Record<string, unknown>
  enabled: boolean
  /** Whether the connection inherits the Bot's ticket reply tool. */
  ticketReplies?: boolean
  /** Present when validation failed (e.g. an unknown platform). */
  error?: string
  /** Signature of transport-level settings (platform, botId, enabled, credentials). */
  transportSignature: string
}

export interface ExternalWakeMeta {
  connectorId: string
  platform: string
  chatType: ExternalChatType
  chatId: string
  senderDisplayName: string
  incomingMessageId: string
  replyContext?: Record<string, unknown>
}

/** Read back one persisted external wake origin; anything malformed is dropped. */
export function readExternalMeta(value: unknown): ExternalWakeMeta | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const { connectorId, platform, chatType, chatId, senderDisplayName, incomingMessageId, replyContext } = value as Record<string, unknown>
  if (typeof connectorId !== 'string' || !connectorId || typeof platform !== 'string' || !platform ||
      (chatType !== 'dm' && chatType !== 'group') || typeof chatId !== 'string' || !chatId ||
      typeof senderDisplayName !== 'string' || !senderDisplayName ||
      typeof incomingMessageId !== 'string' || !incomingMessageId) {
    return undefined
  }
  return {
    connectorId,
    platform,
    chatType,
    chatId,
    senderDisplayName,
    incomingMessageId,
    ...(typeof replyContext === 'object' && replyContext !== null && !Array.isArray(replyContext) ? { replyContext: replyContext as Record<string, unknown> } : {}),
  }
}

export interface ExternalReplyRecord {
  deliveryId: string
  connectorId: string
  channelId: string
  replyMessageId: string
  chatType: ExternalChatType
  chatId: string
  text: string
  /** Hydrated rich cards of the reply, in send order after its text. */
  cards?: RichCardPayload[]
  /** Digests of the reply message's attachments, in send order. */
  attachments?: string[]
  replyToMessageId?: string
  replyContext?: Record<string, unknown>
  createdAt: string
}

export interface OutboxEntry extends ExternalReplyRecord {
  sentTextParts?: number
  status: 'pending' | 'sent' | 'expired'
  /** How many of `cards` the platform acknowledged. */
  sentCards?: number
  /** How many of `attachments` the platform acknowledged. */
  sentAttachments?: number
  sentAt?: string
  expiredAt?: string
}

/**
 * One decision card offered to one member's private chat. `ref` is the random reference its buttons carry: it
 * names this record and nothing else, so a press can be read back after a restart or a slot switch.
 */
export interface DecisionPushRecord {
  ref: string
  connectorId: string
  channelId: string
  messageId: string
  cardIndex: number
  chatId: string
  /** The text the member reads; an outcome is appended to it. */
  text: string
  /** The label of each button, in option order. */
  options: string[]
  /** `<chat id>:<message id>` of the platform message once it went out. */
  platformMessageId?: string
  /** Pending until sent, delivered until collapsed; failed when the platform refused it for good. */
  status: 'pending' | 'delivered' | 'collapsed' | 'failed'
  createdAt: string
  sentAt?: string
}

export interface AlertPushRecord {
  sentTextParts?: number
  ref: string
  connectorId: string
  botId: string
  chatId: string
  text: string
  createdAt: string
  status: 'pending' | 'collapsed' | 'failed'
  sentAt?: string
}

export interface ConnectorTestOutcome {
  ok: boolean
  account?: string
  message?: string
}

export type ConnectorTester = (
  credentials: Record<string, unknown>,
  context: {
    timeoutMs: number
    signal?: AbortSignal
  },
) => Promise<ConnectorTestOutcome>

export type ConnectorFactory = ((
  entry: ConnectorEntryConfig,
  context: {
    stateDir: string
    mockStateDir?: string
    webBaseUrl?: () => string | undefined
    now: () => number
    log: (level: 'info' | 'warn' | 'error', message: string) => void
  },
) => ExternalConnector) & {
  test?: ConnectorTester
}
