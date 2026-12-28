/**
 * In-memory ACP agent double. Built on the SDK's own `agent()` app over a pair
 * of `TransformStream`s, so the client under test runs the real NDJSON codec
 * and schema validation in both directions without a child process.
 */
import { agent, ndJsonStream, AGENT_METHODS, RequestError, type AgentApp, type AgentContext, type InitializeResponse, type LoadSessionRequest,
  type NewSessionRequest, type NewSessionResponse, type PromptRequest, type RequestPermissionRequest, type RequestPermissionResponse,
  type SessionConfigOption, type SessionModeState, type SessionNotification, type SessionUpdate, type SetSessionConfigOptionRequest, type StopReason, type ToolKind } from '@agentclientprotocol/sdk'
import type { AcpTransport } from './index.ts'

export interface PermissionAsk {
  readonly toolCallId: string
  readonly title: string
  readonly name?: string
  readonly kind?: ToolKind
  readonly rawInput?: unknown
  readonly options?: RequestPermissionRequest['options']
}

/** One scripted step of a prompt turn. */
export type PromptStep =
  | { readonly update: SessionUpdate }
  | { readonly permission: PermissionAsk }

export interface FakeAgentScript {
  readonly initialize?: Partial<InitializeResponse>
  readonly initializeError?: string
  /** Fail `initialize` with the ACP auth-required code (-32000) instead of an internal error. */
  readonly initializeAuthError?: string
  /** Never answer `initialize`, to exercise the client's handshake timeout. */
  readonly silentInitialize?: boolean
  /** Session id `session/new` returns; defaults to `sess-1`. */
  readonly sessionId?: string
  /** Models the agent declares in `configOptions`; omitted means no model selector. */
  readonly models?: readonly { readonly id: string; readonly name: string }[]
  readonly currentModel?: string
  /** Thought levels the agent declares in `configOptions`; omitted means no thought selector. */
  readonly thoughtLevels?: readonly string[]
  readonly currentThoughtLevel?: string
  /** Session modes returned from `session/new` and `session/load`. */
  readonly modes?: SessionModeState | null
  /** Extra `configOptions` returned from `session/new` and `session/load`. */
  readonly configOptions?: readonly SessionConfigOption[]
  /** Optional hook to mutate or replace the session's `configOptions` on `session/set_config_option`. */
  readonly onSetConfigOption?: (request: SetSessionConfigOptionRequest, options: SessionConfigOption[]) => SessionConfigOption[] | void
  /** Fail `session/set_mode` with an internal error. */
  readonly setModeError?: string
  /** Fail `session/set_config_option` with an internal error. */
  readonly setConfigOptionError?: string
  /** `session/load` only succeeds for this id. */
  readonly loadableSessionId?: string
  /** Updates and permission requests the agent emits per prompt, in order. */
  readonly prompt?: readonly PromptStep[] | ((request: PromptRequest, turn: number) => readonly PromptStep[])
  /** Whether the prompt stays open until the test calls `finishPrompt()` or the client cancels. */
  readonly holdPrompt?: boolean
  readonly stopReason?: StopReason
}

export interface FakeAgent {
  app: AgentApp
  readonly received: Partial<Record<string, unknown[]>>
  readonly permissionRequests: RequestPermissionRequest[]
  readonly permissionResponses: RequestPermissionResponse[]
  readonly prompts: PromptRequest[]
  readonly updates: SessionNotification[]
  /** `session/cancel` notifications received, in order. */
  readonly cancels: { sessionId: string }[]
  /** Whether `session/cancel` arrived while the latest prompt was open. */
  cancelled: boolean
  closed: boolean
  /** Effective `configOptions` per session id after `session/new`, `session/load`, and `session/set_config_option`. */
  readonly sessionConfigs: Map<string, SessionConfigOption[]>
  /** Current value of a select config option for a session (defaults to the latest opened/updated session). */
  configValue(configId: string, sessionId?: string): string | undefined
  /** Resolve the open prompt with a stop reason (default `end_turn`). */
  finishPrompt(stopReason?: StopReason): void
  /** Fail the open prompt with a JSON-RPC error. */
  failPrompt(error: unknown): void
}

const DEFAULT_OPTIONS: RequestPermissionRequest['options'] = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
]

