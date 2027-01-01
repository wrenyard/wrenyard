/**
 * ACP execution run: drives one canonical `<client>:<model>` attempt through
 * `@wrenyard/client-acp`, emitting canonical `AgentEvent`s and settling to
 * an engine-agnostic `AgentRunOutcome`.
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  AcpAgent,
  AcpError,
  BUILTIN_ACP_CLIENTS,
  normalizeCustomClients,
  resolveOnPath,
  type AcpClientDefinition,
  type AcpTransportFactory,
  type RecordSink,
} from '@wrenyard/client-acp'
import { signalProcessTree } from '@wrenyard/execution'
import type { ReasoningEffort } from '@wrenyard/models'
import { CanonicalEventLog, CanonicalEventNormalizer } from '../../canonical-log.mts'
import {
  AGENT_EVENT_SCHEMA_VERSION,
  type AgentCancelReason,
  type AgentEvent,
  type AgentEventListener,
  type AgentModelCandidate,
  type AgentRunHandle,
  type AgentRunOutcome,
  type AgentRunSpec,
  type AgentRunStatus,
} from '../../contract.mts'
import type { RunOwner, RunRecord, RunRegistry } from '../../run-registry.mts'
import { openAcpMcpToolBridge, type AcpMcpToolBridge } from './mcp-tool-bridge.mts'

/** The client registry of one launch: builtins plus `acp.clients`, each resolved against `PATH` when asked for. */
export function defaultResolveAcpClient(customClients: unknown, env: NodeJS.ProcessEnv, platform = process.platform) {
  const definitions = new Map<string, AcpClientDefinition>()
  for (const client of [...BUILTIN_ACP_CLIENTS, ...normalizeCustomClients(customClients)]) definitions.set(client.id, client)
  return async (client: string): Promise<AcpClientDefinition | undefined> => {
    const definition = definitions.get(client)
    if (!definition) return undefined
    const executable = resolveOnPath(definition.command, { platform, env })
    return executable ? { ...definition, command: executable } : undefined
  }
}

/** Why an ACP attempt ended before it produced output: the next model of the chain may take over for all but `acp_failed`. */
export type AcpAttemptFailure = 'acp_client_missing' | 'acp_spawn_failed' | 'acp_auth_required' | 'acp_rate_limited'
  | 'acp_unavailable' | 'acp_failed'

/** Classify an ACP failure: output already produced is a plain failure; before that, a quota, an outage, auth or the launch. */
export function classifyAcpFailure(error: unknown, outputStarted: boolean): AcpAttemptFailure {
  if (outputStarted) return 'acp_failed'
  const text = error instanceof Error ? error.message : String(error)
  const code = error instanceof AcpError ? error.code : /^acp_[a-z_]+/.exec(text)?.[0]
  if (code === 'acp_auth_required') return 'acp_auth_required'
  if (code === 'acp_spawn_failed' || code === 'acp_initialize_failed') return 'acp_spawn_failed'
  if (error instanceof AcpRunError) return error.failure
  if (/\b(?:429|rate[-_ ]?limit\w*|(?:insufficient_)?quota(?:_exceeded)?|too many requests|usage[-_ ]limit)\b/i.test(text)) return 'acp_rate_limited'
  if (/\b(?:overloaded|unavailable|unauthorized|forbidden|401|403|502|503|529|timed out|timeout|econnreset|econnrefused|socket hang up|fetch failed)\b/i.test(text)) return 'acp_unavailable'
  return 'acp_failed'
}

/** Whether the next candidate of the chain may take over after this failure. */
export function acpFallbackAllowed(failure: AcpAttemptFailure): boolean {
  return failure !== 'acp_failed'
}

/** An ACP attempt that ended before output; `failure` tells the executor whether the chain continues. */
export class AcpRunError extends Error {
  constructor(readonly failure: AcpAttemptFailure, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AcpRunError'
  }
}

export interface AcpRunOptions {
  readonly spec: AgentRunSpec
  readonly client: AcpClientDefinition
  readonly model: string
  readonly candidate: AgentModelCandidate
  readonly reasoningEffort: ReasoningEffort
  readonly env: NodeJS.ProcessEnv
  readonly registry: RunRegistry
  readonly record: RunRecord
  readonly transport?: AcpTransportFactory
  readonly broadcastAgentEvent?: AgentEventListener
  readonly log: (level: 'info' | 'warn', message: string, meta?: unknown) => void
  readonly initializeTimeoutMs?: number
  unregisterBash?: () => Promise<void>
}

/** Appends complete JSON lines to a run's `events.jsonl`; a run without a path keeps none. */
export class EventsLog {
  private created = false
  constructor(readonly path: string | undefined) {}

