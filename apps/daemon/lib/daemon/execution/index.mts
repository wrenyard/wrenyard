/**
 * Domain-agnostic Agent Execution Facade (`AgentExecutor`).
 *
 * Accepts pure Custom Agent `AgentRunSpec` objects (zero business `role`),
 * routes `modelChain` candidates internally to private `PiDriver` / `AcpDriver`
 * backends by canonical client prefix, owns concurrency leasing, managed shell
 * registration, run-registry tracking, canonical `AgentEvent` broadcast, and
 * transparent cross-driver fallback/resume.
 */
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { ReasoningEffort } from '@wrenyard/models'
import { parseModelId } from '@wrenyard/protocol'
import type { WrenyardServiceConfig } from '../../config/types.mts'
import { mergeEnv } from '../../core/project/env.mts'
import type { Lease, ResourceBudgetManager } from '../../core/resources/budget-manager.mts'
import { BASH_TOKEN, BASH_URL, ManagedBashGateway } from '../../core/resources/managed-bash/gateway.mts'
import { cleanupWorktreeProcesses } from '../../core/resources/worktree-processes.mts'
import {
  DEFAULT_AGENT_TIMEOUT_MS,
  AgentExecutorError,
  validateAgentRunSpec,
  type AgentCancelReason,
  type AgentEvent,
  type AgentEventListener,
  type AgentFallbackAttempt,
  type AgentModelCandidate,
  type AgentModelSpec,
  type AgentRunHandle,
  type AgentRunOutcome,
  type AgentRunSpec,
  type ExecutionDriver,
  type InspectSessionTurnOptions,
  type PrepareResumeOptions,
  type SessionResumePreparation,
  type SessionTurnInspection,
} from './contract.mts'
import {
  AcpDriver,
  AcpRunError,
  acpFallbackAllowed,
  acpHandshake,
  classifyAcpFailure,
  defaultResolveAcpClient,
  discoverAcpCatalog,
  EventsLog,
  normalizeAcpCustomClients,
  summarizeAcpProbe,
  type AcpAttemptFailure,
  type AcpClientDefinition,
  type AcpClientProbe,
  type AcpDiscoveredModel,
  type AcpDiscoveryOptions,
  type AcpDiscoveryResult,
  type AcpResolvedSession,
  type AcpTransportFactory,
  type ProbeHandshakeResult,
} from './drivers/acp/index.mts'
import {
  buildPiArgs,
  discoverPiModels,
  inspectPi,
  matchPiModel,
  PI_BIN_ENV,
  PiDriver,
  PiRun,
  resolveBundledPiExecutable,
  resolvePiExecutable,
  sessionRefused,
  type ListPiModelsOptions,
  type PiAvailableModel,
  type PiModelList,
  type PiTransport,
  type PiTransportFactory,
  type PiTransportLaunch,
  type ResolvedPiExecutable,
  type ResolvePiOptions,
} from './drivers/pi/index.mts'
import { readCanonicalEvents } from './canonical-log.mts'
import { closeWindowsProcessProbe, RunRegistry, type ProcessIdentity, type RunRecord } from './run-registry.mts'
import { ifSessionFile } from './session-io.mts'
import { ToolEffects } from './tool-effects.mts'

export * from './contract.mts'
export {
  appendCanonicalEvent,
  appendCanonicalEvents,
  CanonicalEventLog,
  canonicalLogFingerprint,
  CanonicalEventNormalizer,
  countCanonicalToolCalls,
  countToolCallsFromEvents,
  elapsedBoundsFromEvents,
  extractFinalTextFromEvents,
  firstCanonicalEventTimestampAfter,
  hasCanonicalEvents,
  readCanonicalEvents,
  readCanonicalFinalText,
  readCanonicalRunFacts,
  readCanonicalSessionStats,
  readLegacyEventLogPage,
  summarizeCanonicalLog,
  type CanonicalEventPage,
  type CanonicalLogSummary,
  type CanonicalNormalizerOptions,
  type CanonicalSessionStats,
  type LegacyEventRecordPage,
  type ReadCanonicalEventsOptions,
} from './canonical-log.mts'
export {
  LiveTurns,
  messageKey,
  messageTimestamp,
  type StoredTail,
} from './live-turn.mts'
export {
  redactDiagnosticLineAsync,
  redactDiagnosticText,
  redactEvent,
  redactForLog,
  redactJson,
  redactJsonString,
  redactString,
  redactValue,
  SENSITIVE_KEYS,
} from './redaction.mts'
export {
  ownerAlive,
  PROBE_TIMEOUT_MS,
  processIdentity,
  runDirectory,
  runFileName,
  RunRegistry,
  type ProcessIdentity,
  type RunOwner,
  type RunRecord,
} from './run-registry.mts'
export {
  appendSessionRecord,
  ifSessionFile,
  readSessionJournal,
  replaceSessionFile,
  serializeSessionWrite,
  sessionFileExists,
  sessionFileLines,
  sessionLines,
} from './session-io.mts'
export {
  INTERRUPTED_TOOL_RESULT,
  ToolEffects,
} from './tool-effects.mts'
export {
  runUpstreamPause,
  savedUpstreamPause,
  upstreamPause,
} from './upstream-pause.mts'
export {
  acpFallbackAllowed,
  acpHandshake,
  buildPiArgs,
  classifyAcpFailure,
  discoverAcpCatalog,
  discoverPiModels,
  EventsLog,
  inspectPi,
  matchPiModel,
  normalizeAcpCustomClients,
  PI_BIN_ENV,
  resolveBundledPiExecutable,
  resolvePiExecutable,
  summarizeAcpProbe,
  type AcpAttemptFailure,
  type AcpClientDefinition,
  type AcpClientProbe,
  type AcpDiscoveredModel,
  type AcpDiscoveryOptions,
  type AcpDiscoveryResult,
  type AcpTransportFactory,
  type ListPiModelsOptions,
  type PiAvailableModel,
  type PiModelList,
  type PiTransport,
  type PiTransportFactory,
  type PiTransportLaunch,
  type ProbeHandshakeResult,
  type ResolvedPiExecutable,
  type ResolvePiOptions,
}

