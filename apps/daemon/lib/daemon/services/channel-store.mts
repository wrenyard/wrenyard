/**
 * Daemon-owned channel store: Slack-style channels with a mandatory Owner Bot,
 * a main message feed, one level of threads, and typed rich cards.
 *
 * Layout under `<stateRoot>/channels/<wsHash>/`:
 *   channels.json               every ChannelRecord, rewritten atomically
 *   read-state.json             last read message per channel
 *   messages/<channelId>.jsonl  append-only messages and delivery records
 *
 * Only the daemon assigns root-project bindings. Every channel keeps a
 * non-empty `ownerBotId`. A reply names an existing main-feed message of
 * the same channel as `threadRootId`, so threads never nest and never leak into
 * the main feed.
 *
 * The store is the single writer for its directory. Mutations are serialized
 * and the in-memory projection (channel map, per-channel feed and thread index)
 * is updated only after the durable write succeeds.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ChannelAttachmentFiles, attachmentDigest, channelPathId, prepareChannelUpload, restoreChannelAttachments, type ChannelUpload } from './channel-attachments.mts'
import { readMessageAttachment, type MessageAttachmentScope } from './bot-agents/message-attachments.mts'
import { PendingUploads } from './ticket-uploads.mts'
import { MAX_TICKET_ATTACHMENTS_PER_UPLOAD, userMessageBody } from '@wrenyard/protocol/common'
import { readOrigin } from '../../protocol/methods/message-origin.mts'
import { workspaceHash } from '@wrenyard/paths'
import { proposalResultMessageId, ticketCard } from '../../core/ticket/channel-events.mts'
import { TicketBoard } from '../../core/ticket/store.mts'
import { resolveEnvName } from '../../config/env-name.mts'
import { isProjectVisible, resolveHostVisibleProjects } from '../../core/project/visibility.mts'
import { isTicketNotificationVisible } from '../../core/ticket/visibility.mts'
import { TICKET_STATUSES, type TicketView } from '../../core/ticket/types.mts'
import type { ThreadDecision } from '../../core/ticket/thread-feed.mts'
import { DECISION_OPTION_LABEL_MAX_LENGTH, DECISION_PROMPT_MAX_LENGTH, DECISION_SUMMARY_MAX_LENGTH, PROPOSAL_DECISIONS, TICKET_BOT_AUTHOR_PREFIX, channelMessageSummary, projectBotId, rootProjectOf } from '@wrenyard/protocol/channel'
import { publishWrenyardEvent } from '../../events/event-bus.mts'
import type {
  ChannelAttachment,
  ChannelAttachmentUploadParams,
  ChannelAuthorKind,
  ChannelCardPostParams,
  ChannelCreateParams,
  ChannelErrorCode,
  ChannelMessage,
  ChannelMessageListParams,
  ChannelMessageListResult,
  ChannelMessagePostParams,
  ChannelReadCursor,
  ChannelRecord,
  ChannelThreadListParams,
  ChannelThreadListResult,
  ChannelThreadReplyParams,
  ChannelThreadSummary,
  ChannelUpdateParams,
  DecisionCardPayload,
  DecisionOption,
  EvidenceArtifactMediaType,
  EvidenceCardPayload,
  ExternalChannelMeta,
  ExternalChatType,
  RichCardPayload,
  TicketCardPayload,
} from '@wrenyard/protocol/channel'

export class ChannelStoreError extends Error {
  readonly code: ChannelErrorCode
  constructor(code: ChannelErrorCode, message: string) {
    super(message)
    this.name = 'ChannelStoreError'
    this.code = code
  }
}

export interface ChannelStoreOptions {
  /** The Wrenyard state root; channels live in `<stateRoot>/channels/<wsHash>/`. */
  stateRoot: string
  /** The workspace whose hash scopes the channel directory. */
  workspaceRoot: string
  envName?: () => string
  botName?: (id: string) => string | undefined
  /** Clock for createdAt/updatedAt; defaults to the system clock. */
  now?: () => Date
}

export const CHANNEL_NAME_MAX_LENGTH = 80
export const CHANNEL_TOPIC_MAX_LENGTH = 500
export const CHANNEL_MESSAGE_TEXT_MAX_LENGTH = 40_000
export const CHANNEL_MESSAGE_MAX_CARDS = 20
export const CHANNEL_MESSAGE_LIST_DEFAULT_LIMIT = 50
export const CHANNEL_MESSAGE_LIST_MAX_LIMIT = 1000
export const CHANNEL_THREAD_LIST_MAX_LIMIT = 200

// These pre-binding channel IDs own the original project feeds.
const ORIGINAL_PROJECT_CHANNELS = new Map([
  ['ch_ca427e2c362e', 'wrenyard'],
  ['ch_cb7c5304db68', 'gol'],
])

const AUTHOR_KINDS: readonly ChannelAuthorKind[] = ['user', 'bot', 'system']
/** Ids name files, so only path-safe ids are ever accepted from disk. */
const SAFE_ID = channelPathId
const CREATE_FIELDS = new Set(['name', 'topic', 'ownerBotId', 'memberBotIds'])
const UPDATE_FIELDS = new Set(['channelId', 'name', 'topic', 'ownerBotId', 'memberBotIds'])
const POST_FIELDS = new Set(['channelId', 'authorId', 'authorKind', 'text', 'cards', 'uploads', 'origin'])
const REPLY_FIELDS = new Set([...POST_FIELDS, 'threadRootId'])
const CARD_POST_FIELDS = new Set(['channelId', 'authorId', 'authorKind', 'text', 'card', 'threadRootId'])

type PrivateChannelVisibility = { kind: 'dm' } | { kind: 'ticket'; rootProject: string | null }

interface ChannelFeed {
  /** A torn append must end on its own line before the next record is written. */
  needsNewline: boolean
  readonly byId: Map<string, ChannelMessage>
  readonly order: Map<string, number>
  latestMessage?: ChannelMessage
  latestUnreadCandidate?: ChannelMessage
  readonly decisionMessages: Set<string>
  /** Escalations already answered by an Owner Bot card, keyed by thread and author. */
  readonly resolvedEscalations: Set<string>
  /** Message ids in append order. Card edits preserve feed and thread positions. */
  readonly roots: string[]
  readonly threads: Map<string, string[]>
  readonly pendingTicketReplies: Map<string, string>
  readonly privateVisibility: Map<string, PrivateChannelVisibility>
}

interface ChannelsFile {
  version: 1
  channels: ChannelRecord[]
}

export class ChannelStore {
  /** `<stateRoot>/channels/<wsHash>` */
  readonly dir: string
  readonly #workspace: string
  readonly envName: () => string
  readonly #botName: ChannelStoreOptions['botName']
  readonly #now: () => Date
  readonly #stateRoot: string
  readonly #uploads = new PendingUploads<ChannelUpload>('channel')
  readonly #attachmentFiles: ChannelAttachmentFiles
  #channels: Map<string, ChannelRecord> | undefined
  #loading: Promise<Map<string, ChannelRecord>> | undefined
  #readCursors: Map<string, ChannelReadCursor> | undefined
  #localProjectRoots: ReadonlySet<string> | undefined
  readonly #feeds = new Map<string, Promise<ChannelFeed>>()
  readonly #listeners = new Set<(channel: ChannelRecord, message: ChannelMessage, hops: number, ownerOnly?: boolean) => void>()
  #queue: Promise<unknown> = Promise.resolve()

  constructor(options: ChannelStoreOptions) {
    this.#botName = options.botName
    this.#workspace = options.workspaceRoot
    this.#stateRoot = options.stateRoot
    this.envName = options.envName ?? (() => resolveEnvName({}))
    const hash = workspaceHash(options.workspaceRoot)
    this.dir = join(options.stateRoot, 'channels', hash)
    this.#attachmentFiles = new ChannelAttachmentFiles(options.stateRoot, hash)
    this.#now = options.now ?? (() => new Date())
  }

  // ─── Channels ───────────────────────────────────────────────────────

