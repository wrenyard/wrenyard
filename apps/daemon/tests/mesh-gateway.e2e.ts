// Source: Full peer-to-peer mesh spec, sections 4.5, 5.1 to 5.5 and 9. Every address, device name and
// credential in this file is synthetic. The nodes run in this process: the real web service with the real
// mesh runtime, loopback ports, a fake clock and one certificate endpoint for the Access tokens.
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { exchange, openStream, type Reply } from '../../relay/tests/fake-browser.ts'
import { FakeDevice } from '../../relay/tests/fake-device.ts'
import { createRelayServer } from '@wrenyard/relay/server'
import type { MeshDirectoryEntry, MeshHealthNode } from '@wrenyard/protocol/mesh'
import {
  MESH_CONNECT_PATH, MESH_PROTOCOL_VERSION, MESH_REQUEST_HOST, RELAY_CLOSE_PROTOCOL_ERROR, RELAY_CLOSE_REPLACED,
  RELAY_PROTOCOL_ERROR_LIMIT, RELAY_STREAM_WINDOW_BYTES, decodeRelayData, encodeRelayData, encodeRelayFrame, parseMeshFrame, parseRelayFrame, type MeshFrame,
} from '@wrenyard/protocol/relay'
import { closeServer, listen } from '../../../tests/spec/_sandbox.ts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import type { WebConfig } from '../lib/config/types.mts'
import { deriveMeshKey, meshFor, type MeshRuntime } from '../lib/mesh/index.mts'
import { startWebServer } from '../lib/server/web-server.mts'

const meshToken = 'mesh-spec-token-5e1d4c3b2a697887a6b5c4d3e2f1a0b9c'
/** The Bearer a device presents to a gateway: the connect subkey, as hex. */
const connectKey = deriveMeshKey(meshToken, 'connect').toString('hex')
const relayToken = 'relay-spec-token-6f1c2d3e4a5b6c7d8e9f0a1b2c3d'
const appOrigin = 'https://app.example.org'
const teamDomain = 'example.cloudflareaccess.com', aud = 'web-app'
const ID = {
  a: '11111111-1111-4111-8111-111111111111', b: '22222222-2222-4222-8222-222222222222', c: '33333333-3333-4333-8333-333333333333',
  d: '44444444-4444-4444-8444-444444444444', e: '55555555-5555-4555-8555-555555555555', f: '66666666-6666-4666-8666-666666666666',
  g: '77777777-7777-4777-8777-777777777777',
}
const urlOf = (name: string) => `https://${name}.example.com`
const hostOf = (origin: string) => origin.slice('https://'.length)
const realTimeout = globalThis.setTimeout

/**
 * Runs the timers the mesh waits on (reconnect delays, the debounce of the directory, the name check, the
 * refresh), while network events keep happening in real time. The wall clock stays real: the mesh reads the
 * time from `clock`, which only `advance` moves.
 */
function fakeTimers() { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }) }
const sleep = (ms: number) => new Promise(resolve => { realTimeout(resolve, ms) })
/** The time of the mesh under test, in milliseconds; it starts at the real time and moves only when a test says so. */
let clock = Date.now()
/** Passes `ms` on the timers under test and on `clock`, then gives the network a moment. */
async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms)
  clock += ms
  await sleep(25)
}
/** Waits in real time for `condition`, which may query the network, without moving the clock under test. */
async function settle(condition: () => boolean | Promise<boolean>, budgetMs = 3000): Promise<boolean> {
  const deadline = performance.now() + budgetMs
  while (!(await condition()) && performance.now() < deadline) await sleep(10)
  return condition()
}
/** Moves the clock forward one step at a time, letting network events settle between steps, until `condition` holds. */
async function advanceUntil(condition: () => boolean | Promise<boolean>, maxMs: number, stepMs: number): Promise<boolean> {
  for (let elapsed = 0; ; elapsed += stepMs) {
    if (await settle(condition, 150)) return true
    if (elapsed >= maxMs) return false
    await advance(stepMs)
  }
}
/** Passes `ms` on the clock under test one second at a time, giving the network a moment after each second. */
async function passTime(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 1000) await advance(Math.min(1000, ms - elapsed))
}
/** A buffer whose bytes follow a position-dependent pattern, so a lost or reordered chunk cannot pass unnoticed. */
function pattern(size: number): Buffer {
  const bytes = Buffer.allocUnsafe(size)
  for (let index = 0; index < size; index += 1) bytes[index] = (index * 31 + (index >> 8)) % 251
  return bytes
}

// ─── The nodes ──────────────────────────────────────────────────────

/** A gateway is reached at its public address; here that maps to the loopback port of its web service. */
const reached = new Map<string, string>()
/** Where an address nothing listens at is reached: a loopback port that refuses every connection at once. */
const unreachable = 'http://127.0.0.1:9'
let stateRoot: string
let jwt = ''
/** Every node started by a test, stopped by `afterEach`. */
const nodes: TestNode[] = []
const scripted: ScriptedGateway[] = []
let certs: Server | undefined

/** One request the fake web service of a device received. */
interface SeenRequest { method: string; url: string; headers: IncomingHttpHeaders; body: Buffer; closed: Promise<void> }

/**
 * The web service of a device as a gateway's forwarding sees it: `/api/health` names the device, `/api/echo`
 * answers what it received with the CORS grant of the web origin, `/api/events` stays open, and
 * `/api/evidence/<key>/<digest>` answers a Range request. Every request is recorded.
 */
