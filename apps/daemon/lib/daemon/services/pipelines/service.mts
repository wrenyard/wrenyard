import { randomUUID } from 'node:crypto'
import { hostname as osHostname } from 'node:os'
import { resolveWrenyardPipelinesDir } from '@wrenyard/paths'
import {
  PIPELINE_SKIP_EXIT_CODE,
  type PipelineConfig,
  type PipelineListParams,
  type PipelineListResult,
  type PipelineLogStream,
  type PipelineLogsParams,
  type PipelineLogsResult,
  type PipelineNotifyPolicy,
  type PipelineReviewVerdict,
  type PipelineRunsParams,
  type PipelineRunsResult,
  type PipelineRunSummary,
  type PipelineScheduleTrigger,
  type PipelineStopParams,
  type PipelineStopResult,
  type PipelineSummary,
  type PipelineToggleParams,
  type PipelineToggleResult,
  type PipelineTriggerParams,
  type PipelineTriggerResult,
  type PipelineTriggerSource,
} from '@wrenyard/protocol/pipeline'
import type { WrenyardServiceConfig } from '../../../config/types.mts'
import { mergeEnv, projectEnv } from '../../../core/project/env.mts'
import { discoverProjectsAsync, resolveHostPath, type ProjectNode } from '../../../core/project/loader.mts'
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
  createDetachedMonitor,
  DETACHED_RESULT_GRACE_MS,
  isProcessAlive,
  launchAttachedCommand,
  launchDetachedCommand,
  stopDetachedProcess,
  type DetachedMonitorHandle,
  type PipelineLogChunkCallbackPayload,
  type PipelineSpawnFn,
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
const ATTACHED_RESTART_INTERRUPTED_ERROR = '守护进程重启中断'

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
}

interface ActiveRunEntry {
  runId: string
  pipelineKey: string
  project: string
  pipelineId: string
  detached: boolean
  queued: boolean
  abortController: AbortController
  cancelledByUser: boolean
  monitor?: DetachedMonitorHandle
  stopCommand?: () => Promise<void>
  promise: Promise<void>
  resolveQueued?: () => void
}

interface QueuedProjectRun {
  def: DiscoveredPipeline
  initialRun: PipelineRunSummary
  active: ActiveRunEntry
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
  private readonly resolveProjectEnv: (workspaceRoot: string, projectId: string, checkoutPath: string) => Promise<Record<string, string>>
  private readonly checkProcessAlive: (pid: number) => boolean
  private readonly terminateDetachedProcess: (pid: number) => Promise<boolean>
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
    this.resolveProjectEnv = options.resolveProjectEnv ?? ((root, projectId, checkout) => projectEnv(root, projectId, checkout))
    this.checkProcessAlive = options.isProcessAlive ?? isProcessAlive
    this.terminateDetachedProcess = options.stopDetachedProcess ?? stopDetachedProcess
    this.canRun = options.canRun ?? (() => true)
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

