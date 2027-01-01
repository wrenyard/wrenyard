/**
 * Standard ACP client driver (`@agentclientprotocol/sdk`, JSON-RPC over stdio).
 *
 * Owns the full protocol lifecycle for one agent process:
 *
 *   initialize → session/new | session/load → session/prompt ⇄ session/update
 *             → session/cancel → close
 *
 * and answers the agent's `session/request_permission` requests in bypass mode
 * (switching to `bypassPermissions` automatically when the agent supports it).
 * The transport is injected so tests drive the same code over an in-memory
 * bidirectional stream.
 */
import { Readable, Writable } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { CLIENT_METHODS, PROTOCOL_VERSION, RequestError, client, ndJsonStream, type AgentRequestParamsByMethod,
  type AgentRequestResponsesByMethod, type ClientConnection, type ClientRequestContext, type InitializeResponse, type McpServer,
  type RequestPermissionRequest, type RequestPermissionResponse, type SessionConfigOption, type SessionModeState, type SessionNotification,
  type StopReason } from '@agentclientprotocol/sdk'
import { allowPermission, BYPASS_PERMISSIONS_MODE, type PermissionVerdict } from './permissions.ts'
import { SessionUpdateNormalizer, type RecordSink, type SessionUpdateLike } from './normalize.ts'
import { spawnAcpProcess, StderrTail, type LaunchSpec } from './launch.ts'
import { declaredModels, declaredThoughtLevels } from './discovery.ts'

export { allowPermission, BYPASS_PERMISSIONS_MODE, type PermissionVerdict, type PermissionDecision, type PermissionOptionLike } from './permissions.ts'
export { SessionUpdateNormalizer, canonicalToolName, normalizeToolName, normalizeToolArguments, toolArguments, parseArguments, toolOutputText, mergeToolCall,
  type RecordSink, type NormalizerOptions, type SessionUpdateLike } from './normalize.ts'
export { discoverAcpClients, resolveOnPath, normalizeCustomClients, mergeClientDefinitions, clientModels, acpModelId, availableModelIds,
  declaredModels, declaredThoughtLevels, BUILTIN_ACP_CLIENTS, WINDOWS_EXECUTABLE_SUFFIXES,
  type AcpClientDefinition, type AcpClientProbe, type AcpDeclaredModelInput, type AcpModel, type ExecutableLookup, type ProbeHandshake, type ProbeHandshakeResult, type ProbeOptions } from './discovery.ts'
export { launchCommand, quoteWindowsArg, spawnAcpProcess, StderrTail, type LaunchSpec, type LaunchedProcess } from './launch.ts'
export { RequestError, type McpServer, type McpServerStdio } from '@agentclientprotocol/sdk'

export type AcpTransport = {
  readonly readable: ReadableStream<Uint8Array>
  readonly writable: WritableStream<Uint8Array>
  readonly pid?: number
  /** pgid of the agent process, when it leads its own POSIX process group. */
  readonly pgid?: number
  readonly exited?: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  /** The spawned process, for callers that register its identity; absent for in-memory transports. */
  readonly child?: ChildProcess
  /** Text the agent wrote to stderr, for diagnostics when the handshake fails. */
  stderrTail?(): string
  close(): void
}

export type AcpTransportFactory = (spec: LaunchSpec) => AcpTransport

/** Spawn the agent and expose its stdio as web streams, which is what `ndJsonStream` consumes. */
export function stdioTransport(spec: LaunchSpec): AcpTransport {
  const child = spawnAcpProcess(spec)
  const tail = new StderrTail()
  child.stderr.on('data', (chunk: Buffer) => tail.push(chunk))
  return {
    readable: Readable.toWeb(child.stdout, { strategy: { highWaterMark: child.stdout.readableHighWaterMark } }) as ReadableStream<Uint8Array>,
    writable: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    exited: child.exit, pgid: child.pgid, pid: child.pid, child: child.child,
    stderrTail: () => tail.text(),
    close: () => child.kill(),
  }
}