async function startLocalWeb(nodeId: string) {
  const seen: SeenRequest[] = []
  const file = { bytes: pattern(64 * RELAY_STREAM_WINDOW_BYTES), written: 0 }
  const streams = new Set<ServerResponse>()
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const record: SeenRequest = { method: req.method!, url: req.url!, headers: req.headers, body: Buffer.alloc(0),
      closed: new Promise<void>(resolve => { res.once('close', () => { resolve() }) }) }
    seen.push(record)
    const path = req.url!.split('?')[0]!
    if (path === '/api/health') { res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, nodeId })); return }
    if (path === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': appOrigin })
      res.write(': connected\n\n')
      streams.add(res)
      res.once('close', () => { streams.delete(res) })
      req.resume()
      return
    }
    if (path.startsWith('/api/evidence/')) {
      req.resume()
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
      const from = range ? Number(range[1]) : 0
      const to = range ? Number(range[2]) : file.bytes.length - 1
      const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Length': String(to - from + 1) }
      if (range) headers['Content-Range'] = `bytes ${from}-${to}/${file.bytes.length}`
      res.writeHead(range ? 206 : 200, headers)
      void sendFile(res, file.bytes.subarray(from, to + 1))
      return
    }
    if (path !== '/api/echo') { res.writeHead(404).end(); return }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, HEAD, POST, DELETE, OPTIONS', 'Access-Control-Allow-Credentials': 'true', 'Access-Control-Allow-Origin': appOrigin }).end()
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    req.on('end', () => {
      record.body = Buffer.concat(chunks)
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Echo': '1', 'Access-Control-Allow-Origin': appOrigin })
      res.end(JSON.stringify({ method: req.method, url: req.url }))
    })
  })
  /** Writes the body in 64 KiB pieces and waits for the socket whenever it is full, so `written` follows what left. */
  async function sendFile(res: ServerResponse, bytes: Buffer) {
    for (let offset = 0; offset < bytes.length && !res.destroyed; offset += 64 * 1024) {
      const chunk = bytes.subarray(offset, offset + 64 * 1024)
      if (!res.write(chunk)) {
        await new Promise<void>(resolve => {
          const done = () => { res.off('close', done); resolve() }
          res.once('drain', done)
          res.once('close', done)
        })
      }
      file.written += chunk.length
    }
    res.end()
  }
  const port = await listen(server)
  return { port, seen, file, stream: () => [...streams][0], close: () => new Promise<void>(resolve => { server.close(() => { resolve() }); server.closeAllConnections() }) }
}
type LocalWeb = Awaited<ReturnType<typeof startLocalWeb>>

interface TestNode {
  readonly id: string
  /** The device name; a test changes it to rename the device. */
  name: string
  readonly publicUrl: string | undefined
  /** Where a browser reaches this device: its web service on the loopback. */
  readonly base: string
  readonly mesh: MeshRuntime
  readonly local: LocalWeb | undefined
  logs: string[]
  stop(): Promise<void>
}

interface NodeOptions {
  id: string
  name: string
  /** A device with one is a gateway: its web service accepts the connections of other devices. */
  publicUrl?: string
  seeds?: string[]
  /** `fake` serves the device API by the fake service above; `real` by the daemon's own web service, with its access check. Default `real`. */
  target?: 'real' | 'fake'
  /** Whether the device can verify Access tokens. Default true. */
  cfAccess?: boolean
}

/** Starts one device of the mesh in this process: its directory, its gateway and its outbound connections. */
async function startNode(options: NodeOptions): Promise<TestNode> {
  const publicUrl = options.publicUrl
  const state = join(stateRoot, options.id)
  mkdirSync(state, { recursive: true })
  // The gateway accepts its own public Host independently of the browser origin list.
  const { nodes: registry, web } = normalizeWrenyardServiceConfig({
    web: { allowedOrigins: [appOrigin], ...(options.cfAccess === false ? {} : { cfAccess: { teamDomain, aud } }) },
    nodes: { meshToken, lan: { enabled: false }, seeds: options.seeds ?? [], ...(publicUrl !== undefined && { publicUrl }) },
  }, { configDir: stateRoot })
  if (!web) throw new Error('The web block is missing')
  const logs: string[] = []
  let name = options.name
  const mesh = meshFor(registry, { nodeId: options.id, envName: () => name, version: '2.0.0', stateRoot: state, web, now: () => clock,
    log: (level, message) => { logs.push(`${level} ${message}`) }, reach: origin => reached.get(origin) ?? unreachable })
  if (!mesh) throw new Error('The mesh is off although the credential is configured')
  const local = options.target === 'fake' ? await startLocalWeb(options.id) : undefined
  const server = publicUrl !== undefined || options.target !== 'fake'
    ? await startWebServer({ web, nodes: registry, ipcPath: join(state, 'unused.sock'), workspace: () => state, warn: () => {}, envName: name, nodeId: options.id, mesh })
    : undefined
  const node: TestNode = {
    id: options.id, get name() { return name }, set name(value: string) { name = value }, publicUrl,
    base: server?.status.url ?? `http://127.0.0.1:${local!.port}`, mesh, local, logs,
    stop: async () => {
      await mesh.close()
      await server?.close()
      await local?.close()
    },
  }
  if (server && publicUrl !== undefined) reached.set(publicUrl, server.status.url!)
  mesh.start({ port: local?.port ?? server!.status.port })
  nodes.push(node)
  return node
}
const gateway = (name: keyof typeof ID, more: Omit<NodeOptions, 'id' | 'name' | 'publicUrl'> = {}) => startNode({ id: ID[name], name: `node-${name}`, publicUrl: urlOf(`node-${name}`), ...more })
const device = (name: keyof typeof ID, more: Omit<NodeOptions, 'id' | 'name'> = {}) => startNode({ id: ID[name], name: `node-${name}`, ...more })

/** The headers of a browser on the web origin that asks a gateway's public address with the identity token. */
const onGateway = (node: TestNode, more: Record<string, string> = {}) => ({ Host: hostOf(node.publicUrl!), 'Cf-Access-Jwt-Assertion': jwt, ...more })
type Health = { ok: boolean; nodeId: string; envName: string; mesh?: { nodes: MeshHealthNode[] } }
const healthAt = async (node: TestNode, headers: Record<string, string> = {}): Promise<Health> => JSON.parse((await exchange(`${node.base}/api/health`, { headers })).text)
const entryAt = async (node: TestNode, other: TestNode, headers?: Record<string, string>) => (await healthAt(node, headers)).mesh?.nodes.find(entry => entry.nodeId === other.id)
/** Whether `node` answers on its public address that it can forward to `other` right now. */
const reaches = async (node: TestNode, other: TestNode) => (await entryAt(node, other, onGateway(node)))?.reach === 'mesh'
const namesAt = async (node: TestNode, other: TestNode, name: string) => (await entryAt(node, other, onGateway(node)))?.envName === name