  createChannel(input: ChannelCreateParams): Promise<ChannelRecord> {
    return this.#exclusive(async () => {
      const fields = expectObject(input, CREATE_FIELDS, 'channel.create')
      const channels = await this.#loadChannels()
      const name = parseName(fields.name)
      assertNameFree(channels, name)
      const ownerBotId = parseOwner(fields.ownerBotId)
      const topic = parseTopic(fields.topic)
      const memberBotIds = parseMembers(fields.memberBotIds, ownerBotId, [])
      const record: ChannelRecord = {
        id: newId('ch'),
        name,
        ...(topic === undefined ? {} : { topic }),
        ownerBotId,
        memberBotIds,
        createdAt: this.#now().toISOString(),
      }
      const next = new Map(channels)
      next.set(record.id, record)
      await this.#writeChannels(next)
      return record
    })
  }

  /** Visible channels, oldest first. External connector conversations are listed separately. */
  async listChannels(): Promise<ChannelRecord[]> {
    const channels = await this.#loadChannels()
    return [...channels.values()].filter(channel => !channel.external && this.#isVisible(channel))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  }

  /** Read-only external connector conversations, oldest first. */
  async listExternalChannels(): Promise<ChannelRecord[]> {
    const channels = await this.#loadChannels()
    return [...channels.values()].filter(channel => channel.external !== undefined)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  }

  /** Find or create the durable channel ledger for one external conversation. */
  ensureExternalChannel(input: {
    connectorId: string
    platform: string
    chatType: ExternalChatType
    chatId: string
    chatTitle?: string
    botId: string
    name: string
  }): Promise<ChannelRecord> {
    return this.#exclusive(async () => {
      const channels = await this.#loadChannels()
      const name = parseName(input.name)
      const ownerBotId = parseOwner(input.botId)
      const chatTitle = input.chatTitle?.trim() || undefined
      const existing = [...channels.values()].find(channel =>
        channel.external?.connectorId === input.connectorId &&
        channel.external.chatType === input.chatType &&
        channel.external.chatId === input.chatId)
      const external: ExternalChannelMeta = {
        connectorId: input.connectorId,
        platform: input.platform,
        chatType: input.chatType,
        chatId: input.chatId,
        ...(chatTitle === undefined ? {} : { chatTitle }),
      }
      if (existing) {
        const unchanged = existing.name === name && existing.ownerBotId === ownerBotId &&
          existing.external?.platform === external.platform && existing.external?.chatTitle === external.chatTitle
        if (unchanged) return existing
        const updated: ChannelRecord = {
          ...existing,
          name,
          external,
          ownerBotId,
          memberBotIds: [ownerBotId],
          updatedAt: this.#now().toISOString(),
        }
        const next = new Map(channels)
        next.set(updated.id, updated)
        await this.#writeChannels(next)
        return updated
      }
      const record: ChannelRecord = {
        id: newId('ch'),
        name,
        external,
        ownerBotId,
        memberBotIds: [ownerBotId],
        createdAt: this.#now().toISOString(),
      }
      const next = new Map(channels)
      next.set(record.id, record)
      await this.#writeChannels(next)
      void publishWrenyardEvent({
        id: randomUUID(), kind: 'channel.external_updated', source: 'channel', severity: 'info',
        occurredAt: record.createdAt, refs: {}, data: { workspace: this.#workspace, channelId: record.id },
      })
      return record
    })
  }

  /**
   * Record one external user message or bot reply in an external conversation ledger, once per message id.
   * `uploads` are new files written beside the ledger; `attachments` are files already in the channel directory.
   */
  postExternalMessage(
    input: {
      channelId: string
      authorId: string
      authorName?: string
      authorKind: ChannelAuthorKind
      text: string
      uploads?: readonly ChannelUpload[]
      attachments?: readonly ChannelAttachment[]
      cards?: readonly TicketCardPayload[]
    },
    messageId: string,
  ): Promise<{ message: ChannelMessage; created: boolean }> {
    return this.#exclusive(async () => {
      const channels = await this.#loadChannels()
      const channel = await this.getChannel(input.channelId)
      if (!channel.external) throw new ChannelStoreError('channel_field_invalid', 'Channel is not an external conversation')
      const feed = await this.#loadFeed(channel.id)
      const existing = feed.byId.get(messageId)
      // A redelivered message returns its record; its files are not written a second time.
      if (existing) return { message: existing, created: false }
      const authorId = parseAuthorId(input.authorId)
      const authorKind = parseAuthorKind(input.authorKind)
      const authorName = input.authorName?.trim() || undefined
      // External bot replies stay whole in the ledger. The transport splits them for delivery.
      const text = authorKind === 'bot' ? input.text : parseText(input.text)
      const attachments = await this.#attachmentFiles.write(channel.id, [...input.uploads ?? []]).catch(() => {
        throw new ChannelStoreError('attachment_write_failed', 'Could not store the channel attachments.')
      })
      const cards = parseCards(input.cards)
      if (text.trim().length === 0 && attachments.length === 0 && !input.attachments?.length && cards.length === 0) {
        throw new ChannelStoreError('message_empty', 'A message needs non-empty text')
      }
      const files = [...input.attachments ?? [], ...attachments]
      const message: ChannelMessage = {
        id: messageId,
        channelId: channel.id,
        authorId: authorKind === 'system' ? 'system' : authorId,
        ...(authorName === undefined ? {} : { authorName }),
        authorKind,
        text,
        ...(cards.length > 0 && { cards }),
        ...(files.length > 0 && { attachments: files }),
        createdAt: this.#now().toISOString(),
      }
      await this.#loadReadState(channels)
      await mkdir(join(this.dir, 'messages'), { recursive: true })
      await this.#appendRecord(channel.id, feed, message)
      indexMessage(feed, message)
      void publishWrenyardEvent({
        id: message.id, kind: 'channel.external_message', source: 'channel', severity: 'info',
        occurredAt: message.createdAt, refs: {}, data: { workspace: this.#workspace, channelId: channel.id },
      })
      return { message, created: true }
    })
  }

  /** Mark an external reply message as expired / undelivered in its conversation ledger. */
  markMessageDeliveryError(channelId: string, messageId: string, reason: string): Promise<ChannelMessage | undefined> {
    return this.#exclusive(async () => {
      const channel = await this.getChannel(channelId)
      const feed = await this.#loadFeed(channel.id)
      const message = feed.byId.get(messageId)
      if (!message) return undefined
      const trimmed = reason.trim()
      if (!trimmed || message.deliveryError === trimmed) return message
      await this.#appendRecord(channel.id, feed, { type: 'message_delivery_error', messageId, reason: trimmed })
      const updated: ChannelMessage = { ...message, deliveryError: trimmed }
      feed.byId.set(messageId, updated)
      void publishWrenyardEvent({
        id: randomUUID(), kind: 'channel.external_message', source: 'channel', severity: 'info',
        occurredAt: this.#now().toISOString(), refs: {}, data: { workspace: this.#workspace, channelId: channel.id },
      })
      return updated
    })
  }

  unreadChannelIds(): Promise<string[]> {
    return this.#exclusive(async () => {
      const channels = await this.#loadChannels()
      const cursors = await this.#loadReadState(channels)
      const unread: string[] = []
      const projects = resolveHostVisibleProjects(this.#workspace)
      return TicketBoard.read(this.#workspace, async board => {
        const visibleMessage = this.#notificationMatcher(projects, board)
        for (const channel of channels.values()) {
          if (channel.external || !this.#isVisible(channel, projects)) continue
          const feed = await this.#loadFeed(channel.id)
          if (hasUnread(feed, cursors.get(channel.id), message => visibleMessage(feed, message))) unread.push(channel.id)
        }
        return unread
      })
    })
  }

  markRead(channelId: string): Promise<ChannelReadCursor | null> {
    return this.#exclusive(async () => {
      const channels = await this.#loadChannels()
      const channel = await this.getChannel(channelId)
      const feed = await this.#loadFeed(channel.id)
      const latest = feed.latestMessage
      if (!latest) return null
      const cursors = await this.#loadReadState(channels)
      const current = cursors.get(channel.id)
      if (current && !isAfterCursor(feed, latest, current)) return current
      const cursor = messageCursor(latest)
      await this.#writeReadState(new Map(cursors).set(channel.id, cursor))
      return cursor
    })
  }

  async getChannel(channelId: unknown): Promise<ChannelRecord> {
    const channels = await this.#loadChannels()
    const channel = typeof channelId === 'string' ? channels.get(channelId) : undefined
    if (!channel || !this.#isVisible(channel)) {
      throw new ChannelStoreError('channel_not_found', `No channel ${String(channelId)}`)
    }
    return channel
  }

  async getChannelByRootProject(project: string | null | undefined): Promise<ChannelRecord | undefined> {
    const root = rootProjectOf(project)
    if (!root) return undefined
    return [...(await this.#loadChannels()).values()].find(channel => channel.rootProject === root && this.#isVisible(channel))
  }

  /** Return the roots of inactive bindings so their persisted bots can also be hidden. */
  reconcileProjectChannels(projects: Iterable<string> | null): Promise<ReadonlySet<string>> {
    return this.#exclusive(async () => {
      if (projects === null) {
        this.#localProjectRoots = undefined
        return new Set<string>()
      }
      const channels = await this.#loadChannels()
      const next = new Map(channels)
      const bindings = new Map<string, ChannelRecord | undefined>()
      for (const project of projects) {
        const root = rootProjectOf(project)
        if (root && root.toLowerCase() !== 'workspace') bindings.set(root, undefined)
      }
      const localRoots = new Set(bindings.keys())
      for (const id of ORIGINAL_PROJECT_CHANNELS.keys()) {
        const channel = channels.get(id)
        const root = channel && channelProjectRoot(channel)
        if (root && localRoots.has(root)) bindings.set(root, channel)
      }
      const unavailableRoots = new Set<string>()
      const hiddenIds = new Set<string>()
      for (const channel of channels.values()) {
        if (channel.external) continue
        const root = channelProjectRoot(channel)
        if (root === undefined) continue
        if (!localRoots.has(root)) {
          unavailableRoots.add(root)
          hiddenIds.add(channel.id)
        } else if (!bindings.get(root)) {
          bindings.set(root, channel)
        }
      }

      const projectIds = new Set<string>()
      for (const [root, channel] of bindings) {
        const owner = projectBotId(root)
        const id = channel?.id ?? newId('ch')
        projectIds.add(id)
        if (channel?.rootProject === root && channel.name === root && channel.ownerBotId === owner) continue
        next.set(id, {
          ...(channel ?? { id, createdAt: this.#now().toISOString() }),
          rootProject: root, name: root, ownerBotId: owner,
          memberBotIds: [owner],
        })
      }

      // Keep unrelated feeds and duplicate bindings as topic channels. The project
      // owns its exact name even when an older topic already used that name.
      const projectNames = new Set([...bindings.keys()].map(root => root.toLowerCase()))
      const names = new Set([...next.values()].map(channel => channel.name.toLowerCase()))
      for (const channel of channels.values()) {
        if (channel.external || projectIds.has(channel.id) || hiddenIds.has(channel.id)) continue
        const { rootProject, ...topic } = channel
        if (projectNames.has(topic.name.toLowerCase())) {
          for (let counter = 2; ; counter++) {
            const suffix = `-${counter}`
            const name = channel.name.slice(0, CHANNEL_NAME_MAX_LENGTH - suffix.length) + suffix
            if (names.has(name.toLowerCase())) continue
            topic.name = name
            names.add(name.toLowerCase())
            break
          }
        }
        if (rootProject !== undefined || channel.name !== topic.name) next.set(channel.id, topic)
      }
      if ([...next.values()].some(row => row !== channels.get(row.id))) await this.#writeChannels(next)
      this.#localProjectRoots = localRoots
      return unavailableRoots
    })
  }

  #isVisible(channel: ChannelRecord, projects = resolveHostVisibleProjects(this.#workspace)): boolean {
    if (channel.external) return true
    const root = channelProjectRoot(channel)
    return root === undefined || (root.toLowerCase() !== 'workspace' && isProjectVisible(root, projects ?? this.#localProjectRoots ?? null))
  }

  #notificationMatcher(projects: ReadonlySet<string> | null, board: TicketBoard) {
    const localEnv = this.envName()
    let hiddenTickets: Set<string> | undefined
    return (feed: ChannelFeed, message: ChannelMessage): boolean => {
      const keys = messageTicketKeys(message)
      for (const rootId of [message.threadRootId, ...message.cards?.flatMap(card =>
        card.kind === 'decision' && card.escalationThreadRootId ? [card.escalationThreadRootId] : []) ?? []]) {
        const root = rootId ? feed.byId.get(rootId) : undefined
        if (root) keys.push(...messageTicketKeys(root))
      }
      if (!keys.length) return true
      hiddenTickets ??= new Set(board.list()
        .filter(ticket => !isTicketNotificationVisible(ticket, projects, localEnv)).map(ticket => ticket.key))
      return keys.some(key => !hiddenTickets!.has(key.toUpperCase()))
    }
  }

  updateChannel(input: ChannelUpdateParams): Promise<ChannelRecord> {
    return this.#exclusive(async () => {
      const fields = expectObject(input, UPDATE_FIELDS, 'channel.update')
      const current = await this.getChannel(fields.channelId)
      if (current.external) {
        throw new ChannelStoreError('channel_read_only', 'External conversations are read-only in Wrenyard')
      }
      const channels = await this.#loadChannels()
      if (current.rootProject && (
        (fields.name !== undefined && fields.name !== current.rootProject) ||
        ('ownerBotId' in fields && fields.ownerBotId !== projectBotId(current.rootProject))
      )) {
        throw new ChannelStoreError('channel_field_invalid', 'A root project channel has a fixed name and Owner Bot')
      }
      let name = current.name
      if (fields.name !== undefined) {
        name = parseName(fields.name)
        assertNameFree(channels, name, current.id)
      }
      // An explicit `ownerBotId` must stay a valid owner: null, '' or blank are
      // refused rather than clearing the mandatory owner.
      const ownerBotId = 'ownerBotId' in fields ? parseOwner(fields.ownerBotId) : current.ownerBotId
      let topic = current.topic
      if (fields.topic === null) topic = undefined
      else if (fields.topic !== undefined) topic = parseTopic(fields.topic)
      const memberBotIds = parseMembers(fields.memberBotIds, ownerBotId, current.memberBotIds)
      const record: ChannelRecord = {
        id: current.id,
        ...(current.rootProject === undefined ? {} : { rootProject: current.rootProject }),
        name,
        ...(topic === undefined ? {} : { topic }),
        ownerBotId,
        memberBotIds,
        createdAt: current.createdAt,
        updatedAt: this.#now().toISOString(),
      }
      const next = new Map(channels)
      next.set(record.id, record)
      await this.#writeChannels(next)
      return record
    })
  }

  // ─── Messages and threads ───────────────────────────────────────────

  subscribeMessages(listener: (channel: ChannelRecord, message: ChannelMessage, hops: number, ownerOnly?: boolean) => void): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  /** Acknowledge a channel reply only after its ticket Trigger and budget reset are durable. */
  flushTicketReplies(receive: (key: string, message: ChannelMessage) => void | Promise<void>): Promise<void> {
    return this.#exclusive(async () => {
      for (const { id } of (await this.#loadChannels()).values()) {
        const feed = await this.#loadFeed(id)
        for (const [messageId, key] of feed.pendingTicketReplies) {
          await receive(key, feed.byId.get(messageId)!)
          await this.#appendRecord(id, feed, { type: 'ticket_reply_delivered', messageId })
          feed.pendingTicketReplies.delete(messageId)
        }
      }
    })
  }

  async stageAttachment(input: ChannelAttachmentUploadParams) {
    const channel = await this.getChannel(input.channelId)
    if (channel.external) throw new ChannelStoreError('channel_read_only', 'External conversations are read-only in Wrenyard')
    return this.#stageAttachment(channel.id, input)
  }

  async #stageAttachment(channelId: string, input: { name: string; data: string | Buffer }) {
    const upload = await prepareChannelUpload(input.name, input.data)
    const { token } = this.#uploads.stagePrepared(upload, channelId)
    return { token }
  }

  /** Read a Bot's local files into this channel. Only `scope` decides which ticket evidence is readable; without it no state file is. */
  async storeBotAttachments(channelId: string, paths: string[], scope?: MessageAttachmentScope) {
    const tokens: string[] = []
    try {
      for (const path of parseUploads(paths)) {
        const file = await readMessageAttachment(this.#workspace, this.#stateRoot, path, scope)
        tokens.push((await this.#stageAttachment(channelId, file)).token)
      }
      return await this.#attachmentFiles.write(channelId, this.#uploads.get(tokens, channelId))
    } finally { this.#uploads.consume(tokens) }
  }

  /** DMs and ticket conversations have their own histories. Keep their media references out of the channel directory. */
  async storePrivateMessage(target: string, id: string, authorId: string, text: string, paths: string[], scope?: MessageAttachmentScope, rootProject?: string | null): Promise<ChannelMessage> {
    const channelId = `private-${createHash('sha256').update(target).digest('hex').slice(0, 32)}`
    const visibility: PrivateChannelVisibility = target.startsWith('@')
      ? { kind: 'dm' }
      : { kind: 'ticket', rootProject: rootProject ? rootProjectOf(rootProject) ?? null : null }
    const attachments = await this.storeBotAttachments(channelId, paths, scope)
    return this.#exclusive(async () => {
      const feed = await this.#loadFeed(channelId)
      const existing = feed.byId.get(id)
      if (existing) return existing
      const message: ChannelMessage = { channelId, id, authorKind: 'bot', authorId, text, attachments, createdAt: this.#now().toISOString() }
      await mkdir(join(this.dir, 'messages'), { recursive: true })
      await this.#appendRecord(channelId, feed, { ...message, privateVisibility: visibility })
      indexMessage(feed, message)
      feed.privateVisibility.set(message.id, visibility)
      return message
    })
  }

  async resolveAttachment(channelId: string, messageId: string, sha256: string) {
    if (!channelPathId.test(channelId) || !attachmentDigest.test(sha256)) return null
    let message: ChannelMessage | undefined
    if (/^private-[a-f0-9]{32}$/.test(channelId)) {
      const feed = await this.#loadFeed(channelId)
      const visibility = feed.privateVisibility.get(messageId)
      if (!visibility) return null
      if (visibility.kind === 'ticket' && visibility.rootProject !== null) {
        const projects = resolveHostVisibleProjects(this.#workspace) ?? this.#localProjectRoots ?? null
        if (visibility.rootProject.toLowerCase() === 'workspace' || !isProjectVisible(visibility.rootProject, projects)) return null
      }
      message = feed.byId.get(messageId)
    } else {
      message = await this.getMessage(channelId, messageId)
    }
    const file = message?.attachments?.find(attachment => attachment.sha256 === sha256)
    return file ? this.#attachmentFiles.resolve(channelId, file) : null
  }

  /** Post to the main feed. */
  postMessage(input: ChannelMessagePostParams, hops?: number, messageId?: string): Promise<ChannelMessage> {
    return this.#exclusive(async () => {
      const fields = expectObject(input, POST_FIELDS, 'channel.message.post')
      return this.#append(fields.channelId, hops, {
        origin: fields.origin,
        authorId: fields.authorId,
        authorKind: fields.authorKind,
        text: fields.text,
        cards: fields.cards,
        uploads: fields.uploads,
      }, messageId)
    })
  }

  /** Publish a message whose wake is already tracked by the bot kernel. */
  postAddressedMessage(input: ChannelMessagePostParams & { threadRootId?: string }, messageId: string, attachments?: ChannelAttachment[]): Promise<ChannelMessage> {
    return this.#exclusive(() => this.#append(input.channelId, undefined, { ...input, text: input.text, cards: input.cards }, messageId, { suppressWake: true, attachments }))
  }

  ticketMessageThread(channelId: string, ticket: TicketView, requested?: string): Promise<string> {
    return this.#exclusive(async () => {
      const feed = await this.#loadFeed(channelId)
      if (requested) {
        const root = resolveThreadRoot(feed, requested)
        if (!root.cards?.some(card => card.ticketKey === ticket.key)) throw new ChannelStoreError('thread_root_not_found', 'Choose a thread about this ticket.')
        return root.id
      }
      const id = `ticket-message:${ticket.key}`
      const existing = availableThread(feed, [ticket.meta?.escalation?.threadRootId, id])
      if (existing) return existing
      return (await this.#append(channelId, undefined, { authorId: 'system', authorKind: 'system', text: '', cards: [ticketCard(ticket)] }, id)).id
    })
  }

  /** Reply in the thread of an existing main-feed message. */
  replyInThread(input: ChannelThreadReplyParams, hops?: number, messageId?: string): Promise<ChannelMessage> {
    return this.#exclusive(async () => {
      const fields = expectObject(input, REPLY_FIELDS, 'channel.thread.reply')
      if (typeof fields.threadRootId !== 'string' || fields.threadRootId.length === 0) {
        throw new ChannelStoreError('thread_root_not_found', 'threadRootId is required for a thread reply')
      }
      return this.#append(fields.channelId, hops, {
        threadRootId: fields.threadRootId,
        origin: fields.origin,
        authorId: fields.authorId,
        authorKind: fields.authorKind,
        text: fields.text,
        cards: fields.cards,
        uploads: fields.uploads,
      }, messageId)
    })
  }

  /** Post a system notice once, in the first existing discussion thread or in the main feed. */
  postSystemNotice(channelId: string, text: string, threads: readonly (string | undefined)[], messageId: string): Promise<ChannelMessage | undefined> {
    return this.#exclusive(async () => {
      const feed = await this.#loadFeed(channelId)
      if (feed.byId.has(messageId)) return undefined
      return this.#append(channelId, undefined, { threadRootId: availableThread(feed, threads), authorKind: 'system',
        authorId: 'system', text, cards: undefined }, messageId)
    })
  }

  /** Send a user's reply to the owner in the first available discussion thread. */
  replyToOwner(channelId: string, text: string, threads: readonly (string | undefined)[], messageId?: string): Promise<ChannelMessage> {
    return this.#exclusive(async () => {
      const feed = await this.#loadFeed(channelId)
      return this.#append(channelId, undefined, { threadRootId: availableThread(feed, threads), authorKind: 'user',
        authorId: 'user', text, cards: undefined }, messageId, { ownerOnly: true })
    })
  }

  /** Post one rich card to the main feed or, with `threadRootId`, into a thread. */
  postCard(input: ChannelCardPostParams, hops?: number, messageId?: string, sourceThreadRootId?: string): Promise<ChannelMessage> {
    return this.#exclusive(async () => {
      const fields = expectObject(input, CARD_POST_FIELDS, 'channel.card.post')
      if (fields.card === undefined) throw new ChannelStoreError('card_invalid', 'card is required')
      return this.#append(fields.channelId, hops, {
        ...(fields.threadRootId === undefined ? {} : { threadRootId: fields.threadRootId }),
        authorId: fields.authorId,
        authorKind: fields.authorKind,
        text: fields.text,
        cards: [fields.card],
      }, messageId, { sourceThreadRootId })
    })
  }

  private *ownerDecisions(feed: ChannelFeed, channel: ChannelRecord) {
    for (const id of feed.decisionMessages) {
      const message = feed.byId.get(id)!
      for (const cardIndex of pendingDecisionCards(channel, message)) {
        const card = message.cards![cardIndex]! as DecisionCardPayload
        const root = message.threadRootId ? feed.byId.get(message.threadRootId) : undefined
        const escalationKey = escalationTicketKey(root)
        yield { message, cardIndex, card, ticketKey: card.ticketKey ?? escalationKey, escalationThreadRootId: decisionEscalationThread(card, root) }
      }
    }
  }

  async listStandaloneDecisions(channels: ChannelRecord[]) {
    const projects = resolveHostVisibleProjects(this.#workspace)
    return TicketBoard.read(this.#workspace, async board => {
      const visibleMessage = this.#notificationMatcher(projects, board)
      const decisions = await Promise.all(channels.filter(channel => channel.rootProject && this.#isVisible(channel, projects)).map(async channel => {
        const feed = await this.#loadFeed(channel.id)
        const rows = []
        for (const { message, cardIndex, card, ticketKey } of this.ownerDecisions(feed, channel)) {
          if (!ticketKey && visibleMessage(feed, message)) rows.push({
            channelId: channel.id, channelName: channel.name, messageId: message.id,
            threadRootId: message.threadRootId ?? message.id, text: message.text,
            cardIndex, card, createdAt: message.createdAt, evidence: message.cards!.filter(item => item.kind === 'evidence'),
          })
        }
        return rows
      }))
      return decisions.flat()
    })
  }

  /** Every decision card raised for one ticket, resolved or not, in append order. */
  async ticketDecisions(channel: ChannelRecord, ticketKey: string): Promise<ThreadDecision[]> {
    const feed = await this.#loadFeed(channel.id)
    const decisions: ThreadDecision[] = []
    for (const message of feed.byId.values()) {
      if (message.authorKind !== 'bot') continue
      const root = message.threadRootId ? feed.byId.get(message.threadRootId) : undefined
      for (const [cardIndex, card] of (message.cards ?? []).entries()) {
        if (card.kind !== 'decision' || (card.ticketKey ?? escalationTicketKey(root)) !== ticketKey) continue
        decisions.push({ channelId: channel.id, ...(message.threadRootId && { threadRootId: message.threadRootId }), messageId: message.id,
          author: channel.rootProject ? `#${channel.rootProject}` : message.authorId, text: message.text, cardIndex, card, createdAt: message.createdAt })
      }
    }
    return decisions
  }

  async pendingDecision(channel: ChannelRecord, threadRootId: string | undefined, ticketKey: string, proposalId?: string, reviewMessageId?: string) {
    const feed = await this.#loadFeed(channel.id)
    for (const decision of this.ownerDecisions(feed, channel)) {
      const { message, cardIndex, card } = decision
      if (proposalId ? card.decisionId !== proposalId : card.options.some(o => o.action?.type === 'ticket.proposal.resolve')) continue
      if (decision.ticketKey !== ticketKey || decision.escalationThreadRootId !== threadRootId || card.reviewMessageId !== reviewMessageId) continue
      const evidence = message.cards!.filter((item): item is EvidenceCardPayload => item.kind === 'evidence' && item.ticketKey === ticketKey)
      return { channelId: channel.id, messageId: message.id, text: message.text, cardIndex, card, evidence }
    }
  }

  async hasResolvedEscalation(channel: ChannelRecord, threadRootId: string): Promise<boolean> {
    const feed = await this.#loadFeed(channel.id)
    return feed.resolvedEscalations.has(JSON.stringify([threadRootId, channel.ownerBotId]))
  }

  async hasReviewResponse(channel: ChannelRecord, ticket: TicketView): Promise<boolean> {
    const escalation = ticket.meta?.escalation
    if (await this.pendingDecision(channel, escalation?.threadRootId, ticket.key)) return true
    if (!escalation) return false
    const feed = await this.#loadFeed(channel.id)
    return feed.resolvedEscalations.has(JSON.stringify([escalation.threadRootId, channel.ownerBotId])) ||
      (feed.threads.get(escalation.threadRootId) ?? []).some(id => {
        const reply = feed.byId.get(id)!
        return reply.authorKind === 'bot' && reply.authorId === channel.ownerBotId
      }) || ticket.comments.some(comment => comment.author === `bot:${channel.ownerBotId}` && comment.created_at >= escalation.escalatedAt)
  }

  async getMessage(channelId: string, messageId: string): Promise<ChannelMessage> {
    const channel = await this.getChannel(channelId)
    const message = (await this.#loadFeed(channel.id)).byId.get(messageId)
    if (!message) throw cardError('card', 'does not exist in this message')
    return message
  }

  async getCard(channelId: string, messageId: string, index: number): Promise<RichCardPayload> {
    const card = (await this.getMessage(channelId, messageId)).cards?.[index]
    if (!card) throw cardError('card', 'does not exist in this message')
    return card
  }

  resolveDecision(channelId: string, messageId: string, cardIndex: number, optionId: string,
    execute?: (card: DecisionCardPayload, option: DecisionOption, escalationThreadRootId?: string) => void | Promise<void>): Promise<DecisionCardPayload> {
    return this.#exclusive(async () => {
      const channel = await this.getChannel(channelId)
      const feed = await this.#loadFeed(channel.id)
      const message = feed.byId.get(messageId)
      const card = message?.cards?.[cardIndex]
      if (!message || card?.kind !== 'decision') throw cardError('card', 'must be a decision')
      const option = card.options.find(item => item.id === optionId)
      const expired = !execute && optionId === 'stale' && card.options.some(o => o.action?.type === 'ticket.proposal.resolve')
      if (!option && !expired) throw cardError('optionId', 'names no decision option')
      if (card.resolvedOptionId === optionId) return card
      if (card.resolvedOptionId !== undefined) throw cardError('decision', 'has already been resolved')
      const root = message.threadRootId ? feed.byId.get(message.threadRootId) : undefined
      if (option) await execute?.(card, option, decisionEscalationThread(card, root))
      const event = { type: 'decision_resolved', messageId, cardIndex, optionId }
      await this.#appendRecord(channel.id, feed, event)
      const resolved = indexResolution(feed, message, card, cardIndex, optionId)
      this.#decisionChanged(channel.id, card.ticketKey ?? message.ticketKey ?? escalationTicketKey(root))
      return resolved
    })
  }

  /** One page of the main feed, oldest first: the newest `limit` messages, or those before `before`. Replies never appear. */
  async listMessages(params: ChannelMessageListParams): Promise<ChannelMessageListResult> {
    const channel = await this.getChannel(params?.channelId)
    const limit = parseLimit(params.limit)
    if (params.before !== undefined && typeof params.before !== 'string') {
      throw new ChannelStoreError('channel_field_invalid', 'before must be the id of a message in this channel')
    }
    const feed = await this.#loadFeed(channel.id)
    // A cursor that names no main-feed message of this channel, or its first message, leaves no earlier page.
    const end = params.before === undefined ? feed.roots.length : feed.roots.lastIndexOf(params.before)
    const start = Math.max(0, end - limit)
    const messages = start < end ? feed.roots.slice(start, end).map(id => feed.byId.get(id)!) : []
    const threads: ChannelThreadSummary[] = []
    for (const message of messages) {
      const replies = feed.threads.get(message.id)
      if (!replies || replies.length === 0) continue
      threads.push({
        threadRootId: message.id,
        replyCount: replies.length,
        lastReplyAt: feed.byId.get(replies[replies.length - 1]!)!.createdAt,
      })
    }
    return { messages, threads, hasMore: start > 0 }
  }

  /** One page of a thread, with its main-feed root and the newest replies, oldest first. */
  async listThread(params: ChannelThreadListParams): Promise<ChannelThreadListResult> {
    const channel = await this.getChannel(params?.channelId)
    const limit = parseLimit(params.limit, CHANNEL_THREAD_LIST_MAX_LIMIT)
    if (params.before !== undefined && typeof params.before !== 'string') {
      throw new ChannelStoreError('channel_field_invalid', 'before must be the id of a reply in this thread')
    }
    const feed = await this.#loadFeed(channel.id)
    const root = resolveThreadRoot(feed, params.threadRootId)
    const ids = feed.threads.get(root.id) ?? []
    const cursor = params.before === undefined ? ids.length : ids.lastIndexOf(params.before)
    const end = cursor < 0 ? 0 : cursor
    const start = Math.max(0, end - limit)
    return { root, replies: ids.slice(start, end).map(id => feed.byId.get(id)!), hasMore: start > 0, totalReplies: ids.length }
  }

  /** History for one conversation, including earlier Bot answers delivered while this input waited. */
  async conversationHistory(input: { channelId: string; threadRootId?: string; messageId?: string; botId: string; limit: number }) {
    const { channelId, threadRootId, messageId, botId, limit } = input
    const channel = await this.getChannel(channelId)
    const feed = await this.#loadFeed(channel.id)
    const root = threadRootId ? resolveThreadRoot(feed, threadRootId) : undefined
    const ids = root ? feed.threads.get(root.id) ?? [] : feed.roots
    const end = messageId ? ids.lastIndexOf(messageId) : ids.length
    const laterReplies = end < 0 || end === ids.length ? [] : ids.slice(end + 1).filter(id => {
      const message = feed.byId.get(id)!
      return id.startsWith('bot-reply:') && message.authorKind === 'bot' && message.authorId === botId
    })
    const start = Math.max(0, end - Math.max(0, limit - laterReplies.length))
    const recent = [...ids.slice(start, Math.max(0, end)), ...laterReplies.slice(-limit)]
    return { root, current: messageId ? feed.byId.get(messageId) : undefined,
      messages: recent.map(id => feed.byId.get(id)!), omitted: Math.max(0, end) + laterReplies.length - recent.length }
  }

  // ─── Internals ──────────────────────────────────────────────────────

  async #append(
    channelId: unknown,
    hops: number | undefined,
    input: { threadRootId?: unknown; authorId: unknown; authorKind: unknown; origin?: unknown; text: unknown; cards: unknown; uploads?: unknown },
    messageId?: string,
    delivery?: { sourceThreadRootId?: string; ownerOnly?: boolean; suppressWake?: boolean; attachments?: ChannelAttachment[] },
  ): Promise<ChannelMessage> {
    const channels = await this.#loadChannels()
    const channel = await this.getChannel(channelId)
    if (channel.external) throw new ChannelStoreError('channel_read_only', 'External conversations are read-only in Wrenyard')
    const suppliedAuthorId = parseAuthorId(input.authorId)
    const authorKind = parseAuthorKind(input.authorKind)
    const authorId = authorKind === 'system' ? 'system' : suppliedAuthorId
    const origin = authorKind === 'user' && readOrigin(input.origin)
    const body = parseText(input.text)
    const text = authorKind === 'user' ? userMessageBody(body) : body
    const feed = await this.#loadFeed(channel.id)
    const existing = messageId && feed.byId.get(messageId)
    if (existing) return existing
    const cards = parseCards(input.cards)
    const decisions = cards.filter((card): card is DecisionCardPayload => card.kind === 'decision')
    const root = typeof input.threadRootId === 'string' ? feed.byId.get(input.threadRootId) : undefined
    const source = delivery?.sourceThreadRootId ? feed.byId.get(delivery.sourceThreadRootId) : undefined
    for (const card of decisions) {
      validateDecisionLength(card)
      if (card.options.some(({ action }) => action?.type === 'ticket.transition' && action.to === 'blocked')) {
        throw cardError('decision', 'cannot set a ticket to blocked. Use ticket.instruct with kind approve for delivery approval.')
      }
      const proposal = card.options.some(option => option.action?.type === 'ticket.proposal.resolve')
      if (proposal && (!messageId || card.decisionId !== messageId)) throw cardError('proposal', 'is assigned by the ticket board')
      if (!channel.rootProject || authorKind !== 'bot' || (!proposal && authorId !== channel.ownerBotId)) {
        throw cardError('decision', 'requires the channel Owner Bot')
      }
    }
    if (decisions.length && escalationTicketKey(root)) throw cardError('decision', 'post the decision in the root project channel main feed')
    if (decisions.some(card => card.ticketKey || card.escalationThreadRootId || card.reviewMessageId)) await TicketBoard.read(this.#workspace, board => {
      const tickets = board.list()
      for (const [index, card] of cards.entries()) {
        if (card.kind !== 'decision') continue
        const ticket = tickets.find(row => row.key === card.ticketKey?.trim().toUpperCase())
        if (ticket?.project && channel.rootProject !== rootProjectOf(ticket.project)) throw cardError('decision', 'requires the ticket project PM')
        if (card.options.some(option => option.action?.type === 'ticket.proposal.resolve')) continue
        const review = ticket?.meta?.review_summary?.channelMessageId
        if (card.reviewMessageId !== undefined && card.reviewMessageId !== review) throw cardError('decision', 'This ticket review is no longer active.')
        if (review) {
          if (input.threadRootId !== undefined) throw cardError('decision', 'post the decision in the root project channel main feed')
          cards[index] = { ...card, reviewMessageId: review }
        }
        const active = ticket?.meta?.escalation?.threadRootId
        const context = ticket && escalationTicketKey(source) === ticket.key ? source?.id : undefined
        if ((card.escalationThreadRootId !== undefined && card.escalationThreadRootId !== active) ||
          (context !== undefined && context !== active)) {
          throw cardError('decision', 'This escalation is no longer active.')
        }
        if (active && input.threadRootId !== undefined) throw cardError('decision', 'post the decision in the root project channel main feed')
        if (active) {
          if (card.ticketKey !== ticket?.key) throw cardError('decision', 'requires the exact ticketKey for this escalation')
          cards[index] = { ...card, escalationThreadRootId: active }
        }
      }
    })
    const escalationCard = cards.find(card => card.kind === 'ticket' && card.escalation !== undefined)
    const escalation = escalationCard?.kind === 'ticket' ? escalationCard.escalation : undefined
    if (escalation && !messageId) throw cardError('escalation', 'is assigned by the ticket router')
    const tokens = parseUploads(input.uploads)
    if (text.trim().length === 0 && cards.length === 0 && tokens.length === 0 && !delivery?.attachments?.length) {
      throw new ChannelStoreError('message_empty', 'A message needs non-empty text, a card or an attachment')
    }
    let threadRootId: string | undefined
    if (input.threadRootId !== undefined) threadRootId = resolveThreadRoot(feed, input.threadRootId).id
    const uploads = this.#uploads.get(tokens, channel.id)
    const attachments = delivery?.attachments ?? await this.#attachmentFiles.write(channel.id, uploads).catch(() => {
      throw new ChannelStoreError('attachment_write_failed', 'Could not store the channel attachments.')
    })
    const message: ChannelMessage = {
      id: messageId ?? newId('msg'),
      channelId: channel.id,
      ...(threadRootId === undefined ? {} : { threadRootId }),
      authorId,
      authorKind,
      ...(origin && { origin }),
      text,
      ...(cards.length === 0 ? {} : { cards }),
      ...(attachments.length > 0 && { attachments }),
      createdAt: this.#now().toISOString(),
    }
    // Seed legacy history before an incoming message can become part of the baseline.
    await this.#loadReadState(channels)
    await mkdir(join(this.dir, 'messages'), { recursive: true })
    const replyTarget = channel.rootProject && !delivery?.suppressWake ? ticketReplyTarget(feed, message) : undefined
    const ticketReplyTo = replyTarget && await TicketBoard.read(this.#workspace, board => !!board.findView(replyTarget))
      ? replyTarget : undefined
    const notify = channel.rootProject && escalation?.reason !== 'review_requested' && (authorKind === 'bot' || escalation) &&
      await TicketBoard.read(this.#workspace, board => this.#notificationMatcher(resolveHostVisibleProjects(this.#workspace), board)(feed, message))
    await this.#appendRecord(channel.id, feed, { ...message, ...(ticketReplyTo && { ticketReplyTo }) })
    this.#uploads.consume(tokens)
    indexMessage(feed, message)
    if (ticketReplyTo) feed.pendingTicketReplies.set(message.id, ticketReplyTo)
    for (const decision of decisions) this.#decisionChanged(channel.id, decision.ticketKey ?? message.ticketKey ??
      escalationTicketKey(threadRootId ? feed.byId.get(threadRootId) : undefined))
    const ticketBot = authorKind === 'bot' && authorId.startsWith(TICKET_BOT_AUTHOR_PREFIX)
    if (notify) void publishWrenyardEvent({
      id: message.id, kind: 'channel.bot_message', source: 'channel', severity: 'info', occurredAt: message.createdAt,
      refs: { project: channel.rootProject }, data: { workspace: this.#workspace, channelId: channel.id, channelName: channel.name,
        botName: ticketBot ? `${authorId.slice(TICKET_BOT_AUTHOR_PREFIX.length)} Bot`
          : authorId === channel.ownerBotId && authorKind === 'bot' ? `#${channel.rootProject}` : this.#botName?.(authorId) ?? authorId,
        threadRootId: threadRootId ?? message.id, summary: channelMessageSummary(message),
        decision: decisions.some(card => !card.resolvedOptionId) },
    })
    // The ticket bridge delivers escalation cards to the owner after the write.
    if (!delivery?.suppressWake && !(ticketBot && escalation)) for (const listener of this.#listeners) {
      listener(channel, message, hops ?? (authorKind === 'bot' ? 1 : 0), delivery?.ownerOnly)
    }
    return message
  }

  #decisionChanged(channelId: string, key?: string) {
    void publishWrenyardEvent({ id: randomUUID(), kind: 'ticket.decision_changed', source: 'channel', severity: 'info',
      occurredAt: this.#now().toISOString(), refs: {}, data: { workspace: this.#workspace, channelId, key } })
  }

  async #appendRecord(channelId: string, feed: ChannelFeed, record: object): Promise<void> {
    const separator = feed.needsNewline ? '\n' : ''
    feed.needsNewline = true
    await appendFile(this.#messagesPath(channelId), `${separator}${JSON.stringify(record)}\n`, 'utf8')
    feed.needsNewline = false
  }

  #messagesPath(channelId: string): string {
    return join(this.dir, 'messages', `${channelId}.jsonl`)
  }

  #loadChannels(): Promise<Map<string, ChannelRecord>> {
    if (this.#channels) return Promise.resolve(this.#channels)
    this.#loading ??= (async () => {
      const channels = new Map<string, ChannelRecord>()
      let raw: string | undefined
      try {
        raw = await readFile(join(this.dir, 'channels.json'), 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (raw !== undefined) {
        const parsed = JSON.parse(raw) as Partial<ChannelsFile>
        for (const entry of Array.isArray(parsed.channels) ? parsed.channels : []) {
          const record = restoreChannel(entry)
          if (record) channels.set(record.id, record)
        }
      }
      this.#channels = channels
      return channels
    })().finally(() => { this.#loading = undefined })
    return this.#loading
  }

  async #loadReadState(channels: Map<string, ChannelRecord>): Promise<Map<string, ChannelReadCursor>> {
    if (this.#readCursors) return this.#readCursors
    let raw: string | undefined
    try {
      raw = await readFile(join(this.dir, 'read-state.json'), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const stored = restoreReadCursors(raw)
    if (stored) {
      this.#readCursors = stored
      return stored
    }
    const cursors = new Map<string, ChannelReadCursor>()
    await Promise.all([...channels.keys()].map(async channelId => {
      const message = (await this.#loadFeed(channelId)).latestMessage
      if (message) cursors.set(channelId, messageCursor(message))
    }))
    await this.#writeReadState(cursors)
    return cursors
  }

  async #writeReadState(cursors: Map<string, ChannelReadCursor>): Promise<void> {
    await this.#writeJson('read-state.json', { version: 1, cursors: Object.fromEntries(cursors) })
    this.#readCursors = cursors
  }

  async #writeChannels(channels: Map<string, ChannelRecord>): Promise<void> {
    const file: ChannelsFile = { version: 1, channels: [...channels.values()] }
    await this.#writeJson('channels.json', file)
    this.#channels = channels
  }

  async #writeJson(filename: string, file: object): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    const target = join(this.dir, filename)
    const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      await writeFile(temp, `${JSON.stringify(file, null, 2)}\n`, 'utf8')
      await rename(temp, target)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined)
      throw error
    }
  }

  #loadFeed(channelId: string): Promise<ChannelFeed> {
    let feed = this.#feeds.get(channelId)
    if (!feed) {
      feed = (async () => {
        const loaded: ChannelFeed = { needsNewline: false, byId: new Map(), order: new Map(), decisionMessages: new Set(),
          resolvedEscalations: new Set(), roots: [], threads: new Map(), pendingTicketReplies: new Map(), privateVisibility: new Map() }
        let raw = ''
        try {
          raw = await readFile(this.#messagesPath(channelId), 'utf8')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        loaded.needsNewline = raw.length > 0 && !raw.endsWith('\n')
        for (const line of raw.split('\n')) {
          if (line.trim().length === 0) continue
          // A torn trailing line from an interrupted append is skipped, not fatal.
          let entry: unknown
          try { entry = JSON.parse(line) } catch { continue }
          if (isRecord(entry) && entry.type === 'decision_resolved') {
            const { messageId, cardIndex, optionId } = entry
            const message = typeof messageId === 'string' ? loaded.byId.get(messageId) : undefined
            if (!message || typeof cardIndex !== 'number' || typeof optionId !== 'string') continue
            const card = message.cards?.[cardIndex]
            if (card?.kind !== 'decision' || card.resolvedOptionId) continue
            const proposal = card.options.some(o => o.action?.type === 'ticket.proposal.resolve')
            const resolved = proposal && optionId.startsWith('accept_') ? 'accept' : optionId
            if (card.options.some(option => option.id === resolved) || (resolved === 'stale' && proposal)) {
              indexResolution(loaded, message, card, cardIndex, resolved)
            }
            continue
          }
          if (isRecord(entry) && entry.type === 'ticket_reply_delivered' && typeof entry.messageId === 'string') {
            loaded.pendingTicketReplies.delete(entry.messageId)
            continue
          }
          if (isRecord(entry) && entry.type === 'message_delivery_error' && typeof entry.messageId === 'string' && typeof entry.reason === 'string') {
            const target = loaded.byId.get(entry.messageId)
            if (target && entry.reason.trim()) loaded.byId.set(entry.messageId, { ...target, deliveryError: entry.reason.trim() })
            continue
          }
          const message = restoreMessage(entry, channelId)
          if (!message || loaded.byId.has(message.id)) continue
          if (message.threadRootId !== undefined && !loaded.byId.get(message.threadRootId)) continue
          indexMessage(loaded, message)
          if (isRecord(entry) && typeof entry.ticketReplyTo === 'string') loaded.pendingTicketReplies.set(message.id, entry.ticketReplyTo)
          if (isRecord(entry) && isRecord(entry.privateVisibility)) {
            if (entry.privateVisibility.kind === 'dm') loaded.privateVisibility.set(message.id, { kind: 'dm' })
            else if (entry.privateVisibility.kind === 'ticket' && (typeof entry.privateVisibility.rootProject === 'string' || entry.privateVisibility.rootProject === null)) {
              loaded.privateVisibility.set(message.id, { kind: 'ticket', rootProject: entry.privateVisibility.rootProject })
            }
          }
        }
        return loaded
      })()
      this.#feeds.set(channelId, feed)
      feed.catch(() => { this.#feeds.delete(channelId) })
    }
    return feed
  }

  #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(operation, operation)
    this.#queue = run.catch(() => undefined)
    return run
  }
}

function ticketReplyTarget(feed: ChannelFeed, message: ChannelMessage): string | undefined {
  if (message.authorKind !== 'user' || !message.threadRootId || message.id.startsWith('decision_reply_')) return
  const root = feed.byId.get(message.threadRootId)!
  return root.cards?.find(card => card.kind === 'ticket' && (card.escalation || root.id === `ticket-message:${card.ticketKey}` ||
    feed.threads.get(root.id)?.some(id => {
      const reply = feed.byId.get(id)!
      return reply.authorKind === 'bot' && reply.authorId === `${TICKET_BOT_AUTHOR_PREFIX}${card.ticketKey}` &&
        reply.cards?.some(item => item.kind === 'ticket' && item.ticketKey === card.ticketKey)
    })))?.ticketKey
}

function escalationTicketKey(root?: ChannelMessage): string | undefined {
  return root?.cards?.find(card => card.kind === 'ticket' && card.escalation)?.ticketKey
}

/**
 * The indexes of the decision cards of one message that still wait for a human: the channel Owner Bot's own
 * cards, and board-issued proposals, which keep the PM authorization recorded at submission.
 */
export function pendingDecisionCards(channel: ChannelRecord, message: ChannelMessage): number[] {
  if (message.authorKind !== 'bot') return []
  return (message.cards ?? []).flatMap((card, cardIndex) => card.kind === 'decision' && !card.resolvedOptionId &&
    (message.authorId === channel.ownerBotId || card.options.some(option => option.action?.type === 'ticket.proposal.resolve')) ? [cardIndex] : [])
}

function decisionEscalationThread(card: DecisionCardPayload, root?: ChannelMessage): string | undefined {
  return card.escalationThreadRootId ?? (escalationTicketKey(root) ? root?.id : undefined)
}

// ─── Rich card validation ───────────────────────────────────────────────────

/** Length limits apply only to new cards. Older messages use the same shape without the limits. */
function validateDecisionLength(card: DecisionCardPayload): void {
  const check = (field: string, text: string, max: number) => {
    if (Array.from(text).length > max) throw cardError(field, `must be at most ${max} characters`)
  }
  check('decision.prompt', card.prompt, DECISION_PROMPT_MAX_LENGTH)
  if (card.summary !== undefined) check('decision.summary', card.summary, DECISION_SUMMARY_MAX_LENGTH)
  for (const [index, option] of card.options.entries()) check(`decision.options[${index}].label`, option.label, DECISION_OPTION_LABEL_MAX_LENGTH)
}

/**
 * Validate one rich card and rebuild it from its known fields. Unknown kinds,
 * missing fields and extra fields are refused with `card_invalid`.
 */
export function parseRichCard(value: unknown, label = 'card'): RichCardPayload {
  if (!isRecord(value)) throw cardError(label, 'must be an object')
  const kind = value.kind
  const allow = (fields: readonly string[]) => {
    for (const key of Object.keys(value)) {
      if (key !== 'kind' && !fields.includes(key)) throw cardError(label, `has unknown field ${key} for kind ${String(kind)}`)
    }
  }
  const str = (key: string) => requireCardString(value, key, label)
  const optStr = (key: string) => (value[key] === undefined ? undefined : str(key))
  const count = (input: unknown, key: string) => {
    if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 0) throw cardError(label, `${key} must be a non-negative integer`)
    return input
  }
  switch (kind) {
    case 'ticket': {
      allow(['ticketKey', 'title', 'status', 'project', 'specSummary', 'escalation', 'summary'])
      if (!('project' in value) || (value.project !== null && (typeof value.project !== 'string' || value.project.length === 0))) {
        throw cardError(label, 'project must be a non-empty string or null')
      }
      const summary = value.specSummary
      if (!isRecord(summary) || Object.keys(summary).some(key => key !== 'passed' && key !== 'total')) {
        throw cardError(label, 'specSummary must be { passed, total }')
      }
      const passed = count(summary.passed, 'specSummary.passed')
      const total = count(summary.total, 'specSummary.total')
      if (passed > total) throw cardError(label, 'specSummary.passed must not exceed specSummary.total')
      const raw = value.escalation
      let escalation
      if (raw !== undefined) {
        if (!isRecord(raw) || Object.keys(raw).some(k => !['reason', 'summary', 'repairAttempts', 'suggestedOptions'].includes(k)) ||
          (raw.suggestedOptions !== undefined && !(Array.isArray(raw.suggestedOptions) && raw.suggestedOptions.every(v => typeof v === 'string' && v.trim())))) throw cardError(label, 'invalid escalation')
        escalation = { reason: requireCardString(raw, 'reason', label), summary: requireCardString(raw, 'summary', label),
          suggestedOptions: raw.suggestedOptions as string[] | undefined }
      }
      const ticketSummary = value.summary === undefined ? undefined : requireCardText(value, 'summary', label)
      return { kind, ...(escalation && { escalation }), ticketKey: str('ticketKey'), title: str('title'), status: str('status'), project: value.project as string | null,
        ...(ticketSummary !== undefined && { summary: ticketSummary }), specSummary: { passed, total } }
    }
    case 'evidence': {
      allow(['ticketKey', 'summary', 'artifacts'])
      if (!Array.isArray(value.artifacts)) throw cardError(label, 'artifacts must be an array')
      const artifacts = value.artifacts.map((artifact: unknown, index: number): { uri: string; mediaType: EvidenceArtifactMediaType } => {
        if (!isRecord(artifact) || Object.keys(artifact).some(key => key !== 'uri' && key !== 'mediaType')) {
          throw cardError(label, `artifacts[${index}] must be { uri, mediaType }`)
        }
        const uri = requireCardString(artifact, 'uri', `${label}.artifacts[${index}]`)
        if (artifact.mediaType !== 'image' && artifact.mediaType !== 'video') {
          throw cardError(label, `artifacts[${index}].mediaType must be 'image' or 'video'`)
        }
        return { uri, mediaType: artifact.mediaType }
      })
      return { kind, ticketKey: str('ticketKey'), summary: requireCardText(value, 'summary', label), artifacts }
    }
    case 'live-run': {
      allow(['runId', 'ticketKey', 'actor', 'model', 'fallbackUsed', 'status', 'summary'])
      if (value.status !== 'running' && value.status !== 'done' && value.status !== 'failed') {
        throw cardError(label, "status must be 'running', 'done' or 'failed'")
      }
      if (value.fallbackUsed !== undefined && typeof value.fallbackUsed !== 'boolean') throw cardError(label, 'fallbackUsed must be a boolean')
      const ticketKey = optStr('ticketKey')
      return {
        kind,
        runId: str('runId'),
        ...(ticketKey === undefined ? {} : { ticketKey }),
        actor: str('actor'),
        model: str('model'),
        ...(value.fallbackUsed === undefined ? {} : { fallbackUsed: value.fallbackUsed }),
        status: value.status,
        summary: requireCardText(value, 'summary', label),
      }
    }
    case 'decision': {
      allow(['decisionId', 'ticketKey', 'escalationThreadRootId', 'reviewMessageId', 'prompt', 'summary', 'options', 'resolvedOptionId'])
      if (!Array.isArray(value.options) || value.options.length === 0) throw cardError(label, 'options must be a non-empty array')
      const seen = new Set<string>()
      const options = value.options.map((option: unknown, index: number) => {
        if (!isRecord(option) || Object.keys(option).some(key => !['id', 'label', 'action'].includes(key))) {
          throw cardError(label, `options[${index}] has invalid fields`)
        }
        const id = requireCardString(option, 'id', `${label}.options[${index}]`)
        if (seen.has(id)) throw cardError(label, `options[${index}].id ${id} is duplicated`)
        seen.add(id)
        const name = requireCardString(option, 'label', `${label}.options[${index}]`)
        if (option.action === undefined) return { id, label: name }
        const action = option.action
        if (value.ticketKey && isRecord(action) && action.type === 'ticket.proposal.resolve' && Object.keys(action).every(key => ['type', 'proposalId', 'decision'].includes(key))) {
          const decision = PROPOSAL_DECISIONS.find(d => d === action.decision)
          if (!decision) throw cardError(label, 'invalid proposal decision')
          return { id, label: name, action: { type: 'ticket.proposal.resolve' as const, proposalId: requireCardString(action, 'proposalId', label), decision } }
        }
        if (value.ticketKey && isRecord(action) && action.type === 'ticket.instruct' && action.kind === 'approve' &&
          Object.keys(action).every(key => ['type', 'kind', 'text'].includes(key))) {
          const text = action.text === undefined ? undefined : requireCardString(action, 'text', label)
          return { id, label: name, action: { type: 'ticket.instruct' as const, kind: 'approve' as const, ...(text && { text }) } }
        }
        if (!value.ticketKey || !isRecord(action) || action.type !== 'ticket.transition' || Object.keys(action).some(key => !['type', 'to', 'reason'].includes(key))) {
          throw cardError(label, 'a decision action requires a ticketKey and a valid ticket action')
        }
        const to = TICKET_STATUSES.find(status => status === action.to)
        if (!to) throw cardError(label, 'invalid transition target')
        const reason = action.reason === undefined ? undefined : requireCardString(action, 'reason', label)
        return { id, label: name, action: { type: 'ticket.transition' as const, to, ...(reason && { reason }) } }
      })
      const ticketKey = optStr('ticketKey')
      const reviewMessageId = optStr('reviewMessageId')
      const escalationThreadRootId = optStr('escalationThreadRootId')
      const summary = value.summary === undefined ? undefined : requireCardText(value, 'summary', label)
      const resolvedOptionId = optStr('resolvedOptionId')
      if (resolvedOptionId !== undefined && !seen.has(resolvedOptionId)) {
        throw cardError(label, `resolvedOptionId ${resolvedOptionId} names no option`)
      }
      return {
        kind,
        decisionId: str('decisionId'),
        ...(ticketKey === undefined ? {} : { ticketKey }),
        ...(escalationThreadRootId === undefined ? {} : { escalationThreadRootId }),
        ...(reviewMessageId === undefined ? {} : { reviewMessageId }),
        prompt: str('prompt'),
        ...(summary === undefined ? {} : { summary }),
        options,
        ...(resolvedOptionId === undefined ? {} : { resolvedOptionId }),
      }
    }
    case 'diff-tbd': {
      allow(['ticketKey', 'commitCount', 'summary'])
      return { kind, ticketKey: str('ticketKey'), commitCount: count(value.commitCount, 'commitCount'), summary: requireCardText(value, 'summary', label) }
    }
    default:
      throw cardError(label, `has unknown kind ${JSON.stringify(kind)}`)
  }
}

