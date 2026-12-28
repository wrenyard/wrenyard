import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { ToolSpec } from '@wrenyard/ai/transport'
import type { AgentNativeFileGuardSpec, AgentToolDefinition, AgentToolsSpec } from '../../execution/contract.mts'
import { INTERRUPTED_TOOL_RESULT, type ToolEffects } from '../../execution/index.mts'
import { boundedText, MAX_BOT_TEXT_BYTES, withResultCursor } from './bot-reads.mts'
import { LOAD_TOOLS, toolPermission, type BotTool, type createToolLoading } from './tool-loading.mts'
import type { AgentToolContext } from './tools.mts'
import { checkWorkspaceFileAccess } from './workspace-files.mts'

// These tools bypass the RPC adapters, including the execution ticket Bot's private tools.
const localReads = new Set(['ticket_inspect', 'spec_read', 'instruction', 'evidence_view', 'workspace_files_list', 'agent_session', 'memory', 'agent', 'routine'])

type ToolContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
type ToolOutcome = { status: 'done'; result: string | ToolContent[] } | { status: 'failed'; result: string }

export interface BotToolBridge {
  readonly builtinTools: readonly string[]
  readonly customTools: readonly AgentToolDefinition[]
  readonly tools: readonly string[]
  readonly initialActiveTools?: readonly string[]
  readonly dynamicToolLoader?: string
  readonly nativeFileGuard?: AgentNativeFileGuardSpec
  readonly toolsSpec: Pick<
    AgentToolsSpec,
    'builtinTools' | 'customTools' | 'initialActiveTools' | 'dynamicToolLoader' | 'nativeFileGuard'
  >
  readonly env: {
    readonly WRENYARD_BOT_TOOL_URL: string
    readonly WRENYARD_BOT_TOOL_TOKEN: string
  }
  close(): Promise<void>
}

/**
 * Start a daemon-owned loopback HTTP tool bridge and return engine-agnostic
 * declarative tool specifications for `AgentRunSpec.tools`.
 * Never generates driver-specific extension JS.
 */