/** A Cloudflare Access identity token, signed by a key the certificate endpoint of the team domain hands out. */
async function accessToken() {
  const issuer = `https://${teamDomain}`
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = { ...await exportJWK(publicKey), kid: 'current', alg: 'RS256' }
  // Every answer ends its connection: a reused keep-alive connection does not settle under the timers a test replaces.
  certs = createServer((_req, res) => { res.setHeader('Connection', 'close'); res.end(JSON.stringify({ keys: [jwk] })) })
  const port = await listen(certs)
  const fetchRemote = globalThis.fetch
  vi.stubGlobal('fetch', (url: string | URL, options?: RequestInit) => {
    if (String(url) !== `${issuer}/cdn-cgi/access/certs`) throw new Error('Unexpected certificate URL')
    return fetchRemote(`http://127.0.0.1:${port}`, options)
  })
  return new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).setIssuer(issuer).setAudience(aud).setExpirationTime('1h').sign(privateKey)
}

// ─── Devices and gateways played by a test ──────────────────────────

interface ScriptedGateway {
  port: number
  peers: WebSocket[]
  upgrades: { url: string; headers: IncomingHttpHeaders }[]
  /** Every text frame the devices sent, directory frames included. */
  frames: MeshFrame[]
  bodies: Map<number, Buffer[]>
  close(): Promise<void>
}

/** A gateway that checks nothing, so a test can read what a device announced and send it whatever frame it likes. */
async function startScriptedGateway(): Promise<ScriptedGateway> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>(resolve => { server.once('listening', resolve) })
  const peers: WebSocket[] = []
  const upgrades: { url: string; headers: IncomingHttpHeaders }[] = []
  const frames: MeshFrame[] = []
  const bodies = new Map<number, Buffer[]>()
  server.on('connection', (socket, req) => {
    upgrades.push({ url: req.url!, headers: req.headers })
    peers.push(socket)
    socket.on('message', (data, binary) => {
      if (binary) { const frame = decodeRelayData(data as Buffer)!; bodies.set(frame.id, [...bodies.get(frame.id) ?? [], Buffer.from(frame.chunk)]) }
      else frames.push(parseMeshFrame(data.toString())!)
    })
  })
  const gateway = { port: (server.address() as AddressInfo).port, peers, upgrades, frames, bodies,
    close: async () => {
      for (const peer of peers) {
        if (peer.readyState === WebSocket.CLOSED) continue
        peer.terminate()
        await new Promise<void>(resolve => { peer.once('close', () => { resolve() }) })
      }
      await new Promise<void>(resolve => { server.close(() => { resolve() }) })
    } }
  scripted.push(gateway)
  return gateway
}

/** The gateway answered the connection attempt with an HTTP status instead of the WebSocket handshake. */
class Refused extends Error {
  constructor(readonly status: number) { super(`The gateway refused the connection with ${status}.`) }
}

/** A device connecting to a gateway, played by a test: it speaks protocol v2 and records what the gateway sent. */
class FakePeer {
  readonly frames: MeshFrame[] = []
  readonly closed: Promise<number>
  private conditions: { holds: () => boolean; resolve: () => void }[] = []
  private constructor(readonly socket: WebSocket) {
    this.closed = new Promise(resolve => { socket.once('close', code => { resolve(code) }) })
    socket.on('message', (data, binary) => {
      if (binary) return
      const frame = parseMeshFrame(data.toString())
      if (!frame) return
      this.frames.push(frame)
      this.conditions = this.conditions.filter((condition) => {
        const held = !condition.holds()
        if (!held) condition.resolve()
        return held
      })
    })
  }

  /** Connect the way a daemon does; `credential` is wrong on purpose in some tests, `path` replaces the request target. */
  static connect(url: string, options: { credential?: string; nodeId?: string; path?: string } = {}): Promise<FakePeer> {
    const socket = new WebSocket(`${url}${options.path ?? `${MESH_CONNECT_PATH}?v=${MESH_PROTOCOL_VERSION}`}`, { headers: {
      Authorization: `Bearer ${options.credential ?? connectKey}`, 'X-Wrenyard-Node': options.nodeId ?? ID.c, 'X-Wrenyard-Version': '2.0.0',
    } })
    return new Promise((resolve, reject) => {
      socket.once('open', () => { resolve(new FakePeer(socket)) })
      socket.once('unexpected-response', (_request, response) => { reject(new Refused(response.statusCode!)) })
      socket.once('error', reject)
    })
  }

  send(frame: MeshFrame) { this.socket.send(encodeRelayFrame(frame)) }
  directory() { return this.frames.filter(frame => frame.type === 'dir') }
  /** Resolves when `holds` is true, now or after the next frame arrives. */
  until(holds: () => boolean): Promise<void> {
    if (holds()) return Promise.resolve()
    return new Promise(resolve => { this.conditions.push({ holds, resolve }) })
  }
  /** The first directory frame: the whole directory of the gateway. */
  waitForDirectory(): Promise<MeshDirectoryEntry[]> {
    return this.until(() => this.frames.some(frame => frame.type === 'dir')).then(() => this.directory()[0]!.nodes)
  }
  async close(): Promise<void> {
    if (this.socket.readyState !== WebSocket.CLOSED) { this.socket.close(); await this.closed }
  }
}

beforeEach(async () => {
  stateRoot = mkdtempSync(join(tmpdir(), 'wy-mesh-gateway-'))
  vi.stubEnv('WRENYARD_WEB_PORT', '0')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot); vi.stubEnv('WRENYARD_CONFIG_HOME', join(stateRoot, 'config'))
  clock = Date.now()
  fakeTimers()
  jwt = await accessToken()
})
afterEach(async () => {
  for (const node of nodes.splice(0)) await node.stop()
  for (const gateway of scripted) await gateway.close()
  if (certs) { await closeServer(certs); certs = undefined }
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(stateRoot, { recursive: true, force: true })
})

