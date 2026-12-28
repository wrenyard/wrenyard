/**
 * External connector runtime manager.
 *
 * Owns device-local `connectors.json` loading and live reload, connector
 * adapter lifecycle, the optional member allowlist, inbound deduplication,
 * persistent outbound reply delivery and 24-hour expiry marking.
 */

import type {
  AgentConnectorSummary, ConnectorRecord, ConnectorSaveParams, ConnectorSetEnabledParams,
  ConnectorTestParams, ConnectorTestResult,
} from '@wrenyard/protocol/agent'
import type { ChannelCardActionParams, ChannelCardActionResult, ChannelMessage, ChannelRecord, DecisionCardPayload } from '@wrenyard/protocol/channel'
import { createHash, randomUUID } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { prepareChannelUpload, type ChannelUpload } from '../../channel-attachments.mts'
import { ChannelStore, pendingDecisionCards, restoreReplyCards } from '../../channel-store.mts'
import { collectSecretStrings, loadConnectorsConfig, maskCredentialHint, sanitizeConnectorText } from './config.mts'
import {
  DECISION_DONE, DECISION_GONE, DECISION_NO_PERMISSION, DECISION_SUBMITTED, DECISION_SUBMIT_FAILED, decisionButtons, decisionChosenText,
  decisionHandledText, decisionPushText, decisionResult, newDecisionRef, parseDecisionCallback, readDecisionPushRecord,
} from './decisions.mts'
import { createMockConnector, type MockConnector } from './mock.mts'
import { ExternalRequestRefused } from './types.mts'
import {
  CONNECTOR_TEST_TIMEOUT_MS,
  EXTERNAL_EXPIRED_DELIVERY_REASON,
  EXTERNAL_REPLY_EXPIRY_MS,
  NON_MEMBER_NOTICE_WINDOW_MS,
  UNAUTHORIZED_EXTERNAL_REPLY,
  unreceivedAttachmentNote,
  type AlertPushRecord,
  type ConnectorFactory,
  type DecisionPushRecord,
  type ExternalCallbackQuery,
  type ExternalChatType,
  type ExternalConnector,
  type ExternalConnectorStatusSnapshot,
  type ExternalIncomingMessage,
  type ExternalOutgoingAttachment,
  type ExternalReplyRecord,
  type ExternalWakeMeta,
  type LoadedConnectorEntry,
  type OutboxEntry,
} from './types.mts'
import {
  ConnectorSettingsError,
  removeConnectorsForBot,
  resolveConnectorTestCredentials,
  writeConnectorChange,
  type ConnectorChange,
} from './settings.mts'

const CONFIG_POLL_MS = 5_000
const EXPIRY_SWEEP_MS = 60_000
const PROCESSED_KEYS_MAX = 5_000
const SETTLED_OUTBOX_MAX = 2_000
/** Decision pushes nobody can press anymore (collapsed or refused); a delivered one stays while its buttons exist. */
const SETTLED_DECISION_PUSHES_MAX = 500
/** Telegram shows a typing status for about five seconds, so it is refreshed a little earlier. */
const TYPING_REFRESH_MS = 4_500

interface PersistedConnectorState {
  version: 1
  processedMessageKeys: string[]
  rejectedNoticeAt: Record<string, number>
  lastRejectedMemberId: Record<string, string>
  outbox: OutboxEntry[]
  /** Retain the original on-disk key for pending buttons across restarts. */
  decisionPushes: (DecisionPushRecord | AlertPushRecord)[]
}

interface LiveConnector {
  entry: LoadedConnectorEntry
  secrets: string[]
  connector: ExternalConnector
  mock?: MockConnector
  status: ExternalConnectorStatusSnapshot
}

export interface ExternalWakeRequest {
  wakeId: string
  botId: string
  channelId: string
  messageId: string
  text: string
  external: ExternalWakeMeta
}

export interface CreateConnectorManagerOptions {
  /** `<config root>/connectors.json`, beside `config.json`. */
  configPath: string
  /** `<state root>/connectors/<sha256(workspaceRoot)>`: dedup and outbox state. */
  stateDir: string
  /** Allow the simulated platform adapter (tests and isolated dev runs only). */
  allowMock?: boolean
  /** Optional directory for file-driven mock control during isolated E2E runs. */
  mockStateDir?: string
  /** Additional platform adapters beyond the simulated one. */
  platforms?: Record<string, ConnectorFactory>
  channels: ChannelStore
  /** True when the wake was accepted or was already known to the kernel. */
  wakeExternal: (request: ExternalWakeRequest) => Promise<boolean>
  proactiveEnabled?: (connectorId: string) => boolean
  alertEnabled?: (connectorId: string) => boolean
  /** Whether proactive alerts are enabled for `botId` (`bot.json` `notifications !== false`). */
  botNotificationsEnabled?: (botId: string) => boolean
  /** Optional external Web App base URL for detail links in card summaries; omitted when unconfigured. */
  webBaseUrl?: () => string | undefined
  /** Resolve a decision card exactly as the Web App does (`channel.card.action`). */
  actOnCard?: (params: ChannelCardActionParams) => Promise<ChannelCardActionResult>
  /** Optional upper-bounded timeout (<= 10s) for `connector.test` probes. */
  testTimeoutMs?: number
  now?: () => number
  log: (level: 'info' | 'warn' | 'error', message: string) => void
}

export interface ConnectorManager {
  start(): Promise<void>
  stop(): Promise<void>
  reload(): Promise<void>
  summariesForBot(botId: string): AgentConnectorSummary[]
  /** Every connector of this device in file order, as the settings page lists it; credential values stay inside. */
  list(): ConnectorRecord[]
  /** Create or update one connector, apply it at once and return its new state. */
  save(params: ConnectorSaveParams): Promise<ConnectorRecord>
  setEnabled(params: ConnectorSetEnabledParams): Promise<ConnectorRecord>
  remove(id: string): Promise<void>
  test(params: ConnectorTestParams, signal?: AbortSignal): Promise<ConnectorTestResult>
  /** Remove every local connector bound to `botId`, clear its credentials and reload adapters. */
  removeForBot(botId: string, hooks?: { onCommitted?: () => void }): Promise<string[]>
  canReplyWithTickets(connectorId: string, botId: string): boolean
  sendProactive(botId: string, alertId: string, text: string): Promise<void>
  enqueueReply(reply: ExternalReplyRecord): Promise<void>
  flushOutbox(connectorId?: string): Promise<void>
  /** Show or hide the platform typing indicator of one conversation while the Bot works on its turn. */
  setTyping(connectorId: string, chat: { chatType: ExternalChatType; chatId: string }, active: boolean): Promise<void>
  errors(): string[]
  getMock(connectorId: string): MockConnector | undefined
}

