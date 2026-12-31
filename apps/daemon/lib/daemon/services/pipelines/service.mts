import { randomUUID } from 'node:crypto'
import { hostname as osHostname } from 'node:os'
import { resolveWrenyardPipelinesDir } from '@wrenyard/paths'
import type { DaemonBlockingPipelinePhase, DaemonBlockingPipelineRun } from '@wrenyard/protocol/daemon'
import {
  isValidPipelineCheckoutBranch,
  isValidPipelineCheckoutRef,
  PIPELINE_SKIP_EXIT_CODE,
  type PipelineCheckoutConfig,
  type PipelineConfig,
  type PipelineListParams,
  type PipelineListResult,
  type PipelineLogStream,
  type PipelineLogsParams,
  type PipelineLogsResult,
  type PipelineNotifyPolicy,
  type PipelineReviewVerdict,
  type PipelineRunPhase,
  type PipelineRunsParams,
  type PipelineRunsResult,
  type PipelineRunStatus,
  type PipelineRunSummary,
  type PipelineScheduleTrigger,
  type PipelineStopParams,
  type PipelineStopResult,
  type PipelineSummary,
  type PipelineToggleParams,
  type PipelineToggleResult,
  type PipelineTrigger,
  type PipelineTriggerParams,
  type PipelineTriggerResult,
  type PipelineTriggerSource,
} from '@wrenyard/protocol/pipeline'
import type { WrenyardServiceConfig } from '../../../config/types.mts'
import { nativeRealpathAsync, sameResolvedPath } from '../../../config/worktree-roots.mts'
import type { BranchOwnership, CheckoutPlan, WorktreeLease } from '../../../core/project/checkout-plan.mts'
import { expandProjectEnv, mergeEnv, projectEnv } from '../../../core/project/env.mts'
import type { AcquiredPipelineWorktree, WorktreeLeaseCoordinator } from '../../../core/project/lease-coordinator.mts'
import { discoverProjectsAsync, getAncestorChain, resolveHostPath, type ProjectNode } from '../../../core/project/loader.mts'
import { localBranchAsync } from '../../../core/project/local-branch.mts'
import { prepareCheckoutWorktree } from '../../../core/project/worktree-checkout.mts'
import { classifyWorktreeError } from '../../../core/project/worktree-errors.mts'
import { TicketError } from '../../../core/ticket/types.mts'
import { runGit } from '../../../core/vcs/git.mts'
import { getWrenyardEventBus, type WrenyardEventBus } from '../../../events/event-bus.mts'
import { redactDiagnosticText, redactString, type AgentExecutor } from '../../execution/index.mts'
import { sendBarkNotification, type BarkLevel, type BarkLog } from '../bark.mts'
import type { PipelineFailureEscalation } from '../bot-agents/pipeline-failure.mts'
import { nextRunAfter, scheduleSummary } from '../bot-agents/routine-schedule.mts'
import {
  PipelineBranchWatcher,
  type BranchGitRunner,
  type BranchPipelineConfig,
  type BranchPipelineSkipEvent,
  type BranchPipelineTriggerEvent,
  type BranchWatchFn,
  type WatchedBranchPipeline,
} from './branch-watcher.mts'
import { envNamesMatch } from './mesh.mts'
import {
  createPiPipelineReviewRunner,
  type PipelineReviewRunner,
} from './review-gate.mts'
import {
  buildPipelineCommandEnv,
  createDetachedMonitor,
  DETACHED_RESULT_GRACE_MS,
  isProcessAlive,
  launchAttachedCommand,
  launchDetachedCommand,
  launchManagedCommand,
  stopDetachedProcess,
  type DetachedMonitorHandle,
  type ManagedCommandHandle,
  type PipelineLogChunkCallbackPayload,
  type PipelineSpawnFn,
  type WindowsProcessTreeController,
} from './runner.mts'
import {
  isTerminalRunStatus,
  PIPELINE_MAX_LOG_BYTES,
  PIPELINE_RETENTION_MS,
  PipelineLogWriter,
  PipelineStateStore,
  readDetachedRunResult,
  type DetachedRunResult,
} from './store.mts'

export const PIPELINE_BROADCAST_THROTTLE_MS = 200
export const PIPELINE_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000
export const PIPELINE_FAILURE_LOG_TAIL_LINES = 50
export const PIPELINE_FAILURE_LOG_TAIL_MAX_CHARS = 4_000
const MAX_SCHEDULE_TIMER_SLICE_MS = 60_000
const PIPELINE_SHA_RE = /^[0-9a-fA-F]{7,64}$/u
const FULL_COMMIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu
const ATTACHED_RESTART_INTERRUPTED_ERROR = '守护进程重启中断'
const DRAIN_CANCELLED_ERROR = '守护进程重启取消'

export interface ResolvedPipelineCheckoutPlan {
  readonly plan: CheckoutPlan
  readonly branchOwnership: BranchOwnership
  readonly checkoutBranch: string
  readonly checkoutRef?: string
  readonly checkoutSha: string
}

export interface ResolvePipelineCheckoutPlanInput {
  runId: string
  checkoutConfig: PipelineCheckoutConfig
  trigger: PipelineTrigger
  triggerToSha?: string
  defaultBranch?: string
  resolveLocalBranch: (branch: string) => Promise<{ head: string; worktree?: string } | undefined>
}

/**
 * Resolve the immutable `CheckoutPlan` snapshot for an isolated-checkout pipeline run:
 * - `checkout: true`: ephemeral branch `wrenyard/pipeline/<runId>` from project default
 *   branch `D` (`defaultBranch ?? 'main'`), pinning `triggerToSha` only when `trigger` is
 *   `branch_change` on that same default branch `D`.
 * - `checkout: { ref: X }`: ephemeral branch `wrenyard/pipeline/<runId>` from local branch `X`;
 *   for `branch_change` on `X`, pins the event's `toSha`.
 * - `checkout: { branch: X }`: attaches external local branch `X` directly; for `branch_change`
 *   on `X`, rejects with `checkout_changed` if `refs/heads/X` drifted from the event's `toSha`.
 */
export async function resolvePipelineCheckoutPlan(
  input: ResolvePipelineCheckoutPlanInput,
): Promise<ResolvedPipelineCheckoutPlan> {
  const { runId, checkoutConfig, trigger, triggerToSha, defaultBranch, resolveLocalBranch } = input
  const hasFullToSha = Boolean(triggerToSha && FULL_COMMIT_SHA_RE.test(triggerToSha))

  if (typeof checkoutConfig === 'object' && 'branch' in checkoutConfig) {
    const branch = checkoutConfig.branch
    if (!isValidPipelineCheckoutBranch(branch)) {
      throw new TicketError('invalid_branch', `External checkout branch '${branch}' is invalid or uses reserved namespace.`)
    }
    const local = await resolveLocalBranch(branch)
    if (!local) {
      throw new TicketError('branch_not_found', `Local branch '${branch}' does not exist.`)
    }
    if (trigger.kind === 'branch_change' && trigger.branch === branch && hasFullToSha) {
      if (local.head !== triggerToSha) {
        throw new TicketError(
          'checkout_changed',
          `Branch '${branch}' moved from ${triggerToSha!.slice(0, 7)} to ${local.head.slice(0, 7)} before checkout.`,
        )
      }
      return {
        plan: { kind: 'existing', branch, expectedHead: triggerToSha! },
        branchOwnership: 'external',
        checkoutBranch: branch,
        checkoutSha: triggerToSha!,
      }
    }
    return {
      plan: { kind: 'existing', branch, expectedHead: local.head },
      branchOwnership: 'external',
      checkoutBranch: branch,
      checkoutSha: local.head,
    }
  }

  const baseRef = typeof checkoutConfig === 'object' && 'ref' in checkoutConfig
    ? checkoutConfig.ref
    : (defaultBranch ?? 'main')
  if (!isValidPipelineCheckoutRef(baseRef)) {
    throw new TicketError('invalid_branch', `Checkout ref '${baseRef}' is not a valid local branch name.`)
  }

  const ephemeralBranch = `wrenyard/pipeline/${runId}`
  if (trigger.kind === 'branch_change' && trigger.branch === baseRef && hasFullToSha) {
    return {
      plan: { kind: 'generated', branch: ephemeralBranch, baseRef, baseSha: triggerToSha! },
      branchOwnership: 'pipeline_ephemeral',
      checkoutBranch: ephemeralBranch,
      checkoutRef: baseRef,
      checkoutSha: triggerToSha!,
    }
  }

  const local = await resolveLocalBranch(baseRef)
  if (!local) {
    throw new TicketError('branch_not_found', `Local branch '${baseRef}' does not exist.`)
  }
  return {
    plan: { kind: 'generated', branch: ephemeralBranch, baseRef, baseSha: local.head },
    branchOwnership: 'pipeline_ephemeral',
    checkoutBranch: ephemeralBranch,
    checkoutRef: baseRef,
    checkoutSha: local.head,
  }
}

function isAbortOrCancelledError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { name?: unknown; code?: unknown }
  return err.name === 'AbortError' || err.code === 'ABORT_ERR' || err.code === 'cancelled'
}

function formatCheckoutError(error: unknown): string {
  if (error instanceof TicketError) {
    return `${error.code}: ${error.message}`
  }
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    const code = (error as { code: string }).code
    const msg = error instanceof Error ? error.message : String(error)
    return msg.includes(code) ? msg : `${code}: ${msg}`
  }
  return error instanceof Error ? error.message : String(error)
}

export type { PipelineFailureEscalation }
export type PipelineFailureEscalationHandler = (payload: PipelineFailureEscalation) => void | Promise<void>
export type PipelineServiceLog = (level: 'info' | 'warn' | 'error', message: string, meta?: unknown) => void

export interface CommandRunStatusInput {
  exitCode: number | null | undefined
  signal?: string | null
  error?: string
  cancelled?: boolean
}

export type CommandTerminalRunStatus = 'succeeded' | 'skipped' | 'failed' | 'cancelled'

/**
 * Resolve the terminal status of a pipeline command execution from its exit metadata.
 * Cancellation takes precedence; otherwise an unsignaled, error-free exit with code `0`
 * is `succeeded`, `PIPELINE_SKIP_EXIT_CODE` (78) is `skipped`, and all other exits are `failed`.
 */
export function resolveCommandRunStatus(input: CommandRunStatusInput): CommandTerminalRunStatus {
  if (input.cancelled) {
    return 'cancelled'
  }
  if (!input.signal && !input.error) {
    if (input.exitCode === 0) {
      return 'succeeded'
    }
    if (input.exitCode === PIPELINE_SKIP_EXIT_CODE) {
      return 'skipped'
    }
  }
  return 'failed'
}

export interface PipelineServiceOptions {
  workspaceRoot: string
  /** Optional explicit `<stateRoot>/pipelines/<wsHash>` override (useful for tests). */
  stateDir?: string
  /** Returns this daemon's current `envName` (pipelines claim execution when `pipeline.env === currentEnvName()`). */
  currentEnvName: () => string
  /** Returns local hostname for `resolveHostPath` checkout lookup (defaults to `os.hostname`). */
  hostname?: () => string
  /** Live daemon config reader (used for Bark alert settings). */
  readConfig?: () => Pick<WrenyardServiceConfig, 'botAlerts' | 'models'>
  /** Shared AgentExecutor for multi-focus read-only pre-execution reviews. */
  piRuntime?: Pick<AgentExecutor, 'run' | 'interrupt'>
  /** Custom review runner override (in-process mock for unit tests). */
  reviewRunner?: PipelineReviewRunner
  /** Custom async `spawn` override (in-process mock for unit tests). */
  spawnFn?: PipelineSpawnFn
  /** Custom async git runner override (used by branch watcher, review context, and failure escalation). */
  gitRunner?: BranchGitRunner
  /** Custom `fs.watch` override (used by branch watcher). */
  watchFn?: BranchWatchFn
  /** Optional branch watcher debounce override (ms). */
  branchDebounceMs?: number
  /** Custom Bark notification sender override (defaults to `sendBarkNotification`). */
  sendBark?: typeof sendBarkNotification
  /** Shared Wrenyard EventBus (defaults to `getWrenyardEventBus()`). */
  eventBus?: WrenyardEventBus
  /** Base process environment provider (defaults to `() => process.env`). */
  baseEnv?: () => NodeJS.ProcessEnv
  /** Project discovery override (defaults to `discoverProjectsAsync`). */
  discoverProjects?: (workspaceRoot: string) => Promise<Map<string, ProjectNode>>
  /** Project env resolver override (defaults to `projectEnv`). */
  resolveProjectEnv?: (workspaceRoot: string, projectId: string, checkoutPath: string) => Promise<Record<string, string>>
  /** Process liveness checker override (defaults to `isProcessAlive`). */
  isProcessAlive?: (pid: number) => boolean
  /** Detached process group terminator override (defaults to `stopDetachedProcess`). */
  stopDetachedProcess?: (pid: number) => Promise<boolean>
  /** Shared worktree lease coordinator injected by Daemon. */
  leaseCoordinator?: WorktreeLeaseCoordinator
  /** Optional worktree preparation hook override (defaults to `prepareCheckoutWorktree`). */
  prepareWorktree?: typeof prepareCheckoutWorktree
  /** Optional local branch resolver override (defaults to `localBranchAsync`). */
  resolveLocalBranch?: (
    checkoutPath: string,
    branch: string,
    signal?: AbortSignal,
  ) => Promise<{ head: string; worktree?: string } | undefined>
  /** Optional pre-spawn HEAD/branch verifier override for isolated worktrees. */
  verifyWorktreeHead?: (
    worktreePath: string,
    mainCheckoutPath: string,
    plan: CheckoutPlan,
    signal?: AbortSignal,
  ) => Promise<{ branch: string; head: string }>
  /** Optional Git repository identity resolver override (`--git-common-dir` canonical path). */
  resolveRepoIdentity?: (
    checkoutPath: string,
    signal?: AbortSignal,
  ) => Promise<string | undefined>
  /** Optional platform override for managed process tree & env tests. */
  managedProcessPlatform?: NodeJS.Platform
  /** Optional POSIX process group liveness checker for managed process trees. */
  isProcessGroupAlive?: (pgid: number) => boolean
  /** Optional POSIX process group signaller for managed process trees. */
  signalProcessGroup?: (pgid: number, signal: NodeJS.Signals) => boolean
  /** Optional Windows process tree container controller for managed process trees. */
  windowsContainerController?: WindowsProcessTreeController
  /** Optional grace timeout (ms) before SIGKILL on managed process tree stop/cleanup. */
  managedStopGraceMs?: number
  /** Optional poll interval (ms) when confirming managed process tree exit. */
  managedExitConfirmPollMs?: number
  /** Optional post-SIGKILL exit confirmation timeout (ms) for managed process trees. */
  managedExitConfirmTimeoutMs?: number
  /** Admission gate; when returning false, scheduled/branch triggers are suppressed. */
  canRun?: () => boolean
  /** Clock provider (defaults to `() => new Date()`). */
  now?: () => Date
  /** EventBus broadcast batch throttle window (defaults to 200ms). */
  broadcastThrottleMs?: number
  /** Per-run max log file bytes before truncation marker (defaults to 20 MB). */
  maxLogBytes?: number
  /** Retention window for terminal runs and log/result files (defaults to 7 days). */
  retentionMs?: number
  /** Periodic retention cleanup interval (defaults to 6 hours). */
  cleanupIntervalMs?: number
  /** Poll interval for observing live detached runs (defaults to 200ms). */
  detachedPollMs?: number
  /** Bounded grace duration (ms) to wait for `<runId>.result.json` after a detached PID exits (defaults to 2000ms). */
  detachedResultGraceMs?: number
  /** Optional failure escalation callback invoked when an `escalate_on_failure: true` run ends in `failed` or `blocked`. */
  onFailureEscalation?: PipelineFailureEscalationHandler
  log?: PipelineServiceLog
}