/** Check whether an execution error indicates the backend refused to open a resumed session. */
export function isSessionRefusedError(error: unknown): boolean {
  return sessionRefused(error)
}

export interface AgentExecutorOptions {
  /** Optional live config reader for executor-level defaults (timeout, ACP client registry, ACP initialize timeout). */
  readonly readConfig?: () => Partial<Pick<WrenyardServiceConfig, 'router' | 'acp' | 'models'>>
  readonly resolveReasoningEfforts?: (model: string) => Promise<readonly ReasoningEffort[] | undefined>
  /** Base environment for executable lookup and child processes; defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv
  /** Optional Pi executable resolver override (primarily for tests). */
  readonly resolvePiExecutable?: (env: NodeJS.ProcessEnv) => Promise<string>
  /** Alias for `resolvePiExecutable`. */
  readonly resolveExecutable?: (env: NodeJS.ProcessEnv) => Promise<string>
  /** Resolves an ACP client id to the executable to launch; `undefined` when not installed. */
  readonly resolveAcpClient?: (client: string, env: NodeJS.ProcessEnv) => Promise<AcpClientDefinition | undefined>
  /** Replaces the Pi child-process spawn for in-process tests. */
  readonly piTransport?: PiTransportFactory
  /** Replaces the ACP stdio spawn for in-process tests. */
  readonly acpTransport?: AcpTransportFactory
  /** Optional static daemon process identity override for in-process tests (avoids `ps` subprocesses). */
  readonly processIdentity?: ProcessIdentity
  /** Optional custom execution drivers (defaults to internal `[AcpDriver, PiDriver]`). */
  readonly drivers?: readonly ExecutionDriver[]
  readonly budget?: ResourceBudgetManager
  readonly log?: (level: 'info' | 'warn', message: string, meta?: unknown) => void
}

export interface AgentRunOptions {
  /** Capacity reserved before dispatch, transferred to this run. */
  readonly reservation?: Lease
  /** Attached before spawn so it observes every canonical `AgentEvent` of the run. */
  readonly onEvent?: AgentEventListener
  readonly beforeSpawn?: () => void | Promise<void>
  readonly signal?: AbortSignal
}

interface ChainScope {
  lease?: Lease
}

function normalizeCandidate(entry: AgentModelSpec): AgentModelCandidate {
  if (typeof entry === 'string') {
    const parsed = parseModelId(entry)
    return { model: entry, reasoningEffort: parsed?.thinkingLevel ?? 'default' }
  }
  const parsed = parseModelId(entry.model)
  return {
    ...entry,
    reasoningEffort: entry.reasoningEffort ?? parsed?.thinkingLevel ?? 'default',
  }
}

function interruptedLaunch(cause?: unknown): AgentExecutorError {
  return new AgentExecutorError('run_interrupted', 'the agent launch was interrupted before spawn', { cause })
}

function validateExecutorSpec(spec: AgentRunSpec): void {
  try {
    validateAgentRunSpec(spec)
  } catch (error) {
    throw new AgentExecutorError('invalid_spec', error instanceof Error ? error.message : String(error))
  }
  if (!isAbsolute(spec.cwd)) {
    throw new AgentExecutorError('invalid_spec', 'cwd must be an absolute path')
  }
  if (spec.meta.resultFilePath !== undefined && !isAbsolute(spec.meta.resultFilePath)) {
    throw new AgentExecutorError('invalid_spec', 'resultFilePath must be an absolute path')
  }
}

