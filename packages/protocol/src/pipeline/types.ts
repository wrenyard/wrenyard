/**
 * Local automation pipeline wire DTOs, SSE event contracts, and runtime JSON
 * schemas shared by the daemon, CLI, and monitoring UI.
 */

import type { JsonSchema } from '../common/jsonrpc.ts'
import { isNonLocalBranch } from '../common/ticket-delivery.ts'

export const PIPELINE_TRIGGER_TYPES = ['branch_change', 'schedule', 'manual'] as const
export const PIPELINE_REWRITE_POLICIES = ['run', 'ignore'] as const
export const PIPELINE_REVIEW_KINDS = ['security', 'privacy'] as const
export const PIPELINE_NOTIFY_POLICIES = ['failure', 'always', 'none'] as const
export const PIPELINE_RUN_STATUSES = [
  'queued',
  'reviewing',
  'running',
  'succeeded',
  'failed',
  'blocked',
  'cancelled',
  'skipped',
] as const
export const PIPELINE_RUN_PHASES = [
  'project_queue',
  'waiting_worktree',
  'preparing',
  'releasing',
] as const
export const PIPELINE_COMMAND_STATUSES = [
  'succeeded',
  'failed',
  'cancelled',
  'skipped',
] as const
export const PIPELINE_TRIGGER_SOURCES = [
  'router',
  'watch',
  'startup',
  'schedule',
  'manual',
  'coalesce',
] as const
export const PIPELINE_BRANCH_CHANGE_KINDS = ['fast_forward', 'rewrite'] as const
export const PIPELINE_REVIEW_STATUSES = ['passed', 'blocked', 'failed', 'skipped'] as const
export const PIPELINE_REVIEW_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const
export const PIPELINE_LOG_STREAMS = ['stdout', 'stderr', 'system'] as const
export const PIPELINE_SSE_EVENT_KINDS = ['pipeline.run.updated', 'pipeline.log.chunk'] as const
/** Conventional non-zero exit code indicating that a pipeline run intentionally skipped execution. */
export const PIPELINE_SKIP_EXIT_CODE = 78

/** Parse a `<project>:<pipelineId>` pipeline key into its project and pipeline ID segments. */
export function parsePipelineKey(raw: string): { project: string; pipelineId: string } | null {
  const trimmed = raw.trim()
  const colonIdx = trimmed.indexOf(':')
  if (colonIdx <= 0 || colonIdx !== trimmed.lastIndexOf(':') || colonIdx === trimmed.length - 1) return null
  const project = trimmed.slice(0, colonIdx)
  const pipelineId = trimmed.slice(colonIdx + 1)
  if (!project || !pipelineId || /\s/u.test(project) || /\s/u.test(pipelineId)) return null
  if (project.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) return null
  return { project, pipelineId }
}

export type PipelineTriggerType = typeof PIPELINE_TRIGGER_TYPES[number]
export type PipelineRewritePolicy = typeof PIPELINE_REWRITE_POLICIES[number]
export type PipelineReviewKind = typeof PIPELINE_REVIEW_KINDS[number]
export type PipelineNotifyPolicy = typeof PIPELINE_NOTIFY_POLICIES[number]
export type PipelineRunStatus = typeof PIPELINE_RUN_STATUSES[number]
export type PipelineRunPhase = typeof PIPELINE_RUN_PHASES[number]
export type PipelineCommandStatus = typeof PIPELINE_COMMAND_STATUSES[number]
export type PipelineTriggerSource = typeof PIPELINE_TRIGGER_SOURCES[number]
export type PipelineBranchChangeKind = typeof PIPELINE_BRANCH_CHANGE_KINDS[number]
export type PipelineReviewStatus = typeof PIPELINE_REVIEW_STATUSES[number]
export type PipelineReviewSeverity = typeof PIPELINE_REVIEW_SEVERITIES[number]
export type PipelineLogStream = typeof PIPELINE_LOG_STREAMS[number]
export type PipelineSseEventKind = typeof PIPELINE_SSE_EVENT_KINDS[number]

