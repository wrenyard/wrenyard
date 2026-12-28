import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { Duplex } from 'node:stream'
import type { MeshHubReply, MeshHubRequest } from '@wrenyard/mesh'
import { MESH_CALL_PATH, MESH_MAX_LAN_URLS, parseMeshDirectoryEntry, parseMeshNodeRecord, type MeshDirectoryEntry, type MeshNodeRecord } from '@wrenyard/protocol/mesh'
import type { MeshDirectory, MeshLog } from './directory.mts'
import { LanDiscovery, type DiscoverySocketFactory, type LanInterface } from './discovery.mts'
import { LanEvents } from './lan-events.mts'
import { createLanServer, forwardLan, LAN_CONNECT_TIMEOUT_MS, LAN_TARGET_HEADER, requestLan } from './lan-http.mts'

const CHECK_INTERVAL_MS = 30_000
const NETWORK_POLL_MS = 1_000
const HINT_LIFETIME_MS = 2 * CHECK_INTERVAL_MS
const RETRY_INTERVAL_MS = 5 * 60_000
const HELLO_PATH = '/_mesh/hello'
const ANNOUNCEMENT_HEADER = 'x-wrenyard-lan-record'
const MAX_HELLO_BYTES = 4 * 1024 * 1024

type ApiRoute = (req: IncomingMessage, res: ServerResponse) => void

interface Candidate {
  addresses: string[]
  revision: number
  failures: number
  checkAfter: number
  probe?: ClientRequest
}

interface AddressHint {
  revision: number
  expires: number
  retryAfter: number
}

interface LanOptions {
  port: number
  psk: Buffer
  discoveryKey: Buffer
  directory: MeshDirectory
  log: MeshLog
  publish: (lanUrls: string[]) => void
  merge: (entries: MeshDirectoryEntry[]) => void
  now?: () => number
  interfaces?: () => LanInterface[]
  createDiscoverySocket?: DiscoverySocketFactory
}

function localInterfaces(): LanInterface[] {
  return Object.values(networkInterfaces()).flatMap(entries => entries ?? [])
    .filter(({ family, internal, address }) => family === 'IPv4' && !internal && !address.startsWith('169.254.'))
    .map(({ address, netmask }) => ({ address, netmask }))
}

function announcedRecord(header: string | string[] | undefined): MeshNodeRecord | undefined {
  if (typeof header !== 'string') return undefined
  try { return parseMeshNodeRecord(JSON.parse(Buffer.from(header, 'base64url').toString('utf8'))) }
  catch { return undefined }
}

function readHello(text: string, nodeId: string): MeshDirectoryEntry[] | undefined {
  try {
    const hello: { record?: unknown; nodes?: unknown } = JSON.parse(text)
    const record = parseMeshNodeRecord(hello.record)
    if (record?.nodeId !== nodeId || !Array.isArray(hello.nodes)) return undefined
    return [{ ...record, ageMs: 0 }, ...hello.nodes.map(parseMeshDirectoryEntry).filter(entry => entry !== undefined)]
  } catch { return undefined }
}

/** The authenticated LAN listener and the neighbors confirmed by a TLS handshake and a matching identity. */
export class MeshLan {
  private readonly neighbors = new Map<string, string>()
  private readonly candidates = new Map<string, Candidate>()
  private readonly hints = new Map<string, Map<string, AddressHint>>()
  private readonly sockets = new Set<Duplex>()
  private readonly events: LanEvents
  private readonly now: () => number
  private server: ReturnType<typeof createLanServer> | undefined
  private discovery: LanDiscovery | undefined
  private networkTimer: NodeJS.Timeout | undefined
  private probeTimer: NodeJS.Timeout | undefined
  private refreshQueued = false
  private networkSignature = ''
  private nextPeriodicCheck = -Infinity
  private listeningPort: number | undefined

  constructor(private readonly options: LanOptions) {
    this.events = new LanEvents(options.psk, this.neighbors)
    this.now = options.now ?? Date.now
  }

