import { BOT_ID_PATTERN } from '@wrenyard/protocol/agent'
import type { JsonSchema } from '../jsonrpc.mts'
import type {
  RoutineCreateParams,
  RoutineCreateResult,
  RoutineDeleteParams,
  RoutineDeleteResult,
  RoutineHistoryParams,
  RoutineHistoryResult,
  RoutineListParams,
  RoutineListResult,
  RoutineRunParams,
  RoutineRunResult,
  RoutineUpdateParams,
  RoutineUpdateResult,
} from '@wrenyard/protocol/routine'

// Wire DTOs are declared once in @wrenyard/protocol/routine and re-exported
// here so every existing daemon import path keeps working. The runtime JSON
// schemas below stay daemon-owned.
export type {
  RoutineCreateParams,
  RoutineCreateResult,
  RoutineDeleteParams,
  RoutineDeleteResult,
  RoutineHistoryParams,
  RoutineHistoryResult,
  RoutineListParams,
  RoutineListResult,
  RoutineRecord,
  RoutineRunParams,
  RoutineRunRecord,
  RoutineRunResult,
  RoutineRunStatus,
  RoutineRunTrigger,
  RoutineState,
  RoutineUpdateParams,
  RoutineUpdateResult,
} from '@wrenyard/protocol/routine'

const routineIdSchema = { type: 'string', pattern: '^[0-9a-f]{8}$' } as const
const botIdSchema = { type: 'string', pattern: BOT_ID_PATTERN } as const
const routineStateSchema = {
  type: 'string',
  enum: ['active', 'paused'],
} as const

const scheduleProperties = {
  intervalMinutes: { type: 'integer', minimum: 1, maximum: 10080 },
  window: { type: 'string' },
  days: { type: 'array', items: { type: 'string' }, minItems: 1 },
  at: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 24 }] },
  cron: { type: 'string' },
} as const
const scheduleChoices = [
  { required: ['intervalMinutes'] },
  { required: ['at'] },
  { required: ['cron'] },
] as const

const routineRecordSchema = {
  type: 'object',
  required: ['id', 'botId', 'prompt', 'state', 'createdAt', 'runCount'],
  oneOf: scheduleChoices,
  additionalProperties: false,
  properties: {
    id: routineIdSchema,
    botId: botIdSchema,
    name: { type: 'string', minLength: 1, maxLength: 64 },
    prompt: { type: 'string', minLength: 1, maxLength: 4000 },
    ...scheduleProperties,
    state: routineStateSchema,
    createdAt: { type: 'string', minLength: 1 },
    nextRunAt: { type: 'string', minLength: 1 },
    lastRunAt: { type: 'string', minLength: 1 },
    lastError: { type: 'string', minLength: 1 },
    runCount: { type: 'integer', minimum: 0 },
  },
} as const satisfies JsonSchema

export const routineListParamsSchema = {
  description: 'List routines, optionally limited to one bot.',
  type: 'object', additionalProperties: false,
  properties: { botId: botIdSchema },
} as const satisfies JsonSchema
export const routineListResultSchema = {
  description: 'All matching routines, newest first.',
  type: 'object', required: ['routines'], additionalProperties: false,
  properties: { routines: { type: 'array', items: routineRecordSchema } },
} as const satisfies JsonSchema

export const routineCreateParamsSchema = {
  description: 'Create one routine owned by a bot.',
  type: 'object', required: ['botId', 'prompt'], additionalProperties: false,
  oneOf: scheduleChoices,
  properties: {
    botId: botIdSchema,
    prompt: { type: 'string', minLength: 1, maxLength: 4000 },
    ...scheduleProperties,
    name: { type: 'string', minLength: 1, maxLength: 64 },
  },
} as const satisfies JsonSchema
export const routineCreateResultSchema = {
  description: 'The created routine.',
  type: 'object', required: ['routine'], additionalProperties: false,
  properties: { routine: routineRecordSchema },
} as const satisfies JsonSchema

export const routineUpdateParamsSchema = {
  description: 'Update a routine. A new intervalMinutes, at or cron replaces the entire schedule.',
  type: 'object', required: ['id'], additionalProperties: false,
  oneOf: [...scheduleChoices, { not: { anyOf: scheduleChoices } }],
  anyOf: [
    { required: ['state'] }, { required: ['prompt'] }, { required: ['name'] },
    ...scheduleChoices, { required: ['window'] }, { required: ['days'] },
  ],
  properties: {
    id: routineIdSchema,
    state: { type: 'string', enum: ['active', 'paused'] },
    prompt: { type: 'string', minLength: 1, maxLength: 4000 },
    name: { type: 'string', minLength: 1, maxLength: 64 },
    ...scheduleProperties,
    days: { anyOf: [{ type: 'array', items: { type: 'string' } }, { const: '' }] },
  },
} as const satisfies JsonSchema
export const routineUpdateResultSchema = {
  description: 'The updated routine.',
  type: 'object', required: ['routine'], additionalProperties: false,
  properties: { routine: routineRecordSchema },
} as const satisfies JsonSchema

export const routineRunParamsSchema = {
  description: 'Mark one routine due now so it wakes its bot on the next scheduler tick.',
  type: 'object', required: ['id'], additionalProperties: false,
  properties: { id: routineIdSchema },
} as const satisfies JsonSchema
export const routineRunResultSchema = {
  description: 'The routine after it was marked due.',
  type: 'object', required: ['routine'], additionalProperties: false,
  properties: { routine: routineRecordSchema },
} as const satisfies JsonSchema

export const routineDeleteParamsSchema = {
  description: 'Delete one routine.',
  type: 'object', required: ['id'], additionalProperties: false,
  properties: { id: routineIdSchema },
} as const satisfies JsonSchema
export const routineDeleteResultSchema = {
  description: 'Confirms the routine was deleted.',
  type: 'object', required: ['deleted'], additionalProperties: false,
  properties: { deleted: { const: true } },
} as const satisfies JsonSchema

const routineRunStatusSchema = {
  type: 'string',
  enum: ['running', 'succeeded', 'failed', 'skipped'],
} as const
const routineRunTriggerSchema = {
  type: 'string',
  enum: ['schedule', 'manual'],
} as const

const routineRunRecordSchema = {
  type: 'object',
  required: ['runId', 'routineId', 'botId', 'trigger', 'status', 'startedAt'],
  additionalProperties: false,
  properties: {
    runId: { type: 'string', minLength: 1 },
    routineId: routineIdSchema,
    botId: botIdSchema,
    trigger: routineRunTriggerSchema,
    status: routineRunStatusSchema,
    startedAt: { type: 'string', minLength: 1 },
    finishedAt: { type: 'string', minLength: 1 },
    durationMs: { type: 'integer', minimum: 0 },
    summary: { type: 'string', minLength: 1 },
    error: { type: 'string', minLength: 1 },
    skippedCount: { type: 'integer', minimum: 1 },
  },
} as const satisfies JsonSchema

export const routineHistoryParamsSchema = {
  description: 'Read recent run history of one routine, newest first.',
  type: 'object', required: ['id'], additionalProperties: false,
  properties: {
    id: routineIdSchema,
    limit: { type: 'integer', minimum: 1, maximum: 100 },
  },
} as const satisfies JsonSchema
export const routineHistoryResultSchema = {
  description: 'Recent run records of the routine, newest first (at most 100).',
  type: 'object', required: ['runs'], additionalProperties: false,
  properties: {
    runs: { type: 'array', items: routineRunRecordSchema },
  },
} as const satisfies JsonSchema
