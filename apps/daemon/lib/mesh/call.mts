import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { DatabaseConnection } from '../db/connection.mts'
import type { MeshHubReply, MeshHubRequest } from '@wrenyard/mesh'
import { isNodeId } from '@wrenyard/protocol/mesh'
import type { MeshLog } from './directory.mts'

export const MESH_CALL_VERSION_HEADER = 'x-wrenyard-mesh-call-version'
export const MESH_CALL_VERSION = '1'
export const MESH_CALL_MAX_BYTES = 256 * 1024
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 30_000
const MAX_CLOCK_SKEW_MS = 5 * 60_000
const NONCE_LIFETIME_MS = 10 * 60_000
const FROM_HEADER = 'x-wrenyard-mesh-call-from'
const TO_HEADER = 'x-wrenyard-mesh-call-to'
const TIME_HEADER = 'x-wrenyard-mesh-call-time'
const NONCE_HEADER = 'x-wrenyard-mesh-call-nonce'
const SIGNATURE_HEADER = 'x-wrenyard-mesh-call-signature'

interface CallIdentity { from: string; to: string; time: string; nonce: string }
type CallHandler = (params: unknown, caller: { nodeId: string }) => unknown
interface CallOptions {
  nodeId: string
  version: string
  key: Buffer
  noncePath: string
  send: (nodeId: string, request: MeshHubRequest) => Promise<MeshHubReply>
  now?: () => number
  log: MeshLog
}

const errorMessages = {
  node_offline: 'The target device is offline.',
  version_too_old: 'The target device is too old to support authenticated mesh calls.',
  unauthorized: 'The device call was not authenticated.',
  clock_skew: 'The device clocks differ by more than five minutes.',
  replay: 'The device has already received this request.',
  invalid_request: 'The device call is malformed.',
  request_too_large: 'The device call exceeds 256 KiB.',
  response_too_large: 'The device response exceeds 4 MiB.',
  method_not_found: 'The target device does not provide this capability.',
  call_failed: 'The target device could not complete this capability.',
  upstream_failed: 'The connection did not return a valid device response.',
  relay_busy: 'The gateway has no free streams for this device.',
  timeout: 'The device call timed out.',
} as const

type CallError = keyof typeof errorMessages
export type MeshCallResult = { ok: true; result: unknown } | { ok: false; error: CallError; message: string }
export interface MeshCallOptions {
  timeoutMs?: number
  signal?: AbortSignal
}
interface CallResponse { status: number; body: string }

function refusal(status: number, error: CallError): CallResponse {
  return { status, body: JSON.stringify({ error }) }
}

function failure(error: CallError): MeshCallResult {
  return { ok: false, error, message: errorMessages[error] }
}

function signature(key: Buffer, identity: CallIdentity, body: Buffer): Buffer {
  const digest = createHash('sha256').update(body).digest('hex')
  const { from, to, time, nonce } = identity
  return createHmac('sha256', key).update(JSON.stringify([MESH_CALL_VERSION, from, to, time, nonce, digest])).digest()
}

/** Signed calls shared by the LAN and gateway listeners of one device. */
export class MeshCalls {
  private readonly methods = new Map<string, CallHandler>()
  private readonly now: () => number
  private ledger: Promise<DatabaseConnection> | undefined
  private closed = false

  constructor(private readonly options: CallOptions) {
    this.now = options.now ?? Date.now
    this.register('capabilities', () => ({ version: options.version, methods: [...this.methods.keys()].sort() }))
  }

  register(method: string, handler: CallHandler): void {
    if (!/^[a-z][a-z0-9_.-]{0,79}$/.test(method) || this.methods.has(method)) throw new Error('Invalid or duplicate mesh capability')
    this.methods.set(method, handler)
  }

