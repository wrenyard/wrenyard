/**
 * Neutral Agent Execution Surface contract.
 *
 * Defines domain-agnostic Custom Agent execution specs, handles, outcomes,
 * canonical event types, and driver interfaces with zero business-role coupling.
 */
import type { ReasoningEffort } from '@wrenyard/models'
import type { PlanStep } from '@wrenyard/protocol/common'
import type { UpstreamPause } from '@wrenyard/protocol/workspace'

/** Unified default hard timeout for any agent run (2 hours). */
export const DEFAULT_AGENT_TIMEOUT_MS = 2 * 60 * 60 * 1000

/** Schema version stamped onto persisted canonical `AgentEvent` lines. */
export const AGENT_EVENT_SCHEMA_VERSION = 1 as const

/** All canonical event discriminants emitted by every execution driver. */
export const AGENT_EVENT_TYPES = [
  'run.started',
  'turn.started',
  'text.delta',
  'thinking.delta',
  'tool.started',
  'tool.updated',
  'tool.finished',
  'plan.updated',
  'turn.finished',
  'run.ended',
] as const

export type AgentEventType = (typeof AGENT_EVENT_TYPES)[number]

/** Scheduling priority values aligned with workspace queue priorities. */
export type AgentRunPriority = 'urgent' | 'highest' | 'high' | 'medium' | 'low' | 'lowest'

/** Opaque display and tracking tag attached to a run; drivers must never branch behavior on it. */
export interface AgentRunOwner {
  readonly kind: string
  readonly ref: string
}

/** Structured candidate entry inside a normalized `modelChain`. */
export interface AgentModelCandidate {
  readonly model: string
  readonly provider?: string
  readonly reasoningEffort?: ReasoningEffort
  readonly vision?: boolean
}

/**
 * Normalized model candidate entry: either a canonical model string
 * (`client:<provider/model>[:thinking-level]` or legacy unprefixed id) or a
 * structured candidate object.
 */
export type AgentModelSpec = string | AgentModelCandidate

/** Declarative custom tool description passed from an upper layer into the execution layer. */
export interface AgentToolDefinition {
  readonly name: string
  readonly description?: string
  readonly parameters?: Readonly<Record<string, unknown>>
  /** HTTP tool bridge endpoint owned by the caller. */
  readonly transport?: {
    readonly url: string
    readonly token?: string
  }
  /** Optional in-process handler; execution drivers bridge it privately for child processes. */
  readonly execute?: (
    args: Record<string, unknown>,
    context: { readonly id: string; readonly signal: AbortSignal; readonly acceptsImages: boolean },
  ) => Promise<unknown>
}

/** Declarative skill/instruction snippet loaded into a Custom Agent run. */
export interface AgentSkillDefinition {
  readonly name: string
  readonly description: string
  readonly body: string
}

/** Declarative managed shell gateway binding for a Custom Agent run. */
export interface AgentManagedShellSpec {
  readonly owner: {
    readonly ticketKey?: string
    readonly todoId?: string
  }
  /** When true, the caller already supplies gateway connection details via env (e.g. in tests). */
  readonly externalGateway?: boolean
}

/** Declarative workspace file guard for native file tools. */
export interface AgentNativeFileGuardSpec {
  readonly tools: readonly string[]
  readonly maxReadBytes: number
  readonly transport: {
    readonly url: string
    readonly token?: string
  }
}

/** Declarative tool surface for a Custom Agent run. */
export interface AgentToolsSpec {
  readonly builtinTools?: readonly string[]
  readonly customTools?: readonly AgentToolDefinition[]
  readonly skills?: readonly AgentSkillDefinition[]
  readonly managedShell?: AgentManagedShellSpec
  /** Subset of declared tools initially active at session start (for progressive tool loading). */
  readonly initialActiveTools?: readonly string[]
  /** Name of the custom tool whose `{ tools: string[] }` JSON response activates additional tools. */
  readonly dynamicToolLoader?: string
  /** Optional workspace access guard and output truncation policy for native file tools. */
  readonly nativeFileGuard?: AgentNativeFileGuardSpec
  /** Optional file path where the driver writes JSON context-usage snapshots after each turn. */
  readonly contextUsageFile?: string
  readonly disableDefaultExtensions?: boolean
  readonly disableMcp?: boolean
  readonly disableContextFiles?: boolean
  readonly disableSkills?: boolean
  /** Strip inherited parent tool bridge / shell gateway environment variables before applying `spec.env`. */
  readonly isolateToolEnv?: boolean
}

