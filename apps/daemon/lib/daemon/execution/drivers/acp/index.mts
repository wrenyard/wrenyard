import { mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  AcpAgent,
  acpModelId,
  discoverAcpClients,
  normalizeCustomClients,
  type AcpClientDefinition,
  type AcpClientProbe,
  type AcpTransportFactory,
  type ProbeHandshakeResult,
} from '@wrenyard/client-acp'
import type { ReasoningEffort } from '@wrenyard/models'
import { isSelectableThinkingLevel, PI_CLIENT_ID, parseModelId, type AcpClientStatus } from '@wrenyard/protocol'
import { mergeEnv } from '../../../../core/project/env.mts'
import { extractFinalTextFromEvents } from '../../canonical-log.mts'
import {
  AgentExecutorError,
  type AgentEvent,
  type AgentEventListener,
  type AgentModelCandidate,
  type AgentRunHandle,
  type AgentRunSpec,
  type ExecutionDriver,
  type ExecutionDriverRunOptions,
  type InspectSessionTurnOptions,
  type PrepareResumeOptions,
  type SessionResumePreparation,
  type SessionTurnInspection,
} from '../../contract.mts'
import type { RunRecord, RunRegistry } from '../../run-registry.mts'
import {
  AcpRun,
  AcpRunError,
  acpFallbackAllowed,
  classifyAcpFailure,
  defaultResolveAcpClient,
  EventsLog,
  type AcpAttemptFailure,
} from './acp-run.mts'

export {
  AcpRun,
  AcpRunError,
  acpFallbackAllowed,
  classifyAcpFailure,
  defaultResolveAcpClient,
  EventsLog,
  type AcpAttemptFailure,
  type AcpClientDefinition,
  type AcpClientProbe,
  type AcpTransportFactory,
  type ProbeHandshakeResult,
}

/** One ACP client model as canonical `<client>:<model>`; the client id is the provider. */
export interface AcpDiscoveredModel {
  readonly id: string
  readonly displayName: string
  readonly client: string
  readonly clientDisplayName: string
  readonly reasoningEfforts?: readonly ReasoningEffort[]
}

/** The result of one ACP discovery pass over the registered clients. */
export interface AcpDiscoveryResult {
  readonly models: readonly AcpDiscoveredModel[]
  readonly clients: readonly AcpClientStatus[]
  /** Client ids whose executable is installed on PATH, but whose handshake transiently failed or timed out. */
  readonly failedClients?: readonly string[]
}

export interface AcpDiscoveryOptions {
  /** Raw `acp.clients` entries of `config.json`, merged into the built-in registry. */
  readonly customClients?: unknown
  /** Working directory of the probe processes; defaults to the daemon's own cwd. */
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly initializeTimeoutMs?: number
}

/** Normalize user-configured `acp.clients` entries without leaking `@wrenyard/client-acp` outside the ACP driver. */
export function normalizeAcpCustomClients(value: unknown): AcpClientDefinition[] {
  return normalizeCustomClients(value)
}

/** Launch an ACP client, complete `initialize`, read the models and thought levels of a fresh session, and terminate it. */
export async function acpHandshake(
  definition: AcpClientDefinition,
  executable: string,
  options: AcpDiscoveryOptions = {},
): Promise<ProbeHandshakeResult> {
  const agent = await AcpAgent.connect({ command: executable, args: definition.args }, {
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    initializeTimeoutMs: options.initializeTimeoutMs,
  })
  try {
    const session = await agent.openSession()
    return {
      models: session.models,
      ...(session.thoughtLevels?.length ? { thoughtLevels: session.thoughtLevels } : {}),
    }
  } finally {
    agent.close()
  }
}

function normalizeEfforts(values: readonly string[] | undefined): ReasoningEffort[] | undefined {
  if (!values?.length) return undefined
  const efforts = values
    .map(value => value.trim().toLowerCase())
    .map(value => value === 'off' ? 'none' : value)
    .filter(isSelectableThinkingLevel)
  return efforts.length ? [...new Set(efforts)] : undefined
}

/** The catalog summary of one ACP probe: the canonical `<client>:<model>` entries plus the status row. */
export function summarizeAcpProbe(probe: AcpClientProbe): { models: AcpDiscoveredModel[]; client: AcpClientStatus; failed: boolean } {
  const sharedEfforts = normalizeEfforts(probe.thoughtLevels)
  const models = probe.models
    .filter(model => model.id.trim() && model.id.trim().toLowerCase() !== 'default')
    .map(model => {
      const efforts = normalizeEfforts(model.reasoningEfforts) ?? sharedEfforts
      return {
        id: acpModelId(probe.id, model.id),
        displayName: model.displayName,
        client: probe.id,
        clientDisplayName: probe.displayName,
        ...(efforts ? { reasoningEfforts: efforts } : {}),
      }
    })
  const installed = probe.installed ?? (probe.available || probe.error !== 'not installed')
  return {
    models: probe.available ? models : [],
    client: { id: probe.id, displayName: probe.displayName, available: probe.available, modelsCount: probe.available ? models.length : 0 },
    failed: !probe.available && installed,
  }
}