export function shouldCleanupWorktree(spec: Pick<AgentRunSpec, 'cleanupWorktreePath'>): boolean {
  return Boolean(spec.cleanupWorktreePath?.trim())
}

async function cleanupRunWorktree(
  spec: AgentRunSpec,
  log: NonNullable<AgentExecutorOptions['log']>,
  activePids: () => ReadonlySet<number> = () => new Set(),
): Promise<void> {
  if (!shouldCleanupWorktree(spec)) return
  try {
    await cleanupWorktreeProcesses(spec.cleanupWorktreePath!, { excludePids: activePids() })
  } catch (error) {
    log('warn', 'worktree process cleanup failed', { runId: spec.meta.runId, worktree: spec.cleanupWorktreePath, error: String(error) })
  }
}

export async function settleAgentRun(
  wait: Promise<unknown>,
  cleanup: () => Promise<void>,
  release: () => void,
  log: NonNullable<AgentExecutorOptions['log']>,
  runId: string,
): Promise<void> {
  let failed = false
  let failure: unknown
  try {
    await wait
  } catch (error) {
    failed = true
    failure = error
  }
  release()
  try {
    await cleanup()
  } catch (error) {
    log('warn', 'worktree process cleanup failed', { runId, error: String(error) })
  }
  if (failed) log('warn', 'agent run settlement failed', { runId, error: String(failure) })
}

type ManagedRun = AgentRunHandle & { pause?(graceMs: number): void }

function chainedHandle(
  first: ManagedRun,
  initialListener?: AgentEventListener,
): ManagedRun & { swap: (next: ManagedRun) => void; setResult: (promise: Promise<AgentRunOutcome>) => void } {
  let current = first
  let settled!: Promise<AgentRunOutcome>
  const listeners = new Set<AgentEventListener>()
  if (initialListener) listeners.add(initialListener)
  const relay: AgentEventListener = event => {
    for (const listener of [...listeners]) listener(event)
  }
  first.subscribe(relay)
  return {
    get runId() { return current.runId },
    get pid() { return current.pid },
    get model() { return current.model },
    cancel: reason => current.cancel(reason),
    pause: graceMs => current.pause?.(graceMs),
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    get result() { return settled },
    swap(next) {
      current = next
      next.subscribe(relay)
    },
    setResult(value: Promise<AgentRunOutcome>) {
      settled = value
    },
  }
}

interface PersistedRunResult {
  readonly runId?: string
  readonly driver?: 'pi' | 'acp'
  readonly model?: string
  readonly sessionHandle?: string
  readonly eventsLog?: string
  readonly exitCode?: number
  readonly cancelled?: boolean
  readonly timedOut?: boolean
  readonly error?: string
  readonly finishedAt?: number
}

interface ResolvedSessionContext extends AcpResolvedSession {
  readonly driver: 'pi' | 'acp'
  readonly record?: RunRecord
  readonly eventsLog?: string
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

async function readPersistedRunResult(
  resultFile: string,
  expectedRunId?: string,
  expectedSessionHandle?: string,
): Promise<PersistedRunResult | undefined> {
  const raw = await ifSessionFile(() => readFile(resultFile, 'utf8'))
  if (!raw) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return undefined }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const obj = parsed as Record<string, unknown>
  const attempts = Array.isArray(obj.attempts)
    ? obj.attempts.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
    : []
  const lastAttempt = attempts.at(-1)

  const fileRunId = asNonEmptyString(obj.run_id)
  const sessionHandle = asNonEmptyString(obj.session_handle)
    ?? asNonEmptyString(obj.acp_session_id)
    ?? asNonEmptyString(obj.pi_session_id)
    ?? asNonEmptyString(lastAttempt?.session_handle)
    ?? asNonEmptyString(lastAttempt?.acp_session_id)

  if (expectedRunId && fileRunId && fileRunId !== expectedRunId) {
    if (!expectedSessionHandle || sessionHandle !== expectedSessionHandle) return undefined
  }

  const rawDriver = obj.driver === 'acp' || obj.driver === 'pi' ? obj.driver : undefined
  const hasAcpId = Boolean(asNonEmptyString(obj.acp_session_id) || asNonEmptyString(lastAttempt?.acp_session_id))
  const driver: 'pi' | 'acp' | undefined = rawDriver ?? (hasAcpId ? 'acp' : undefined)
  const model = asNonEmptyString(obj.model) ?? asNonEmptyString(lastAttempt?.model)
  const eventsLog = asNonEmptyString(obj.events_log) ?? asNonEmptyString(lastAttempt?.events_log)
  const finishedAtRaw = asNonEmptyString(obj.finished_at)
  const finishedAt = finishedAtRaw && Number.isFinite(Date.parse(finishedAtRaw)) ? Date.parse(finishedAtRaw) : undefined

