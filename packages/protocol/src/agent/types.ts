import type { BotActivity } from '../common/bot-activity.ts'
import { userMessageBody, type MessageOrigin } from '../common/message-origin.ts'
import type { LedgerEvent, LiveCall } from '../session/ledger.ts'
import type { JsonSchema } from '../common/jsonrpc.ts'

interface SessionEventsResult {
  events: LedgerEvent[]
  lastSeq: number
  live?: LiveCall[]
}

// Canonical `agent.*` wire surface for the daemon's bot agents: LLM agents
// assembled from a per-bot JSON config, woken by chat input, routines, watched
// sessions or messages from other bots. Every DTO and runtime JSON schema for
// the agent surface lives here, exactly like the `routine.*` surface.

/** Where a bot definition lives. */
export type AgentBotLocation = 'workspace' | 'device'

/** Built-in Wrenyard geometric bot avatar shape IDs. */
export const BOT_AVATAR_SHAPES = [
  'wren',
  'beak',
  'owl',
  'spark',
  'anvil',
  'compass',
  'prism',
  'orbit',
  'grid',
  'beacon',
  'sprout',
  'quill',
] as const
export type BotAvatarShape = (typeof BOT_AVATAR_SHAPES)[number]

/** Built-in Wrenyard bot avatar semantic palette IDs. */
export const BOT_AVATAR_COLORS = [
  'slate',
  'cobalt',
  'emerald',
  'amber',
  'coral',
  'rose',
  'violet',
  'teal',
  'indigo',
  'sand',
] as const
export type BotAvatarColor = (typeof BOT_AVATAR_COLORS)[number]

/** Persisted themed geometric avatar configuration for a bot. */
export interface BotAvatarConfig {
  shape: BotAvatarShape
  color: BotAvatarColor
}

/** One file of a bot's memory directory. */
export interface AgentMemoryFile {
  name: string
  size: number
  updatedAt: string
}

/** One online runtime node hosting a bot, annotated by the Web multi-node transport. */
export interface AgentBotRuntimeNode {
  nodeKey: string
  nodeName: string
  status: 'idle' | 'running' | 'error' | 'disabled'
  isSelf?: boolean
}

/** One bot agent as presented to the Web App. */
export interface AgentBotSummary {
  id: string
  name: string
  icon?: string
  avatar?: BotAvatarConfig
  description?: string
  enabled: boolean
  /** Whether proactive notifications (app push, Bark, external alerts) are enabled; defaults to true. */
  notifications: boolean
  status: 'idle' | 'running' | 'error' | 'disabled'
  error?: string
  location: AgentBotLocation
  primary: boolean
  /** Whether the bot is pinned in the roster/sidebar. */
  pinned: boolean
  /** The bot definition directory. */
  directory: string
  tools: string[]
  lastWakeAt?: string
  queued: number
  sessionId?: string
  warning?: string
  /** Transport-annotated host node routing key (`nodeId` or normalized name) in multi-node Web aggregation. */
  nodeKey?: string
  /** Transport-annotated host node display name (e.g. `OFFICE-PC3`) in multi-node Web aggregation. */
  nodeName?: string
  /** All online nodes currently hosting this bot, ordered with the active/primary runtime first. */
  runtimeNodes?: AgentBotRuntimeNode[]
}

const MANUAL_BOT_ID = '[a-z0-9][a-z0-9-]{0,31}'
export const MANUAL_BOT_ID_PATTERN = `^${MANUAL_BOT_ID}$`
/** A project bot's directory name preserves the project segment plus the four-byte suffix. */
export const BOT_ID_PATTERN = `^(?:${MANUAL_BOT_ID}|[A-Za-z0-9._-]{1,251}-bot)$`
const botIdSchema = { type: 'string', pattern: BOT_ID_PATTERN } as const
const locationSchema = { type: 'string', enum: ['workspace', 'device'] } as const

const agentMemoryFileSchema = {
  type: 'object',
  required: ['name', 'size', 'updatedAt'],
  additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 1 },
    size: { type: 'integer', minimum: 0 },
    updatedAt: { type: 'string', minLength: 1 },
  },
} as const satisfies JsonSchema

export const botAvatarConfigSchema = {
  type: 'object',
  required: ['shape', 'color'],
  additionalProperties: false,
  properties: {
    shape: { type: 'string', enum: BOT_AVATAR_SHAPES },
    color: { type: 'string', enum: BOT_AVATAR_COLORS },
  },
} as const satisfies JsonSchema

