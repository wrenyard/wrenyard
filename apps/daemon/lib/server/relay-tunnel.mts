import { Agent, request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import { WebSocket } from 'ws'
import { rememberRetiredStream } from '@wrenyard/mesh'
import type { MeshDirectoryEntry } from '@wrenyard/protocol/mesh'
import {
  MESH_CONNECT_PATH, MESH_MAX_DIRECTORY_ENTRIES, MESH_PROTOCOL_VERSION,
  RELAY_CHUNK_BYTES, RELAY_CLOSE_GOING_AWAY, RELAY_CLOSE_PROTOCOL_ERROR, RELAY_CLOSE_REPLACED, RELAY_CONNECT_PATH, RELAY_CREDIT_BYTES,
  RELAY_HEARTBEAT_MS, RELAY_IDLE_TIMEOUT_MS, RELAY_MAX_FRAME_BYTES, RELAY_PROTOCOL_ERROR_LIMIT, RELAY_PROTOCOL_VERSION, RELAY_STREAM_WINDOW_BYTES,
  decodeRelayData, encodeRelayData, encodeRelayFrame, parseMeshFrame, parseRelayFrame, relayEndToEndHeaders,
  type MeshFrame, type RelayAbortReason, type RelayFrame, type RelayRequestFrame,
} from '@wrenyard/protocol/relay'
import type { NodeRegistryConfig } from '../config/types.mts'

/** Delay before the first retry of a lost connection; every further retry waits twice as long, up to the ceiling. */
export const RELAY_RECONNECT_MIN_MS = 1_000
/** Longest wait between two retries; a refused credential is retried at this interval from the start. */
export const RELAY_RECONNECT_MAX_MS = 60_000
/** Up and down from the computed delay, so devices that lost the relay at once do not return at once either. */
export const RELAY_RECONNECT_JITTER = 0.2
/** A connection that stayed up this long makes the next retry start over from the shortest delay. */
export const RELAY_STABLE_CONNECTION_MS = 60_000
/** How long `close` waits for the relay to echo the close frame before the socket is dropped. */
const RELAY_CLOSE_TIMEOUT_MS = 2_000
/** The HTTP status that answers an upgrade with a wrong credential. */
export const RELAY_REFUSED_STATUS = 401

export type RelayTunnelLog = (level: 'info' | 'warn', message: string) => void

export interface RelayTunnelOptions {
  /** The relay origin, `nodes.relay.url`. A request to the local web service carries its host. */
  url: string
  /** The shared device credential, `nodes.relay.token`. It goes to the relay and nowhere else. */
  token: string
  /** The port of this device's web service on 127.0.0.1. */
  port: number
  /** The suite version the relay logs for this device. */
  version: string
  /** The device name to announce; it is read again for every connection. */
  envName: () => string
  /** Receives connection events. It never sees the credential, identity tokens or request content. */
  log: RelayTunnelLog
  /** Overrides where the relay is reached, while `url` keeps naming it. Only a test that runs the relay on a loopback port sets it. */
  connectTo?: string
  /**
   * The node mesh (protocol v2) on the same client: the connection goes to the gateway's `/_mesh/connect`,
   * the device announces `mesh.nodeId` instead of `envName`, a local request carries `mesh.host`, and
   * directory frames pass both ways. Absent for the relay's v1, whose rules above apply as they are.
   */
  mesh?: RelayTunnelMeshOptions
}

/** What differs for the connection to a gateway of the node mesh. */
export interface RelayTunnelMeshOptions {
  /** The identity this device announces as `X-Wrenyard-Node`; it is the gateway's key for this device. */
  nodeId: string
  /** The Host the local web service sees for a forwarded request: the reserved name, so this device needs no gateway domain. */
  host: string
  /** The connection is open. The owner sends the directory now. */
  onOpen: () => void
  /** The gateway sent the devices it knows about. */
  onDirectory: (nodes: MeshDirectoryEntry[]) => void
  /**
   * The connection ended and the owner decides what follows: this client never reconnects on its own. `stable` says the
   * connection stayed up long enough for a backoff to start over, `refused` is the HTTP status of a refused upgrade,
   * `silent` that the gateway stopped answering the heartbeat.
   */
  onDisconnect: (close: { code: number; refused?: number; stable: boolean; silent: boolean }) => void
}

export interface RelayTunnel {
  /** Closes the connection with 1001, aborts every local request and stops reconnecting. Resolves once the connection is gone. */
  close(): Promise<void>
  /** Protocol v2 only: sends the devices this device knows about, in frames of at most 256 entries. */
  sendDirectory(nodes: readonly MeshDirectoryEntry[]): void
}

/** One request the relay forwarded on its way to the local web service, and the answer on its way back. */
interface Exchange {
  id: number
  /** The request to the local web service; absent once the exchange is over or was refused without one. */
  local?: ClientRequest
  /** The local answer; it is paused while more than one window of it is uncredited. */
  answer?: IncomingMessage
  /** The request body is absent, complete or aborted. */
  requestEnded: boolean
  /** The answer is over and `end` or `abort` was sent. */
  responseEnded: boolean
  /** Request body bytes handed to the local socket and not yet returned to the relay as credit. */
  consumed: number
  /** Answer bytes sent to the relay that it has not credited yet. */
  uncredited: number
}

/**
 * The outbound tunnel to the relay: one WebSocket connection, kept up by heartbeats and reconnects,
 * over which every request the relay forwards is handed to the local web service and its answer is
 * streamed back. The relay is not trusted: the Host of a local request is the relay's own address
 * from the local config, never one the relay sent, and a path outside the device API is refused here.
 *
 * The same client connects a device to a gateway of the node mesh (`mesh`): the connection then goes
 * to the gateway's `/_mesh/connect`, the device announces its nodeId, a local request carries the
 * reserved Host, directory frames pass both ways, and the owner of the client decides about reconnects.
 */
class RelayTunnelClient implements RelayTunnel {
  /** The host the local web service sees for every forwarded request. */
  private readonly host: string
  /** Keeps local connections open for the requests that follow. */
  private readonly agent = new Agent({ keepAlive: true })
  private socket?: WebSocket
  private readonly exchanges = new Map<number, Exchange>()
  private readonly retired = new Set<number>()
  private reconnect?: NodeJS.Timeout
  private heartbeat?: NodeJS.Timeout
  /** Retries since the last connection that stayed up. */
  private attempts = 0
  /** Clock reading of the last `open`, or 0 while a connection is not open. */
  private openedAt = 0
  /** Clock reading of the last frame the relay sent. */
  private lastSeen = 0
  private protocolErrors = 0
  /** The HTTP status the relay or gateway answered instead of the upgrade, kept until the connection reports that it closed. */
  private refused?: number
  /** Whether the heartbeat found the other end silent; it belongs to the disconnect that follows. */
  private silent = false
  /** A refused credential is logged once per streak, not once per retry. */
  private refusalLogged = false
  /** Set by `close`: nothing connects after it. */
  private stopped = false

  constructor(private readonly options: RelayTunnelOptions) {
    this.host = options.mesh?.host ?? new URL(options.url).host
  }

  start(): void { this.connect() }

  sendDirectory(nodes: readonly MeshDirectoryEntry[]): void {
    const socket = this.socket
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    for (let offset = 0; offset < nodes.length; offset += MESH_MAX_DIRECTORY_ENTRIES) {
      socket.send(encodeRelayFrame({ type: 'dir', nodes: nodes.slice(offset, offset + MESH_MAX_DIRECTORY_ENTRIES) as MeshDirectoryEntry[] }))
    }
  }

  async close(): Promise<void> {
    this.stopped = true
    clearTimeout(this.reconnect)
    clearInterval(this.heartbeat)
    this.forgetExchanges()
    this.agent.destroy()
    const socket = this.socket
    this.socket = undefined
    if (!socket || socket.readyState === WebSocket.CLOSED) return
    let giveUp: NodeJS.Timeout | undefined
    const gone = new Promise<void>(resolve => { socket.once('close', () => { resolve() }) })
    socket.close(RELAY_CLOSE_GOING_AWAY)
    // A relay that does not echo the close frame is not waited for beyond this.
    await Promise.race([gone, new Promise<void>(resolve => { giveUp = setTimeout(resolve, RELAY_CLOSE_TIMEOUT_MS) })])
    clearTimeout(giveUp)
    socket.terminate()
  }

  // ─── Connection ────────────────────────────────────────────────────

  private connect(): void {
    if (this.stopped) return
    this.openedAt = 0
    this.refused = undefined
    const mesh = this.options.mesh
    // The relay or gateway is named by `url`; only where it is reached may differ.
    const target = `${this.options.connectTo ?? this.options.url}${mesh ? MESH_CONNECT_PATH : RELAY_CONNECT_PATH}?v=${mesh ? MESH_PROTOCOL_VERSION : RELAY_PROTOCOL_VERSION}`
    let socket: WebSocket
    try {
      // The device name is read for every connection: a daemon that changed it announces the new one when it returns.
      const name = mesh?.nodeId ?? this.options.envName()
      socket = new WebSocket(target, {
        headers: { Authorization: `Bearer ${this.options.token}`, 'X-Wrenyard-Node': encodeURIComponent(name), 'X-Wrenyard-Version': this.options.version },
        perMessageDeflate: false, maxPayload: RELAY_MAX_FRAME_BYTES,
      })
      this.socket = socket
      socket.on('open', () => this.onOpen(socket, name))
      socket.on('message', (data, binary) => this.onMessage(data as Buffer, binary))
      // The relay answers a wrong path, protocol version or credential with an HTTP status instead of the upgrade.
      socket.on('unexpected-response', (_request, response) => { this.refused = response.statusCode; socket.terminate() })
      // An error is always followed by `close`, which decides what happens next.
      socket.on('error', () => {})
      socket.on('close', code => this.onClose(socket, code))
    } catch (error) {
      // No connection was made, so no `close` follows to schedule the next try: it is scheduled here.
      const reason = error instanceof Error ? error.message : String(error)
      if (mesh) { mesh.onDisconnect({ code: 1006, stable: false, silent: false }); return }
      const delay = this.nextDelay()
      this.options.log('warn', `relay tunnel: could not connect (${reason}); retrying in ${seconds(delay)}`)
      this.retryIn(delay)
    }
  }

  private onOpen(socket: WebSocket, name: string): void {
    this.openedAt = this.lastSeen = Date.now()
    this.protocolErrors = 0
    this.refusalLogged = false
    this.silent = false
    const mesh = this.options.mesh
    if (mesh) { mesh.onOpen(); } else this.options.log('info', `relay tunnel: connected to ${this.options.url} as "${name}"`)
    clearInterval(this.heartbeat)
    // Every 20 seconds the relay gets a ping; a relay silent for 60 seconds counts as gone and the connection is dropped.
    this.heartbeat = setInterval(() => {
      if (Date.now() - this.lastSeen >= RELAY_IDLE_TIMEOUT_MS) {
        // The other end is gone: the connection is dropped, and `close` decides what follows.
        this.silent = true
        if (!this.options.mesh) this.options.log('warn', 'relay tunnel: the relay fell silent; reconnecting')
        socket.terminate()
        return
      }
      this.send({ type: 'ping', at: Date.now() })
    }, RELAY_HEARTBEAT_MS)
  }

  private onClose(socket: WebSocket, code: number): void {
    if (this.socket !== socket) return
    this.socket = undefined
    clearInterval(this.heartbeat)
    // The relay fails the requests of a lost connection on its own; the local side of each ends here, which
    // releases the event subscriptions and file reads the web service held for them.
    this.forgetExchanges()
    if (this.stopped) return
    const mesh = this.options.mesh
    if (mesh) {
      mesh.onDisconnect({ code, ...(this.refused !== undefined && { refused: this.refused }), stable: this.openedAt !== 0 && Date.now() - this.openedAt >= RELAY_STABLE_CONNECTION_MS,
        silent: this.silent })
      this.refused = undefined
      return
    }
    if (code === RELAY_CLOSE_REPLACED) {
      // Another process announced this device name and owns it from now on. Connecting again would only take
      // the name back, and the two would keep replacing each other: this process stays off the relay until it restarts.
      this.options.log('warn', 'relay tunnel: another connection took over this device name; this process stays off the relay until it restarts')
      return
    }
    this.scheduleReconnect(code)
  }

  /** Waits `delay`, up and down by the jitter, and connects again. */
  private retryIn(delay: number): void {
    const wait = Math.round(delay * (1 + (Math.random() * 2 - 1) * RELAY_RECONNECT_JITTER))
    this.reconnect = setTimeout(() => { this.reconnect = undefined; this.connect() }, wait)
  }

  /** The wait before the next try: twice the last one, up to the ceiling, and the shortest one again after a connection stayed up. */
  private nextDelay(): number {
    const stable = this.openedAt !== 0 && Date.now() - this.openedAt >= RELAY_STABLE_CONNECTION_MS
    this.attempts = stable ? 1 : this.attempts + 1
    return Math.min(RELAY_RECONNECT_MIN_MS * 2 ** (this.attempts - 1), RELAY_RECONNECT_MAX_MS)
  }

  private scheduleReconnect(code: number): void {
    const refused = this.refused
    this.refused = undefined
    if (refused === RELAY_REFUSED_STATUS) {
      // The credential differs on one side. It is fixed by a change on the relay or in the config, not by trying often:
      // it is retried every minute until then, and one warning covers a whole streak of refusals.
      if (!this.refusalLogged) this.options.log('warn', 'relay tunnel: the relay refused the credential; retrying every 60 seconds')
      this.refusalLogged = true
      this.retryIn(RELAY_RECONNECT_MAX_MS)
      return
    }
    const http = refused === undefined ? '' : `, HTTP ${refused}`
    const delay = this.nextDelay()
    this.options.log('warn', `relay tunnel: connection lost (code ${code}${http}); reconnecting in ${seconds(delay)}`)
    this.retryIn(delay)
  }

  private send(frame: RelayFrame): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(encodeRelayFrame(frame))
  }

  private sendChunk(id: number, chunk: Uint8Array): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(encodeRelayData(id, chunk), { binary: true })
  }

  // ─── Requests from the relay ───────────────────────────────────────

  private onMessage(data: Buffer, binary: boolean): void {
    this.lastSeen = Date.now()
    if (binary) { this.onRequestData(decodeRelayData(data)); return }
    const mesh = this.options.mesh
    const frame = mesh ? parseMeshFrame(data.toString()) : parseRelayFrame(data.toString())
    if (!frame) { this.protocolError(); return }
    switch (frame.type) {
      case 'req': this.startExchange(frame); break
      case 'dir': mesh?.onDirectory(frame.nodes); break
      case 'end': this.onRequestEnd(frame.id); break
      case 'abort': this.onAbort(frame.id); break
      case 'credit': this.onCredit(frame.id, frame.bytes); break
      case 'ping': this.send({ type: 'pong', at: frame.at }); break
      case 'pong': break
      // Only a relay starts requests, so a response frame from it is not part of the protocol.
      default: this.protocolError()
    }
  }

  private startExchange(frame: RelayRequestFrame): void {
    if (this.exchanges.has(frame.id)) { this.protocolError(frame.id); return }
    const exchange: Exchange = { id: frame.id, requestEnded: !frame.body, responseEnded: false, consumed: 0, uncredited: 0 }
    this.retired.delete(frame.id)
    this.exchanges.set(frame.id, exchange)
    // The relay is not trusted to choose the path: nothing outside the device API reaches the web service.
    if (!frame.path.startsWith('/api/')) { this.send({ type: 'res', id: exchange.id, status: 404, headers: [] }); this.finishExchange(exchange); return }
    let local: ClientRequest
    try {
      local = httpRequest({ host: '127.0.0.1', port: this.options.port, method: frame.method, path: frame.path, agent: this.agent,
        headers: { host: this.host, ...headerRecord(frame.headers) } })
    } catch { this.finishExchange(exchange, 'protocol_error'); return }
    exchange.local = local
    local.on('response', answer => this.onAnswer(exchange, answer))
    // The web service did not answer at all: it is not listening, or it went away before the answer arrived.
    local.on('error', () => this.finishExchange(exchange, exchange.answer ? 'upstream_failed' : 'local_unavailable'))
    if (exchange.requestEnded) local.end()
  }

  private onAnswer(exchange: Exchange, answer: IncomingMessage): void {
    exchange.answer = answer
    const status = answer.statusCode ?? 0
    if (status < 200) { this.finishExchange(exchange, 'local_unavailable'); return }
    this.send({ type: 'res', id: exchange.id, status, headers: relayEndToEndHeaders(headerPairs(answer.rawHeaders)) })
    answer.on('data', (chunk: Buffer) => this.sendAnswer(exchange, chunk))
    // The answer broke after it began: the web service dropped a slow stream or failed while streaming a file.
    answer.on('aborted', () => this.finishExchange(exchange, 'upstream_failed'))
    answer.on('error', () => this.finishExchange(exchange, 'upstream_failed'))
    answer.on('end', () => this.finishExchange(exchange))
  }

  private sendAnswer(exchange: Exchange, chunk: Buffer): void {
    for (let offset = 0; offset < chunk.length; offset += RELAY_CHUNK_BYTES) this.sendChunk(exchange.id, chunk.subarray(offset, offset + RELAY_CHUNK_BYTES))
    exchange.uncredited += chunk.length
    // One window of the answer may be uncredited. Past it the local answer waits, so a slow browser never
    // piles up a whole file on this device.
    if (exchange.uncredited >= RELAY_STREAM_WINDOW_BYTES) exchange.answer?.pause()
  }

  private onCredit(id: number, bytes: number): void {
    const exchange = this.exchanges.get(id)
    // Credit that arrives after the answer ended has nothing to release.
    if (!exchange) return
    exchange.uncredited = Math.max(0, exchange.uncredited - bytes)
    if (exchange.uncredited < RELAY_STREAM_WINDOW_BYTES && exchange.answer?.isPaused()) exchange.answer.resume()
  }

  private onRequestData(frame: { id: number; chunk: Uint8Array } | undefined): void {
    if (!frame) { this.protocolError(); return }
    const exchange = this.exchanges.get(frame.id)
    if (!exchange && this.retired.has(frame.id)) return
    if (!exchange || exchange.requestEnded) { this.protocolError(frame.id); return }
    // Once the answer is over the request body has nowhere to go. It is still counted, so the relay lets the
    // browser finish sending it and the stream completes on both sides.
    if (exchange.responseEnded) { this.credit(exchange, frame.chunk.byteLength); return }
    exchange.local?.write(frame.chunk, () => this.credit(exchange, frame.chunk.byteLength))
  }

  /** Request body bytes handed to the local socket; every 64 KiB of them go back to the relay as credit. */
  private credit(exchange: Exchange, bytes: number): void {
    exchange.consumed += bytes
    if (exchange.consumed < RELAY_CREDIT_BYTES) return
    this.send({ type: 'credit', id: exchange.id, bytes: exchange.consumed })
    exchange.consumed = 0
  }

  private onRequestEnd(id: number): void {
    const exchange = this.exchanges.get(id)
    if (!exchange && this.retired.has(id)) return
    if (!exchange) { this.protocolError(id); return }
    exchange.requestEnded = true
    exchange.local?.end()
    this.retire(exchange)
  }

  /** The relay cancelled the exchange, because the browser went away. The local request ends now. */
  private onAbort(id: number): void {
    const exchange = this.exchanges.get(id)
    if (!exchange) return
    exchange.requestEnded = true
    // The relay forgot this stream with its abort, so nothing more may be sent for it: not even the failure
    // that ending the local request would otherwise report.
    exchange.responseEnded = true
    this.release(exchange)
    this.retire(exchange)
  }

  /** The answer is over: tell the relay with `end`, or with `abort` and its `reason` when it failed. */
  private finishExchange(exchange: Exchange, reason?: RelayAbortReason): void {
    if (exchange.responseEnded) return
    exchange.responseEnded = true
    if (reason !== undefined) exchange.requestEnded = true
    this.send(reason === undefined ? { type: 'end', id: exchange.id } : { type: 'abort', id: exchange.id, reason })
    this.release(exchange)
    this.retire(exchange)
  }

  /** Ends the local side of an exchange, which releases what the web service held for it. */
  private release(exchange: Exchange): void {
    exchange.answer?.destroy()
    exchange.local?.destroy()
    exchange.answer = undefined
    exchange.local = undefined
  }

  /** A stream is over only once its request ended and its answer ended. */
  private retire(exchange: Exchange): void {
    if (!exchange.requestEnded || !exchange.responseEnded) return
    this.exchanges.delete(exchange.id)
    rememberRetiredStream(this.retired, exchange.id)
  }

  private forgetExchanges(): void {
    for (const exchange of this.exchanges.values()) {
      // A late local error must not retire this ID on the next connection.
      exchange.responseEnded = true
      this.release(exchange)
    }
    this.exchanges.clear()
    this.retired.clear()
  }

  /** A frame that is not part of the protocol is ignored; the stream it named is aborted and ten of them end the connection. */
  private protocolError(id?: number): void {
    if (id !== undefined) this.send({ type: 'abort', id, reason: 'protocol_error' })
    this.protocolErrors += 1
    if (this.protocolErrors < RELAY_PROTOCOL_ERROR_LIMIT || !this.socket) return
    if (!this.options.mesh) this.options.log('warn', 'relay tunnel: the relay sent too many malformed frames; reconnecting')
    this.socket.close(RELAY_CLOSE_PROTOCOL_ERROR)
  }
}