  /** Run 7-day retention cleanup asynchronously. */
  runRetentionCleanup(): Promise<{ removedRunIds: string[]; removedFiles: string[] }> {
    const task = this.store.cleanupExpired(this.now().getTime(), this.retentionMs)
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

    const { run } = this.launchPipelineRun(def, {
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
      for (const config of pipelines) {
        const key = pipelineKey(projectId, config.id)
        this.definitions.set(key, {
          key,
          project: projectId,
          config: structuredClone(config),
          local: config.env === envName,
          checkoutPath,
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
      this.launchPipelineRun(def, {
        triggerSource: 'schedule',
        triggerReason: `定时触发 (${label})`,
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

    const { promise } = this.launchPipelineRun(def, {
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

  private launchPipelineRun(
    def: DiscoveredPipeline,
    trigger: {
      triggerSource: PipelineTriggerSource
      triggerReason: string
      branch?: string
      fromSha?: string
      toSha?: string
      branchChangeKind?: PipelineRunSummary['branchChangeKind']
    },
  ): { run: PipelineRunSummary; promise: Promise<void> } {
    const runId = this.generateRunId()
    const createdAt = this.now().toISOString()
    const logPath = this.store.logPath(runId)

    const initialRun: PipelineRunSummary = {
      runId,
      project: def.project,
      pipelineId: def.config.id,
      pipelineName: def.config.name,
      env: def.config.env,
      status: 'queued',
      triggerType: def.config.trigger.kind,
      triggerSource: trigger.triggerSource,
      triggerReason: trigger.triggerReason,
      ...(trigger.branch ? { branch: trigger.branch } : {}),
      ...(trigger.fromSha ? { fromSha: trigger.fromSha } : {}),
      ...(trigger.toSha ? { toSha: trigger.toSha } : {}),
      ...(trigger.branchChangeKind ? { branchChangeKind: trigger.branchChangeKind } : {}),
      detached: def.config.detached,
      createdAt,
      logPath,
    }

    this.store.upsertRun(initialRun)
    void this.store.schedulePersist().catch(error => this.log('warn', 'pipeline state persist failed', error))
    this.enqueueRunUpdate(initialRun)

    const abortController = new AbortController()
    const activeEntry: ActiveRunEntry = {
      runId,
      pipelineKey: def.key,
      project: def.project,
      pipelineId: def.config.id,
      detached: def.config.detached,
      queued: false,
      abortController,
      cancelledByUser: false,
      promise: Promise.resolve(),
    }
    this.activeRuns.set(runId, activeEntry)
    this.activeRunByPipeline.set(def.key, runId)

    if (this.isProjectRunning(def.project)) {
      activeEntry.queued = true
      let resolveQueued!: () => void
      const promise = new Promise<void>((resolve) => {
        resolveQueued = resolve
      })
      activeEntry.resolveQueued = resolveQueued
      activeEntry.promise = promise

      let queue = this.projectQueues.get(def.project)
      if (!queue) {
        queue = []
        this.projectQueues.set(def.project, queue)
      }
      queue.push({ def, initialRun, active: activeEntry })
      return { run: structuredClone(initialRun), promise }
    }

    const promise = this.startRunExecution(def, initialRun, activeEntry)
    activeEntry.promise = promise

    return { run: structuredClone(initialRun), promise }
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
  ): Promise<void> {
    activeEntry.queued = false
    this.markProjectRunning(def.project, activeEntry.runId)

    return this.executeRun(def, initialRun, activeEntry)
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
    if (this.stopped || this.isProjectRunning(project)) return
    const queue = this.projectQueues.get(project)
    if (!queue || queue.length === 0) return

    while (queue.length > 0 && !this.stopped && !this.isProjectRunning(project)) {
      const next = queue.shift()!
      if (queue.length === 0) {
        this.projectQueues.delete(project)
      }
      if (next.active.cancelledByUser || next.active.abortController.signal.aborted) {
        continue
      }
      if (this.activeRuns.get(next.active.runId) !== next.active) {
        continue
      }
      void this.startRunExecution(next.def, next.initialRun, next.active)
      break
    }
  }

  private async cancelQueuedRun(
    active: ActiveRunEntry,
    fallback?: PipelineRunSummary,
  ): Promise<PipelineRunSummary | undefined> {
    active.cancelledByUser = true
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
      }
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

  private async executeRun(
    def: DiscoveredPipeline,
    runState: PipelineRunSummary,
    active: ActiveRunEntry,
  ): Promise<void> {
    const run = structuredClone(runState)

    const failEarly = async (message: string, status: 'failed' | 'blocked' = 'failed') => {
      const finishedAt = this.now().toISOString()
      run.status = status
      run.error = message
      run.finishedAt = finishedAt
      run.durationMs = this.computeDurationMs(run.startedAt ?? run.createdAt, finishedAt)
      this.store.upsertRun(run)
      await this.store.schedulePersist()
      this.enqueueRunUpdate(run)
      await this.flushBroadcasts()
      await this.notifyBark(run, def.config.notify)
      await this.escalateFailure(run, def.config.escalate_on_failure === true, def.checkoutPath)
    }

    if (!def.checkoutPath) {
      await failEarly(`项目 "${def.project}" 在本机未配置本地 checkout 路径 (hosts)`)
      return
    }

    let logInitialOffset = 0

    // 1. Pre-execution security/privacy review gate.
    if (def.config.review.length > 0) {
      run.status = 'reviewing'
      run.startedAt = this.now().toISOString()
      this.store.upsertRun(run)
      void this.store.schedulePersist().catch(error => this.log('warn', 'pipeline state persist failed', error))
      this.enqueueRunUpdate(run)

      if (!this.reviewRunner) {
        const reviewedAt = this.now().toISOString()
        const verdict = {
          status: 'failed' as const,
          checks: [...def.config.review],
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
        checkoutPath: def.checkoutPath,
        pipeline: def.config,
        checks: def.config.review,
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

      if (reviewOutcome.cancelled || active.cancelledByUser || active.abortController.signal.aborted) {
        const finishedAt = this.now().toISOString()
        run.status = 'cancelled'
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

    if (active.cancelledByUser || active.abortController.signal.aborted) {
      const finishedAt = this.now().toISOString()
      run.status = 'cancelled'
      run.finishedAt = finishedAt
      run.durationMs = this.computeDurationMs(run.startedAt ?? run.createdAt, finishedAt)
      this.store.upsertRun(run)
      await this.store.schedulePersist()
      this.enqueueRunUpdate(run)
      await this.flushBroadcasts()
      return
    }

    // 2. Resolve project env + host env and execute in-place inside checkoutPath.
    const declaredEnv = await this.resolveProjectEnv(this.workspaceRoot, def.project, def.checkoutPath)
    if (active.cancelledByUser || active.abortController.signal.aborted) {
      const finishedAt = this.now().toISOString()
      run.status = 'cancelled'
      run.finishedAt = finishedAt
      run.durationMs = this.computeDurationMs(run.startedAt ?? run.createdAt, finishedAt)
      this.store.upsertRun(run)
      await this.store.schedulePersist()
      this.enqueueRunUpdate(run)
      await this.flushBroadcasts()
      return
    }
    const commandEnv = mergeEnv(this.baseEnv(), declaredEnv)

    run.status = 'running'
    run.startedAt ??= this.now().toISOString()
    this.store.upsertRun(run)
    await this.store.schedulePersist()
    this.enqueueRunUpdate(run)

    const logPath = this.store.logPath(run.runId)

    // 3a. Detached execution (`detached: true`): independent process group + unref() + result file.
    if (def.config.detached) {
      const resultPath = this.store.resultPath(run.runId)
      const launched = await launchDetachedCommand({
        runId: run.runId,
        command: def.config.command,
        cwd: def.checkoutPath,
        env: commandEnv,
        logPath,
        resultPath,
        maxLogBytes: this.maxLogBytes,
        spawnFn: this.spawnFn,
      })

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
        def.config.notify,
        detachedResult,
        def.config.escalate_on_failure === true,
        def.checkoutPath,
      )
      return
    }

    // 3b. Attached execution (`detached: false`): stream stdout/stderr via async WriteStream.
    const handle = await launchAttachedCommand({
      runId: run.runId,
      command: def.config.command,
      cwd: def.checkoutPath,
      env: commandEnv,
      logPath,
      maxLogBytes: this.maxLogBytes,
      spawnFn: this.spawnFn,
      now: this.now,
      onLogChunk: (payload) => this.enqueueLogChunk(run, payload),
      onError: (error) => this.log('warn', 'pipeline log writer error', { runId: run.runId, error }),
    })

    active.stopCommand = () => handle.stop()
    if (handle.pid !== undefined) {
      run.pid = handle.pid
      this.store.upsertRun(run)
      void this.store.schedulePersist().catch(error => this.log('warn', 'pipeline state persist failed', error))
      this.enqueueRunUpdate(run)
    }

    if (active.cancelledByUser || active.abortController.signal.aborted) {
      await handle.stop()
    }

    const result = await handle.wait()
    run.exitCode = result.exitCode
    run.signal = result.signal
    run.finishedAt = result.finishedAt
    run.durationMs = this.computeDurationMs(run.startedAt ?? run.createdAt, result.finishedAt)
    if (result.error) {
      run.error = result.error
    }

    run.status = resolveCommandRunStatus({
      exitCode: result.exitCode,
      signal: result.signal,
      error: result.error,
      cancelled: active.cancelledByUser || active.abortController.signal.aborted,
    })

    this.store.upsertRun(run)
    await this.store.schedulePersist()
    this.enqueueRunUpdate(run)
    await this.flushBroadcasts()
    await this.notifyBark(run, def.config.notify)
    await this.escalateFailure(run, def.config.escalate_on_failure === true, def.checkoutPath)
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
      queued: false,
      abortController,
      cancelledByUser: false,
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
      status: resolveCommandRunStatus({
        exitCode: result.exitCode,
        signal: result.signal,
        error: result.error,
      }),
    }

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

    let branch = run.branch
    const fromSha = run.fromSha
    let toSha = run.toSha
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
  ): Promise<void> {
    if (!escalateOnFailure || (run.status !== 'failed' && run.status !== 'blocked') || !this.onFailureEscalation) return
    try {
      const payload = await this.buildFailureEscalationPayload(run, checkoutPath)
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