/** One discovery pass over the built-in ACP registry plus `acp.clients`. */
export async function discoverAcpCatalog(options: AcpDiscoveryOptions = {}): Promise<AcpDiscoveryResult> {
  const probes = await discoverAcpClients(options.customClients, {
    handshake: (client, executable) => acpHandshake(client, executable, options),
  })
  const summarized = probes.map(summarizeAcpProbe)
  const failedClients = summarized.filter(entry => entry.failed).map(entry => entry.client.id)
  return {
    models: summarized.flatMap(entry => entry.models),
    clients: summarized.map(entry => entry.client),
    ...(failedClients.length > 0 && { failedClients }),
  }
}

/** Extract `{ client, model }` when `modelId` targets a non-Pi ACP client; otherwise `undefined`. */
export function parseAcpModelTarget(modelId: string): { client: string; model: string } | undefined {
  const parsed = parseModelId(modelId)
  if (parsed && parsed.client !== PI_CLIENT_ID) {
    return { client: parsed.client, model: parsed.model }
  }
  return AcpAgent.parseModel(modelId)
}

export interface AcpDriverOptions {
  readonly env: NodeJS.ProcessEnv
  readonly registry: RunRegistry
  readonly resolveClient: (client: string, env: NodeJS.ProcessEnv) => Promise<AcpClientDefinition | undefined>
  readonly transport?: AcpTransportFactory
  readonly initializeTimeoutMs?: () => number | undefined
  readonly log: (level: 'info' | 'warn', message: string, meta?: unknown) => void
}

export interface AcpDriverExecuteContext {
  readonly candidate: AgentModelCandidate
  readonly record: RunRecord
  readonly unregisterBash?: () => Promise<void>
  readonly broadcastAgentEvent?: AgentEventListener
  readonly onEvent?: AgentEventListener
  readonly beforeSpawn?: () => void | Promise<void>
  readonly onRunCreated?: (run: AcpRun) => void
  readonly signal?: AbortSignal
}

export interface AcpResolvedSession {
  readonly sessionHandle?: string
  readonly model?: string
  readonly events?: readonly AgentEvent[]
  readonly result?: {
    readonly exitCode?: number
    readonly cancelled?: boolean
    readonly timedOut?: boolean
    readonly error?: string
    readonly finishedAt?: number
  }
}

/**
 * Private ACP execution driver.
 * Owns ACP client resolution, JSON-RPC session lifecycle, failure classification,
 * and ACP catalog discovery / custom client normalization.
 */
export class AcpDriver implements ExecutionDriver {
  readonly id = 'acp'

  constructor(private readonly options: AcpDriverOptions) {}

  canHandle(model: string): boolean {
    return parseAcpModelTarget(model) !== undefined
  }

  async resolveClientForModel(model: string, env: NodeJS.ProcessEnv): Promise<{ client: AcpClientDefinition; targetModel: string }> {
    const target = parseAcpModelTarget(model)
    if (!target) {
      throw new AcpRunError('acp_failed', `model ${model} is not an ACP target`)
    }
    const client = await this.options.resolveClient(target.client, env)
    if (!client) {
      throw new AcpRunError('acp_client_missing', `the ACP client ${target.client} is not installed`)
    }
    return { client, targetModel: target.model }
  }

  async run(spec: AgentRunSpec, options: ExecutionDriverRunOptions = {}): Promise<AgentRunHandle> {
    const raw = spec.modelChain[0]
    const candidate: AgentModelCandidate = typeof raw === 'string'
      ? { model: raw, reasoningEffort: parseModelId(raw)?.thinkingLevel ?? 'default' }
      : { ...raw, reasoningEffort: raw.reasoningEffort ?? parseModelId(raw.model)?.thinkingLevel ?? 'default' }
    const env: NodeJS.ProcessEnv = { ...this.options.env, WRENYARD_SCOPE: spec.env?.WRENYARD_SCOPE ?? 'agent' }
    const { client, targetModel } = await this.resolveClientForModel(candidate.model, mergeEnv(env, spec.env))
    const workspace = spec.meta.workspace ?? spec.cwd
    const resumeHandle = spec.session?.handle ?? spec.sessionHandle
    const record = await this.options.registry.start(workspace, {
      run_id: spec.meta.runId,
      owner: spec.meta.owner ?? { kind: 'session', ref: spec.meta.runId },
      cwd: spec.cwd,
      session: { id: resumeHandle },
      result_file: spec.meta.resultFilePath ?? '',
      driver: 'acp',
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
    }, client, targetModel)
  }