export const agentBotSummarySchema = {
  type: 'object',
  required: ['id', 'name', 'enabled', 'notifications', 'status', 'location', 'primary', 'pinned', 'directory', 'tools', 'queued'],
  additionalProperties: false,
  properties: {
    id: botIdSchema,
    name: { type: 'string', minLength: 1 },
    icon: { type: 'string', minLength: 1 },
    avatar: botAvatarConfigSchema,
    description: { type: 'string', minLength: 1 },
    enabled: { type: 'boolean' },
    notifications: { type: 'boolean' },
    status: { type: 'string', enum: ['idle', 'running', 'error', 'disabled'] },
    error: { type: 'string', minLength: 1 },
    location: locationSchema,
    primary: { type: 'boolean' },
    pinned: { type: 'boolean' },
    directory: { type: 'string', minLength: 1 },
    tools: { type: 'array', items: { type: 'string', minLength: 1 } },
    lastWakeAt: { type: 'string', minLength: 1 },
    queued: { type: 'integer', minimum: 0 },
    sessionId: { type: 'string', minLength: 1 },
    warning: { type: 'string', minLength: 1 },
  },
} as const satisfies JsonSchema

export type AgentListParams = Record<string, never>
export interface AgentListResult { bots: AgentBotSummary[] }

export type BotProjectScope = '*' | string[]
export const BOT_PERMISSIONS = ['agent', 'message'] as const
export type BotPermission = (typeof BOT_PERMISSIONS)[number]

export const CONNECTOR_STATUSES = ['connected', 'connecting', 'disconnected', 'error'] as const
export type ConnectorStatus = (typeof CONNECTOR_STATUSES)[number]

/** Read-only connection status surfaced to settings; credentials never cross this boundary. */
export interface AgentConnectorSummary {
  id: string
  platform: string
  status: ConnectorStatus
  reason?: string
  /** The account the connector is connected as, e.g. the Telegram bot's `@username`. */
  account?: string
  lastRejectedMemberId?: string
}

/** One allowlisted platform member: the platform user id and the name the Bot sees. */
export interface ConnectorMember {
  id: string
  displayName: string
}

/** One external connector as the settings page lists and edits it. Credential values never cross this boundary. */
export interface ConnectorRecord {
  id: string
  platform: string
  /** The Bot that answers this connector's conversations; any runnable Bot, project Bot included. */
  botId: string
  /** Empty: every message the connector receives wakes the Bot. */
  members: ConnectorMember[]
  /** False when the user switched the connector off or its saved configuration is rejected. */
  enabled: boolean
  /** Whether each stored credential field holds a value; the values stay in `connectors.json`. */
  credentialsConfigured: Record<string, boolean>
  /** Masked hints for configured credential fields (length ≥ 12 shows `••••` + last 4 chars; shorter shows `已配置`). */
  credentialsHint?: Record<string, string>
  status: ConnectorStatus
  /** Why the connector is not connected, or why the saved configuration is rejected. */
  reason?: string
  account?: string
  lastRejectedMemberId?: string
  /** Transport-annotated host node routing key (`nodeId` or normalized name) in multi-node Web aggregation. */
  nodeKey?: string
  /** Transport-annotated host node display name (e.g. `OFFICE-PC3`) in multi-node Web aggregation. */
  nodeName?: string
}

/** The Bark device key stays in the local configuration. */
export interface BotAlertSettings {
  app: boolean
  connectors: Record<string, boolean>
  barkConfigured: boolean
  barkEnabled: boolean
}

export type BotAlertUpdate =
  | { app: boolean }
  | { connectorId: string; enabled: boolean }
  | { barkEnabled: boolean }
  | { barkUrl: string }

export type ConnectorListParams = Record<string, never>
export interface ConnectorListResult { connectors: ConnectorRecord[] }

export interface ConnectorSaveParams {
  /** The connector to update; omit it to create one. */
  id?: string
  platform: string
  botId: string
  members: ConnectorMember[]
  /** Omitted: kept on update, enabled on create. */
  enabled?: boolean
  /** Credential values to store. An omitted or blank field keeps the stored value. */
  credentials?: Record<string, string>
}
export interface ConnectorSaveResult { connector: ConnectorRecord }
export interface ConnectorSetEnabledParams { id: string; enabled: boolean }
export interface ConnectorSetEnabledResult { connector: ConnectorRecord }
export interface ConnectorDeleteParams { id: string }
export interface ConnectorDeleteResult { deleted: true }
export interface ConnectorTestParams {
  /** Optional saved connector id whose stored credentials are reused and merged with overrides. */
  id?: string
  platform: string
  /** Credential overrides to probe; omitted or blank fields fall back to stored values when `id` is set. */
  credentials?: Record<string, string>
}
export interface ConnectorTestResult {
  ok: boolean
  account?: string
  message?: string
}