/** Domain-agnostic concurrency pool and queue scheduling declaration. */
export interface AgentConcurrencySpec {
  readonly pool: 'compute' | 'interactive'
  readonly priority?: AgentRunPriority
  readonly flow?: 'intake' | 'exit'
  /** Optional OS process priority hint. */
  readonly processWork?: 'worker' | 'reviewer' | 'bot'
  /** Optional resource-budget accounting class; defaults to `'worker'` for compute and `'bot'` for interactive. */
  readonly budgetClass?: 'worker' | 'reviewer' | 'bot'
  /** Require a configured resource budget before admitting this run. */
  readonly requireBudget?: boolean
}

/** Engine-agnostic session continuation and storage hints. */
export interface AgentSessionSpec {
  /** Opaque resume handle persisted and returned by the execution layer. */
  readonly handle?: string
  /** Logical directory owned by the caller where a driver may keep its private session state. */
  readonly storageDir?: string
  /** `'nested'` (default) isolates driver state under a driver-private subdirectory; `'direct'` uses `storageDir` directly. */
  readonly storageMode?: 'nested' | 'direct'
  /** Continue the most recent conversation in `storageDir` when no explicit `handle` is provided. */
  readonly continueLatest?: boolean
  /** Start a fresh conversation even when `storageDir` already contains prior history. */
  readonly fresh?: boolean
  /** Set `false` for ephemeral runs that do not need driver-side session persistence. */
  readonly persist?: boolean
  /** Internal recovery mode tracked across interrupted-session retries. */
  readonly repairMode?: 'session' | 'session-truncated'
  readonly canTruncate?: boolean
}

/** Whether run state/artifacts are retained after completion or treated as ephemeral. */
export type AgentRunRetention = 'keep' | 'ephemeral'

/**
 * Opaque scheduling and display metadata.
 * Execution drivers may record these values for registry, scheduling, or UI display,
 * but must never make business-role behavior decisions from them.
 */
export interface AgentRunMeta {
  readonly runId: string
  readonly workspace?: string
  readonly owner?: AgentRunOwner
  readonly priority?: AgentRunPriority
  readonly eventsLog?: string
  readonly resultFilePath?: string
  readonly labels?: Readonly<Record<string, string>>
}

/**
 * Pure Custom Agent run specification.
 * Contains no business `role` field; all behavioral differences are expressed
 * declaratively by the caller via prompts, tools, env, concurrency, and retention.
 */
export interface AgentRunSpec {
  readonly modelChain: readonly AgentModelSpec[]
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
  readonly systemPrompt?: string
  /** Whether `systemPrompt` appends to (`'append'`, default) or replaces (`'replace'`) the driver's default system prompt. */
  readonly systemPromptMode?: 'append' | 'replace'
  readonly prompt: string
  readonly promptFile?: string
  /** Optional file containing the full prompt text for drivers or platforms that cannot inline large prompts on argv. */
  readonly promptFallbackFile?: string
  /** Optional short marker preserved as the inline prompt if the driver spills a large prompt to a temporary file. */
  readonly overflowPromptPrefix?: string
  readonly tools?: AgentToolsSpec
  /** Opaque resume handle persisted and returned by the execution layer. */
  readonly sessionHandle?: string
  /** Structured engine-agnostic session continuation & storage declaration. */
  readonly session?: AgentSessionSpec
  /** Hard execution timeout in milliseconds; defaults to `DEFAULT_AGENT_TIMEOUT_MS` (2 hours). */
  readonly timeoutMs?: number
  readonly concurrency?: AgentConcurrencySpec
  readonly retention?: AgentRunRetention
  /** Retention tags recorded on the run result file when present (e.g. ticket keys). */
  readonly retentionTicketKeys?: readonly string[]
  /** Number of consecutive upstream pauses already observed for this logical turn. */
  readonly upstreamPauses?: number
  readonly cleanupWorktreePath?: string
  readonly streamLive?: boolean
  readonly meta: AgentRunMeta
}

