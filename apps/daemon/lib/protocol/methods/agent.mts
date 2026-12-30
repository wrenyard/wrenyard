import { BOT_ID_PATTERN, BOT_PERMISSIONS, CONNECTOR_STATUSES, MANUAL_BOT_ID_PATTERN, botAvatarConfigSchema } from '@wrenyard/protocol/agent'
import { BOT_ACTIVITY_STATUSES } from '@wrenyard/protocol/common'
import { messageOriginSchema } from './message-origin.mts'
import type { JsonSchema } from '../jsonrpc.mts'
import { sessionEventsResultSchema } from './session.mts'

export { botAvatarConfigSchema }

export type {
  AgentBotLocation,
  BotAvatarShape,
  BotAvatarColor,
  BotAvatarConfig,
  AgentMemoryFile,
  AgentBotSummary,
  AgentConnectorSummary,
  AgentListParams,
  AgentListResult,
  AgentPermissionsListResult,
  AgentPermissionUpdateParams,
  AgentPermissionUpdateResult,
  AgentGetParams,
  AgentGetResult,
  AgentCreateParams,
  AgentCreateResult,
  AgentUpdateParams,
  AgentUpdateResult,
  AgentDeleteParams,
  AgentDeleteResult,
  AgentMemoryListParams,
  AgentMemoryListResult,
  AgentEventsParams,
  AgentEventsResult,
  AgentSearchMessageMatch,
  AgentSearchMessagesParams,
  AgentSearchMessagesResult,
  AgentWakeParams,
  AgentWakeResult,
  GroupMessage,
  AgentGroupEventsParams,
  AgentGroupEventsResult,
  AgentGroupSendParams,
  AgentGroupSendResult,
} from '@wrenyard/protocol/agent'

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