  return {
    ...(fileRunId ? { runId: fileRunId } : {}),
    ...(driver ? { driver } : {}),
    ...(model ? { model } : {}),
    ...(sessionHandle ? { sessionHandle } : {}),
    ...(eventsLog ? { eventsLog } : {}),
    ...(typeof obj.exit_code === 'number' && Number.isFinite(obj.exit_code) ? { exitCode: obj.exit_code } : {}),
    ...(typeof obj.cancelled === 'boolean' ? { cancelled: obj.cancelled } : {}),
    ...(typeof obj.timed_out === 'boolean' ? { timedOut: obj.timed_out } : {}),
    ...(asNonEmptyString(obj.error) ? { error: asNonEmptyString(obj.error) } : {}),
    ...(finishedAt !== undefined ? { finishedAt } : {}),
  }
}

function extractCanonicalRunMeta(events: readonly AgentEvent[], runId?: string): {
  readonly driver?: 'pi' | 'acp'
  readonly model?: string
  readonly sessionHandle?: string
} {
  const matched = runId && events.some(event => event.runId === runId)
    ? events.filter(event => event.runId === runId)
    : events
  let driver: 'pi' | 'acp' | undefined
  let model: string | undefined
  let sessionHandle: string | undefined
  for (let i = matched.length - 1; i >= 0; i--) {
    const event = matched[i]!
    if (event.type === 'run.started') {
      if (!driver && (event.driver === 'acp' || event.driver === 'pi')) driver = event.driver
      if (!model && event.model) model = event.model
      if (!sessionHandle && event.sessionHandle) sessionHandle = event.sessionHandle
    } else if (event.type === 'run.ended') {
      if (!model && event.model) model = event.model
      if (!sessionHandle && event.sessionHandle) sessionHandle = event.sessionHandle
    }
    if (driver && model && sessionHandle) break
  }
  return {
    ...(driver ? { driver } : {}),
    ...(model ? { model } : {}),
    ...(sessionHandle ? { sessionHandle } : {}),
  }
}

/**
 * Daemon-owned domain-agnostic agent executor.
 * Routes every `AgentRunSpec` internally across `AcpDriver` and `PiDriver`
 * based on `modelChain` client identifiers, with zero business `role` branching.
 */
export class AgentExecutor {
  private readonly runs = new Map<string, ManagedRun>()
  private readonly opening = new Map<string, { stop: () => void; done: Promise<void> }>()
  private readonly settlements = new Set<Promise<unknown>>()
  private readonly runSettlements = new Map<string, Promise<void>>()
  private readonly registry: RunRegistry
  private readonly agentEventListeners = new Set<AgentEventListener>()
  private readonly env: NodeJS.ProcessEnv
  private readonly log: NonNullable<AgentExecutorOptions['log']>
  private readonly bashGateway?: ManagedBashGateway
  private readonly piDriver: PiDriver
  private readonly acpDriver: AcpDriver
  private readonly customDrivers: readonly ExecutionDriver[]
  private shutdownPromise?: Promise<void>
  private closed = false

  constructor(private readonly options: AgentExecutorOptions = {}) {
    this.env = options.env ?? process.env
    this.registry = new RunRegistry(this.env, options.processIdentity)
    this.log = options.log ?? (() => {})
    if (options.budget) {
      this.bashGateway = new ManagedBashGateway(
        options.budget,
        this.registry,
        (runId, queued) => {
          const live = this.runs.get(runId)
          if (live instanceof PiRun) live.setBashQueued(queued)
        },
        this.log,
      )
    }
    this.piDriver = new PiDriver({
      env: this.env,
      registry: this.registry,
      resolveExecutable: options.resolvePiExecutable ?? options.resolveExecutable,
      resolveReasoningEfforts: options.resolveReasoningEfforts,
      transport: options.piTransport,
      budget: options.budget,
      log: this.log,
    })
    const resolveAcpClient = options.resolveAcpClient
      ?? ((client, env) => defaultResolveAcpClient(this.options.readConfig?.().acp?.clients, env)(client))
    this.acpDriver = new AcpDriver({
      env: this.env,
      registry: this.registry,
      resolveClient: resolveAcpClient,
      transport: options.acpTransport,
      initializeTimeoutMs: () => this.options.readConfig?.().router?.acpInitializeTimeoutMs,
      log: this.log,
    })
    this.customDrivers = options.drivers ?? []
  }

  get managesBash(): boolean { return this.bashGateway !== undefined }

  async startManagedBash(): Promise<void> { await this.bashGateway?.start() }

  /** Live runs, including any currently being admitted or spawned. */
  get activeCount(): number {
    return new Set([...this.runs.keys(), ...this.opening.keys()]).size
  }

  get(runId: string): AgentRunHandle | undefined {
    return this.runs.get(runId)
  }