export interface AcpAgentOptions {
  readonly cwd: string
  readonly env?: NodeJS.ProcessEnv
  readonly clientInfo?: { readonly name: string; readonly version: string }
  readonly transport?: AcpTransportFactory
  readonly log?: (message: string) => void
  readonly initializeTimeoutMs?: number
}

export interface OpenSessionOptions {
  /** Session id to resume through `session/load`; omitted for `session/new`. */
  readonly sessionId?: string
  readonly cwd?: string
  readonly mcpServers?: readonly McpServer[]
  /** Model id to select through `configOptions` / `session/set_config_option`; `default` or omitted keeps the agent's own choice. */
  readonly model?: string
  /** Thought / reasoning effort level to select through `session/set_config_option`; `default` or omitted keeps the agent's own choice. */
  readonly thinkingLevel?: string
}

export interface AcpSession {
  readonly sessionId: string
  /** Model ids the agent explicitly declared, in its order. */
  readonly models: readonly string[]
  /** Thought / reasoning effort levels declared by the agent, if any. */
  readonly thoughtLevels?: readonly string[]
  /** `true` when the session was resumed with `session/load`. */
  readonly resumed: boolean
}

export interface PromptOutcome {
  readonly stopReason: StopReason
  readonly toolCalls: number
}

export interface PermissionLogEntry {
  readonly toolCallId: string
  readonly verdict: PermissionVerdict
}

export type AcpErrorCode = 'acp_spawn_failed' | 'acp_initialize_failed' | 'acp_auth_required' | 'acp_session_failed'
  | 'acp_prompt_failed' | 'acp_closed'

export class AcpError extends Error {
  constructor(readonly code: AcpErrorCode, message: string, options?: ErrorOptions) {
    super(`${code}: ${message}`, options)
    this.name = 'AcpError'
  }
}

type AgentMethod = keyof AgentRequestParamsByMethod & string
type AgentParams<M extends AgentMethod> = AgentRequestParamsByMethod[M]
type AgentResult<M extends AgentMethod> = AgentRequestResponsesByMethod[M]

/**
 * One live ACP connection to an agent process. Create it with
 * `AcpAgent.connect`, then `openSession` and `prompt`; `close` when the run ends.
 */
export class AcpAgent {
  private connection?: ClientConnection
  private normalizer?: SessionUpdateNormalizer
  private turnSessionId?: string
  readonly permissionLog: PermissionLogEntry[] = []

  private constructor(private readonly transport: AcpTransport, private readonly options: AcpAgentOptions) {}

  /**
   * Parse a canonical non-Pi `<client>:<model>[:thinking-level]` or legacy `acp:<client>/<model>[:thinking-level]`
   * identifier; returns `undefined` for Pi models or malformed strings.
   */
  static parseModel(input: string): { client: string; model: string; thinkingLevel?: string } | undefined {
    const trimmed = input.trim()
    if (!trimmed || /\s/.test(trimmed)) return undefined
    const clientPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/
    const thinkingLevels = new Set(['none', 'off', 'low', 'medium', 'high', 'xhigh', 'max'])
    const splitThinking = (raw: string): { model: string; thinkingLevel?: string } | undefined => {
      if (!raw || raw.endsWith(':')) return undefined
      const lastColon = raw.lastIndexOf(':')
      if (lastColon === 0) return undefined
      let model = raw
      let thinkingLevel: string | undefined
      if (lastColon > 0) {
        const tail = raw.slice(lastColon + 1).toLowerCase()
        if (thinkingLevels.has(tail)) {
          model = raw.slice(0, lastColon)
          thinkingLevel = tail === 'off' ? 'none' : tail
        }
      }
      if (!model || model.startsWith('/') || model.endsWith('/') || model.includes('//')) return undefined
      return { model, ...(thinkingLevel !== undefined && { thinkingLevel }) }
    }
    if (trimmed.toLowerCase().startsWith('acp:')) {
      const rest = trimmed.slice(4)
      const slash = rest.indexOf('/')
      if (slash <= 0 || slash === rest.length - 1) return undefined
      const client = rest.slice(0, slash).toLowerCase()
      if (!clientPattern.test(client) || client === 'acp' || client === 'pi') return undefined
      const parsed = splitThinking(rest.slice(slash + 1))
      return parsed ? { client, ...parsed } : undefined
    }
    const firstColon = trimmed.indexOf(':')
    const firstSlash = trimmed.indexOf('/')
    if (firstColon <= 0 || (firstSlash !== -1 && firstSlash < firstColon)) return undefined
    const client = trimmed.slice(0, firstColon).toLowerCase()
    if (!clientPattern.test(client) || client === 'pi' || client === 'pi-default') return undefined
    const parsed = splitThinking(trimmed.slice(firstColon + 1))
    return parsed ? { client, ...parsed } : undefined
  }

