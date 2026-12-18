/**
 * The forwarding core of the node mesh, shared by the self-hosted relay and by the gateway of a device
 * with a public address.
 *
 * Devices connect outbound over WebSocket and are registered under a key. A browser request to a device
 * is handed to it over that connection as one "stream" and its status, headers and streaming body are
 * returned as they are. The hub stores nothing, reads no business content and does not listen on its own:
 * the caller owns the HTTP server, decides who may connect and which requests to forward.
 *
 * One WebSocket connection carries many HTTP exchanges, each a "stream" with an id the hub assigns.
 * A text frame is one JSON message. A binary frame is a 4-byte big-endian stream id followed by one
 * chunk of a message body: request chunks travel hub → device, response chunks device → hub.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http'
import { Readable, type Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import type { MeshDirectoryEntry } from '@wrenyard/protocol/mesh'
import {
  MESH_MAX_DIRECTORY_ENTRIES, RELAY_CHUNK_BYTES, RELAY_CLOSE_GOING_AWAY, RELAY_CLOSE_PROTOCOL_ERROR, RELAY_CLOSE_REPLACED, RELAY_CREDIT_BYTES,
  RELAY_HEARTBEAT_MS, RELAY_IDLE_TIMEOUT_MS, RELAY_MAX_FRAME_BYTES, RELAY_MAX_STREAMS, RELAY_PROTOCOL_ERROR_LIMIT, RELAY_STREAM_WINDOW_BYTES,
  decodeRelayData, encodeRelayData, encodeRelayFrame, parseMeshFrame, parseRelayFrame, relayEndToEndHeaders, type MeshFrame,
} from '@wrenyard/protocol/relay'

/** What a connection event means to the owner: something came up, went away, or was taken over. */
export type MeshHubEvent = 'online' | 'offline' | 'replaced'

export interface MeshHubOptions {
  /**
   * Protocol v2 on every connection: a `dir` frame is handed to `onDirectory` instead of counting as a
   * protocol error, and `MeshPeer.sendDirectory` is meaningful. The relay's v1 leaves it off.
   */
  directory?: boolean
  /** Protocol v2: a connected device sent the devices it knows about. */
  onDirectory?: (peer: MeshPeer, nodes: MeshDirectoryEntry[]) => void
  /** One line per connection event. It never sees credentials, identity tokens or request content. */
  log?: (event: MeshHubEvent, line: string) => void
}

export interface MeshHubIdentity {
  /** The key the device is registered under: the lowercased name a relay device announced, the nodeId of a mesh device. */
  key: string
  /** How the log lines name the device, such as `name="Node-A"` or `node_id="…"`. */
  label: string
  /** The device version; it is logged with the online event only. */
  version?: string
}

/** A connected device as the owner sees it. */
export interface MeshPeer {
  readonly key: string
  /** Protocol v2: sends devices to the connected device, in frames of at most 256 entries. */
  sendDirectory(nodes: readonly MeshDirectoryEntry[]): void
  /** Calls `listener` once the device is offline: its connection closed, was replaced, or the hub closed. */
  onDisconnect(listener: () => void): void
}

/** One device, known under its registry key, on one outbound WebSocket connection. */
interface Device {
  key: string
  label: string
  socket: WebSocket
  /** Clock reading of the last frame received from the device. */
  lastSeen: number
  protocolErrors: number
  nextStreamId: number
  streams: Map<number, Stream>
  retired: Set<number>
  /** The device is offline: nothing is sent to it and its connection is closing or closed. */
  offline: boolean
  /** Owners that asked to hear that the device went away. */
  listeners: (() => void)[]
  peer?: MeshPeer
}

/** Frames already in flight can outlive a stream. Keep one full batch of closed IDs per connection. */
export function rememberRetiredStream(retired: Set<number>, id: number): void {
  retired.add(id)
  if (retired.size > RELAY_MAX_STREAMS) retired.delete(retired.values().next().value!)
}

type StreamFailure = 'upstream_failed' | 'node_disconnected'

export interface MeshHubRequest {
  method: string
  headers: Record<string, string>
  body: Buffer
  signal: AbortSignal
  maxResponseBytes: number
}

export type MeshHubReply = { status: number; headers: [string, string][]; body: Buffer }
  | { error: StreamFailure | 'node_offline' | 'relay_busy' | 'timeout' | 'response_too_large' }

