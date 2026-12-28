import { BOT_ID_PATTERN, CONNECTOR_STATUSES } from '@wrenyard/protocol/agent'
import type { JsonSchema } from '../jsonrpc.mts'

// Wire DTOs are declared once in @wrenyard/protocol/agent and re-exported here
// so every existing daemon import path keeps working. The runtime JSON
// schemas below stay daemon-owned.
export type {
  ConnectorDeleteParams,
  ConnectorDeleteResult,
  ConnectorListParams,
  ConnectorListResult,
  ConnectorMember,
  ConnectorRecord,
  ConnectorSaveParams,
  ConnectorSaveResult,
  ConnectorSetEnabledParams,
  ConnectorSetEnabledResult,
  ConnectorTestParams,
  ConnectorTestResult,
} from '@wrenyard/protocol/agent'

const idSchema = { type: 'string', minLength: 1, maxLength: 64 } as const
const memberSchema = {
  type: 'object', required: ['id', 'displayName'], additionalProperties: false,
  properties: { id: { type: 'string', minLength: 1 }, displayName: { type: 'string', minLength: 1 } },
} as const satisfies JsonSchema

const connectorRecordSchema = {
  type: 'object',
  required: ['id', 'platform', 'botId', 'members', 'enabled', 'credentialsConfigured', 'status'],
  additionalProperties: false,
  properties: {
    // Loose on purpose: a rejected entry (e.g. a missing bot id or a malformed id) is listed too, so it can be fixed or removed.
    id: { type: 'string' },
    platform: { type: 'string' },
    botId: { type: 'string' },
    members: { type: 'array', items: memberSchema },
    enabled: { type: 'boolean' },
    credentialsConfigured: { type: 'object', additionalProperties: { type: 'boolean' } },
    credentialsHint: { type: 'object', additionalProperties: { type: 'string' } },
    status: { type: 'string', enum: CONNECTOR_STATUSES },
    reason: { type: 'string', minLength: 1 },
    account: { type: 'string', minLength: 1 },
    lastRejectedMemberId: { type: 'string', minLength: 1 },
  },
} as const satisfies JsonSchema

const barkUrl = { type: 'string', maxLength: 2048 } as const
export const botAlertUpdateSchema = {
  oneOf: [
    { type: 'object', required: ['app'], additionalProperties: false, properties: { app: { type: 'boolean' } } },
    { type: 'object', required: ['connectorId', 'enabled'], additionalProperties: false, properties: { connectorId: idSchema, enabled: { type: 'boolean' } } },
    { type: 'object', required: ['barkEnabled'], additionalProperties: false, properties: { barkEnabled: { type: 'boolean' } } },
    { type: 'object', required: ['barkUrl'], additionalProperties: false, properties: { barkUrl } },
  ],
} as const satisfies JsonSchema
export const botAlertSettingsSchema = {
  type: 'object', required: ['app', 'connectors', 'barkConfigured', 'barkEnabled'], additionalProperties: false,
  properties: {
    app: { type: 'boolean' }, connectors: { type: 'object', additionalProperties: { type: 'boolean' } },
    barkConfigured: { type: 'boolean' }, barkEnabled: { type: 'boolean' },
  },
} as const satisfies JsonSchema
export const barkTestSchema = {
  params: { type: 'object', additionalProperties: false, properties: { url: { ...barkUrl, minLength: 1 } } },
  result: { type: 'object', required: ['sent'], additionalProperties: false, properties: { sent: { const: true } } },
} as const

export const connectorListParamsSchema = { type: 'object', additionalProperties: false } as const satisfies JsonSchema
export const connectorListResultSchema = {
  type: 'object', required: ['connectors'], additionalProperties: false,
  properties: { connectors: { type: 'array', items: connectorRecordSchema } },
} as const satisfies JsonSchema

export const connectorSaveParamsSchema = {
  type: 'object', required: ['platform', 'botId', 'members'], additionalProperties: false,
  properties: {
    id: idSchema,
    platform: { type: 'string', minLength: 1, maxLength: 64 },
    botId: { type: 'string', pattern: BOT_ID_PATTERN },
    members: { type: 'array', items: memberSchema },
    enabled: { type: 'boolean' },
    credentials: { type: 'object', additionalProperties: { type: 'string' } },
  },
} as const satisfies JsonSchema
export const connectorSaveResultSchema = {
  type: 'object', required: ['connector'], additionalProperties: false,
  properties: { connector: connectorRecordSchema },
} as const satisfies JsonSchema

export const connectorSetEnabledParamsSchema = {
  type: 'object', required: ['id', 'enabled'], additionalProperties: false,
  properties: { id: idSchema, enabled: { type: 'boolean' } },
} as const satisfies JsonSchema
export const connectorSetEnabledResultSchema = connectorSaveResultSchema

export const connectorDeleteParamsSchema = {
  type: 'object', required: ['id'], additionalProperties: false,
  properties: { id: idSchema },
} as const satisfies JsonSchema
export const connectorDeleteResultSchema = {
  type: 'object', required: ['deleted'], additionalProperties: false,
  properties: { deleted: { const: true } },
} as const satisfies JsonSchema

export const connectorTestParamsSchema = {
  type: 'object', required: ['platform'], additionalProperties: false,
  properties: {
    id: idSchema,
    platform: { type: 'string', minLength: 1, maxLength: 64 },
    credentials: { type: 'object', additionalProperties: { type: 'string' } },
  },
} as const satisfies JsonSchema
export const connectorTestResultSchema = {
  type: 'object', required: ['ok'], additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    account: { type: 'string', minLength: 1 },
    message: { type: 'string', minLength: 1 },
  },
} as const satisfies JsonSchema
