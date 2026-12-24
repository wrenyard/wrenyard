import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { constants as osConstants } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { finished as streamFinished } from 'node:stream/promises'
import { isPiBinaryMissing, piLaunchCommand, resolveBundledPiExecutable } from '@wrenyard/client-pi'
import { releaseProcessGate, signalProcessTree, type ProcessWork } from '@wrenyard/execution'
import { resolveReasoningEffort, type ReasoningEffort } from '@wrenyard/models'
import { boundWindowsOutputDrain, childHasExited, closeExitedWindowsOutput, signalChildFallback, spawnWindowsGated } from '../../adapters/shell/process.mts'
import { posixGateShell } from '../../adapters/shell/shell.mts'
import { resolveRoleLaunchModel, type ModelRoleSlot } from '../../config/endpoint.mts'
import { DEFAULT_COMPACTION_THRESHOLD_TOKENS, type ModelChoice, type WrenyardServiceConfig } from '../../config/types.mts'
import { mergeEnv } from '../../core/project/env.mts'
import type { Lease, LeaseOwner, ResourceBudgetManager } from '../../core/resources/budget-manager.mts'
import { BASH_TOKEN, BASH_URL, ManagedBashGateway } from '../../core/resources/managed-bash/gateway.mts'
import { formatSkillIndex, type WorkspaceSkill } from '../../core/workspace/skills.mts'
import { upstreamPause } from './upstream-pause.mts'
import { LineSplitter } from './line-splitter.mts'
import { DEFAULT_REVIEWER_MAX_TOOL_CALLS, reviewerBudgetExtension } from './reviewer-budget.mts'
import { closeWindowsProcessProbe, RunRegistry, type RunOwner, type RunRecord } from './run-registry.mts'
import { completedWorkerTurn, findPiSession, piSessionContainsUserPrompt, repairSessionTail } from './session-repair.mts'
import { ToolEffects } from './tool-effects.mts'
import { workerCompactionExtension } from './worker-compaction.mts'
import { instructionExtension } from './instruction-extension.mts'
import { cleanupWorktreeProcesses } from '../../core/resources/worktree-processes.mts'

/**
 * Unified pi execution for Bot turns, Router workers and Ticket working
 * sessions. Every launch runs one detached `pi --mode json` process group with
 * stdin ignored, pushes structured events to subscribers and writes a final
 * result file. The session file pi writes itself is the only record of a run.
 * Every launch loads a managed extension that caps its context at the
 * configured compaction threshold (default 200,000 tokens),
 * without touching the user's Pi settings.
 */

/** Magpie is the endpoint provider pi resolves every static role model against. */
export const PI_PROVIDER = 'magpie'
/** Environment override for the pi executable, checked before bundled and PATH lookup. */
export const PI_BIN_ENV = 'WRENYARD_PI_BIN'

export interface PiLaunchSpec {
  readonly runId: string
  readonly workspace?: string
  readonly owner?: RunOwner
  readonly upstreamPauses?: number
  readonly repairMode?: RunRecord['repair_mode']
  readonly canTruncate?: boolean
  /** Interactive sessions without a role use the default model slot. */
  readonly role?: ModelRoleSlot
  readonly work?: ProcessWork
  readonly cwd: string
  /** Explicitly marks a run whose cwd is an independently bound managed worktree. */
  readonly worktreePath?: string
  readonly priority?: LeaseOwner['priority']
  readonly prompt: string
  readonly readOnly?: boolean
  readonly systemPrompt?: string
  /** Attach an existing file to the initial message via Pi's `@file` syntax. */
  readonly promptFile?: string
  /** Full Router task, retained across pauses for a Worker that cannot receive it inline. */
  readonly workerPromptPath?: string
  readonly resumeSessionId?: string
  /** Continue the most recent turn in a directory owned by one work session. */
  readonly sessionDir?: string
  /** Use this directory for a fresh session or a resume by ID. */
  readonly sessionDirectory?: string
  readonly modelOverride?: string
  readonly reasoningEffortOverride?: ReasoningEffort
  /** Daemon-provided tool extension and system instructions for a bot turn. */
  readonly bot?: PiBotOptions
  /** The Router coding worker's managed bash extension. */
  readonly managedBash?: { extension: string; owner: Pick<LeaseOwner, 'ticketKey' | 'todoId'> }
  /** The Router coding worker's evidence submission extension. */
  readonly workerEvidence?: { extension: string }
  /** Approved instructions for the system prompt index and coding session tool. */
  readonly instructions?: readonly WorkspaceSkill[]
  readonly env?: Record<string, string>
  readonly timeoutMs?: number
  /** Reserve a `pi-worker` lease for this coding session before it spawns. Router Workers hold their slot lease instead. */
  readonly lease?: 'pi-worker'
  /** Ticket owners of a one-shot channel bot run. An empty list marks a standalone run. */
  readonly retentionTicketKeys?: readonly string[]
  readonly resultFilePath: string
}

export interface PiBotOptions {
  readonly extension: string
  readonly tools: readonly string[]
  readonly system: string
  readonly sessionDir: string
  /** Load only the supplied tool extension and daemon-provided instructions. */
  readonly isolated?: boolean
  /** A recovered bot can start a fresh session in its usual conversation directory. */
  readonly freshSession?: boolean
}

export interface PiRunResult {
  readonly exitCode: number
  readonly piSessionId?: string
  readonly model: string
  readonly reasoningEffort: ReasoningEffort
  readonly signal?: NodeJS.Signals
  readonly outputStarted: boolean
  readonly timedOut: boolean
  readonly cancelled: boolean
  readonly cancelReason?: PiCancelReason
  /** A pause that hit its grace period before the turn ended. */
  readonly pauseForced?: boolean
  readonly upstreamPause?: ReturnType<typeof upstreamPause>
  /** Terminal error pi reported, when the run did not finish cleanly. */
  readonly error?: string
}

export interface PiRuntimeHandle {
  readonly runId: string
  /** Process-group leader of the pi process. */
  readonly pid: number
  readonly model: string
  wait(): Promise<PiRunResult>
  /** Kill the process group for `reason`. */
  kill(reason: PiCancelReason): Promise<void>
  subscribe(listener: PiRuntimeListener): () => void
}

/**
 * Why a run was cancelled. A person stopped a `user` run. `shutdown` and `pause` are the daemon's
 * stops that a later launch resumes. A reviewer spent its `reviewer_budget`. Any other stop by the
 * daemon is `system`, such as a Router worker whose ticket left in progress.
 */
export type PiCancelReason = 'user' | 'shutdown' | 'pause' | 'reviewer_budget' | 'system'