const agentBotSummarySchema = {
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

const emptySchema = { type: 'object', properties: {}, additionalProperties: false } as const satisfies JsonSchema

export const agentListParamsSchema = {
  description: 'List every configured bot agent.',
  ...emptySchema,
} as const satisfies JsonSchema
export const agentListResultSchema = {
  description: 'Every bot agent of the active workspace, sorted by id.',
  type: 'object', required: ['bots'], additionalProperties: false,
  properties: { bots: { type: 'array', items: agentBotSummarySchema } },
} as const satisfies JsonSchema

const permissionSchema = { type: 'string', enum: BOT_PERMISSIONS } as const
const projectsSchema = { anyOf: [{ type: 'string', enum: ['*'] }, { type: 'array', items: { type: 'string', minLength: 1 } }] } as const
const permissionsSchema = { type: 'array', items: permissionSchema } as const

const connectorSummarySchema = {
  type: 'object',
  required: ['id', 'platform', 'status'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', minLength: 1 },
    platform: { type: 'string', minLength: 1 },
    status: { type: 'string', enum: CONNECTOR_STATUSES },
    reason: { type: 'string', minLength: 1 },
    account: { type: 'string', minLength: 1 },
    lastRejectedMemberId: { type: 'string', minLength: 1 },
  },
} as const satisfies JsonSchema

export const agentPermissionsListResultSchema = {
  type: 'object', required: ['bots'], additionalProperties: false,
  properties: {
    bots: { type: 'array', items: {
      type: 'object', required: ['bot', 'projects', 'permissions'], additionalProperties: false,
      properties: {
        bot: agentBotSummarySchema,
        project: { type: 'string', minLength: 1 },
        projects: { anyOf: [projectsSchema, { type: 'null' }] },
        permissions: { anyOf: [permissionsSchema, { type: 'null' }] },
        connectors: { type: 'array', items: connectorSummarySchema },
      },
    } },
  },
} as const satisfies JsonSchema

export const agentPermissionUpdateParamsSchema = {
  anyOf: [
    { type: 'object', required: ['id', 'permission', 'enabled'], additionalProperties: false,
      properties: { id: botIdSchema, permission: permissionSchema, enabled: { type: 'boolean' } } },
    { type: 'object', required: ['id', 'projects'], additionalProperties: false,
      properties: { id: botIdSchema, projects: projectsSchema } },
  ],
} as const satisfies JsonSchema
export const agentPermissionUpdateResultSchema = {
  type: 'object', required: ['permissions'], additionalProperties: false,
  properties: { permissions: permissionsSchema },
} as const satisfies JsonSchema

export const agentGetParamsSchema = {
  description: 'Read one bot agent with its raw bot.json and IDENTITY.md text.',
  type: 'object', required: ['id'], additionalProperties: false,
  properties: { id: botIdSchema },
} as const satisfies JsonSchema
export const agentGetResultSchema = {
  description: 'The bot summary, its raw bot.json and IDENTITY.md, and its memory listing.',
  type: 'object', required: ['bot', 'config', 'identity', 'memory'], additionalProperties: false,
  properties: {
    bot: agentBotSummarySchema,
    config: { type: 'string' },
    identity: { type: 'string' },
    memory: { type: 'array', items: agentMemoryFileSchema },
  },
} as const satisfies JsonSchema

export const agentCreateParamsSchema = {
  description: 'Create one bot from the built-in onboard template.',
  type: 'object', required: ['name'], additionalProperties: false,
  properties: {
    id: { type: 'string', pattern: MANUAL_BOT_ID_PATTERN },
    name: { type: 'string', minLength: 1, maxLength: 200 },
    icon: { type: 'string', minLength: 1, maxLength: 16 },
    avatar: botAvatarConfigSchema,
    location: { ...locationSchema, default: 'workspace' },
  },
} as const satisfies JsonSchema
export const agentCreateResultSchema = {
  description: 'The newly created bot agent.',
  type: 'object', required: ['bot'], additionalProperties: false,
  properties: { bot: agentBotSummarySchema },
} as const satisfies JsonSchema

export const agentUpdateParamsSchema = {
  description: 'Atomically update bot profile fields in IDENTITY.md (name, avatar, description) and bot.json (pinned, notifications).',
  type: 'object', required: ['id'], additionalProperties: false,
  properties: {
    id: botIdSchema,
    name: { type: 'string', minLength: 1, maxLength: 200 },
    avatar: botAvatarConfigSchema,
    description: { anyOf: [{ type: 'string', maxLength: 500 }, { type: 'null' }] },
    pinned: { type: 'boolean' },
    notifications: { type: 'boolean' },
  },
} as const satisfies JsonSchema
export const agentUpdateResultSchema = {
  description: 'The updated bot agent summary.',
  type: 'object', required: ['bot'], additionalProperties: false,
  properties: { bot: agentBotSummarySchema },
} as const satisfies JsonSchema

export const agentDeleteParamsSchema = {
  description: 'Delete one custom bot agent and clean up its local routines, connectors and definition directory. Refuses system-managed project bots with agent_protected.',
  type: 'object', required: ['id'], additionalProperties: false,
  properties: { id: botIdSchema },
} as const satisfies JsonSchema
export const agentDeleteResultSchema = {
  description: 'Confirms the custom bot was deleted.',
  type: 'object', required: ['deleted'], additionalProperties: false,
  properties: { deleted: { const: true } },
} as const satisfies JsonSchema

export const agentMemoryListParamsSchema = {
  description: 'List the memory files of one bot without modifying them.',
  type: 'object', required: ['id'], additionalProperties: false,
  properties: { id: botIdSchema },
} as const satisfies JsonSchema
export const agentMemoryListResultSchema = {
  description: 'The read-only memory listing of one bot.',
  type: 'object', required: ['files'], additionalProperties: false,
  properties: { files: { type: 'array', items: agentMemoryFileSchema } },
} as const satisfies JsonSchema

export const agentEventsParamsSchema = {
  description: 'Read one bot context ledger page, identical in shape to session.events without long-poll.',
  type: 'object', required: ['id', 'afterSeq'], additionalProperties: false,
  properties: {
    id: botIdSchema,
    afterSeq: { type: 'integer', minimum: 0 },
    // One page: 500 events unless the caller asks for more, 1000 at most.
    limit: { type: 'integer', minimum: 1, maximum: 1000, default: 500 },
  },
} as const satisfies JsonSchema
const botActivitySchema = {
  type: 'object', additionalProperties: false,
  required: ['botId', 'status', 'startedAt', 'updatedAt'],
  properties: {
    botId: botIdSchema,
    status: { enum: BOT_ACTIVITY_STATUSES },
    detail: { type: 'string' },
    error: { type: 'string' },
    startedAt: { type: 'string' },
    updatedAt: { type: 'string' },
  },
} as const satisfies JsonSchema

export const agentEventsResultSchema = {
  type: 'object', required: ['events', 'lastSeq'], additionalProperties: false,
  properties: {
    ...sessionEventsResultSchema.properties,
    activeRuns: { type: 'array', items: botActivitySchema },
  },
} as const satisfies JsonSchema

const agentSearchMessageMatchSchema = {
  type: 'object',
  required: ['messageId', 'seq', 'snippet', 'author', 'at'],
  additionalProperties: false,
  properties: {
    messageId: { type: 'string', minLength: 1 },
    seq: { type: 'integer', minimum: 1 },
    snippet: { type: 'string' },
    author: { type: 'string', enum: ['user', 'bot'] },
    at: { type: 'string', minLength: 1 },
  },
} as const satisfies JsonSchema

export const agentSearchMessagesParamsSchema = {
  description: 'Search human-visible messages across a bot agent private conversation ledger.',
  type: 'object',
  required: ['id', 'query'],
  additionalProperties: false,
  properties: {
    id: botIdSchema,
    query: { type: 'string', minLength: 1, maxLength: 500 },
    limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
  },
} as const satisfies JsonSchema

export const agentSearchMessagesResultSchema = {
  description: 'Matching human-visible private conversation messages in reverse chronological order.',
  type: 'object',
  required: ['matches', 'total'],
  additionalProperties: false,
  properties: {
    matches: { type: 'array', items: agentSearchMessageMatchSchema },
    total: { type: 'integer', minimum: 0 },
  },
} as const satisfies JsonSchema

export const agentWakeParamsSchema = {
  description: 'Queue one user wake for a bot agent.',
  type: 'object', required: ['id', 'text'], additionalProperties: false,
  properties: {
    id: botIdSchema,
    text: { type: 'string', minLength: 1, maxLength: 20000 },
    origin: messageOriginSchema,
    mentions: { type: 'array', items: { type: 'string' }, maxItems: 50 },
  },
} as const satisfies JsonSchema
export const agentWakeResultSchema = {
  description: 'The bot wake queue length including any in-flight wake.',
  type: 'object', required: ['queued'], additionalProperties: false,
  properties: { queued: { type: 'integer', minimum: 0 } },
} as const satisfies JsonSchema

const groupMessageSchema = {
  type: 'object', required: ['seq', 'at', 'author', 'text'], additionalProperties: false,
  properties: {
    seq: { type: 'integer', minimum: 1 },
    at: { type: 'string', minLength: 1 },
    author: { type: 'string', enum: ['user', 'bot'] },
    origin: messageOriginSchema,
    botId: botIdSchema,
    name: { type: 'string', minLength: 1 },
    text: { type: 'string' },
  },
} as const satisfies JsonSchema

export const agentGroupEventsParamsSchema = {
  description: 'Read one bounded window of the shared group transcript: a forward page after a sequence, a backward page before a sequence, or the latest tail window. Exactly one of afterSeq/beforeSeq/latest must select the window.',
  type: 'object', additionalProperties: false,
  properties: {
    afterSeq: { type: 'integer', minimum: 0 },
    beforeSeq: { type: 'integer', minimum: 1 },
    latest: { type: 'boolean' },
    limit: { type: 'integer', minimum: 1, maximum: 500 },
  },
} as const satisfies JsonSchema
export const agentGroupEventsResultSchema = {
  description: 'The requested transcript window, its boundary cursors and the transcript watermark from the same read.',
  type: 'object',
  required: ['messages', 'firstSeq', 'lastSeq', 'earliestSeq', 'latestSeq', 'hasMoreBefore', 'hasMoreAfter'],
  additionalProperties: false,
  properties: {
    messages: { type: 'array', items: groupMessageSchema },
    firstSeq: { type: 'integer', minimum: 0 },
    lastSeq: { type: 'integer', minimum: 0 },
    earliestSeq: { type: 'integer', minimum: 0 },
    latestSeq: { type: 'integer', minimum: 0 },
    hasMoreBefore: { type: 'boolean' },
    hasMoreAfter: { type: 'boolean' },
  },
} as const satisfies JsonSchema

export const agentGroupSendParamsSchema = {
  description: 'Post one user message to the group; mentioned bots are woken.',
  type: 'object', required: ['text'], additionalProperties: false,
  properties: {
    text: { type: 'string', minLength: 1, maxLength: 20000 },
    origin: messageOriginSchema,
  },
} as const satisfies JsonSchema
export const agentGroupSendResultSchema = {
  description: 'The posted group message and the enabled bots that were woken.',
  type: 'object', required: ['message', 'awakened'], additionalProperties: false,
  properties: {
    message: groupMessageSchema,
    awakened: { type: 'array', items: botIdSchema },
  },
} as const satisfies JsonSchema