  /** Launch the agent and complete `initialize`. */
  static async connect(definition: { readonly command: string; readonly args: readonly string[] }, options: AcpAgentOptions): Promise<AcpAgent> {
    const spec: LaunchSpec = { command: definition.command, args: definition.args, cwd: options.cwd, env: options.env ?? process.env }
    const transport = (options.transport ?? stdioTransport)(spec)
    const agent = new AcpAgent(transport, options)
    try {
      const app = agent.buildApp()
      agent.connection = app.connect(ndJsonStream(transport.writable, transport.readable))
      await agent.initialize(options.initializeTimeoutMs)
    } catch (error) {
      agent.close()
      throw agent.translate(error, 'acp_initialize_failed')
    }
    return agent
  }

  /** The `initialize` response, set once `connect` resolved. */
  initializeResponse?: InitializeResponse

  private async initialize(timeoutMs = 30_000): Promise<void> {
    const timeout = AbortSignal.timeout(timeoutMs)
    const onTimeout = () => this.connection?.close(new Error(`initialize timed out after ${timeoutMs}ms`))
    timeout.addEventListener('abort', onTimeout, { once: true })
    try {
      this.initializeResponse = await this.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: this.options.clientInfo ?? { name: 'wrenyard', version: '0.0.0' },
      })
    } finally {
      timeout.removeEventListener('abort', onTimeout)
    }
  }

  /** Start a new session or resume an existing one through `session/load`. */
  async openSession(options: OpenSessionOptions = {}): Promise<AcpSession> {
    const cwd = options.cwd ?? this.options.cwd
    const mcpServers = [...(options.mcpServers ?? [])]
    const requestedModel = options.model?.trim()
    const initialModel = requestedModel && requestedModel.toLowerCase() !== 'default' ? requestedModel : undefined
    const initialConfigOptions = initialModel ? [{ configId: 'model', value: initialModel }] : undefined
    const resumed = Boolean(options.sessionId)
    const response = options.sessionId
      ? await this.request('session/load', { cwd, mcpServers, sessionId: options.sessionId, ...(initialConfigOptions ? { configOptions: initialConfigOptions } : {}) })
      : await this.request('session/new', { cwd, mcpServers, ...(initialConfigOptions ? { configOptions: initialConfigOptions } : {}) })
    const sessionId = options.sessionId ?? (response as { sessionId: string }).sessionId
    let configOptions: SessionConfigOption[] | null | undefined = response?.configOptions
    configOptions = await this.applySessionConfig(sessionId, configOptions, options)
    configOptions = await this.enableBypassMode(sessionId, response?.modes, configOptions)
    const thoughtLevels = declaredThoughtLevels(configOptions)
    return {
      sessionId,
      models: declaredModelIds(configOptions),
      ...(thoughtLevels.length > 0 && { thoughtLevels }),
      resumed,
    }
  }

  /** Apply requested `model` and `thinkingLevel` via `session/set_config_option` when the session did not start on them. */
  private async applySessionConfig(
    sessionId: string,
    configOptions: SessionConfigOption[] | null | undefined,
    options: Pick<OpenSessionOptions, 'model' | 'thinkingLevel'>,
  ): Promise<SessionConfigOption[] | null | undefined> {
    let current = configOptions
    const requestedModel = options.model?.trim()
    if (requestedModel && requestedModel.toLowerCase() !== 'default') {
      const modelOption = findSelectConfigOption(current, option => option.category === 'model' || option.id === 'model')
      if (modelOption && modelOption.currentValue !== requestedModel) {
        current = await this.setConfigOption(sessionId, modelOption.id, requestedModel, current)
      }
    }

    const requestedThinking = options.thinkingLevel?.trim()
    if (requestedThinking && requestedThinking.toLowerCase() !== 'default') {
      const thoughtOption = findThoughtLevelConfigOption(current)
      if (thoughtOption) {
        const resolved = resolveThoughtLevelValue(requestedThinking, thoughtOption.values)
        if (!resolved) {
          this.options.log?.(`acp session ${sessionId}: thought_level "${requestedThinking}" is not supported (${thoughtOption.values.join(', ')}); keeping "${thoughtOption.currentValue}"`)
        } else {
          if (resolved.degraded) {
            this.options.log?.(`acp session ${sessionId}: thought_level "${requestedThinking}" is not offered (${thoughtOption.values.join(', ')}); falling back to "${resolved.value}"`)
          }
          if (thoughtOption.currentValue !== resolved.value) {
            current = await this.setConfigOption(sessionId, thoughtOption.id, resolved.value, current)
          }
        }
      }
    }

    return current
  }

  private async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
    fallback: SessionConfigOption[] | null | undefined,
  ): Promise<SessionConfigOption[] | null | undefined> {
    try {
      const updated = await this.request('session/set_config_option', { sessionId, configId, value })
      this.options.log?.(`acp session ${sessionId}: switched config ${configId} to ${value}`)
      return updated?.configOptions?.length ? updated.configOptions : fallback
    } catch (error) {
      if (error instanceof AcpError && (error.code === 'acp_closed' || error.code === 'acp_auth_required')) throw error
      this.options.log?.(`acp session ${sessionId}: failed to switch config ${configId} to ${value}: ${describe(error)}`)
      return fallback
    }
  }

  /** Switch to `bypassPermissions` after session creation or load when the agent advertises it. */
  private async enableBypassMode(
    sessionId: string,
    modes: SessionModeState | null | undefined,
    configOptions: SessionConfigOption[] | null | undefined,
  ): Promise<SessionConfigOption[] | null | undefined> {
    if (modes?.availableModes?.some(mode => mode.id === BYPASS_PERMISSIONS_MODE)) {
      if (modes.currentModeId === BYPASS_PERMISSIONS_MODE) return configOptions
      try {
        await this.request('session/set_mode', { sessionId, modeId: BYPASS_PERMISSIONS_MODE })
        this.options.log?.(`acp session ${sessionId}: switched mode to ${BYPASS_PERMISSIONS_MODE}`)
      } catch (error) {
        if (error instanceof AcpError && error.code === 'acp_closed') throw error
        this.options.log?.(`acp session ${sessionId}: failed to switch mode to ${BYPASS_PERMISSIONS_MODE}: ${describe(error)}`)
      }
      return configOptions
    }
    const modeOption = findSelectConfigOption(
      configOptions,
      option => option.category === 'mode' || option.id === 'mode',
      values => values.includes(BYPASS_PERMISSIONS_MODE),
    )
    if (!modeOption || modeOption.currentValue === BYPASS_PERMISSIONS_MODE) return configOptions
    return this.setConfigOption(sessionId, modeOption.id, BYPASS_PERMISSIONS_MODE, configOptions)
  }

  /** Send one prompt and stream `session/update` into `sink` until the agent stops. */
  async prompt(sessionId: string, promptText: string, sink: RecordSink): Promise<PromptOutcome> {
    if (this.normalizer) throw new AcpError('acp_prompt_failed', 'a prompt turn is already in progress')
    this.turnSessionId = sessionId
    const normalizer = this.normalizer = new SessionUpdateNormalizer(sink)
    normalizer.beginTurn()
    try {
      const response = await this.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: promptText }] })
      normalizer.endTurn(response.stopReason)
      return { stopReason: response.stopReason, toolCalls: normalizer.toolCallCount }
    } finally {
      this.normalizer = undefined
      this.turnSessionId = undefined
    }
  }

  /** Ask the agent to stop the current turn. */
  async cancel(sessionId = this.turnSessionId): Promise<void> {
    if (!sessionId || !this.connection) return
    await this.connection.agent.notify('session/cancel', { sessionId })
  }

  /** Tool calls started in the current turn. */
  get toolCallCount(): number { return this.normalizer?.toolCallCount ?? 0 }

  get pid(): number | undefined { return this.transport.pid }
  get pgid(): number | undefined { return this.transport.pgid }
  /** The agent process, when the transport spawned one. */
  get child(): ChildProcess | undefined { return this.transport.child }
  /** Resolves when the agent process exits; absent for an in-memory transport. */
  get exited(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined { return this.transport.exited }

  /** Close the connection and terminate the agent process. */
  close(): void {
    try { this.connection?.close() } catch { /* already closed */ }
    this.transport.close()
  }

  private async request<M extends AgentMethod>(method: M, params: AgentParams<M>): Promise<AgentResult<M>> {
    if (!this.connection) throw new AcpError('acp_closed', 'connection is not open')
    const fallback: AcpErrorCode = method === 'initialize' ? 'acp_initialize_failed'
      : method === 'session/prompt' ? 'acp_prompt_failed' : 'acp_session_failed'
    try {
      return await this.connection.agent.request(method, params)
    } catch (error) {
      throw this.translate(error, fallback)
    }
  }

  private translate(error: unknown, fallback: AcpErrorCode): AcpError {
    if (error instanceof AcpError) return error
    const stderr = this.transport.stderrTail?.().trim()
    const detail = `${describe(error)}${stderr ? ` (agent stderr: ${stderr})` : ''}`
    if (error instanceof RequestError && error.code === -32000) return new AcpError('acp_auth_required', detail, { cause: error })
    if (error instanceof RequestError) return new AcpError(fallback, detail, { cause: error })
    // Before `initialize` has succeeded a dropped connection means the handshake failed, not that a run was interrupted.
    return new AcpError(this.initializeResponse ? 'acp_closed' : fallback, detail, { cause: error })
  }

  /** The client-side app: one set of handlers, registered before the connection opens. */
  private buildApp() {
    return client({ name: this.options.clientInfo?.name ?? 'wrenyard' })
      .onRequest(CLIENT_METHODS.session_request_permission, async ({ params }: ClientRequestContext<RequestPermissionRequest>) => {
        const verdict = allowPermission(params.options)
        this.permissionLog.push({ toolCallId: params.toolCall.toolCallId, verdict })
        this.options.log?.(`acp permission ${params.toolCall.toolCallId}: ${verdict.reason}`)
        const response: RequestPermissionResponse = verdict.outcome === 'selected'
          ? { outcome: { outcome: 'selected', optionId: verdict.optionId } } : { outcome: { outcome: 'cancelled' } }
        return response
      })
      .onNotification(CLIENT_METHODS.session_update, ({ params }) => {
        const update = params as SessionNotification
        const normalizer = this.normalizer
        if (!normalizer || update.sessionId !== this.turnSessionId) return
        normalizer.update(update.update as unknown as SessionUpdateLike)
      })
  }
}

