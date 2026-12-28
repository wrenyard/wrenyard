import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AgentNativeFileGuardSpec, AgentToolDefinition, AgentToolsSpec } from '../../contract.mts'

export interface RenderedPiToolSpec {
  readonly name: string
  readonly description?: string
  readonly parameters?: Readonly<Record<string, unknown>>
  readonly transport?: {
    readonly url: string
    readonly token?: string
  }
}

export interface RenderPiToolsExtensionInput {
  readonly customTools: readonly RenderedPiToolSpec[]
  readonly initialActiveTools?: readonly string[]
  readonly dynamicToolLoader?: string
  readonly nativeFileGuard?: AgentNativeFileGuardSpec
  readonly contextUsageFile?: string
}

/** Whether a Pi run requires generating a temporary Pi tools/hooks extension. */
export function needsPiToolsExtension(
  tools: AgentToolsSpec | undefined,
  env?: Readonly<Record<string, string | undefined>>,
): boolean {
  return Boolean(
    (tools?.customTools && tools.customTools.length > 0)
    || tools?.initialActiveTools
    || tools?.nativeFileGuard
    || tools?.contextUsageFile
    || env?.WRENYARD_TICKET_BOT_CONTEXT,
  )
}

/**
 * Generate a temporary, self-contained Pi extension from declarative
 * `AgentToolsSpec` definitions. Lives exclusively inside `drivers/pi/`.
 */
export function renderPiToolsExtension(input: RenderPiToolsExtensionInput): string {
  const { customTools, initialActiveTools, dynamicToolLoader, nativeFileGuard, contextUsageFile } = input
  const specs = customTools.map(tool => ({
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    ...(tool.parameters !== undefined ? { parameters: tool.parameters } : {}),
    ...(tool.transport ? { __transport: tool.transport } : {}),
  }))
  const maxReadBytes = nativeFileGuard?.maxReadBytes ?? 16_384
  const guardTools = nativeFileGuard?.tools ?? []
  const guardTransport = nativeFileGuard?.transport

  return `import { request } from 'node:http'
import { renameSync, writeFileSync } from 'node:fs'

async function post(payload, signal, transport) {
  const url = transport?.url ?? process.env.WRENYARD_BOT_TOOL_URL
  const token = transport?.token ?? process.env.WRENYARD_BOT_TOOL_TOKEN
  const headers = token ? { authorization: token } : {}
  const response = await new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'POST', headers, signal,
    }, resolve)
    req.on('error', reject)
    req.end(JSON.stringify(payload))
  })
  const chunks = []
  for await (const chunk of response) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8')
  if (response.statusCode !== 200) throw new Error(text)
  return { text, headers: response.headers }
}

export default function (pi) {
  const contextFile = ${contextUsageFile ? JSON.stringify(contextUsageFile) : 'process.env.WRENYARD_TICKET_BOT_CONTEXT'}
  if (contextFile) {
    const saveContext = (_, ctx) => {
      const usage = ctx.getContextUsage()
      if (typeof usage?.percent !== 'number') return
      const temp = contextFile + '.tmp'
      writeFileSync(temp, JSON.stringify(usage), { mode: 0o600 })
      renameSync(temp, contextFile)
    }
    pi.on('turn_end', saveContext)
    pi.on('agent_end', saveContext)
  }
  ${initialActiveTools ? `pi.on('session_start', () => pi.setActiveTools(${JSON.stringify(initialActiveTools)}))` : ''}
  ${nativeFileGuard ? `const guardTransport = ${JSON.stringify(guardTransport)}
  pi.on('tool_call', async (event) => {
    if (!${JSON.stringify(guardTools)}.includes(event.toolName)) return
    try {
      const { text } = await post({ guard: event.toolName, input: event.input }, undefined, guardTransport)
      const access = JSON.parse(text)
      if (access.allowed !== true || !access.path) return { block: true, reason: access.reason || 'Workspace file access denied.' }
      event.input.path = access.path
    } catch {
      return { block: true, reason: 'Workspace file access check failed.' }
    }
  })
  pi.on('tool_result', (event) => {
    if (event.toolName !== 'read' || event.input.limit === 1) return
    const block = event.content.find(item => item.type === 'text')
    if (!block || Buffer.byteLength(block.text) <= ${maxReadBytes}) return
    const prefix = Buffer.from(block.text).subarray(0, ${Math.max(256, maxReadBytes - 256)}).toString('utf8')
    const lines = prefix.split('\\n').slice(0, -1)
    const offset = (event.input.offset ?? 1) + lines.length
    const hint = '[truncated] Continue with offset=' + offset + (lines.length ? '.' : ' and limit=1 for this long line.')
    return { content: [{ type: 'text', text: (lines.length ? lines.join('\\n') : prefix) + '\\n' + hint }] }
  })` : ''}
  for (const entry of ${JSON.stringify(specs)}) {
    const { __transport: transport, ...spec } = entry
    pi.registerTool({ ...spec, label: spec.name,
      async execute(id, args, signal, _onUpdate, ctx) {
        // These Pi adapters preserve images in tool results at the provider boundary.
        const acceptsImages = ['openai-responses', 'openai-completions'].includes(ctx?.model?.api)
          && ctx.model.input?.includes('image') === true
        const { text, headers } = await post({ id, name: spec.name, arguments: JSON.stringify(args), acceptsImages }, signal, transport)
        ${initialActiveTools && dynamicToolLoader ? `if (spec.name === ${JSON.stringify(dynamicToolLoader)}) {
          const { tools } = JSON.parse(text)
          pi.setActiveTools([...new Set([...pi.getActiveTools(), ...tools])])
        }` : ''}
        const content = headers['content-type'] === 'application/json'
          ? JSON.parse(text).filter(block => acceptsImages || block.type === 'text')
          : [{ type: 'text', text }]
        return { content, details: {} }
      },
    })
  }
}
`
}

