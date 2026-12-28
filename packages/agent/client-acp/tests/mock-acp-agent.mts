/**
 * A mock ACP agent for the e2e run: a real child process speaking ACP over stdio through the SDK's own `agent()`
 * app. It streams thought and text chunks, runs one tool call behind a permission request, and honours
 * `session/cancel` and `session/load`, so the daemon's pause / drain and resume paths run as they do against a real
 * client.
 *
 * Behaviour follows the model the daemon passes in the session config:
 *   `acp:mock/stream`  streams a thought, a tool call and a full answer, then ends the turn;
 *   `acp:mock/pause`   streams a few chunks, then holds the turn open until the daemon cancels it (pause / drain);
 *   a loaded session answers as a continuation of the earlier turn, whatever its model.
 * Every request it receives is appended to `WRENYARD_MOCK_AGENT_LOG`, one JSON line each; the sessions it opened live on in
 * `WRENYARD_MOCK_AGENT_STATE`, so a later process can `session/load` them.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { Readable, Writable } from 'node:stream'
import { agent, ndJsonStream, AGENT_METHODS, CLIENT_METHODS, RequestError, type AgentApp, type AgentContext, type PromptRequest, type RequestPermissionResponse,
  type SessionConfigOption, type SessionUpdate, type StopReason } from '@agentclientprotocol/sdk'

const log = process.env.WRENYARD_MOCK_AGENT_LOG
const record = (entry: Record<string, unknown>) => { if (log) appendFileSync(log, `${JSON.stringify({ at: Date.now(), ...entry })}\n`) }
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const text = (value: string): SessionUpdate => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
const thought = (value: string): SessionUpdate => ({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: value } })

const defaultModel = process.env.WRENYARD_MOCK_AGENT_DEFAULT_MODEL || 'stream'
const availableModels = (process.env.WRENYARD_MOCK_AGENT_MODELS || 'stream,pause,resume,gemini-4-neon,gemini-helium')
  .split(',').map(value => value.trim()).filter(Boolean)
if (!availableModels.includes(defaultModel)) availableModels.unshift(defaultModel)
const defaultThoughtLevel = process.env.WRENYARD_MOCK_AGENT_DEFAULT_THOUGHT_LEVEL || 'high'
const availableThoughtLevels = (process.env.WRENYARD_MOCK_AGENT_THOUGHT_LEVELS || 'low,medium,high')
  .split(',').map(value => value.trim()).filter(Boolean)
if (!availableThoughtLevels.includes(defaultThoughtLevel)) availableThoughtLevels.push(defaultThoughtLevel)

interface MockSessionState {
  model: string
  thoughtLevel: string
}

/** The turns a cancel has interrupted, by session id: the prompt loop watches its own entry. */
const cancelled = new Set<string>()
/** Active model and thought level per session, updated only through `session/set_config_option`. */
const sessions = new Map<string, MockSessionState>()
/** The sessions a `session/load` resumed: their turns answer as a continuation of the earlier work. */
const resumed = new Set<string>()
// A real client keeps its sessions on disk across processes; so does this one, when given a state file.
const stateFile = process.env.WRENYARD_MOCK_AGENT_STATE
if (stateFile && existsSync(stateFile)) {
  for (const [id, entry] of JSON.parse(readFileSync(stateFile, 'utf8')) as [string, string | MockSessionState][]) {
    sessions.set(id, typeof entry === 'string' ? { model: entry, thoughtLevel: defaultThoughtLevel } : entry)
  }
}
function persist(): void { if (stateFile) writeFileSync(stateFile, JSON.stringify([...sessions])) }

function buildConfigOptions(state: MockSessionState): SessionConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: state.model,
      options: availableModels.map(value => ({ value, name: value })),
    },
    {
      id: 'thought_level',
      name: 'Thought Level',
      category: 'thought_level',
      type: 'select',
      currentValue: state.thoughtLevel,
      options: availableThoughtLevels.map(value => ({ value, name: value })),
    },
  ]
}

