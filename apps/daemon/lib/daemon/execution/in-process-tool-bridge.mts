import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AgentToolDefinition } from './contract.mts'

export interface InProcessToolBridge {
  readonly transport: { readonly url: string; readonly token: string }
  close(): Promise<void>
}

/**
 * Execution-layer loopback HTTP bridge for declarative `AgentToolDefinition`s
 * supplied with an in-process `execute` callback. Shared privately by execution
 * drivers so child processes can invoke caller-defined tools over localhost.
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
  if (!address || typeof address === 'string') throw new Error('Missing execution tool bridge listener')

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