  async call(nodeId: string, method: string, params: unknown = {}, options?: MeshCallOptions): Promise<MeshCallResult> {
    if (!isNodeId(nodeId)) return failure('invalid_request')
    if (options?.signal?.aborted) return failure('timeout')
    let body: Buffer
    try { body = Buffer.from(JSON.stringify({ method, params })) }
    catch { return failure('invalid_request') }
    if (body.length > MESH_CALL_MAX_BYTES) return failure('request_too_large')
    const timeoutMs = options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.max(1, Math.floor(options.timeoutMs))
      : REQUEST_TIMEOUT_MS
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const signal = options?.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal
    const identity = { from: this.options.nodeId, to: nodeId, time: String(this.now()), nonce: randomBytes(16).toString('hex') }
    const reply = await this.options.send(nodeId, {
      method: 'POST', body, signal, maxResponseBytes: MAX_RESPONSE_BYTES,
      headers: { 'content-type': 'application/json', 'content-length': String(body.length),
        [MESH_CALL_VERSION_HEADER]: MESH_CALL_VERSION, [FROM_HEADER]: identity.from, [TO_HEADER]: identity.to,
        [TIME_HEADER]: identity.time, [NONCE_HEADER]: identity.nonce, [SIGNATURE_HEADER]: signature(this.options.key, identity, body).toString('hex') },
    })
    if ('error' in reply) return failure(reply.error === 'node_disconnected' ? 'node_offline' : reply.error)
    const version = reply.headers.find(([name]) => name === MESH_CALL_VERSION_HEADER)?.[1]
    if (version !== MESH_CALL_VERSION) {
      // Legacy Web Access rejects the forwarded POST before routing. Legacy LAN routes reject the unknown POST.
      return failure([401, 403, 404, 405].includes(reply.status) ? 'version_too_old' : 'upstream_failed')
    }
    try {
      const payload = JSON.parse(reply.body.toString())
      if (reply.status === 200 && payload && Object.hasOwn(payload, 'result')) return { ok: true, result: payload.result }
      if (typeof payload?.error === 'string' && Object.hasOwn(errorMessages, payload.error)) return failure(payload.error as CallError)
    } catch { /* The peer returned a malformed response. */ }
    return failure('upstream_failed')
  }

  async receive(headers: IncomingHttpHeaders, body: Buffer): Promise<CallResponse> {
    const from = headers[FROM_HEADER], to = headers[TO_HEADER], time = headers[TIME_HEADER]
    const nonce = headers[NONCE_HEADER], presented = headers[SIGNATURE_HEADER]
    if (headers[MESH_CALL_VERSION_HEADER] !== MESH_CALL_VERSION || !isNodeId(from) || !isNodeId(to)
      || typeof time !== 'string' || !/^\d{1,16}$/.test(time) || !Number.isSafeInteger(Number(time))
      || typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce)
      || typeof presented !== 'string' || !/^[a-f0-9]{64}$/.test(presented)) return refusal(401, 'unauthorized')
    const expected = signature(this.options.key, { from, to, time, nonce }, body)
    if (!timingSafeEqual(Buffer.from(presented, 'hex'), expected) || to !== this.options.nodeId) return refusal(401, 'unauthorized')
    const now = this.now()
    if (Math.abs(now - Number(time)) > MAX_CLOCK_SKEW_MS) return refusal(401, 'clock_skew')
    if (!(await this.claimNonce(nonce, now))) return refusal(409, 'replay')

    let request: { method?: unknown; params?: unknown }
    try { request = JSON.parse(body.toString()) }
    catch { return refusal(400, 'invalid_request') }
    if (typeof request?.method !== 'string' || !Object.hasOwn(request, 'params')) return refusal(400, 'invalid_request')
    const method = request.method
    const handler = this.methods.get(method)
    if (!handler) return refusal(404, 'method_not_found')
    try {
      const result = await handler(request.params, { nodeId: from })
      const body = JSON.stringify({ result: result === undefined ? null : result })
      if (Buffer.byteLength(body) > MAX_RESPONSE_BYTES) {
        this.options.log('warn', `mesh call: from=${from} method=${method} result=response_too_large`)
        return refusal(500, 'response_too_large')
      }
      this.options.log('info', `mesh call: from=${from} method=${method} result=ok`)
      return { status: 200, body }
    } catch {
      this.options.log('warn', `mesh call: from=${from} method=${method} result=call_failed`)
      return refusal(500, 'call_failed')
    }
  }

  async close(): Promise<void> {
    this.closed = true
    const db = await this.ledger?.catch(() => undefined)
    await db?.close()
  }

  private async claimNonce(nonce: string, now: number): Promise<boolean> {
    if (this.closed) return false
    this.ledger ??= DatabaseConnection.connect({ path: this.options.noncePath, kind: 'mesh-nonces' }).catch(error => {
      this.ledger = undefined
      throw error
    })
    const db = await this.ledger
    if (this.closed) return false
    // Both listeners and overlapping daemon lifetimes share an atomic nonce claim.
    const [, claim] = await db.transaction([
      { sql: 'DELETE FROM nonces WHERE expires < ?', params: [now] },
      { sql: 'INSERT INTO nonces VALUES (?, ?) ON CONFLICT DO NOTHING', params: [nonce, now + NONCE_LIFETIME_MS] },
    ])
    return !this.closed && 'changes' in claim && Number(claim.changes) === 1
  }
}