/** Domain-agnostic cancellation reasons. */
export type AgentCancelReason = 'user' | 'shutdown' | 'pause' | 'timeout' | 'system'

/** Terminal status of a settled agent run. */
export type AgentRunStatus = 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'timed_out'

/** Normalized token and cost usage counters reported by a driver when available. */
export interface AgentUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly totalTokens?: number
  readonly costUsd?: number
}

/** Record of an earlier model candidate that failed before producing output. */
export interface AgentFallbackAttempt {
  readonly model: string
  readonly error: string
}

/** Standardized outcome resolved by `AgentRunHandle.result`. */
export interface AgentRunOutcome {
  readonly status: AgentRunStatus
  readonly finalText: string
  readonly sessionHandle?: string
  readonly usage?: AgentUsage
  readonly stopReason?: string
  readonly model: string
  readonly reasoningEffort?: ReasoningEffort
  readonly exitCode: number
  readonly signal?: NodeJS.Signals
  readonly outputStarted: boolean
  readonly timedOut: boolean
  readonly cancelled: boolean
  readonly cancelReason?: AgentCancelReason
  readonly pauseForced?: boolean
  readonly upstreamPause?: UpstreamPause
  readonly error?: string
  readonly fallbackUsed?: boolean
  readonly fallbackAttempts?: readonly AgentFallbackAttempt[]
}

/** Common envelope fields shared by every canonical `AgentEvent`. */
export interface AgentEventBase {
  readonly v?: typeof AGENT_EVENT_SCHEMA_VERSION
  readonly runId: string
  readonly attempt: number
  readonly ts: number
}

export interface AgentRunStartedEvent extends AgentEventBase {
  readonly type: 'run.started'
  readonly model?: string
  readonly driver?: string
  readonly sessionHandle?: string
  readonly pid?: number
  readonly owner?: AgentRunOwner
  /** Domain-agnostic capability flag indicating whether live transcript tails should be tracked. */
  readonly streamLive?: boolean
}

export interface AgentTurnStartedEvent extends AgentEventBase {
  readonly type: 'turn.started'
  readonly turnId?: string
  readonly prompt?: string
}

export interface AgentTextDeltaEvent extends AgentEventBase {
  readonly type: 'text.delta'
  readonly delta: string
  /** Full text snapshot when available (e.g. final block emission). */
  readonly text?: string
  readonly contentIndex?: number
  readonly final?: boolean
}

export interface AgentThinkingDeltaEvent extends AgentEventBase {
  readonly type: 'thinking.delta'
  readonly delta: string
  /** Full thinking snapshot when available. */
  readonly thinking?: string
  readonly contentIndex?: number
  readonly final?: boolean
}

export interface AgentToolStartedEvent extends AgentEventBase {
  readonly type: 'tool.started'
  readonly toolCallId: string
  readonly toolName: string
  readonly args?: Readonly<Record<string, unknown>>
}

export interface AgentToolUpdatedEvent extends AgentEventBase {
  readonly type: 'tool.updated'
  readonly toolCallId: string
  readonly toolName?: string
  readonly status?: string
  readonly args?: Readonly<Record<string, unknown>>
  readonly partialOutput?: string
}

export interface AgentToolFinishedEvent extends AgentEventBase {
  readonly type: 'tool.finished'
  readonly toolCallId: string
  readonly toolName?: string
  readonly args?: Readonly<Record<string, unknown>>
  readonly output?: string
  readonly isError?: boolean
  readonly content?: readonly Readonly<Record<string, unknown>>[]
  readonly details?: Readonly<Record<string, unknown>>
}

