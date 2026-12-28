import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { vi } from 'vitest'

// Deliver both Pi's node:http requests and direct contract probes to the real
// bridge handler in memory. No listener or network connection in the spec tier.
const handlers = new Map<string, (request: Readable, response: EventEmitter) => void>()
let nextPort = 0

export async function toolRequest(url: string, options: { method: string; headers: object; body: string }) {
  const handler = handlers.get(url)
  if (!handler) throw new Error('Bot tool bridge is closed')
  const request = Object.assign(Readable.from([options.body]), { method: options.method, headers: options.headers })
  return new Promise<Response>(resolve => {
    const response = Object.assign(new EventEmitter(), {
      writeHead(status: number, headers: HeadersInit) {
        return { end: (body: string) => resolve(new Response(body, { status, headers })) }
      },
    })
    handler(request, response)
  })
}

vi.mock('node:http', async importOriginal => ({
  ...await importOriginal<typeof import('node:http')>(),
  createServer(handler: (request: Readable, response: EventEmitter) => void) {
    const port = ++nextPort
    const url = `http://127.0.0.1:${port}/`
    return Object.assign(new EventEmitter(), {
      listen(this: EventEmitter) {
        handlers.set(url, handler)
        queueMicrotask(() => this.emit('listening'))
      },
      address: () => ({ port }),
      close: () => handlers.delete(url),
      closeAllConnections() {},
    })
  },
  request(url: string, options: { method: string; headers: object }, receive: (response: Readable) => void) {
    return Object.assign(new EventEmitter(), {
      async end(this: EventEmitter, body: string) {
        try {
          const response = await toolRequest(url, { ...options, body })
          receive(Object.assign(Readable.from([Buffer.from(await response.arrayBuffer())]), {
            statusCode: response.status, headers: Object.fromEntries(response.headers),
          }))
        } catch (error) { this.emit('error', error) }
      },
    })
  },
}))