function cardError(label: string, detail: string): ChannelStoreError {
  return new ChannelStoreError('card_invalid', `${label} ${detail}`)
}

function requireCardString(value: Record<string, unknown>, key: string, label: string): string {
  const field = value[key]
  if (typeof field !== 'string' || field.trim().length === 0) throw cardError(label, `${key} must be a non-empty string`)
  return field
}

function requireCardText(value: Record<string, unknown>, key: string, label: string): string {
  const field = value[key]
  if (typeof field !== 'string') throw cardError(label, `${key} must be a string`)
  return field
}

// ─── Field parsing ───────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function expectObject(input: unknown, allowed: ReadonlySet<string>, method: string): Record<string, any> {
  if (!isRecord(input)) throw new ChannelStoreError('channel_field_invalid', `${method} input must be an object`)
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new ChannelStoreError('channel_field_invalid', `${method} does not accept field ${key}`)
    }
  }
  return input
}

function channelProjectRoot(channel: ChannelRecord): string | undefined {
  return rootProjectOf(channel.rootProject) ?? ORIGINAL_PROJECT_CHANNELS.get(channel.id)
    ?? (channel.name.toLowerCase() === 'workspace' ? 'workspace' : undefined)
}

function parseName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : ''
  if (name.length === 0 || name.length > CHANNEL_NAME_MAX_LENGTH || /[\r\n\t]/.test(name)) {
    throw new ChannelStoreError('channel_name_invalid', `Channel name must be 1-${CHANNEL_NAME_MAX_LENGTH} characters on one line`)
  }
  return name
}