export interface AgentPermissionBot {
  bot: AgentBotSummary
  /** Root project channel name for an anonymous project bot. */
  project?: string
  /** Null when bot.json is invalid. */
  projects: BotProjectScope | null
  permissions: BotPermission[] | null
  /** External connectors bound to this bot, or to its project channel, on this device. */
  connectors?: AgentConnectorSummary[]
}
export interface AgentPermissionsListResult { bots: AgentPermissionBot[] }
export type AgentPermissionUpdateParams =
  | { id: string; permission: BotPermission; enabled: boolean }
  | { id: string; projects: BotProjectScope }
export interface AgentPermissionUpdateResult { permissions: BotPermission[] }

export interface AgentGetParams { id: string }
export interface AgentGetResult {
  bot: AgentBotSummary
  /** Raw `bot.json` text. */
  config: string
  /** Raw `IDENTITY.md` text. */
  identity: string
  /** Read-only listing of the bot's memory files. */
  memory: AgentMemoryFile[]
}

export interface AgentCreateParams {
  id?: string
  name: string
  icon?: string
  avatar?: BotAvatarConfig
  /** Defaults to `workspace`. */
  location?: AgentBotLocation
}
export interface AgentCreateResult { bot: AgentBotSummary }

export interface AgentUpdateParams {
  id: string
  name?: string
  avatar?: BotAvatarConfig
  /** Pass null or an empty string to clear the description. */
  description?: string | null
  pinned?: boolean
  notifications?: boolean
}
export interface AgentUpdateResult { bot: AgentBotSummary }

export interface AgentDeleteParams { id: string }
export interface AgentDeleteResult { deleted: true }

export interface AgentMemoryListParams { id: string }
export interface AgentMemoryListResult { files: AgentMemoryFile[] }

/** Normalize private ledgers from older daemons without changing Bot replies. */
export function agentLedgerEvents(events: readonly LedgerEvent[]): LedgerEvent[] {
  return events.map(event => event.type === 'turn.started' && event.text.startsWith('[wake:user]')
    ? { ...event, text: userMessageBody(event.text) } : event)
}

export interface AgentEventsParams {
  id: string
  afterSeq: number
  limit?: number
}
export interface AgentEventsResult extends SessionEventsResult {
  activeRuns?: BotActivity[]
}

export interface AgentSearchMessageMatch {
  messageId: string
  seq: number
  snippet: string
  author: 'user' | 'bot'
  at: string
}

export interface AgentSearchMessagesParams {
  id: string
  query: string
  limit?: number
}

export interface AgentSearchMessagesResult {
  matches: AgentSearchMessageMatch[]
  total: number
}

export interface AgentWakeParams {
  id: string
  /** 1..20000 characters; queued verbatim as a user wake. */
  text: string
  /** Where the message was sent from; absent when it was typed in the Web App. */
  origin?: MessageOrigin
  /** Optional target bot IDs mentioned in a private conversation for cross-bot collaboration. */
  mentions?: string[]
}
export interface AgentWakeResult { queued: number }

/** One entry of the shared group transcript. */
export interface GroupMessage {
  seq: number
  at: string
  author: 'user' | 'bot'
  origin?: MessageOrigin
  botId?: string
  name?: string
  text: string
}

export interface AgentGroupEventsParams {
  /** Forward page: entries with seq > afterSeq. Mutually exclusive with beforeSeq/latest. */
  afterSeq?: number
  /** Backward page: the newest entries with seq < beforeSeq. Mutually exclusive with afterSeq/latest. */
  beforeSeq?: number
  /** Tail snapshot: the newest entries. Mutually exclusive with afterSeq/beforeSeq. */
  latest?: boolean
  limit?: number
}
export interface AgentGroupEventsResult {
  /** Requested window in ascending seq order. */
  messages: GroupMessage[]
  /** Seq of the first returned message, 0 when the window is empty. */
  firstSeq: number
  /**
   * Seq of the last returned message; for an empty afterSeq page,
   * min(afterSeq, latestSeq). This is a page cursor, not a transcript watermark.
   */
  lastSeq: number
  /** Oldest retained seq, 0 when the transcript is empty. */
  earliestSeq: number
  /** Highest seq assigned when this window was read; new entries after it are read with afterSeq. */
  latestSeq: number
  /** Older retained entries exist before firstSeq. */
  hasMoreBefore: boolean
  /** Newer retained entries exist after lastSeq. */
  hasMoreAfter: boolean
}

export interface AgentGroupSendParams {
  origin?: MessageOrigin
  /** 1..20000 characters; posted to the group exactly once. */
  text: string
}
export interface AgentGroupSendResult {
  message: GroupMessage
  awakened: string[]
}