interface StreamResponse {
  head(status: number, headers: [string, string][]): void
  write(chunk: Uint8Array): boolean
  end(): void
  fail(error: StreamFailure, responded: boolean): void
}

/** One request on its way to a device and the device's answer on its way back. */
interface Stream {
  id: number
  device: Device
  upload?: Readable
  response: StreamResponse
  onDrop?: () => void
  /** The device's status and headers were handed to the caller. */
  responded: boolean
  /** The device ended its response. */
  responseEnded: boolean
  /** The browser sent its whole request body. */
  uploadFinished: boolean
  /** `end` was sent for the request body, so no request frame follows. */
  requestEnded: boolean
  /** Request body bytes sent to the device that it has not credited yet. */
  uncredited: number
  /** A request body chunk waiting for credit; the browser request is paused while it is held. */
  held?: Buffer
  /** Response body bytes handed to the browser socket. */
  written: number
  /** Response body bytes already returned to the device as credit. */
  credited: number
  /** The browser socket is under backpressure; credit waits for `drain`. */
  blocked: boolean
  /** The stream is forgotten: no frame is sent and nothing is written for it any more. */
  done: boolean
}

const headerPairs = (rawHeaders: readonly string[]): [string, string][] => {
  const pairs: [string, string][] = []
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) pairs.push([rawHeaders[index]!, rawHeaders[index + 1]!])
  return pairs
}

/**
 * Constant-time check of `Authorization: Bearer <credential>`; both sides are hashed, so the length
 * does not leak. The credential is the relay's shared device credential or a subkey of the mesh.
 */
export function presentsBearer(header: string | string[] | undefined, credential: string): boolean {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const presented = createHash('sha256').update(header.slice(7)).digest()
  const wanted = createHash('sha256').update(credential).digest()
  return timingSafeEqual(presented, wanted)
}