function assertNameFree(channels: Map<string, ChannelRecord>, name: string, selfId?: string): void {
  const wanted = name.toLowerCase()
  if (wanted === 'workspace') throw new ChannelStoreError('channel_name_invalid', 'The workspace channel name is reserved')
  for (const channel of channels.values()) {
    if (channel.external) continue
    if (channel.id !== selfId && channel.name.toLowerCase() === wanted) {
      throw new ChannelStoreError('channel_name_taken', `A channel named ${name} already exists`)
    }
  }
}

function parseOwner(value: unknown): string {
  const owner = typeof value === 'string' ? value.trim() : ''
  if (owner.length === 0) {
    throw new ChannelStoreError('channel_owner_required', 'Every channel requires a non-empty ownerBotId')
  }
  return owner
}

function parseTopic(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > CHANNEL_TOPIC_MAX_LENGTH) {
    throw new ChannelStoreError('channel_field_invalid', `Channel topic must be a string of at most ${CHANNEL_TOPIC_MAX_LENGTH} characters`)
  }
  const topic = value.trim()
  return topic.length === 0 ? undefined : topic
}

/** Members are deduplicated and always start with the owner. */
function parseMembers(value: unknown, ownerBotId: string, fallback: readonly string[]): string[] {
  let members: readonly string[] = fallback
  if (value !== undefined) {
    if (!Array.isArray(value)) throw new ChannelStoreError('channel_member_invalid', 'memberBotIds must be an array of bot ids')
    members = value.map(member => {
      const id = typeof member === 'string' ? member.trim() : ''
      if (id.length === 0) throw new ChannelStoreError('channel_member_invalid', 'memberBotIds entries must be non-empty bot ids')
      return id
    })
  }
  return [...new Set([ownerBotId, ...members])]
}

