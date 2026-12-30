import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { constants as osConstants, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough, type Readable } from 'node:stream'
import { finished as streamFinished } from 'node:stream/promises'
import {
  inspectPi,
  isPiBinaryMissing,
  listPiModels,
  matchPiModel,
  piLaunchCommand,
  resolveBundledPiExecutable,
  type ListPiModelsOptions,
  type PiAvailableModel,
  type PiModelList,
  type ResolvedPiExecutable,
  type ResolvePiOptions,
} from '@wrenyard/client-pi'
import { releaseProcessGate, signalProcessTree, type ProcessWork } from '@wrenyard/execution'
import { resolveReasoningEffort, type ReasoningEffort } from '@wrenyard/models'
import { PI_CLIENT_ID, isDefaultModelId, parseModelId } from '@wrenyard/protocol'
import {
  boundWindowsOutputDrain,
  childHasExited,
  closeExitedWindowsOutput,
  signalChildFallback,
  spawnWindowsGated,
} from '../../../../adapters/shell/process.mts'
import { posixGateShell } from '../../../../adapters/shell/shell.mts'
import { mergeEnv } from '../../../../core/project/env.mts'
import type { Lease, ResourceBudgetManager } from '../../../../core/resources/budget-manager.mts'
import { BASH_TOKEN, BASH_URL } from '../../../../core/resources/managed-bash/gateway.mts'
import { formatSkillIndex, type WorkspaceSkill } from '../../../../core/workspace/skills.mts'
import { CanonicalEventLog, CanonicalEventNormalizer, readCanonicalEvents, extractFinalTextFromEvents } from '../../canonical-log.mts'
import {
  AGENT_EVENT_SCHEMA_VERSION,
  AgentExecutorError,
  type AgentCancelReason,
  type AgentEvent,
  type AgentEventListener,
  type AgentModelCandidate,
  type AgentRunHandle,
  type AgentRunOutcome,
  type AgentRunSpec,
  type AgentRunStatus,
  type ExecutionDriver,
  type ExecutionDriverRunOptions,
  type InspectSessionTurnOptions,
  type PrepareResumeOptions,
  type SessionResumePreparation,
  type SessionTurnInspection,
} from '../../contract.mts'
import { LineSplitter } from '../../line-splitter.mts'
import type { RunRecord, RunRegistry } from '../../run-registry.mts'
import type { ToolEffects } from '../../tool-effects.mts'
import { upstreamPause } from '../../upstream-pause.mts'
import { instructionExtension, visionExtensionSource } from './instruction-extension.mts'
import { writeManagedBashExtension } from './managed-bash-extension.mts'
import { readPiSavedTurn, readPiTurnState } from './pi-answer.mts'
import { buildPiArgs, PI_COMMAND_LINE_BUDGET, windowsArgLength, windowsCommandLineLength } from './pi-args.mts'
import {
  completedWorkerTurn,
  findPiSession,
  piSessionContainsUserPrompt,
  repairSessionTail,
  resolvePiSessionDir,
  sessionRefused,
} from './session-repair.mts'
import {
  needsPiToolsExtension,
  openInProcessToolBridge,
  renderPiToolsExtension,
  type InProcessToolBridge,
} from './tool-extensions.mts'

export type { ListPiModelsOptions, PiAvailableModel, PiModelList, ResolvedPiExecutable, ResolvePiOptions }

/** Environment override for the pi executable, checked before bundled and PATH lookup. */
export const PI_BIN_ENV = 'WRENYARD_PI_BIN'

/** Discover locally available Pi models through `@wrenyard/client-pi`. */
export function discoverPiModels(options?: ListPiModelsOptions): Promise<PiModelList> {
  return listPiModels(options)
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
      throw new AgentExecutorError('pi_binary_missing', `pi was not found via ${PI_BIN_ENV}, the bundled runtime or PATH`)
    }
    throw error
  }
}

export { buildPiArgs, inspectPi, matchPiModel, resolveBundledPiExecutable, sessionRefused }

function stringField(record: Record<string, unknown> | undefined, key: string): string {
  const value = record?.[key]
  return typeof value === 'string' ? value : ''
}

function objectField(record: Record<string, unknown> | undefined, key: string): Record<string, unknown> | undefined {
  const value = record?.[key]
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

const FAILED_STOP_REASONS = new Set(['error', 'aborted'])
const STDERR_TAIL_BYTES = 8_192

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
  sessionHandle?: string
  error?: string
  diagnostic?: string
}

function errorMetadata(record: Record<string, unknown>): string {
  const { status, statusCode, status_code, code, error, headers, retryAfter, resets_at, resets_in } = record
  return JSON.stringify({ status, statusCode, status_code, code, error, headers, retryAfter, resets_at, resets_in })
}