interface DiscoveredPipeline {
  key: string
  project: string
  config: PipelineConfig
  local: boolean
  checkoutPath: string | null
  defaultBranch?: string
  declaredEnvTemplate?: Record<string, string>
}

type FixedCheckoutSnapshot =
  | {
      readonly ok: true
      readonly resolvedPlan: ResolvedPipelineCheckoutPlan
      readonly checkoutPath: string
      readonly repoRealpath: string
      readonly repoCommonDir?: string
    }
  | {
      readonly ok: false
      readonly error: unknown
    }

interface ActiveRunEntry {
  runId: string
  pipelineKey: string
  project: string
  pipelineId: string
  detached: boolean
  isolatedCheckout: boolean
  queued: boolean
  spawned: boolean
  phase?: PipelineRunPhase
  blockingPhase: DaemonBlockingPipelinePhase
  startedAtMs: number
  abortController: AbortController
  cancelledByUser: boolean
  cancelledByDrain: boolean
  monitor?: DetachedMonitorHandle
  stopCommand?: () => Promise<void>
  promise: Promise<void>
  resolveQueued?: () => void
}

interface QueuedProjectRun {
  def: DiscoveredPipeline
  initialRun: PipelineRunSummary
  active: ActiveRunEntry
  fixedCheckout?: FixedCheckoutSnapshot
}

interface PendingLogBuffer {
  project: string
  pipelineId: string
  segments: Array<{ stream: PipelineLogStream; chunk: string; offset: number }>
}

interface PendingRunUpdate {
  project: string
  pipelineId: string
  run: PipelineRunSummary
  pendingCoalesce?: boolean
}

function pipelineKey(project: string, pipelineId: string): string {
  return `${project}\0${pipelineId}`
}

function scheduleKey(trigger: PipelineScheduleTrigger): string {
  return JSON.stringify({
    at: trigger.at ?? null,
    days: trigger.days ?? null,
    cron: trigger.cron ?? null,
  })
}