  async start(api: ApiRoute): Promise<void> {
    let server: ReturnType<typeof createLanServer> | undefined
    try {
      const listener = createLanServer(this.options.psk, (req, res) => this.route(req, res, api))
      server = listener
      listener.on('connection', socket => {
        this.sockets.add(socket)
        socket.once('close', () => this.sockets.delete(socket))
      })
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject)
        listener.listen(this.options.port, '0.0.0.0', () => { listener.off('error', reject); resolve() })
      })
      this.server = listener
      this.listeningPort = (listener.address() as AddressInfo).port
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      this.options.log('warn', `mesh LAN: listener unavailable${code ? ` (${code})` : ''}`)
      // TLS setup itself failed. Probes need the same cipher as the listener.
      if (!server) return
    }
    const port = this.listeningPort ?? this.options.port
    if (port) {
      this.discovery = new LanDiscovery({
        key: this.options.discoveryKey, port, nodeId: this.options.directory.self().nodeId,
        self: () => {
          if (!this.listeningPort) return
          const { nodeId, revision } = this.options.directory.self()
          return { nodeId, port: this.listeningPort, revision }
        },
        onHint: ({ nodeId, port, revision }, address) => this.discover(nodeId, new URL(`https://${address}:${port}`).origin, revision),
        log: this.options.log, createSocket: this.options.createDiscoverySocket,
      })
      this.discovery.start()
    }
    this.networkTimer = setInterval(() => this.checkNetwork(), NETWORK_POLL_MS)
    this.networkTimer.unref?.()
    this.checkNetwork()
  }

  online(nodeId: string): boolean { return this.neighbors.has(nodeId) }

  forward(req: IncomingMessage, res: ServerResponse, nodeId: string, path: string, headers: Record<string, string>): boolean {
    const address = this.neighbors.get(nodeId)
    if (!address) return false
    forwardLan(this.options.psk, address, nodeId, path, req, res, headers)
    return true
  }

  /** Uses a confirmed LAN address. A failed handshake leaves the call eligible for the gateway route. */
  async call(nodeId: string, request: MeshHubRequest): Promise<MeshHubReply | undefined> {
    const address = this.neighbors.get(nodeId)
    if (!address) return undefined
    if (request.signal.aborted) return { error: 'timeout' }
    return new Promise(resolve => {
      const { method, headers, body, signal, maxResponseBytes } = request
      let connected = false
      const upstream = requestLan(this.options.psk, new URL(MESH_CALL_PATH, address), { method, headers, signal }, response => {
        const chunks: Buffer[] = []
        let bytes = 0
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > maxResponseBytes) { resolve({ error: 'response_too_large' }); response.destroy() }
          else chunks.push(chunk)
        })
        response.once('error', () => resolve({ error: signal.aborted ? 'timeout' : 'upstream_failed' }))
        response.once('end', () => {
          const fields = Object.entries(response.headersDistinct).flatMap(([name, values]) => (values ?? []).map(value => [name, value] as [string, string]))
          resolve({ status: response.statusCode ?? 502, headers: fields, body: Buffer.concat(chunks, bytes) })
        })
      })
      upstream.once('socket', socket => { socket.once('secureConnect', () => { connected = true }) })
      upstream.once('error', () => {
        if (!connected && !signal.aborted) {
          if (this.neighbors.get(nodeId) === address) this.setNeighbor(nodeId, undefined)
          resolve(undefined)
        } else resolve({ error: signal.aborted ? 'timeout' : 'upstream_failed' })
      })
      upstream.end(body)
    })
  }

  subscribe(res: ServerResponse): void { this.events.add(res) }

  /** Recheck candidates when the directory learns a new revision. */
  refresh(): void {
    if (!this.networkTimer || this.refreshQueued) return
    this.refreshQueued = true
    queueMicrotask(() => {
      this.refreshQueued = false
      if (this.networkTimer) this.checkCandidates()
    })
  }

  async close(): Promise<void> {
    clearInterval(this.networkTimer)
    this.networkTimer = undefined
    this.discovery?.close()
    this.hints.clear()
    clearTimeout(this.probeTimer)
    for (const candidate of this.candidates.values()) candidate.probe?.destroy()
    this.candidates.clear()
    this.neighbors.clear()
    this.events.close()
    const server = this.server
    if (!server) return
    this.server = undefined
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      for (const socket of this.sockets) socket.destroy()
    })
  }

  private route(req: IncomingMessage, res: ServerResponse, api: ApiRoute): void {
    const base = 'https://lan.invalid'
    const target = req.url ?? ''
    const url = target.startsWith('/') && URL.canParse(target, base) ? new URL(target, base) : undefined
    if (url?.origin === base && target.split('?', 1)[0] === HELLO_PATH && req.method === 'GET') {
      // The caller's own record lets the receiver probe back after a one-sided introduction.
      const record = announcedRecord(req.headers[ANNOUNCEMENT_HEADER])
      if (record) this.options.merge([{ ...record, ageMs: 0 }])
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ record: this.options.directory.self(), nodes: this.options.directory.entries() }))
    } else if (url?.origin === base && url.pathname.startsWith('/api/') && target.startsWith('/api/')) {
      const expected = req.headers[LAN_TARGET_HEADER]
      if (expected !== undefined && expected !== this.options.directory.self().nodeId) { res.writeHead(421).end(); return }
      api(req, res)
    } else res.writeHead(404).end()
  }

  private checkNetwork(): void {
    const interfaces = (this.options.interfaces ?? localInterfaces)()
    const signature = interfaces.map(({ address, netmask }) => `${address}/${netmask}`).sort().join()
    const changed = signature !== this.networkSignature
    const now = performance.now()
    const periodic = now >= this.nextPeriodicCheck
    if (changed) {
      this.networkSignature = signature
      if (this.listeningPort !== undefined) {
        const addresses = [...new Set(interfaces.map(({ address }) => address))].sort().slice(0, MESH_MAX_LAN_URLS)
        const urls = addresses.map(address => new URL(`https://${address}:${this.listeningPort}`).origin)
        if (urls.join() !== this.options.directory.self().lanUrls.join()) this.options.publish(urls)
      }
      for (const [nodeId, candidate] of this.candidates) {
        this.candidates.set(nodeId, { ...candidate, probe: undefined, checkAfter: 0 })
        candidate.probe?.destroy()
      }
    }
    if (periodic) this.nextPeriodicCheck = now + CHECK_INTERVAL_MS
    if (changed || periodic) {
      this.discovery?.update(interfaces.filter(({ address }) => !address.startsWith('127.')))
      this.checkCandidates()
    }
  }

  private discover(nodeId: string, address: string, revision: number): boolean {
    const now = this.now()
    const hints = this.hints.get(nodeId) ?? new Map<string, AddressHint>()
    const previous = hints.get(address)
    if (previous && revision < previous.revision) return false
    if (previous && revision === previous.revision && now < previous.retryAfter) {
      previous.expires = now + HINT_LIFETIME_MS
      return false
    }
    const unknown = hints.size === 0 && !this.online(nodeId)
    hints.set(address, { revision, expires: now + HINT_LIFETIME_MS, retryAfter: now + CHECK_INTERVAL_MS })
    this.hints.set(nodeId, hints)
    const candidate = this.candidates.get(nodeId)
    if (candidate && !this.online(nodeId)) candidate.checkAfter = 0
    this.checkCandidates()
    return unknown
  }

  private checkCandidates(): void {
    const self = this.options.directory.self().nodeId
    const entries = new Map(this.options.directory.entries()
      .filter(entry => entry.nodeId !== self && entry.lanUrls.length > 0)
      .map(entry => [entry.nodeId, entry]))
    const now = this.now()
    for (const [nodeId, hints] of this.hints) {
      for (const [address, hint] of hints) {
        if (hint.expires <= now) hints.delete(address)
      }
      if (hints.size === 0) this.hints.delete(nodeId)
    }
    const known = new Set([...entries.keys(), ...this.hints.keys()])
    for (const [nodeId, candidate] of this.candidates) {
      if (known.has(nodeId)) continue
      this.candidates.delete(nodeId)
      candidate.probe?.destroy()
      this.setNeighbor(nodeId, undefined)
    }
    for (const nodeId of known) {
      const entry = entries.get(nodeId)
      const revision = entry?.revision ?? 0
      const lanUrls = [...new Set([...(this.hints.get(nodeId)?.keys() ?? []), ...(entry?.lanUrls ?? [])])]
      let candidate = this.candidates.get(nodeId)
      if (candidate?.addresses.join() !== lanUrls.join()) {
        candidate?.probe?.destroy()
        candidate = { addresses: lanUrls, revision, failures: 0, checkAfter: 0 }
        this.candidates.set(nodeId, candidate)
        const address = this.neighbors.get(nodeId)
        if (address && !lanUrls.includes(address)) this.setNeighbor(nodeId, undefined)
      } else if (candidate.revision !== revision) {
        candidate.revision = revision
        if (!this.online(nodeId)) candidate.checkAfter = 0
      }
      if (!candidate.probe && candidate.checkAfter <= now) this.probe(nodeId, candidate, now)
    }
    this.scheduleProbes()
  }

  private scheduleProbes(): void {
    clearTimeout(this.probeTimer)
    let next = Infinity
    for (const candidate of this.candidates.values()) {
      if (!candidate.probe) next = Math.min(next, candidate.checkAfter)
    }
    if (!Number.isFinite(next)) return
    this.probeTimer = setTimeout(() => this.checkCandidates(), Math.max(0, next - this.now()))
    this.probeTimer.unref?.()
  }

  private probe(nodeId: string, candidate: Candidate, started: number): void {
    const confirmed = this.neighbors.get(nodeId)
    const addresses = [...new Set(confirmed ? [confirmed, ...candidate.addresses] : candidate.addresses)]
    const announcement = Buffer.from(JSON.stringify(this.options.directory.self())).toString('base64url')
    const headers = announcement.length <= 8192 ? { [ANNOUNCEMENT_HEADER]: announcement } : {}
    const tryNext = () => {
      if (this.candidates.get(nodeId) !== candidate) return
      const address = addresses.shift()
      if (!address) {
        candidate.probe = undefined
        if (++candidate.failures >= 2) this.setNeighbor(nodeId, undefined)
        candidate.checkAfter = started + (this.online(nodeId) ? CHECK_INTERVAL_MS : RETRY_INTERVAL_MS)
        this.scheduleProbes()
        return
      }
      let entries: MeshDirectoryEntry[] | undefined
      const req = requestLan(this.options.psk, new URL(HELLO_PATH, address), { headers, signal: AbortSignal.timeout(LAN_CONNECT_TIMEOUT_MS) }, response => {
        if (response.statusCode !== 200) { response.destroy(); return }
        const chunks: Buffer[] = []
        let bytes = 0
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > MAX_HELLO_BYTES) response.destroy()
          else chunks.push(chunk)
        })
        response.on('error', () => req.destroy())
        response.once('end', () => { entries = readHello(Buffer.concat(chunks).toString(), nodeId) })
      })
      candidate.probe = req
      req.on('error', () => {})
      req.once('close', () => {
        if (this.candidates.get(nodeId) !== candidate) return
        if (!entries) { tryNext(); return }
        candidate.probe = undefined
        candidate.failures = 0
        candidate.checkAfter = started + CHECK_INTERVAL_MS
        this.setNeighbor(nodeId, address)
        this.options.merge(entries)
        this.scheduleProbes()
      })
      req.end()
    }
    tryNext()
  }

  private setNeighbor(nodeId: string, address: string | undefined): void {
    if (address === this.neighbors.get(nodeId)) return
    if (address) this.neighbors.set(nodeId, address)
    else this.neighbors.delete(nodeId)
    this.events.refresh()
  }
}