describe('Gateway access', () => {
  it('refuses a device with a wrong credential, another protocol version or no nodeId, and closes every other upgrade', async () => {
    const a = await gateway('a')
    await expect(FakePeer.connect(a.base, { credential: `${connectKey}x` })).rejects.toMatchObject({ status: 401 })
    await expect(FakePeer.connect(a.base, { path: `${MESH_CONNECT_PATH}?v=1` })).rejects.toMatchObject({ status: 426 })
    await expect(FakePeer.connect(a.base, { nodeId: 'not-a-node-id' })).rejects.toMatchObject({ status: 400 })
    await expect(FakePeer.connect(a.base, { nodeId: '' })).rejects.toMatchObject({ status: 400 })
    await expect(FakePeer.connect(a.base, { path: '/other?v=2' })).rejects.toThrow()
    expect(a.logs).toContain('warn mesh gateway: upgrade rejected status=401')
    expect(a.logs.filter(line => line.includes('status=400'))).toHaveLength(2)
    expect((await healthAt(a, onGateway(a))).mesh?.nodes).toEqual([])
  })

  it('answers 404 on the connect endpoint of a device without a public address', async () => {
    const c = await device('c')
    await expect(FakePeer.connect(c.base)).rejects.toMatchObject({ status: 404 })
  })

  it('refuses every /n/ path outside the device API with 404, whether the device is connected or not', async () => {
    const a = await gateway('a')
    const c = await device('c', { seeds: [a.publicUrl!] })
    expect(await settle(() => reaches(a, c))).toBe(true)
    for (const path of ['/n/node-c', `/n/${c.id}`, `/n/${c.id}/`, `/n/${c.id}/api`, `/n/${c.id}/board/tickets`, `/n/${c.id}/api/../board`, `/n/not-a-node/api/health`, '/n//api/health']) {
      const reply = await exchange(`${a.base}${path}`, { headers: onGateway(a, { Origin: appOrigin }) })
      expect({ path, status: reply.status, text: reply.text }, path).toEqual({ path, status: 404, text: '{"error":"not_found"}' })
      expect(reply.headers['access-control-allow-origin'], path).toBe(appOrigin)
    }
  })

  it('closes the earlier connection of a device that connects again with 4001 and logs the device by its identity', async () => {
    const a = await gateway('a')
    const first = await FakePeer.connect(a.base, { nodeId: ID.c })
    await first.waitForDirectory()
    const second = await FakePeer.connect(a.base, { nodeId: ID.c })
    expect(await first.closed).toBe(RELAY_CLOSE_REPLACED)
    await second.waitForDirectory()
    expect(a.logs).toContain(`info mesh gateway: device online node_id="${ID.c}"`)
    expect(a.logs).toContain(`warn mesh gateway: device replaced node_id="${ID.c}"`)
  })
})

describe('Outbound connections', () => {
  it('connects a device without a public address to the two gateways it ranks first, and to the next one when a gateway goes away', async () => {
    const a = await gateway('a')
    const b = await gateway('b', { seeds: [a.publicUrl!] }), d = await gateway('d', { seeds: [a.publicUrl!] })
    expect(await settle(async () => (await namesAt(a, b, b.name)) && (await namesAt(a, d, d.name)))).toBe(true)
    // The device knows one gateway only; the others it learns from the first one.
    const c = await device('c', { seeds: [a.publicUrl!] })
    expect(await settle(async () => (await reaches(a, c)) && (await reaches(b, c)))).toBe(true)
    expect(await reaches(d, c)).toBe(false)
    // Only a browser on the public address of the gateway is promised a `mesh` route; a loopback request is not.
    expect((await entryAt(a, c))).not.toHaveProperty('reach')
    expect(a.logs).toContain(`info mesh gateway: device online node_id="${c.id}"`)
    expect(c.logs).toContain(`info mesh: connected to the gateway ${a.publicUrl}`)
    expect(c.logs).toContain(`info mesh: connected to the gateway ${b.publicUrl}`)

    await a.stop()
    // The device moves to the next gateway at once, and the gateway it lost is tried again later.
    expect(await settle(async () => (await reaches(d, c)) && (await reaches(b, c)))).toBe(true)
    expect(c.logs).toContain(`warn mesh: lost the gateway ${a.publicUrl} (code 1001); trying another gateway, this one again in 1s`)
    expect(c.logs).toContain(`info mesh: connected to the gateway ${d.publicUrl}`)
    // Through the gateway that stayed, the device answers with its own identity.
    const reply = await exchange(`${b.base}/n/${c.id}/api/health`, { headers: onGateway(b, { Origin: appOrigin }) })
    expect(reply.status).toBe(200)
    expect(JSON.parse(reply.text)).toMatchObject({ ok: true, nodeId: c.id })
    expect(reply.headers['access-control-allow-origin']).toBe(appOrigin)
  }, 20000)

  it('tries a gateway that went away again after a growing wait, and is back at once when it returns', async () => {
    const a = await gateway('a')
    const c = await device('c', { seeds: [a.publicUrl!] })
    expect(await settle(() => reaches(a, c))).toBe(true)
    await a.stop()
    expect(await settle(() => c.logs.includes(`warn mesh: lost the gateway ${a.publicUrl} (code 1001); trying another gateway, this one again in 1s`))).toBe(true)
    // Nothing listens at the old address: every try fails at once and waits twice as long.
    const again = (wait: string) => c.logs.filter(line => line.includes(`again in ${wait}`)).length === 1
    expect(await advanceUntil(() => again('2s'), 5000, 500)).toBe(true)
    expect(await advanceUntil(() => again('4s'), 10_000, 500)).toBe(true)
    expect(c.logs.filter(line => line.includes('(code 1006)'))).toHaveLength(2)
    // The gateway is back on another port: the next try gets through.
    const back = await gateway('a')
    expect(await advanceUntil(() => reaches(back, c), 10_000, 1000)).toBe(true)
    expect(c.logs).toContain(`info mesh: connected to the gateway ${back.publicUrl}`)
  }, 20000)

  it('stays off the gateways for good when another connection announces this device', async () => {
    const a = await gateway('a')
    const c = await device('c', { seeds: [a.publicUrl!] })
    expect(await settle(() => reaches(a, c))).toBe(true)
    const successor = await FakePeer.connect(a.base, { nodeId: c.id })
    const warning = 'warn mesh: another connection announced this device; this process stays off the gateways until it restarts'
    expect(await settle(() => c.logs.includes(warning))).toBe(true)
    await successor.close()
    // Minutes pass, with time for any attempt in between: the identity stays free, because this process never connects again.
    await passTime(5 * 60_000)
    expect(await reaches(a, c)).toBe(false)
  }, 20000)
})