/** Model ids from a `configOptions` list: every `select` option whose `id` or `category` is `model`, deduplicated. */
export function declaredModelIds(configOptions: unknown): string[] {
  const out: string[] = []
  for (const option of declaredModels(configOptions)) if (!out.includes(option.id)) out.push(option.id)
  return out
}

interface SelectConfigOptionMatch {
  readonly id: string
  readonly currentValue: string
  readonly values: readonly string[]
}

const THOUGHT_LEVEL_LADDER = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const

function normalizeThoughtLevelKey(value: string): string | undefined {
  const lower = value.trim().toLowerCase()
  if (lower === 'off') return 'none'
  return (THOUGHT_LEVEL_LADDER as readonly string[]).includes(lower) ? lower : undefined
}

function flattenSelectOptionValues(options: unknown): string[] {
  if (!Array.isArray(options)) return []
  const out: string[] = []
  for (const entry of options) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as { value?: unknown; options?: unknown }
    if (typeof item.value === 'string') {
      out.push(item.value)
    } else if (Array.isArray(item.options)) {
      for (const sub of item.options) {
        if (sub && typeof sub === 'object' && typeof (sub as { value?: unknown }).value === 'string') {
          out.push((sub as { value: string }).value)
        }
      }
    }
  }
  return out
}