  has(runId: string): boolean {
    return this.runs.has(runId) || this.opening.has(runId)
  }

  recoverOrphans(): Promise<void> { return this.registry.sweep() }

  runRecord(workspace: string, runId: string): Promise<RunRecord | undefined> {
    return this.registry.read(workspace, runId)
  }

  acknowledge(workspace: string, runId: string): Promise<void> {
    return this.registry.remove(workspace, runId)
  }

  toolEffects(workspace: string, runId: string): ToolEffects {
    return new ToolEffects(workspace, runId, this.env)
  }

  private async resolveSessionContext(
    options: {
      readonly workspace?: string
      readonly runId?: string
      readonly sessionHandle?: string
      readonly storageDir?: string
      readonly resultFile?: string
      readonly eventsLog?: string
      readonly model?: string
    },
    needEvents: boolean,
  ): Promise<ResolvedSessionContext> {
    const record = options.workspace && options.runId
      ? await this.registry.read(options.workspace, options.runId)
      : undefined
    const candidateResultFile = options.resultFile
      ?? (record?.result_file || undefined)
      ?? (options.storageDir ? join(options.storageDir, 'result.json') : undefined)
    const result = candidateResultFile
      ? await readPersistedRunResult(candidateResultFile, options.runId, options.sessionHandle ?? record?.session.id)
      : undefined
    const eventsLog = options.eventsLog
      ?? record?.events_log
      ?? result?.eventsLog
      ?? (options.storageDir ? join(options.storageDir, 'events.jsonl') : undefined)

    let events: readonly AgentEvent[] | undefined
    let eventMeta: ReturnType<typeof extractCanonicalRunMeta> | undefined
    const driverKnown = Boolean(record?.driver ?? result?.driver)
    if (eventsLog && (needEvents || !driverKnown || !(record?.session.id ?? result?.sessionHandle ?? options.sessionHandle))) {
      const page = await readCanonicalEvents({ path: eventsLog, limit: 100_000 })
      if (page.events.length > 0) {
        events = page.events
        eventMeta = extractCanonicalRunMeta(page.events, options.runId)
      }
    }

    const explicitDriver = record?.driver ?? result?.driver ?? eventMeta?.driver
    const inferredModel = result?.model ?? eventMeta?.model ?? options.model
    const driver: 'pi' | 'acp' = explicitDriver
      ?? (inferredModel && this.acpDriver.canHandle(inferredModel) ? 'acp' : 'pi')
    const sessionHandle = record?.session.id ?? result?.sessionHandle ?? eventMeta?.sessionHandle ?? options.sessionHandle

    return {
      driver,
      ...(record ? { record } : {}),
      ...(result ? { result } : {}),
      ...(eventsLog ? { eventsLog } : {}),
      ...(events ? { events } : {}),
      ...(sessionHandle ? { sessionHandle } : {}),
      ...(inferredModel ? { model: inferredModel } : {}),
    }
  }

  /**
   * Prepare an interrupted or archived session for resumption.
   * For ACP runs (including archived runs removed from RunRegistry) this preserves
   * the ACP session handle for native `session/load`; for Pi runs it delegates
   * privately to `PiDriver`'s session repair.
   */
  async prepareResume(options: PrepareResumeOptions): Promise<SessionResumePreparation | undefined> {
    const resolved = await this.resolveSessionContext(options, false)
    if (resolved.driver === 'acp') {
      return this.acpDriver.prepareResume(options, resolved)
    }
    return this.piDriver.prepareResume(options, this.toolEffects(options.workspace, options.runId), resolved.record)
  }

  /**
   * Inspect the latest turn state of a persisted session without exposing
   * driver-private storage or session-file formats to upper layers.
   */
  async inspectSessionTurn(options: InspectSessionTurnOptions): Promise<SessionTurnInspection> {
    const resolved = await this.resolveSessionContext(options, true)
    if (resolved.driver === 'acp') {
      return this.acpDriver.inspectSessionTurn(options, resolved)
    }
    const piOptions = resolved.eventsLog && !options.eventsLog
      ? { ...options, eventsLog: resolved.eventsLog }
      : options
    return this.piDriver.inspectSessionTurn(piOptions)
  }

  isSessionRefusedError(error: unknown): boolean {
    return isSessionRefusedError(error)
  }

  /** Observe every canonical `AgentEvent` emitted by any execution driver. */
  subscribe(listener: AgentEventListener): () => void {
    this.agentEventListeners.add(listener)
    return () => { this.agentEventListeners.delete(listener) }
  }

  /** Alias for `subscribe` for canonical `AgentEvent` observers. */
  subscribeAgentEvents(listener: AgentEventListener): () => void {
    return this.subscribe(listener)
  }