/** A reply attachment that is no longer in the ledger or on disk; sending it again cannot help. */
class MissingReplyAttachment extends Error {
  constructor(readonly digest: string) {
    super(digest)
  }
}

function emptyState(): PersistedConnectorState {
  return { version: 1, processedMessageKeys: [], rejectedNoticeAt: {}, lastRejectedMemberId: {}, outbox: [], decisionPushes: [] }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The name the Bot and the ledger know a sender by: the allowlisted name, else
 * the display name the platform supplies, else the platform user id. Undefined
 * when an allowlist is configured and the sender is not on it.
 */
function senderDisplayName(entry: LoadedConnectorEntry, message: ExternalIncomingMessage): string | undefined {
  const member = entry.members.find(candidate => candidate.id === message.senderId)
  if (member) return member.displayName
  if (entry.members.length > 0) return undefined
  return message.senderName?.trim() || message.senderId
}

/** Whether one platform user may act through this connection: everyone with an empty allowlist, else the listed members. */
function memberAuthorized(entry: LoadedConnectorEntry, memberId: string): boolean {
  return entry.members.length === 0 || entry.members.some(member => member.id === memberId)
}

function readTextProgress(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function readOutboxEntry(value: unknown): OutboxEntry | undefined {
  if (!isPlainObject(value)) return undefined
  const { deliveryId, connectorId, channelId, replyMessageId, chatType, chatId, text, createdAt, status } = value
  if (typeof deliveryId !== 'string' || !deliveryId || typeof connectorId !== 'string' || !connectorId ||
      typeof channelId !== 'string' || !channelId || typeof replyMessageId !== 'string' || !replyMessageId ||
      (chatType !== 'dm' && chatType !== 'group') || typeof chatId !== 'string' || !chatId ||
      typeof text !== 'string' || typeof createdAt !== 'string' ||
      (status !== 'pending' && status !== 'sent' && status !== 'expired')) {
    return undefined
  }
  const attachments = Array.isArray(value.attachments) && value.attachments.every(digest => typeof digest === 'string' && /^[a-f0-9]{64}$/u.test(digest))
    ? value.attachments as string[] : []
  const sentAttachments = typeof value.sentAttachments === 'number' && Number.isSafeInteger(value.sentAttachments) &&
    value.sentAttachments >= 0 && value.sentAttachments <= attachments.length ? value.sentAttachments : 0
  const cards = restoreReplyCards(value.cards)
  const sentCards = typeof value.sentCards === 'number' && Number.isSafeInteger(value.sentCards) &&
    value.sentCards >= 0 && value.sentCards <= cards.length ? value.sentCards : 0
  return {
    deliveryId,
    connectorId,
    channelId,
    replyMessageId,
    chatType,
    chatId,
    text,
    sentTextParts: readTextProgress(value.sentTextParts),
    ...(cards.length > 0 && { cards }),
    ...(sentCards > 0 && { sentCards }),
    ...(attachments.length > 0 && { attachments }),
    ...(sentAttachments > 0 && { sentAttachments }),
    ...(typeof value.replyToMessageId === 'string' ? { replyToMessageId: value.replyToMessageId } : {}),
    ...(isPlainObject(value.replyContext) ? { replyContext: value.replyContext } : {}),
    createdAt,
    status,
    ...(typeof value.sentAt === 'string' ? { sentAt: value.sentAt } : {}),
    ...(typeof value.expiredAt === 'string' ? { expiredAt: value.expiredAt } : {}),
  }
}

function parsePersistedState(raw: string): PersistedConnectorState {
  const state = emptyState()
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return state }
  if (!isPlainObject(parsed)) return state
  if (Array.isArray(parsed.processedMessageKeys)) {
    state.processedMessageKeys = parsed.processedMessageKeys
      .filter((key): key is string => typeof key === 'string' && key !== '')
      .slice(-PROCESSED_KEYS_MAX)
  }
  if (isPlainObject(parsed.rejectedNoticeAt)) {
    for (const [key, value] of Object.entries(parsed.rejectedNoticeAt)) {
      if (typeof value === 'number' && Number.isFinite(value)) state.rejectedNoticeAt[key] = value
    }
  }
  if (isPlainObject(parsed.lastRejectedMemberId)) {
    for (const [key, value] of Object.entries(parsed.lastRejectedMemberId)) {
      if (typeof value === 'string' && value.trim()) state.lastRejectedMemberId[key] = value.trim()
    }
  }
  if (Array.isArray(parsed.outbox)) {
    for (const entry of parsed.outbox) {
      const restored = readOutboxEntry(entry)
      if (restored) state.outbox.push(restored)
    }
  }
  if (Array.isArray(parsed.decisionPushes)) {
    for (const entry of parsed.decisionPushes) {
      const restored = readDecisionPushRecord(entry)
      if (restored) state.decisionPushes.push(restored)
      else if (isPlainObject(entry) && typeof entry.botId === 'string' && typeof entry.ref === 'string' &&
        typeof entry.connectorId === 'string' && typeof entry.chatId === 'string' && typeof entry.text === 'string' &&
        typeof entry.createdAt === 'string' && (entry.status === 'pending' || entry.status === 'collapsed' || entry.status === 'failed')) {
        state.decisionPushes.push({ botId: entry.botId, ref: entry.ref, connectorId: entry.connectorId,
          chatId: entry.chatId, text: entry.text, sentTextParts: readTextProgress(entry.sentTextParts),
          createdAt: entry.createdAt, status: entry.status })
      }
    }
  }
  return state
}

export function createConnectorManager(options: CreateConnectorManagerOptions): ConnectorManager {
  const now = options.now ?? (() => Date.now())
  const allowMock = options.allowMock === true
  const statePath = join(options.stateDir, 'state.json')
  const state = emptyState()
  const factories = new Map<string, ConnectorFactory>(Object.entries(options.platforms ?? {}))
  if (allowMock && !factories.has('mock')) {
    factories.set('mock', (entry, context) => createMockConnector(entry, {
      ...(context.mockStateDir ? { controlDir: join(context.mockStateDir, entry.id) } : {}),
    }))
  }

  let loadedSignature = ''
  let loadedEntries = new Map<string, LoadedConnectorEntry>()
  let configErrors: string[] = []
  const runtimes = new Map<string, LiveConnector>()
  const inFlightInbound = new Set<string>()
  const flushChains = new Map<string, Promise<void>>()
  /** Conversations whose typing indicator is shown, keyed by connector, chat type and chat id. */
  const typingConversations = new Map<string, { connectorId: string; chatType: ExternalChatType; chatId: string }>()
  const typingInFlight = new Set<string>()
  let typingTimer: ReturnType<typeof setInterval> | undefined
  let persistChain: Promise<void> = Promise.resolve()
  let reloadChain: Promise<void> = Promise.resolve()
  /** File changes run one at a time, so two saves cannot overwrite each other's entry. */
  let writeChain: Promise<unknown> = Promise.resolve()
  let watcher: FSWatcher | undefined
  let watchDebounce: ReturnType<typeof setTimeout> | undefined
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let expiryTimer: ReturnType<typeof setInterval> | undefined
  let unsubscribeChannels: (() => void) | undefined
  let started = false
  let stopped = false

  function persist(): Promise<void> {
    const payload = JSON.stringify(state)
    const write = async (): Promise<void> => {
      await mkdir(options.stateDir, { recursive: true })
      const tempPath = `${statePath}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 })
        await rename(tempPath, statePath)
      } catch (error) {
        await unlink(tempPath).catch(() => {})
        throw error
      }
    }
    const written = persistChain.then(write, write)
    persistChain = written.catch(error => {
      options.log('error', `connector manager failed to persist state: ${errorText(error)}`)
    })
    return written
  }

  function trimOutbox(): void {
    const settled = state.outbox.filter(entry => entry.status !== 'pending')
    if (settled.length <= SETTLED_OUTBOX_MAX) return
    const drop = new Set(settled.slice(0, settled.length - SETTLED_OUTBOX_MAX).map(entry => entry.deliveryId))
    state.outbox = state.outbox.filter(entry => !drop.has(entry.deliveryId))
  }

  function trimDecisionPushes(): void {
    const settled = state.decisionPushes.filter(push => push.status === 'collapsed' || push.status === 'failed')
    if (settled.length <= SETTLED_DECISION_PUSHES_MAX) return
    const drop = new Set(settled.slice(0, settled.length - SETTLED_DECISION_PUSHES_MAX).map(push => push.ref))
    state.decisionPushes = state.decisionPushes.filter(push => !drop.has(push.ref))
  }

  function sanitizeStatus(snapshot: ExternalConnectorStatusSnapshot, secrets: readonly string[]): ExternalConnectorStatusSnapshot {
    const account = snapshot.account !== undefined ? sanitizeConnectorText(snapshot.account, secrets).trim() : ''
    if (!snapshot.reason) return { status: snapshot.status, ...(account ? { account } : {}) }
    const cleaned = sanitizeConnectorText(snapshot.reason, secrets).trim()
    return { status: snapshot.status, ...(cleaned ? { reason: cleaned } : {}), ...(account ? { account } : {}) }
  }

  async function handleIncoming(connectorId: string, message: ExternalIncomingMessage): Promise<void> {
    if (stopped) return
    const live = runtimes.get(connectorId)
    const entry = loadedEntries.get(connectorId)
    if (!live || !entry || entry.error || !entry.enabled) return

    const displayName = senderDisplayName(entry, message)
    if (displayName === undefined) {
      state.lastRejectedMemberId[connectorId] = message.senderId
      const noticeKey = `${connectorId}\n${message.senderId}`
      const last = state.rejectedNoticeAt[noticeKey]
      const currentTime = now()
      const shouldNotify = last === undefined || currentTime - last >= NON_MEMBER_NOTICE_WINDOW_MS
      if (shouldNotify) state.rejectedNoticeAt[noticeKey] = currentTime
      await persist()
      if (shouldNotify && live.status.status === 'connected') {
        try {
          await live.connector.send({
            deliveryId: `ext-deny:${connectorId}:${message.messageId}`,
            chatType: message.chatType,
            chatId: message.chatId,
            text: UNAUTHORIZED_EXTERNAL_REPLY,
            replyToMessageId: message.messageId,
            ...(message.replyContext ? { replyContext: message.replyContext } : {}),
          })
        } catch (error) {
          options.log('warn', `connector ${connectorId} could not send unauthorized notice: ${sanitizeConnectorText(errorText(error), live.secrets)}`)
        }
      }
      return
    }

    const dedupKey = `${connectorId}\n${message.messageId}`
    if (inFlightInbound.has(dedupKey) || state.processedMessageKeys.includes(dedupKey)) return
    inFlightInbound.add(dedupKey)
    try {
      // Each file is checked against the channel attachment rules before anything is stored; one the
      // workshop cannot hold is named in the text instead, so it never blocks the message.
      const uploads: ChannelUpload[] = []
      const rejected: string[] = []
      for (const file of message.attachments ?? []) {
        try { uploads.push(await prepareChannelUpload(file.name, file.data)) } catch { rejected.push(file.name) }
      }
      const text = [message.text, ...rejected.map(unreceivedAttachmentNote)].filter(Boolean).join('\n')
      const conversationName = message.chatType === 'group'
        ? (message.chatTitle?.trim() || message.chatId)
        : displayName
      const channel = await options.channels.ensureExternalChannel({
        connectorId: entry.id,
        platform: entry.platform,
        chatType: message.chatType,
        chatId: message.chatId,
        ...(message.chatTitle?.trim() ? { chatTitle: message.chatTitle.trim() } : {}),
        botId: entry.botId,
        name: conversationName,
      })
      const digest = createHash('sha256').update(dedupKey).digest('hex').slice(0, 24)
      const ledgerMessageId = `ext-in:${digest}`
      const wakeId = `ext-wake:${digest}`
      const { message: stored } = await options.channels.postExternalMessage({
        channelId: channel.id,
        authorId: `ext:${message.senderId}`,
        authorName: displayName,
        authorKind: 'user',
        text,
        ...(uploads.length > 0 && { uploads }),
      }, ledgerMessageId)
      if (message.fixedReply !== undefined) {
        // The connector cannot read this message: the fixed answer goes to the ledger and the
        // platform like any reply, but the Bot is not woken.
        const replyId = `bot-reply:${wakeId}`
        await options.channels.postExternalMessage({
          channelId: channel.id,
          authorKind: 'bot',
          authorId: entry.botId,
          text: message.fixedReply,
        }, replyId)
        await enqueueReply({
          deliveryId: `ext-out:${wakeId}`,
          connectorId: entry.id,
          channelId: channel.id,
          replyMessageId: replyId,
          chatType: message.chatType,
          chatId: message.chatId,
          text: message.fixedReply,
          replyToMessageId: message.messageId,
          ...(message.replyContext ? { replyContext: message.replyContext } : {}),
          createdAt: new Date(now()).toISOString(),
        })
      } else {
        // The ledger post is idempotent, and so is the wake (by wakeId): a redelivery
        // after a failed wake or a crash between the two steps still wakes the bot.
        // The dedup key is recorded only once the wake was accepted.
        const accepted = await options.wakeExternal({
          wakeId,
          botId: entry.botId,
          channelId: channel.id,
          messageId: stored.id,
          text: stored.text,
          external: {
            connectorId: entry.id,
            platform: entry.platform,
            chatType: message.chatType,
            chatId: message.chatId,
            senderDisplayName: displayName,
            incomingMessageId: message.messageId,
            ...(message.replyContext ? { replyContext: message.replyContext } : {}),
          },
        })
        if (!accepted) return
      }
      if (!state.processedMessageKeys.includes(dedupKey)) {
        state.processedMessageKeys.push(dedupKey)
        if (state.processedMessageKeys.length > PROCESSED_KEYS_MAX) {
          state.processedMessageKeys.splice(0, state.processedMessageKeys.length - PROCESSED_KEYS_MAX)
        }
      }
      await persist()
    } finally {
      inFlightInbound.delete(dedupKey)
    }
  }

  async function flushConnectorOutbox(connectorId: string): Promise<void> {
    if (stopped) return
    const live = runtimes.get(connectorId)
    let canSend = live !== undefined && live.status.status === 'connected'
    const currentTime = now()
    for (const item of state.outbox) {
      if (stopped) return
      if (item.connectorId !== connectorId || item.status !== 'pending') continue
      const createdAtMs = Date.parse(item.createdAt)
      if (Number.isFinite(createdAtMs) && currentTime - createdAtMs >= EXTERNAL_REPLY_EXPIRY_MS) {
        // Mark the ledger first (idempotent), so a crash before the outbox write
        // cannot leave an undelivered reply without its notice.
        try {
          await options.channels.markMessageDeliveryError(item.channelId, item.replyMessageId, EXTERNAL_EXPIRED_DELIVERY_REASON)
        } catch (error) {
          options.log('warn', `connector ${connectorId} could not mark expired reply: ${errorText(error)}`)
          continue
        }
        item.status = 'expired'
        item.expiredAt = new Date(currentTime).toISOString()
        trimOutbox()
        await persist()
        continue
      }
      if (!canSend || !live) continue
      try {
        const attachments = await owedAttachments(item)
        // A redelivery counts from the attachments the platform already acknowledged or the reply gave up.
        const sentBefore = item.sentAttachments ?? 0
        const cardsSentBefore = item.sentCards ?? 0
        await live.connector.send({
          deliveryId: item.deliveryId,
          chatType: item.chatType,
          chatId: item.chatId,
          text: item.text,
          ...(item.sentTextParts && { sentTextParts: item.sentTextParts }),
          ...(item.cards?.length && { cards: item.cards.slice(cardsSentBefore) }),
          ...(attachments.length > 0 && { attachments }),
          ...(item.replyToMessageId ? { replyToMessageId: item.replyToMessageId } : {}),
          ...(item.replyContext ? { replyContext: item.replyContext } : {}),
        }, (remaining, sent, sentCards = 0, sentTextParts) => {
          item.text = remaining
          item.sentTextParts = sentTextParts
          item.sentAttachments = sentBefore + sent
          item.sentCards = cardsSentBefore + sentCards
          return persist()
        })
        item.status = 'sent'
        item.sentAt = new Date(now()).toISOString()
        trimOutbox()
        await persist()
      } catch (error) {
        canSend = false
        options.log('warn', `connector ${connectorId} failed to send reply: ${sanitizeConnectorText(errorText(error), live.secrets)}`)
      }
    }
    if (canSend && live) await flushProactivePushes(connectorId)
  }

  /**
   * The files a pending reply still owes the platform, read back from its ledger message. A file
   * that is gone from disk is given up for good; a network fault, by contrast, leaves them for the
   * next attempt.
   */
  async function owedAttachments(item: OutboxEntry): Promise<ExternalOutgoingAttachment[]> {
    const digests = item.attachments?.slice(item.sentAttachments ?? 0) ?? []
    if (digests.length === 0) return []
    try {
      return await resolveReplyAttachments(item, digests)
    } catch (error) {
      if (!(error instanceof MissingReplyAttachment)) throw error
      options.log('error', `connector ${item.connectorId}: reply ${item.deliveryId} is delivered without attachment ${error.digest}, which is no longer stored`)
      return giveUpAttachments(item)
    }
  }

  /** Count every attachment of the reply as accounted for, so no later attempt offers one again. */
  async function giveUpAttachments(item: OutboxEntry): Promise<[]> {
    item.sentAttachments = item.attachments!.length
    await persist()
    return []
  }

  /** Name, MIME type and the stored path of each digest; a missing record or file cannot be sent again. */
  async function resolveReplyAttachments(item: OutboxEntry, digests: readonly string[]): Promise<ExternalOutgoingAttachment[]> {
    const message = await options.channels.getMessage(item.channelId, item.replyMessageId)
    const attachments: ExternalOutgoingAttachment[] = []
    for (const sha256 of digests) {
      const digest = sha256.slice(0, 12)
      const file = message.attachments?.find(attachment => attachment.sha256 === sha256)
      const media = file && await options.channels.resolveAttachment(item.channelId, item.replyMessageId, sha256)
      const stored = media && await stat(media.path).catch(() => undefined)
      if (!file || !media || !stored?.isFile()) throw new MissingReplyAttachment(digest)
      attachments.push({ name: file.name, mime: file.mime, path: media.path })
    }
    return attachments
  }

  function flushOutbox(connectorId?: string): Promise<void> {
    if (connectorId !== undefined) {
      const previous = flushChains.get(connectorId) ?? Promise.resolve()
      const next = previous.then(() => flushConnectorOutbox(connectorId), () => flushConnectorOutbox(connectorId))
      flushChains.set(connectorId, next)
      void next.finally(() => {
        if (flushChains.get(connectorId) === next) flushChains.delete(connectorId)
      })
      return next
    }
    const ids = new Set<string>([...runtimes.keys(), ...state.outbox.filter(item => item.status === 'pending').map(item => item.connectorId)])
    return Promise.all([...ids].map(id => flushOutbox(id))).then(() => undefined)
  }

  /** Stores a reply durably, then tries to deliver it. `live-run` cards are never broadcast externally. */
  async function enqueueReply(reply: ExternalReplyRecord): Promise<void> {
    const filteredCards = reply.cards?.filter(card => card.kind !== 'live-run')
    const normalized: ExternalReplyRecord = {
      ...reply,
      ...(filteredCards?.length ? { cards: filteredCards } : { cards: undefined }),
    }
    if (!normalized.cards) delete normalized.cards
    if (!normalized.text.trim() && !normalized.cards?.length && !normalized.attachments?.length) return
    if (!state.outbox.some(item => item.deliveryId === normalized.deliveryId)) {
      state.outbox.push({ ...normalized, status: 'pending' })
      await persist()
    }
    await flushOutbox(normalized.connectorId)
  }

  function proactiveTargets(botId: string) {
    return [...runtimes.values()].filter(({ entry }) => entry.botId === botId && entry.enabled &&
      entry.members.length > 0 && options.proactiveEnabled?.(entry.id) !== false)
  }

  function alertTargets(botId: string) {
    if (options.botNotificationsEnabled?.(botId) === false) return []
    return [...runtimes.values()].filter(({ entry }) => entry.botId === botId && entry.enabled &&
      entry.members.length > 0 && (options.alertEnabled ? options.alertEnabled(entry.id) : options.proactiveEnabled?.(entry.id) !== false))
  }

  async function sendProactive(botId: string, alertId: string, text: string): Promise<void> {
    if (stopped) return
    const targets = alertTargets(botId)
    if (!targets.length) return
    for (const { entry } of targets) {
      for (const { id: chatId } of entry.members) {
        const ref = createHash('sha256').update(JSON.stringify([alertId, entry.id, chatId])).digest('hex')
        if (state.decisionPushes.some(push => push.ref === ref)) continue
        state.decisionPushes.push({ ref, connectorId: entry.id, botId, chatId, text, status: 'pending', createdAt: new Date(now()).toISOString() })
      }
    }
    await persist()
    await Promise.all(targets.map(({ entry }) => flushOutbox(entry.id)))
  }

  /** Only newly posted decisions go to the owner's listed members. */
  function decisionPosted(channel: ChannelRecord, message: ChannelMessage): void {
    if (stopped || !channel.rootProject || channel.external) return
    const pending = pendingDecisionCards(channel, message)
    if (pending.length === 0) return
    const targets = proactiveTargets(channel.ownerBotId)
    if (targets.length === 0) return
    const companionCards = (message.cards ?? []).filter(card => card.kind === 'ticket' || card.kind === 'evidence' || card.kind === 'diff')
    const webBaseUrl = options.webBaseUrl?.()
    for (const live of targets) {
      for (const cardIndex of pending) {
        const card = message.cards![cardIndex]! as DecisionCardPayload
        for (const member of live.entry.members) {
          state.decisionPushes.push({
            ref: newDecisionRef(),
            connectorId: live.entry.id,
            channelId: channel.id,
            messageId: message.id,
            cardIndex,
            chatId: member.id,
            text: decisionPushText(channel, { ...card, ticketKey: card.ticketKey ?? message.ticketKey }, {
              bodyText: message.text,
              companionCards,
              webBaseUrl,
            }),
            options: card.options.map(option => option.label),
            status: 'pending',
            createdAt: new Date(now()).toISOString(),
          })
        }
      }
    }
    // Every reference is durable before its buttons go out, so a press is never orphaned by a crash in between.
    void persist().then(() => Promise.all(targets.map(live => flushOutbox(live.entry.id)))).catch(error => {
      options.log('warn', `connector manager failed to queue decision pushes: ${errorText(error)}`)
    })
  }

  /**
   * Sends the pushes still pending for one connector, oldest first. A refusal for good (the member
   * never opened the chat, or blocked the Bot) fails that one push; a network fault leaves the rest for the
   * next flush, so neither holds back the replies that follow.
   */
  async function flushProactivePushes(connectorId: string): Promise<void> {
    if (stopped) return
    const live = runtimes.get(connectorId)
    if (!live || live.status.status !== 'connected') return
    const currentTime = now()
    for (const push of state.decisionPushes) {
      if (stopped) return
      if (push.connectorId !== connectorId || push.status !== 'pending') continue
      const entry = loadedEntries.get(connectorId)
      const createdAtMs = Date.parse(push.createdAt)
      // A member this connection no longer lets wake the Bot is offered nothing.
      const isAlertPush = 'botId' in push
      const enabledForPush = isAlertPush
        ? (options.botNotificationsEnabled?.(push.botId) !== false &&
          (options.alertEnabled ? options.alertEnabled(connectorId) : options.proactiveEnabled?.(connectorId) !== false))
        : options.proactiveEnabled?.(connectorId) !== false
      if ((Number.isFinite(createdAtMs) && currentTime - createdAtMs >= EXTERNAL_REPLY_EXPIRY_MS) ||
          !entry?.enabled || !enabledForPush || !entry.members.some(member => member.id === push.chatId) ||
          (isAlertPush && entry.botId !== push.botId)) {
        push.status = 'failed'
        await persist()
        continue
      }
      const kind = 'options' in push ? 'decision' : 'alert'
      try {
        if ('options' in push && live.connector.sendButtons && options.actOnCard) {
          push.platformMessageId = await live.connector.sendButtons(push.chatId, push.text, decisionButtons(push))
          push.status = 'delivered'
        } else if ('options' in push) {
          await live.connector.sendProactive(push.chatId, `${push.text}\n可选操作：${push.options.join(' / ')}\n请在工坊的「待我拍板」中处理。`)
          push.status = 'collapsed'
        } else {
          await live.connector.sendProactive(push.chatId, push.text, push.sentTextParts, (text, _sent, _cards, sentTextParts) => {
            push.text = text
            push.sentTextParts = sentTextParts
            return persist()
          })
          push.status = 'collapsed'
        }
        push.sentAt = new Date(now()).toISOString()
        await persist()
      } catch (error) {
        if (error instanceof ExternalRequestRefused && (error.status === 400 || error.status === 403)) {
          push.status = 'failed'
          await persist()
          options.log('warn', `connector ${connectorId}: ${kind} push ${push.ref} was refused for good (HTTP ${error.status})`)
          continue
        }
        options.log('warn', `connector ${connectorId}: ${kind} push ${push.ref} failed: ${sanitizeConnectorText(errorText(error), live.secrets)}`)
        return
      }
    }
    trimDecisionPushes()
  }

  /** The current card of one push; undefined once its message is gone from the channel. */
  async function decisionCardOf(push: DecisionPushRecord): Promise<DecisionCardPayload | undefined> {
    try {
      const card = await options.channels.getCard(push.channelId, push.messageId, push.cardIndex)
      return card.kind === 'decision' ? card : undefined
    } catch {
      return undefined
    }
  }

  /**
   * A pressed button. The press is answered at once, then the decision goes through the very channel the Web
   * App uses, so it runs at most once. Only someone this connection lets wake the Bot may decide.
   * Nothing here throws: a press must never stop the poll of its connection.
   */
  async function handleCallback(connectorId: string, callback: ExternalCallbackQuery): Promise<void> {
    const live = runtimes.get(connectorId)
    const entry = loadedEntries.get(connectorId)
    if (!live || !entry || entry.error || !entry.enabled) return
    const secrets = live.secrets
    const warn = (what: string, error: unknown): void => {
      options.log('warn', `connector ${connectorId}: ${what}: ${sanitizeConnectorText(errorText(error), secrets)}`)
    }
    const answer = async (text: string, alert: boolean): Promise<void> => {
      try {
        await live.connector.answerCallback?.(callback.callbackId, text, alert)
      } catch (error) {
        warn(`decision callback ${callback.callbackId} could not be answered`, error)
      }
    }
    /** Rewrites the message the member pressed; the outcome follows the text they already read. */
    const edit = async (push: DecisionPushRecord, outcome: string, keepButtons: boolean): Promise<void> => {
      try {
        await live.connector.editMessage?.(callback.chatId, callback.messageId, `${push.text}\n\n${outcome}`, keepButtons ? decisionButtons(push) : undefined)
      } catch (error) {
        warn(`decision push ${push.ref} could not be rewritten`, error)
      }
    }
    try {
      if (!memberAuthorized(entry, callback.senderId)) {
        await answer(DECISION_NO_PERMISSION, true)
        return
      }
      const press = parseDecisionCallback(callback.data)
      const push = press && state.decisionPushes.find(item => item.connectorId === connectorId && item.ref === press.ref && item.chatId === callback.chatId)
      if (!press || !push || !('options' in push)) {
        await answer(DECISION_GONE, true)
        return
      }
      const card = await decisionCardOf(push)
      const option = card && press.optionIndex < card.options.length ? card.options[press.optionIndex] : undefined
      if (!card || !option) {
        await answer(DECISION_GONE, true)
        push.status = 'collapsed'
        await persist()
        await edit(push, DECISION_GONE, false)
        return
      }
      // Decided already, on the Web App, by another press, or a proposal that expired: the buttons go, nothing runs.
      if (card.resolvedOptionId !== undefined) {
        await answer(DECISION_DONE, true)
        push.status = 'collapsed'
        await persist()
        await edit(push, decisionHandledText(decisionResult(card)), false)
        return
      }
      await answer(DECISION_SUBMITTED, false)
      try {
        await options.actOnCard!({ channelId: push.channelId, messageId: push.messageId, cardIndex: push.cardIndex,
          action: 'resolve_decision', optionId: option.id })
      } catch (error) {
        const settled = await decisionCardOf(push)
        if (settled?.resolvedOptionId !== undefined) {
          push.status = 'collapsed'
          await persist()
          await edit(push, decisionHandledText(decisionResult(settled)), false)
          return
        }
        warn(`decision ${push.ref} could not be recorded`, error)
        await edit(push, DECISION_SUBMIT_FAILED, true)
        return
      }
      push.status = 'collapsed'
      await persist()
      await edit(push, decisionChosenText(option.label), false)
    } catch (error) {
      warn('decision callback failed', error)
    }
  }

  function clearTypingTimer(): void {
    if (typingTimer !== undefined) {
      clearInterval(typingTimer)
      typingTimer = undefined
    }
  }

  /** Send one typing indicator; a slow or failing request is logged and never blocks the Bot's turn. */
  async function sendTyping(key: string): Promise<void> {
    const conversation = typingConversations.get(key)
    const live = conversation ? runtimes.get(conversation.connectorId) : undefined
    if (!conversation || !live || live.status.status !== 'connected' || !live.connector.typing || typingInFlight.has(key)) return
    typingInFlight.add(key)
    try {
      await live.connector.typing(conversation.chatType, conversation.chatId)
    } catch (error) {
      // A connector that was stopped or restarted meanwhile is not worth a warning.
      if (runtimes.get(conversation.connectorId) === live) {
        options.log('warn', `connector ${conversation.connectorId} could not send typing status: ${sanitizeConnectorText(errorText(error), live.secrets)}`)
      }
    } finally {
      typingInFlight.delete(key)
    }
  }

  async function setTyping(connectorId: string, chat: { chatType: ExternalChatType; chatId: string }, active: boolean): Promise<void> {
    const { chatType, chatId } = chat
    const key = `${connectorId}\n${chatType}\n${chatId}`
    if (active) {
      if (typingConversations.has(key)) return
      typingConversations.set(key, { connectorId, chatType, chatId })
      // The first indicator goes out at once; the timer refreshes it while the turn runs.
      void sendTyping(key)
      if (typingConversations.has(key) && typingTimer === undefined) {
        typingTimer = setInterval(() => { for (const key of typingConversations.keys()) void sendTyping(key) }, TYPING_REFRESH_MS)
        typingTimer.unref()
      }
      return
    }
    typingConversations.delete(key)
    if (typingConversations.size === 0) clearTypingTimer()
  }

  async function stopRuntime(connectorId: string): Promise<void> {
    const existing = runtimes.get(connectorId)
    if (!existing) return
    runtimes.delete(connectorId)
    for (const [key, conversation] of typingConversations) {
      if (conversation.connectorId === connectorId) typingConversations.delete(key)
    }
    if (typingConversations.size === 0) clearTypingTimer()
    try {
      await existing.connector.stop()
    } catch (error) {
      options.log('warn', `connector ${connectorId} stop failed: ${sanitizeConnectorText(errorText(error), existing.secrets)}`)
    }
  }

  async function startRuntime(entry: LoadedConnectorEntry): Promise<void> {
    const secrets = collectSecretStrings(entry.credentials)
    const factory = factories.get(entry.platform)
    if (!factory) {
      const reason = entry.platform === 'mock'
        ? 'mock platform is only available in test or isolated environments'
        : `unsupported connector platform: ${entry.platform}`
      entry.error = reason
      options.log('warn', `connector ${entry.id}: ${reason}`)
      return
    }
    const connector = factory(entry, {
      stateDir: options.stateDir,
      mockStateDir: options.mockStateDir,
      webBaseUrl: () => options.webBaseUrl?.(),
      now,
      log: (level, message) => options.log(level, `connector ${entry.id}: ${sanitizeConnectorText(message, secrets)}`),
    })
    const live: LiveConnector = {
      entry,
      secrets,
      connector,
      ...(entry.platform === 'mock' ? { mock: connector as MockConnector } : {}),
      status: { status: 'connecting' },
    }
    runtimes.set(entry.id, live)
    try {
      await connector.start({
        onMessage: message => handleIncoming(entry.id, message),
        onCallback: callback => handleCallback(entry.id, callback),
        onStatusChange: snapshot => {
          if (runtimes.get(entry.id) !== live) return
          const previous = live.status.status
          live.status = sanitizeStatus(snapshot, secrets)
          if (live.status.status === 'connected' && previous !== 'connected') {
            void flushOutbox(entry.id)
          }
        },
      })
      if (runtimes.get(entry.id) === live) {
        live.status = sanitizeStatus(connector.status(), secrets)
        if (live.status.status === 'connected') void flushOutbox(entry.id)
      }
    } catch (error) {
      const reason = sanitizeConnectorText(errorText(error), secrets)
      options.log('error', `connector ${entry.id} failed to start: ${reason}`)
      if (runtimes.get(entry.id) === live) {
        live.status = { status: 'error', reason }
      }
    }
  }

  async function applyReload(): Promise<void> {
    if (stopped) return
    const loaded = await loadConnectorsConfig(options.configPath, { allowMock })
    if (stopped) return
    if (loaded.signature === loadedSignature && loaded.errors.length === configErrors.length &&
        loaded.errors.every((item, index) => item === configErrors[index])) {
      return
    }
    loadedSignature = loaded.signature
    configErrors = loaded.errors
    for (const error of loaded.errors) {
      options.log('warn', `external connector config: ${error}`)
    }
    const nextEntries = new Map<string, LoadedConnectorEntry>()
    for (const entry of loaded.entries) nextEntries.set(entry.id, entry)
    loadedEntries = nextEntries

    // Stop connectors removed from config or disabled/invalidated.
    for (const id of [...runtimes.keys()]) {
      const next = nextEntries.get(id)
      if (!next || next.error || !next.enabled) {
        await stopRuntime(id)
      }
    }

    // Start new connectors or restart those whose transport config changed.
    for (const entry of nextEntries.values()) {
      if (entry.error || !entry.enabled) continue
      const live = runtimes.get(entry.id)
      if (live) {
        if (live.entry.transportSignature === entry.transportSignature) {
          live.entry = entry
          continue
        }
        await stopRuntime(entry.id)
      }
      await startRuntime(entry)
    }
  }

  /** The state of one entry as the settings page shows it: a rejected entry explains why, a disabled one is off. */
  function snapshotOf(entry: LoadedConnectorEntry): ExternalConnectorStatusSnapshot {
    if (entry.error) return { status: 'error', reason: entry.error }
    if (!entry.enabled) return { status: 'disconnected', reason: '连接已停用' }
    return runtimes.get(entry.id)?.status ?? { status: 'disconnected', reason: '尚未连接' }
  }

  /** One entry without its credential values: each credential field only says whether it holds a value and a masked hint. */
  function recordOf(entry: LoadedConnectorEntry): ConnectorRecord {
    const snapshot = snapshotOf(entry)
    const rejected = state.lastRejectedMemberId[entry.id]
    const credentialsConfigured: Record<string, boolean> = {}
    const credentialsHint: Record<string, string> = {}
    for (const [key, value] of Object.entries(entry.credentials)) {
      const configured = typeof value === 'string' ? value.trim() !== '' : value !== null && value !== undefined
      credentialsConfigured[key] = configured
      if (configured) credentialsHint[key] = maskCredentialHint(value)
    }
    return {
      id: entry.id,
      platform: entry.platform,
      botId: entry.botId,
      members: entry.members.map(member => ({ ...member })),
      enabled: entry.enabled,
      credentialsConfigured,
      credentialsHint,
      status: snapshot.status,
      ...(snapshot.reason ? { reason: snapshot.reason } : {}),
      ...(snapshot.account ? { account: snapshot.account } : {}),
      ...(rejected ? { lastRejectedMemberId: rejected } : {}),
    }
  }

  /** Write one change to `connectors.json` and apply it; resolves to the id of the connector it concerned. */
  function commit(change: ConnectorChange): Promise<string> {
    const committed = writeChain.then(async () => {
      const id = await writeConnectorChange(options.configPath, change, {
        allowMock,
        platforms: [...factories.keys()],
      })
      options.log('info', `connector settings: ${change.kind} ${id}`)
      await reload()
      if (change.kind === 'remove') {
        await stopRuntime(id)
        let stateChanged = false
        if (Object.prototype.hasOwnProperty.call(state.lastRejectedMemberId, id)) {
          delete state.lastRejectedMemberId[id]
          stateChanged = true
        }
        const prefix = `${id}\n`
        for (const key of Object.keys(state.rejectedNoticeAt)) {
          if (key.startsWith(prefix)) {
            delete state.rejectedNoticeAt[key]
            stateChanged = true
          }
        }
        if (stateChanged) await persist()
      }
      return id
    })
    writeChain = committed.catch(() => {})
    return committed
  }

  /** The state of the connector a finished change concerned. */
  async function recordAfter(committed: Promise<string>): Promise<ConnectorRecord> {
    const id = await committed
    const entry = loadedEntries.get(id)
    if (!entry) throw new ConnectorSettingsError('connector_not_found', `连接不存在：${id}`)
    return recordOf(entry)
  }

  function reload(): Promise<void> {
    const next = reloadChain.then(applyReload, applyReload)
    reloadChain = next.catch(error => {
      options.log('warn', `connector config reload failed: ${errorText(error)}`)
    })
    return next
  }

  function startWatcher(): void {
    const dir = dirname(options.configPath)
    const file = basename(options.configPath)
    try {
      watcher = watch(dir, (_event, changed) => {
        if (changed && changed.toString() !== file) return
        if (watchDebounce) clearTimeout(watchDebounce)
        watchDebounce = setTimeout(() => {
          watchDebounce = undefined
          void reload()
        }, 50)
        watchDebounce.unref()
      })
      watcher.on('error', () => {
        // Fallback polling stays active if fs.watch cannot watch this directory.
      })
      watcher.unref()
    } catch {
      // Directory may not exist yet; polling handles creation.
    }
  }

  return {
    async start(): Promise<void> {
      if (started || stopped) return
      started = true
      try {
        const raw = await readFile(statePath, 'utf8')
        const loaded = parsePersistedState(raw)
        state.processedMessageKeys = loaded.processedMessageKeys
        state.rejectedNoticeAt = loaded.rejectedNoticeAt
        state.lastRejectedMemberId = loaded.lastRejectedMemberId
        state.outbox = loaded.outbox
        state.decisionPushes = loaded.decisionPushes
      } catch {
        // Fresh state when no file exists yet.
      }
      await reload()
      if (stopped) return
      await flushOutbox()
      if (stopped) return
      unsubscribeChannels = options.channels.subscribeMessages(decisionPosted)
      startWatcher()
      pollTimer = setInterval(() => { void reload() }, CONFIG_POLL_MS)
      pollTimer.unref()
      expiryTimer = setInterval(() => { void flushOutbox() }, EXPIRY_SWEEP_MS)
      expiryTimer.unref()
    },

    async stop(): Promise<void> {
      if (stopped) return
      stopped = true
      unsubscribeChannels?.()
      unsubscribeChannels = undefined
      if (watchDebounce) { clearTimeout(watchDebounce); watchDebounce = undefined }
      if (watcher) { watcher.close(); watcher = undefined }
      if (pollTimer) { clearInterval(pollTimer); pollTimer = undefined }
      if (expiryTimer) { clearInterval(expiryTimer); expiryTimer = undefined }
      typingConversations.clear()
      clearTypingTimer()
      await reloadChain.catch(() => {})
      // Stop the transports first so rate-limited sends can return to the persistent outbox.
      await Promise.allSettled([...runtimes.keys()].map(id => stopRuntime(id)))
      await Promise.allSettled([...flushChains.values()])
      await persistChain
    },

    reload,

    summariesForBot(botId: string): AgentConnectorSummary[] {
      const summaries: AgentConnectorSummary[] = []
      for (const entry of loadedEntries.values()) {
        if (entry.botId !== botId) continue
        const snapshot = snapshotOf(entry)
        const rejected = state.lastRejectedMemberId[entry.id]
        summaries.push({
          id: entry.id,
          platform: entry.platform,
          status: snapshot.status,
          ...(snapshot.reason ? { reason: snapshot.reason } : {}),
          ...(snapshot.account ? { account: snapshot.account } : {}),
          ...(rejected ? { lastRejectedMemberId: rejected } : {}),
        })
      }
      return summaries
    },

    list(): ConnectorRecord[] {
      return [...loadedEntries.values()].map(recordOf)
    },

    save(params): Promise<ConnectorRecord> {
      return recordAfter(commit({ kind: 'save', params }))
    },

    setEnabled(params): Promise<ConnectorRecord> {
      return recordAfter(commit({ kind: 'setEnabled', params }))
    },

    async remove(id): Promise<void> {
      await commit({ kind: 'remove', params: { id } })
    },

    async test(params, signal): Promise<ConnectorTestResult> {
      const resolved = await resolveConnectorTestCredentials(options.configPath, params, {
        platforms: [...factories.keys()],
      })
      const factory = factories.get(params.platform)
      if (!factory?.test) {
        return { ok: false, message: `该平台暂不支持连通性测试：${params.platform}` }
      }
      const timeoutMs = Math.max(1, Math.min(options.testTimeoutMs ?? CONNECTOR_TEST_TIMEOUT_MS, CONNECTOR_TEST_TIMEOUT_MS))
      let outcome: ConnectorTestResult
      try {
        outcome = await factory.test(resolved.credentials, { timeoutMs, ...(signal ? { signal } : {}) })
      } catch (error) {
        outcome = { ok: false, message: errorText(error) || '连通性测试失败' }
      }
      const account = outcome.account !== undefined ? sanitizeConnectorText(outcome.account, resolved.secrets).trim() : ''
      const message = outcome.message !== undefined ? sanitizeConnectorText(outcome.message, resolved.secrets).trim() : ''
      return {
        ok: outcome.ok,
        ...(account ? { account } : {}),
        ...(message ? { message } : {}),
      }
    },

    removeForBot(botId: string, hooks?: { onCommitted?: () => void }): Promise<string[]> {
      const removed = writeChain.then(async () => {
        const { changed, ids } = await removeConnectorsForBot(options.configPath, botId)
        if (!changed) return []
        hooks?.onCommitted?.()
        const removedSet = new Set(ids)
        options.log('info', `connector settings: removeForBot ${botId}${ids.length > 0 ? ` (${ids.join(', ')})` : ''}`)
        state.outbox = state.outbox.filter(item => !removedSet.has(item.connectorId))
        state.decisionPushes = state.decisionPushes.filter(push =>
          !removedSet.has(push.connectorId) && (!('botId' in push) || push.botId !== botId))
        for (const id of removedSet) {
          delete state.lastRejectedMemberId[id]
          for (const key of Object.keys(state.rejectedNoticeAt)) {
            if (key.startsWith(`${id}\n`)) delete state.rejectedNoticeAt[key]
          }
        }
        let failure: unknown
        try {
          await persist()
        } catch (error) {
          failure = error
        }
        try {
          await reload()
        } catch (error) {
          failure ??= error
        }
        for (const id of removedSet) {
          try {
            await stopRuntime(id)
          } catch (error) {
            failure ??= error
          }
        }
        if (failure !== undefined) throw failure
        return ids
      })
      writeChain = removed.catch(() => {})
      return removed
    },

    canReplyWithTickets(connectorId, botId) {
      const entry = loadedEntries.get(connectorId)
      return entry?.botId === botId && entry.enabled && entry.ticketReplies === true
    },

    sendProactive,
    enqueueReply,

    flushOutbox,

    setTyping,

    errors(): string[] {
      return [...configErrors]
    },

    getMock(connectorId: string): MockConnector | undefined {
      return runtimes.get(connectorId)?.mock
    },
  }
}