export type PiRuntimeEvent =
  | { readonly type: 'attempt.started'; readonly runId: string; readonly attempt: number; readonly model: string; readonly reasoningEffort: ReasoningEffort; readonly pid: number; readonly owner: RunOwner }
  | { readonly type: 'record'; readonly runId: string; readonly attempt: number; readonly record: Readonly<Record<string, unknown>> }
  | { readonly type: 'attempt.finished'; readonly runId: string; readonly attempt: number; readonly model: string; readonly exitCode: number; readonly signal?: NodeJS.Signals; readonly outputStarted: boolean; readonly failed: boolean; readonly error?: string }
  | { readonly type: 'finished'; readonly runId: string; readonly result: PiRunResult }

export type PiRuntimeListener = (event: PiRuntimeEvent) => void

export type PiRuntimeErrorCode = 'pi_binary_missing' | 'pi_spawn_failed' | 'pi_runtime_closed' | 'pi_run_interrupted' | 'pi_run_active' | 'pi_invalid_launch'

export class PiRuntimeError extends Error {
  constructor(readonly code: PiRuntimeErrorCode, message: string, options?: ErrorOptions) {
    super(`${code}: ${message}`, options)
    this.name = 'PiRuntimeError'
  }
}

export interface PiRuntimeServiceOptions {
  /** Live config read on every launch, so role slots follow config edits. */
  readonly readConfig: () => Pick<WrenyardServiceConfig, 'models' | 'router'>
  readonly resolveReasoningEfforts?: (model: string) => Promise<readonly ReasoningEffort[] | undefined>
  /** Base environment for executable lookup and children; defaults to process.env. */
  readonly env?: NodeJS.ProcessEnv
  readonly resolveExecutable?: (env: NodeJS.ProcessEnv) => Promise<string>
  readonly budget?: ResourceBudgetManager
  readonly log?: (level: 'info' | 'warn', message: string, meta?: unknown) => void
}

export interface PiLaunchOptions {
  /** Capacity reserved before the Router claims a ticket, transferred to this run. */
  readonly reservation?: Lease
  /** Attached before the process spawns, so it observes every event of the run. */
  readonly onEvent?: PiRuntimeListener
  readonly beforeSpawn?: () => void | Promise<void>
  readonly signal?: AbortSignal
}

/**
 * Locate the pi executable using `@wrenyard/client-pi`'s bundled-first
 * discovery (`WRENYARD_PI_BIN` -> `Resources/pi/bin/pi` -> `PATH`).
 */
export async function resolvePiExecutable(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  try {
    const { executable } = await resolveBundledPiExecutable({ env })
    return executable
  } catch (error) {
    if (isPiBinaryMissing(error)) {
      throw new PiRuntimeError('pi_binary_missing', `pi was not found via ${PI_BIN_ENV}, the bundled runtime or PATH`)
    }
    throw error
  }
}

/** pi's `--thinking` level for a Wrenyard effort; `default` leaves pi's own default. */
function thinkingLevel(effort: ReasoningEffort): string | undefined {
  if (effort === 'default') return undefined
  return effort === 'none' ? 'off' : effort
}

// Windows starts the native executable or Pi's JS entry through Node, so the
// CreateProcess limit of 32,767 UTF-16 units applies even behind an npm .cmd
// shim. The budget leaves room for quoting and, on every platform, keeps each
// argument under Linux's 128 KiB limit in UTF-8.
const PI_COMMAND_LINE_BUDGET = 30_000