function parseAuthorId(value: unknown): string {
  const id = typeof value === 'string' ? value.trim() : ''
  if (id.length === 0) throw new ChannelStoreError('message_author_invalid', 'authorId must be a non-empty string')
  return id
}

function parseAuthorKind(value: unknown): ChannelAuthorKind {
  if (!AUTHOR_KINDS.includes(value as ChannelAuthorKind)) {
    throw new ChannelStoreError('message_author_invalid', "authorKind must be 'user', 'bot' or 'system'")
  }
  return value as ChannelAuthorKind
}

function parseText(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value !== 'string' || value.length > CHANNEL_MESSAGE_TEXT_MAX_LENGTH) {
    throw new ChannelStoreError('channel_field_invalid', `Message text must be a string of at most ${CHANNEL_MESSAGE_TEXT_MAX_LENGTH} characters`)
  }
  return value
}

/** Restore the same ticket snapshots from a queued wake or a pending delivery. */
export function restoreReplyCards(value: unknown): TicketCardPayload[] {
  try {
    const cards = parseCards(value)
    return cards.every((card): card is TicketCardPayload => card.kind === 'ticket') ? cards : []
  } catch {
    return []
  }
}

function parseCards(value: unknown): RichCardPayload[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > CHANNEL_MESSAGE_MAX_CARDS) {
    throw new ChannelStoreError('card_invalid', `cards must be an array of at most ${CHANNEL_MESSAGE_MAX_CARDS} rich cards`)
  }
  return value.map((card, index) => parseRichCard(card, `cards[${index}]`))
}