export interface AgentPlanUpdatedEvent extends AgentEventBase {
  readonly type: 'plan.updated'
  readonly steps: readonly PlanStep[]
}

export interface AgentTurnFinishedEvent extends AgentEventBase {
  readonly type: 'turn.finished'
  readonly turnId?: string
  readonly finalText?: string
  readonly stopReason?: string
  readonly error?: string
  readonly usage?: AgentUsage
}

export interface AgentRunEndedEvent extends AgentEventBase {
  readonly type: 'run.ended'
  readonly status: AgentRunStatus
  readonly model?: string
  readonly sessionHandle?: string
  readonly finalText?: string
  readonly stopReason?: string
  readonly exitCode?: number
  readonly cancelled?: boolean
  readonly cancelReason?: AgentCancelReason
  readonly timedOut?: boolean
  readonly error?: string
  readonly usage?: AgentUsage
}

/** Canonical event union emitted live and persisted line-by-line in `events.jsonl`. */
export type AgentEvent =
  | AgentRunStartedEvent
  | AgentTurnStartedEvent
  | AgentTextDeltaEvent
  | AgentThinkingDeltaEvent
  | AgentToolStartedEvent
  | AgentToolUpdatedEvent
  | AgentToolFinishedEvent
  | AgentPlanUpdatedEvent
  | AgentTurnFinishedEvent
  | AgentRunEndedEvent

export type AgentEventListener = (event: AgentEvent) => void

/** Live handle returned by `AgentExecutor.run(spec)` and `ExecutionDriver.run(spec)`. */
export interface AgentRunHandle {
  readonly runId: string
  readonly model: string
  readonly pid?: number
  cancel(reason: AgentCancelReason): Promise<void>
  pause?(graceMs: number): void
  subscribe(listener: AgentEventListener): () => void
  readonly result: Promise<AgentRunOutcome>
}

export type AgentExecutorErrorCode =
  | 'pi_binary_missing'
  | 'spawn_failed'
  | 'runtime_closed'
  | 'run_interrupted'
  | 'run_active'
  | 'invalid_spec'
  | 'acp_client_missing'
  | 'acp_auth_required'

export class AgentExecutorError extends Error {
  constructor(readonly code: AgentExecutorErrorCode, message: string, options?: ErrorOptions) {
    super(`${code}: ${message}`, options)
    this.name = 'AgentExecutorError'
  }
}

export interface ExecutionDriverRunOptions {
  readonly signal?: AbortSignal
  readonly onEvent?: AgentEventListener
  readonly beforeSpawn?: () => void | Promise<void>
}

/** Engine-agnostic result of preparing an interrupted session for resumption. */
export interface SessionResumePreparation {
  readonly sessionHandle?: string
  readonly canTruncate: boolean
  readonly notes: readonly string[]
}

/** Engine-agnostic inspection of the latest turn in a persisted session. */
export interface SessionTurnInspection {
  readonly sessionHandle?: string
  readonly promptInjected: boolean
  readonly completed: boolean
  readonly finalText: string
  readonly model?: string
  readonly lastActivityAt?: number
}

export interface PrepareResumeOptions {
  readonly workspace: string
  readonly runId: string
  readonly cwd: string
  readonly sessionHandle?: string
  readonly storageDir?: string
  readonly storageMode?: 'nested' | 'direct'
  readonly truncate?: boolean
  /** Optional persisted result JSON path from the prior run (used when RunRegistry was cleaned up). */
  readonly resultFile?: string
  /** Optional canonical events log path from the prior run (used when RunRegistry was cleaned up). */
  readonly eventsLog?: string
  /** Optional model identifier from the prior run used as a fallback driver hint. */
  readonly model?: string
}

export interface InspectSessionTurnOptions {
  readonly cwd: string
  readonly workspace?: string
  readonly runId?: string
  readonly sessionHandle?: string
  readonly storageDir?: string
  readonly storageMode?: 'nested' | 'direct'
  readonly since?: string
  readonly promptMarker?: string
  readonly eventsLog?: string
  /** Optional persisted result JSON path from the run (used when RunRegistry was cleaned up). */
  readonly resultFile?: string
  /** Optional model identifier from the run used as a fallback driver hint. */
  readonly model?: string
}