/** Upper bound for libuv's Windows quoting, including a separator or the final NUL. */
function windowsArgLength(arg: string): number {
  const quoted = arg.length === 0 || /[ \t"]/.test(arg)
  if (!quoted) return arg.length + 1
  let length = arg.length + 3
  for (const char of arg) if (char === '"' || char === '\\') length++
  return length
}

function windowsCommandLineLength(command: string, args: readonly string[]): number {
  return args.reduce((length, arg) => length + windowsArgLength(arg), windowsArgLength(command))
}

/**
 * pi argv for one attempt. The prompt stays a single argv entry, so no shell
 * ever parses ticket text. A resume opens the session by id (`--session`):
 * pi's `-r` is an interactive picker that takes no id. `generatedPromptFile`
 * is the file the runtime moved the prompt into, attached before the short
 * text that remains in place of the prompt.
 */
export function piArgs(input: Pick<PiLaunchSpec, 'prompt' | 'promptFile' | 'systemPrompt' | 'resumeSessionId' | 'sessionDir' | 'sessionDirectory' | 'bot' | 'managedBash' | 'workerEvidence' | 'readOnly' | 'env' | 'instructions' | 'owner'> & { model: string; reasoningEffort: ReasoningEffort }, generatedPromptFile?: string): string[] {
  const thinking = thinkingLevel(input.reasoningEffort)
  const ticketScope = input.env?.WRENYARD_SCOPE === 'ticket'
  const isolatedBot = input.bot && (input.bot.isolated || ticketScope)
  const isolatedTask = input.owner?.kind === 'bot-task'
  const instruction = input.instructions ? ',instruction' : ''
  return [
    '--provider', PI_PROVIDER,
    '--model', input.model,
    ...(thinking ? ['--thinking', thinking] : []),
    '--mode', 'json',
    ...(input.readOnly || ticketScope || isolatedBot || isolatedTask ? ['--no-extensions', '--no-mcp'] : []),
    // A read-only reviewer keeps its Pi session only to resume it later; it never gains a write tool.
    ...(input.readOnly ? [...(input.sessionDirectory || input.resumeSessionId ? [] : ['--no-session']), '--tools', `read,grep,find,ls${instruction}`] : []),
    ...(input.readOnly || isolatedBot || isolatedTask ? ['--no-context-files'] : []),
    ...(input.readOnly || input.instructions || isolatedBot || isolatedTask ? ['--no-skills'] : []),
    ...(input.systemPrompt ? ['--append-system-prompt', input.systemPrompt] : []),
    ...(input.sessionDir ? ['--continue', '--session-dir', input.sessionDir] : []),
    ...(input.sessionDirectory && !input.sessionDir && !input.bot ? ['--session-dir', input.sessionDirectory] : []),
    ...(input.bot && !input.resumeSessionId && !input.bot.freshSession ? ['--continue'] : []),
    ...(input.bot ? ['--extension', input.bot.extension, '--tools', input.bot.tools.join(','),
      '--system-prompt', input.bot.system, '--session-dir', input.bot.sessionDir] : []),
    ...(input.managedBash ? ['--extension', input.managedBash.extension, '--tools', `read,bash,edit,write,grep,find,ls${instruction}${input.workerEvidence ? ',evidence' : ''}`] : []),
    ...(!input.managedBash && input.workerEvidence ? ['--tools', `read,bash,edit,write,grep,find,ls${instruction},evidence`] : []),
    ...(input.resumeSessionId ? ['--session', input.resumeSessionId] : []),
    // A prompt that begins with '-' must not be parsed as a pi option.
    '-p', ...(input.promptFile ? [`@${input.promptFile}`] : []), ...(generatedPromptFile ? [`@${generatedPromptFile}`] : []),
    ...(input.prompt.startsWith('-') ? ['--'] : []), input.prompt,
  ]
}

function stringField(record: Record<string, unknown> | undefined, key: string): string {
  const value = record?.[key]
  return typeof value === 'string' ? value : ''
}

function objectField(record: Record<string, unknown> | undefined, key: string): Record<string, unknown> | undefined {
  const value = record?.[key]
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

const FAILED_STOP_REASONS = new Set(['error', 'aborted'])

/** The directory pi was told to keep the session of a launch in, if any; else pi derives one from its working directory. */
function sessionDirectory(spec: Pick<PiLaunchSpec, 'bot' | 'sessionDir' | 'sessionDirectory' | 'env'>): string | undefined {
  return spec.bot?.sessionDir ?? spec.sessionDir ?? spec.sessionDirectory ?? spec.env?.PI_CODING_AGENT_SESSION_DIR
}

/** Visible assistant text or a tool call; thinking alone is not effective output. */
function hasAssistantOutput(message: Record<string, unknown> | undefined): boolean {
  if (!message || stringField(message, 'role') !== 'assistant') return false
  const content = message.content
  if (typeof content === 'string') return content.trim() !== ''
  if (!Array.isArray(content)) return false
  return content.some((block) => {
    if (!block || typeof block !== 'object') return false
    const entry = block as Record<string, unknown>
    const type = stringField(entry, 'type')
    if (type === 'text') return stringField(entry, 'text').trim() !== ''
    return type === 'toolCall' || type === 'tool_use'
  })
}

interface AttemptObservation {
  outputStarted: boolean
  piSessionId?: string
  error?: string
  diagnostic?: string
}

/** Fold one pi JSON record into what the result needs. */
function observeRecord(state: AttemptObservation, record: Record<string, unknown>): void {
  const type = stringField(record, 'type')
  if (type === 'session') {
    const id = stringField(record, 'id')
    if (id) state.piSessionId = id
    return
  }
  if (type === 'tool_execution_start' || type === 'tool_execution_end') {
    state.outputStarted = true
    return
  }
  if (type === 'message_update' || type === 'message_end') {
    const message = objectField(record, 'message')
    if (hasAssistantOutput(message)) state.outputStarted = true
    if (type !== 'message_end' || stringField(message, 'role') !== 'assistant') return
    const stopReason = (stringField(record, 'stopReason') || stringField(message, 'stopReason')).toLowerCase()
    const errorMessage = stringField(record, 'errorMessage') || stringField(message, 'errorMessage')
    state.error = errorMessage || (FAILED_STOP_REASONS.has(stopReason) ? `pi stopped with ${stopReason}` : undefined)
    state.diagnostic = state.error && errorMetadata({ ...record, ...message })
    return
  }
  if (type === 'error') {
    state.error = stringField(record, 'errorMessage') || stringField(record, 'message') || 'pi reported an error'
    state.diagnostic = errorMetadata(record)
    return
  }
  if ((type === 'agent_end' || type === 'agent_settled') && record.aborted === true) {
    state.error ??= 'pi aborted the run'
  }
}

function errorMetadata(record: Record<string, unknown>): string {
  const { status, statusCode, status_code, code, error, headers, retryAfter, resets_at, resets_in } = record
  return JSON.stringify({ status, statusCode, status_code, code, error, headers, retryAfter, resets_at, resets_in })
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  const number = signal ? osConstants.signals[signal] : undefined
  return typeof number === 'number' ? 128 + number : 1
}

function writeFileAtomic(path: string, data: string): void {
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, data, { mode: 0o600 })
  renameSync(temporary, path)
}

interface AttemptRecord {
  readonly model: string
  readonly reasoningEffort: ReasoningEffort
  readonly pid: number
  exitCode: number
  signal?: NodeJS.Signals
  observation: AttemptObservation
  stderrTail: string
}

const STDERR_TAIL_BYTES = 8_192

class PiRun implements PiRuntimeHandle {
  readonly runId: string
  readonly model: string
  private readonly listeners = new Set<PiRuntimeListener>()
  private readonly startedAt = new Date()
  private deadline: number | undefined
  private queuedAt: number | undefined
  private queuedMs = 0
  private child: ChildProcess | undefined
  private currentPid = 0
  private killing?: Promise<boolean>
  private cancelReason: PiCancelReason | undefined
  private pauseRequested = false
  private pauseForced = false
  private pauseTimer: ReturnType<typeof setTimeout> | undefined
  private timedOut = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private settled: Promise<PiRunResult> | undefined

  constructor(
    private readonly spec: PiLaunchSpec,
    private readonly executable: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly primary: ModelChoice,
    private readonly broadcast: PiRuntimeListener,
    private readonly log: NonNullable<PiRuntimeServiceOptions['log']>,
    private readonly registry: RunRegistry,
    private readonly record: RunRecord,
    private readonly budget?: ResourceBudgetManager,
    private readonly unregisterBash?: () => Promise<void>,
    /** The concurrency lease of an external Pi session; a reviewer also carries its tool-call budget. */
    private readonly session?: { lease: Lease; maxToolCalls?: number },
    private readonly compactionThresholdTokens: number = DEFAULT_COMPACTION_THRESHOLD_TOKENS,
  ) {
    this.runId = spec.runId
    this.model = primary.model
    this.deadline = spec.timeoutMs !== undefined ? performance.now() + spec.timeoutMs : undefined
  }

  get pid(): number {
    return this.currentPid
  }

  subscribe(listener: PiRuntimeListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Spawn the run and wait until its process group exists. */
  async start(signal?: AbortSignal): Promise<void> {
    const launch = this.spawnAttempt(this.primary, signal).catch((error: unknown) => {
      if (signal?.aborted) throw interruptedLaunch(signal.reason)
      throw error
    })
    this.settled = launch.then(({ attempt, finished }) => this.drive(attempt, finished))
    // launch() handles a spawn failure even when there is no consumer of wait().
    void this.settled.catch(() => {})
    await launch
  }

  wait(): Promise<PiRunResult> {
    if (!this.settled) throw new Error('pi run has not started')
    return this.settled
  }

  /** Kill the group and record the first cancellation reason. */
  async kill(reason: PiCancelReason): Promise<void> {
    this.cancelReason ??= reason
    const [sent] = await Promise.all([this.killCurrent(), this.unregisterBash?.()])
    if (!sent) throw new Error('Could not terminate the Pi process tree.')
    await this.settled?.catch(() => undefined)
  }

  /**
   * Stop at the next `turn_end`, when the turn's messages and tool results are
   * already in the pi session file. After `graceMs` without a turn end the run
   * is stopped anyway and reported as a forced pause. Returns immediately.
   */
  pause(graceMs: number): void {
    if (this.cancelReason || this.pauseRequested) return
    this.pauseRequested = true
    const force = () => {
      if (this.cancelReason) return
      this.pauseForced = true
      this.cancelReason = 'pause'
      this.killCurrent()
      // Withdraw before any pending lease can be granted on the next I/O turn.
      void this.unregisterBash?.()
    }
    if (graceMs <= 0) force()
    else {
      this.pauseTimer = setTimeout(force, graceMs)
      this.pauseTimer.unref()
    }
  }

  private stopAtTurnEnd(record: Record<string, unknown>): void {
    if (!this.pauseRequested || this.cancelReason || stringField(record, 'type') !== 'turn_end') return
    if (this.pauseTimer) clearTimeout(this.pauseTimer)
    this.cancelReason = 'pause'
    this.killCurrent()
  }

  private emit(event: PiRuntimeEvent): void {
    for (const listener of [...this.listeners]) {
      try { listener(event) } catch (error) { this.log('warn', 'pi runtime subscriber failed', error) }
    }
    this.broadcast(event)
  }

  private killCurrent(): Promise<boolean> {
    if (this.killing) return this.killing
    const child = this.child
    const pid = this.currentPid
    if (!child || closeExitedWindowsOutput(child) || pid <= 0 ||
      child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
    this.killing = signalProcessTree(pid, 'SIGKILL', () => signalChildFallback(child, 'SIGKILL')).then(sent => {
      if (!sent) throw new Error('Could not terminate the Pi process tree.')
      return true
    }).catch(error => {
      this.killing = undefined
      this.log('warn', 'pi process group kill failed', { runId: this.runId, pid, error: String(error) })
      return false
    })
    return this.killing
  }

  setBashQueued(queued: boolean): void {
    if (queued) {
      if (this.queuedAt !== undefined || (this.remainingMs() ?? Infinity) <= 0) return
      this.queuedAt = performance.now()
      clearTimeout(this.timer)
      this.timer = undefined
    } else if (this.queuedAt !== undefined) {
      const waited = performance.now() - this.queuedAt
      this.queuedAt = undefined
      this.extendDeadline(waited)
    }
  }

  private extendDeadline(ms: number): void {
    this.queuedMs += ms
    if (this.deadline !== undefined) this.deadline += ms
    this.scheduleDeadline()
  }

  private remainingMs(): number | undefined {
    return this.deadline === undefined ? undefined : this.deadline - performance.now()
  }

  private scheduleDeadline(): void {
    clearTimeout(this.timer)
    const remaining = this.remainingMs()
    if (remaining === undefined || this.queuedAt !== undefined || !this.child) return
    if (process.platform !== 'win32' && (this.child.exitCode !== null || this.child.signalCode !== null)) return
    this.timer = setTimeout(() => {
      if ((this.remainingMs() ?? 0) > 0) return this.scheduleDeadline()
      this.timedOut = true
      this.killCurrent()
    }, Math.min(2_147_483_647, Math.max(0, Math.ceil(remaining))))
  }

  private async spawnAttempt(candidate: ModelChoice, admission?: AbortSignal): Promise<{ attempt: AttemptRecord; finished: Promise<void> }> {
    const spec = this.spec
    const visionExtension = candidate.vision === undefined ? undefined : `${spec.resultFilePath}.vision.mjs`
    const maxToolCalls = this.session?.maxToolCalls
    const budgetExtension = maxToolCalls === undefined ? undefined : `${spec.resultFilePath}.budget.mjs`
    // Every managed Pi session compacts at the configured threshold.
    const compactionExtension = `${spec.resultFilePath}.compaction.mjs`
    const instructionsExtension = spec.instructions ? `${spec.resultFilePath}.instructions.mjs` : undefined
    let promptDir: string | undefined
    const removeRuntimeFiles = () => {
      for (const path of [visionExtension, budgetExtension, compactionExtension, instructionsExtension, spec.workerEvidence?.extension, promptDir]) {
        if (!path) continue
        try { rmSync(path, { force: true, recursive: path === promptDir }) } catch (error) {
          this.log('warn', 'Could not remove Pi runtime file', error)
        }
      }
    }
    const work = spec.work ?? (spec.role === 'worker' || spec.role === 'reviewer' ? spec.role : undefined)
    const checkCancelled = () => {
      if (this.cancelReason || admission?.aborted) throw interruptedLaunch(admission?.reason)
    }
    let child: ChildProcess
    let release: () => void
    let closed: Promise<[number | null, NodeJS.Signals | null]>
    let fallbackOutput: PassThrough[] | undefined
    try {
      checkCancelled()
      const env = mergeEnv(this.env, spec.env)
      if (spec.readOnly || spec.owner?.kind === 'bot-task' || env.WRENYARD_SCOPE === 'ticket') {
        for (const key of ['WRENYARD_BOT_TOOL_URL', 'WRENYARD_BOT_TOOL_TOKEN']) {
          // Ticket bots receive only the bridge minted for this launch. Workers
          // and read-only research must never inherit a parent bot capability.
          const capability = spec.bot && !spec.readOnly ? spec.env?.[key] : undefined
          if (capability) env[key] = capability
          else delete env[key]
        }
      }
      const extensionArgs: string[] = []
      if (spec.owner?.kind === 'bot-task' || budgetExtension) {
        delete env[BASH_URL]
        delete env[BASH_TOKEN]
      }
      if (budgetExtension && maxToolCalls !== undefined) {
        writeFileSync(budgetExtension, reviewerBudgetExtension(maxToolCalls), { mode: 0o600 })
        extensionArgs.unshift('--extension', budgetExtension)
      }
      if (visionExtension) {
        // Set the capability for this attempt without editing the user's Pi model registry.
        const input = candidate.vision ? ['text', 'image'] : ['text']
        writeFileSync(visionExtension, `export default function(pi) {
  const applyVision = (_, ctx) => { if (ctx.model) ctx.model.input = ${JSON.stringify(input)} }
  pi.on('session_start', applyVision)
  pi.on('before_agent_start', applyVision)
}\n`, { mode: 0o600 })
        extensionArgs.unshift('--extension', visionExtension)
      }
      if (instructionsExtension && spec.instructions) {
        writeFileSync(instructionsExtension, instructionExtension(spec.instructions), { mode: 0o600 })
        extensionArgs.unshift('--extension', instructionsExtension)
      }
      if (spec.workerEvidence) extensionArgs.unshift('--extension', spec.workerEvidence.extension)
      if (compactionExtension) {
        writeFileSync(compactionExtension, workerCompactionExtension(this.compactionThresholdTokens), { mode: 0o600 })
        extensionArgs.unshift('--extension', compactionExtension)
      }
      const { command, args: entryArgs } = piLaunchCommand(this.executable, [])
      let { prompt, systemPrompt, bot } = spec
      // The instruction index joins the system prompt, so the budget below moves both into one file.
      systemPrompt = [systemPrompt, spec.instructions && formatSkillIndex(spec.instructions)].filter(Boolean).join('\n\n')
      let generatedPromptFile: string | undefined
      const buildArgs = () => [...entryArgs, ...extensionArgs, ...piArgs({ ...spec, ...candidate, prompt, systemPrompt, bot }, generatedPromptFile)]
      let launchArgs = buildArgs()
      if (windowsCommandLineLength(command, launchArgs) > PI_COMMAND_LINE_BUDGET) {
        // Pi reads system prompt files itself. Move that argument first for Router tasks
        // so only a task that still cannot fit needs a model tool call.
        const texts = [['append-system-prompt', systemPrompt], ['system-prompt', bot?.system], ['prompt', prompt]] as const
        const ordered = spec.workerPromptPath ? texts : texts.toSorted(([, a], [, b]) => windowsArgLength(b ?? '') - windowsArgLength(a ?? ''))
        for (const [field, text] of ordered) {
          if (!text) continue
          if (field === 'prompt' && spec.workerPromptPath) {
            prompt = `Use the read tool to load the complete ticket from this file, then carry out the task.\n${spec.workerPromptPath}`
            launchArgs = buildArgs()
            break
          }
          promptDir ??= mkdtempSync(join(dirname(spec.resultFilePath), '.pi-prompts-'))
          const path = join(promptDir, `${field}.txt`)
          writeFileSync(path, text, { mode: 0o600, flag: 'wx' })
          if (field === 'prompt') {
            const marker = `[ticket-trigger-batch ${spec.runId}]`
            prompt = spec.owner?.kind === 'ticket-bot' && prompt.startsWith(marker) ? marker : 'Use the attached request.'
            generatedPromptFile = path
          } else if (field === 'append-system-prompt') systemPrompt = path
          else if (bot) bot = { ...bot, system: path }
          launchArgs = buildArgs()
          if (windowsCommandLineLength(command, launchArgs) <= PI_COMMAND_LINE_BUDGET) break
        }
        if (windowsCommandLineLength(command, launchArgs) > PI_COMMAND_LINE_BUDGET) {
          throw new Error('Pi launch arguments exceed the command line budget after moving prompt text to files')
        }
      }
      const shell = posixGateShell()
      const gate = 'IFS= read -r ready && [ "$ready" = start ] && exec "$@" </dev/null'
      const launch: SpawnOptions = { cwd: spec.cwd, env, detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
      let ready = false
      if (shell) {
        child = spawn(shell, ['-c', gate, 'pi', command, ...launchArgs], launch)
        release = () => releaseProcessGate(child, work)
      } else {
        const windows = await spawnWindowsGated(command, launchArgs, launch, { work, beforeFallback: () => {
          checkCancelled()
          if ((this.remainingMs() ?? Infinity) <= 0) throw new Error('Pi stopped before launch.')
        } })
        ;({ child, release } = windows)
        ready = windows.gated
        if (!ready) {
          // The direct command may emit and exit while its registration is being written.
          fallbackOutput = [child.stdout!, child.stderr!].map(stream => {
            const buffer = stream.pipe(new PassThrough())
            stream.once('close', () => buffer.end())
            return buffer
          })
        }
      }
      boundWindowsOutputDrain(child)
      child.stdin?.on('error', () => { /* The group may have been killed before the gate opened. */ })
      closed = new Promise(resolve => child.once('close', (code, signal) => resolve([code, signal])))
      const spawned = ready ? undefined : new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve)
        child.once('error', reject)
      })
      this.child = child
      this.currentPid = child.pid ?? 0
      this.killing = undefined
      try {
        await spawned
        checkCancelled()
        if (child.pid) {
          this.record.session.id = spec.resumeSessionId
          try { await this.registry.running(spec.workspace ?? spec.cwd, this.record, child) } catch (error) {
            if (!fallbackOutput || !childHasExited(child)) throw error
          }
        }
        checkCancelled()
      } catch (error) {
        child.stdin?.destroy()
        for (const buffer of fallbackOutput ?? []) buffer.destroy()
        // A spawn error without a PID left no workload to reap.
        if (child.pid && await this.killCurrent()) await closed
        throw error
      }
    } catch (error) {
      clearTimeout(this.timer)
      clearTimeout(this.pauseTimer)
      this.child = undefined
      removeRuntimeFiles()
      checkCancelled()
      throw new PiRuntimeError('pi_spawn_failed', error instanceof Error ? error.message : String(error), { cause: error })
    }
    child.on('error', (error) => this.log('warn', 'pi child process error', { runId: this.runId, error: String(error) }))
    const pid = child.pid ?? 0
    this.child = child
    this.currentPid = pid
    const botRole = spec.role && spec.role !== 'worker'
    const untrack = this.session ? this.session.lease.attach(pid) : this.budget?.trackGroup(pid, botRole ? 'bot' : 'piWorker')
    const attempt: AttemptRecord = {
      model: candidate.model, reasoningEffort: candidate.reasoningEffort, pid,
      exitCode: 0, observation: { outputStarted: false }, stderrTail: '',
    }
    this.emit({ type: 'attempt.started', runId: this.runId, attempt: 0, model: candidate.model, reasoningEffort: candidate.reasoningEffort, pid, owner: this.record.owner })

    let ledgerError: string | undefined
    const handleLine = async (line: string): Promise<void> => {
      if (!line.trim()) return
      let parsed: unknown
      try { parsed = JSON.parse(line) } catch { return }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      const record = parsed as Record<string, unknown>
      observeRecord(attempt.observation, record)
      const id = attempt.observation.piSessionId
      if (id && id !== this.record.session.id) {
        this.record.session.id = id
        try { await this.registry.write(spec.workspace ?? spec.cwd, this.record) } catch (error) {
          ledgerError = `Could not persist Pi session identity: ${String(error)}`
          this.killCurrent()
        }
      }
      // Reviewer budget enforcement lives in the extension. Keep the process alive so a parallel batch can be
      // rejected and the final report can be emitted. The session deadline remains the fallback for a model that
      // ignores blocked calls.
      this.emit({ type: 'record', runId: this.runId, attempt: 0, record })
      this.stopAtTurnEnd(record)
    }
    let pendingLines = Promise.resolve()
    const lines = new LineSplitter(line => { pendingLines = pendingLines.then(() => handleLine(line)) })
    const [stdout, stderr] = fallbackOutput ?? [child.stdout!, child.stderr!]
    stdout.on('data', (chunk: Buffer) => {
      stdout.pause()
      lines.write(chunk)
      void pendingLines.then(() => stdout.resume(), () => stdout.destroy())
    })
    stderr.on('data', (chunk: Buffer) => {
      attempt.stderrTail = (attempt.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES)
    })
    // A descendant left in the group can hold stdout open after pi exits, so
    // the exit of the leader reaps the rest of its group before 'close'.
    child.once('exit', () => {
      if (process.platform === 'win32') return
      void signalProcessTree(pid, 'SIGKILL').catch(() => { /* the group is already gone */ })
    })

    const finished = closed.then(async ([code, signal]) => {
      // The settled attempt no longer owns output pipes that a kill could release.
      this.child = undefined
      untrack?.()
      clearTimeout(this.timer)
      this.timer = undefined
      if (fallbackOutput) await Promise.all(fallbackOutput.map(stream => streamFinished(stream, { cleanup: true })))
      lines.end()
      await pendingLines
      await this.killing
      if (ledgerError) attempt.observation.error = ledgerError
      removeRuntimeFiles()
      attempt.exitCode = code ?? signalExitCode(signal)
      if (signal) attempt.signal = signal
    })
    if (admission?.aborted) this.cancelReason ??= 'shutdown'
    if ((this.remainingMs() ?? Infinity) <= 0) this.timedOut = true
    this.scheduleDeadline()
    if (this.cancelReason || this.timedOut) {
      child.stdin?.destroy()
      void this.killCurrent()
    } else release()
    return { attempt, finished }
  }

  private attemptFailed(attempt: AttemptRecord): boolean {
    return attempt.exitCode !== 0 || attempt.signal !== undefined || attempt.observation.error !== undefined
  }

  private attemptError(attempt: AttemptRecord): string | undefined {
    if (attempt.observation.error) return attempt.observation.error
    if (!this.attemptFailed(attempt)) return undefined
    const stderr = attempt.stderrTail.trim().split('\n').at(-1)?.trim()
    return stderr || (attempt.signal ? `pi was killed by ${attempt.signal}` : `pi exited with code ${attempt.exitCode}`)
  }

  private async drive(attempt: AttemptRecord, finished: Promise<void>): Promise<PiRunResult> {
    await finished
    const error = this.attemptError(attempt)
    this.emit({
      type: 'attempt.finished', runId: this.runId, attempt: 0, model: attempt.model, exitCode: attempt.exitCode,
      ...(attempt.signal ? { signal: attempt.signal } : {}), outputStarted: attempt.observation.outputStarted, failed: this.attemptFailed(attempt),
      ...(error ? { error } : {}),
    })
    await this.unregisterBash?.()
    return this.finish(attempt, error)
  }

  /** The session file pi wrote for one attempt, which the transcript of the run reads; a lookup that fails finds none. */
  private async sessionFile(attempt: AttemptObservation): Promise<string | null> {
    const session = { id: attempt.piSessionId ?? this.spec.resumeSessionId, dir: sessionDirectory(this.spec) }
    if (!session.id && !session.dir) return null
    try { return await findPiSession(this.spec.cwd, session, mergeEnv(this.env, this.spec.env)) ?? null } catch { return null }
  }

  private async finish(attempt: AttemptRecord, error?: string): Promise<PiRunResult> {
    if (this.pauseTimer) clearTimeout(this.pauseTimer)
    const piSessionId = attempt.observation.piSessionId ?? this.spec.resumeSessionId
    const pause = error && !this.cancelReason && !this.timedOut && !attempt.signal &&
      upstreamPause([error, attempt.observation.diagnostic, attempt.stderrTail].join('\n'), this.spec.upstreamPauses)
    const result: PiRunResult = {
      exitCode: attempt.exitCode,
      ...(pause && { upstreamPause: pause }),
      ...(piSessionId ? { piSessionId } : {}),
      model: attempt.model,
      reasoningEffort: attempt.reasoningEffort,
      ...(attempt.signal ? { signal: attempt.signal } : {}),
      outputStarted: attempt.observation.outputStarted,
      timedOut: this.timedOut,
      cancelled: this.cancelReason !== undefined,
      ...(this.cancelReason ? { cancelReason: this.cancelReason } : {}),
      ...(this.cancelReason === 'pause' ? { pauseForced: this.pauseForced } : {}),
      ...(error ? { error } : {}),
    }
    try {
      const sessionFile = await this.sessionFile(attempt.observation)
      writeFileAtomic(this.spec.resultFilePath, JSON.stringify({
        run_id: this.runId,
        role: this.spec.role,
        exit_code: result.exitCode,
        signal: result.signal ?? null,
        model: result.model,
        reasoning_effort: result.reasoningEffort,
        pi_session_id: result.piSessionId ?? null,
        pi_session_file: sessionFile,
        output_started: result.outputStarted,
        timed_out: result.timedOut,
        cancelled: result.cancelled,
        cancel_reason: result.cancelReason ?? null,
        pause_forced: result.pauseForced ?? false,
        upstream_paused: result.upstreamPause,
        error: result.error ?? null,
        started_at: this.startedAt.toISOString(),
        finished_at: new Date().toISOString(),
        ...(this.spec.retentionTicketKeys && { ticket_keys: this.spec.retentionTicketKeys }),
        ...(this.spec.managedBash ? { bash_queued_ms: Math.round(this.queuedMs) } : {}),
        attempts: [{
          model: attempt.model,
          reasoning_effort: attempt.reasoningEffort,
          pid: attempt.pid,
          exit_code: attempt.exitCode,
          signal: attempt.signal ?? null,
          output_started: attempt.observation.outputStarted,
          pi_session_id: attempt.observation.piSessionId ?? null,
          pi_session_file: sessionFile,
          error: error ?? null,
        }],
      }, null, 2) + '\n')
      const workspace = this.spec.workspace ?? this.spec.cwd
      const { kind } = this.record.owner
      const stageInterrupted = (kind === 'ticket-bot' || kind === 'bot-task') && (result.cancelReason === 'shutdown' || result.cancelReason === 'pause')
      this.record.state = stageInterrupted ? 'interrupted' : 'finished'
      await this.registry.write(workspace, this.record)
      if (!stageInterrupted && !['worker', 'repair', 'bot-wake', 'ticket-bot', 'bot-task'].includes(kind)) await this.registry.remove(workspace, this.runId, this.record)
    } catch (writeError) {
      this.log('warn', 'pi result file write failed', { runId: this.runId, error: String(writeError) })
    }
    this.emit({ type: 'finished', runId: this.runId, result })
    return result
  }
}

/**
 * Daemon-owned launcher and registry of live pi runs. `shutdown()` kills every
 * live process group, waits for each run to settle and refuses new launches.
 */
export class PiRuntimeService {
  private readonly runs = new Map<string, PiRun>()
  private readonly opening = new Map<string, { stop: () => void; done: Promise<void> }>()
  private readonly settlements = new Set<Promise<unknown>>()
  private readonly runSettlements = new Map<string, Promise<void>>()
  private readonly registry: RunRegistry
  private readonly listeners = new Set<PiRuntimeListener>()
  private readonly env: NodeJS.ProcessEnv
  private readonly resolveExecutable: (env: NodeJS.ProcessEnv) => Promise<string>
  private readonly log: NonNullable<PiRuntimeServiceOptions['log']>
  private readonly bashGateway?: ManagedBashGateway
  private shutdownPromise?: Promise<void>
  private closed = false

  constructor(private readonly options: PiRuntimeServiceOptions) {
    this.env = options.env ?? process.env
    this.registry = new RunRegistry(this.env)
    this.resolveExecutable = options.resolveExecutable ?? resolvePiExecutable
    this.log = options.log ?? (() => {})
    if (options.budget) this.bashGateway = new ManagedBashGateway(options.budget, this.registry,
      (runId, queued) => this.runs.get(runId)?.setBashQueued(queued), this.log)
  }

  get managesBash(): boolean { return this.bashGateway !== undefined }

  async startManagedBash(): Promise<void> { await this.bashGateway?.start() }

  /** Live runs, including one still being spawned. */
  get activeCount(): number {
    return new Set([...this.runs.keys(), ...this.opening.keys()]).size
  }

  get(runId: string): PiRuntimeHandle | undefined {
    return this.runs.get(runId)
  }

  has(runId: string): boolean { return this.runs.has(runId) || this.opening.has(runId) }

  recoverOrphans(): Promise<void> { return this.registry.sweep() }

  runRecord(workspace: string, runId: string): Promise<RunRecord | undefined> { return this.registry.read(workspace, runId) }

  acknowledge(workspace: string, runId: string): Promise<void> { return this.registry.remove(workspace, runId) }

  toolEffects(workspace: string, runId: string): ToolEffects { return new ToolEffects(workspace, runId, this.env) }

  async finishedWorkerTurn(cwd: string, session: RunRecord['session'], startedAt: string): Promise<boolean> {
    try {
      const path = await findPiSession(cwd, session, this.env)
      return !!path && !!session.id && await completedWorkerTurn(path, session.id, startedAt)
    } catch { return false }
  }

  async hasSessionPrompt(cwd: string, session: RunRecord['session'], marker: string): Promise<boolean> {
    const path = await findPiSession(cwd, session, this.env)
    return !!path && piSessionContainsUserPrompt(path, marker)
  }

  async repairSession(workspace: string, runId: string, cwd: string, session: RunRecord['session'], truncate = false) {
    const record = await this.registry.read(workspace, runId)
    const path = await findPiSession(cwd, session, this.env)
    if (path) return repairSessionTail(path, this.toolEffects(workspace, runId), truncate ? 'truncate' : 'append', record?.managed_bash)
  }

  /** Observe every event of every run launched by this service. */
  subscribe(listener: PiRuntimeListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  async launch(spec: PiLaunchSpec, options: PiLaunchOptions = {}): Promise<PiRuntimeHandle> {
    if (this.closed) throw new PiRuntimeError('pi_runtime_closed', 'the pi runtime is shutting down')
    validateSpec(spec)
    const workspace = spec.workspace ?? spec.cwd
    if (this.has(spec.runId)) throw new PiRuntimeError('pi_run_active', `run ${spec.runId} is already active`)
    const config = this.options.readConfig()
    let primary = resolveRoleLaunchModel(config, spec.role ?? 'default', {
      ...(spec.modelOverride !== undefined ? { model: spec.modelOverride } : {}),
      ...(spec.reasoningEffortOverride !== undefined ? { reasoningEffort: spec.reasoningEffortOverride } : {}),
    })
    const supportedEfforts = await this.options.resolveReasoningEfforts?.(primary.model)
    if (supportedEfforts && supportedEfforts.length > 0
      && !(supportedEfforts.length === 1 && supportedEfforts[0] === 'default')) {
      primary = { ...primary, reasoningEffort: resolveReasoningEffort(primary.reasoningEffort, supportedEfforts) }
    }
    let record: RunRecord | undefined
    const admission = new AbortController()
    const signal = options.signal ? AbortSignal.any([admission.signal, options.signal]) : admission.signal
    let finishOpening!: () => void
    const done = new Promise<void>(resolve => { finishOpening = resolve })
    this.opening.set(spec.runId, { done, stop: () => admission.abort() })
    const checkAdmission = () => {
      if (signal.aborted) throw interruptedLaunch(signal.reason)
    }
    let unregisterBash: (() => Promise<void>) | undefined
    let session: { lease: Lease; maxToolCalls?: number } | undefined
    try {
      checkAdmission()
      record = await this.registry.start(workspace, { run_id: spec.runId, owner: spec.owner ?? { kind: 'session', ref: spec.runId },
        cwd: spec.cwd, session: { id: spec.resumeSessionId, dir: sessionDirectory(spec) },
        result_file: spec.resultFilePath, repair_mode: spec.repairMode, can_truncate: spec.canTruncate,
        ...(spec.managedBash && { managed_bash: true }) })
      if (!record) throw new PiRuntimeError('pi_run_active', `run ${spec.runId} is already active`)
      checkAdmission()
      const reviewer = spec.owner?.kind === 'reviewer'
      const botTask = spec.owner?.kind === 'bot-task'
      const planner = spec.owner?.kind === 'planner'
      const budget = this.options.budget
      // All roles share admission. Only reviewers have an additional tool-call budget.
      if (reviewer && !budget) throw new PiRuntimeError('pi_invalid_launch', 'reviewers require a resource budget')
      const env: NodeJS.ProcessEnv = { ...this.env, WRENYARD_SCOPE: spec.env?.WRENYARD_SCOPE ?? 'agent' }
      if (spec.instructions) {
        // A coding session can inherit variables from an older Worker.
        delete env.WRENYARD_INSTRUCTION_DIRS
        delete env.WRENYARD_SKILL_FILES
      }
      const executable = await this.resolveExecutable(mergeEnv(env, spec.env))
      checkAdmission()
      mkdirSync(dirname(spec.resultFilePath), { recursive: true })
      rmSync(spec.resultFilePath, { force: true })
      if (spec.managedBash) {
        const gateway = this.bashGateway
        if (!gateway) throw new PiRuntimeError('pi_invalid_launch', 'managed bash requires a resource budget')
        const { owner } = spec.managedBash
        const { url, token } = await gateway.register({ root: spec.cwd, workspace, record,
          owner: { ...owner, priority: spec.priority, class: 'worker', runId: spec.runId }, env: mergeEnv(env, spec.env) },
          new ToolEffects(workspace, spec.runId, this.env))
        const runId = spec.runId
        unregisterBash = () => gateway.unregister(runId)
        checkAdmission()
        spec = { ...spec, env: { ...spec.env, [BASH_URL]: url, [BASH_TOKEN]: token } }
      }
      const reservation = options.reservation
      if (reservation && (!reservation.active || reservation.pool !== 'pi-worker' || spec.owner?.kind !== 'worker' ||
        reservation.owner.todoId !== spec.owner.ref)) throw new PiRuntimeError('pi_invalid_launch', 'Invalid Router reservation')
      if (budget || reservation) {
        const bot = botTask || planner || !!spec.bot || spec.role === 'bots'
        const lease = reservation ?? await budget!.acquire(reviewer || bot ? 'reviewer' : 'pi-worker',
          { class: bot ? 'bot' : reviewer ? 'reviewer' : 'worker', ...(planner && { flow: 'intake' as const }), priority: spec.priority,
            ticketKey: spec.env?.WRENYARD_TICKET_KEY ?? spec.retentionTicketKeys?.[0] ?? spec.owner?.ref, runId: spec.runId }, { signal })
        session = reviewer ? { lease, maxToolCalls: config.router?.reviewerMaxToolCalls ?? DEFAULT_REVIEWER_MAX_TOOL_CALLS } : { lease }
        checkAdmission()
      }
      await options.beforeSpawn?.()
      checkAdmission()
      const compactionThresholdTokens = config.router?.compactionThresholdTokens ?? DEFAULT_COMPACTION_THRESHOLD_TOKENS
      const run = new PiRun(spec, executable, env, primary,
        event => this.broadcast(event), this.log, this.registry, record, this.options.budget, unregisterBash, session, compactionThresholdTokens)
      if (options.onEvent) run.subscribe(options.onEvent)
      this.runs.set(spec.runId, run)
      await run.start(signal)
      if (signal.aborted) {
        await run.kill('shutdown').catch(error => this.log('warn', 'pi launch cleanup failed', error))
        throw interruptedLaunch(signal.reason)
      }
      const release = () => {
        session?.lease.release()
        this.runs.delete(spec.runId)
      }
      const settle = settlePiRun(run.wait(), () => cleanupRunWorktree(spec, this.log, () => this.activePids()), release, this.log, spec.runId)
      this.runSettlements.set(spec.runId, settle)
      void settle.finally(() => {
        if (this.runSettlements.get(spec.runId) === settle) this.runSettlements.delete(spec.runId)
      })
      return run
    } catch (error) {
      session?.lease.release()
      await unregisterBash?.().catch(cleanupError => this.log('warn', 'pi launch cleanup failed', cleanupError))
      this.runs.delete(spec.runId)
      const launchWasInterrupted = error instanceof PiRuntimeError && error.code === 'pi_run_interrupted'
      if (signal.aborted || launchWasInterrupted) {
        if (record) {
          record.state = 'interrupted'
          await this.registry.write(workspace, record).catch(cleanupError => this.log('warn', 'pi launch cleanup failed', cleanupError))
        }
        throw launchWasInterrupted ? error : interruptedLaunch(signal.reason)
      }
      if (record) await this.registry.remove(workspace, spec.runId, record)
      throw error
    } finally {
      this.opening.delete(spec.runId)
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
    run.pause(this.bashGateway?.queuedOnly(runId) ? 0 : graceMs)
    return true
  }

  /** Stop one run as a daemon shutdown does, so its owner can resume the pi session later. */
  interrupt(runId: string): Promise<void> {
    return this.cancel(runId, 'shutdown')
  }

  /** Cancel one run with the reason its owner gives; `user` only when a person asked. Unknown or finished runs are a no-op. */
  async cancel(runId: string, reason: PiCancelReason): Promise<void> {
    const opening = this.opening.get(runId)
    opening?.stop()
    const settlement = this.runSettlements.get(runId)
    await Promise.all([opening?.done, this.runs.get(runId)?.kill(reason), settlement])
  }

  /** Keep a ticket session's admission or final board write within the runtime's shutdown boundary. */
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
      await Promise.allSettled([...openings.map(opening => opening.done), ...runs.map(run => run.kill('shutdown')), ...this.runSettlements.values()])
      while (this.settlements.size) await Promise.allSettled(this.settlements)
      await this.bashGateway?.close()
      await closeWindowsProcessProbe()
    })()
    return this.shutdownPromise
  }

  private activePids(): Set<number> {
    const pids = new Set<number>()
    for (const run of this.runs.values()) if (run.pid > 0) pids.add(run.pid)
    return pids
  }

  private broadcast(event: PiRuntimeEvent): void {
    for (const listener of [...this.listeners]) {
      try { listener(event) } catch (error) { this.log('warn', 'pi runtime subscriber failed', error) }
    }
  }
}

