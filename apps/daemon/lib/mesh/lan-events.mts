import type { ClientRequest, ServerResponse } from 'node:http'
import { LAN_TARGET_HEADER, requestLan } from './lan-http.mts'

const RETRY_MS = 1000
const MAX_FRAME_LENGTH = 16 * 1024 * 1024
const FRAME_END = /\r?\n\r?\n/u

interface Subscription {
  address: string
  request?: ClientRequest
  connected?: boolean
  retry?: NodeJS.Timeout
}

/** Only the loopback pages asking for LAN events share these upstream subscriptions. */
export class LanEvents {
  private readonly clients = new Set<ServerResponse>()
  private readonly subscriptions = new Map<string, Subscription>()

  constructor(private readonly psk: Buffer, private readonly neighbors: ReadonlyMap<string, string>) {}

  add(client: ServerResponse): void {
    if (client.destroyed) return
    this.clients.add(client)
    for (const [nodeId, subscription] of this.subscriptions) if (subscription.connected) this.streamState(nodeId, true, [client])
    client.once('close', () => {
      this.clients.delete(client)
      if (this.clients.size === 0) this.refresh()
    })
    this.refresh()
  }

  refresh(): void {
    for (const [nodeId, subscription] of this.subscriptions) {
      if (this.clients.size > 0 && this.neighbors.get(nodeId) === subscription.address) continue
      this.stop(nodeId, subscription)
    }
    if (this.clients.size === 0) return
    for (const [nodeId, address] of this.neighbors) {
      if (this.subscriptions.has(nodeId)) continue
      const subscription = { address }
      this.subscriptions.set(nodeId, subscription)
      this.connect(nodeId, subscription)
    }
  }

  close(): void {
    this.clients.clear()
    for (const [nodeId, subscription] of this.subscriptions) this.stop(nodeId, subscription)
  }

  private streamState(nodeId: string, connected: boolean, clients: Iterable<ServerResponse> = this.clients): void {
    const frame = `: ticket-stream ${JSON.stringify({ nodeId, connected })}\n\n`
    for (const client of clients) if (!client.write(frame)) client.destroy()
  }

  private stop(nodeId: string, subscription: Subscription): void {
    this.subscriptions.delete(nodeId)
    if (subscription.connected) this.streamState(nodeId, false)
    clearTimeout(subscription.retry)
    subscription.request?.destroy()
  }

  private connect(nodeId: string, subscription: Subscription): void {
    const req = requestLan(this.psk, new URL('/api/events', subscription.address), { headers: { [LAN_TARGET_HEADER]: nodeId } }, response => {
      response.on('error', () => req.destroy())
      if (response.statusCode !== 200 || !response.headers['content-type']?.startsWith('text/event-stream')) {
        response.destroy()
        return
      }
      subscription.connected = true
      this.streamState(nodeId, true)
      let pending = ''
      response.setEncoding('utf8').on('data', (chunk: string) => {
        if (this.subscriptions.get(nodeId) !== subscription) return
        pending += chunk
        // Interleave whole SSE frames only. A TLS chunk may end within a line or a UTF-8 character.
        for (let end = FRAME_END.exec(pending); end; end = FRAME_END.exec(pending)) {
          const boundary = end.index + end[0].length
          const frame = pending.slice(0, boundary)
          pending = pending.slice(boundary)
          if (frame.startsWith(':') && !frame.trimEnd().includes('\n')) continue
          for (const client of this.clients) if (!client.write(frame)) client.destroy()
        }
        if (pending.length > MAX_FRAME_LENGTH) response.destroy()
      })
    })
    subscription.request = req
    req.on('error', () => {})
    req.once('close', () => {
      if (this.subscriptions.get(nodeId) !== subscription) return
      if (subscription.connected) this.streamState(nodeId, false)
      subscription.connected = false
      subscription.retry = setTimeout(() => this.connect(nodeId, subscription), RETRY_MS)
      subscription.retry.unref?.()
    })
    req.end()
  }
}