export interface InProcessToolBridge {
  readonly transport: { readonly url: string; readonly token: string }
  close(): Promise<void>
}

/**
 * Driver-private loopback HTTP bridge for declarative `AgentToolDefinition`s
 * supplied with an in-process `execute` callback (no caller-written Pi JS).
 */
export async function openInProcessToolBridge(
  tools: readonly AgentToolDefinition[],
): Promise<InProcessToolBridge> {
  const byName = new Map<string, NonNullable<AgentToolDefinition['execute']>>()
  for (const tool of tools) {
    if (tool.execute) byName.set(tool.name, tool.execute)
  }
  const token = randomUUID()
  const pending = new Set<Promise<void>>()

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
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
      const call = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: unknown
        name?: unknown
        arguments?: unknown
        acceptsImages?: unknown
      }
      const handler = typeof call?.name === 'string' ? byName.get(call.name) : undefined
      if (!handler || typeof call.arguments !== 'string') {
        throw new Error('Invalid custom tool call')
      }
      const parsedArgs = JSON.parse(call.arguments) as Record<string, unknown>
      abort.signal.throwIfAborted()
      const outcome = await handler(parsedArgs, {
        id: typeof call.id === 'string' ? call.id : '',
        signal: abort.signal,
        acceptsImages: call.acceptsImages === true,
      })
      if (!response.destroyed) {
        if (typeof outcome === 'string') {
          response.writeHead(200).end(outcome)
        } else if (Array.isArray(outcome)) {
          response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(outcome))
        } else {
          response.writeHead(200).end(JSON.stringify(outcome))
        }
      }
    } catch (error) {
      if (!response.destroyed) {
        response.writeHead(400).end(error instanceof Error ? error.message : String(error))
      }
    } finally {
      response.removeListener('close', disconnect)
    }
  }

  const server = createServer((request, response) => {
    const task = handle(request, response)
    pending.add(task)
    void task.finally(() => pending.delete(task))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing Pi driver tool bridge listener')

  return {
    transport: {
      url: `http://127.0.0.1:${address.port}/`,
      token,
    },
    async close() {
      server.close()
      server.closeAllConnections()
      await Promise.allSettled(pending)
    },
  }
}