export function shouldCleanupWorktree(spec: Pick<PiLaunchSpec, 'worktreePath' | 'role' | 'owner'>): boolean {
  return !!spec.worktreePath?.trim() && spec.role === 'worker' &&
    (spec.owner?.kind === 'worker' || spec.owner?.kind === 'session')
}

async function cleanupRunWorktree(spec: PiLaunchSpec, log: NonNullable<PiRuntimeServiceOptions['log']>,
  activePids: () => ReadonlySet<number> = () => new Set()): Promise<void> {
  if (!shouldCleanupWorktree(spec)) return
  try {
    await cleanupWorktreeProcesses(spec.worktreePath!, { excludePids: activePids() })
  } catch (error) {
    log('warn', 'worktree process cleanup failed', { runId: spec.runId, worktree: spec.worktreePath, error: String(error) })
  }
}

export async function settlePiRun(wait: Promise<unknown>, cleanup: () => Promise<void>, release: () => void,
  log: NonNullable<PiRuntimeServiceOptions['log']>, runId: string): Promise<void> {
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
  if (failed) log('warn', 'pi settlement failed', { runId, error: String(failure) })
}

function interruptedLaunch(cause?: unknown): PiRuntimeError {
  return new PiRuntimeError('pi_run_interrupted', 'the pi launch was interrupted before spawn', { cause })
}