function observeRecord(state: AttemptObservation, record: Record<string, unknown>): void {
  const type = stringField(record, 'type')
  if (type === 'session') {
    const id = stringField(record, 'id')
    if (id) state.sessionHandle = id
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

function signalExitCode(signal: NodeJS.Signals | null): number {
  const number = signal ? osConstants.signals[signal] : undefined
  return typeof number === 'number' ? 128 + number : 1
}

function writeFileAtomic(path: string, data: string): void {
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, data, { mode: 0o600 })
  renameSync(temporary, path)
}

function interruptedLaunch(cause?: unknown): AgentExecutorError {
  return new AgentExecutorError('run_interrupted', 'the agent launch was interrupted before spawn', { cause })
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

export interface PiTransportLaunch {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly spec: AgentRunSpec
  readonly candidate: AgentModelCandidate
}

/** Replaces the Pi child-process spawn for in-process contract tests. */
export interface PiTransport {
  readonly stdout: Readable
  readonly stderr?: Readable
  start(): void
  kill(signal?: NodeJS.Signals): void
  readonly closed: Promise<[number | null, NodeJS.Signals | null]>
}

export type PiTransportFactory = (launch: PiTransportLaunch) => PiTransport

export interface PiRunContext {
  readonly spec: AgentRunSpec
  readonly candidate: AgentModelCandidate
  readonly executable: string
  readonly env: NodeJS.ProcessEnv
  readonly sessionDir?: string
  readonly resumeHandle?: string
  readonly registry: RunRegistry
  readonly record: RunRecord
  readonly transport?: PiTransportFactory
  readonly budget?: ResourceBudgetManager
  readonly lease?: Lease
  readonly unregisterBash?: () => Promise<void>
  readonly broadcastAgentEvent?: AgentEventListener
  readonly log: (level: 'info' | 'warn', message: string, meta?: unknown) => void
}

export class PiRun implements AgentRunHandle {
  readonly runId: string
  readonly model: string
  private readonly listeners = new Set<AgentEventListener>()
  private readonly canonicalLog: CanonicalEventLog
  private readonly normalizer: CanonicalEventNormalizer
  private readonly startedAt = new Date()
  private deadline: number | undefined
  private queuedAt: number | undefined
  private queuedMs = 0
  private child: ChildProcess | undefined
  private inProcessTransport: PiTransport | undefined
  private currentPid = 0
  private killing?: Promise<boolean>
  private cancelReason: AgentCancelReason | undefined
  private pauseRequested = false
  private pauseForced = false
  private stoppedAtTurnEnd = false
  private pauseTimer: ReturnType<typeof setTimeout> | undefined
  private timedOut = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private settled: Promise<AgentRunOutcome> | undefined

  constructor(private readonly ctx: PiRunContext) {
    this.runId = ctx.spec.meta.runId
    this.model = ctx.candidate.model
    this.canonicalLog = new CanonicalEventLog(ctx.spec.meta.eventsLog)
    this.normalizer = new CanonicalEventNormalizer({
      runId: this.runId,
      attempt: 0,
      initialPrompt: ctx.spec.prompt,
    })
    this.deadline = ctx.spec.timeoutMs !== undefined ? performance.now() + ctx.spec.timeoutMs : undefined
  }

  get pid(): number {
    return this.currentPid
  }

  get result(): Promise<AgentRunOutcome> {
    if (!this.settled) throw new Error('pi run has not started')
    return this.settled
  }

  subscribe(listener: AgentEventListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emitAgentEvent(event: AgentEvent): void {
    void this.canonicalLog.append(event).catch(error => this.ctx.log('warn', 'pi events log write failed', { runId: this.runId, error: String(error) }))
    for (const listener of [...this.listeners]) {
      try { listener(event) } catch (error) { this.ctx.log('warn', 'pi agent event subscriber failed', error) }
    }
    try { this.ctx.broadcastAgentEvent?.(event) } catch (error) { this.ctx.log('warn', 'pi agent event broadcast failed', error) }
  }

  async start(signal?: AbortSignal): Promise<void> {
    const launch = this.spawnAttempt(signal).catch((error: unknown) => {
      if (signal?.aborted) throw interruptedLaunch(signal.reason)
      throw error
    })
    this.settled = launch.then(({ attempt, finished }) => this.drive(attempt, finished))
    void this.settled.catch(() => {})
    await launch
  }

  async cancel(reason: AgentCancelReason): Promise<void> {
    this.cancelReason ??= reason
    const [sent] = await Promise.all([this.killCurrent(), this.ctx.unregisterBash?.()])
    if (!sent) throw new Error('Could not terminate the Pi process tree.')
    await this.settled?.catch(() => undefined)
  }

  pause(graceMs: number): void {
    if (this.cancelReason || this.pauseRequested) return
    this.pauseRequested = true
    const force = () => {
      if (this.cancelReason) return
      this.pauseForced = true
      this.cancelReason = 'pause'
      void this.killCurrent()
      void this.ctx.unregisterBash?.()
    }
    if (graceMs <= 0) force()
    else {
      this.pauseTimer = setTimeout(force, graceMs)
      this.pauseTimer.unref()
    }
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

  private stopAtTurnEnd(record: Record<string, unknown>): void {
    if (!this.pauseRequested || this.cancelReason || stringField(record, 'type') !== 'turn_end') return
    if (this.pauseTimer) clearTimeout(this.pauseTimer)
    this.stoppedAtTurnEnd = true
    this.cancelReason = 'pause'
    void this.killCurrent()
  }

  private killCurrent(): Promise<boolean> {
    if (this.killing) return this.killing
    if (this.inProcessTransport) {
      const transport = this.inProcessTransport
      this.killing = Promise.resolve().then(() => {
        transport.kill('SIGKILL')
        return true
      })
      return this.killing
    }
    const child = this.child
    const pid = this.currentPid
    if (!child || closeExitedWindowsOutput(child) || pid <= 0 ||
      child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
    this.killing = signalProcessTree(pid, 'SIGKILL', () => signalChildFallback(child, 'SIGKILL')).then(sent => {
      if (!sent) throw new Error('Could not terminate the Pi process tree.')
      return true
    }).catch(error => {
      this.killing = undefined
      this.ctx.log('warn', 'pi process group kill failed', { runId: this.runId, pid, error: String(error) })
      return false
    })
    return this.killing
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
    if (remaining === undefined || this.queuedAt !== undefined || (!this.child && !this.inProcessTransport)) return
    if (this.child && process.platform !== 'win32' && (this.child.exitCode !== null || this.child.signalCode !== null)) return
    this.timer = setTimeout(() => {
      if ((this.remainingMs() ?? 0) > 0) return this.scheduleDeadline()
      this.timedOut = true
      void this.killCurrent()
    }, Math.min(2_147_483_647, Math.max(0, Math.ceil(remaining))))
  }

  private async spawnAttempt(admission?: AbortSignal): Promise<{ attempt: AttemptRecord; finished: Promise<void> }> {
    const { spec, candidate, sessionDir, resumeHandle } = this.ctx
    const ephemeralBaseDir = spec.meta.resultFilePath ? dirname(spec.meta.resultFilePath) : undefined
    let tempDir: string | undefined
    const ensureTempDir = () => {
      tempDir ??= mkdtempSync(join(tmpdir(), '.pi-runtime-'))
      return tempDir
    }
    const visionExtension = candidate.vision === undefined
      ? undefined
      : (spec.meta.resultFilePath ? `${spec.meta.resultFilePath}.vision.mjs` : join(ensureTempDir(), 'vision.mjs'))
    const instructionsExtension = spec.tools?.skills
      ? (spec.meta.resultFilePath ? `${spec.meta.resultFilePath}.instructions.mjs` : join(ensureTempDir(), 'instructions.mjs'))
      : undefined
    let inProcessBridge: InProcessToolBridge | undefined
    let promptDir: string | undefined

    const removeRuntimeFiles = () => {
      const bridge = inProcessBridge
      inProcessBridge = undefined
      if (bridge) void bridge.close().catch(error => this.ctx.log('warn', 'Could not close Pi tool bridge', error))
      for (const path of [visionExtension, instructionsExtension, promptDir, tempDir]) {
        if (!path) continue
        try { rmSync(path, { force: true, recursive: path === promptDir || path === tempDir }) } catch (error) {
          this.ctx.log('warn', 'Could not remove Pi runtime file', error)
        }
      }
    }

    const work: ProcessWork | undefined = spec.concurrency?.processWork
    const checkCancelled = () => {
      if (this.cancelReason || admission?.aborted) throw interruptedLaunch(admission?.reason)
    }

    let child: ChildProcess | undefined
    let transport: PiTransport | undefined
    let release: () => void
    let closed: Promise<[number | null, NodeJS.Signals | null]>
    let fallbackOutput: PassThrough[] | undefined
    try {
      checkCancelled()
      const baseEnv: NodeJS.ProcessEnv = { ...this.ctx.env }
      if (spec.tools?.skills) {
        delete baseEnv.WRENYARD_INSTRUCTION_DIRS
        delete baseEnv.WRENYARD_SKILL_FILES
      }
      if (spec.tools?.isolateToolEnv) {
        delete baseEnv.WRENYARD_BOT_TOOL_URL
        delete baseEnv.WRENYARD_BOT_TOOL_TOKEN
        delete baseEnv[BASH_URL]
        delete baseEnv[BASH_TOKEN]
      }
      const env = mergeEnv(baseEnv, spec.env)
      if (sessionDir) {
        if (!spec.session?.continueLatest) mkdirSync(sessionDir, { recursive: true })
        // Keep Pi's internal session dir private inside PiDriver; never exposed on caller spec.
        if (!env.PI_CODING_AGENT_SESSION_DIR && spec.session?.storageMode !== 'direct') {
          env.PI_CODING_AGENT_SESSION_DIR = sessionDir
        }
      }

      const extraExtensions: string[] = []
      if (visionExtension) {
        mkdirSync(dirname(visionExtension), { recursive: true })
        writeFileSync(visionExtension, visionExtensionSource(candidate.vision!), { mode: 0o600 })
        extraExtensions.push(visionExtension)
      }
      if (instructionsExtension && spec.tools?.skills) {
        mkdirSync(dirname(instructionsExtension), { recursive: true })
        writeFileSync(instructionsExtension, instructionExtension(spec.tools.skills), { mode: 0o600 })
        extraExtensions.push(instructionsExtension)
      }
      if (needsPiToolsExtension(spec.tools, env)) {
        const customTools = spec.tools?.customTools ?? []
        const inProcessTools = customTools.filter(tool => !tool.transport && tool.execute)
        if (inProcessTools.length > 0) {
          inProcessBridge = await openInProcessToolBridge(inProcessTools)
          checkCancelled()
        }
        const renderedTools = customTools.map(tool => ({
          name: tool.name,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          ...(tool.parameters !== undefined ? { parameters: tool.parameters } : {}),
          ...(tool.transport
            ? { transport: tool.transport }
            : tool.execute && inProcessBridge
              ? { transport: inProcessBridge.transport }
              : {}),
        }))
        const toolsExtension = join(ensureTempDir(), 'tools.mjs')
        writeFileSync(toolsExtension, renderPiToolsExtension({
          customTools: renderedTools,
          initialActiveTools: spec.tools?.initialActiveTools,
          dynamicToolLoader: spec.tools?.dynamicToolLoader,
          nativeFileGuard: spec.tools?.nativeFileGuard,
          contextUsageFile: spec.tools?.contextUsageFile,
        }), { mode: 0o600 })
        extraExtensions.push(toolsExtension)
      }
      if (spec.tools?.managedShell) {
        const managedBashExtension = join(ensureTempDir(), 'managed-bash.mjs')
        writeManagedBashExtension(managedBashExtension)
        extraExtensions.push(managedBashExtension)
      }

      const { command, args: entryArgs } = this.ctx.transport
        ? { command: this.ctx.executable, args: [] as string[] }
        : piLaunchCommand(this.ctx.executable, [])
      let prompt = spec.prompt
      const skillIndex = spec.tools?.skills ? formatSkillIndex(spec.tools.skills as readonly WorkspaceSkill[]) : ''
      let systemPrompt = [spec.systemPrompt, skillIndex].filter(Boolean).join('\n\n') || undefined
      let generatedPromptFile: string | undefined

      const buildArgs = () => [
        ...entryArgs,
        ...buildPiArgs({
          spec,
          candidate,
          prompt,
          systemPrompt,
          sessionDir,
          resumeHandle,
          extraExtensions,
          generatedPromptFile,
        }),
      ]
      let launchArgs = buildArgs()
      if (windowsCommandLineLength(command, launchArgs) > PI_COMMAND_LINE_BUDGET) {
        const fields: Array<['system' | 'prompt', string | undefined]> = [
          ['system', systemPrompt],
          ['prompt', prompt],
        ]
        const ordered = spec.promptFallbackFile
          ? fields
          : fields.toSorted(([, a], [, b]) => windowsArgLength(b ?? '') - windowsArgLength(a ?? ''))
        for (const [field, text] of ordered) {
          if (!text) continue
          if (field === 'prompt' && spec.promptFallbackFile) {
            prompt = `Use the read tool to load the complete ticket from this file, then carry out the task.\n${spec.promptFallbackFile}`
            launchArgs = buildArgs()
            break
          }
          promptDir ??= mkdtempSync(join(ephemeralBaseDir ?? tmpdir(), '.pi-prompts-'))
          const path = join(promptDir, `${field === 'system' ? (spec.systemPromptMode === 'replace' ? 'system-prompt' : 'append-system-prompt') : 'prompt'}.txt`)
          writeFileSync(path, text, { mode: 0o600, flag: 'wx' })
          if (field === 'prompt') {
            const prefix = spec.overflowPromptPrefix
            prompt = prefix && prompt.startsWith(prefix) ? prefix : 'Use the attached request.'
            generatedPromptFile = path
          } else {
            systemPrompt = path
          }
          launchArgs = buildArgs()
          if (windowsCommandLineLength(command, launchArgs) <= PI_COMMAND_LINE_BUDGET) break
        }
        if (windowsCommandLineLength(command, launchArgs) > PI_COMMAND_LINE_BUDGET) {
          throw new Error('Pi launch arguments exceed the command line budget after moving prompt text to files')
        }
      }

      if (this.ctx.transport) {
        transport = this.ctx.transport({ command, args: launchArgs, cwd: spec.cwd, env, spec, candidate })
        closed = transport.closed
        release = () => { transport!.start() }
        this.inProcessTransport = transport
        this.currentPid = 0
        this.killing = undefined
        try {
          checkCancelled()
          this.ctx.record.session.id = resumeHandle
          await this.ctx.registry.markRunning(spec.meta.workspace ?? spec.cwd, this.ctx.record)
          checkCancelled()
        } catch (error) {
          if (await this.killCurrent()) await closed
          throw error
        }
      } else {
        const shell = posixGateShell()
        const gate = 'IFS= read -r ready && [ "$ready" = start ] && exec "$@" </dev/null'
        const launch: SpawnOptions = { cwd: spec.cwd, env, detached: process.platform !== 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
        let ready = false
        if (shell) {
          child = spawn(shell, ['-c', gate, 'pi', command, ...launchArgs], launch)
          release = () => releaseProcessGate(child!, work)
        } else {
          const windows = await spawnWindowsGated(command, launchArgs, launch, {
            work,
            beforeFallback: () => {
              checkCancelled()
              if ((this.remainingMs() ?? Infinity) <= 0) throw new Error('Pi stopped before launch.')
            },
          })
          ;({ child, release } = windows)
          ready = windows.gated
          if (!ready) {
            fallbackOutput = [child.stdout!, child.stderr!].map(stream => {
              const buffer = stream.pipe(new PassThrough())
              stream.once('close', () => buffer.end())
              return buffer
            })
          }
        }
        boundWindowsOutputDrain(child)
        child.stdin?.on('error', () => { /* The group may have been killed before the gate opened. */ })
        closed = new Promise(resolve => child!.once('close', (code, signal) => resolve([code, signal])))
        const spawned = ready ? undefined : new Promise<void>((resolve, reject) => {
          child!.once('spawn', resolve)
          child!.once('error', reject)
        })
        this.child = child
        this.currentPid = child.pid ?? 0
        this.killing = undefined
        try {
          await spawned
          checkCancelled()
          if (child.pid) {
            this.ctx.record.session.id = resumeHandle
            try { await this.ctx.registry.running(spec.meta.workspace ?? spec.cwd, this.ctx.record, child) } catch (error) {
              if (!fallbackOutput || !childHasExited(child)) throw error
            }
          }
          checkCancelled()
        } catch (error) {
          child.stdin?.destroy()
          for (const buffer of fallbackOutput ?? []) buffer.destroy()
          if (child.pid && await this.killCurrent()) await closed
          throw error
        }
      }
    } catch (error) {
      clearTimeout(this.timer)
      clearTimeout(this.pauseTimer)
      this.child = undefined
      this.inProcessTransport = undefined
      removeRuntimeFiles()
      checkCancelled()
      throw new AgentExecutorError('spawn_failed', error instanceof Error ? error.message : String(error), { cause: error })
    }

    child?.on('error', (error) => this.ctx.log('warn', 'pi child process error', { runId: this.runId, error: String(error) }))
    const pid = child?.pid ?? 0
    this.child = child
    this.currentPid = pid
    const trackBucket = spec.concurrency?.pool === 'interactive' ? 'bot' : 'piWorker'
    const untrack = pid > 0
      ? (this.ctx.lease ? this.ctx.lease.attach(pid) : this.ctx.budget?.trackGroup(pid, trackBucket))
      : undefined
    const effort: ReasoningEffort = candidate.reasoningEffort ?? 'default'
    const attempt: AttemptRecord = {
      model: candidate.model,
      reasoningEffort: effort,
      pid,
      exitCode: 0,
      observation: { outputStarted: false },
      stderrTail: '',
    }

    this.emitAgentEvent({
      v: AGENT_EVENT_SCHEMA_VERSION,
      type: 'run.started',
      runId: this.runId,
      attempt: 0,
      ts: Date.now(),
      model: candidate.model,
      driver: 'pi',
      ...(resumeHandle ? { sessionHandle: resumeHandle } : {}),
      ...(pid ? { pid } : {}),
      owner: this.ctx.record.owner,
      ...(spec.streamLive !== undefined ? { streamLive: spec.streamLive } : {}),
    })

    let ledgerError: string | undefined
    const handleLine = async (line: string): Promise<void> => {
      if (this.stoppedAtTurnEnd || !line.trim()) return
      let parsed: unknown
      try { parsed = JSON.parse(line) } catch { return }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      const record = parsed as Record<string, unknown>
      observeRecord(attempt.observation, record)
      const id = attempt.observation.sessionHandle
      if (id && id !== this.ctx.record.session.id) {
        this.ctx.record.session.id = id
        try { await this.ctx.registry.write(spec.meta.workspace ?? spec.cwd, this.ctx.record) } catch (error) {
          ledgerError = `Could not persist Pi session identity: ${String(error)}`
          void this.killCurrent()
        }
      }
      for (const agentEvent of this.normalizer.feed(record)) {
        this.emitAgentEvent(agentEvent)
      }
      this.stopAtTurnEnd(record)
    }

    let pendingLines = Promise.resolve()
    const lines = new LineSplitter(line => { pendingLines = pendingLines.then(() => handleLine(line)) })
    const stdout = transport ? transport.stdout : (fallbackOutput ? fallbackOutput[0]! : child!.stdout!)
    const stderr = transport ? transport.stderr : (fallbackOutput ? fallbackOutput[1]! : child!.stderr!)
    stdout.on('data', (chunk: Buffer) => {
      stdout.pause()
      lines.write(chunk)
      void pendingLines.then(() => stdout.resume(), () => stdout.destroy())
    })
    stderr?.on('data', (chunk: Buffer) => {
      attempt.stderrTail = (attempt.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES)
    })
    child?.once('exit', () => {
      if (process.platform === 'win32') return
      void signalProcessTree(pid, 'SIGKILL').catch(() => { /* the group is already gone */ })
    })

    const finished = closed.then(async ([code, signal]) => {
      this.child = undefined
      this.inProcessTransport = undefined
      untrack?.()
      clearTimeout(this.timer)
      this.timer = undefined
      if (fallbackOutput) await Promise.all(fallbackOutput.map(stream => streamFinished(stream, { cleanup: true })))
      if (transport) await streamFinished(transport.stdout, { cleanup: true }).catch(() => {})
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
      child?.stdin?.destroy()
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

  private async drive(attempt: AttemptRecord, finished: Promise<void>): Promise<AgentRunOutcome> {
    await finished
    const error = this.attemptError(attempt)
    await this.ctx.unregisterBash?.()
    return this.finish(attempt, error)
  }

  private async finish(attempt: AttemptRecord, error?: string): Promise<AgentRunOutcome> {
    if (this.pauseTimer) clearTimeout(this.pauseTimer)
    const { spec, resumeHandle, registry, record } = this.ctx
    const sessionHandle = attempt.observation.sessionHandle ?? resumeHandle
    const pause = error && !this.cancelReason && !this.timedOut && !attempt.signal
      ? upstreamPause([error, attempt.observation.diagnostic, attempt.stderrTail].join('\n'), spec.upstreamPauses)
      : undefined
    for (const turnEvent of this.normalizer.flushTurn(error)) {
      this.emitAgentEvent(turnEvent)
    }
    const status: AgentRunStatus = this.timedOut ? 'timed_out'
      : this.cancelReason === 'shutdown' || this.cancelReason === 'pause' ? 'interrupted'
      : this.cancelReason !== undefined ? 'cancelled'
      : error || attempt.exitCode !== 0 || attempt.signal !== undefined ? 'failed'
      : 'completed'
    const finalText = this.normalizer.finalText
    const outcome: AgentRunOutcome = {
      status,
      finalText,
      ...(sessionHandle ? { sessionHandle } : {}),
      ...(this.normalizer.observedUsage ? { usage: this.normalizer.observedUsage } : {}),
      model: attempt.model,
      reasoningEffort: attempt.reasoningEffort,
      exitCode: attempt.exitCode,
      ...(attempt.signal ? { signal: attempt.signal } : {}),
      outputStarted: attempt.observation.outputStarted,
      timedOut: this.timedOut,
      cancelled: this.cancelReason !== undefined,
      ...(this.cancelReason ? { cancelReason: this.cancelReason } : {}),
      ...(this.cancelReason === 'pause' ? { pauseForced: this.pauseForced } : {}),
      ...(pause ? { upstreamPause: pause } : {}),
      ...(error ? { error } : {}),
    }

    this.emitAgentEvent({
      v: AGENT_EVENT_SCHEMA_VERSION,
      type: 'run.ended',
      runId: this.runId,
      attempt: 0,
      ts: Date.now(),
      status,
      model: attempt.model,
      ...(sessionHandle ? { sessionHandle } : {}),
      ...(finalText ? { finalText } : {}),
      exitCode: outcome.exitCode,
      cancelled: outcome.cancelled,
      ...(this.cancelReason ? { cancelReason: this.cancelReason } : {}),
      timedOut: outcome.timedOut,
      ...(error ? { error } : {}),
      ...(this.normalizer.observedUsage ? { usage: this.normalizer.observedUsage } : {}),
    })
    await this.canonicalLog.flush()

    try {
      if (spec.meta.resultFilePath) {
        mkdirSync(dirname(spec.meta.resultFilePath), { recursive: true })
        writeFileAtomic(spec.meta.resultFilePath, JSON.stringify({
          run_id: this.runId,
          driver: 'pi',
          exit_code: outcome.exitCode,
          signal: outcome.signal ?? null,
          model: outcome.model,
          reasoning_effort: outcome.reasoningEffort,
          session_handle: sessionHandle ?? null,
          events_log: spec.meta.eventsLog ?? null,
          output_started: outcome.outputStarted,
          timed_out: outcome.timedOut,
          cancelled: outcome.cancelled,
          cancel_reason: outcome.cancelReason ?? null,
          pause_forced: outcome.pauseForced ?? false,
          upstream_paused: outcome.upstreamPause,
          error: outcome.error ?? null,
          started_at: this.startedAt.toISOString(),
          finished_at: new Date().toISOString(),
          ...(spec.retentionTicketKeys && { ticket_keys: spec.retentionTicketKeys }),
          ...(spec.tools?.managedShell ? { bash_queued_ms: Math.round(this.queuedMs) } : {}),
          attempts: [{
            model: attempt.model,
            reasoning_effort: attempt.reasoningEffort,
            pid: attempt.pid,
            exit_code: attempt.exitCode,
            signal: attempt.signal ?? null,
            output_started: attempt.observation.outputStarted,
            session_handle: attempt.observation.sessionHandle ?? null,
            events_log: spec.meta.eventsLog ?? null,
            error: error ?? null,
          }],
        }, null, 2) + '\n')
      }
      const workspace = spec.meta.workspace ?? spec.cwd
      const keepRecord = spec.retention === 'keep'
      const interrupted = keepRecord && (outcome.cancelReason === 'shutdown' || outcome.cancelReason === 'pause')
      record.state = interrupted ? 'interrupted' : 'finished'
      await registry.write(workspace, record)
      if (!keepRecord) await registry.remove(workspace, this.runId, record)
    } catch (writeError) {
      this.ctx.log('warn', 'pi result file write failed', { runId: this.runId, error: String(writeError) })
    }
    return outcome
  }
}

export interface PiDriverOptions {
  readonly env: NodeJS.ProcessEnv
  readonly registry: RunRegistry
  readonly resolveExecutable?: (env: NodeJS.ProcessEnv) => Promise<string>
  readonly resolveReasoningEfforts?: (model: string) => Promise<readonly ReasoningEffort[] | undefined>
  readonly transport?: PiTransportFactory
  readonly budget?: ResourceBudgetManager
  readonly log: (level: 'info' | 'warn', message: string, meta?: unknown) => void
}

export interface PiDriverExecuteContext {
  readonly candidate: AgentModelCandidate
  readonly record: RunRecord
  readonly lease?: Lease
  readonly unregisterBash?: () => Promise<void>
  readonly broadcastAgentEvent?: AgentEventListener
  readonly onEvent?: AgentEventListener
  readonly beforeSpawn?: () => void | Promise<void>
  readonly onRunCreated?: (run: PiRun) => void
  readonly signal?: AbortSignal
}

/**
 * Private Pi execution driver.
 * Owns Pi binary discovery, Pi argv construction, private `piDir` layout,
 * temporary extension generation, session tail repair, and Pi model discovery.
 */
export class PiDriver implements ExecutionDriver {
  readonly id = 'pi'
  private readonly resolveExecutable: (env: NodeJS.ProcessEnv) => Promise<string>

  constructor(private readonly options: PiDriverOptions) {
    this.resolveExecutable = options.resolveExecutable ?? resolvePiExecutable
  }

  canHandle(model: string): boolean {
    const trimmed = model.trim()
    if (!trimmed) return false
    if (trimmed.toLowerCase().startsWith('acp:')) return false
    const parsed = parseModelId(trimmed)
    return !parsed || parsed.client === PI_CLIENT_ID
  }

  resolveSessionDir(spec: Pick<AgentRunSpec, 'session' | 'env'>): string | undefined {
    return resolvePiSessionDir(spec.session?.storageDir, spec.session?.storageMode)
      ?? spec.env?.PI_CODING_AGENT_SESSION_DIR
  }

  async resolveCandidateEffort(candidate: AgentModelCandidate): Promise<AgentModelCandidate> {
    if (!this.options.resolveReasoningEfforts) return candidate
    const parsed = parseModelId(candidate.model)
    const internalModel = parsed?.client === PI_CLIENT_ID && !isDefaultModelId(parsed.id) ? parsed.model : candidate.model
    const lookupKey = candidate.provider ? `${candidate.provider}/${internalModel}` : candidate.model
    const supported = await this.options.resolveReasoningEfforts(lookupKey)
    if (!supported || supported.length === 0 || (supported.length === 1 && supported[0] === 'default')) {
      return candidate
    }
    const requested = candidate.reasoningEffort ?? 'default'
    const effective = requested === 'default' && !supported.includes('default') ? 'medium' : requested
    return { ...candidate, reasoningEffort: resolveReasoningEffort(effective, supported) }
  }

  async run(spec: AgentRunSpec, options: ExecutionDriverRunOptions = {}): Promise<AgentRunHandle> {
    const raw = spec.modelChain[0]
    const baseCandidate: AgentModelCandidate = typeof raw === 'string'
      ? { model: raw, reasoningEffort: parseModelId(raw)?.thinkingLevel ?? 'default' }
      : { ...raw, reasoningEffort: raw.reasoningEffort ?? parseModelId(raw.model)?.thinkingLevel ?? 'default' }
    const candidate = await this.resolveCandidateEffort(baseCandidate)
    const sessionDir = this.resolveSessionDir(spec)
    const resumeHandle = spec.session?.handle ?? spec.sessionHandle
    const workspace = spec.meta.workspace ?? spec.cwd
    const record = await this.options.registry.start(workspace, {
      run_id: spec.meta.runId,
      owner: spec.meta.owner ?? { kind: 'session', ref: spec.meta.runId },
      cwd: spec.cwd,
      session: { id: resumeHandle, dir: sessionDir },
      result_file: spec.meta.resultFilePath ?? '',
      driver: 'pi',
      ...(spec.meta.eventsLog ? { events_log: spec.meta.eventsLog } : {}),
      repair_mode: spec.session?.repairMode,
      can_truncate: spec.session?.canTruncate,
      ...(spec.tools?.managedShell ? { managed_bash: true } : {}),
    })
    if (!record) throw new AgentExecutorError('run_active', `run ${spec.meta.runId} is already active`)
    return this.execute(spec, {
      candidate,
      record,
      onEvent: options.onEvent,
      beforeSpawn: options.beforeSpawn,
      signal: options.signal,
    })
  }

  async execute(spec: AgentRunSpec, ctx: PiDriverExecuteContext): Promise<PiRun> {
    const candidate = await this.resolveCandidateEffort(ctx.candidate)
    const env: NodeJS.ProcessEnv = { ...this.options.env, WRENYARD_SCOPE: spec.env?.WRENYARD_SCOPE ?? 'agent' }
    const executable = this.options.transport && !this.options.resolveExecutable
      ? 'pi-in-process'
      : await this.resolveExecutable(mergeEnv(env, spec.env))
    if (ctx.signal?.aborted) throw interruptedLaunch(ctx.signal.reason)
    if (spec.meta.resultFilePath) {
      mkdirSync(dirname(spec.meta.resultFilePath), { recursive: true })
      rmSync(spec.meta.resultFilePath, { force: true })
    }
    await ctx.beforeSpawn?.()
    if (ctx.signal?.aborted) throw interruptedLaunch(ctx.signal.reason)
    const sessionDir = this.resolveSessionDir(spec)
    const resumeHandle = spec.session?.handle ?? spec.sessionHandle
    const run = new PiRun({
      spec,
      candidate,
      executable,
      env,
      sessionDir,
      resumeHandle,
      registry: this.options.registry,
      record: ctx.record,
      transport: this.options.transport,
      budget: this.options.budget,
      lease: ctx.lease,
      unregisterBash: ctx.unregisterBash,
      broadcastAgentEvent: ctx.broadcastAgentEvent,
      log: this.options.log,
    })
    if (ctx.onEvent) run.subscribe(ctx.onEvent)
    ctx.onRunCreated?.(run)
    await run.start(ctx.signal)
    return run
  }

  async prepareResume(options: PrepareResumeOptions, effects: ToolEffects, record?: RunRecord): Promise<SessionResumePreparation | undefined> {
    const dir = resolvePiSessionDir(options.storageDir, options.storageMode) ?? record?.session.dir
    const session = { id: options.sessionHandle ?? record?.session.id, dir }
    const path = await findPiSession(options.cwd, session, this.options.env)
    if (!path) return undefined
    const repaired = await repairSessionTail(path, effects, options.truncate ? 'truncate' : 'append', record?.managed_bash)
    return {
      ...(repaired.sessionId ? { sessionHandle: repaired.sessionId } : {}),
      canTruncate: repaired.canTruncate,
      notes: repaired.notes,
    }
  }

  async inspectSessionTurn(options: InspectSessionTurnOptions): Promise<SessionTurnInspection> {
    const dir = resolvePiSessionDir(options.storageDir, options.storageMode)
    const path = await findPiSession(options.cwd, { id: options.sessionHandle, dir }, this.options.env)

    // When a `since` bound + sessionHandle without promptMarker is given (e.g. completed worker turn or saved channel turn):
    if (options.since && !options.promptMarker) {
      if (path) {
        if (options.sessionHandle) {
          const workerDone = await completedWorkerTurn(path, options.sessionHandle, options.since).catch(() => false)
          const saved = await readPiSavedTurn(path, options.since)
          return {
            sessionHandle: options.sessionHandle,
            promptInjected: false,
            completed: workerDone || saved.completed,
            finalText: saved.finalText,
            ...(saved.model ? { model: saved.model } : {}),
            ...(saved.lastActivityAt !== undefined ? { lastActivityAt: saved.lastActivityAt } : {}),
          }
        }
        const saved = await readPiSavedTurn(path, options.since)
        return {
          promptInjected: false,
          completed: saved.completed,
          finalText: saved.finalText,
          ...(saved.model ? { model: saved.model } : {}),
          ...(saved.lastActivityAt !== undefined ? { lastActivityAt: saved.lastActivityAt } : {}),
        }
      }
      if (options.eventsLog) {
        const page = await readCanonicalEvents({ path: options.eventsLog, limit: 10_000 })
        const sinceMs = Date.parse(options.since)
        const relevant = Number.isFinite(sinceMs) ? page.events.filter(event => event.ts >= sinceMs) : page.events
        const ended = relevant.findLast(event => event.type === 'turn.finished' || event.type === 'run.ended')
        const completed = Boolean(
          ended && (ended.type === 'turn.finished' ? !ended.error : ended.status === 'completed'),
        )
        return {
          ...(options.sessionHandle ? { sessionHandle: options.sessionHandle } : {}),
          promptInjected: false,
          completed,
          finalText: extractFinalTextFromEvents(relevant),
          ...(relevant.at(-1)?.ts ? { lastActivityAt: relevant.at(-1)!.ts } : {}),
        }
      }
      return {
        ...(options.sessionHandle ? { sessionHandle: options.sessionHandle } : {}),
        promptInjected: false,
        completed: false,
        finalText: '',
      }
    }

    if (path) {
      const state = await readPiTurnState(path, options.promptMarker)
      const promptInjected = options.promptMarker
        ? (state.promptInjected || await piSessionContainsUserPrompt(path, options.promptMarker).catch(() => false))
        : false
      return { ...state, promptInjected }
    }

    if (options.eventsLog) {
      const page = await readCanonicalEvents({ path: options.eventsLog, limit: 10_000 })
      const promptInjected = options.promptMarker
        ? page.events.some(event => event.type === 'turn.started' && Boolean(event.prompt?.includes(options.promptMarker!)))
        : false
      const ended = page.events.findLast(event => event.type === 'turn.finished' || event.type === 'run.ended')
      const completed = Boolean(ended && (ended.type === 'turn.finished' ? !ended.error : ended.status === 'completed'))
      return {
        ...(options.sessionHandle ? { sessionHandle: options.sessionHandle } : {}),
        promptInjected,
        completed,
        finalText: extractFinalTextFromEvents(page.events),
        ...(page.events.at(-1)?.ts ? { lastActivityAt: page.events.at(-1)!.ts } : {}),
      }
    }

    return {
      ...(options.sessionHandle ? { sessionHandle: options.sessionHandle } : {}),
      promptInjected: false,
      completed: false,
      finalText: '',
    }
  }
}