/** Answers a refused WebSocket upgrade with an HTTP status, so a device learns why it was refused. */
export function refuseUpgrade(socket: Duplex, status: number): void {
  const body = `${STATUS_CODES[status] ?? ''}\n`
  const upgrade = status === 426 ? 'Upgrade: websocket\r\n' : ''
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}\r\nConnection: close\r\n${upgrade}Content-Type: text/plain\r\n`
    + `Content-Length: ${Buffer.byteLength(body)}\r\nCache-Control: no-store\r\n\r\n${body}`)
}

/**
 * The devices connected to one service and the forwarding between them and browser requests. The
 * caller checks every upgrade before `upgrade` registers it, and routes only the requests it wants
 * forwarded; everything after that happens here.
 */
export class MeshHub {
  private readonly devices = new Map<string, Device>()
  private readonly upgrades: WebSocketServer
  private readonly parse: (text: string) => MeshFrame | undefined
  private readonly heartbeat: NodeJS.Timeout

  constructor(private readonly options: MeshHubOptions = {}) {
    this.upgrades = new WebSocketServer({ noServer: true, maxPayload: RELAY_MAX_FRAME_BYTES, perMessageDeflate: false })
    this.parse = options.directory ? parseMeshFrame : parseRelayFrame
    // Every 20 seconds each device gets a ping; a device silent for 60 seconds is dead and goes offline.
    this.heartbeat = setInterval(() => this.beat(), RELAY_HEARTBEAT_MS)
    this.heartbeat.unref?.()
  }

  /** The keys of the connected devices. */
  keys(): string[] {
    return [...this.devices.keys()]
  }

  /** Whether a device is connected under `key`. */
  online(key: string): boolean {
    return this.devices.has(key)
  }

  /**
   * Completes the WebSocket handshake of a device whose path, protocol version, credential and identity
   * the caller checked, and registers it under `identity.key` from now on. An older connection of the same
   * device yields with `4001`. Undefined when the device sent no valid WebSocket handshake.
   */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, identity: MeshHubIdentity): MeshPeer | undefined {
    let peer: MeshPeer | undefined
    this.upgrades.handleUpgrade(req, socket, head, ws => { peer = this.register(ws, identity) })
    return peer
  }

  /**
   * Hands a browser request to the device under `key`, with `path` as its request target. A device that
   * is not connected is offline at once and nothing waits for it; `answerHeaders` (the CORS grant of the
   * owner) are written on every JSON answer the hub produces for this exchange itself.
   */
  forward(req: IncomingMessage, res: ServerResponse, key: string, path: string, answerHeaders: Record<string, string> = {}): void {
    const device = this.devices.get(key)
    if (!device) { this.answer(res, 503, { error: 'node_offline' }, answerHeaders); return }
    if (device.streams.size >= RELAY_MAX_STREAMS) { this.answer(res, 503, { error: 'relay_busy' }, answerHeaders); return }
    const hasBody = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0
    const stream = this.openStream(device, req.method ?? 'GET', path, headerPairs(req.rawHeaders), hasBody ? req : undefined, {
      head: (status, headers) => { res.writeHead(status, headers.flat()); res.flushHeaders() },
      write: chunk => res.writableEnded || res.destroyed || res.write(chunk),
      end: () => { if (!res.writableEnded) res.end() },
      fail: (error, responded) => {
        if (responded) res.destroy()
        else this.answer(res, 502, { error }, answerHeaders)
      },
    })
    // The socket outlives this exchange and closes even if the request body finished before the browser left.
    const cancel = () => { this.cancel(stream) }
    stream.onDrop = () => { req.socket.off('close', cancel) }
    req.socket.once('close', cancel)
    res.on('error', cancel)
    req.on('error', cancel)
    res.on('drain', () => { stream.blocked = false; this.credit(stream) })
  }

  /** Opens a request from the owning service on the same connection and credit window as browser traffic. */
  async request(key: string, path: string, request: MeshHubRequest): Promise<MeshHubReply> {
    const device = this.devices.get(key)
    if (!device || device.socket.readyState !== WebSocket.OPEN) return { error: 'node_offline' }
    if (device.streams.size >= RELAY_MAX_STREAMS) return { error: 'relay_busy' }
    const { method, headers, body, signal, maxResponseBytes } = request
    if (signal.aborted) return { error: 'timeout' }
    return new Promise(resolve => {
      let status = 0
      let responseHeaders: [string, string][] = []
      let bytes = 0
      const chunks: Uint8Array[] = []
      const stream = this.openStream(device, method, path, Object.entries(headers), body.length ? Readable.from([body]) : undefined, {
        head: (code, fields) => { status = code; responseHeaders = fields },
        write: chunk => {
          bytes += chunk.byteLength
          if (bytes > maxResponseBytes) {
            resolve({ error: 'response_too_large' })
            this.cancel(stream)
            return false
          }
          chunks.push(chunk)
          return true
        },
        end: () => resolve({ status, headers: responseHeaders, body: Buffer.concat(chunks, bytes) }),
        fail: error => resolve({ error }),
      })
      const cancel = () => { resolve({ error: 'timeout' }); this.cancel(stream) }
      stream.onDrop = () => { signal.removeEventListener('abort', cancel) }
      signal.addEventListener('abort', cancel, { once: true })
    })
  }

  /** Takes every device offline, fails their pending requests and stops the heartbeat. */
  close(): void {
    clearInterval(this.heartbeat)
    for (const device of [...this.devices.values()]) this.disconnect(device, RELAY_CLOSE_GOING_AWAY)
    this.upgrades.close()
  }

  // ─── Requests ──────────────────────────────────────────────────────

  /** The hub's own JSON answer for browser requests. */
  private answer(res: ServerResponse, status: number, body: unknown, headers: Record<string, string>) {
    if (res.headersSent || res.destroyed) return
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers })
    res.end(JSON.stringify(body))
  }

  private openStream(device: Device, method: string, path: string, headers: [string, string][], upload: Readable | undefined, response: StreamResponse): Stream {
    const id = device.nextStreamId
    device.nextStreamId = id === 0xFFFFFFFF ? 1 : id + 1
    const stream: Stream = { id, device, upload, response, responded: false, responseEnded: false, uploadFinished: false,
      requestEnded: false, uncredited: 0, written: 0, credited: 0, blocked: false, done: false }
    device.retired.delete(id)
    device.streams.set(id, stream)
    this.send(device, { type: 'req', id, method, path, headers: relayEndToEndHeaders(headers), body: upload !== undefined })
    if (upload) {
      upload.on('data', (chunk: Buffer) => { if (!stream.done) this.sendChunk(stream, chunk) })
      upload.on('end', () => { stream.uploadFinished = true; if (!stream.held) this.endRequest(stream) })
    } else this.endRequest(stream)
    return stream
  }

  private sendChunk(stream: Stream, chunk: Buffer): void {
    let offset = 0
    while (offset < chunk.length && !stream.done) {
      const room = RELAY_STREAM_WINDOW_BYTES - stream.uncredited
      if (room === 0) { stream.held = chunk.subarray(offset); stream.upload?.pause(); return }
      const size = Math.min(room, RELAY_CHUNK_BYTES, chunk.length - offset)
      stream.uncredited += size
      this.sendData(stream.device, stream.id, chunk.subarray(offset, offset + size))
      offset += size
    }
  }

  /** Credit arrived: send what was held, then finish the request or let the browser send again. */
  private onCredit(stream: Stream | undefined, bytes: number): void {
    if (!stream || stream.done) return
    stream.uncredited = Math.max(0, stream.uncredited - bytes)
    if (!stream.held) return
    const held = stream.held
    stream.held = undefined
    this.sendChunk(stream, held)
    if (stream.done || stream.held) return
    if (stream.uploadFinished) this.endRequest(stream)
    else stream.upload?.resume()
  }

  /** The request body is over. The stream is forgotten once the response is over too. */
  private endRequest(stream: Stream): void {
    if (stream.done || stream.requestEnded) return
    stream.requestEnded = true
    this.send(stream.device, { type: 'end', id: stream.id })
    this.retire(stream)
  }

  private retire(stream: Stream): void { if (stream.requestEnded && stream.responseEnded) this.drop(stream) }

  private drop(stream: Stream): void {
    stream.done = true
    stream.device.streams.delete(stream.id)
    rememberRetiredStream(stream.device.retired, stream.id)
    stream.onDrop?.()
  }

  private cancel(stream: Stream): void {
    if (stream.done) return
    this.send(stream.device, { type: 'abort', id: stream.id, reason: 'client_closed' })
    this.drop(stream)
  }

  private failStream(stream: Stream, error: StreamFailure): void {
    stream.response.fail(error, stream.responded)
    this.drop(stream)
  }

  // ─── Device frames ─────────────────────────────────────────────────

  private send(device: Device, frame: MeshFrame): void {
    if (device.socket.readyState === WebSocket.OPEN) device.socket.send(encodeRelayFrame(frame))
  }

  private sendData(device: Device, id: number, chunk: Uint8Array): void {
    if (device.socket.readyState === WebSocket.OPEN) device.socket.send(encodeRelayData(id, chunk), { binary: true })
  }

  /** Protocol v2: the devices this service knows about, in frames of at most 256 entries. */
  private sendDirectory(device: Device, nodes: readonly MeshDirectoryEntry[]): void {
    if (device.socket.readyState !== WebSocket.OPEN) return
    for (let offset = 0; offset < nodes.length; offset += MESH_MAX_DIRECTORY_ENTRIES) {
      device.socket.send(encodeRelayFrame({ type: 'dir', nodes: nodes.slice(offset, offset + MESH_MAX_DIRECTORY_ENTRIES) as MeshDirectoryEntry[] }))
    }
  }

  private onMessage(device: Device, data: Buffer, binary: boolean): void {
    device.lastSeen = Date.now()
    if (binary) { this.onResponseChunk(device, data); return }
    const frame = this.parse(data.toString())
    if (!frame) { this.protocolError(device); return }
    switch (frame.type) {
      case 'res': this.onResponse(device, frame.id, frame.status, frame.headers); break
      case 'end': this.onResponseEnd(device, frame.id); break
      case 'dir': this.options.onDirectory?.(device.peer!, frame.nodes); break
      case 'abort': {
        const stream = device.streams.get(frame.id)
        if (stream && !stream.done) this.failStream(stream, 'upstream_failed')
        break
      }
      case 'credit': this.onCredit(device.streams.get(frame.id), frame.bytes); break
      case 'ping': this.send(device, { type: 'pong', at: frame.at }); break
      case 'pong': break
      // A device never sends `req`.
      default: this.protocolError(device)
    }
  }

  /** Write the device's status and headers at once, so a stream's first event is not held back. */
  private onResponse(device: Device, id: number, status: number, headers: [string, string][]): void {
    const stream = device.streams.get(id)
    if (!stream && device.retired.has(id)) return
    if (!stream || stream.done || stream.responded) { this.protocolError(device, id); return }
    try { stream.response.head(status, relayEndToEndHeaders(headers)) } catch { this.failStream(stream, 'upstream_failed'); return }
    stream.responded = true
  }

  private onResponseChunk(device: Device, data: Buffer): void {
    const frame = decodeRelayData(data)
    if (!frame) { this.protocolError(device); return }
    const stream = device.streams.get(frame.id)
    if (!stream && device.retired.has(frame.id)) return
    if (!stream || stream.done || !stream.responded || stream.responseEnded) { this.protocolError(device, frame.id); return }
    stream.written += frame.chunk.byteLength
    stream.blocked = !stream.response.write(frame.chunk)
    this.credit(stream)
  }

  /** Return response bytes to the device once the browser socket took them, in blocks of at least 64 KiB. */
  private credit(stream: Stream): void {
    if (stream.done) return
    const consumed = stream.written - stream.credited
    if (stream.blocked || consumed < RELAY_CREDIT_BYTES) return
    stream.credited += consumed
    this.send(stream.device, { type: 'credit', id: stream.id, bytes: consumed })
  }

  private onResponseEnd(device: Device, id: number): void {
    const stream = device.streams.get(id)
    if (!stream || stream.done) return
    if (!stream.responded) { this.protocolError(device, id); return }
    stream.responseEnded = true
    stream.response.end()
    this.retire(stream)
  }

  /** Count a malformed frame. The stream it named is aborted on both sides; ten errors close the connection. */
  private protocolError(device: Device, id?: number): void {
    if (id !== undefined) {
      this.send(device, { type: 'abort', id, reason: 'protocol_error' })
      const stream = device.streams.get(id)
      if (stream && !stream.done) this.failStream(stream, 'upstream_failed')
    }
    device.protocolErrors += 1
    if (device.protocolErrors < RELAY_PROTOCOL_ERROR_LIMIT || device.offline) return
    this.log('offline', `device offline ${device.label} reason=protocol_error`)
    this.disconnect(device, RELAY_CLOSE_PROTOCOL_ERROR)
  }

  /** Take a device offline: its pending requests fail, it goes offline and its connection closes with `code`. */
  private disconnect(device: Device, code?: number): void {
    if (device.offline) return
    device.offline = true
    for (const stream of device.streams.values()) this.failStream(stream, 'node_disconnected')
    device.streams.clear()
    if (this.devices.get(device.key) === device) this.devices.delete(device.key)
    for (const listener of device.listeners.splice(0)) listener()
    if (device.socket.readyState !== WebSocket.OPEN) return
    if (code === undefined) device.socket.terminate()
    else device.socket.close(code)
  }

  /** A device passed the handshake: it is online now, and an older connection of the same device yields. */
  private register(socket: WebSocket, identity: MeshHubIdentity): MeshPeer {
    const device: Device = { key: identity.key, label: identity.label, socket, lastSeen: Date.now(), protocolErrors: 0, nextStreamId: 1, streams: new Map(),
      retired: new Set(), offline: false, listeners: [] }
    const previous = this.devices.get(device.key)
    this.devices.set(device.key, device)
    this.log('online', `device online ${device.label}${identity.version === undefined ? '' : ` version=${JSON.stringify(identity.version)}`}`)
    socket.on('message', (data, binary) => this.onMessage(device, data as Buffer, binary))
    // An error is always followed by `close`, which takes the device offline.
    socket.on('error', () => {})
    socket.on('close', () => {
      if (device.offline) return
      this.log('offline', `device offline ${device.label} reason=closed`)
      this.disconnect(device)
    })
    if (previous) {
      this.log('replaced', `device replaced ${device.label}`)
      this.disconnect(previous, RELAY_CLOSE_REPLACED)
    }
    const peer: MeshPeer = {
      key: device.key,
      sendDirectory: nodes => this.sendDirectory(device, nodes),
      onDisconnect: listener => { if (device.offline) listener(); else device.listeners.push(listener) },
    }
    device.peer = peer
    return peer
  }

  private beat(): void {
    const now = Date.now()
    for (const device of this.devices.values()) {
      if (now - device.lastSeen >= RELAY_IDLE_TIMEOUT_MS) {
        this.log('offline', `device offline ${device.label} reason=idle`)
        this.disconnect(device)
      } else if (device.socket.readyState === WebSocket.OPEN) device.socket.send(encodeRelayFrame({ type: 'ping', at: now }))
    }
  }

  private log(event: MeshHubEvent, line: string): void {
    this.options.log?.(event, line)
  }
}