function validateSpec(spec: PiLaunchSpec): void {
  const invalid = (message: string): never => { throw new PiRuntimeError('pi_invalid_launch', message) }
  if (!spec.runId.trim()) invalid('runId is required')
  if (!spec.prompt.trim()) invalid('prompt is required')
  for (const [name, path] of [['cwd', spec.cwd], ['resultFilePath', spec.resultFilePath]] as const) {
    if (!isAbsolute(path)) invalid(`${name} must be an absolute path`)
  }
  if (spec.managedBash && (spec.bot || spec.readOnly || spec.role !== 'worker' || !isAbsolute(spec.managedBash.extension))) {
    invalid('managedBash requires a coding worker and an absolute extension path')
  }
  if (spec.lease === 'pi-worker' && (spec.readOnly || spec.bot || spec.owner?.kind === 'reviewer' || spec.role !== 'worker')) {
    invalid('only a coding Worker session reserves a pi-worker lease')
  }
  // A reviewer resumes its Pi session read-only: it keeps the same tool fence and never gains a Bot tool bridge.
  if (spec.owner?.kind === 'reviewer' && (!spec.readOnly || spec.role !== 'reviewer' || spec.bot || spec.managedBash || spec.sessionDir)) {
    invalid('the reviewer requires a read-only run in the reviewer role')
  }
  if (spec.owner?.kind === 'bot-task' && (spec.bot || spec.instructions || spec.managedBash || spec.sessionDir ||
      (spec.resumeSessionId && (!spec.sessionDirectory || !spec.repairMode)))) {
    invalid('a Bot task requires an isolated fresh or repaired session with built-in Pi tools')
  }
  if (spec.timeoutMs !== undefined && (!Number.isFinite(spec.timeoutMs) || spec.timeoutMs <= 0)) invalid('timeoutMs must be a positive number')
}
