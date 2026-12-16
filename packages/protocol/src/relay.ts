/**
 * HTTP-over-WSS tunnel frames (protocol v1), shared by the relay and the outbound tunnel client of a daemon.
 *
 * One WebSocket connection carries many HTTP exchanges, each a "stream" with an id the relay assigns.
 * A text frame is one JSON message. A binary frame is a 4-byte big-endian stream id followed by one
 * chunk of a message body: request chunks travel relay → daemon, response chunks daemon → relay.
 *
 * This module describes and checks wire data only; it never opens a connection or moves a byte.
 *
 * Protocol v2, the node mesh, adds one text frame to these: the `dir` frame that carries a directory
 * of devices. `parseRelayFrame` stays the v1 parser and counts that frame as unknown; `parseMeshFrame`
 * accepts it.
 */

import type { MeshDirectoryEntry } from './mesh.ts'

import { parseMeshDirectoryEntry } from './mesh.ts'

export const RELAY_PROTOCOL_VERSION = 1
/** The WebSocket path a daemon connects to; the query must carry `v=<protocol version>`. */
export const RELAY_CONNECT_PATH = '/_relay/connect'
/** Shortest shared device credential the relay and a daemon accept. */
export const RELAY_MIN_TOKEN_LENGTH = 32
/** Body bytes a sender may have unacknowledged on one stream before it pauses its data source. */
export const RELAY_STREAM_WINDOW_BYTES = 256 * 1024
/** Longest body chunk carried by one binary frame. */
export const RELAY_CHUNK_BYTES = 64 * 1024
/** Consumed bytes a receiver lets accumulate before it returns them as one `credit` frame. */
export const RELAY_CREDIT_BYTES = 64 * 1024
/** Concurrent streams one connection carries at most. */
export const RELAY_MAX_STREAMS = 256
/** Longest WebSocket message the relay accepts. */
export const RELAY_MAX_FRAME_BYTES = 1024 * 1024
/** Longest decoded device name. */
export const RELAY_MAX_NODE_NAME_LENGTH = 128
/** Interval between two application-level `ping` frames. */
export const RELAY_HEARTBEAT_MS = 20_000
/** Silence longer than this on either side means the connection is dead. */
export const RELAY_IDLE_TIMEOUT_MS = 60_000
/** Protocol version of the node mesh: the frames of v1 and the `dir` frame. */
export const MESH_PROTOCOL_VERSION = 2
/** The WebSocket path a device connects to a gateway with; the query must carry `v=<protocol version>`. */
export const MESH_CONNECT_PATH = '/_mesh/connect'
/** Most devices one `dir` frame lists; a larger directory goes in several frames. */
export const MESH_MAX_DIRECTORY_ENTRIES = 256
/**
 * The Host under which a device hands a request that arrived through a gateway to its own web service.
 * The reserved top-level name makes the device need no gateway domain, and its web service never
 * treats such a request as a loopback one.
 */
export const MESH_REQUEST_HOST = 'mesh.invalid'
/** Protocol errors one connection tolerates before it is closed. */
export const RELAY_PROTOCOL_ERROR_LIMIT = 10
/** Close code of a connection that kept sending malformed frames. */
export const RELAY_CLOSE_PROTOCOL_ERROR = 4000
/** Close code of a connection that a newer connection of the same device replaced. */
export const RELAY_CLOSE_REPLACED = 4001
/** Close code used when either side stops on purpose. */
export const RELAY_CLOSE_GOING_AWAY = 1001

/** Headers that belong to one connection and never cross the tunnel. */
export const RELAY_HOP_BY_HOP_HEADERS: readonly string[] = [
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]

export const RELAY_ABORT_REASONS = ['client_closed', 'upstream_failed', 'local_unavailable', 'protocol_error', 'shutdown'] as const
export type RelayAbortReason = typeof RELAY_ABORT_REASONS[number]

/** Relay → daemon: start an HTTP exchange. `path` is the request target without the device prefix; `body: false` means no request body follows. */
export interface RelayRequestFrame {
  type: 'req'
  id: number
  method: string
  path: string
  headers: [string, string][]
  body: boolean
}
/** Daemon → relay: the status and headers of the local answer, sent as soon as they arrive. */
export interface RelayResponseFrame { type: 'res'; id: number; status: number; headers: [string, string][] }
/**
 * Either way: the body of this direction is complete. A request direction ends with exactly one `end`; a
 * response ends with `end` or `abort`. A stream is over only once both directions ended: a device that already
 * ended its response keeps its stream until the request ends or is aborted, discarding and crediting further chunks.
 */
export interface RelayEndFrame { type: 'end'; id: number }
/** Either way: stop the stream now; the other side fails or drops the exchange it belongs to. */
export interface RelayAbortFrame { type: 'abort'; id: number; reason: RelayAbortReason }
/** Either way: the receiver consumed `bytes` of the sender's body and the sender may send that many more. */
export interface RelayCreditFrame { type: 'credit'; id: number; bytes: number }
/** Either way: application-level heartbeat; a `ping` is answered with a `pong`. */
export interface RelayHeartbeatFrame { type: 'ping' | 'pong'; at: number }
/**
 * Protocol v2 only, either way: devices the sender knows about, each with the age the sender measured.
 * The first frame of a connection carries the whole directory with the sender's own record first, so a
 * device that connected to a bare address learns who answered. Every later frame carries changes only.
 */