  async execute(
    spec: AgentRunSpec,
    ctx: AcpDriverExecuteContext,
    preResolvedClient?: AcpClientDefinition,
    preResolvedTargetModel?: string,
  ): Promise<AcpRun> {
    const env: NodeJS.ProcessEnv = { ...this.options.env, WRENYARD_SCOPE: spec.env?.WRENYARD_SCOPE ?? 'agent' }
    const mergedEnv = mergeEnv(env, spec.env)
    const { client, targetModel } = preResolvedClient && preResolvedTargetModel !== undefined
      ? { client: preResolvedClient, targetModel: preResolvedTargetModel }
      : await this.resolveClientForModel(ctx.candidate.model, mergedEnv)
    if (ctx.signal?.aborted) {
      throw new AgentExecutorError('run_interrupted', 'the agent launch was interrupted before spawn', { cause: ctx.signal.reason })
    }
    if (spec.meta.resultFilePath) {
      mkdirSync(dirname(spec.meta.resultFilePath), { recursive: true })
      rmSync(spec.meta.resultFilePath, { force: true })
    }
    await ctx.beforeSpawn?.()
    if (ctx.signal?.aborted) {
      throw new AgentExecutorError('run_interrupted', 'the agent launch was interrupted before spawn', { cause: ctx.signal.reason })
    }
    const run = new AcpRun({
      spec,
      client,
      candidate: ctx.candidate,
      model: targetModel,
      reasoningEffort: ctx.candidate.reasoningEffort ?? 'default',
      env: mergedEnv,
      registry: this.options.registry,
      record: ctx.record,
      transport: this.options.transport,
      broadcastAgentEvent: ctx.broadcastAgentEvent,
      log: this.options.log,
      initializeTimeoutMs: this.options.initializeTimeoutMs?.(),
      unregisterBash: ctx.unregisterBash,
    })
    if (ctx.onEvent) run.subscribe(ctx.onEvent)
    ctx.onRunCreated?.(run)
    await run.start(ctx.signal)
    return run
  }

  prepareResume(options: PrepareResumeOptions, resolved?: AcpResolvedSession): SessionResumePreparation | undefined {
    if (options.truncate) return undefined
    const sessionHandle = resolved?.sessionHandle ?? options.sessionHandle
    if (!sessionHandle) return undefined
    return {
      sessionHandle,
      canTruncate: false,
      notes: [],
    }
  }

  inspectSessionTurn(options: InspectSessionTurnOptions, resolved?: AcpResolvedSession): SessionTurnInspection {
    const allEvents = resolved?.events ?? []
    const matchedEvents = options.runId && allEvents.some(event => event.runId === options.runId)
      ? allEvents.filter(event => event.runId === options.runId)
      : allEvents
    const sinceMs = options.since ? Date.parse(options.since) : NaN
    const relevant = Number.isFinite(sinceMs)
      ? matchedEvents.filter(event => event.ts >= sinceMs)
      : matchedEvents

    let promptInjected = false
    let turnEvents = relevant
    if (options.promptMarker) {
      let markerIdx = -1
      for (let i = relevant.length - 1; i >= 0; i--) {
        const event = relevant[i]!
        if (event.type === 'turn.started' && event.prompt?.includes(options.promptMarker)) {
          markerIdx = i
          break
        }
      }
      promptInjected = markerIdx >= 0
      if (promptInjected) turnEvents = relevant.slice(markerIdx)
    }

    const ended = turnEvents.findLast(event => event.type === 'turn.finished' || event.type === 'run.ended')
    let completed = false
    if (ended) {
      if (ended.type === 'run.ended') {
        completed = ended.status === 'completed'
      } else {
        const stopReason = ended.stopReason?.toLowerCase()
        completed = !ended.error && stopReason !== 'error' && stopReason !== 'aborted' && stopReason !== 'cancelled'
      }
    } else if (resolved?.result && !options.promptMarker) {
      const withinSince = !Number.isFinite(sinceMs)
        || (resolved.result.finishedAt !== undefined && resolved.result.finishedAt >= sinceMs)
      completed = withinSince
        && resolved.result.exitCode === 0
        && !resolved.result.cancelled
        && !resolved.result.timedOut
        && !resolved.result.error
    }

    const finalText = options.promptMarker
      ? (promptInjected ? extractFinalTextFromEvents(turnEvents) : '')
      : extractFinalTextFromEvents(turnEvents)

    let eventModel: string | undefined
    let eventSessionHandle: string | undefined
    for (let i = matchedEvents.length - 1; i >= 0; i--) {
      const event = matchedEvents[i]!
      if (event.type === 'run.ended' || event.type === 'run.started') {
        if (!eventModel && event.model) eventModel = event.model
        if (!eventSessionHandle && event.sessionHandle) eventSessionHandle = event.sessionHandle
        if (eventModel && eventSessionHandle) break
      }
    }

    const sessionHandle = resolved?.sessionHandle ?? eventSessionHandle ?? options.sessionHandle
    const model = eventModel ?? resolved?.model ?? options.model
    const lastEventTs = turnEvents.at(-1)?.ts ?? relevant.at(-1)?.ts
    const lastActivityAt = lastEventTs ?? resolved?.result?.finishedAt

    return {
      ...(sessionHandle ? { sessionHandle } : {}),
      promptInjected,
      completed,
      finalText,
      ...(model ? { model } : {}),
      ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
    }
  }
}