/** Internal driver contract implemented by concrete execution backends. */
export interface ExecutionDriver {
  readonly id: string
  canHandle(model: string): boolean
  run(spec: AgentRunSpec, options?: ExecutionDriverRunOptions): Promise<AgentRunHandle>
}

const VALID_EVENT_TYPES = new Set<string>(AGENT_EVENT_TYPES)
const VALID_RUN_STATUSES = new Set<string>(['completed', 'failed', 'cancelled', 'interrupted', 'timed_out'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Resolve the effective hard timeout for a spec, defaulting to 2 hours. */
export function resolveAgentTimeoutMs(spec: Pick<AgentRunSpec, 'timeoutMs'>): number {
  return spec.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS
}

/** Extract the raw model string from an `AgentModelSpec`. */
export function modelSpecString(spec: AgentModelSpec): string {
  return typeof spec === 'string' ? spec : spec.model
}

/**
 * Validate a neutral `AgentRunSpec` at runtime, ensuring required fields are
 * well-formed and rejecting any business `role` property leaked onto the spec.
 */
export function validateAgentRunSpec(spec: AgentRunSpec): void {
  if (!isPlainObject(spec)) throw new Error('AgentRunSpec must be an object')
  if ('role' in spec && (spec as Record<string, unknown>).role !== undefined) {
    throw new Error('AgentRunSpec must not contain a business role field')
  }
  if (!Array.isArray(spec.modelChain) || spec.modelChain.length === 0) {
    throw new Error('AgentRunSpec.modelChain must be a non-empty array')
  }
  for (const entry of spec.modelChain) {
    if (typeof modelSpecString(entry) !== 'string' || !modelSpecString(entry).trim()) {
      throw new Error('AgentRunSpec.modelChain entries must have a non-empty model string')
    }
  }
  if (typeof spec.cwd !== 'string' || !spec.cwd.trim()) {
    throw new Error('AgentRunSpec.cwd is required')
  }
  if (typeof spec.prompt !== 'string' || !spec.prompt.trim()) {
    throw new Error('AgentRunSpec.prompt is required')
  }
  if (!isPlainObject(spec.meta) || typeof spec.meta.runId !== 'string' || !spec.meta.runId.trim()) {
    throw new Error('AgentRunSpec.meta.runId is required')
  }
  if (spec.timeoutMs !== undefined && (!Number.isFinite(spec.timeoutMs) || spec.timeoutMs <= 0)) {
    throw new Error('AgentRunSpec.timeoutMs must be a finite positive number')
  }
}

/** Runtime type guard for canonical `AgentEvent` records. */
export function isAgentEvent(value: unknown): value is AgentEvent {
  if (!isPlainObject(value)) return false
  const type = value.type
  if (typeof type !== 'string' || !VALID_EVENT_TYPES.has(type)) return false
  if (typeof value.runId !== 'string' || !value.runId) return false
  if (typeof value.attempt !== 'number' || !Number.isFinite(value.attempt) || value.attempt < 0) return false
  if (typeof value.ts !== 'number' || !Number.isFinite(value.ts)) return false
  switch (type) {
    case 'text.delta':
    case 'thinking.delta':
      return typeof value.delta === 'string'
    case 'tool.started':
      return typeof value.toolCallId === 'string' && value.toolCallId.length > 0
        && typeof value.toolName === 'string'
    case 'tool.updated':
    case 'tool.finished':
      return typeof value.toolCallId === 'string' && value.toolCallId.length > 0
    case 'plan.updated':
      return Array.isArray(value.steps)
    case 'run.ended':
      return typeof value.status === 'string' && VALID_RUN_STATUSES.has(value.status)
    case 'run.started':
    case 'turn.started':
    case 'turn.finished':
      return true
    default:
      return false
  }
}