function sessionConfigOptions(script: FakeAgentScript): SessionConfigOption[] | null {
  const options: SessionConfigOption[] = []
  if (script.models?.length) {
    options.push({ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: script.currentModel ?? script.models[0]!.id,
      options: script.models.map(model => ({ value: model.id, name: model.name })) } satisfies SessionConfigOption)
  }
  if (script.thoughtLevels?.length) {
    options.push({ id: 'thought_level', name: 'Thought Level', category: 'thought_level', type: 'select',
      currentValue: script.currentThoughtLevel ?? script.thoughtLevels[0]!,
      options: script.thoughtLevels.map(level => ({ value: level, name: level })) } satisfies SessionConfigOption)
  }
  if (script.configOptions?.length) options.push(...script.configOptions.map(option => structuredClone(option)))
  return options.length ? options : null
}

/**
 * Build a fake agent plus the transport factory the client should use. The
 * factory connects the agent on first use, like a real spawn.
 */
export function fakeAgent(script: FakeAgentScript, hooks: { onSessionNew?: (request: NewSessionRequest) => void
  ; onSessionLoad?: (request: LoadSessionRequest) => void } = {}): { transport: () => AcpTransport; agent: FakeAgent } {
  const sessionConfigs = new Map<string, SessionConfigOption[]>()
  let lastSessionId: string | undefined
  const state: FakeAgent = {
    app: undefined!, received: {}, permissionRequests: [], permissionResponses: [], prompts: [], updates: [], cancels: [],
    cancelled: false, closed: false, sessionConfigs,
    configValue: (configId, sessionId = lastSessionId) => {
      if (!sessionId) return undefined
      const option = sessionConfigs.get(sessionId)?.find(entry => entry.id === configId && entry.type === 'select')
      return option && option.type === 'select' ? option.currentValue : undefined
    },
    finishPrompt: stopReason => openPrompt?.resolve({ stopReason: stopReason ?? 'end_turn' }),
    failPrompt: error => openPrompt?.reject(error),
  }
  let openPrompt: { resolve: (response: { stopReason: StopReason }) => void; reject: (error: unknown) => void } | undefined
  let turn = 0

  state.app = agent({ name: 'fake-agent' })
    .onRequest(AGENT_METHODS.initialize, ({ params }) => {
      record('initialize', params)
      if (script.silentInitialize) return new Promise<InitializeResponse>(() => {})
      if (script.initializeAuthError) throw RequestError.authRequired(undefined, script.initializeAuthError)
      if (script.initializeError) throw RequestError.internalError(undefined, script.initializeError)
      return { protocolVersion: 1, agentInfo: { name: 'fake-agent', version: '0.0.0' }, ...script.initialize } satisfies InitializeResponse
    })
    .onRequest(AGENT_METHODS.session_new, ({ params }) => {
      record('session/new', params)
      hooks.onSessionNew?.(params)
      const sessionId = script.sessionId ?? 'sess-1'
      lastSessionId = sessionId
      const options = sessionConfigOptions(script)
      if (options) sessionConfigs.set(sessionId, options)
      return { sessionId, modes: script.modes ?? null, configOptions: options ? structuredClone(options) : null } satisfies NewSessionResponse
    })
    .onRequest(AGENT_METHODS.session_load, ({ params }) => {
      record('session/load', params)
      hooks.onSessionLoad?.(params)
      if (script.loadableSessionId && script.loadableSessionId !== params.sessionId) throw RequestError.sessionNotFound(params.sessionId)
      lastSessionId = params.sessionId
      const options = sessionConfigs.get(params.sessionId) ?? sessionConfigOptions(script)
      if (options) sessionConfigs.set(params.sessionId, options)
      return { modes: script.modes ?? null, configOptions: options ? structuredClone(options) : null }
    })
    .onRequest(AGENT_METHODS.session_set_mode, ({ params }) => {
      record('session/set_mode', params)
      if (script.setModeError) throw RequestError.internalError(undefined, script.setModeError)
      return {}
    })
    .onRequest(AGENT_METHODS.session_set_config_option, ({ params }) => {
      record('session/set_config_option', params)
      if (script.setConfigOptionError) throw RequestError.internalError(undefined, script.setConfigOptionError)
      lastSessionId = params.sessionId
      const existing = sessionConfigs.get(params.sessionId) ?? sessionConfigOptions(script) ?? []
      let updated: SessionConfigOption[] = existing.map(option => {
        if (option.id === params.configId && option.type === 'select' && typeof params.value === 'string') {
          return { ...option, currentValue: params.value }
        }
        return structuredClone(option)
      })
      const custom = script.onSetConfigOption?.(params, updated)
      if (custom) updated = custom
      sessionConfigs.set(params.sessionId, updated)
      return { configOptions: structuredClone(updated) }
    })
    .onRequest(AGENT_METHODS.session_prompt, ({ params, client }) => {
      record('session/prompt', params)
      state.prompts.push(params)
      turn += 1
      return new Promise<{ stopReason: StopReason }>((resolve, reject) => {
        openPrompt = { resolve, reject }
        void runTurn(client, params, turn, resolve, reject)
      })
    })
    .onNotification(AGENT_METHODS.session_cancel, ({ params }) => {
      record('session/cancel', params)
      state.cancels.push({ sessionId: params.sessionId })
      if (openPrompt) {
        state.cancelled = true
        openPrompt.resolve({ stopReason: 'cancelled' })
        openPrompt = undefined
      }
    })

  function record(method: string, params: unknown): void {
    ;(state.received[method] ??= []).push(params)
  }

  async function runTurn(client: AgentContext, request: PromptRequest, turn: number,
    resolve: (response: { stopReason: StopReason }) => void, reject: (error: unknown) => void): Promise<void> {
    const steps = typeof script.prompt === 'function' ? script.prompt(request, turn) : script.prompt ?? []
    try {
      for (const step of steps) {
        if ('update' in step) {
          const notification: SessionNotification = { sessionId: request.sessionId, update: step.update }
          state.updates.push(notification)
          await client.notify('session/update', notification)
        } else {
          const permissionRequest: RequestPermissionRequest = { sessionId: request.sessionId,
            toolCall: { toolCallId: step.permission.toolCallId, title: step.permission.title, name: step.permission.name, kind: step.permission.kind,
              rawInput: step.permission.rawInput, status: 'pending' },
            options: step.permission.options ?? DEFAULT_OPTIONS }
          state.permissionRequests.push(permissionRequest)
          const response = await client.request('session/request_permission', permissionRequest)
          state.permissionResponses.push(response)
        }
      }
    } catch (error) {
      // The client went away mid-turn: surface it as a failed prompt.
      reject(error)
      return
    }
    if (script.holdPrompt) return
    if (openPrompt) resolve({ stopReason: script.stopReason ?? 'end_turn' })
  }

  const transport = (): AcpTransport => {
    const toAgent = new TransformStream<Uint8Array>()
    const toClient = new TransformStream<Uint8Array>()
    // Client writes to `toAgent.writable`, reads `toClient.readable`.
    const clientSide = { readable: toClient.readable, writable: toAgent.writable }
    // Agent reads what the client wrote and writes what the client reads.
    const agentSide = { readable: toAgent.readable, writable: toClient.writable }
    state.app.connect(ndJsonStream(agentSide.writable, agentSide.readable))
    return {
      ...clientSide,
      close: () => { state.closed = true; void toAgent.writable.abort().catch(() => {}); void toClient.writable.abort().catch(() => {}) },
    }
  }
  return { transport, agent: state }
}

// ---------------------------------------------------------------------------
// Session update builders
// ---------------------------------------------------------------------------

export function messageChunk(value: string): SessionUpdate {
  return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } }
}

export function thoughtChunk(value: string): SessionUpdate {
  return { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: value } }
}

export function toolCall(toolCallId: string, name: string, title: string, rawInput?: unknown, extra: Partial<Extract<SessionUpdate, { sessionUpdate: 'tool_call' }>> = {}): SessionUpdate {
  return { sessionUpdate: 'tool_call', toolCallId, name, title, status: 'pending', ...(rawInput !== undefined ? { rawInput } : {}), ...extra }
}

export function toolUpdate(toolCallId: string, status: 'in_progress' | 'completed' | 'failed', extra: Partial<Extract<SessionUpdate, { sessionUpdate: 'tool_call_update' }>> = {}): SessionUpdate {
  return { sessionUpdate: 'tool_call_update', toolCallId, status, ...extra }
}

export function outputText(text: string): { type: 'content'; content: { type: 'text'; text: string } } {
  return { type: 'content', content: { type: 'text', text } }
}