export interface RelayDirectoryFrame { type: 'dir'; nodes: MeshDirectoryEntry[] }

export type RelayFrame =
  | RelayRequestFrame | RelayResponseFrame | RelayEndFrame | RelayAbortFrame | RelayCreditFrame | RelayHeartbeatFrame
/** Every text frame of protocol v2. */
export type MeshFrame = RelayFrame | RelayDirectoryFrame

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u
const isStreamId = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 0xFFFFFFFF
const isByteCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 0xFFFFFFFF

function isHeaderPairs(value: unknown): value is [string, string][] {
  if (!Array.isArray(value)) return false
  return value.every(pair => Array.isArray(pair) && pair.length === 2
    && typeof pair[0] === 'string' && TOKEN.test(pair[0]) && typeof pair[1] === 'string' && !/[\r\n\0]/u.test(pair[1]))
}

/**
 * The validated frame carried by one text message of protocol v1, or undefined when the message is not a
 * frame of that protocol: not JSON, of an unknown type (`dir` among them), or with a field of the wrong shape.
 */
export function parseRelayFrame(text: string): RelayFrame | undefined {
  return parseFrame(text, false) as RelayFrame | undefined
}

/** The validated frame carried by one text message of protocol v2: a v1 frame or a `dir` frame; undefined for anything else. */
export function parseMeshFrame(text: string): MeshFrame | undefined {
  return parseFrame(text, true)
}

function parseFrame(text: string, directory: boolean): MeshFrame | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const frame = value as Record<string, unknown>
  switch (frame.type) {
    case 'req':
      if (!isStreamId(frame.id) || typeof frame.method !== 'string' || !TOKEN.test(frame.method) || !isPath(frame.path)
        || !isHeaderPairs(frame.headers) || typeof frame.body !== 'boolean') return undefined
      return { type: 'req', id: frame.id, method: frame.method, path: frame.path, headers: frame.headers.map(([name, value]) => [name, value]), body: frame.body }
    case 'res':
      if (!isStreamId(frame.id) || !Number.isInteger(frame.status) || (frame.status as number) < 200 || (frame.status as number) > 599 || !isHeaderPairs(frame.headers)) return undefined
      return { type: 'res', id: frame.id, status: frame.status as number, headers: frame.headers.map(([name, value]) => [name, value]) }
    case 'end':
      return isStreamId(frame.id) ? { type: 'end', id: frame.id } : undefined
    case 'abort':
      return isStreamId(frame.id) && RELAY_ABORT_REASONS.includes(frame.reason as RelayAbortReason)
        ? { type: 'abort', id: frame.id, reason: frame.reason as RelayAbortReason } : undefined
    case 'credit':
      return isStreamId(frame.id) && isByteCount(frame.bytes) ? { type: 'credit', id: frame.id, bytes: frame.bytes } : undefined
    case 'ping':
    case 'pong':
      return typeof frame.at === 'number' && Number.isFinite(frame.at) ? { type: frame.type, at: frame.at } : undefined
    case 'dir': {
      if (!directory || !Array.isArray(frame.nodes) || frame.nodes.length > MESH_MAX_DIRECTORY_ENTRIES) return undefined
      const nodes = frame.nodes.map(parseMeshDirectoryEntry)
      return nodes.every(entry => entry !== undefined) ? { type: 'dir', nodes: nodes as MeshDirectoryEntry[] } : undefined
    }
    default:
      return undefined
  }
}

/** The text message that carries `frame`. */
export function encodeRelayFrame(frame: MeshFrame): string {
  return JSON.stringify(frame)
}

/** One binary frame: the big-endian stream id followed by a body chunk. */
export function encodeRelayData(id: number, chunk: Uint8Array): Uint8Array {
  const frame = new Uint8Array(4 + chunk.byteLength)
  new DataView(frame.buffer).setUint32(0, id)
  frame.set(chunk, 4)
  return frame
}

/** The stream id and body chunk of a binary frame; undefined when the frame is too short to hold both. */
export function decodeRelayData(frame: Uint8Array): { id: number; chunk: Uint8Array } | undefined {
  if (frame.byteLength < 5) return undefined
  const id = new DataView(frame.buffer, frame.byteOffset, 4).getUint32(0)
  return { id, chunk: frame.subarray(4) }
}

/**
 * The end-to-end headers among `headers`, with lowercase names: hop-by-hop headers, every header the
 * `connection` header names and the `host` are left out. A daemon applies it again to what the relay
 * sends, because the relay is not trusted to have done so.
 */
export function relayEndToEndHeaders(headers: readonly (readonly [string, string])[]): [string, string][] {
  const dropped = new Set<string>(['host', ...RELAY_HOP_BY_HOP_HEADERS])
  for (const [name, value] of headers) {
    if (name.toLowerCase() !== 'connection') continue
    for (const token of value.split(',')) dropped.add(token.trim().toLowerCase())
  }
  return headers.filter(([name]) => !dropped.has(name.toLowerCase())).map(([name, value]) => [name.toLowerCase(), value])
}

function isPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && !/[\s\0]/u.test(value)
}