export async function openBotTools(
  specs: BotTool[],
  execute: (
    call: { id?: string; name: string; arguments: string; acceptsImages: boolean },
    signal: AbortSignal,
  ) => Promise<ToolOutcome>,
  effects?: ToolEffects,
  loading?: ReturnType<typeof createToolLoading>,
  workspace?: Pick<AgentToolContext, 'workspaceRoot' | 'currentProjectScope'>,
): Promise<BotToolBridge> {
  const registered = specs
    .filter((tool): tool is ToolSpec => !('native' in tool))
    .map(tool => localReads.has(tool.name) ? withResultCursor(tool) : tool)
  const native = specs.filter(tool => 'native' in tool).map(tool => tool.name)
  if (native.length && (!loading || !workspace)) throw new Error('Native file tools require a workspace guard.')

  const names = registered.map(tool => tool.name)
  const token = randomUUID()
  const pending = new Set<Promise<void>>()
  const liveEffects = new Map<string, Promise<ToolOutcome>>()

  async function run(call: Parameters<typeof execute>[0], signal: AbortSignal): Promise<ToolOutcome> {
    if (!localReads.has(call.name)) return execute(call, signal)
    const input = JSON.parse(call.arguments)
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid tool arguments.')
    const { resultCursor, ...args } = input
    const read = !args.op || args.op === 'list' || args.op === 'read' || args.op === 'identity' && Object.keys(args).length === 1
    if (!read && resultCursor !== undefined) throw new Error('Only reads accept resultCursor.')
    const outcome = await execute({ ...call, arguments: JSON.stringify(args) }, signal)
    if (outcome.status === 'failed') return outcome
    const bound = (text: string) => boundedText(text, read ? resultCursor : null)
    const result = typeof outcome.result === 'string'
      ? bound(outcome.result)
      : outcome.result.map(block => block.type === 'text' ? { ...block, text: bound(block.text) } : block)
    return { status: 'done', result }
  }

  async function executeCall(call: Parameters<typeof execute>[0], signal: AbortSignal): Promise<ToolOutcome> {
    // A listing must reflect the current grants even when the driver retries the same call ID.
    if (!effects || call.id === undefined || call.name === 'workspace_files_list') return run(call, signal)
    const { id, name } = call
    const live = liveEffects.get(id)
    if (live) return live
    const task = (async (): Promise<ToolOutcome> => {
      const previous = await effects.start(id, name, signal)
      if (previous?.state === 'finished') {
        const saved = previous.result as { result: string | ToolContent[]; isError: boolean }
        return saved.isError ? { status: 'failed', result: String(saved.result) } : { status: 'done', result: saved.result }
      }
      if (previous) return { status: 'failed', result: INTERRUPTED_TOOL_RESULT }
      signal.throwIfAborted()
      const outcome = await run(call, signal)
      if (outcome.status === 'done' || !signal.aborted) {
        await effects.finish(id, name, { result: outcome.result, isError: outcome.status === 'failed' })
      }
      return outcome
    })()
    liveEffects.set(id, task)
    try { return await task } finally { liveEffects.delete(id) }
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    if (request.method !== 'POST' || request.headers.authorization !== token) {
      response.writeHead(403).end()
      return
    }
    const abort = new AbortController()
    const disconnect = () => abort.abort()
    response.once('close', disconnect)
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const call = JSON.parse(Buffer.concat(chunks).toString())
      if (call?.guard !== undefined) {
        const tool = native.find(name => name === call.guard)
        if (!tool || !workspace || !loading?.isActive(tool)) {
          response.writeHead(200).end(JSON.stringify({ allowed: false, reason: 'Tool is inactive. Use load_tools first.' }))
          return
        }
        // Normalize Unicode space variants before checking workspace path access.
        const input = call.input
        if (typeof input?.path === 'string') input.path = input.path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu, ' ')
        const access = await checkWorkspaceFileAccess(workspace.workspaceRoot, await workspace.currentProjectScope(), tool, input)
        response.writeHead(200).end(JSON.stringify(access))
        return
      }
      if (loading && !names.includes(call?.name) && toolPermission(call?.name)) throw new Error(`Permission disabled: ${call.name}`)
      if (!call || !names.includes(call.name) || typeof call.arguments !== 'string' ||
        (effects && (typeof call.id !== 'string' || !call.id.trim()))) throw new Error('Invalid bot tool call')
      abort.signal.throwIfAborted()
      if (loading && call.name === LOAD_TOOLS.name) {
        // Activation is idempotent and checks current grants even if retried.
        const result = await loading.load(call.arguments)
        if (!response.destroyed) response.writeHead(200).end(JSON.stringify(result))
        return
      }
      if (loading && !loading.isActive(call.name)) throw new Error('Tool is inactive. Use load_tools first.')
      const outcome = await executeCall({
        id: typeof call.id === 'string' ? call.id : undefined,
        name: call.name,
        arguments: call.arguments,
        acceptsImages: call.acceptsImages === true,
      }, abort.signal)
      if (!response.destroyed) {
        if (typeof outcome.result === 'string') response.writeHead(outcome.status === 'done' ? 200 : 400).end(boundedText(outcome.result, null))
        else response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(outcome.result))
      }
    } catch (error) {
      if (!response.destroyed) response.writeHead(400).end(boundedText(error instanceof Error ? error.message : String(error), null))
    } finally { response.removeListener('close', disconnect) }
  }

  const server = createServer((request, response) => {
    const task = handle(request, response)
    pending.add(task)
    void task.finally(() => pending.delete(task))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing bot tool listener')

  const transport = { url: `http://127.0.0.1:${address.port}/`, token } as const
  const customTools: AgentToolDefinition[] = registered.map(tool => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    transport,
  }))
  const initialActiveTools = loading?.initial
  const dynamicToolLoader = loading ? LOAD_TOOLS.name : undefined
  const nativeFileGuard: AgentNativeFileGuardSpec | undefined = native.length > 0
    ? { tools: native, maxReadBytes: MAX_BOT_TEXT_BYTES, transport }
    : undefined

  return {
    builtinTools: native,
    customTools,
    tools: specs.map(tool => tool.name),
    ...(initialActiveTools ? { initialActiveTools } : {}),
    ...(dynamicToolLoader ? { dynamicToolLoader } : {}),
    ...(nativeFileGuard ? { nativeFileGuard } : {}),
    toolsSpec: {
      ...(native.length > 0 ? { builtinTools: native } : {}),
      customTools,
      ...(initialActiveTools ? { initialActiveTools } : {}),
      ...(dynamicToolLoader ? { dynamicToolLoader } : {}),
      ...(nativeFileGuard ? { nativeFileGuard } : {}),
    },
    env: {
      WRENYARD_BOT_TOOL_URL: transport.url,
      WRENYARD_BOT_TOOL_TOKEN: token,
    },
    close: async () => {
      server.close()
      server.closeAllConnections()
      // A disconnected client may have a daemon mutation still in flight.
      await Promise.allSettled(pending)
    },
  }
}