const BARE_COMMIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu
const RESERVED_CHECKOUT_BRANCH_PREFIX = 'wrenyard/'

/**
 * Pure check for a valid local Git branch name (matching `git check-ref-format --branch`
 * rules while rejecting remote-tracking `origin/...` and fully qualified `refs/...` names).
 */
export function isValidLocalBranchName(branch: string): boolean {
  if (!branch || isNonLocalBranch(branch)) return false
  if (branch === 'HEAD' || branch === '@' || branch.startsWith('-')) return false
  if (/[\u0000-\u0020\u007f~^:?*[\\]/u.test(branch)) return false
  if (branch.includes('..') || branch.includes('@{') || branch.includes('//')) return false
  if (branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.')) return false
  return branch.split('/').every(part => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'))
}

/** True when a string looks like a bare 40- or 64-hex Git commit SHA rather than a local branch name. */
export function isBareCommitSha(value: string): boolean {
  return BARE_COMMIT_SHA_RE.test(value)
}

/** True when a string is a valid local branch short name for `checkout.ref` (rejecting bare SHAs). */
export function isValidPipelineCheckoutRef(ref: string): boolean {
  return isValidLocalBranchName(ref) && !isBareCommitSha(ref)
}

/** True when a string is a valid external local branch name for `checkout.branch` (rejecting `wrenyard/`). */
export function isValidPipelineCheckoutBranch(branch: string): boolean {
  return isValidPipelineCheckoutRef(branch) && !branch.startsWith(RESERVED_CHECKOUT_BRANCH_PREFIX)
}

// ─── Declarative Pipeline Config ───────────────────────────────────────

export type PipelineCheckoutConfig =
  | true
  | { ref: string }
  | { branch: string }

export interface PipelineBranchChangeTrigger {
  kind: 'branch_change'
  branch: string
  on_rewrite: PipelineRewritePolicy
}

export interface PipelineScheduleTrigger {
  kind: 'schedule'
  /** Normalized HH:MM local times (1..24), mutually exclusive with `cron`. */
  at?: string[]
  /** Optional weekday filter (mon..sun) paired with `at`. */
  days?: string[]
  /** Normalized 5-field cron expression, mutually exclusive with `at`. */
  cron?: string
}

export interface PipelineManualTrigger {
  kind: 'manual'
}

export type PipelineTrigger =
  | PipelineBranchChangeTrigger
  | PipelineScheduleTrigger
  | PipelineManualTrigger

export interface PipelineConfig {
  /** Project-unique pipeline identifier; must be a portable path segment. */
  id: string
  /** Human-readable display name. */
  name: string
  /** Target device environment name (`envName`) that owns execution. */
  env: string
  /** Whether the pipeline is enabled (default `true`). */
  enabled: boolean
  /** Trigger definition (`branch_change`, `schedule`, or `manual`). */
  trigger: PipelineTrigger
  /** Deduplicated pre-execution review gates (`security`, `privacy`). */
  review: PipelineReviewKind[]
  /** Shell command to execute in the project checkout. */
  command: string
  /** Optional isolated Git worktree checkout configuration (`true`, `{ ref }`, or `{ branch }`). */
  checkout?: PipelineCheckoutConfig
  /** Whether the command runs detached from the daemon lifecycle (default `false`). */
  detached: boolean
  /** Notification policy (`failure`, `always`, or `none`; default `failure`). */
  notify: PipelineNotifyPolicy
  /** Whether a failed or review-blocked run escalates to the root project's Owner Bot (default `false`). */
  escalate_on_failure?: boolean
}

// ─── Pre-execution Review Verdict ──────────────────────────────────────

export interface PipelineReviewFinding {
  kind: PipelineReviewKind
  severity: PipelineReviewSeverity
  summary: string
  file?: string
  line?: number
  rule?: string
}

export interface PipelineReviewVerdict {
  status: PipelineReviewStatus
  checks: PipelineReviewKind[]
  summary: string
  findings: PipelineReviewFinding[]
  reviewedAt: string
  durationMs?: number
  fromSha?: string
  toSha?: string
}

// ─── Run Status & Pipeline Summaries ───────────────────────────────────

export interface PipelineRunSummary {
  runId: string
  project: string
  pipelineId: string
  pipelineName: string
  env: string
  status: PipelineRunStatus
  /** Fine-grained execution sub-phase while active (preserves `PipelineRunStatus`). */
  phase?: PipelineRunPhase
  triggerType: PipelineTriggerType
  triggerSource: PipelineTriggerSource
  triggerReason: string
  branch?: string
  fromSha?: string
  toSha?: string
  branchChangeKind?: PipelineBranchChangeKind
  /** Assigned isolated worktree ID when `checkout` is enabled. */
  worktreeId?: string
  /** Checked-out local branch inside the isolated worktree. */
  checkoutBranch?: string
  /** Base local branch ref used to generate an ephemeral checkout branch. */
  checkoutRef?: string
  /** Exact commit SHA verified for the isolated worktree checkout. */
  checkoutSha?: string
  detached: boolean
  pid?: number
  exitCode?: number | null
  signal?: string | null
  /** Terminal outcome of the command itself, recorded separately from `cleanupError`. */
  commandStatus?: PipelineCommandStatus
  /** Post-command worktree/process cleanup or quarantine error, recorded separately from `commandStatus`. */
  cleanupError?: string
  review?: PipelineReviewVerdict
  createdAt: string
  startedAt?: string
  finishedAt?: string
  durationMs?: number
  error?: string
  logPath?: string
}

export interface PipelineSummary {
  project: string
  config: PipelineConfig
  /** Whether `config.env` matches the current daemon's `envName`. */
  local: boolean
  /** Effective runtime enabled state. */
  enabled: boolean
  /** Active run id while queued, reviewing, or running. */
  activeRunId?: string
  /** True when another branch update arrived while the active run is still executing. */
  pendingCoalesce: boolean
  /** Last observed commit SHA for `branch_change` pipelines. */
  lastSha?: string
  /** Next scheduled run ISO timestamp for `schedule` pipelines. */
  nextRunAt?: string
  /** Most recent run summary, if any. */
  lastRun?: PipelineRunSummary
}

// ─── RPC Method Params & Results (6 pipeline.* methods) ────────────────

export interface PipelineListParams {
  project?: string
  env?: string
  includeDisabled?: boolean
}

export interface PipelineListResult {
  pipelines: PipelineSummary[]
}

export interface PipelineRunsParams {
  project?: string
  pipelineId?: string
  status?: PipelineRunStatus
  limit?: number
  before?: string
}

export interface PipelineRunsResult {
  runs: PipelineRunSummary[]
  hasMore: boolean
}

export interface PipelineTriggerParams {
  project: string
  pipelineId: string
  reason?: string
}

export interface PipelineTriggerResult {
  run: PipelineRunSummary
}

export interface PipelineStopParams {
  runId: string
  project?: string
  pipelineId?: string
}

export interface PipelineStopResult {
  run: PipelineRunSummary
  stopped: boolean
}

export interface PipelineLogsParams {
  runId: string
  project?: string
  pipelineId?: string
  offset?: number
  limit?: number
  tailLines?: number
}

export interface PipelineLogsResult {
  runId: string
  content: string
  offset: number
  nextOffset: number
  truncated: boolean
  eof: boolean
  review?: PipelineReviewVerdict
}

export interface PipelineToggleParams {
  project: string
  pipelineId: string
  enabled: boolean
}

export interface PipelineToggleResult {
  pipeline: PipelineSummary
}

// ─── SSE Event Payloads ────────────────────────────────────────────────

export interface PipelineRunUpdatedEventData {
  workspace?: string
  project: string
  pipelineId: string
  run: PipelineRunSummary
  pendingCoalesce?: boolean
}

export interface PipelineRunUpdatedEvent {
  kind: 'pipeline.run.updated'
  data: PipelineRunUpdatedEventData
  occurredAt: string
}

export interface PipelineLogChunkEventData {
  workspace?: string
  project: string
  pipelineId: string
  runId: string
  stream: PipelineLogStream
  chunk: string
  offset: number
  seq: number
}

export interface PipelineLogChunkEvent {
  kind: 'pipeline.log.chunk'
  data: PipelineLogChunkEventData
  occurredAt: string
}

export type PipelineSseEvent = PipelineRunUpdatedEvent | PipelineLogChunkEvent

// ─── Runtime JSON Schemas ──────────────────────────────────────────────

const nonEmptyStringSchema = { type: 'string', minLength: 1 } as const
const shaSchema = { type: 'string', pattern: '^[0-9a-fA-F]{7,64}$' } as const

const invalidLocalBranchPatterns = [
  { pattern: '^(?:origin/|refs/|HEAD$|@$|-)' },
  { pattern: '^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$' },
  { pattern: '[\\u0000-\\u0020\\u007f~^:?*\\[\\\\]' },
  { pattern: '\\.\\.|@\\{|//|^/|/$|\\.$|\\.lock(?:/|$)|/\\.' },
  { pattern: '^\\.' },
] as const

const checkoutRefNameSchema = {
  type: 'string',
  minLength: 1,
  not: {
    anyOf: [...invalidLocalBranchPatterns],
  },
} as const

const checkoutBranchNameSchema = {
  type: 'string',
  minLength: 1,
  not: {
    anyOf: [
      ...invalidLocalBranchPatterns,
      { pattern: '^wrenyard/' },
    ],
  },
} as const

export const pipelineCheckoutSchema = {
  oneOf: [
    { const: true },
    {
      type: 'object',
      required: ['ref'],
      additionalProperties: false,
      properties: {
        ref: checkoutRefNameSchema,
      },
    },
    {
      type: 'object',
      required: ['branch'],
      additionalProperties: false,
      properties: {
        branch: checkoutBranchNameSchema,
      },
    },
  ],
} as const satisfies JsonSchema

export const pipelineBranchChangeTriggerSchema = {
  type: 'object',
  required: ['kind', 'branch', 'on_rewrite'],
  additionalProperties: false,
  properties: {
    kind: { const: 'branch_change' },
    branch: nonEmptyStringSchema,
    on_rewrite: { type: 'string', enum: PIPELINE_REWRITE_POLICIES },
  },
} as const satisfies JsonSchema

export const pipelineScheduleTriggerSchema = {
  type: 'object',
  required: ['kind'],
  additionalProperties: false,
  oneOf: [
    { required: ['at'] },
    { required: ['cron'] },
  ],
  properties: {
    kind: { const: 'schedule' },
    at: { type: 'array', items: nonEmptyStringSchema, minItems: 1, maxItems: 24 },
    days: { type: 'array', items: nonEmptyStringSchema, minItems: 1, maxItems: 7 },
    cron: nonEmptyStringSchema,
  },
} as const satisfies JsonSchema

export const pipelineManualTriggerSchema = {
  type: 'object',
  required: ['kind'],
  additionalProperties: false,
  properties: {
    kind: { const: 'manual' },
  },
} as const satisfies JsonSchema

export const pipelineTriggerSchema = {
  oneOf: [
    pipelineBranchChangeTriggerSchema,
    pipelineScheduleTriggerSchema,
    pipelineManualTriggerSchema,
  ],
} as const satisfies JsonSchema

export const pipelineConfigSchema = {
  type: 'object',
  required: ['id', 'name', 'env', 'enabled', 'trigger', 'review', 'command', 'detached', 'notify'],
  additionalProperties: false,
  not: {
    required: ['checkout'],
    properties: {
      detached: { const: true },
    },
  },
  properties: {
    id: nonEmptyStringSchema,
    name: nonEmptyStringSchema,
    env: nonEmptyStringSchema,
    enabled: { type: 'boolean' },
    trigger: pipelineTriggerSchema,
    review: {
      type: 'array',
      items: { type: 'string', enum: PIPELINE_REVIEW_KINDS },
      uniqueItems: true,
    },
    command: nonEmptyStringSchema,
    checkout: pipelineCheckoutSchema,
    detached: { type: 'boolean' },
    notify: { type: 'string', enum: PIPELINE_NOTIFY_POLICIES },
    escalate_on_failure: { type: 'boolean' },
  },
} as const satisfies JsonSchema

export const pipelineReviewFindingSchema = {
  type: 'object',
  required: ['kind', 'severity', 'summary'],
  additionalProperties: false,
  properties: {
    kind: { type: 'string', enum: PIPELINE_REVIEW_KINDS },
    severity: { type: 'string', enum: PIPELINE_REVIEW_SEVERITIES },
    summary: nonEmptyStringSchema,
    file: nonEmptyStringSchema,
    line: { type: 'integer', minimum: 1 },
    rule: nonEmptyStringSchema,
  },
} as const satisfies JsonSchema

export const pipelineReviewVerdictSchema = {
  type: 'object',
  required: ['status', 'checks', 'summary', 'findings', 'reviewedAt'],
  additionalProperties: false,
  properties: {
    status: { type: 'string', enum: PIPELINE_REVIEW_STATUSES },
    checks: {
      type: 'array',
      items: { type: 'string', enum: PIPELINE_REVIEW_KINDS },
      uniqueItems: true,
    },
    summary: { type: 'string' },
    findings: { type: 'array', items: pipelineReviewFindingSchema },
    reviewedAt: nonEmptyStringSchema,
    durationMs: { type: 'integer', minimum: 0 },
    fromSha: shaSchema,
    toSha: shaSchema,
  },
} as const satisfies JsonSchema

export const pipelineRunSummarySchema = {
  type: 'object',
  required: [
    'runId',
    'project',
    'pipelineId',
    'pipelineName',
    'env',
    'status',
    'triggerType',
    'triggerSource',
    'triggerReason',
    'detached',
    'createdAt',
  ],
  additionalProperties: false,
  properties: {
    runId: nonEmptyStringSchema,
    project: nonEmptyStringSchema,
    pipelineId: nonEmptyStringSchema,
    pipelineName: nonEmptyStringSchema,
    env: nonEmptyStringSchema,
    status: { type: 'string', enum: PIPELINE_RUN_STATUSES },
    phase: { type: 'string', enum: PIPELINE_RUN_PHASES },
    triggerType: { type: 'string', enum: PIPELINE_TRIGGER_TYPES },
    triggerSource: { type: 'string', enum: PIPELINE_TRIGGER_SOURCES },
    triggerReason: nonEmptyStringSchema,
    branch: nonEmptyStringSchema,
    fromSha: shaSchema,
    toSha: shaSchema,
    branchChangeKind: { type: 'string', enum: PIPELINE_BRANCH_CHANGE_KINDS },
    worktreeId: nonEmptyStringSchema,
    checkoutBranch: nonEmptyStringSchema,
    checkoutRef: nonEmptyStringSchema,
    checkoutSha: shaSchema,
    detached: { type: 'boolean' },
    pid: { type: 'integer', minimum: 1 },
    exitCode: { type: ['integer', 'null'] },
    signal: { type: ['string', 'null'] },
    commandStatus: { type: 'string', enum: PIPELINE_COMMAND_STATUSES },
    cleanupError: { type: 'string' },
    review: pipelineReviewVerdictSchema,
    createdAt: nonEmptyStringSchema,
    startedAt: nonEmptyStringSchema,
    finishedAt: nonEmptyStringSchema,
    durationMs: { type: 'integer', minimum: 0 },
    error: { type: 'string' },
    logPath: nonEmptyStringSchema,
  },
} as const satisfies JsonSchema

export const pipelineSummarySchema = {
  type: 'object',
  required: ['project', 'config', 'local', 'enabled', 'pendingCoalesce'],
  additionalProperties: false,
  properties: {
    project: nonEmptyStringSchema,
    config: pipelineConfigSchema,
    local: { type: 'boolean' },
    enabled: { type: 'boolean' },
    activeRunId: nonEmptyStringSchema,
    pendingCoalesce: { type: 'boolean' },
    lastSha: shaSchema,
    nextRunAt: nonEmptyStringSchema,
    lastRun: pipelineRunSummarySchema,
  },
} as const satisfies JsonSchema

export const pipelineListParamsSchema = {
  description: 'List declarative automation pipelines across projects, with runtime state and latest run summary.',
  type: 'object',
  additionalProperties: false,
  properties: {
    project: nonEmptyStringSchema,
    env: nonEmptyStringSchema,
    includeDisabled: { type: 'boolean' },
  },
} as const satisfies JsonSchema

export const pipelineListResultSchema = {
  description: 'Matching pipelines and their current runtime summaries.',
  type: 'object',
  required: ['pipelines'],
  additionalProperties: false,
  properties: {
    pipelines: { type: 'array', items: pipelineSummarySchema },
  },
} as const satisfies JsonSchema

export const pipelineRunsParamsSchema = {
  description: 'List historical and active pipeline runs, newest first.',
  type: 'object',
  additionalProperties: false,
  properties: {
    project: nonEmptyStringSchema,
    pipelineId: nonEmptyStringSchema,
    status: { type: 'string', enum: PIPELINE_RUN_STATUSES },
    limit: { type: 'integer', minimum: 1, maximum: 200 },
    before: nonEmptyStringSchema,
  },
} as const satisfies JsonSchema

export const pipelineRunsResultSchema = {
  description: 'One page of pipeline run summaries.',
  type: 'object',
  required: ['runs', 'hasMore'],
  additionalProperties: false,
  properties: {
    runs: { type: 'array', items: pipelineRunSummarySchema },
    hasMore: { type: 'boolean' },
  },
} as const satisfies JsonSchema

export const pipelineTriggerParamsSchema = {
  description: 'Manually trigger a configured pipeline run.',
  type: 'object',
  required: ['project', 'pipelineId'],
  additionalProperties: false,
  properties: {
    project: nonEmptyStringSchema,
    pipelineId: nonEmptyStringSchema,
    reason: nonEmptyStringSchema,
  },
} as const satisfies JsonSchema

export const pipelineTriggerResultSchema = {
  description: 'The queued or started pipeline run summary.',
  type: 'object',
  required: ['run'],
  additionalProperties: false,
  properties: {
    run: pipelineRunSummarySchema,
  },
} as const satisfies JsonSchema

export const pipelineStopParamsSchema = {
  description: 'Stop an active pipeline run.',
  type: 'object',
  required: ['runId'],
  additionalProperties: false,
  properties: {
    runId: nonEmptyStringSchema,
    project: nonEmptyStringSchema,
    pipelineId: nonEmptyStringSchema,
  },
} as const satisfies JsonSchema

export const pipelineStopResultSchema = {
  description: 'Stop result and updated run summary.',
  type: 'object',
  required: ['run', 'stopped'],
  additionalProperties: false,
  properties: {
    run: pipelineRunSummarySchema,
    stopped: { type: 'boolean' },
  },
} as const satisfies JsonSchema

export const pipelineLogsParamsSchema = {
  description: 'Read persisted log output for a pipeline run.',
  type: 'object',
  required: ['runId'],
  additionalProperties: false,
  properties: {
    runId: nonEmptyStringSchema,
    project: nonEmptyStringSchema,
    pipelineId: nonEmptyStringSchema,
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 1_048_576 },
    tailLines: { type: 'integer', minimum: 1, maximum: 10_000 },
  },
} as const satisfies JsonSchema

export const pipelineLogsResultSchema = {
  description: 'Log slice, cursor offsets, and optional pre-execution review verdict for a pipeline run.',
  type: 'object',
  required: ['runId', 'content', 'offset', 'nextOffset', 'truncated', 'eof'],
  additionalProperties: false,
  properties: {
    runId: nonEmptyStringSchema,
    content: { type: 'string' },
    offset: { type: 'integer', minimum: 0 },
    nextOffset: { type: 'integer', minimum: 0 },
    truncated: { type: 'boolean' },
    eof: { type: 'boolean' },
    review: pipelineReviewVerdictSchema,
  },
} as const satisfies JsonSchema

export const pipelineToggleParamsSchema = {
  description: 'Enable or disable a pipeline at runtime on the current daemon.',
  type: 'object',
  required: ['project', 'pipelineId', 'enabled'],
  additionalProperties: false,
  properties: {
    project: nonEmptyStringSchema,
    pipelineId: nonEmptyStringSchema,
    enabled: { type: 'boolean' },
  },
} as const satisfies JsonSchema

export const pipelineToggleResultSchema = {
  description: 'Updated pipeline summary after toggling enabled state.',
  type: 'object',
  required: ['pipeline'],
  additionalProperties: false,
  properties: {
    pipeline: pipelineSummarySchema,
  },
} as const satisfies JsonSchema

export const pipelineRunUpdatedEventDataSchema = {
  type: 'object',
  required: ['project', 'pipelineId', 'run'],
  additionalProperties: false,
  properties: {
    workspace: nonEmptyStringSchema,
    project: nonEmptyStringSchema,
    pipelineId: nonEmptyStringSchema,
    run: pipelineRunSummarySchema,
    pendingCoalesce: { type: 'boolean' },
  },
} as const satisfies JsonSchema

export const pipelineRunUpdatedEventSchema = {
  type: 'object',
  required: ['kind', 'data', 'occurredAt'],
  additionalProperties: false,
  properties: {
    kind: { const: 'pipeline.run.updated' },
    data: pipelineRunUpdatedEventDataSchema,
    occurredAt: nonEmptyStringSchema,
  },
} as const satisfies JsonSchema

export const pipelineLogChunkEventDataSchema = {
  type: 'object',
  required: ['project', 'pipelineId', 'runId', 'stream', 'chunk', 'offset', 'seq'],
  additionalProperties: false,
  properties: {
    workspace: nonEmptyStringSchema,
    project: nonEmptyStringSchema,
    pipelineId: nonEmptyStringSchema,
    runId: nonEmptyStringSchema,
    stream: { type: 'string', enum: PIPELINE_LOG_STREAMS },
    chunk: { type: 'string' },
    offset: { type: 'integer', minimum: 0 },
    seq: { type: 'integer', minimum: 0 },
  },
} as const satisfies JsonSchema

export const pipelineLogChunkEventSchema = {
  type: 'object',
  required: ['kind', 'data', 'occurredAt'],
  additionalProperties: false,
  properties: {
    kind: { const: 'pipeline.log.chunk' },
    data: pipelineLogChunkEventDataSchema,
    occurredAt: nonEmptyStringSchema,
  },
} as const satisfies JsonSchema

export const pipelineSseEventSchema = {
  oneOf: [
    pipelineRunUpdatedEventSchema,
    pipelineLogChunkEventSchema,
  ],
} as const satisfies JsonSchema
