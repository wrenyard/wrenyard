import { daemonStatusResultSchema as sharedDaemonStatusSchema, externalUpdatePhases } from '@wrenyard/protocol/daemon'
import type { JsonSchema } from '../jsonrpc.mts'


export type {
  DaemonShutdownParams,
  DaemonShutdownResult,
  DaemonStatusParams,
  DaemonStatusResult,
  UpdateStatusParams,
  UpdateStatusResult,
} from '@wrenyard/protocol/daemon'

const text = { type: 'string' }
const iso = { ...text, pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}' }
const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({
  type: 'object', properties, required, additionalProperties: false,
})
const externalStatus = object({
  version: { const: 1 }, phase: { ...text, enum: externalUpdatePhases }, updatedAt: iso,
  current: object({ commit: text, slot: text, installedAt: iso }, ['commit']),
  target: object({ commit: text, branch: text }, ['commit']),
  changes: { type: 'array', items: object({ commits: { type: 'array', items: text }, subject: text, ticketKey: text, ticketTitle: text }, ['commits', 'subject']) },
  error: object({ stage: text, summary: text, at: iso }, ['stage', 'summary', 'at']),
}, ['version', 'phase', 'updatedAt', 'current', 'changes'])

export const updateStatusParamsSchema = object({})
export const updateStatusResultSchema = { oneOf: [
  object({ available: { const: false } }, ['available']),
  object({ available: { const: true }, status: externalStatus, stale: { type: 'boolean' } }, ['available', 'status', 'stale']),
] } satisfies JsonSchema

export const daemonShutdownParamsSchema = {
  type: 'object',
  properties: {
    reason: { type: 'string' },
    force: { type: 'boolean' },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

export const daemonShutdownResultSchema = {
  type: 'object',
  required: ['ok', 'shutting_down', 'reason'],
  properties: {
    ok: { const: true },
    shutting_down: { const: true },
    reason: { type: 'string' },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

// ── daemon.status ─────────────────────────────────────────────────────

export const daemonStatusParamsSchema = {
  type: 'object',
  properties: {},
  additionalProperties: true,
} as const satisfies JsonSchema

export const daemonStatusResultSchema = {
  type: 'object',
  required: ['ok', 'shutting_down', 'idle', 'activeExecutionCount', 'lowDisk'],
  properties: {
    ok: { const: true },
    shutting_down: { type: 'boolean' },
    idle: { type: 'boolean' },
    activeExecutionCount: { type: 'integer', minimum: 0 },
    selfUpdate: sharedDaemonStatusSchema.properties.selfUpdate,
    envName: { type: 'string' },
    version: { type: 'string' },
    admission: sharedDaemonStatusSchema.properties.admission,
    workspaceSync: sharedDaemonStatusSchema.properties.workspaceSync,
    // Optional (not in `required`) so a response from an older daemon that
    // predates this field still validates; the daemon always emits it.
    lowDisk: { type: 'object', required: ['status', 'availableBytes', 'minimumBytes', 'error'], properties: { status: { type: 'string', enum: ['ok', 'low', 'unavailable'] }, availableBytes: { type: ['integer', 'null'], minimum: 0 }, minimumBytes: { type: 'integer', minimum: 0 }, error: { type: ['string', 'null'] } }, additionalProperties: false },
  },
  additionalProperties: true,
} as const satisfies JsonSchema