function parseUploads(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_TICKET_ATTACHMENTS_PER_UPLOAD ||
      !value.every(token => typeof token === 'string' && token.length > 0)) {
    throw new ChannelStoreError('invalid_attachment', `A message can include up to ${MAX_TICKET_ATTACHMENTS_PER_UPLOAD} attachments.`)
  }
  return value
}

function parseLimit(value: unknown, maximum = CHANNEL_MESSAGE_LIST_MAX_LIMIT): number {
  if (value === undefined) return CHANNEL_MESSAGE_LIST_DEFAULT_LIMIT
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new ChannelStoreError('channel_field_invalid', `limit must be an integer from 1 to ${maximum}`)
  }
  return value
}

function availableThread(feed: ChannelFeed, threads: readonly (string | undefined)[]): string | undefined {
  return threads.find(id => {
    const root = id && feed.byId.get(id)
    return root && root.threadRootId === undefined
  })
}

function resolveThreadRoot(feed: ChannelFeed, threadRootId: unknown): ChannelMessage {
  const root = typeof threadRootId === 'string' ? feed.byId.get(threadRootId) : undefined
  if (!root) throw new ChannelStoreError('thread_root_not_found', `No message ${String(threadRootId)} in this channel`)
  if (root.threadRootId !== undefined) {
    throw new ChannelStoreError('thread_root_invalid', `Message ${root.id} is a thread reply; threads do not nest`)
  }
  return root
}