/** Connects to the relay now and keeps the connection up until `close`. */
export function startRelayTunnel(options: RelayTunnelOptions): RelayTunnel {
  const tunnel = new RelayTunnelClient(options)
  tunnel.start()
  return tunnel
}

/**
 * The tunnel a daemon needs for its registry once its web service listens, or undefined while the relay is off.
 * A device whose web service is not listening, or whose tunnel cannot open, stays off the relay and keeps serving locally.
 */
export function relayTunnelFor(registry: NodeRegistryConfig | undefined, web: { port: number | null },
  deps: Omit<RelayTunnelOptions, 'url' | 'token' | 'port'>): RelayTunnel | undefined {
  const relay = registry?.relay
  if (!relay?.enabled) return undefined
  if (web.port === null) {
    deps.log('warn', 'relay tunnel: the web service is not listening; this device stays off the relay')
    return undefined
  }
  try { return startRelayTunnel({ ...deps, url: relay.url, token: relay.token, port: web.port }) }
  catch (error) {
    deps.log('warn', `relay tunnel: could not open (${error instanceof Error ? error.message : String(error)}); this device stays off the relay`)
    return undefined
  }
}

/** A wait in seconds, as the log names it. */
function seconds(ms: number): string {
  return `${Math.round(ms / 100) / 10}s`
}

function headerPairs(rawHeaders: readonly string[]): [string, string][] {
  const pairs: [string, string][] = []
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) pairs.push([rawHeaders[index]!, rawHeaders[index + 1]!])
  return pairs
}

/** The end-to-end headers of a forwarded request as `http.request` takes them: a repeated name becomes one array. */
function headerRecord(pairs: [string, string][]): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {}
  for (const [name, value] of relayEndToEndHeaders(pairs)) {
    const existing = headers[name]
    headers[name] = existing === undefined ? value : typeof existing === 'string' ? [existing, value] : [...existing, value]
  }
  return headers
}