async function runTurn(client: AgentContext, request: PromptRequest): Promise<{ stopReason: StopReason }> {
  const session = sessions.get(request.sessionId) ?? { model: defaultModel, thoughtLevel: defaultThoughtLevel }
  const model = session.model
  record({ method: 'session/prompt', sessionId: request.sessionId, model, thoughtLevel: session.thoughtLevel })
  const send = (update: SessionUpdate) => client.notify(CLIENT_METHODS.session_update, { sessionId: request.sessionId, update })
  await send(thought('Let me look at the ticket and the worktree before changing anything.'))
  await sleep(200)
  if (model === 'pause' || model.endsWith('/pause') || model.endsWith(':pause')) {
    for (const chunk of ['Looking at the worktree', ' … reading `notes/', 'README.md`']) { await send(text(chunk)); await sleep(300) }
    record({ method: 'hold', sessionId: request.sessionId })
    // Hold the turn until the daemon cancels: that is a pause or a daemon drain.
    while (!cancelled.has(request.sessionId)) await sleep(50)
    record({ method: 'cancelled', sessionId: request.sessionId })
    return { stopReason: 'cancelled' }
  }
  const toolCallId = `call-${Math.random().toString(16).slice(2, 8)}`
  await send({ sessionUpdate: 'tool_call', toolCallId, title: 'Read notes/README.md', kind: 'read', status: 'pending', rawInput: { path: 'notes/README.md' } })
  await sleep(400)
  const response = await client.request<RequestPermissionResponse>(CLIENT_METHODS.session_request_permission, { sessionId: request.sessionId,
    toolCall: { toolCallId, title: 'Read notes/README.md', kind: 'read', status: 'pending', rawInput: { path: 'notes/README.md' } }, options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ] })
  record({ method: 'requestPermission', toolCallId, outcome: response.outcome })
  const allowed = response.outcome.outcome === 'selected' && response.outcome.optionId !== 'reject'
  await sleep(300)
  await send({ sessionUpdate: 'tool_call_update', toolCallId, status: allowed ? 'completed' : 'failed',
    content: allowed ? [{ type: 'content', content: { type: 'text', text: '# Notes\n\nfirst delivered line\n' } }] : undefined })
  const answer = model === 'resume' || model.endsWith('/resume') || model.endsWith(':resume') || resumed.has(request.sessionId)
    ? 'Resumed the same session: the notes file already holds the delivered line, so I only added the changelog entry and committed it.'
    : 'Implemented the ticket: added the note, ran the spec test and committed the change on the ticket branch.'
  for (const chunk of answer.split(' ')) { await send(text(`${chunk} `)); await sleep(160) }
  await send({ sessionUpdate: 'usage_update', used: 1234, size: 200_000 })
  return { stopReason: 'end_turn' }
}

const app: AgentApp = agent({ name: 'mock-acp-agent' })
  .onRequest(AGENT_METHODS.initialize, () => {
    record({ method: 'initialize' })
    return { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] }
  })
  .onRequest(AGENT_METHODS.session_new, ({ params }) => {
    record({ method: 'session/new', cwd: params.cwd, mcpServers: params.mcpServers, model: params.configOptions?.find(option => option.configId === 'model')?.value })
    const sessionId = `mock-${Math.random().toString(16).slice(2, 10)}`
    // Intentionally ignore initial `configOptions` on `session/new` to match real ACP agents
    // that require explicit `session/set_config_option` calls to switch model or thought level.
    const state: MockSessionState = { model: defaultModel, thoughtLevel: defaultThoughtLevel }
    sessions.set(sessionId, state)
    persist()
    return { sessionId, modes: null, configOptions: buildConfigOptions(state) }
  })
  .onRequest(AGENT_METHODS.session_load, ({ params }) => {
    record({ method: 'session/load', sessionId: params.sessionId, cwd: params.cwd })
    const state = sessions.get(params.sessionId)
    if (!state) throw RequestError.sessionNotFound(params.sessionId)
    resumed.add(params.sessionId)
    return { modes: null, configOptions: buildConfigOptions(state) }
  })
  .onRequest(AGENT_METHODS.session_set_config_option, ({ params }) => {
    const state = sessions.get(params.sessionId)
    if (!state) throw RequestError.sessionNotFound(params.sessionId)
    if (params.configId === 'model' && typeof params.value === 'string') {
      state.model = params.value
    } else if (params.configId === 'thought_level' && typeof params.value === 'string') {
      state.thoughtLevel = params.value
    }
    persist()
    record({ method: 'session/set_config_option', sessionId: params.sessionId, configId: params.configId, value: params.value, effectiveModel: state.model, effectiveThoughtLevel: state.thoughtLevel })
    return { configOptions: buildConfigOptions(state) }
  })
  .onRequest(AGENT_METHODS.session_prompt, ({ params, client }) => runTurn(client, params))
  .onNotification(AGENT_METHODS.session_cancel, ({ params }) => {
    record({ method: 'session/cancel', sessionId: params.sessionId })
    cancelled.add(params.sessionId)
  })

// The stdio codec: the daemon writes NDJSON to our stdin and reads our stdout.
const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>
const output = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>
app.connect(ndJsonStream(output, input))