function indexResolution(feed: ChannelFeed, message: ChannelMessage, card: DecisionCardPayload, index: number, optionId: string): DecisionCardPayload {
  const resolved = { ...card, resolvedOptionId: optionId }
  const cards = [...message.cards!]
  cards[index] = resolved
  feed.byId.set(message.id, { ...message, cards })
  if (!cards.some(item => item.kind === 'decision' && !item.resolvedOptionId)) feed.decisionMessages.delete(message.id)
  indexResolvedEscalation(feed, message, resolved)
  return resolved
}

function indexResolvedEscalation(feed: ChannelFeed, message: ChannelMessage, card: DecisionCardPayload): void {
  const root = message.threadRootId ? feed.byId.get(message.threadRootId) : undefined
  const thread = decisionEscalationThread(card, root)
  if (thread && message.authorKind === 'bot') feed.resolvedEscalations.add(JSON.stringify([thread, message.authorId]))
}

function indexMessage(feed: ChannelFeed, message: ChannelMessage): void {
  for (const card of message.cards ?? []) {
    if (card.kind !== 'decision') continue
    if (card.resolvedOptionId) indexResolvedEscalation(feed, message, card)
    else feed.decisionMessages.add(message.id)
  }
  feed.order.set(message.id, feed.byId.size)
  feed.byId.set(message.id, message)
  feed.latestMessage = message
  if (countsAsUnread(message)) feed.latestUnreadCandidate = message
  if (message.threadRootId === undefined) {
    feed.roots.push(message.id)
    return
  }
  const replies = feed.threads.get(message.threadRootId)
  if (replies) replies.push(message.id)
  else feed.threads.set(message.threadRootId, [message.id])
}