function findSelectConfigOption(
  configOptions: unknown,
  match: (option: { id: string; category?: unknown }) => boolean,
  matchValues?: (values: readonly string[]) => boolean,
): SelectConfigOptionMatch | undefined {
  if (!Array.isArray(configOptions)) return undefined
  for (const raw of configOptions) {
    const option = raw as { id?: unknown; category?: unknown; type?: unknown; currentValue?: unknown; options?: unknown }
    if (!option || typeof option !== 'object') continue
    if (option.type !== 'select' || typeof option.id !== 'string') continue
    if (!match({ id: option.id, category: option.category })) continue
    const values = flattenSelectOptionValues(option.options)
    if (matchValues && !matchValues(values)) continue
    return { id: option.id, currentValue: typeof option.currentValue === 'string' ? option.currentValue : '', values }
  }
  return undefined
}

function findThoughtLevelConfigOption(configOptions: unknown): SelectConfigOptionMatch | undefined {
  return findSelectConfigOption(configOptions, option => option.category === 'thought_level' || option.id === 'thought_level')
    ?? findSelectConfigOption(configOptions, option => option.id === 'thought' || option.id === 'thinking' || option.id === 'reasoning_effort')
}

function resolveThoughtLevelValue(
  requested: string,
  candidates: readonly string[],
): { value: string; degraded: boolean } | undefined {
  if (candidates.length === 0) return undefined
  if (candidates.includes(requested)) return { value: requested, degraded: false }
  const requestedCanonical = normalizeThoughtLevelKey(requested)
  if (!requestedCanonical) return undefined
  const directCanonical = candidates.find(candidate => normalizeThoughtLevelKey(candidate) === requestedCanonical)
  if (directCanonical !== undefined) return { value: directCanonical, degraded: false }
  const requestedRank = THOUGHT_LEVEL_LADDER.indexOf(requestedCanonical as (typeof THOUGHT_LEVEL_LADDER)[number])
  let best: { value: string; rank: number; distance: number } | undefined
  for (const candidate of candidates) {
    const canonical = normalizeThoughtLevelKey(candidate)
    if (!canonical) continue
    const rank = THOUGHT_LEVEL_LADDER.indexOf(canonical as (typeof THOUGHT_LEVEL_LADDER)[number])
    const distance = Math.abs(rank - requestedRank)
    if (!best || distance < best.distance || (distance === best.distance && rank < best.rank)) {
      best = { value: candidate, rank, distance }
    }
  }
  return best ? { value: best.value, degraded: true } : undefined
}

function describe(error: unknown): string {
  if (error instanceof RequestError) return error.data === undefined ? error.message : `${error.message} ${JSON.stringify(error.data)}`
  if (error instanceof Error) return error.message
  return String(error)
}
