import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import type { ToolSpec } from '@wrenyard/ai/transport'
import { INTERRUPTED_TOOL_RESULT, type ToolEffects } from '../../execution/tool-effects.mts'
import { LOAD_TOOLS, toolPermission, type createToolLoading } from './tool-loading.mts'

type ToolContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
type ToolOutcome = { status: 'done'; result: string | ToolContent[] } | { status: 'failed'; result: string }

// Written alongside the run so the bundled daemon can launch a standalone Pi
// process without depending on a source checkout or Pi's installation path.
function extensionSource(specs: readonly ToolSpec[], initial?: string[]): string {
  return `import { request } from 'node:http'
import { renameSync, writeFileSync } from 'node:fs'

export default function (pi) {
  const contextFile = process.env.WRENYARD_TICKET_BOT_CONTEXT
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
  ${initial ? `pi.on('session_start', () => pi.setActiveTools(${JSON.stringify(initial)}))` : ''}
  for (const spec of ${JSON.stringify(specs)}) {
    pi.registerTool({ ...spec, label: spec.name,
      async execute(id, args, signal, _onUpdate, ctx) {
        // These Pi adapters preserve images in tool results at the provider boundary.
        const acceptsImages = ['openai-responses', 'openai-completions'].includes(ctx?.model?.api)
          && ctx.model.input?.includes('image') === true
        // Delegation can wait for a worker until its router deadline.
        const response = await new Promise((resolve, reject) => {
          const req = request(process.env.WRENYARD_BOT_TOOL_URL, {
            method: 'POST', headers: { authorization: process.env.WRENYARD_BOT_TOOL_TOKEN }, signal,
          }, resolve)
          req.on('error', reject)
          req.end(JSON.stringify({ id, name: spec.name, arguments: JSON.stringify(args), acceptsImages }))
        })
        const chunks = []
        for await (const chunk of response) chunks.push(chunk)
        const text = Buffer.concat(chunks).toString('utf8')
        if (response.statusCode !== 200) throw new Error(text)
        ${initial ? `if (spec.name === ${JSON.stringify(LOAD_TOOLS.name)}) {
          const { tools } = JSON.parse(text)
          pi.setActiveTools([...new Set([...pi.getActiveTools(), ...tools])])
        }` : ''}
        const content = response.headers['content-type'] === 'application/json'
          ? JSON.parse(text).filter(block => acceptsImages || block.type === 'text')
          : [{ type: 'text', text }]
        return { content, details: {} }
      },
    })
  }
}`
}

export async function openBotTools(dir: string, specs: ToolSpec[], execute: (
  call: { id?: string; name: string; arguments: string; acceptsImages: boolean },
  signal: AbortSignal,
) => Promise<ToolOutcome>, effects?: ToolEffects, loading?: ReturnType<typeof createToolLoading>) {
  const extension = join(dir, 'tools.mjs')
  await mkdir(dir, { recursive: true })
  await writeFile(extension, extensionSource(specs, loading?.initial), { mode: 0o600 })
  const names = specs.map(tool => tool.name)
  const token = randomUUID()
  const pending = new Set<Promise<void>>()
  const liveEffects = new Map<string, Promise<ToolOutcome>>()
  async function executeCall(call: Parameters<typeof execute>[0], signal: AbortSignal): Promise<ToolOutcome> {
    if (!effects || call.id === undefined) return execute(call, signal)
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
      const outcome = await execute(call, signal)
      if (outcome.status === 'done' || !signal.aborted) await effects.finish(id, name, { result: outcome.result, isError: outcome.status === 'failed' })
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
      if (loading && !names.includes(call?.name) && toolPermission(call?.name)) throw new Error(`Permission disabled: ${call.name}`)
      if (!call || !names.includes(call.name) || typeof call.arguments !== 'string' ||
        (effects && (typeof call.id !== 'string' || !call.id.trim()))) throw new Error('Invalid bot tool call')
      abort.signal.throwIfAborted()
      if (loading && call.name === LOAD_TOOLS.name) {
        // Activation is idempotent and checks current grants even if Pi retries a call.
        const result = await loading.load(call.arguments)
        if (!response.destroyed) response.writeHead(200).end(JSON.stringify(result))
        return
      }
      if (loading && !loading.isActive(call.name)) throw new Error('Tool is inactive. Use load_tools first.')
      const outcome = await executeCall({ id: typeof call.id === 'string' ? call.id : undefined, name: call.name,
        arguments: call.arguments, acceptsImages: call.acceptsImages === true }, abort.signal)
      if (!response.destroyed) {
        if (typeof outcome.result === 'string') response.writeHead(outcome.status === 'done' ? 200 : 400).end(outcome.result)
        else response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(outcome.result))
      }
    } catch (error) {
      if (!response.destroyed) response.writeHead(400).end(error instanceof Error ? error.message : String(error))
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
  return {
    extension,
    tools: names,
    env: {
      WRENYARD_BOT_TOOL_URL: `http://127.0.0.1:${address.port}/`,
      WRENYARD_BOT_TOOL_TOKEN: token,
    },
    close: async () => {
      server.close()
      server.closeAllConnections()
      // A disconnected Pi client may have a daemon mutation still in flight.
      await Promise.allSettled(pending)
    },
  }
}