function messageCursor(message: ChannelMessage): ChannelReadCursor {
  return { messageId: message.id, createdAt: message.createdAt }
}

function isAfterCursor(feed: ChannelFeed, message: ChannelMessage, cursor: ChannelReadCursor): boolean {
  const readOrder = feed.order.get(cursor.messageId)
  if (readOrder !== undefined) return feed.order.get(message.id)! > readOrder
  return Date.parse(message.createdAt) > Date.parse(cursor.createdAt)
}

function countsAsUnread(message: ChannelMessage): boolean {
  if (message.authorKind === 'user') return false
  // The board keeps a transcript receipt when it edits a proposal decision card.
  return !(message.authorKind === 'system' && (message.authorId === 'system' || message.authorId === 'ticket-board') &&
    message.threadRootId && message.id === proposalResultMessageId(message.threadRootId))
}

function messageTicketKeys(message: ChannelMessage): string[] {
  const keys = message.cards?.flatMap(card => card.ticketKey ? [card.ticketKey] : []) ?? []
  if (message.ticketKey) keys.push(message.ticketKey)
  if (message.authorKind === 'bot' && message.authorId.startsWith(TICKET_BOT_AUTHOR_PREFIX)) {
    keys.push(message.authorId.slice(TICKET_BOT_AUTHOR_PREFIX.length))
  }
  if (message.authorKind === 'system' && message.id.startsWith('ticket.comment:')) keys.push(message.id.split(':')[1])
  return keys
}

function hasUnread(feed: ChannelFeed, cursor: ChannelReadCursor | undefined, visible: (message: ChannelMessage) => boolean): boolean {
  const latest = feed.latestUnreadCandidate
  if (!latest) return false
  const afterCursor = (message: ChannelMessage) => !cursor || isAfterCursor(feed, message, cursor)
  if (cursor && feed.order.has(cursor.messageId) && !afterCursor(latest)) return false
  if (afterCursor(latest) && visible(latest)) return true
  // A filtered message or missing cursor can leave earlier visible unread messages.
  for (const message of feed.byId.values()) {
    if (countsAsUnread(message) && afterCursor(message) && visible(message)) return true
  }
  return false
}

function newId(prefix: 'ch' | 'msg'): string {
  return `${prefix}_${randomBytes(prefix === 'ch' ? 6 : 8).toString('hex')}`
}

// ─── Restoring from disk ──────────────────────────────────────────────────────

function restoreReadCursors(raw: string | undefined): Map<string, ChannelReadCursor> | undefined {
  if (raw === undefined) return undefined
  let file: unknown
  try { file = JSON.parse(raw) } catch { return undefined }
  if (!isRecord(file) || file.version !== 1 || !isRecord(file.cursors)) return undefined
  const cursors = new Map<string, ChannelReadCursor>()
  for (const [channelId, cursor] of Object.entries(file.cursors)) {
    if (!SAFE_ID.test(channelId) || !isRecord(cursor) || typeof cursor.messageId !== 'string' || !cursor.messageId ||
      typeof cursor.createdAt !== 'string' || !Number.isFinite(Date.parse(cursor.createdAt))) return undefined
    cursors.set(channelId, { messageId: cursor.messageId, createdAt: cursor.createdAt })
  }
  return cursors
}

function restoreExternalMeta(value: unknown): ExternalChannelMeta | undefined {
  if (!isRecord(value)) return undefined
  const { connectorId, platform, chatType, chatId, chatTitle } = value
  if (typeof connectorId !== 'string' || !connectorId.trim()) return undefined
  if (typeof platform !== 'string' || !platform.trim()) return undefined
  if (chatType !== 'dm' && chatType !== 'group') return undefined
  if (typeof chatId !== 'string' || !chatId.trim()) return undefined
  return {
    connectorId: connectorId.trim(),
    platform: platform.trim(),
    chatType,
    chatId: chatId.trim(),
    ...(typeof chatTitle === 'string' && chatTitle.trim() ? { chatTitle: chatTitle.trim() } : {}),
  }
}

/** Rebuild a stored channel from known fields; a record without a valid owner is dropped. */
function restoreChannel(entry: unknown): ChannelRecord | undefined {
  if (!isRecord(entry)) return undefined
  const { id, name, topic, ownerBotId, memberBotIds, createdAt, updatedAt } = entry
  if (typeof id !== 'string' || !SAFE_ID.test(id)) return undefined
  if (typeof name !== 'string' || name.trim().length === 0) return undefined
  if (typeof ownerBotId !== 'string' || ownerBotId.trim().length === 0) return undefined
  if (typeof createdAt !== 'string') return undefined
  const external = entry.external === undefined ? undefined : restoreExternalMeta(entry.external)
  if (entry.external !== undefined && external === undefined) return undefined
  const members = Array.isArray(memberBotIds)
    ? memberBotIds.filter((member): member is string => typeof member === 'string' && member.trim().length > 0)
    : []
  return {
    id,
    name,
    ...(typeof entry.rootProject === 'string' ? { rootProject: entry.rootProject } : {}),
    ...(external === undefined ? {} : { external }),
    ...(typeof topic === 'string' && topic.length > 0 ? { topic } : {}),
    ownerBotId,
    memberBotIds: [...new Set([ownerBotId, ...members])],
    createdAt,
    ...(typeof updatedAt === 'string' ? { updatedAt } : {}),
  }
}

function restoreMessage(entry: unknown, channelId: string): ChannelMessage | undefined {
  if (!isRecord(entry) || entry.channelId !== channelId) return undefined
  const { id, threadRootId, text, cards, attachments, createdAt, ticketKey, authorName, deliveryError } = entry
  const authorId = entry.authorId ?? (entry.author === 'ticket-bot' ? entry.author : undefined)
  const authorKind = entry.authorKind ?? (authorId === 'ticket-bot' ? 'bot' : undefined)
  if (typeof id !== 'string' || typeof authorId !== 'string' || typeof text !== 'string' || typeof createdAt !== 'string') return undefined
  if (!AUTHOR_KINDS.includes(authorKind as ChannelAuthorKind)) return undefined
  if (threadRootId !== undefined && typeof threadRootId !== 'string') return undefined
  // A retired proposal option must not discard the whole message and its replies on reload.
  if (Array.isArray(cards)) for (const card of cards) {
    if (card?.kind !== 'decision' || !Array.isArray(card.options)) continue
    card.options = card.options.filter((option: unknown) => {
      const action = isRecord(option) && option.action
      return !isRecord(action) || action.type !== 'ticket.proposal.resolve' || PROPOSAL_DECISIONS.some(decision => decision === action.decision)
    })
  }
  let restoredCards: RichCardPayload[] = []
  try { restoredCards = parseCards(cards) } catch { return undefined }
  const files = restoreChannelAttachments(attachments)
  const origin = authorKind === 'user' && readOrigin(entry.origin)
  return {
    id,
    channelId,
    ...(threadRootId === undefined ? {} : { threadRootId }),
    authorId,
    ...(typeof authorName === 'string' && authorName.trim() ? { authorName: authorName.trim() } : {}),
    authorKind: authorKind as ChannelAuthorKind,
    ...(origin && { origin }),
    text: authorKind === 'user' ? userMessageBody(text) : text,
    ...(restoredCards.length === 0 ? {} : { cards: restoredCards }),
    ...(typeof ticketKey === 'string' && ticketKey.trim() && { ticketKey }),
    ...(files?.length && { attachments: files }),
    ...(typeof deliveryError === 'string' && deliveryError.trim() ? { deliveryError: deliveryError.trim() } : {}),
    createdAt,
  }
}
