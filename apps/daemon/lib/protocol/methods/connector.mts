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
    status: { type: 'string', enum: CONNECTOR_STATUSES },
    reason: { type: 'string', minLength: 1 },
    account: { type: 'string', minLength: 1 },
    lastRejectedMemberId: { type: 'string', minLength: 1 },
  },
} as const satisfies JsonSchema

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