  /**
   * Execute a neutral `AgentRunSpec`.
   * Dispatches `spec.modelChain` internally to `AcpDriver` or `PiDriver` based
   * on canonical client prefixes, handling ACP pre-output fallback transparently.
   */
  async run(spec: AgentRunSpec, options: AgentRunOptions = {}): Promise<AgentRunHandle> {
    if (this.closed) throw new AgentExecutorError('runtime_closed', 'the agent executor is shutting down')
    validateExecutorSpec(spec)
    if (this.has(spec.meta.runId)) {
      throw new AgentExecutorError('run_active', `run ${spec.meta.runId} is already active`)
    }
    const timeoutMs = spec.timeoutMs ?? this.options.readConfig?.().router?.workerTimeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS
    const normalizedSpec: AgentRunSpec = { ...spec, timeoutMs }
    const candidates = normalizedSpec.modelChain.map(normalizeCandidate)
    const primary = candidates[0]!

    // Custom injected drivers take precedence when provided.
    const customDriver = this.customDrivers.find(driver => driver.canHandle(primary.model))
    if (customDriver) {
      return this.runCustomDriver(customDriver, normalizedSpec, options)
    }

    // If the primary candidate targets ACP, walk the full modelChain so pre-output
    // failures transparently fall back along subsequent ACP or Pi candidates.
    if (this.acpDriver.canHandle(primary.model)) {
      return this.runChain(normalizedSpec, options, candidates)
    }

    return this.launchCandidate(normalizedSpec, options, primary)
  }

  private async runCustomDriver(
    driver: ExecutionDriver,
    spec: AgentRunSpec,
    options: AgentRunOptions,
  ): Promise<AgentRunHandle> {
    const runId = spec.meta.runId
    const handle = await driver.run(spec, {
      signal: options.signal,
      beforeSpawn: options.beforeSpawn,
      onEvent: event => {
        options.onEvent?.(event)
        this.broadcastAgentEvent(event)
      },
    })
    this.runs.set(runId, handle)
    const settle = settleAgentRun(
      handle.result,
      () => cleanupRunWorktree(spec, this.log, () => this.activePids()),
      () => { this.runs.delete(runId) },
      this.log,
      runId,
    )
    this.runSettlements.set(runId, settle)
    void settle.finally(() => {
      if (this.runSettlements.get(runId) === settle) this.runSettlements.delete(runId)
    })
    return handle
  }

  /**
   * Walk an ACP-primary `modelChain` under one runId and one shared concurrency lease.
   * Pre-output ACP failures transparently fall back to the next candidate (ACP or Pi).
   */
  private async runChain(
    spec: AgentRunSpec,
    options: AgentRunOptions,
    chain: readonly AgentModelCandidate[],
  ): Promise<AgentRunHandle> {
    const attempts: AgentFallbackAttempt[] = []
    const scope: ChainScope = {}
    const note = (candidate: AgentModelCandidate, failure: AcpAttemptFailure, error: unknown) => {
      attempts.push({ model: candidate.model, error: error instanceof Error ? error.message : String(error) })
      this.log('warn', 'acp attempt failed before output; falling back', {
        runId: spec.meta.runId,
        model: candidate.model,
        failure,
        error: attempts.at(-1)!.error,
      })
    }

    const launchNext = async (startIndex: number): Promise<{ handle: ManagedRun; index: number }> => {
      for (let index = startIndex; index < chain.length; index++) {
        const candidate = chain[index]!
        try {
          const handle = await this.launchCandidate(spec, options, candidate, scope)
          return { handle, index }
        } catch (error) {
          if (error instanceof AgentExecutorError || options.signal?.aborted) throw error
          const failure = error instanceof AcpRunError ? error.failure : classifyAcpFailure(error, false)
          if (!acpFallbackAllowed(failure)) throw error
          note(candidate, failure, error)
        }
      }
      throw new AgentExecutorError(
        'spawn_failed',
        `every model of the chain failed: ${attempts.map(a => `${a.model}: ${a.error}`).join('; ')}`,
      )
    }

    let first: { handle: ManagedRun; index: number }
    try {
      first = await launchNext(0)
    } catch (error) {
      scope.lease?.release()
      throw error
    }

    const handle = chainedHandle(first.handle)
    const settled = (async (): Promise<AgentRunOutcome> => {
      let current = first.handle
      let currentIndex = first.index
      for (;;) {
        const settlement = this.runSettlements.get(spec.meta.runId)
        let outcome: AgentRunOutcome
        try {
          outcome = await current.result
        } catch (error) {
          if (!(error instanceof AcpRunError) || !acpFallbackAllowed(error.failure) || options.signal?.aborted) throw error
          note(chain[currentIndex]!, error.failure, error)
          await settlement?.catch(() => undefined)
          const next = await launchNext(currentIndex + 1)
          current = next.handle
          currentIndex = next.index
          handle.swap(current)
          continue
        }
        return attempts.length
          ? { ...outcome, fallbackUsed: true, fallbackAttempts: [...attempts] }
          : outcome
      }
    })()

    const outcome = settled.finally(() => scope.lease?.release())
    void outcome.catch(() => undefined)
    handle.setResult(outcome)
    return handle
  }