  async write(record: Readonly<Record<string, unknown>>): Promise<void> {
    if (!this.path) return
    if (!this.created) { mkdirSync(dirname(this.path), { recursive: true }); this.created = true }
    await appendFile(this.path, JSON.stringify(record) + '\n')
  }
}

interface AcpObservation {
  outputStarted: boolean
  error?: string
}

function observeAcpRecord(state: AcpObservation, record: Record<string, unknown>): void {
  if (record.type === 'tool_execution_start' || record.type === 'tool_execution_end') { state.outputStarted = true; return }
  if (record.type !== 'message_update' && record.type !== 'message_end') return
  const message = record.message as { role?: string; content?: unknown } | undefined
  if (message?.role !== 'assistant') return
  const content = message.content
  const visible = typeof content === 'string' ? content.trim() !== '' : Array.isArray(content) && content.some((block: { type?: string; text?: string }) =>
    block?.type === 'text' ? !!block.text?.trim() : block?.type === 'toolCall')
  if (visible) state.outputStarted = true
}

/**
 * One ACP attempt implementing `AgentRunHandle`.
 */
export class AcpRun implements AgentRunHandle {
  readonly model: string
  private readonly listeners = new Set<AgentEventListener>()
  private readonly canonicalLog: CanonicalEventLog
  private readonly normalizer: CanonicalEventNormalizer
  private readonly startedAt = new Date()
  private readonly observation: AcpObservation = { outputStarted: false }
  private agent?: AcpAgent
  private toolBridge?: AcpMcpToolBridge
  private sessionResumed = false
  private currentPid = 0
  private cancelReason?: AgentCancelReason
  private pauseRequested = false
  private pauseForced = false
  private pauseTimer?: ReturnType<typeof setTimeout>
  private timedOut = false
  private deadlineTimer?: ReturnType<typeof setTimeout>
  private readonly deadline?: number
  private settled?: Promise<AgentRunOutcome>
  private killing?: Promise<boolean>
  private toolCalls = 0

  constructor(private readonly options: AcpRunOptions) {
    this.model = options.candidate.model
    this.canonicalLog = new CanonicalEventLog(options.spec.meta.eventsLog)
    this.normalizer = new CanonicalEventNormalizer({
      runId: options.spec.meta.runId,
      attempt: 0,
      initialPrompt: options.spec.prompt,
    })
    this.deadline = options.spec.timeoutMs !== undefined ? performance.now() + options.spec.timeoutMs : undefined
  }

  get runId(): string { return this.options.spec.meta.runId }

  get pid(): number { return this.currentPid }

  get result(): Promise<AgentRunOutcome> {
    if (!this.settled) throw new Error('acp run has not started')
    return this.settled
  }

