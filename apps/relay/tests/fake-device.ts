// The device end of the relay tunnel, played by a test: one WebSocket connection and the frames
// the relay sent. A test scripts what the device answers.
import { WebSocket } from 'ws'
import {
  RELAY_CHUNK_BYTES, RELAY_CONNECT_PATH, RELAY_PROTOCOL_VERSION, RELAY_STREAM_WINDOW_BYTES,
  decodeRelayData, encodeRelayData, encodeRelayFrame, parseRelayFrame, type RelayFrame, type RelayRequestFrame,
} from '@wrenyard/protocol/relay'

type FrameOf<K extends RelayFrame['type']> = Extract<RelayFrame, { type: K }>
export type DeviceHeaders = Record<string, string | string[]>

/** The relay answered the connection attempt with an HTTP status instead of the WebSocket handshake. */
export class Refused extends Error {
  constructor(readonly status: number) { super(`The relay refused the connection with ${status}.`) }
}

const pairs = (headers: DeviceHeaders): [string, string][] =>
  Object.entries(headers).flatMap(([name, value]) => typeof value === 'string' ? [[name, value] as [string, string]] : value.map(item => [name, item] as [string, string]))

export class FakeDevice {
  /** The text frames the relay sent so far, in arrival order. */
  readonly frames: RelayFrame[] = []
  /** Request body chunks the relay sent, per stream id. */
  readonly bodies = new Map<number, Buffer[]>()
  /** Response body bytes the relay returned as credit so far, per stream id. */
  readonly credited = new Map<number, number>()
  /** Return credit for every body chunk as soon as it arrives, like a device whose local request takes its body without backpressure. */
  autoCredit = false
  /** The close code that ended the connection. */
  readonly closed: Promise<number>
  private conditions: { holds: () => boolean; resolve: () => void }[] = []
  private constructor(readonly socket: WebSocket) {
    this.closed = new Promise(resolve => { socket.once('close', code => { resolve(code) }) })
    socket.on('message', (data, binary) => {
      if (binary) {
        const frame = decodeRelayData(data as Buffer)!
        this.bodies.set(frame.id, [...this.bodies.get(frame.id) ?? [], Buffer.from(frame.chunk)])
        if (this.autoCredit) this.send({ type: 'credit', id: frame.id, bytes: frame.chunk.byteLength })
      } else {
        const frame = parseRelayFrame(data.toString())!
        if (frame.type === 'credit') this.credited.set(frame.id, (this.credited.get(frame.id) ?? 0) + frame.bytes)
        this.frames.push(frame)
      }
      this.conditions = this.conditions.filter((condition) => {
        const held = !condition.holds()
        if (!held) condition.resolve()
        return held
      })
    })
  }

  /** Connect the way a daemon does; `path` and `announced` replace the request target and the raw name header. */
  static connect(url: string, token: string, name: string, options: { path?: string; announced?: string } = {}): Promise<FakeDevice> {
    const target = options.path ?? `${RELAY_CONNECT_PATH}?v=${RELAY_PROTOCOL_VERSION}`
    const socket = new WebSocket(`${url}${target}`, { headers: {
      Authorization: `Bearer ${token}`, 'X-Wrenyard-Node': options.announced ?? encodeURIComponent(name), 'X-Wrenyard-Version': '2.0.0',
    } })
    return new Promise((resolve, reject) => {
      socket.once('open', () => { resolve(new FakeDevice(socket)) })
      socket.once('unexpected-response', (_request, response) => { reject(new Refused(response.statusCode!)) })
      socket.once('error', reject)
    })
  }

  send(frame: RelayFrame) { this.socket.send(encodeRelayFrame(frame)) }
  sendChunk(id: number, chunk: Buffer) { this.socket.send(encodeRelayData(id, chunk), { binary: true }) }
  /** The start of the device's answer, written at once. */
  sendHeaders(id: number, status: number, headers: DeviceHeaders) {
    this.send({ type: 'res', id, status, headers: pairs(headers) })
  }
  /** A complete answer with a short body: headers, the body and `end`, without waiting for credit. */
  respond(id: number, status: number, headers: DeviceHeaders, body = Buffer.alloc(0)) {
    this.sendHeaders(id, status, headers)
    if (body.length) this.sendChunk(id, body)
    this.send({ type: 'end', id })
  }
  /** A long response body, sent the way a device sends: chunks of at most 64 KiB and never more than one window without credit. */
  async sendBody(id: number, bytes: Buffer): Promise<void> {
    const room = RELAY_STREAM_WINDOW_BYTES - RELAY_CHUNK_BYTES
    for (let offset = 0; offset < bytes.length; offset += RELAY_CHUNK_BYTES) {
      const uncredited = () => offset - (this.credited.get(id) ?? 0)
      if (uncredited() > room) await this.until(() => uncredited() <= room)
      this.sendChunk(id, bytes.subarray(offset, offset + RELAY_CHUNK_BYTES))
    }
  }

  /** Resolves when `holds` is true, now or after the next frame or chunk arrives. */
  until(holds: () => boolean): Promise<void> {
    if (holds()) return Promise.resolve()
    return new Promise(resolve => { this.conditions.push({ holds, resolve }) })
  }
  /** The first frame of `type` that satisfies `match`, arrived or still to come. */
  waitFor<K extends RelayFrame['type']>(type: K, match: (frame: FrameOf<K>) => boolean = () => true): Promise<FrameOf<K>> {
    return this.until(() => this.frames.some(frame => frame.type === type && match(frame as FrameOf<K>)))
      .then(() => this.frames.find(frame => frame.type === type && match(frame as FrameOf<K>)) as FrameOf<K>)
  }
  requests(): RelayRequestFrame[] { return this.frames.filter((frame): frame is RelayRequestFrame => frame.type === 'req') }
  /** The request body the relay sent for a stream so far. */
  body(id: number): Buffer { return Buffer.concat(this.bodies.get(id) ?? []) }

  async close(): Promise<void> {
    if (this.socket.readyState !== WebSocket.CLOSED) { this.socket.close(); await this.closed }
  }
  /** Lose the connection the way a crashed device does, without a close frame. */
  async crash(): Promise<void> {
    if (this.socket.readyState !== WebSocket.CLOSED) { this.socket.terminate(); await this.closed }
  }
}
