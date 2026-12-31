import type { JsonSchema } from '../common/jsonrpc.ts'
import { PIPELINE_RUN_PHASES } from '../pipeline/types.ts'
import { ADMISSION_ZONES, PRESSURE_REASONS, type AdmissionStatus } from '../workspace/router-resources.ts'

export interface DaemonShutdownParams {
  reason?: string
  force?: boolean
}

export interface DaemonShutdownResult {
  ok: true
  shutting_down: true
  reason: string
}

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

export interface DaemonStatusParams {}

const selfUpdatePhases = ['idle', 'downloading', 'staged', 'switching', 'failed'] as const

export interface SelfUpdateStatus {
  enabled: boolean
  currentVersion: string
  latestVersion?: string
  phase: typeof selfUpdatePhases[number]
  error?: string
  checkedAt?: string
}

export const workspaceSyncResults = [
  'up_to_date', 'synced', 'offline', 'blocked_dirty', 'diverged_dirty', 'conflict', 'push_rejected', 'skipped', 'failed',
] as const

export interface WorkspaceSyncStatus {
  enabled: boolean
  lastRunAt?: string
  result?: typeof workspaceSyncResults[number]
  reason?: string
}

export const workspaceSyncStatusSchema = {
  type: 'object',
  required: ['enabled'],
  properties: {
    enabled: { type: 'boolean' },
    lastRunAt: { type: 'string' },
    result: { type: 'string', enum: workspaceSyncResults },
    reason: { type: 'string' },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

export const DAEMON_BLOCKING_PIPELINE_PHASES = [
  ...PIPELINE_RUN_PHASES,
  'reviewing',
  'running',
] as const

export type DaemonBlockingPipelinePhase = typeof DAEMON_BLOCKING_PIPELINE_PHASES[number]

export interface DaemonBlockingPipelineRun {
  runId: string
  project: string
  pipelineId: string
  phase: DaemonBlockingPipelinePhase
  durationMs: number
  checkout: boolean
  drainExempt: boolean
}

export const daemonBlockingPipelineRunSchema = {
  type: 'object',
  required: ['runId', 'project', 'pipelineId', 'phase', 'durationMs', 'checkout', 'drainExempt'],
  additionalProperties: false,
  properties: {
    runId: { type: 'string', minLength: 1 },
    project: { type: 'string', minLength: 1 },
    pipelineId: { type: 'string', minLength: 1 },
    phase: { type: 'string', enum: DAEMON_BLOCKING_PIPELINE_PHASES },
    durationMs: { type: 'integer', minimum: 0 },
    checkout: { type: 'boolean' },
    drainExempt: { type: 'boolean' },
  },
} as const satisfies JsonSchema

export interface DaemonStatusResult {
  ok: true
  shutting_down: boolean
  idle: boolean
  activeExecutionCount: number
  /** Active pipeline runs currently blocking graceful shutdown/restart drain. */
  blockingPipelines?: DaemonBlockingPipelineRun[]
  web?: { enabled: boolean; port: number | null; url: string | null }
  workspaceRoot?: string
  workspaceConfigured?: boolean
  selfUpdate?: SelfUpdateStatus
  /** Device name of this daemon (configured `envName`, else the host name); optional for older daemons. */
  envName?: string
  /** Suite version of the running daemon; optional for older daemons. */
  version?: string
  workspaceSync?: WorkspaceSyncStatus
  admission?: AdmissionStatus
  lowDisk: { status: 'ok' | 'low' | 'unavailable'; availableBytes: number | null; minimumBytes: number; error: string | null }
}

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
    blockingPipelines: { type: 'array', items: daemonBlockingPipelineRunSchema },
    workspaceRoot: { type: 'string' },
    workspaceConfigured: { type: 'boolean' },
    selfUpdate: {
      type: 'object', required: ['enabled', 'currentVersion', 'phase'], additionalProperties: false,
      properties: {
        enabled: { type: 'boolean' }, currentVersion: { type: 'string' }, latestVersion: { type: 'string' },
        phase: { type: 'string', enum: selfUpdatePhases }, error: { type: 'string' }, checkedAt: { type: 'string' },
      },
    },
    envName: { type: 'string' },
    version: { type: 'string' },
    workspaceSync: workspaceSyncStatusSchema,
    admission: {
      type: 'object', required: ['zone', 'reason', 'diskFreeGB', 'memUsedPct', 'cpuBusyPct'], additionalProperties: false,
      properties: {
        zone: { type: 'string', enum: ADMISSION_ZONES },
        reason: { enum: [...PRESSURE_REASONS, null] },
        diskFreeGB: { type: ['number', 'null'], minimum: 0 },
        memUsedPct: { type: ['number', 'null'], minimum: 0, maximum: 100 },
        cpuBusyPct: { type: ['number', 'null'], minimum: 0, maximum: 100 },
      },
    },
    web: { type: 'object', required: ['enabled', 'port', 'url'], properties: { enabled: { type: 'boolean' }, port: { type: ['integer', 'null'] }, url: { type: ['string', 'null'] } }, additionalProperties: false },
    lowDisk: { type: 'object', required: ['status', 'availableBytes', 'minimumBytes', 'error'], properties: { status: { type: 'string', enum: ['ok', 'low', 'unavailable'] }, availableBytes: { type: ['integer', 'null'], minimum: 0 }, minimumBytes: { type: 'integer', minimum: 0 }, error: { type: ['string', 'null'] } }, additionalProperties: false },
  },
  additionalProperties: true,
} as const satisfies JsonSchema
export interface HealthPingParams {}

export interface HealthPingResult {
  ok: true
  /**
   * Integer IPC protocol version. Clients send their expected version in the
   * handshake params and validate this echoed value; a missing value fails the
   * client handshake closed.
   */
  protocolVersion: number
  uptimeMs?: number
  identity?: {
    mode: 'source' | 'installed'
    version?: string
    checkout?: string
    node?: string
  }
}