describe('Directory exchange', () => {
  it('sends a device that connects the whole directory, then only what changed, and nothing back for what is not newer', async () => {
    const a = await gateway('a')
    const b = await gateway('b', { seeds: [a.publicUrl!] })
    expect(await settle(() => reaches(a, b))).toBe(true)
    const e = await FakePeer.connect(a.base, { nodeId: ID.e })
    const whole = await e.waitForDirectory()
    // The gateway's own record comes first, so a device that connected to a bare address learns who answered.
    expect(whole[0]!.nodeId).toBe(a.id)
    expect(whole.map(entry => entry.nodeId)).toEqual([a.id, b.id])
    // A rename is one frame with the record of that device only.
    b.name = 'node-b-renamed'
    expect(await advanceUntil(async () => (await namesAt(a, b, 'node-b-renamed')) && e.directory().length >= 2, 60_000, 1000)).toBe(true)
    const change = e.directory()[1]!
    expect(change.nodes.map(entry => entry.nodeId)).toEqual([b.id])
    expect(change.nodes[0]).toMatchObject({ envName: 'node-b-renamed', ageMs: expect.any(Number) })
    // An older record of a device changes nothing, and a record that arrives over a link is not sent back over it.
    const before = e.directory().length
    e.send({ type: 'dir', nodes: [
      { ...change.nodes[0]!, envName: 'node-b-old', revision: 1 },
      { nodeId: ID.f, envName: 'node-f', version: '2.0.0', lanUrls: [], revision: 5, ageMs: 0 },
    ] })
    await passTime(3000)
    expect(e.directory().length).toBe(before)
    expect(await namesAt(a, b, 'node-b-renamed')).toBe(true)
    // The record of the unknown device was merged and went on to the other devices.
    expect((await healthAt(a, onGateway(a))).mesh!.nodes.find(entry => entry.nodeId === ID.f)).toMatchObject({ envName: 'node-f' })
    expect((await healthAt(b, onGateway(b))).mesh!.nodes.find(entry => entry.nodeId === ID.f)).toMatchObject({ envName: 'node-f' })
  }, 20000)

  it('converges on a new name across three gateways connected in a ring and then falls silent', async () => {
    // Each gateway that starts learns the others from the first one; in the end every one is connected to both others.
    const a = await gateway('a')
    const b = await gateway('b', { seeds: [a.publicUrl!] })
    const d = await gateway('d', { seeds: [a.publicUrl!] })
    const ring = [a, b, d]
    const connected = async () => (await Promise.all(ring.map(node => Promise.all(ring.map(other => other === node || namesAt(node, other, other.name)))))).every(group => group.every(Boolean))
    // The second gateway learns the third through the first: a change that waits for the debounce.
    expect(await advanceUntil(connected, 10_000, 1000)).toBe(true)
    // One listener on every gateway counts the directory frames that reach it from then on.
    const listeners = [await FakePeer.connect(a.base, { nodeId: ID.e }), await FakePeer.connect(b.base, { nodeId: ID.f }), await FakePeer.connect(d.base, { nodeId: ID.g })]
    for (const listener of listeners) expect((await listener.waitForDirectory()).length).toBeGreaterThanOrEqual(3)
    const frames = () => listeners.reduce((sum, listener) => sum + listener.directory().length, 0)
    const before = frames()
    d.name = 'node-d-renamed'
    expect(await advanceUntil(async () => (await Promise.all([a, b].map(node => namesAt(node, d, 'node-d-renamed')))).every(Boolean), 60_000, 1000)).toBe(true)
    // Every device now holds the same record of every other one.
    for (const node of ring) for (const other of ring) if (other !== node) expect(await namesAt(node, other, other.name)).toBe(true)
    // The name went around the ring: every listener heard it, more than once where two gateways forward it to each other.
    await passTime(3000)
    const settled = frames()
    expect(settled).toBeGreaterThan(before)
    // Stable now: four minutes pass without one directory frame, although every device keeps refreshing nothing.
    await passTime(4 * 60_000)
    expect(frames()).toBe(settled)
    for (const node of [a, b]) expect((await healthAt(node, onGateway(node))).mesh!.nodes.find(entry => entry.nodeId === d.id)?.envName).toBe('node-d-renamed')
  }, 60000)

  it('keeps one device behind each public address: a leftover record of another device under a gateway\'s address is dropped there and wherever the gateway is connected', async () => {
    const a = await gateway('a')
    const c = await device('c', { seeds: [a.publicUrl!] })
    expect(await settle(() => reaches(a, c))).toBe(true)
    const e = await FakePeer.connect(a.base, { nodeId: ID.e })
    await e.waitForDirectory()
    await settle(() => c.logs.includes(`info mesh: connected to the gateway ${a.publicUrl}`))
    // A temporary process once read the gateway's configuration: its record carries the gateway's address and name.
    const ghost = { nodeId: ID.f, envName: a.name, version: '2.0.0', publicUrl: a.publicUrl, lanUrls: [], revision: Date.now(), ageMs: 0 }
    e.send({ type: 'dir', nodes: [ghost] })
    await passTime(3000)
    const listed = async (node: TestNode) => (await healthAt(node, node === a ? onGateway(a) : {})).mesh?.nodes.map(entry => entry.nodeId)
    expect(await listed(a)).not.toContain(ID.f)
    expect(await listed(c)).not.toContain(ID.f)
    // A device of another name under its own address is a device still.
    e.send({ type: 'dir', nodes: [{ ...ghost, nodeId: ID.g, envName: 'node-g', publicUrl: urlOf('node-g') }] })
    await passTime(3000)
    expect(await listed(a)).toContain(ID.g)
    expect(await listed(c)).toContain(ID.g)
  }, 20000)

  it('keeps the device a gateway connection named behind its address, whatever the directory guessed of it from a cached leftover', async () => {
    const a = await gateway('a')
    // The device remembers a leftover under the gateway's address, seen a moment ago and sorting after the gateway.
    const ghost = { nodeId: ID.g, envName: a.name, version: '2.0.0', publicUrl: a.publicUrl, lanUrls: [], revision: Date.now(), lastSeen: clock }
    mkdirSync(join(stateRoot, ID.c, 'mesh'), { recursive: true })
    writeFileSync(join(stateRoot, ID.c, 'mesh', 'directory.json'), JSON.stringify({ nodes: [ghost] }))
    const c = await device('c', { seeds: [a.publicUrl!] })
    expect(await settle(() => reaches(a, c))).toBe(true)
    await settle(() => c.logs.includes(`info mesh: connected to the gateway ${a.publicUrl}`))
    // The gateway named itself over the connection: it stays, and the leftover under its address goes.
    expect(await settle(async () => (await entryAt(c, a))?.envName === a.name)).toBe(true)
    const listed = (await healthAt(c)).mesh?.nodes.map(entry => entry.nodeId)
    expect(listed).toContain(a.id)
    expect(listed).not.toContain(ID.g)
    // The next write of the cache, ten seconds later at the most, no longer holds it.
    await passTime(10_000)
    expect(readFileSync(join(stateRoot, ID.c, 'mesh', 'directory.json'), 'utf8')).not.toContain(ID.g)
  }, 20000)

  it('never sends a directory frame over a v1 relay connection, and counts one from a device as a protocol error', async () => {
    const relay = await createRelayServer({ token: relayToken, allowedOrigins: [appOrigin], host: '127.0.0.1', port: 0, log: () => {} })
    try {
      const device = await FakeDevice.connect(`http://127.0.0.1:${relay.port}`, relayToken, 'node-a')
      device.socket.on('message', (data) => { const frame = parseRelayFrame(data.toString()); if (frame?.type === 'ping') device.send({ type: 'pong', at: frame.at }) })
      await passTime(2 * 60_000)
      expect(device.frames.filter(frame => frame.type === 'ping')).not.toHaveLength(0)
      expect(device.frames.some(frame => 'nodes' in frame)).toBe(false)
      for (let count = 0; count < RELAY_PROTOCOL_ERROR_LIMIT; count += 1) device.socket.send(JSON.stringify({ type: 'dir', nodes: [] }))
      expect(await device.closed).toBe(RELAY_CLOSE_PROTOCOL_ERROR)
    } finally { await relay.close() }
  })
})