  private async launchCandidate(
    spec: AgentRunSpec,
    options: AgentRunOptions,
    candidate: AgentModelCandidate,
    chain?: ChainScope,
  ): Promise<ManagedRun> {
    if (this.closed) throw new AgentExecutorError('runtime_closed', 'the agent executor is shutting down')
    const runId = spec.meta.runId
    const workspace = spec.meta.workspace ?? spec.cwd
    if (this.has(runId)) throw new AgentExecutorError('run_active', `run ${runId} is already active`)

    const useAcp = this.acpDriver.canHandle(candidate.model)
    const acpResolved = useAcp
      ? await this.acpDriver.resolveClientForModel(candidate.model, mergeEnv(this.env, spec.env))
      : undefined

    const admission = new AbortController()
    const signal = options.signal ? AbortSignal.any([admission.signal, options.signal]) : admission.signal
    let finishOpening!: () => void
    const done = new Promise<void>(resolve => { finishOpening = resolve })
    this.opening.set(runId, { done, stop: () => admission.abort() })

    const checkAdmission = () => {
      if (signal.aborted) throw interruptedLaunch(signal.reason)
    }

    let record: RunRecord | undefined
    let unregisterBash: (() => Promise<void>) | undefined
    let lease: Lease | undefined

    try {
      checkAdmission()
      const resumeHandle = spec.session?.handle ?? spec.sessionHandle
      const sessionDir = useAcp ? undefined : this.piDriver.resolveSessionDir(spec)
      record = await this.registry.start(workspace, {
        run_id: runId,
        owner: spec.meta.owner ?? { kind: 'session', ref: runId },
        cwd: spec.cwd,
        session: { id: resumeHandle, ...(sessionDir ? { dir: sessionDir } : {}) },
        result_file: spec.meta.resultFilePath ?? '',
        driver: useAcp ? 'acp' : 'pi',
        ...(spec.meta.eventsLog ? { events_log: spec.meta.eventsLog } : {}),
        repair_mode: spec.session?.repairMode,
        can_truncate: spec.session?.canTruncate,
        ...(spec.tools?.managedShell ? { managed_bash: true } : {}),
      })
      if (!record) throw new AgentExecutorError('run_active', `run ${runId} is already active`)
      checkAdmission()

      const budget = this.options.budget
      if (spec.concurrency?.requireBudget && !budget) {
        throw new AgentExecutorError('invalid_spec', 'this run requires a resource budget')
      }

      let activeSpec = spec
      if (spec.tools?.managedShell && !spec.tools.managedShell.externalGateway) {
        const gateway = this.bashGateway
        if (!gateway) throw new AgentExecutorError('invalid_spec', 'managed shell requires a resource budget')
        const { owner } = spec.tools.managedShell
        const env: NodeJS.ProcessEnv = { ...this.env, WRENYARD_SCOPE: spec.env?.WRENYARD_SCOPE ?? 'agent' }
        const { url, token } = await gateway.register(
          {
            root: spec.cwd,
            workspace,
            record,
            owner: { ...owner, priority: spec.concurrency?.priority ?? spec.meta.priority, class: 'worker', runId },
            env: mergeEnv(env, spec.env),
          },
          new ToolEffects(workspace, runId, this.env),
        )
        unregisterBash = () => gateway.unregister(runId)
        checkAdmission()
        activeSpec = { ...spec, env: { ...spec.env, [BASH_URL]: url, [BASH_TOKEN]: token } }
      }

      const reservation = options.reservation
      if (reservation) {
        const expectedTodoId = spec.meta.labels?.todoId ?? spec.meta.owner?.ref
        if (!reservation.active || reservation.pool !== 'pi-worker' || (reservation.owner.todoId && expectedTodoId && reservation.owner.todoId !== expectedTodoId)) {
          throw new AgentExecutorError('invalid_spec', 'Invalid compute reservation')
        }
      }

      if (budget || reservation) {
        const interactive = spec.concurrency?.pool === 'interactive'
        const pool = interactive ? 'reviewer' : 'pi-worker'
        const budgetClass = spec.concurrency?.budgetClass ?? (interactive ? 'bot' : 'worker')
        const ticketKey = spec.meta.labels?.ticketKey ?? spec.env?.WRENYARD_TICKET_KEY ?? spec.retentionTicketKeys?.[0] ?? spec.meta.owner?.ref
        lease = chain?.lease ?? reservation ?? await budget!.acquire(
          pool,
          {
            class: budgetClass,
            ...(spec.concurrency?.flow ? { flow: spec.concurrency.flow } : {}),
            priority: spec.concurrency?.priority ?? spec.meta.priority,
            ticketKey,
            runId,
          },
          { signal },
        )
        if (chain) chain.lease = lease
        checkAdmission()
      }

      const run: ManagedRun = useAcp
        ? await this.acpDriver.execute(
            activeSpec,
            {
              candidate,
              record,
              unregisterBash,
              broadcastAgentEvent: event => this.broadcastAgentEvent(event),
              onEvent: options.onEvent,
              beforeSpawn: options.beforeSpawn,
              onRunCreated: created => { this.runs.set(runId, created) },
              signal,
            },
            acpResolved!.client,
            acpResolved!.targetModel,
          )
        : await this.piDriver.execute(activeSpec, {
            candidate,
            record,
            lease,
            unregisterBash,
            broadcastAgentEvent: event => this.broadcastAgentEvent(event),
            onEvent: options.onEvent,
            beforeSpawn: options.beforeSpawn,
            onRunCreated: created => { this.runs.set(runId, created) },
            signal,
          })

      if (signal.aborted) {
        await run.cancel('shutdown').catch(error => this.log('warn', 'agent launch cleanup failed', error))
        throw interruptedLaunch(signal.reason)
      }

      const release = () => {
        if (!chain) lease?.release()
        this.runs.delete(runId)
      }
      const settle = settleAgentRun(
        run.result,
        () => cleanupRunWorktree(activeSpec, this.log, () => this.activePids()),
        release,
        this.log,
        runId,
      )
      this.runSettlements.set(runId, settle)
      void settle.finally(() => {
        if (this.runSettlements.get(runId) === settle) this.runSettlements.delete(runId)
      })
      return run
    } catch (error) {
      if (!chain) lease?.release()
      await unregisterBash?.().catch(cleanupError => this.log('warn', 'agent launch cleanup failed', cleanupError))
      this.runs.delete(runId)
      const launchWasInterrupted = error instanceof AgentExecutorError && error.code === 'run_interrupted'
      if (signal.aborted || launchWasInterrupted) {
        if (record) {
          record.state = 'interrupted'
          await this.registry.write(workspace, record).catch(cleanupError => this.log('warn', 'agent launch cleanup failed', cleanupError))
        }
        throw launchWasInterrupted ? error : interruptedLaunch(signal.reason)
      }
      if (record) await this.registry.remove(workspace, runId, record).catch(() => undefined)
      throw error
    } finally {
      this.opening.delete(runId)
      finishOpening()
    }
  }