function formatDurationLabel(durationMs: number | undefined): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return '0s'
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`
  const seconds = Math.round(durationMs / 1_000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const remSeconds = seconds % 60
  return remSeconds > 0 ? `${minutes}m${remSeconds}s` : `${minutes}m`
}

function sanitizeBarkText(value: string, maxLen: number, fallback: string): string {
  const singleLine = value.replace(/[\r\n]+/gu, ' ').trim()
  const redacted = redactDiagnosticText(singleLine)
  const bounded = redactString(redacted, maxLen).trim()
  return bounded || fallback
}

function redactReviewVerdict(verdict: PipelineReviewVerdict | undefined): PipelineReviewVerdict | undefined {
  if (!verdict) return undefined
  return {
    ...verdict,
    summary: redactString(redactDiagnosticText(verdict.summary), 1_000),
    findings: verdict.findings.map(finding => ({
      ...finding,
      summary: redactString(redactDiagnosticText(finding.summary), 500),
    })),
  }
}

/**
 * Daemon-embedded 100% async local automation pipeline scheduling and execution engine.
 *
 * - Claims only pipelines where `pipeline.env === currentEnvName()`.
 * - Supports `branch_change` (via `PipelineBranchWatcher`), `schedule` (via `nextRunAfter`),
 *   and `manual` triggers without ever acquiring `board.lock` or any IPC lock.
 * - Serializes execution per project (FIFO `queued` backlog) while allowing independent
 *   projects to execute concurrently and keeping per-pipeline deduplication.
 * - Enforces pre-execution `security`/`privacy` read-only review gates.
 * - Executes `command` in-place inside the project checkout (`resolveHostPath`) with `projectEnv`.
 * - Streams logs asynchronously to `<stateDir>/runs/<runId>.log` (20 MB cap + truncation marker),
 *   broadcasts logs & run updates via `EventBus` with 200ms batch throttling, and cleans up
 *   records/files older than 7 days.
 * - Launches `detached: true` pipelines in independent process groups (`detached: true` + `unref()`),
 *   never blocking Daemon `drain`, and reconciles unsettled detached runs on next Daemon startup.
 * - Sends redacted Bark notifications via `sendBarkNotification` per `notify` policy.
 */
export class PipelineService {
  readonly workspaceRoot: string
  readonly store: PipelineStateStore

  private readonly currentEnvName: () => string
  private readonly hostname: () => string
  private readonly readConfig?: () => Pick<WrenyardServiceConfig, 'botAlerts' | 'models'>
  private readonly reviewRunner?: PipelineReviewRunner
  private readonly spawnFn?: PipelineSpawnFn
  private readonly gitRunner?: BranchGitRunner
  private readonly watchFn?: BranchWatchFn
  private readonly branchDebounceMs?: number
  private readonly sendBark: typeof sendBarkNotification
  private readonly eventBus: WrenyardEventBus
  private readonly baseEnv: () => NodeJS.ProcessEnv
  private readonly discoverProjects: (workspaceRoot: string) => Promise<Map<string, ProjectNode>>
  private readonly resolveProjectEnv?: (workspaceRoot: string, projectId: string, checkoutPath: string) => Promise<Record<string, string>>
  private readonly checkProcessAlive: (pid: number) => boolean
  private readonly terminateDetachedProcess: (pid: number) => Promise<boolean>
  private readonly leaseCoordinator?: WorktreeLeaseCoordinator
  private readonly prepareWorktree: typeof prepareCheckoutWorktree
  private readonly resolveLocalBranch: (
    checkoutPath: string,
    branch: string,
    signal?: AbortSignal,
  ) => Promise<{ head: string; worktree?: string } | undefined>
  private readonly verifyWorktreeHeadFn?: (
    worktreePath: string,
    mainCheckoutPath: string,
    plan: CheckoutPlan,
    signal?: AbortSignal,
  ) => Promise<{ branch: string; head: string }>
  private readonly resolveRepoIdentityFn?: (
    checkoutPath: string,
    signal?: AbortSignal,
  ) => Promise<string | undefined>
  private readonly managedProcessPlatform?: NodeJS.Platform
  private readonly isProcessGroupAlive?: (pgid: number) => boolean
  private readonly signalProcessGroup?: (pgid: number, signal: NodeJS.Signals) => boolean
  private readonly windowsContainerController?: WindowsProcessTreeController
  private readonly managedStopGraceMs?: number
  private readonly managedExitConfirmPollMs?: number
  private readonly managedExitConfirmTimeoutMs?: number
  private readonly canRun: () => boolean
  private readonly now: () => Date
  private readonly broadcastThrottleMs: number
  private readonly maxLogBytes: number
  private readonly retentionMs: number
  private readonly cleanupIntervalMs: number
  private readonly detachedPollMs: number
  private readonly detachedResultGraceMs: number
  private readonly onFailureEscalation?: PipelineFailureEscalationHandler
  private readonly log: PipelineServiceLog

  private readonly definitions = new Map<string, DiscoveredPipeline>()
  private readonly scheduleNextRun = new Map<string, { specKey: string; nextRunAt: Date }>()
  private readonly activeRuns = new Map<string, ActiveRunEntry>()
  private readonly activeRunByPipeline = new Map<string, string>()
  private readonly runningRunsByProject = new Map<string, Set<string>>()
  private readonly projectQueues = new Map<string, QueuedProjectRun[]>()

  private readonly pendingLogs = new Map<string, PendingLogBuffer>()
  private readonly logSeqByRun = new Map<string, number>()
  private readonly pendingRunUpdates = new Map<string, PendingRunUpdate>()
  private broadcastTimer: ReturnType<typeof setTimeout> | undefined
  private broadcastChain: Promise<void> = Promise.resolve()

  private branchWatcher: PipelineBranchWatcher | undefined
  private scheduleTimer: ReturnType<typeof setTimeout> | undefined
  private cleanupTimer: ReturnType<typeof setInterval> | undefined

  private started = false
  private stopped = false
  private schedulingStopped = false
  private reloadChain: Promise<void> = Promise.resolve()
  private cleanupChain: Promise<void> = Promise.resolve()

  constructor(options: PipelineServiceOptions) {
    this.workspaceRoot = options.workspaceRoot
    this.maxLogBytes = options.maxLogBytes ?? PIPELINE_MAX_LOG_BYTES
    this.retentionMs = options.retentionMs ?? PIPELINE_RETENTION_MS
    this.log = options.log ?? (() => {})
    const stateDir = options.stateDir ?? resolveWrenyardPipelinesDir(options.workspaceRoot)
    this.store = new PipelineStateStore(stateDir, {
      maxLogBytes: this.maxLogBytes,
      retentionMs: this.retentionMs,
      log: this.log,
    })

    this.currentEnvName = options.currentEnvName
    this.hostname = options.hostname ?? osHostname
    this.readConfig = options.readConfig
    this.now = options.now ?? (() => new Date())
    this.gitRunner = options.gitRunner
    this.reviewRunner = options.reviewRunner ?? (
      options.piRuntime
        ? createPiPipelineReviewRunner({
          piRuntime: options.piRuntime,
          readConfig: options.readConfig,
          gitRunner: options.gitRunner,
          now: this.now,
        })
        : undefined
    )
    this.spawnFn = options.spawnFn
    this.watchFn = options.watchFn
    this.branchDebounceMs = options.branchDebounceMs
    this.sendBark = options.sendBark ?? sendBarkNotification
    this.eventBus = options.eventBus ?? getWrenyardEventBus()
    this.baseEnv = options.baseEnv ?? (() => process.env)
    this.discoverProjects = options.discoverProjects ?? ((root) => discoverProjectsAsync(root))
    this.resolveProjectEnv = options.resolveProjectEnv
    this.checkProcessAlive = options.isProcessAlive ?? isProcessAlive
    this.terminateDetachedProcess = options.stopDetachedProcess ?? stopDetachedProcess
    this.leaseCoordinator = options.leaseCoordinator
    this.prepareWorktree = options.prepareWorktree ?? prepareCheckoutWorktree
    this.resolveLocalBranch = options.resolveLocalBranch ?? localBranchAsync
    this.verifyWorktreeHeadFn = options.verifyWorktreeHead
    this.resolveRepoIdentityFn = options.resolveRepoIdentity
    this.managedProcessPlatform = options.managedProcessPlatform
    this.isProcessGroupAlive = options.isProcessGroupAlive
    this.signalProcessGroup = options.signalProcessGroup
    this.windowsContainerController = options.windowsContainerController
    this.managedStopGraceMs = options.managedStopGraceMs
    this.managedExitConfirmPollMs = options.managedExitConfirmPollMs
    this.managedExitConfirmTimeoutMs = options.managedExitConfirmTimeoutMs
    const userCanRun = options.canRun ?? (() => true)
    this.canRun = () => userCanRun() && (this.leaseCoordinator ? this.leaseCoordinator.isRecoveryComplete() : true)
    this.broadcastThrottleMs = options.broadcastThrottleMs ?? PIPELINE_BROADCAST_THROTTLE_MS
    this.cleanupIntervalMs = options.cleanupIntervalMs ?? PIPELINE_CLEANUP_INTERVAL_MS
    this.detachedPollMs = options.detachedPollMs ?? 200
    this.detachedResultGraceMs = options.detachedResultGraceMs ?? DETACHED_RESULT_GRACE_MS
    this.onFailureEscalation = options.onFailureEscalation
  }

  /**
   * Load persisted state, reconcile unsettled runs from a previous daemon
   * (settling orphaned attached runs and re-attaching/settling detached runs),
   * clean up expired (>7d) records/logs, start local branch watcher and schedule timers.
   */
  async start(): Promise<void> {
    if (this.started || this.stopped) return
    this.started = true

    await this.store.load()
    await this.loadDefinitions()
    await this.reconcileUnsettledAttachedRuns()
    await this.reconcileUnsettledDetachedRuns()
    await this.runRetentionCleanup().catch((error) => {
      this.log('warn', 'initial pipeline retention cleanup failed', error)
    })

    if (this.stopped) return

    this.branchWatcher = new PipelineBranchWatcher(this.buildBranchTargets(), {
      workspace: this.workspaceRoot,
      eventBus: this.eventBus,
      gitRunner: this.gitRunner,
      watchFn: this.watchFn,
      debounceMs: this.branchDebounceMs,
      onTrigger: (event) => this.handleBranchTrigger(event),
      onSkip: (event) => this.handleBranchSkip(event),
      onLastShaChanged: (update) => {
        this.store.setLastSha(update.project, update.pipelineId, update.lastSha, this.now().toISOString())
        return this.store.schedulePersist()
      },
      onError: (error) => this.log('warn', 'pipeline branch watcher error', error),
    })

    if (!this.schedulingStopped) {
      await this.branchWatcher.start()
      this.syncSchedules()
      this.armCleanupTimer()
    }
  }

  /** Hot-reload `.wyproj` pipeline definitions (hooked into `watchProjectDefinitions`). */
  reload(): Promise<void> {
    const next = this.reloadChain.catch(() => {}).then(async () => {
      if (this.stopped) return
      await this.loadDefinitions()
      if (!this.started || this.stopped) return
      if (!this.schedulingStopped) {
        await this.branchWatcher?.reload(this.buildBranchTargets())
        this.syncSchedules()
      }
    })
    this.reloadChain = next
    return next
  }

  /**
   * Stop accepting new scheduled or branch-triggered runs immediately (called on
   * Daemon `requestShutdown` before `drain()`), without killing already-running work.
   */
  stopScheduling(): void {
    if (this.schedulingStopped) return
    this.schedulingStopped = true
    this.branchWatcher?.stop()
    this.branchWatcher = undefined
    if (this.scheduleTimer !== undefined) {
      clearTimeout(this.scheduleTimer)
      this.scheduleTimer = undefined
    }
    if (this.cleanupTimer !== undefined) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = undefined
    }
  }

  /**
   * Begin graceful shutdown drain:
   * - Stops all new trigger intake (`stopScheduling()`).
   * - Immediately cancels `project_queue` (including queued `detached: true` runs),
   *   `waiting_worktree`, `preparing`, `reviewing`, and any other run that has NOT yet
   *   spawned its command process.
   * - Preserves already-spawned `detached: true` runs and already-spawned isolated-checkout
   *   CI runs so they can finish naturally and release their worktree leases cleanly unless
   *   `force` is true.
   */
  beginDrain(reason = DRAIN_CANCELLED_ERROR, force = false): void {
    this.stopScheduling()
    this.leaseCoordinator?.cancelAllWaiters(reason)
    for (const active of [...this.activeRuns.values()]) {
      if (active.queued) {
        active.cancelledByDrain = true
        void this.cancelQueuedRun(active, this.store.getRun(active.runId), reason).catch(() => {})
        continue
      }
      if (active.detached && active.spawned) continue
      if (!active.spawned || force) {
        active.cancelledByDrain = true
        active.abortController.abort()
      }
    }
  }

  /**
   * True when at least one non-detached (`detached: false`) pipeline run is active.
   * Detached runs intentionally do NOT count here so they never block Daemon `drain`.
   */
  hasActiveAttachedRuns(): boolean {
    for (const active of this.activeRuns.values()) {
      if (!active.detached) return true
    }
    return false
  }

  /**
   * True when at least one already-spawned isolated-checkout pipeline run is
   * active (running command or releasing its worktree) and therefore exempt from
   * the 20-second `SHUTDOWN_DRAIN_TIMEOUT_MS` automatic force-kill.
   */
  hasActiveDrainExemptRuns(): boolean {
    for (const active of this.activeRuns.values()) {
      if (!active.detached && active.isolatedCheckout && active.spawned) return true
    }
    return false
  }

  /**
   * True when any non-detached pipeline run is active that is NOT exempt from
   * the 20-second shutdown drain timeout (e.g. non-checkout attached runs or
   * pre-spawn runs still cancelling).
   */
  hasNonExemptActiveAttachedRuns(): boolean {
    for (const active of this.activeRuns.values()) {
      if (!active.detached && !(active.isolatedCheckout && active.spawned)) return true
    }
    return false
  }

  /**
   * Stop only non-exempt active attached runs (used when non-exempt work hits
   * the 20s drain timeout while an isolated-checkout CI run is still completing).
   */
  async stopNonExemptRuns(): Promise<void> {
    const tasks: Promise<void>[] = []
    for (const active of [...this.activeRuns.values()]) {
      if (active.detached || (active.isolatedCheckout && active.spawned)) continue
      if (active.queued) {
        active.cancelledByDrain = true
        tasks.push(this.cancelQueuedRun(active, this.store.getRun(active.runId), DRAIN_CANCELLED_ERROR).then(() => {}, () => {}))
        continue
      }
      active.cancelledByDrain = true
      active.abortController.abort()
      if (active.stopCommand) {
        tasks.push(active.stopCommand().catch(() => {}))
      }
      tasks.push(active.promise.catch(() => {}))
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks)
    }
  }

  /**
   * Snapshot of active non-detached pipeline runs currently blocking shutdown/restart,
   * exposed in `daemon.status` with `runId`, `phase`, and elapsed `durationMs`.
   */
  blockingShutdownRuns(): DaemonBlockingPipelineRun[] {
    const nowMs = this.now().getTime()
    const blockers: Array<{ startedAtMs: number; entry: DaemonBlockingPipelineRun }> = []
    for (const active of this.activeRuns.values()) {
      if (active.detached) continue
      blockers.push({
        startedAtMs: active.startedAtMs,
        entry: {
          runId: active.runId,
          project: active.project,
          pipelineId: active.pipelineId,
          phase: active.blockingPhase,
          durationMs: Math.max(0, Math.round(nowMs - active.startedAtMs)),
          checkout: active.isolatedCheckout,
          drainExempt: active.isolatedCheckout && active.spawned,
        },
      })
    }
    blockers.sort((a, b) => a.startedAtMs - b.startedAtMs || a.entry.runId.localeCompare(b.entry.runId))
    return blockers.map(item => item.entry)
  }

  /**
   * Shut down the service cleanly: stops scheduling, terminates active attached runs,
   * detaches monitors for `detached: true` runs WITHOUT killing their process groups,
   * flushes broadcasts and persists state.
   */
  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    this.stopScheduling()

    const queuedCancels: Promise<void>[] = []
    const attachedStops: Promise<void>[] = []
    for (const active of [...this.activeRuns.values()]) {
      if (active.queued) {
        queuedCancels.push(
          this.cancelQueuedRun(active, this.store.getRun(active.runId)).then(() => {}, () => {}),
        )
      } else if (active.detached) {
        // Leave detached process group alive across daemon restart; stop observing only.
        active.monitor?.detach()
      } else {
        active.abortController.abort()
        if (active.stopCommand) {
          attachedStops.push(active.stopCommand().catch(() => {}))
        }
        attachedStops.push(active.promise.catch(() => {}))
      }
    }

    if (queuedCancels.length > 0 || attachedStops.length > 0) {
      await Promise.allSettled([...queuedCancels, ...attachedStops])
    }

    await this.flushBroadcasts()
    await this.store.flush()
  }

  /** Flush pending state writes, in-flight cleanups, and buffered EventBus broadcasts. */
  async flush(): Promise<void> {
    await this.branchWatcher?.flushChecks()
    await this.cleanupChain
    await this.flushBroadcasts()
    await this.store.flush()
  }

  /** Await all currently tracked active runs (primarily for deterministic tests). */
  async waitForActiveRuns(): Promise<void> {
    while (this.activeRuns.size > 0) {
      const pending = [...this.activeRuns.values()].map(entry => entry.promise)
      await Promise.allSettled(pending)
    }
    await this.cleanupChain
    await this.flushBroadcasts()
    await this.store.flush()
  }

  /** Run 7-day retention cleanup asynchronously, preserving any run referenced by an unrecovered worktree lease. */
  runRetentionCleanup(): Promise<{ removedRunIds: string[]; removedFiles: string[] }> {
    const task = (async () => {
      const protectedRunIds = await this.leaseCoordinator?.protectedPipelineRunIds()
      return this.store.cleanupExpired(this.now().getTime(), this.retentionMs, protectedRunIds ? { protectedRunIds } : undefined)
    })()
    this.cleanupChain = this.cleanupChain.catch(() => {}).then(() => task.then(() => undefined, () => undefined))
    return task
  }

  // ─── Query & Control Surface (matches 6 pipeline.* protocol methods) ───

  getCurrentEnvName(): string {
    return this.currentEnvName()
  }

  getPipelineDefinition(
    project: string,
    pipelineId: string,
  ): { project: string; config: PipelineConfig; local: boolean } | undefined {
    const def = this.definitions.get(pipelineKey(project, pipelineId))
    if (!def) return undefined
    return {
      project: def.project,
      config: structuredClone(def.config),
      local: def.local,
    }
  }

  getRun(runId: string): PipelineRunSummary | undefined {
    return this.store.getRun(runId)
  }

  hasRun(runId: string): boolean {
    return this.store.getRun(runId) !== undefined
  }

  list(params: PipelineListParams = {}): PipelineListResult {
    const includeDisabled = params.includeDisabled ?? true
    const summaries: PipelineSummary[] = []

    for (const def of this.definitions.values()) {
      if (params.project !== undefined && def.project !== params.project) continue
      if (params.env !== undefined && !envNamesMatch(def.config.env, params.env)) continue
      const enabled = this.effectiveEnabled(def)
      if (!includeDisabled && !enabled) continue
      summaries.push(this.buildSummary(def))
    }

    summaries.sort((a, b) => a.project.localeCompare(b.project) || a.config.id.localeCompare(b.config.id))
    return { pipelines: summaries }
  }

  runs(params: PipelineRunsParams = {}): PipelineRunsResult {
    return this.store.listRuns(params)
  }

  logs(params: PipelineLogsParams): Promise<PipelineLogsResult> {
    return this.store.readLogs(params)
  }

  async trigger(params: PipelineTriggerParams): Promise<PipelineTriggerResult> {
    if (this.leaseCoordinator && !this.leaseCoordinator.isRecoveryComplete()) {
      throw new Error('守护进程工作区恢复屏障尚未完成，暂不允许触发流水线')
    }
    if (this.stopped || this.schedulingStopped || !this.canRun()) {
      throw new Error('守护进程正在关闭或切换工作区，暂不允许触发新流水线')
    }
    const def = this.definitions.get(pipelineKey(params.project, params.pipelineId))
    if (!def) {
      throw new Error(`未找到流水线 "${params.project}/${params.pipelineId}"`)
    }
    if (!def.local) {
      throw new Error(`流水线 "${params.project}/${params.pipelineId}" 归属设备 "${def.config.env}"，当前设备 "${this.currentEnvName()}" 无权执行`)
    }
    const existingRunId = this.activeRunByPipeline.get(def.key)
    if (existingRunId) {
      throw new Error(`流水线 "${params.project}/${params.pipelineId}" 正在执行中 (${existingRunId})`)
    }

    const { run } = await this.launchPipelineRun(def, {
      triggerSource: 'manual',
      triggerReason: params.reason?.trim() || '手动触发',
    })
    return { run }
  }

  async stopRun(params: PipelineStopParams): Promise<PipelineStopResult> {
    const stored = this.store.getRun(params.runId)
    if (!stored) {
      throw new Error(`未找到流水线运行记录 "${params.runId}"`)
    }
    if (params.project !== undefined && stored.project !== params.project) {
      throw new Error(`运行记录 "${params.runId}" 不属于项目 "${params.project}"`)
    }
    if (params.pipelineId !== undefined && stored.pipelineId !== params.pipelineId) {
      throw new Error(`运行记录 "${params.runId}" 不属于流水线 "${params.pipelineId}"`)
    }

    const active = this.activeRuns.get(params.runId)
    if (!active) {
      if (!isTerminalRunStatus(stored.status) && stored.detached && stored.pid) {
        const stopped = await this.terminateDetachedProcess(stored.pid)
        if (stopped) {
          const finishedAt = this.now().toISOString()
          const updated: PipelineRunSummary = {
            ...stored,
            status: 'cancelled',
            finishedAt,
            durationMs: this.computeDurationMs(stored.startedAt ?? stored.createdAt, finishedAt),
          }
          delete updated.phase
          this.store.upsertRun(updated)
          await this.store.schedulePersist()
          this.enqueueRunUpdate(updated)
          await this.flushBroadcasts()
          return { run: updated, stopped: true }
        }
      }
      return { run: stored, stopped: false }
    }

    if (active.queued) {
      const updated = await this.cancelQueuedRun(active, stored)
      return { run: updated ?? stored, stopped: true }
    }

    active.cancelledByUser = true
    active.abortController.abort()
    if (active.detached) {
      const pid = this.store.getRun(params.runId)?.pid
      if (pid) {
        await this.terminateDetachedProcess(pid)
      }
      active.monitor?.detach()
      const current = this.store.getRun(params.runId) ?? stored
      if (!isTerminalRunStatus(current.status)) {
        const finishedAt = this.now().toISOString()
        const updated: PipelineRunSummary = {
          ...current,
          status: 'cancelled',
          finishedAt,
          durationMs: this.computeDurationMs(current.startedAt ?? current.createdAt, finishedAt),
        }
        delete updated.phase
        this.store.upsertRun(updated)
        await this.store.schedulePersist()
        this.enqueueRunUpdate(updated)
        await this.flushBroadcasts()
      }
      this.clearActiveRun(active)
    } else {
      if (active.stopCommand) {
        await active.stopCommand()
      }
      await active.promise.catch(() => {})
    }

    const finalRun = this.store.getRun(params.runId) ?? stored
    return { run: finalRun, stopped: true }
  }

  async toggle(params: PipelineToggleParams): Promise<PipelineToggleResult> {
    const def = this.definitions.get(pipelineKey(params.project, params.pipelineId))
    if (!def) {
      throw new Error(`未找到流水线 "${params.project}/${params.pipelineId}"`)
    }
    this.store.setEnabledOverride(params.project, params.pipelineId, params.enabled, this.now().toISOString())
    await this.store.schedulePersist()

    if (this.started && !this.stopped && !this.schedulingStopped) {
      await this.branchWatcher?.reload(this.buildBranchTargets())
      this.syncSchedules()
    }

    return { pipeline: this.buildSummary(def) }
  }

  // ─── Internal Discovery, Scheduling & Reconciliation ──────────────────

  private async loadDefinitions(): Promise<void> {
    const projects = await this.discoverProjects(this.workspaceRoot)
    const envName = this.currentEnvName()
    const host = this.hostname()

    this.definitions.clear()
    for (const [projectId, projectNode] of projects.entries()) {
      const pipelines = projectNode.config.automation?.pipelines
      if (!pipelines?.length) continue
      const checkoutPath = resolveHostPath(projectNode.config.hosts, host)
      const defaultBranch = projectNode.config.git?.default_branch
      const mergedEnv = getAncestorChain(projectNode).reduce<NodeJS.ProcessEnv>(
        (env, node) => mergeEnv(env, node.config.env, this.managedProcessPlatform),
        {},
      )
      const declaredEnvTemplate: Record<string, string> = {}
      for (const [envKey, envValue] of Object.entries(mergedEnv)) {
        if (typeof envValue === 'string') declaredEnvTemplate[envKey] = envValue
      }
      for (const config of pipelines) {
        const key = pipelineKey(projectId, config.id)
        this.definitions.set(key, {
          key,
          project: projectId,
          config: structuredClone(config),
          local: config.env === envName,
          checkoutPath,
          ...(defaultBranch ? { defaultBranch } : {}),
          ...(Object.keys(declaredEnvTemplate).length > 0 ? { declaredEnvTemplate } : {}),
        })
      }
    }
  }

  private effectiveEnabled(def: DiscoveredPipeline): boolean {
    const persisted = this.store.getPipelineEntry(def.project, def.config.id)
    return persisted?.enabledOverride ?? def.config.enabled
  }

  private buildSummary(def: DiscoveredPipeline): PipelineSummary {
    const persisted = this.store.getPipelineEntry(def.project, def.config.id)
    const branchSnapshot = this.branchWatcher?.getPipelineState(def.project, def.config.id)
    const activeRunId = this.activeRunByPipeline.get(def.key)
    const nextRun = this.scheduleNextRun.get(def.key)?.nextRunAt
    const lastRun = this.store.getLatestRun(def.project, def.config.id)
    const lastSha = branchSnapshot?.lastSha ?? persisted?.lastSha

    return {
      project: def.project,
      config: structuredClone(def.config),
      local: def.local,
      enabled: this.effectiveEnabled(def),
      ...(activeRunId ? { activeRunId } : {}),
      pendingCoalesce: branchSnapshot?.pendingCoalesce ?? false,
      ...(lastSha ? { lastSha } : {}),
      ...(nextRun ? { nextRunAt: nextRun.toISOString() } : {}),
      ...(lastRun ? { lastRun } : {}),
    }
  }

  private buildBranchTargets(): WatchedBranchPipeline[] {
    const targets: WatchedBranchPipeline[] = []
    for (const def of this.definitions.values()) {
      if (!def.local || def.config.trigger.kind !== 'branch_change') continue
      if (!def.checkoutPath) {
        this.log('warn', 'branch_change pipeline skipped because project has no local checkout path', {
          project: def.project,
          pipelineId: def.config.id,
        })
        continue
      }
      const persisted = this.store.getPipelineEntry(def.project, def.config.id)
      const enabled = this.effectiveEnabled(def)
      targets.push({
        project: def.project,
        checkoutPath: def.checkoutPath,
        pipeline: {
          ...(def.config as BranchPipelineConfig),
          enabled,
        },
        ...(persisted?.lastSha ? { lastSha: persisted.lastSha } : {}),
      })
    }
    return targets
  }

  private syncSchedules(): void {
    const nowDate = this.now()
    const activeKeys = new Set<string>()

    for (const def of this.definitions.values()) {
      if (!def.local || def.config.trigger.kind !== 'schedule' || !this.effectiveEnabled(def)) {
        continue
      }
      activeKeys.add(def.key)
      const specKey = scheduleKey(def.config.trigger)
      const existing = this.scheduleNextRun.get(def.key)
      if (!existing || existing.specKey !== specKey) {
        try {
          const nextRunAt = nextRunAfter(def.config.trigger, nowDate)
          this.scheduleNextRun.set(def.key, { specKey, nextRunAt })
        } catch (error) {
          this.log('warn', 'failed to compute nextRunAfter for scheduled pipeline', {
            project: def.project,
            pipelineId: def.config.id,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }

    for (const key of [...this.scheduleNextRun.keys()]) {
      if (!activeKeys.has(key)) {
        this.scheduleNextRun.delete(key)
      }
    }

    this.armScheduleTimer()
  }

  private armScheduleTimer(): void {
    if (this.scheduleTimer !== undefined) {
      clearTimeout(this.scheduleTimer)
      this.scheduleTimer = undefined
    }
    if (this.stopped || this.schedulingStopped || this.scheduleNextRun.size === 0) return

    let earliestMs = Number.POSITIVE_INFINITY
    for (const entry of this.scheduleNextRun.values()) {
      const ms = entry.nextRunAt.getTime()
      if (ms < earliestMs) earliestMs = ms
    }
    if (!Number.isFinite(earliestMs)) return

    const delayMs = Math.max(0, Math.min(earliestMs - this.now().getTime(), MAX_SCHEDULE_TIMER_SLICE_MS))
    this.scheduleTimer = setTimeout(() => {
      this.scheduleTimer = undefined
      this.tickSchedules()
    }, delayMs)
    this.scheduleTimer.unref?.()
  }

  private tickSchedules(): void {
    if (this.stopped || this.schedulingStopped) return
    const nowDate = this.now()
    const nowMs = nowDate.getTime()

    for (const [key, entry] of [...this.scheduleNextRun.entries()]) {
      if (entry.nextRunAt.getTime() > nowMs) continue
      const def = this.definitions.get(key)
      if (!def || !def.local || def.config.trigger.kind !== 'schedule' || !this.effectiveEnabled(def)) {
        this.scheduleNextRun.delete(key)
        continue
      }
      // Advance nextRunAt immediately so the same minute never double-fires.
      try {
        entry.nextRunAt = nextRunAfter(def.config.trigger, nowDate)
      } catch (error) {
        this.log('warn', 'failed to advance pipeline schedule', {
          project: def.project,
          pipelineId: def.config.id,
          error: error instanceof Error ? error.message : String(error),
        })
        this.scheduleNextRun.delete(key)
        continue
      }

      if (!this.canRun()) continue
      if (this.activeRunByPipeline.has(def.key)) continue

      const label = scheduleSummary(def.config.trigger)
      void this.launchPipelineRun(def, {
        triggerSource: 'schedule',
        triggerReason: `定时触发 (${label})`,
      }).catch((error) => {
        this.log('warn', 'failed to launch scheduled pipeline run', {
          project: def.project,
          pipelineId: def.config.id,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }

    this.armScheduleTimer()
  }

  private armCleanupTimer(): void {
    if (this.cleanupTimer !== undefined) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = undefined
    }
    if (this.stopped || this.schedulingStopped) return
    this.cleanupTimer = setInterval(() => {
      void this.runRetentionCleanup().catch((error) => {
        this.log('warn', 'scheduled pipeline retention cleanup failed', error)
      })
    }, this.cleanupIntervalMs)
    this.cleanupTimer.unref?.()
  }

  private async reconcileUnsettledAttachedRuns(): Promise<void> {
    const unsettled = this.store.listUnsettledAttachedRuns()
    if (unsettled.length === 0) return

    let settledCount = 0
    for (const run of unsettled) {
      if (this.stopped) return
      const current = this.store.getRun(run.runId) ?? run
      if (isTerminalRunStatus(current.status)) continue

      if (current.status === 'reviewing') {
        const persistedVerdict = current.review ?? await this.store.readReviewVerdict(current.runId).catch(() => undefined)
        if (persistedVerdict && (persistedVerdict.status === 'blocked' || persistedVerdict.status === 'failed')) {
          const def = this.definitions.get(pipelineKey(current.project, current.pipelineId))
          const notifyPolicy: PipelineNotifyPolicy = def?.config.notify ?? 'failure'
          const escalateOnFailure = def?.config.escalate_on_failure === true
          await this.settleReviewedRun(current, persistedVerdict, notifyPolicy, escalateOnFailure, def?.checkoutPath)
          continue
        }
      }

      const finishedAt = this.now().toISOString()
      const updated: PipelineRunSummary = {
        ...current,
        status: 'cancelled',
        finishedAt,
        durationMs: this.computeDurationMs(current.startedAt ?? current.createdAt, finishedAt),
        error: current.error || ATTACHED_RESTART_INTERRUPTED_ERROR,
      }
      delete updated.phase
      this.store.upsertRun(updated)
      this.enqueueRunUpdate(updated)
      settledCount += 1
    }

    if (settledCount > 0) {
      await this.store.schedulePersist()
      await this.flushBroadcasts()
    }
  }

  private async reconcileUnsettledDetachedRuns(): Promise<void> {
    const unsettled = this.store.listUnsettledDetachedRuns()
    for (const run of unsettled) {
      if (this.stopped) return
      const def = this.definitions.get(pipelineKey(run.project, run.pipelineId))
      const notifyPolicy: PipelineNotifyPolicy = def?.config.notify ?? 'failure'
      const escalateOnFailure = def?.config.escalate_on_failure === true
      const checkoutPath = def?.checkoutPath

      if (run.status === 'reviewing') {
        const persistedVerdict = run.review ?? await this.store.readReviewVerdict(run.runId).catch(() => undefined)
        if (persistedVerdict && (persistedVerdict.status === 'blocked' || persistedVerdict.status === 'failed')) {
          await this.settleReviewedRun(run, persistedVerdict, notifyPolicy, escalateOnFailure, checkoutPath)
          continue
        }
      }

      const resultPath = this.store.resultPath(run.runId)

      const existingResult = await readDetachedRunResult(resultPath).catch((error) => {
        this.log('warn', 'failed to read detached pipeline result file', { runId: run.runId, error })
        return undefined
      })

      if (existingResult) {
        await this.settleDetachedRun(run, notifyPolicy, existingResult, escalateOnFailure, checkoutPath)
        continue
      }

      if (run.pid !== undefined) {
        if (this.checkProcessAlive(run.pid)) {
          this.attachDetachedMonitor(run, notifyPolicy, 0, escalateOnFailure)
          continue
        }

        // Known PID is already dead: re-read the official result file once in case rename just
        // completed; if still absent, attach the same bounded monitor as live runs instead of
        // immediately settling with exitCode: null.
        const lateResult = await readDetachedRunResult(resultPath).catch(() => undefined)
        if (lateResult) {
          await this.settleDetachedRun(run, notifyPolicy, lateResult, escalateOnFailure, checkoutPath)
          continue
        }

        this.attachDetachedMonitor(run, notifyPolicy, 0, escalateOnFailure)
        continue
      }

      await this.settleDetachedRun(run, notifyPolicy, {
        runId: run.runId,
        exitCode: null,
        signal: null,
        finishedAt: this.now().toISOString(),
        error: 'Detached 进程已退出但未写入结果文件',
      }, escalateOnFailure, checkoutPath)
    }
  }

  // ─── Branch Trigger & Skip Handlers ───────────────────────────────────

  private async handleBranchTrigger(event: BranchPipelineTriggerEvent): Promise<void> {
    if (this.stopped || this.schedulingStopped || !this.canRun()) return
    const def = this.definitions.get(pipelineKey(event.project, event.pipelineId))
    if (!def || !def.local || !this.effectiveEnabled(def)) return
    if (this.activeRunByPipeline.has(def.key)) return

    const { promise } = await this.launchPipelineRun(def, {
      triggerSource: event.triggerSource,
      triggerReason: event.triggerReason,
      branch: event.branch,
      fromSha: event.fromSha,
      toSha: event.toSha,
      branchChangeKind: event.changeKind,
    })
    // Returning the run promise allows PipelineBranchWatcher to coalesce mid-run commits.
    await promise
  }

  private async handleBranchSkip(event: BranchPipelineSkipEvent): Promise<void> {
    if (this.stopped) return
    const def = this.definitions.get(pipelineKey(event.project, event.pipelineId))
    if (!def || !def.local) return
    const nowIso = this.now().toISOString()
    const runId = this.generateRunId()
    const run: PipelineRunSummary = {
      runId,
      project: def.project,
      pipelineId: def.config.id,
      pipelineName: def.config.name,
      env: def.config.env,
      status: 'skipped',
      triggerType: def.config.trigger.kind,
      triggerSource: event.triggerSource,
      triggerReason: `${event.triggerReason} (on_rewrite=ignore)`,
      branch: event.branch,
      fromSha: event.fromSha,
      toSha: event.toSha,
      branchChangeKind: event.changeKind,
      detached: def.config.detached,
      createdAt: nowIso,
      finishedAt: nowIso,
      durationMs: 0,
    }
    this.store.upsertRun(run)
    await this.store.schedulePersist()
    this.enqueueRunUpdate(run)
    await this.flushBroadcasts()
  }

  // ─── Run Execution Orchestration ──────────────────────────────────────

  private generateRunId(): string {
    return `pl-${this.now().getTime().toString(36)}-${randomUUID().slice(0, 8)}`
  }

  private computeDurationMs(startIso: string | undefined, endIso: string): number {
    if (!startIso) return 0
    const startMs = Date.parse(startIso)
    const endMs = Date.parse(endIso)
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 0
    return Math.max(0, Math.round(endMs - startMs))
  }

  private async resolveRepoIdentity(checkoutPath: string, signal?: AbortSignal): Promise<string | undefined> {
    if (this.resolveRepoIdentityFn) {
      return this.resolveRepoIdentityFn(checkoutPath, signal)
    }
    const git = this.gitRunner ?? ((cwd, args) => runGit(cwd, args, { env: { ...process.env, LC_ALL: 'C' }, work: 'git', signal }))
    try {
      const res = await git(checkoutPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
      const raw = res.stdout.trim()
      if (res.code !== 0 || !raw) return undefined
      return await nativeRealpathAsync(raw).catch(() => raw)
    } catch {
      return undefined
    }
  }

  private async captureCheckoutSnapshot(
    defSnapshot: DiscoveredPipeline,
    runId: string,
    triggerToSha: string | undefined,
    signal: AbortSignal,
  ): Promise<FixedCheckoutSnapshot> {
    const checkoutConfig = defSnapshot.config.checkout!
    const checkoutPath = defSnapshot.checkoutPath
    if (!checkoutPath) {
      return {
        ok: false,
        error: new Error(`项目 "${defSnapshot.project}" 在本机未配置本地 checkout 路径 (hosts)`),
      }
    }
    try {
      const resolvedPlan = await resolvePipelineCheckoutPlan({
        runId,
        checkoutConfig,
        trigger: defSnapshot.config.trigger,
        triggerToSha,
        defaultBranch: defSnapshot.defaultBranch,
        resolveLocalBranch: (branch) => this.resolveLocalBranch(checkoutPath, branch, signal),
      })
      const repoRealpath = await nativeRealpathAsync(checkoutPath).catch(() => checkoutPath)
      const repoCommonDir = await this.resolveRepoIdentity(checkoutPath, signal)
      return {
        ok: true,
        resolvedPlan,
        checkoutPath,
        repoRealpath,
        ...(repoCommonDir ? { repoCommonDir } : {}),
      }
    } catch (error) {
      return { ok: false, error }
    }
  }

  private async verifyRepositoryIdentitySnapshot(
    snapshot: Extract<FixedCheckoutSnapshot, { ok: true }>,
    project: string,
    signal?: AbortSignal,
  ): Promise<void> {
    let currentRealpath: string
    try {
      currentRealpath = await nativeRealpathAsync(snapshot.checkoutPath)
    } catch {
      throw new TicketError(
        'worktree_mismatch',
        `Repository checkout path for project '${project}' is no longer accessible before worktree execution.`,
      )
    }
    if (!sameResolvedPath(currentRealpath, snapshot.repoRealpath)) {
      throw new TicketError(
        'worktree_mismatch',
        `Repository checkout path identity for project '${project}' changed while run was queued.`,
      )
    }
    if (snapshot.repoCommonDir) {
      const currentCommonDir = await this.resolveRepoIdentity(snapshot.checkoutPath, signal)
      if (!currentCommonDir || !sameResolvedPath(currentCommonDir, snapshot.repoCommonDir)) {
        throw new TicketError(
          'worktree_mismatch',
          `Git repository identity for project '${project}' changed while run was queued.`,
        )
      }
    }
    const manager = this.leaseCoordinator?.manager
    if (manager && typeof manager.assertWorktreeGitRoot === 'function') {
      const entry = await manager.assertWorktreeGitRoot(project, signal)
      const entryRealpath = await nativeRealpathAsync(entry.path).catch(() => entry.path)
      if (!sameResolvedPath(entryRealpath, snapshot.repoRealpath)) {
        throw new TicketError(
          'worktree_mismatch',
          `Project '${project}' checkout root changed while pipeline run was queued.`,
        )
      }
    }
  }

  private async launchPipelineRun(
    def: DiscoveredPipeline,
    trigger: {
      triggerSource: PipelineTriggerSource
      triggerReason: string
      branch?: string
      fromSha?: string
      toSha?: string
      branchChangeKind?: PipelineRunSummary['branchChangeKind']
    },
  ): Promise<{ run: PipelineRunSummary; promise: Promise<void> }> {
    // Freeze a deep snapshot of the pipeline definition for the entire run lifecycle.
    const defSnapshot: DiscoveredPipeline = structuredClone(def)
    const runId = this.generateRunId()
    const createdDate = this.now()
    const createdAt = createdDate.toISOString()
    const logPath = this.store.logPath(runId)
    const isolatedCheckout = defSnapshot.config.checkout !== undefined
    const initiallyQueued = this.isProjectRunning(defSnapshot.project)
    const initialPhase: PipelineRunPhase | undefined = initiallyQueued
      ? 'project_queue'
      : (isolatedCheckout ? 'waiting_worktree' : undefined)

    const initialRun: PipelineRunSummary = {
      runId,
      project: defSnapshot.project,
      pipelineId: defSnapshot.config.id,
      pipelineName: defSnapshot.config.name,
      env: defSnapshot.config.env,
      status: 'queued',
      ...(initialPhase ? { phase: initialPhase } : {}),
      triggerType: defSnapshot.config.trigger.kind,
      triggerSource: trigger.triggerSource,
      triggerReason: trigger.triggerReason,
      ...(trigger.branch ? { branch: trigger.branch } : {}),
      ...(trigger.fromSha ? { fromSha: trigger.fromSha } : {}),
      ...(trigger.toSha ? { toSha: trigger.toSha } : {}),
      ...(trigger.branchChangeKind ? { branchChangeKind: trigger.branchChangeKind } : {}),
      detached: defSnapshot.config.detached,
      createdAt,
      logPath,
    }

    this.store.upsertRun(initialRun)
    void this.store.schedulePersist().catch(error => this.log('warn', 'pipeline state persist failed', error))
    this.enqueueRunUpdate(initialRun)

    const abortController = new AbortController()
    let resolveDeferred!: () => void
    const deferredPromise = new Promise<void>((resolve) => {
      resolveDeferred = resolve
    })
    const activeEntry: ActiveRunEntry = {
      runId,
      pipelineKey: defSnapshot.key,
      project: defSnapshot.project,
      pipelineId: defSnapshot.config.id,
      detached: defSnapshot.config.detached,
      isolatedCheckout,
      queued: initiallyQueued,
      spawned: false,
      ...(initialPhase ? { phase: initialPhase } : {}),
      blockingPhase: initialPhase ?? 'project_queue',
      startedAtMs: createdDate.getTime(),
      abortController,
      cancelledByUser: false,
      cancelledByDrain: false,
      promise: deferredPromise,
      resolveQueued: resolveDeferred,
    }
    this.activeRuns.set(runId, activeEntry)
    this.activeRunByPipeline.set(defSnapshot.key, runId)

    // Freeze CheckoutPlan (baseSha / expectedHead) and repository identity snapshot BEFORE entering project FIFO queue.
    let fixedCheckout: FixedCheckoutSnapshot | undefined
    if (isolatedCheckout) {
      fixedCheckout = await this.captureCheckoutSnapshot(
        defSnapshot,
        runId,
        trigger.toSha,
        abortController.signal,
      )
      if (fixedCheckout.ok) {
        initialRun.checkoutBranch = fixedCheckout.resolvedPlan.checkoutBranch
        if (fixedCheckout.resolvedPlan.checkoutRef !== undefined) {
          initialRun.checkoutRef = fixedCheckout.resolvedPlan.checkoutRef
        }
        initialRun.checkoutSha = fixedCheckout.resolvedPlan.checkoutSha
        this.store.upsertRun(initialRun)
        void this.store.schedulePersist().catch(error => this.log('warn', 'pipeline state persist failed', error))
        this.enqueueRunUpdate(initialRun)
      }
    }

    if (
      this.stopped
      || this.schedulingStopped
      || activeEntry.cancelledByUser
      || activeEntry.cancelledByDrain
      || activeEntry.abortController.signal.aborted
      || this.activeRuns.get(runId) !== activeEntry
    ) {
      const reason = activeEntry.cancelledByDrain || this.schedulingStopped ? DRAIN_CANCELLED_ERROR : undefined
      const cancelled = await this.cancelQueuedRun(activeEntry, initialRun, reason)
      return { run: structuredClone(cancelled ?? initialRun), promise: activeEntry.promise }
    }

    const willQueue = this.isProjectRunning(defSnapshot.project)
    if (willQueue) {
      activeEntry.queued = true
      activeEntry.phase = 'project_queue'
      activeEntry.blockingPhase = 'project_queue'
      initialRun.phase = 'project_queue'
      this.store.upsertRun(initialRun)
      this.enqueueRunUpdate(initialRun)

      let queue = this.projectQueues.get(defSnapshot.project)
      if (!queue) {
        queue = []
        this.projectQueues.set(defSnapshot.project, queue)
      }
      queue.push({
        def: defSnapshot,
        initialRun,
        active: activeEntry,
        ...(fixedCheckout ? { fixedCheckout } : {}),
      })
      return { run: structuredClone(initialRun), promise: activeEntry.promise }
    }

    if (isolatedCheckout) {
      activeEntry.phase = 'waiting_worktree'
      activeEntry.blockingPhase = 'waiting_worktree'
      initialRun.phase = 'waiting_worktree'
    } else {
      delete activeEntry.phase
      delete initialRun.phase
    }
    const execPromise = this.startRunExecution(defSnapshot, initialRun, activeEntry, fixedCheckout)
    activeEntry.promise = execPromise
    return { run: structuredClone(initialRun), promise: execPromise }
  }

  private isProjectRunning(project: string): boolean {
    const running = this.runningRunsByProject.get(project)
    return running !== undefined && running.size > 0
  }

  private markProjectRunning(project: string, runId: string): void {
    let running = this.runningRunsByProject.get(project)
    if (!running) {
      running = new Set<string>()
      this.runningRunsByProject.set(project, running)
    }
    running.add(runId)
  }

  private unmarkProjectRunning(project: string, runId: string): boolean {
    const running = this.runningRunsByProject.get(project)
    if (!running || !running.delete(runId)) return false
    if (running.size === 0) {
      this.runningRunsByProject.delete(project)
    }
    return true
  }

  private removeFromProjectQueue(project: string, runId: string): QueuedProjectRun | undefined {
    const queue = this.projectQueues.get(project)
    if (!queue) return undefined
    const index = queue.findIndex(item => item.active.runId === runId)
    if (index < 0) return undefined
    const [removed] = queue.splice(index, 1)
    if (queue.length === 0) {
      this.projectQueues.delete(project)
    }
    return removed
  }

  private startRunExecution(
    def: DiscoveredPipeline,
    initialRun: PipelineRunSummary,
    activeEntry: ActiveRunEntry,
    fixedCheckout?: FixedCheckoutSnapshot,
  ): Promise<void> {
    activeEntry.queued = false
    this.markProjectRunning(def.project, activeEntry.runId)

    return this.executeRun(def, initialRun, activeEntry, fixedCheckout)
      .catch((error) => {
        this.log('warn', 'unexpected pipeline execution error', { runId: activeEntry.runId, error })
      })
      .finally(() => {
        this.clearActiveRun(activeEntry)
        const resolveQueued = activeEntry.resolveQueued
        activeEntry.resolveQueued = undefined
        resolveQueued?.()
      })
  }

  private pumpProjectQueue(project: string): void {
    if (this.stopped || this.schedulingStopped || this.isProjectRunning(project)) return
    const queue = this.projectQueues.get(project)
    if (!queue || queue.length === 0) return

    while (queue.length > 0 && !this.stopped && !this.schedulingStopped && !this.isProjectRunning(project)) {
      const next = queue.shift()!
      if (queue.length === 0) {
        this.projectQueues.delete(project)
      }
      if (next.active.cancelledByUser || next.active.cancelledByDrain || next.active.abortController.signal.aborted) {
        continue
      }
      if (this.activeRuns.get(next.active.runId) !== next.active) {
        continue
      }
      void this.startRunExecution(next.def, next.initialRun, next.active, next.fixedCheckout)
      break
    }
  }

  private async cancelQueuedRun(
    active: ActiveRunEntry,
    fallback?: PipelineRunSummary,
    errorReason?: string,
  ): Promise<PipelineRunSummary | undefined> {
    active.cancelledByUser = !active.cancelledByDrain
    active.abortController.abort()
    this.clearActiveRun(active)

    const current = this.store.getRun(active.runId) ?? fallback
    let updated = current
    if (current && !isTerminalRunStatus(current.status)) {
      const finishedAt = this.now().toISOString()
      updated = {
        ...current,
        status: 'cancelled',
        finishedAt,
        durationMs: this.computeDurationMs(current.startedAt ?? current.createdAt, finishedAt),
        ...(errorReason ? { error: errorReason } : {}),
      }
      delete updated.phase
      this.store.upsertRun(updated)
      await this.store.schedulePersist()
      this.enqueueRunUpdate(updated)
      await this.flushBroadcasts()
    }

    const resolveQueued = active.resolveQueued
    active.resolveQueued = undefined
    resolveQueued?.()
    return updated
  }

  private clearActiveRun(entry: ActiveRunEntry): void {
    if (this.activeRuns.get(entry.runId) === entry) {
      this.activeRuns.delete(entry.runId)
    }
    if (this.activeRunByPipeline.get(entry.pipelineKey) === entry.runId) {
      this.activeRunByPipeline.delete(entry.pipelineKey)
    }
    if (entry.queued) {
      entry.queued = false
      this.removeFromProjectQueue(entry.project, entry.runId)
    }
    if (this.unmarkProjectRunning(entry.project, entry.runId)) {
      this.pumpProjectQueue(entry.project)
    }
  }

  private async verifyIsolatedWorktreeHead(
    worktreePath: string,
    mainCheckoutPath: string,
    plan: CheckoutPlan,
    signal?: AbortSignal,
  ): Promise<{ branch: string; head: string }> {
    if (this.verifyWorktreeHeadFn) {
      return this.verifyWorktreeHeadFn(worktreePath, mainCheckoutPath, plan, signal)
    }
    const git = this.gitRunner ?? ((cwd, args) => runGit(cwd, args, { env: { ...process.env, LC_ALL: 'C' }, work: 'git', signal }))
    const [branchRes, headRes] = await Promise.all([
      git(worktreePath, ['branch', '--show-current']),
      git(worktreePath, ['rev-parse', 'HEAD']),
    ])
    if (branchRes.code !== 0 || headRes.code !== 0) {
      throw new TicketError(
        'checkout_changed',
        'Could not verify isolated worktree HEAD before command execution.',
      )
    }
    const branch = branchRes.stdout.trim()
    const head = headRes.stdout.trim()
    const expectedSha = plan.kind === 'generated' ? plan.baseSha : plan.expectedHead
    if (branch !== plan.branch || head !== expectedSha) {
      throw new TicketError(
        'checkout_changed',
        `Worktree HEAD (${branch || 'detached'}@${head.slice(0, 7)}) drifted from expected checkout (${plan.branch}@${expectedSha.slice(0, 7)}).`,
      )
    }
    if (plan.kind === 'existing') {
      const latestRef = await this.resolveLocalBranch(mainCheckoutPath, plan.branch, signal)
      if (!latestRef || latestRef.head !== plan.expectedHead) {
        throw new TicketError(
          'checkout_changed',
          `External branch '${plan.branch}' moved from ${plan.expectedHead.slice(0, 7)} before command launch.`,
        )
      }
    }
    return { branch, head }
  }

  private async executeRun(
    def: DiscoveredPipeline,
    runState: PipelineRunSummary,
    active: ActiveRunEntry,
    fixedCheckout?: FixedCheckoutSnapshot,
  ): Promise<void> {
    // Freeze immutable snapshots of config and checkout metadata inside the single execution boundary.
    const configSnapshot = structuredClone(def.config)
    const checkoutPathSnapshot = def.checkoutPath
    const declaredEnvSnapshot = def.declaredEnvTemplate ? { ...def.declaredEnvTemplate } : undefined
    const run = structuredClone(runState)

    const resolveDeclaredEnv = async (executionCwd: string): Promise<Record<string, string>> => {
      if (this.resolveProjectEnv) {
        return this.resolveProjectEnv(this.workspaceRoot, def.project, executionCwd)
      }
      if (declaredEnvSnapshot) {
        return expandProjectEnv(declaredEnvSnapshot, this.workspaceRoot, executionCwd, checkoutPathSnapshot)
      }
      return projectEnv(this.workspaceRoot, def.project, executionCwd, this.managedProcessPlatform)
    }

    const setPhase = (
      phase: PipelineRunPhase | undefined,
      blockingPhase?: DaemonBlockingPipelinePhase,
    ) => {
      active.phase = phase
      active.blockingPhase = blockingPhase ?? phase ?? 'running'
      if (phase !== undefined) {
        run.phase = phase
      } else {
        delete run.phase
      }
    }
    const isAborted = () => active.cancelledByUser || active.cancelledByDrain || active.abortController.signal.aborted

    if (configSnapshot.checkout !== undefined) {
      await this.executeIsolatedCheckoutRun(
        def,
        configSnapshot,
        checkoutPathSnapshot,
        fixedCheckout,
        resolveDeclaredEnv,
        run,
        active,
        setPhase,
        isAborted,
      )
      return
    }

    const failEarly = async (message: string, status: 'failed' | 'blocked' = 'failed') => {
      const finishedAt = this.now().toISOString()
      delete run.phase
      run.status = status
      run.error = message
      run.finishedAt = finishedAt
      run.durationMs = this.computeDurationMs(run.startedAt ?? run.createdAt, finishedAt)
      this.store.upsertRun(run)
      await this.store.schedulePersist()
      this.enqueueRunUpdate(run)
      await this.flushBroadcasts()
      await this.notifyBark(run, configSnapshot.notify)
      await this.escalateFailure(run, configSnapshot.escalate_on_failure === true, checkoutPathSnapshot)
    }

    if (!checkoutPathSnapshot) {
      await failEarly(`项目 "${def.project}" 在本机未配置本地 checkout 路径 (hosts)`)
      return
    }

    let logInitialOffset = 0

    // 1. Pre-execution security/privacy review gate.
    if (configSnapshot.review.length > 0) {
      run.status = 'reviewing'
      setPhase(undefined, 'reviewing')
      run.startedAt = this.now().toISOString()
      this.store.upsertRun(run)
      void this.store.schedulePersist().catch(error => this.log('warn', 'pipeline state persist failed', error))
      this.enqueueRunUpdate(run)

      if (!this.reviewRunner) {
        const reviewedAt = this.now().toISOString()
        const verdict = {
          status: 'failed' as const,
          checks: [...configSnapshot.review],
          summary: '未配置只读 Reviewer 执行器，已阻断命令执行',
          findings: [],
          reviewedAt,
          durationMs: 0,
        }
        run.review = verdict
        await this.store.writeReviewVerdict(run.runId, verdict)
        await failEarly(verdict.summary, 'failed')
        return
      }

      const reviewOutcome = await this.reviewRunner({
        runId: run.runId,
        workspaceRoot: this.workspaceRoot,
        project: def.project,
        checkoutPath: checkoutPathSnapshot,
        pipeline: configSnapshot,
        checks: configSnapshot.review,
        branch: run.branch,
        fromSha: run.fromSha,
        toSha: run.toSha,
        triggerReason: run.triggerReason,
        resultFilePath: this.store.reviewPiResultPath(run.runId),
        signal: active.abortController.signal,
      })

      run.review = reviewOutcome.verdict
      await this.store.writeReviewVerdict(run.runId, reviewOutcome.verdict)

      // Record a concise system line in the run log for human readability.
      const systemLine = `[pipeline] pre-execution review (${reviewOutcome.verdict.checks.join(', ')}): ${reviewOutcome.verdict.status} - ${reviewOutcome.verdict.summary}\n`
      logInitialOffset = await this.appendSystemLogLine(run, systemLine)

      if (reviewOutcome.cancelled || isAborted()) {
        const finishedAt = this.now().toISOString()
        delete run.phase
        run.status = 'cancelled'
        if (active.cancelledByDrain) run.error = DRAIN_CANCELLED_ERROR
        run.finishedAt = finishedAt
        run.durationMs = this.computeDurationMs(run.startedAt ?? run.createdAt, finishedAt)
        this.store.upsertRun(run)
        await this.store.schedulePersist()
        this.enqueueRunUpdate(run)
        await this.flushBroadcasts()
        return
      }

      if (reviewOutcome.verdict.status !== 'passed') {
        const status = reviewOutcome.verdict.status === 'blocked' ? 'blocked' : 'failed'
        await failEarly(reviewOutcome.error ?? reviewOutcome.verdict.summary, status)
        return
      }
    }

    if (isAborted()) {
      const finishedAt = this.now().toISOString()
      delete run.phase
      run.status = 'cancelled'
      if (active.cancelledByDrain) run.error = DRAIN_CANCELLED_ERROR
      run.finishedAt = finishedAt
      run.durationMs = this.computeDurationMs(run.startedAt ?? run.createdAt, finishedAt)
      this.store.upsertRun(run)
      await this.store.schedulePersist()
      this.enqueueRunUpdate(run)
      await this.flushBroadcasts()
      return
    }

    // 2. Resolve project env + host env (stripping residual checkout/git env; never setting WRENYARD_WORKTREE_DIR).
    const declaredEnv = await resolveDeclaredEnv(checkoutPathSnapshot)
    if (isAborted()) {
      const finishedAt = this.now().toISOString()
      delete run.phase
      run.status = 'cancelled'
      if (active.cancelledByDrain) run.error = DRAIN_CANCELLED_ERROR
      run.finishedAt = finishedAt
      run.durationMs = this.computeDurationMs(run.startedAt ?? run.createdAt, finishedAt)
      this.store.upsertRun(run)
      await this.store.schedulePersist()
      this.enqueueRunUpdate(run)
      await this.flushBroadcasts()
      return
    }
    const commandEnv = buildPipelineCommandEnv({
      baseEnv: this.baseEnv(),
      declaredEnv,
      executionCwd: checkoutPathSnapshot,
      projectRoot: checkoutPathSnapshot,
      runId: run.runId,
      platform: this.managedProcessPlatform,
    })

    run.status = 'running'
    setPhase(undefined, 'running')
    run.startedAt ??= this.now().toISOString()
    this.store.upsertRun(run)
    await this.store.schedulePersist()
    this.enqueueRunUpdate(run)

    const logPath = this.store.logPath(run.runId)

    // 3a. Detached execution (`detached: true`): independent process group + unref() + result file.
    if (configSnapshot.detached) {
      const resultPath = this.store.resultPath(run.runId)
      const launched = await launchDetachedCommand({
        runId: run.runId,
        command: configSnapshot.command,
        cwd: checkoutPathSnapshot,
        env: commandEnv,
        logPath,
        resultPath,
        maxLogBytes: this.maxLogBytes,
        spawnFn: this.spawnFn,
      })

      active.spawned = true
      if (launched.pid !== undefined) {
        run.pid = launched.pid
      }
      this.store.upsertRun(run)
      // Persist PID and running state immediately so a restarting daemon can recover this run.
      await this.store.schedulePersist()
      this.enqueueRunUpdate(run)

      const monitor = createDetachedMonitor({
        runId: run.runId,
        pid: launched.pid,
        logPath,
        resultPath,
        initialOffset: logInitialOffset,
        pollMs: this.detachedPollMs,
        resultGraceMs: this.detachedResultGraceMs,
        now: this.now,
        isProcessAlive: this.checkProcessAlive,
        onLogChunk: (payload) => this.enqueueLogChunk(run, payload),
        onError: (error) => this.log('warn', 'detached pipeline monitor error', { runId: run.runId, error }),
      })
      active.monitor = monitor

      const detachedResult = await monitor.wait()
      if (!detachedResult) {
        // Detached due to daemon shutdown or explicit user stop (handled in stopRun).
        return
      }
      await this.settleDetachedRun(
        run,
        configSnapshot.notify,
        detachedResult,
        configSnapshot.escalate_on_failure === true,
        checkoutPathSnapshot,
      )
      return
    }

    // 3b. Attached execution (`detached: false`): stream stdout/stderr via async WriteStream.
    const handle = await launchAttachedCommand({
      runId: run.runId,
      command: configSnapshot.command,
      cwd: checkoutPathSnapshot,
      env: commandEnv,
      logPath,
      maxLogBytes: this.maxLogBytes,
      spawnFn: this.spawnFn,
      now: this.now,
      onLogChunk: (payload) => this.enqueueLogChunk(run, payload),
      onError: (error) => this.log('warn', 'pipeline log writer error', { runId: run.runId, error }),
    })

    active.spawned = true
    active.stopCommand = () => handle.stop()
    if (handle.pid !== undefined) {
      run.pid = handle.pid
      this.store.upsertRun(run)
      void this.store.schedulePersist().catch(error => this.log('warn', 'pipeline state persist failed', error))
      this.enqueueRunUpdate(run)
    }

    if (isAborted()) {
      await handle.stop()
    }

    const result = await handle.wait()
    delete run.phase
    run.exitCode = result.exitCode
    run.signal = result.signal
    run.finishedAt = result.finishedAt
    run.durationMs = this.computeDurationMs(run.startedAt ?? run.createdAt, result.finishedAt)
    if (result.error) {
      run.error = result.error
    }

    const commandStatus = resolveCommandRunStatus({
      exitCode: result.exitCode,
      signal: result.signal,
      error: result.error,
      cancelled: isAborted(),
    })
    run.commandStatus = commandStatus
    run.status = commandStatus

    this.store.upsertRun(run)
    await this.store.schedulePersist()
    this.enqueueRunUpdate(run)
    await this.flushBroadcasts()
    await this.notifyBark(run, configSnapshot.notify)
    await this.escalateFailure(run, configSnapshot.escalate_on_failure === true, checkoutPathSnapshot)
  }

  /**
   * Single `try/catch/finally` lifecycle boundary for isolated-checkout pipeline runs:
   * 1. Consume the immutable `CheckoutPlan` and repository identity snapshot captured at
   *    enqueue time (`branch_change` pins `toSha` for `{ ref }` and verifies no HEAD drift
   *    for `{ branch }`), verifying repo path/identity consistency before execution.
   * 2. Acquire pooled or standalone worktree lease (`waiting_worktree`) and prepare (`preparing`).
   * 3. Run pre-execution read-only `review` inside the ready worktree against this run's
   *    fixed checkout snapshot (`status: 'reviewing'`).
   * 4. Re-verify worktree HEAD & branch right before spawn.
   * 5. Build strict §5.3 env and launch managed process tree behind startup latch so
   *    `pid`/`pgid` are persisted to lease & store before command execution (`status: 'running'`).
   * 6. In `finally` (`releasing`): confirm ALL descendants exited before releasing
   *    the lease (quarantine slot if unconfirmed), record `cleanupError` separately from
   *    `commandStatus`, and fire notifications/escalation from this run's fixed snapshot.
   */
  private async executeIsolatedCheckoutRun(
    defSnapshot: DiscoveredPipeline,
    configSnapshot: PipelineConfig,
    checkoutPathSnapshot: string | null,
    enqueuedCheckout: FixedCheckoutSnapshot | undefined,
    resolveDeclaredEnv: (executionCwd: string) => Promise<Record<string, string>>,
    run: PipelineRunSummary,
    active: ActiveRunEntry,
    setPhase: (phase: PipelineRunPhase | undefined, blockingPhase?: DaemonBlockingPipelinePhase) => void,
    isAborted: () => boolean,
  ): Promise<void> {
    const project = defSnapshot.project
    let acquired: AcquiredPipelineWorktree | undefined
    let currentLease: WorktreeLease | undefined
    let diskReservationReleased = false
    let prepared = false
    let managedHandle: ManagedCommandHandle | undefined
    let executionCwd: string | undefined
    let verifiedHead: string | undefined
    let terminalStatus: PipelineRunStatus | undefined
    let settledError: string | undefined

    const releaseDiskOnce = () => {
      if (diskReservationReleased) return
      diskReservationReleased = true
      acquired?.releaseDiskReservation?.()
    }

    try {
      if (!checkoutPathSnapshot) {
        terminalStatus = 'failed'
        settledError = `项目 "${project}" 在本机未配置本地 checkout 路径 (hosts)`
        return
      }
      if (!this.leaseCoordinator) {
        terminalStatus = 'failed'
        settledError = 'lease_coordinator_unavailable: 未注入工作区租约协调器，无法执行隔离 checkout 流水线'
        return
      }
      if (isAborted()) {
        terminalStatus = 'cancelled'
        if (active.cancelledByDrain) settledError = DRAIN_CANCELLED_ERROR
        return
      }

      // 1. Consume the enqueue-fixed CheckoutPlan & verify repository identity before lease acquisition.
      setPhase('waiting_worktree')
      const fixedSnapshot = enqueuedCheckout ?? await this.captureCheckoutSnapshot(
        defSnapshot,
        run.runId,
        run.toSha,
        active.abortController.signal,
      )
      if (!fixedSnapshot.ok) {
        throw fixedSnapshot.error
      }
      const resolvedPlan = fixedSnapshot.resolvedPlan

      run.checkoutBranch = resolvedPlan.checkoutBranch
      if (resolvedPlan.checkoutRef !== undefined) {
        run.checkoutRef = resolvedPlan.checkoutRef
      }
      run.checkoutSha = resolvedPlan.checkoutSha
      this.store.upsertRun(run)
      void this.store.schedulePersist().catch(error => this.log('warn', 'pipeline state persist failed', error))
      this.enqueueRunUpdate(run)

      await this.verifyRepositoryIdentitySnapshot(fixedSnapshot, project, active.abortController.signal)

      if (isAborted()) {
        terminalStatus = 'cancelled'
        if (active.cancelledByDrain) settledError = DRAIN_CANCELLED_ERROR
        return
      }

      // 2. Acquire worktree lease (`waiting_worktree`).
      acquired = await this.leaseCoordinator.acquirePipelineWorktree({
        project,
        runId: run.runId,
        pipelineId: configSnapshot.id,
        plan: resolvedPlan.plan,
        branchOwnership: resolvedPlan.branchOwnership,
        signal: active.abortController.signal,
      })
      currentLease = acquired.lease
      run.worktreeId = acquired.worktreeId

      if (isAborted()) {
        terminalStatus = 'cancelled'
        if (active.cancelledByDrain) settledError = DRAIN_CANCELLED_ERROR
        return
      }

      // 3. Prepare isolated worktree (`preparing`).
      setPhase('preparing')
      this.store.upsertRun(run)
      void this.store.schedulePersist().catch(error => this.log('warn', 'pipeline state persist failed', error))
      this.enqueueRunUpdate(run)

      const prepTransition = await this.leaseCoordinator.transitionLease(
        project,
        acquired.worktreeId,
        currentLease,
        { phase: 'preparing' },
      )
      if (!prepTransition.applied) {
        throw new TicketError('cas_mismatch', `Worktree lease '${acquired.worktreeId}' changed before preparation.`)
      }
      currentLease = prepTransition.lease

      let preparedResult: Awaited<ReturnType<typeof prepareCheckoutWorktree>>
      try {
        preparedResult = await this.prepareWorktree(this.leaseCoordinator.manager, {
          project,
          worktreeId: acquired.worktreeId,
          plan: resolvedPlan.plan,
          lease: currentLease,
          pooled: acquired.pooled,
          signal: active.abortController.signal,
        })
      } finally {
        releaseDiskOnce()
      }

      prepared = true
      executionCwd = preparedResult.path
      verifiedHead = preparedResult.head
      run.checkoutSha = preparedResult.head

      if (isAborted()) {
        terminalStatus = 'cancelled'
        if (active.cancelledByDrain) settledError = DRAIN_CANCELLED_ERROR
        return
      }

      // 4. Pre-execution read-only review AFTER worktree is ready (inside executionCwd),
      //    strictly scoped to this run's actual checked-out snapshot.
      if (configSnapshot.review.length > 0) {
        const revTransition = await this.leaseCoordinator.transitionLease(
          project,
          acquired.worktreeId,
          currentLease,
          { phase: 'reviewing' },
        )
        if (!revTransition.applied) {
          throw new TicketError('cas_mismatch', `Worktree lease '${acquired.worktreeId}' changed before review.`)
        }
        currentLease = revTransition.lease

        run.status = 'reviewing'
        setPhase(undefined, 'reviewing')
        run.startedAt ??= this.now().toISOString()
        this.store.upsertRun(run)
        void this.store.schedulePersist().catch(error => this.log('warn', 'pipeline state persist failed', error))
        this.enqueueRunUpdate(run)

        if (!this.reviewRunner) {
          const reviewedAt = this.now().toISOString()
          const verdict = {
            status: 'failed' as const,
            checks: [...configSnapshot.review],
            summary: '未配置只读 Reviewer 执行器，已阻断命令执行',
            findings: [],
            reviewedAt,
            durationMs: 0,
          }
          run.review = verdict
          await this.store.writeReviewVerdict(run.runId, verdict)
          terminalStatus = 'failed'
          settledError = verdict.summary
          return
        }

        const sameTriggeredBranch = configSnapshot.trigger.kind === 'branch_change'
          && (resolvedPlan.checkoutRef ?? resolvedPlan.checkoutBranch) === configSnapshot.trigger.branch
          && run.toSha === verifiedHead

        const reviewOutcome = await this.reviewRunner({
          runId: run.runId,
          workspaceRoot: this.workspaceRoot,
          project,
          checkoutPath: executionCwd,
          pipeline: configSnapshot,
          checks: configSnapshot.review,
          branch: resolvedPlan.checkoutBranch,
          ...(sameTriggeredBranch && run.fromSha ? { fromSha: run.fromSha } : {}),
          toSha: verifiedHead,
          triggerReason: run.triggerReason,
          resultFilePath: this.store.reviewPiResultPath(run.runId),
          signal: active.abortController.signal,
        })

        run.review = reviewOutcome.verdict
        await this.store.writeReviewVerdict(run.runId, reviewOutcome.verdict)

        const systemLine = `[pipeline] pre-execution review (${reviewOutcome.verdict.checks.join(', ')}): ${reviewOutcome.verdict.status} - ${reviewOutcome.verdict.summary}\n`
        await this.appendSystemLogLine(run, systemLine)

        if (reviewOutcome.cancelled || isAborted()) {
          terminalStatus = 'cancelled'
          if (active.cancelledByDrain) settledError = DRAIN_CANCELLED_ERROR
          return
        }

        if (reviewOutcome.verdict.status !== 'passed') {
          terminalStatus = reviewOutcome.verdict.status === 'blocked' ? 'blocked' : 'failed'
          settledError = reviewOutcome.error ?? reviewOutcome.verdict.summary
          return
        }
      }

      if (isAborted()) {
        terminalStatus = 'cancelled'
        if (active.cancelledByDrain) settledError = DRAIN_CANCELLED_ERROR
        return
      }

      // 5. Secondary HEAD verification right before launching the managed process tree.
      const rechecked = await this.verifyIsolatedWorktreeHead(
        executionCwd,
        checkoutPathSnapshot,
        resolvedPlan.plan,
        active.abortController.signal,
      )
      verifiedHead = rechecked.head

      // 6. Build §5.3 environment using executionCwd for `${worktree}` interpolation.
      const declaredEnv = await resolveDeclaredEnv(executionCwd)
      if (isAborted()) {
        terminalStatus = 'cancelled'
        if (active.cancelledByDrain) settledError = DRAIN_CANCELLED_ERROR
        return
      }
      const commandEnv = buildPipelineCommandEnv({
        baseEnv: this.baseEnv(),
        declaredEnv,
        executionCwd,
        projectRoot: checkoutPathSnapshot,
        runId: run.runId,
        checkout: {
          worktreeId: acquired.worktreeId,
          branch: resolvedPlan.checkoutBranch,
          ...(resolvedPlan.checkoutRef !== undefined ? { ref: resolvedPlan.checkoutRef } : {}),
          sha: verifiedHead,
        },
        platform: this.managedProcessPlatform,
      })

      run.status = 'running'
      setPhase(undefined, 'running')
      run.startedAt ??= this.now().toISOString()
      this.store.upsertRun(run)
      await this.store.schedulePersist()
      this.enqueueRunUpdate(run)

      // 7. Launch managed process tree behind startup latch: persist pid/pgid BEFORE payload executes.
      const logPath = this.store.logPath(run.runId)
      const worktreeId = acquired.worktreeId
      managedHandle = await launchManagedCommand({
        runId: run.runId,
        command: configSnapshot.command,
        cwd: executionCwd,
        env: commandEnv,
        logPath,
        maxLogBytes: this.maxLogBytes,
        spawnFn: this.spawnFn,
        now: this.now,
        platform: this.managedProcessPlatform,
        isProcessGroupAlive: this.isProcessGroupAlive,
        signalProcessGroup: this.signalProcessGroup,
        windowsContainerController: this.windowsContainerController,
        stopGraceMs: this.managedStopGraceMs,
        exitConfirmPollMs: this.managedExitConfirmPollMs,
        exitConfirmTimeoutMs: this.managedExitConfirmTimeoutMs,
        onLogChunk: (payload) => this.enqueueLogChunk(run, payload),
        onError: (error) => this.log('warn', 'pipeline log writer error', { runId: run.runId, error }),
        onProcessRegistered: async ({ pid, pgid }) => {
          if (isAborted() || this.schedulingStopped || this.stopped) {
            if (this.schedulingStopped || this.stopped) active.cancelledByDrain = true
            throw new TicketError('cancelled', 'Pipeline run was cancelled before process latch opened.')
          }
          const runTransition = await this.leaseCoordinator!.transitionLease(
            project,
            worktreeId,
            currentLease!,
            { phase: 'running', pid, pgid },
          )
          if (!runTransition.applied) {
            throw new TicketError('cas_mismatch', `Worktree lease '${worktreeId}' changed before persisting pid/pgid.`)
          }
          currentLease = runTransition.lease
          run.pid = pid
          this.store.upsertRun(run)
          await this.store.schedulePersist()
          this.enqueueRunUpdate(run)
          // Re-check abort/drain AFTER async lease & state persistence and strictly BEFORE releasing startup latch.
          if (isAborted() || this.schedulingStopped || this.stopped) {
            if (this.schedulingStopped || this.stopped) active.cancelledByDrain = true
            throw new TicketError('cancelled', 'Pipeline run was cancelled while persisting pid/pgid before latch release.')
          }
          // Mark spawned only after pid/pgid are durably persisted and drain/abort rechecked.
          active.spawned = true
        },
      })

      if (managedHandle.pid !== undefined) {
        active.spawned = true
      }
      active.stopCommand = () => managedHandle!.stop()

      if (isAborted()) {
        await managedHandle.stop()
      }

      const result = await managedHandle.wait()
      run.exitCode = result.exitCode
      run.signal = result.signal
      if (result.error) {
        settledError = result.error
        run.error = result.error
      }

      const commandStatus = resolveCommandRunStatus({
        exitCode: result.exitCode,
        signal: result.signal,
        error: result.error,
        cancelled: isAborted(),
      })
      run.commandStatus = commandStatus
      terminalStatus = commandStatus
    } catch (error) {
      releaseDiskOnce()
      if (isAborted() || isAbortOrCancelledError(error)) {
        terminalStatus = 'cancelled'
        if (active.cancelledByDrain) settledError ??= DRAIN_CANCELLED_ERROR
      } else {
        terminalStatus = 'failed'
        settledError = formatCheckoutError(error)
        if (acquired && currentLease && !prepared) {
          const classified = classifyWorktreeError(error)
          if (classified.shouldQuarantine) {
            await this.leaseCoordinator?.quarantineSlot(project, acquired.worktreeId, classified.code, {
              expected: currentLease,
              detail: settledError,
            }).catch(() => {})
            // Prevent finally from rolling back an already-quarantined slot.
            currentLease = undefined
          }
        }
      }
    } finally {
      releaseDiskOnce()

      // 8. Confirm full managed process tree exit BEFORE releasing worktree lease.
      if (acquired && currentLease && this.leaseCoordinator) {
        setPhase('releasing')
        this.store.upsertRun(run)
        this.enqueueRunUpdate(run)

        let treeExitConfirmed = true
        if (managedHandle) {
          const confirmation = await managedHandle.confirmTreeExited()
          if (!confirmation.confirmed) {
            treeExitConfirmed = false
            const detail = confirmation.detail ?? 'Could not confirm managed process tree exit.'
            run.cleanupError = redactDiagnosticText(detail)
            await this.leaseCoordinator.quarantineSlot(
              project,
              acquired.worktreeId,
              'process_exit_unconfirmed',
              { expected: currentLease, detail },
            ).catch((quarantineErr) => {
              this.log('warn', 'failed to quarantine worktree after unconfirmed process exit', {
                runId: run.runId,
                worktreeId: acquired?.worktreeId,
                error: quarantineErr,
              })
            })
          }
        }

        if (treeExitConfirmed) {
          try {
            if (prepared) {
              const releaseResult = await this.leaseCoordinator.releasePipelineWorktree({
                project,
                worktreeId: acquired.worktreeId,
                lease: currentLease,
                expectedHead: verifiedHead,
              })
              if (releaseResult.cleanupError) {
                run.cleanupError = redactDiagnosticText(releaseResult.cleanupError)
              } else if (releaseResult.quarantined) {
                run.cleanupError = 'Worktree slot was quarantined during release.'
              }
            } else {
              await this.leaseCoordinator.rollbackLease(project, acquired.worktreeId, currentLease)
            }
          } catch (cleanupErr) {
            const detail = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
            run.cleanupError = redactDiagnosticText(detail)
            await this.leaseCoordinator.quarantineSlot(
              project,
              acquired.worktreeId,
              classifyWorktreeError(cleanupErr).code,
              { expected: currentLease, detail },
            ).catch(() => {})
          }
        }
      }

      const finishedAt = this.now().toISOString()
      delete run.phase
      run.status = terminalStatus ?? 'failed'
      if (settledError && !run.error) {
        run.error = settledError
      }
      run.finishedAt = finishedAt
      run.durationMs = this.computeDurationMs(run.startedAt ?? run.createdAt, finishedAt)

      this.store.upsertRun(run)
      await this.store.schedulePersist()
      this.enqueueRunUpdate(run)
      await this.flushBroadcasts()
      await this.notifyBark(run, configSnapshot.notify)
      await this.escalateFailure(run, configSnapshot.escalate_on_failure === true, checkoutPathSnapshot, true)
    }
  }

  private attachDetachedMonitor(
    run: PipelineRunSummary,
    notifyPolicy: PipelineNotifyPolicy,
    initialOffset: number,
    escalateOnFailure: boolean,
  ): void {
    const key = pipelineKey(run.project, run.pipelineId)
    const abortController = new AbortController()
    const monitor = createDetachedMonitor({
      runId: run.runId,
      pid: run.pid,
      logPath: run.logPath ?? this.store.logPath(run.runId),
      resultPath: this.store.resultPath(run.runId),
      initialOffset,
      pollMs: this.detachedPollMs,
      resultGraceMs: this.detachedResultGraceMs,
      now: this.now,
      isProcessAlive: this.checkProcessAlive,
      onLogChunk: (payload) => this.enqueueLogChunk(run, payload),
      onError: (error) => this.log('warn', 'reconciled detached pipeline monitor error', { runId: run.runId, error }),
    })

    let entry!: ActiveRunEntry
    const promise = monitor.wait()
      .then(async (result) => {
        if (!result) return
        await this.settleDetachedRun(run, notifyPolicy, result, escalateOnFailure)
      })
      .catch((error) => {
        this.log('warn', 'reconciled detached pipeline settlement failed', { runId: run.runId, error })
      })
      .finally(() => {
        this.clearActiveRun(entry)
      })

    entry = {
      runId: run.runId,
      pipelineKey: key,
      project: run.project,
      pipelineId: run.pipelineId,
      detached: true,
      isolatedCheckout: false,
      queued: false,
      spawned: true,
      blockingPhase: 'running',
      startedAtMs: Date.parse(run.startedAt ?? run.createdAt) || this.now().getTime(),
      abortController,
      cancelledByUser: false,
      cancelledByDrain: false,
      monitor,
      promise,
    }
    this.activeRuns.set(run.runId, entry)
    this.activeRunByPipeline.set(key, run.runId)
    this.markProjectRunning(run.project, run.runId)
  }

  private async settleReviewedRun(
    runState: PipelineRunSummary,
    verdict: PipelineReviewVerdict,
    notifyPolicy: PipelineNotifyPolicy,
    escalateOnFailure: boolean,
    checkoutPath?: string | null,
  ): Promise<void> {
    const current = this.store.getRun(runState.runId) ?? runState
    if (isTerminalRunStatus(current.status)) return

    const finishedAt = verdict.reviewedAt || this.now().toISOString()
    const status: 'blocked' | 'failed' = verdict.status === 'blocked' ? 'blocked' : 'failed'
    const updated: PipelineRunSummary = {
      ...current,
      status,
      review: verdict,
      error: current.error || verdict.summary,
      finishedAt,
      durationMs: this.computeDurationMs(current.startedAt ?? current.createdAt, finishedAt),
    }
    delete updated.phase

    this.store.upsertRun(updated)
    await this.store.schedulePersist()
    this.enqueueRunUpdate(updated)
    await this.flushBroadcasts()
    await this.notifyBark(updated, notifyPolicy)
    await this.escalateFailure(updated, escalateOnFailure, checkoutPath)
  }

  private async settleDetachedRun(
    runState: PipelineRunSummary,
    notifyPolicy: PipelineNotifyPolicy,
    result: DetachedRunResult,
    escalateOnFailure: boolean,
    checkoutPath?: string | null,
  ): Promise<void> {
    const current = this.store.getRun(runState.runId) ?? runState
    if (isTerminalRunStatus(current.status)) return

    const updated: PipelineRunSummary = {
      ...current,
      ...(result.pid !== undefined ? { pid: result.pid } : {}),
      exitCode: result.exitCode,
      signal: result.signal,
      finishedAt: result.finishedAt,
      durationMs: this.computeDurationMs(current.startedAt ?? current.createdAt, result.finishedAt),
      ...(result.error ? { error: result.error } : {}),
      commandStatus: resolveCommandRunStatus({
        exitCode: result.exitCode,
        signal: result.signal,
        error: result.error,
      }),
      status: resolveCommandRunStatus({
        exitCode: result.exitCode,
        signal: result.signal,
        error: result.error,
      }),
    }
    delete updated.phase

    this.store.upsertRun(updated)
    await this.store.schedulePersist()
    this.enqueueRunUpdate(updated)
    await this.flushBroadcasts()
    await this.notifyBark(updated, notifyPolicy)
    await this.escalateFailure(updated, escalateOnFailure, checkoutPath)
  }

  private async appendSystemLogLine(run: PipelineRunSummary, line: string): Promise<number> {
    const writer = new PipelineLogWriter(this.store.logPath(run.runId), {
      maxBytes: this.maxLogBytes,
      append: true,
      onError: (error) => this.log('warn', 'pipeline system log write error', { runId: run.runId, error }),
    })
    await writer.ready()
    const written = writer.write(line)
    await writer.close()
    if (written.acceptedText) {
      this.enqueueLogChunk(run, {
        stream: 'system',
        chunk: written.acceptedText,
        offset: written.offset,
      })
    }
    return writer.bytesWritten
  }

  // ─── 200ms Batch Throttled EventBus Broadcasting ──────────────────────

  private enqueueLogChunk(run: PipelineRunSummary, payload: PipelineLogChunkCallbackPayload): void {
    if (!payload.chunk) return
    let buffer = this.pendingLogs.get(run.runId)
    if (!buffer) {
      buffer = { project: run.project, pipelineId: run.pipelineId, segments: [] }
      this.pendingLogs.set(run.runId, buffer)
    }
    const last = buffer.segments[buffer.segments.length - 1]
    if (last && last.stream === payload.stream) {
      last.chunk += payload.chunk
    } else {
      buffer.segments.push({
        stream: payload.stream,
        chunk: payload.chunk,
        offset: payload.offset,
      })
    }
    this.armBroadcastTimer()
  }

  private enqueueRunUpdate(run: PipelineRunSummary): void {
    const branchSnapshot = this.branchWatcher?.getPipelineState(run.project, run.pipelineId)
    this.pendingRunUpdates.set(run.runId, {
      project: run.project,
      pipelineId: run.pipelineId,
      run: structuredClone(run),
      ...(branchSnapshot ? { pendingCoalesce: branchSnapshot.pendingCoalesce } : {}),
    })
    this.armBroadcastTimer()
  }

  private armBroadcastTimer(): void {
    if (this.broadcastTimer !== undefined) return
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = undefined
      void this.flushBroadcasts()
    }, this.broadcastThrottleMs)
    this.broadcastTimer.unref?.()
  }

  /** Flush all queued log chunks and run updates immediately through EventBus. */
  flushBroadcasts(): Promise<void> {
    if (this.broadcastTimer !== undefined) {
      clearTimeout(this.broadcastTimer)
      this.broadcastTimer = undefined
    }
    if (this.pendingLogs.size === 0 && this.pendingRunUpdates.size === 0) {
      return this.broadcastChain
    }

    const logEntries = [...this.pendingLogs.entries()]
    this.pendingLogs.clear()
    const runEntries = [...this.pendingRunUpdates.entries()]
    this.pendingRunUpdates.clear()

    const occurredAt = this.now().toISOString()

    this.broadcastChain = this.broadcastChain
      .catch(() => {})
      .then(async () => {
        for (const [runId, buffer] of logEntries) {
          for (const segment of buffer.segments) {
            const seq = this.logSeqByRun.get(runId) ?? 0
            this.logSeqByRun.set(runId, seq + 1)
            await this.eventBus.publish({
              id: randomUUID(),
              kind: 'pipeline.log.chunk',
              source: 'pipeline-service',
              severity: 'info',
              refs: { project: buffer.project },
              data: {
                workspace: this.workspaceRoot,
                project: buffer.project,
                pipelineId: buffer.pipelineId,
                runId,
                stream: segment.stream,
                chunk: segment.chunk,
                offset: segment.offset,
                seq,
              },
              occurredAt,
            })
          }
        }

        for (const [runId, update] of runEntries) {
          await this.eventBus.publish({
            id: randomUUID(),
            kind: 'pipeline.run.updated',
            source: 'pipeline-service',
            severity: update.run.status === 'failed' || update.run.status === 'blocked' ? 'warning' : 'info',
            refs: { project: update.project },
            data: {
              workspace: this.workspaceRoot,
              project: update.project,
              pipelineId: update.pipelineId,
              run: update.run,
              ...(update.pendingCoalesce !== undefined ? { pendingCoalesce: update.pendingCoalesce } : {}),
            },
            occurredAt,
          })
          if (isTerminalRunStatus(update.run.status)) {
            this.logSeqByRun.delete(runId)
          }
        }
      })

    return this.broadcastChain
  }

  // ─── Bark Notification Integration ────────────────────────────────────

  private async notifyBark(run: PipelineRunSummary, policy: PipelineNotifyPolicy): Promise<void> {
    if (policy === 'none') return
    const isFailure = run.status === 'failed' || run.status === 'blocked'
    const isSuccess = run.status === 'succeeded'
    if (policy === 'failure' && !isFailure) return
    if (policy === 'always' && !isFailure && !isSuccess) return

    const bark = this.readConfig?.()?.botAlerts?.bark
    if (!bark?.enabled || !bark.url?.trim()) return

    let title: string
    let body: string
    let level: BarkLevel

    if (run.status === 'blocked') {
      const checks = run.review?.checks.join('/') || 'review'
      title = sanitizeBarkText(`流水线审查阻断 · ${run.pipelineName}`, 60, '流水线审查阻断')
      const detail = run.review?.summary || run.error || '前置审查未通过'
      body = sanitizeBarkText(`项目 ${run.project}（${checks}）：${detail}`, 160, `项目 ${run.project} 前置审查未通过`)
      level = 'timeSensitive'
    } else if (run.status === 'failed') {
      title = sanitizeBarkText(`流水线执行失败 · ${run.pipelineName}`, 60, '流水线执行失败')
      const detail = run.exitCode !== undefined && run.exitCode !== null
        ? `退出码 ${run.exitCode}`
        : run.signal
          ? `信号 ${run.signal}`
          : run.error || '执行异常'
      body = sanitizeBarkText(`项目 ${run.project}（${detail}）`, 160, `项目 ${run.project} 执行失败`)
      level = 'timeSensitive'
    } else {
      title = sanitizeBarkText(`流水线执行成功 · ${run.pipelineName}`, 60, '流水线执行成功')
      const duration = formatDurationLabel(run.durationMs)
      body = sanitizeBarkText(`项目 ${run.project}（${run.triggerReason}，耗时 ${duration}）`, 160, `项目 ${run.project} 执行成功`)
      level = 'active'
    }

    const barkLog: BarkLog = (lvl, message, meta) => {
      this.log(lvl, message, meta)
    }

    try {
      const result = await this.sendBark(
        {
          url: bark.url,
          title,
          body,
          group: 'Wrenyard Pipeline',
          level,
        },
        { log: barkLog },
      )
      if (!result.ok) {
        this.log('warn', 'pipeline Bark notification failed', {
          project: run.project,
          pipelineId: run.pipelineId,
          runId: run.runId,
          code: result.code,
        })
      }
    } catch (error) {
      this.log('warn', 'pipeline Bark notification threw unexpectedly', {
        project: run.project,
        pipelineId: run.pipelineId,
        runId: run.runId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // ─── Project Bot Failure Escalation ───────────────────────────────────

  private async readCheckoutGitHead(
    checkoutPath: string,
    run: PipelineRunSummary,
    options: { needBranch: boolean; needSha: boolean },
  ): Promise<{ branch?: string; toSha?: string }> {
    const git = this.gitRunner ?? ((cwd, args) => runGit(cwd, args))
    let branch: string | undefined
    let toSha: string | undefined

    const readBranch = async (): Promise<void> => {
      if (!options.needBranch) return
      try {
        const res = await git(checkoutPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
        const candidate = res.stdout.trim()
        if (res.code === 0 && candidate && candidate !== 'HEAD') {
          branch = candidate
          return
        }
        this.log('warn', 'failed to read current git branch for pipeline failure escalation', {
          project: run.project,
          pipelineId: run.pipelineId,
          runId: run.runId,
          checkoutPath,
          code: res.code,
          stderr: res.stderr.trim(),
        })
      } catch (error) {
        this.log('warn', 'failed to read current git branch for pipeline failure escalation', {
          project: run.project,
          pipelineId: run.pipelineId,
          runId: run.runId,
          checkoutPath,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    const readHeadSha = async (): Promise<void> => {
      if (!options.needSha) return
      try {
        const res = await git(checkoutPath, ['rev-parse', 'HEAD'])
        const candidate = res.stdout.trim()
        if (res.code === 0 && PIPELINE_SHA_RE.test(candidate)) {
          toSha = candidate
          return
        }
        this.log('warn', 'failed to read HEAD SHA for pipeline failure escalation', {
          project: run.project,
          pipelineId: run.pipelineId,
          runId: run.runId,
          checkoutPath,
          code: res.code,
          stderr: res.stderr.trim(),
        })
      } catch (error) {
        this.log('warn', 'failed to read HEAD SHA for pipeline failure escalation', {
          project: run.project,
          pipelineId: run.pipelineId,
          runId: run.runId,
          checkoutPath,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    await Promise.all([readBranch(), readHeadSha()])
    return {
      ...(branch !== undefined ? { branch } : {}),
      ...(toSha !== undefined ? { toSha } : {}),
    }
  }

  private async buildFailureEscalationPayload(
    run: PipelineRunSummary,
    checkoutPath?: string | null,
    isolatedCheckout?: boolean,
  ): Promise<PipelineFailureEscalation> {
    let rawTail = ''
    let logTruncated = false
    try {
      const page = await this.store.readLogs({
        runId: run.runId,
        tailLines: PIPELINE_FAILURE_LOG_TAIL_LINES,
      })
      rawTail = page.content
      logTruncated = page.truncated
    } catch (error) {
      this.log('warn', 'failed to read pipeline log tail for failure escalation', {
        project: run.project,
        pipelineId: run.pipelineId,
        runId: run.runId,
        error: error instanceof Error ? error.message : String(error),
      })
    }

    // Redact credentials before truncation so secrets cannot split across a cut boundary.
    const redactedTail = redactDiagnosticText(rawTail).trimEnd()
    const logTail = redactString(redactedTail, PIPELINE_FAILURE_LOG_TAIL_MAX_CHARS)
    if (logTail.length < redactedTail.length) {
      logTruncated = true
    }

    const redactedError = run.error !== undefined
      ? redactString(redactDiagnosticText(run.error), 1_000)
      : undefined
    const reviewVerdict = redactReviewVerdict(run.review)
    const logPath = run.logPath ?? this.store.logPath(run.runId)

    const isIsolated = isolatedCheckout ?? Boolean(run.worktreeId || run.checkoutBranch || run.checkoutSha)
    let branch: string | undefined
    let fromSha: string | undefined
    let toSha: string | undefined

    if (isIsolated) {
      // Prioritize this run's fixed checkout snapshot and NEVER fall back to reading main repo HEAD.
      branch = run.checkoutBranch ?? run.branch
      toSha = run.checkoutSha ?? run.toSha
      const crossBranch = Boolean(
        run.branch
        && run.checkoutBranch
        && (run.checkoutRef ?? run.checkoutBranch) !== run.branch,
      )
      fromSha = crossBranch ? undefined : run.fromSha
    } else {
      branch = run.branch
      fromSha = run.fromSha
      toSha = run.toSha
      const needBranch = !branch
      const needSha = !toSha && !fromSha
      if (needBranch || needSha) {
        const resolvedCheckout = checkoutPath ?? this.definitions.get(pipelineKey(run.project, run.pipelineId))?.checkoutPath
        if (resolvedCheckout) {
          const head = await this.readCheckoutGitHead(resolvedCheckout, run, { needBranch, needSha })
          if (!branch && head.branch) {
            branch = head.branch
          }
          if (!toSha && !fromSha && head.toSha) {
            toSha = head.toSha
          }
        }
      }
    }

    return {
      pipelineKey: `${run.project}:${run.pipelineId}`,
      project: run.project,
      pipelineId: run.pipelineId,
      pipelineName: redactDiagnosticText(run.pipelineName),
      runId: run.runId,
      status: run.status === 'blocked' ? 'blocked' : 'failed',
      env: run.env,
      triggerKind: run.triggerType,
      triggerSource: run.triggerSource,
      triggerReason: redactDiagnosticText(run.triggerReason),
      ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
      ...(run.signal !== undefined ? { signal: run.signal } : {}),
      ...(redactedError !== undefined ? { error: redactedError } : {}),
      ...(reviewVerdict !== undefined ? { reviewVerdict } : {}),
      ...(branch !== undefined ? { branch } : {}),
      ...(fromSha !== undefined ? { fromSha } : {}),
      ...(toSha !== undefined ? { toSha } : {}),
      logPath,
      logTail,
      logTruncated,
      ...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
      ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
      ...(run.durationMs !== undefined ? { durationMs: run.durationMs } : {}),
    }
  }

  private async escalateFailure(
    run: PipelineRunSummary,
    escalateOnFailure: boolean,
    checkoutPath?: string | null,
    isolatedCheckout?: boolean,
  ): Promise<void> {
    if (!escalateOnFailure || (run.status !== 'failed' && run.status !== 'blocked') || !this.onFailureEscalation) return
    try {
      const payload = await this.buildFailureEscalationPayload(run, checkoutPath, isolatedCheckout)
      await this.onFailureEscalation(payload)
    } catch (error) {
      this.log('warn', 'pipeline failure escalation threw unexpectedly', {
        project: run.project,
        pipelineId: run.pipelineId,
        runId: run.runId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