describe('Requests through a gateway', () => {
  it('hands a GET, a POST and an OPTIONS preflight to the device and returns its status, headers and CORS grant as they are', async () => {
    const a = await gateway('a')
    const c = await device('c', { seeds: [a.publicUrl!], target: 'fake' })
    expect(await settle(() => reaches(a, c))).toBe(true)
    const names = (reply: Reply) => reply.rawHeaders.filter((_value, index) => index % 2 === 0).map(name => name.toLowerCase())
    for (const method of ['GET', 'POST', 'OPTIONS']) {
      const preflight: Record<string, string> = method === 'OPTIONS' ? { 'Access-Control-Request-Method': 'DELETE', 'Access-Control-Request-Headers': 'content-type, range' } : {}
      const body = method === 'POST' ? Buffer.from('{"title":"Through the gateway"}') : undefined
      const reply = await exchange(`${a.base}/n/${c.id}/api/echo?download=1`, { method, body, headers: onGateway(a, { Accept: 'application/json', Origin: appOrigin, 'Sec-Fetch-Site': 'same-site', ...preflight }) })
      expect(reply.status, method).toBe(method === 'OPTIONS' ? 204 : 200)
      const seen = c.local!.seen.at(-1)!
      expect(seen.method).toBe(method)
      expect(seen.url).toBe('/api/echo?download=1')
      expect(seen.headers).toMatchObject({ host: MESH_REQUEST_HOST, accept: 'application/json', origin: appOrigin, 'sec-fetch-site': 'same-site', 'cf-access-jwt-assertion': jwt,
        ...Object.fromEntries(Object.entries(preflight).map(([name, value]) => [name.toLowerCase(), value])) })
      expect(seen.body.equals(body ?? Buffer.alloc(0))).toBe(true)
      if (method === 'OPTIONS') expect(reply.headers['access-control-allow-methods']).toBe('GET, HEAD, POST, DELETE, OPTIONS')
      else expect(reply.headers).toMatchObject({ 'content-type': 'application/json', 'x-echo': '1' })
      // The CORS grant is the device's; the gateway adds nothing of its own to an answer the device produced.
      expect(names(reply).filter(name => name === 'access-control-allow-origin')).toEqual(['access-control-allow-origin'])
      expect(reply.headers['access-control-allow-origin']).toBe(appOrigin)
      expect(reply.headers['cache-control']).toBeUndefined()
    }
    // An answer the gateway writes itself carries its own grant, so the page can read it.
    const offline = await exchange(`${a.base}/n/${ID.f}/api/health`, { headers: onGateway(a, { Origin: appOrigin }) })
    expect(offline).toMatchObject({ status: 503, text: '{"error":"node_offline"}' })
    expect(offline.headers).toMatchObject({ 'access-control-allow-origin': appOrigin, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  })

  it('delivers the first event of a stream at once, and the later ones as they come', async () => {
    const a = await gateway('a')
    const c = await device('c', { seeds: [a.publicUrl!], target: 'fake' })
    expect(await settle(() => reaches(a, c))).toBe(true)
    const stream = openStream(`${a.base}/n/${c.id}/api/events`, { headers: onGateway(a, { Origin: appOrigin }) })
    expect(await stream.response).toMatchObject({ status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'access-control-allow-origin': appOrigin } })
    expect((await stream.next())?.toString()).toBe(': connected\n\n')
    for (const kind of ['first', 'second']) {
      c.local!.stream()!.write(`data: {"kind":"${kind}"}\n\n`)
      expect((await stream.next())?.toString()).toBe(`data: {"kind":"${kind}"}\n\n`)
    }
    c.local!.stream()!.end()
    expect(await stream.ended).toBe('complete')
  })

  it('passes a Range request through with the 206 answer and streams a large body under the credit window', async () => {
    const a = await gateway('a')
    const c = await device('c', { seeds: [a.publicUrl!], target: 'fake' })
    expect(await settle(() => reaches(a, c))).toBe(true)
    const partial = await exchange(`${a.base}/n/${c.id}/api/evidence/sample/7d2c`, { headers: onGateway(a, { Range: 'bytes=1000-1999' }) })
    expect(partial.status).toBe(206)
    expect(partial.headers).toMatchObject({ 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes', 'content-length': '1000', 'content-range': `bytes 1000-1999/${c.local!.file.bytes.length}` })
    expect(partial.body.equals(c.local!.file.bytes.subarray(1000, 2000))).toBe(true)
    // A slow browser stops reading while the device keeps sending: the device's file read waits too.
    c.local!.file.written = 0
    const stream = openStream(`${a.base}/n/${c.id}/api/evidence/sample/7d2c`, { headers: onGateway(a) })
    expect((await stream.response).status).toBe(200)
    const received: Buffer[] = [(await stream.next())!]
    stream.pause()
    await sleep(500)
    const stalled = c.local!.file.written
    await sleep(200)
    expect(c.local!.file.written).toBe(stalled)
    expect(stalled).toBeLessThan(c.local!.file.bytes.length)
    stream.resume()
    for (let chunk = await stream.next(); chunk; chunk = await stream.next()) received.push(chunk)
    expect(await stream.ended).toBe('complete')
    expect(Buffer.concat(received).equals(c.local!.file.bytes)).toBe(true)
  }, 30000)

  it('refuses a path outside the device API on the device without asking its web service, and names the reserved Host to the web service', async () => {
    const scriptedGateway = await startScriptedGateway()
    reached.set(urlOf('node-gw'), `http://127.0.0.1:${scriptedGateway.port}`)
    const c = await device('c', { seeds: [urlOf('node-gw')], target: 'fake' })
    expect(await settle(() => scriptedGateway.peers.length === 1)).toBe(true)
    expect(scriptedGateway.upgrades).toEqual([{ url: `${MESH_CONNECT_PATH}?v=${MESH_PROTOCOL_VERSION}`, headers: expect.objectContaining({
      authorization: `Bearer ${connectKey}`, 'x-wrenyard-node': c.id, 'x-wrenyard-version': '2.0.0' }) }])
    const peer = scriptedGateway.peers[0]!
    peer.send(encodeRelayFrame({ type: 'req', id: 1, method: 'GET', path: '/board/tickets', headers: [['host', 'evil.example'], ['x-wrenyard-node', c.id]], body: false }))
    // The device sent its directory first, as every device does on connecting; the answers to requests are what is left.
    const replies = () => scriptedGateway.frames.filter(frame => frame.type !== 'dir')
    expect(await settle(() => replies().length >= 2)).toBe(true)
    expect(replies()).toEqual([{ type: 'res', id: 1, status: 404, headers: [] }, { type: 'end', id: 1 }])
    expect(c.local!.seen).toHaveLength(0)
    peer.send(encodeRelayFrame({ type: 'req', id: 2, method: 'POST', path: `/n/${ID.f}/api/echo`, headers: [], body: false }))
    expect(await settle(() => replies().length >= 4)).toBe(true)
    expect(replies().slice(2)).toEqual([{ type: 'res', id: 2, status: 404, headers: [] }, { type: 'end', id: 2 }])
    expect(c.local!.seen).toHaveLength(0)

    peer.send(encodeRelayFrame({ type: 'req', id: 3, method: 'POST', path: '/api/echo?x=1', body: true, headers: [
      ['Host', 'evil.example'], ['Origin', appOrigin], ['Cf-Access-Jwt-Assertion', 'jwt-of-the-browser'], ['Connection', 'close, x-hop'], ['X-Hop', '1'], ['Content-Type', 'application/json']] }))
    peer.send(encodeRelayData(3, Buffer.from('{"a":1}')))
    peer.send(encodeRelayFrame({ type: 'end', id: 3 }))
    expect(await settle(() => scriptedGateway.frames.some(frame => frame.type === 'end' && frame.id === 3))).toBe(true)
    const seen = c.local!.seen.at(-1)!
    // The gateway does not choose the Host: the device names the reserved one, so its web service checks the request like any other public one.
    expect(seen.headers.host).toBe(MESH_REQUEST_HOST)
    expect(seen.headers).toMatchObject({ origin: appOrigin, 'cf-access-jwt-assertion': 'jwt-of-the-browser', 'content-type': 'application/json' })
    expect(seen.headers).not.toHaveProperty('x-hop')
    expect(seen.body.toString()).toBe('{"a":1}')
    expect(scriptedGateway.frames.find(frame => frame.type === 'res' && frame.id === 3)).toMatchObject({ status: 200, headers: expect.arrayContaining([['content-type', 'application/json'], ['access-control-allow-origin', appOrigin]]) })
    expect(Buffer.concat(scriptedGateway.bodies.get(3) ?? []).toString()).toBe('{"method":"POST","url":"/api/echo?x=1"}')
  })
})

describe('Identity on the gateway and on the device', () => {
  it('checks the identity on the gateway and again on the device, which never takes a forwarded request for a loopback one', async () => {
    const a = await gateway('a')
    // The device lists no gateway domain: the reserved Host of a forwarded request needs none.
    const c = await device('c', { seeds: [a.publicUrl!] })
    const d = await device('d', { seeds: [a.publicUrl!], cfAccess: false })
    expect(await settle(async () => (await reaches(a, c)) && (await reaches(a, d)))).toBe(true)
    expect(d.logs).toContain('warn mesh: web.cfAccess is not configured; forwarded browser requests are refused')
    // The gateway refuses a request without an identity token...
    expect(await exchange(`${a.base}/n/${c.id}/api/health`, { headers: { Host: hostOf(a.publicUrl!) } })).toMatchObject({ status: 401 })
    expect(await exchange(`${a.base}/n/${c.id}/api/health`, { headers: onGateway(a, { 'Cf-Access-Jwt-Assertion': `${jwt}x` }) })).toMatchObject({ status: 401 })
    // ...and so does the device, although the request stands on its loopback address: the reserved Host is never the loopback.
    expect(await exchange(`${c.base}/api/health`, { headers: { host: MESH_REQUEST_HOST } })).toMatchObject({ status: 401 })
    expect(await exchange(`${c.base}/api/health`, { headers: { host: MESH_REQUEST_HOST, origin: appOrigin, 'cf-access-jwt-assertion': `${jwt}x` } })).toMatchObject({ status: 401 })
    expect(await exchange(`${c.base}/api/health`, { headers: { host: MESH_REQUEST_HOST, origin: 'https://other.example.org', 'cf-access-jwt-assertion': jwt } })).toMatchObject({ status: 403 })
    const direct = await exchange(`${c.base}/api/health`, { headers: { host: MESH_REQUEST_HOST, origin: appOrigin, 'cf-access-jwt-assertion': jwt, 'x-forwarded-for': '203.0.113.7' } })
    expect(direct.status).toBe(200)
    expect(direct.headers['access-control-allow-origin']).toBe(appOrigin)
    // Through the gateway the same request passes both checks, and the CORS grant comes from the device exactly once.
    const via = await exchange(`${a.base}/n/${c.id}/api/health`, { headers: onGateway(a, { Origin: appOrigin, 'Sec-Fetch-Site': 'same-site' }) })
    expect(via.status).toBe(200)
    expect(JSON.parse(via.text)).toMatchObject({ ok: true, nodeId: c.id })
    expect(via.rawHeaders.filter((_value, index) => index % 2 === 0).map(name => name.toLowerCase()).filter(name => name === 'access-control-allow-origin')).toEqual(['access-control-allow-origin'])
    expect(via.headers).toMatchObject({ 'access-control-allow-origin': appOrigin, 'access-control-allow-credentials': 'true', 'x-content-type-options': 'nosniff' })
    // A device that cannot verify an identity refuses everything a gateway forwards to it.
    expect(await exchange(`${a.base}/n/${d.id}/api/health`, { headers: onGateway(a) })).toMatchObject({ status: 401 })
  }, 20000)

  it('lets a cross-site top-level navigation reach only the login return, and only with a verified identity', async () => {
    const a = await gateway('a')
    const navigation = { Host: hostOf(a.publicUrl!), 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' }
    const to = `${appOrigin}/board?project=wrenyard`
    // The login comes back from the Access domain, which is another site: the return endpoint lets that navigation through.
    const back = await exchange(`${a.base}/api/auth-return?to=${encodeURIComponent(to)}`, { headers: { ...navigation, 'Cf-Access-Jwt-Assertion': jwt } })
    expect(back.status).toBe(302)
    expect(back.headers.location).toBe(to)
    expect(back.headers['cache-control']).toBe('no-store')
    expect(await exchange(`${a.base}/api/auth-return?to=${encodeURIComponent(to)}`, { headers: navigation })).toMatchObject({ status: 401 })
    const elsewhere = await exchange(`${a.base}/api/auth-return?to=${encodeURIComponent('https://evil.example/')}`, { headers: { ...navigation, 'Cf-Access-Jwt-Assertion': jwt } })
    expect(elsewhere.headers.location).toBe(appOrigin)
    // Any other API path, with or without a token, is not reached by a cross-site navigation.
    for (const path of ['/api/health', '/api/events', `/n/${ID.c}/api/health`]) {
      expect((await exchange(`${a.base}${path}`, { headers: { ...navigation, 'Cf-Access-Jwt-Assertion': jwt } })).status, path).toBe(403)
      expect((await exchange(`${a.base}${path}`, { headers: navigation })).status, path).toBe(403)
    }
  })
})

describe('Credential hygiene', () => {
  it('keeps the credential and its subkeys out of the logs, the health check and the directory frames', async () => {
    const a = await gateway('a')
    const c = await device('c', { seeds: [a.publicUrl!] })
    expect(await settle(() => reaches(a, c))).toBe(true)
    await exchange(`${a.base}/n/${c.id}/api/health`, { headers: onGateway(a) })
    await expect(FakePeer.connect(a.base, { credential: `${connectKey}x`, nodeId: ID.e })).rejects.toMatchObject({ status: 401 })
    const text = [...a.logs, ...c.logs].join('\n')
    for (const secret of [meshToken, connectKey, jwt]) expect(text, secret.slice(0, 8)).not.toContain(secret)
    const listener = await FakePeer.connect(a.base, { nodeId: ID.e })
    await listener.waitForDirectory()
    // The gateway can send the in-memory directory before the cache write finishes.
    await a.mesh.directory.flush()
    const published = JSON.stringify([await healthAt(a, onGateway(a)), await healthAt(c)]) + JSON.stringify(listener.frames)
      + readFileSync(join(stateRoot, a.id, 'mesh', 'directory.json'), 'utf8')
    for (const secret of [meshToken, connectKey, jwt]) expect(published, secret.slice(0, 8)).not.toContain(secret)
  }, 20000)
})