  subscribe(listener: AgentEventListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emitAgentEvent(event: AgentEvent): void {
    void this.canonicalLog.append(event).catch(error => this.options.log('warn', 'acp events log write failed', { runId: this.runId, error: String(error) }))
    for (const listener of [...this.listeners]) {
      try { listener(event) } catch (error) { this.options.log('warn', 'acp agent event subscriber failed', error) }
    }
    try { this.options.broadcastAgentEvent?.(event) } catch (error) { this.options.log('warn', 'acp agent event broadcast failed', error) }
  }

  async start(signal?: AbortSignal): Promise<void> {
    const { spec, client, env, registry, record } = this.options
    const resumeHandle = spec.session?.handle ?? spec.sessionHandle
    const opening = (async () => {
      if (signal?.aborted) throw new Error('the acp launch was interrupted before spawn')
      const customTools = spec.tools?.customTools ?? []
      if (customTools.length > 0) {
        this.toolBridge = await openAcpMcpToolBridge(customTools, env)
      }
      if (signal?.aborted) {
        await this.closeToolBridge()
        throw new Error('the acp launch was interrupted before spawn')
      }
      let agent: AcpAgent
      try {
        agent = this.agent = await AcpAgent.connect({ command: client.command, args: client.args }, {
          cwd: spec.cwd,
          env,
          transport: this.options.transport,
          initializeTimeoutMs: this.options.initializeTimeoutMs,
          log: message => this.options.log('info', message),
        })
      } catch (error) {
        await this.closeToolBridge()
        throw error
      }
      try {
        const session = await agent.openSession({
          sessionId: resumeHandle,
          cwd: spec.cwd,
          model: this.options.model,
          thinkingLevel: this.options.reasoningEffort,
          ...(this.toolBridge ? { mcpServers: [this.toolBridge.server] } : {}),
        })
        this.sessionResumed = session.resumed
        record.driver = 'acp'
        record.session.id = session.sessionId
        const child = agent.child
        this.currentPid = child?.pid ?? 0
        if (child?.pid) await registry.running(spec.meta.workspace ?? spec.cwd, record, child)
        else await registry.markRunning(spec.meta.workspace ?? spec.cwd, record)
      } catch (error) {
        agent.close()
        await this.closeToolBridge()
        throw error
      }
    })()
    this.settled = opening.then(() => this.drive()).catch(error => error instanceof AcpRunError ? Promise.reject(error) : this.fail(error))
    void this.settled.catch(() => {})
    await opening
  }

  async cancel(reason: AgentCancelReason): Promise<void> {
    this.cancelReason ??= reason
    if (this.pauseTimer) clearTimeout(this.pauseTimer)
    await this.cancelSession()
    await this.settled?.catch(() => undefined)
  }

  pause(graceMs: number): void {
    if (this.cancelReason || this.pauseRequested) return
    this.pauseRequested = true
    void this.agent?.cancel().catch(error => this.options.log('warn', 'acp cancel failed', { runId: this.runId, error: String(error) }))
    const force = () => {
      if (this.cancelReason) return
      this.pauseForced = true
      this.cancelReason = 'pause'
      void this.terminate()
    }
    if (graceMs <= 0) force()
    else {
      this.pauseTimer = setTimeout(force, graceMs)
      this.pauseTimer.unref()
    }
  }

  private settlePause(): void {
    if (this.pauseTimer) clearTimeout(this.pauseTimer)
    if (this.pauseRequested && !this.cancelReason) this.cancelReason = 'pause'
  }

  private async cancelSession(): Promise<void> {
    try { await this.agent?.cancel() } catch { /* the agent may already be gone */ }
  }

  private terminate(): Promise<boolean> {
    if (this.killing) return this.killing
    const pid = this.currentPid
    const close = () => { try { this.agent?.close() } catch { /* already closed */ } }
    if (!pid) { close(); return Promise.resolve(true) }
    this.killing = signalProcessTree(pid, 'SIGKILL', () => { close(); return true }).then(sent => { close(); return sent }).catch(error => {
      this.killing = undefined
      this.options.log('warn', 'acp process group kill failed', { runId: this.runId, pid, error: String(error) })
      return false
    })
    return this.killing
  }

  private promptText(): string {
    const { spec } = this.options
    const taskPrompt = spec.promptFallbackFile
      ? `Use the read tool to load the complete ticket from this file, then carry out the task.\n${spec.promptFallbackFile}\n\n${spec.prompt}`
      : spec.promptFile
        ? `Read ${spec.promptFile} first, then: ${spec.prompt}`
        : spec.prompt
    if (this.sessionResumed) return taskPrompt
    const systemPrompt = spec.systemPrompt?.trim()
    if (!systemPrompt) return taskPrompt
    return `<system-instructions>\n${systemPrompt}\n</system-instructions>\n\n${taskPrompt}`
  }

  private recordSink(): RecordSink {
    return record => {
      observeAcpRecord(this.observation, record)
      if (record.type === 'tool_execution_start') this.toolCalls++
      for (const agentEvent of this.normalizer.feed(record)) {
        this.emitAgentEvent(agentEvent)
      }
    }
  }

  private async drive(): Promise<AgentRunOutcome> {
    const agent = this.agent!
    const sessionId = this.options.record.session.id!
    this.emitAgentEvent({
      v: AGENT_EVENT_SCHEMA_VERSION,
      type: 'run.started',
      runId: this.runId,
      attempt: 0,
      ts: Date.now(),
      model: this.model,
      driver: 'acp',
      ...(sessionId ? { sessionHandle: sessionId } : {}),
      ...(this.currentPid ? { pid: this.currentPid } : {}),
      owner: this.options.record.owner,
      ...(this.options.spec.streamLive !== undefined ? { streamLive: this.options.spec.streamLive } : {}),
    })
    if (this.deadline !== undefined) {
      this.deadlineTimer = setTimeout(() => {
        this.timedOut = true
        void this.cancelSession().finally(() => { void this.terminate() })
      }, Math.min(2_147_483_647, Math.max(0, Math.ceil(this.deadline - performance.now()))))
      this.deadlineTimer.unref?.()
    }
    let error: string | undefined
    let failed: unknown
    try {
      await agent.prompt(sessionId, this.promptText(), this.recordSink())
      this.settlePause()
    } catch (caught) {
      this.settlePause()
      if (this.cancelReason !== undefined || this.timedOut) { /* a stop the daemon asked for */ }
      else failed = caught
    } finally {
      clearTimeout(this.deadlineTimer)
      await this.cancelSession()
      await this.terminate()
      await this.closeToolBridge()
      await this.canonicalLog.flush()
    }
    if (failed !== undefined && !this.observation.outputStarted) await this.fail(failed)
    const failure = classifyAcpFailure(failed, true)
    error = failed === undefined ? undefined : failure === 'acp_failed' ? (failed instanceof Error ? failed.message : String(failed)) : undefined
    return this.finish(error)
  }

  private async fail(caught: unknown): Promise<never> {
    await this.terminate()
    await this.closeToolBridge()
    await this.releaseBash()
    const { spec, registry, record } = this.options
    await registry.remove(spec.meta.workspace ?? spec.cwd, this.runId, record).catch(() => undefined)
    throw new AcpRunError(classifyAcpFailure(caught, false), caught instanceof Error ? caught.message : String(caught), { cause: caught })
  }

  private async finish(error?: string): Promise<AgentRunOutcome> {
    const { spec, registry, record } = this.options
    const sessionHandle = record.session.id ?? spec.session?.handle ?? spec.sessionHandle
    for (const turnEvent of this.normalizer.flushTurn(error)) {
      this.emitAgentEvent(turnEvent)
    }
    const status: AgentRunStatus = this.timedOut ? 'timed_out'
      : this.cancelReason === 'shutdown' || this.cancelReason === 'pause' ? 'interrupted'
      : this.cancelReason !== undefined ? 'cancelled'
      : error ? 'failed'
      : 'completed'
    const finalText = this.normalizer.finalText
    const outcome: AgentRunOutcome = {
      status,
      finalText,
      ...(sessionHandle ? { sessionHandle } : {}),
      ...(this.normalizer.observedUsage ? { usage: this.normalizer.observedUsage } : {}),
      model: this.model,
      reasoningEffort: this.options.reasoningEffort,
      exitCode: error || this.timedOut ? 1 : 0,
      outputStarted: this.observation.outputStarted,
      timedOut: this.timedOut,
      cancelled: this.cancelReason !== undefined,
      ...(this.cancelReason ? { cancelReason: this.cancelReason } : {}),
      ...(this.cancelReason === 'pause' ? { pauseForced: this.pauseForced } : {}),
      ...(error ? { error } : {}),
    }

    this.emitAgentEvent({
      v: AGENT_EVENT_SCHEMA_VERSION,
      type: 'run.ended',
      runId: this.runId,
      attempt: 0,
      ts: Date.now(),
      status,
      model: this.model,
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
      const file = spec.meta.resultFilePath
      if (file) {
        mkdirSync(dirname(file), { recursive: true })
        const temporary = `${file}.${process.pid}.tmp`
        const attempt = {
          model: outcome.model,
          reasoning_effort: outcome.reasoningEffort,
          pid: this.currentPid,
          exit_code: outcome.exitCode,
          signal: null,
          output_started: outcome.outputStarted,
          session_handle: sessionHandle ?? null,
          acp_session_id: sessionHandle ?? null,
          events_log: spec.meta.eventsLog ?? null,
          error: error ?? null,
        }
        writeFileSync(temporary, JSON.stringify({
          run_id: this.runId,
          driver: 'acp',
          exit_code: outcome.exitCode,
          signal: null,
          model: outcome.model,
          reasoning_effort: outcome.reasoningEffort,
          session_handle: sessionHandle ?? null,
          acp_session_id: sessionHandle ?? null,
          events_log: spec.meta.eventsLog ?? null,
          output_started: outcome.outputStarted,
          timed_out: outcome.timedOut,
          cancelled: outcome.cancelled,
          cancel_reason: outcome.cancelReason ?? null,
          pause_forced: outcome.pauseForced ?? false,
          error: outcome.error ?? null,
          started_at: this.startedAt.toISOString(),
          finished_at: new Date().toISOString(),
          tool_calls: this.toolCalls,
          ...(spec.retentionTicketKeys && { ticket_keys: spec.retentionTicketKeys }),
          attempts: [attempt],
        }, null, 2) + '\n', { mode: 0o600 })
        renameSync(temporary, file)
      }
      const keepRecord = spec.retention === 'keep'
      const interrupted = keepRecord && (this.cancelReason === 'shutdown' || this.cancelReason === 'pause')
      record.state = interrupted ? 'interrupted' : 'finished'
      await registry.write(spec.meta.workspace ?? spec.cwd, record)
      if (!keepRecord) await registry.remove(spec.meta.workspace ?? spec.cwd, this.runId, record)
    } catch (writeError) {
      this.options.log('warn', 'acp result file write failed', { runId: this.runId, error: String(writeError) })
    }
    await this.releaseBash()
    return outcome
  }

  private async closeToolBridge(): Promise<void> {
    const bridge = this.toolBridge
    this.toolBridge = undefined
    await bridge?.close().catch(error => this.options.log('warn', 'acp custom tool bridge close failed', { runId: this.runId, error: String(error) }))
  }

  private async releaseBash(): Promise<void> {
    const release = this.options.unregisterBash
    this.options.unregisterBash = undefined
    await release?.().catch(error => this.options.log('warn', 'acp managed bash release failed', { runId: this.runId, error: String(error) }))
  }
}

export type { RunOwner }