  /**
   * Pause one run at its next turn boundary, or after `graceMs` at the latest.
   * Returns false for an unknown or finished run. Does not wait for the stop.
   */
  pause(runId: string, graceMs: number): boolean {
    const run = this.runs.get(runId)
    if (!run) return false
    run.pause?.(this.bashGateway?.queuedOnly(runId) ? 0 : graceMs)
    return true
  }

  /** Stop one run as a daemon shutdown does, so its owner can resume later. */
  interrupt(runId: string): Promise<void> {
    return this.cancel(runId, 'shutdown')
  }

  /** Cancel one run with the given reason. Unknown or finished runs are a no-op. */
  async cancel(runId: string, reason: AgentCancelReason): Promise<void> {
    const opening = this.opening.get(runId)
    opening?.stop()
    const settlement = this.runSettlements.get(runId)
    await Promise.all([opening?.done, this.runs.get(runId)?.cancel(reason), settlement])
  }

  /** Keep a caller's settlement work within the executor's shutdown boundary. */
  trackSettlement<T>(pending: Promise<T>): Promise<T> {
    this.settlements.add(pending)
    const remove = () => { this.settlements.delete(pending) }
    void pending.then(remove, remove)
    return pending
  }

  /** Kill every live process group and wait for each run to settle. Idempotent. */
  shutdown(): Promise<void> {
    this.closed = true
    this.shutdownPromise ??= (async () => {
      const openings = [...this.opening.values()]
      for (const opening of openings) opening.stop()
      const runs = [...this.runs.values()]
      await Promise.allSettled([
        ...openings.map(opening => opening.done),
        ...runs.map(run => run.cancel('shutdown')),
        ...this.runSettlements.values(),
      ])
      while (this.settlements.size) await Promise.allSettled(this.settlements)
      await this.bashGateway?.close()
      await closeWindowsProcessProbe()
    })()
    return this.shutdownPromise
  }

  private activePids(): Set<number> {
    const pids = new Set<number>()
    for (const run of this.runs.values()) {
      if (run.pid && run.pid > 0) pids.add(run.pid)
    }
    return pids
  }

  private broadcastAgentEvent(event: AgentEvent): void {
    for (const listener of [...this.agentEventListeners]) {
      try { listener(event) } catch (error) { this.log('warn', 'agent event subscriber failed', error) }
    }
  }
}
