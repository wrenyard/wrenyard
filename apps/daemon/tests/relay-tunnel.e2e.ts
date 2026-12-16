// Source: Self-hosted VPS relay and daemon outbound tunnel spec, sections 5.2, 5.3, 6 (daemon side) and 9.
// Every address, device name and credential in this file is synthetic.
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { performance } from 'node:perf_hooks'
import { WebSocket, WebSocketServer } from 'ws'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import {
  RELAY_CONNECT_PATH, RELAY_HEARTBEAT_MS, RELAY_IDLE_TIMEOUT_MS, RELAY_PROTOCOL_VERSION, RELAY_STREAM_WINDOW_BYTES,
  decodeRelayData, encodeRelayData, encodeRelayFrame, parseRelayFrame, type RelayFrame,
} from '@wrenyard/protocol/relay'
import { createRelayServer, type RelayServer } from '@wrenyard/relay/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { exchange, openStream } from '../../relay/tests/fake-browser.ts'
import { FakeDevice } from '../../relay/tests/fake-device.ts'
import { closeServer, listen } from '../../../tests/spec/_sandbox.ts'
import { startRelayTunnel, type RelayTunnel, type RelayTunnelOptions } from '../lib/server/relay-tunnel.mts'
import { webAccess } from '../lib/server/web-access.mts'

const token = 'relay-spec-token-6f1c2d3e4a5b6c7d8e9f0a1b2c3d'
const otherToken = 'relay-spec-token-0f1e2d3c4b5a69788796a5b4c3d2e1f0'
/**
 * The relay as the device config names it. The tests run it on a loopback port and reach it there;
 * a forwarded request still carries this host.
 */
const relayUrl = 'https://relay.example.com'
const appOrigin = 'https://app.example.org'
const realTimeout = globalThis.setTimeout
const sleep = (ms: number) => new Promise(resolve => { realTimeout(resolve, ms) })

/** Runs the clock the tunnel waits on, from the reconnect delay to the heartbeat, while network events keep happening in real time. */
function fakeTimers() { vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }) }
/** Waits in real time for `condition`, which may query the network, without moving the clock under test. */
async function settle(condition: () => boolean | Promise<boolean>, budgetMs = 3000): Promise<boolean> {
  const deadline = performance.now() + budgetMs
  while (!(await condition()) && performance.now() < deadline) await sleep(10)
  return condition()
}
/** Moves the clock forward one step at a time, letting network events settle between steps, until `condition` holds. */
async function advanceUntil(condition: () => Promise<boolean>, maxMs: number, stepMs: number): Promise<boolean> {
  for (let elapsed = 0; ; elapsed += stepMs) {
    if (await settle(condition, 150)) return true
    if (elapsed >= maxMs) return false
    await vi.advanceTimersByTimeAsync(stepMs)
  }
}
/**
 * Passes `ms` on the clock under test one second at a time, giving the network a moment after each second:
 * a connection attempt that one second starts then finishes, and schedules what follows, before the next.
 */
async function passTime(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 1000) {
    await vi.advanceTimersByTimeAsync(Math.min(1000, ms - elapsed))
    await sleep(25)
  }
}

/** One request the local web service received, and the moment its response ended or its connection was cut. */
interface SeenRequest { method: string; url: string; headers: IncomingHttpHeaders; body: Buffer; closed: Promise<void> }

/**
 * The daemon's web service as the tunnel sees it. `/api/echo` answers what it received, `/api/evidence/<key>/<digest>`
 * streams a body with backpressure, `/api/events` stays open until the test ends it. Every request is recorded.
 */
async function startLocalWeb(options: { fileBytes?: Buffer } = {}) {
  const seen: SeenRequest[] = []
  const file = { bytes: options.fileBytes ?? Buffer.alloc(0), written: 0 }
  const streams = new Set<ServerResponse>()
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const record: SeenRequest = { method: req.method!, url: req.url!, headers: req.headers, body: Buffer.alloc(0),
      closed: new Promise<void>(resolve => { res.once('close', () => { resolve() }) }) }
    seen.push(record)
    const path = req.url!.split('?')[0]!
    if (path === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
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
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, HEAD, POST, DELETE, OPTIONS', 'Access-Control-Allow-Credentials': 'true' }).end()
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    req.on('end', () => {
      record.body = Buffer.concat(chunks)
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Echo': '1' })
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
  return {
    port, seen, file,
    /** The one open event stream, if any. */
    stream: () => [...streams][0],
    close: () => new Promise<void>(resolve => { server.close(() => { resolve() }); server.closeAllConnections() }),
  }
}

/** A relay that checks nothing, so a test can read what the tunnel announced, send it whatever frame it likes and read what comes back. */
async function startScriptedRelay() {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>(resolve => { server.once('listening', resolve) })
  const port = (server.address() as AddressInfo).port
  const peers: WebSocket[] = []
  const upgrades: { url: string; headers: IncomingHttpHeaders }[] = []
  const frames: RelayFrame[] = []
  const bodies = new Map<number, Buffer[]>()
  const closeCodes: number[] = []
  server.on('connection', (socket, req) => {
    upgrades.push({ url: req.url!, headers: req.headers })
    peers.push(socket)
    socket.on('message', (data, binary) => {
      if (binary) { const frame = decodeRelayData(data as Buffer)!; bodies.set(frame.id, [...bodies.get(frame.id) ?? [], Buffer.from(frame.chunk)]) }
      else frames.push(parseRelayFrame(data.toString())!)
    })
    socket.once('close', code => { closeCodes.push(code) })
  })
  return { port, peers, upgrades, frames, bodies, closeCodes,
    /** Ends every connection first: the HTTP server of a `WebSocketServer` waits for them before it is closed. */
    close: async () => {
      for (const peer of peers) {
        if (peer.readyState === WebSocket.CLOSED) continue
        peer.terminate()
        await new Promise<void>(resolve => { peer.once('close', () => { resolve() }) })
      }
      await new Promise<void>(resolve => { server.close(() => { resolve() }) })
    } }
}

type LocalWeb = Awaited<ReturnType<typeof startLocalWeb>>
let relay: RelayServer | undefined
let tunnel: RelayTunnel | undefined
let local: LocalWeb | undefined
/** The certificate endpoint of the Access team domain, for a test that verifies an identity token. */
let certs: Server | undefined
/** `[level, message]` lines of the tunnel; the relay's own lines separately. */
let logs: string[]
let relayLogs: string[]

beforeEach(() => { logs = []; relayLogs = [] })
afterEach(async () => {
  await tunnel?.close(); tunnel = undefined
  await relay?.close(); relay = undefined
  await local?.close(); local = undefined
  if (certs) { await new Promise<void>(resolve => { certs!.close(() => { resolve() }); certs!.closeAllConnections() }); certs = undefined }
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** The relay on a loopback port; `base` is where a browser, or a test, reaches it. */
async function startRelay(options: { credential?: string; port?: number } = {}) {
  relay = await createRelayServer({ token: options.credential ?? token, allowedOrigins: [appOrigin], host: '127.0.0.1', port: options.port ?? 0,
    log: line => { relayLogs.push(line) } })
  return { port: relay.port, base: `http://127.0.0.1:${relay.port}` }
}
async function closeRelay() { await relay?.close(); relay = undefined }
/** The tunnel of a device that configured `relayUrl` for the relay; `overrides` replace what that device is. */
function startTunnel(port: number, overrides: Partial<RelayTunnelOptions> = {}) {
  tunnel = startRelayTunnel({ url: relayUrl, connectTo: `http://127.0.0.1:${port}`, token, port: local!.port, version: '2.0.0', envName: () => 'node-a',
    log: (level, message) => { logs.push(`${level} ${message}`) }, ...overrides })
}
const health = async (base: string) => JSON.parse((await exchange(`${base}/_relay/health`)).text) as { nodes: string[] }
const onlineAt = async (base: string) => (await health(base)).nodes.includes('node-a')
const online = (base: string) => settle(() => onlineAt(base))
/** How many times the tunnel waited before trying the relay again. */
const retries = () => logs.filter(line => line.includes('reconnecting in')).length

/**
 * A Cloudflare Access identity token, signed by a key the certificate endpoint of the team domain hands out.
 * Only that endpoint is answered; every other fetch stays what it was.
 */
async function accessToken(teamDomain: string, aud: string) {
  const issuer = `https://${teamDomain}`
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = { ...await exportJWK(publicKey), kid: 'current', alg: 'RS256' }
  certs = createServer((_req, res) => { res.end(JSON.stringify({ keys: [jwk] })) })
  const port = await listen(certs)
  const fetchRemote = globalThis.fetch
  vi.stubGlobal('fetch', (url: string | URL, options?: RequestInit) => {
    if (String(url) !== `${issuer}/cdn-cgi/access/certs`) throw new Error('Unexpected certificate URL')
    return fetchRemote(`http://127.0.0.1:${port}`, options)
  })
  return new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).setIssuer(issuer).setAudience(aud).setExpirationTime('5m').sign(privateKey)
}

describe('Requests through the relay', () => {
  it('connects with the shared credential and the device name, and forwards a GET, a POST and an OPTIONS as they are', async () => {
    local = await startLocalWeb()
    const { base, port } = await startRelay()
    startTunnel(port)
    expect(await online(base)).toBe(true)
    expect(relayLogs).toContain('relay: device online name="node-a" version="2.0.0"')
    for (const method of ['GET', 'POST', 'OPTIONS']) {
      const preflight: Record<string, string> = method === 'OPTIONS' ? { 'access-control-request-method': 'DELETE', 'access-control-request-headers': 'content-type, range' } : {}
      const body = method === 'POST' ? Buffer.from('{"title":"Through the relay"}') : undefined
      const reply = await exchange(`${base}/n/node-a/api/echo?download=1`, { method, body, headers: {
        Accept: 'application/json', Origin: appOrigin, Cookie: 'CF_Authorization=opaque-cookie', 'Cf-Ray': 'relay-trace', ...preflight } })
      expect(reply.status, method).toBe(method === 'OPTIONS' ? 204 : 200)
      const seen = local.seen.at(-1)!
      expect(seen.method).toBe(method)
      expect(seen.url).toBe('/api/echo?download=1')
      expect(seen.headers).toMatchObject({ accept: 'application/json', origin: appOrigin, cookie: 'CF_Authorization=opaque-cookie', 'cf-ray': 'relay-trace', ...preflight })
      expect(seen.body.equals(body ?? Buffer.alloc(0))).toBe(true)
      if (method === 'OPTIONS') expect(reply.headers['access-control-allow-methods']).toBe('GET, HEAD, POST, DELETE, OPTIONS')
      else expect(reply.headers).toMatchObject({ 'content-type': 'application/json', 'x-echo': '1' })
    }
    // The log names the relay and the device, never the credential or anything a browser sent.
    expect(logs).toContain(`info relay tunnel: connected to ${relayUrl} as "node-a"`)
    expect(logs.join('\n')).not.toContain(token)
    expect(logs.join('\n')).not.toContain('opaque-cookie')
  })

  it('hands the web service each request under the relay host, so it is checked like a tunnel request and gets CORS for an allowed origin', async () => {
    const teamDomain = 'example.cloudflareaccess.com', aud = 'web-app'
    const jwt = await accessToken(teamDomain, aud)
    local = await startLocalWeb()
    const { base, port } = await startRelay()
    startTunnel(port)
    expect(await online(base)).toBe(true)
    // The browser request names the loopback address of the relay as its host, and the frame carries that host along.
    const reply = await exchange(`${base}/n/node-a/api/echo`, { headers: {
      Origin: appOrigin, 'Cf-Access-Jwt-Assertion': jwt, 'Sec-Fetch-Site': 'same-site', Cookie: 'CF_Authorization=opaque-cookie' } })
    expect(reply.status).toBe(200)
    const { headers } = local.seen.at(-1)!
    // The web service sees the host from the device config, not the one the relay sent.
    expect(headers.host).toBe('relay.example.com')
    expect(headers).toMatchObject({ origin: appOrigin, 'cf-access-jwt-assertion': jwt, 'sec-fetch-site': 'same-site', cookie: 'CF_Authorization=opaque-cookie' })
    const access = webAccess({ allowedOrigins: [appOrigin, relayUrl], cfAccess: { teamDomain, aud } })
    // Not a loopback request, although it arrived on 127.0.0.1: without a valid identity token the web service refuses it...
    expect(await access({ ...headers, 'cf-access-jwt-assertion': undefined }, local.port, false)).toEqual({ status: 401 })
    expect(await access({ ...headers, 'cf-access-jwt-assertion': `${jwt}x` }, local.port, false)).toEqual({ status: 401 })
    // ...and with one, an allowed Origin gets the CORS headers the Web App needs.
    expect(await access(headers, local.port, false)).toEqual({ status: 200, corsOrigin: appOrigin })
    // Trusting a relay origin does not enable cross-origin loopback access.
    const { 'cf-access-jwt-assertion': _identity, ...unidentified } = headers
    expect(await access({ ...unidentified, host: `127.0.0.1:${local.port}` }, local.port, false)).toEqual({ status: 403 })
  })

  it('delivers the first event of a stream before the local answer ends, and the later ones as they come', async () => {
    local = await startLocalWeb()
    const { base, port } = await startRelay()
    startTunnel(port)
    expect(await online(base)).toBe(true)
    const stream = openStream(`${base}/n/node-a/api/events`)
    expect(await stream.response).toMatchObject({ status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } })
    expect((await stream.next())?.toString()).toBe(': connected\n\n')
    for (const kind of ['first', 'second']) {
      local.stream()!.write(`data: {"kind":"${kind}"}\n\n`)
      expect((await stream.next())?.toString()).toBe(`data: {"kind":"${kind}"}\n\n`)
    }
    local.stream()!.end()
    expect(await stream.ended).toBe('complete')
  })

  it('passes a Range request through and returns the 206 answer with its Content-Range', async () => {
    local = await startLocalWeb({ fileBytes: pattern(300_000) })
    const { base, port } = await startRelay()
    startTunnel(port)
    expect(await online(base)).toBe(true)
    const reply = await exchange(`${base}/n/node-a/api/evidence/sample/7d2c`, { headers: { Range: 'bytes=1000-1999' } })
    expect(reply.status).toBe(206)
    expect(reply.headers).toMatchObject({ 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes', 'content-length': '1000', 'content-range': 'bytes 1000-1999/300000' })
    expect(reply.body.equals(local.file.bytes.subarray(1000, 2000))).toBe(true)
  })

  // Regression: one whole file in one frame would pass the 1 MiB frame limit of the relay, and a file sent
  // without a pause would pile up on this device while the browser reads none of it.
  it('streams a large answer in small frames and lets the local answer wait while the browser reads none', async () => {
    local = await startLocalWeb({ fileBytes: pattern(64 * RELAY_STREAM_WINDOW_BYTES) })
    const { base, port } = await startRelay()
    startTunnel(port)
    expect(await online(base)).toBe(true)
    const stream = openStream(`${base}/n/node-a/api/evidence/sample/7d2c`)
    expect((await stream.response).status).toBe(200)
    const received: Buffer[] = [(await stream.next())!]
    stream.pause()
    await sleep(500)
    const stalled = local.file.written
    await sleep(200)
    expect(local.file.written).toBe(stalled)
    expect(stalled).toBeLessThan(local.file.bytes.length)
    stream.resume()
    for (let chunk = await stream.next(); chunk; chunk = await stream.next()) received.push(chunk)
    expect(await stream.ended).toBe('complete')
    expect(Buffer.concat(received).equals(local.file.bytes)).toBe(true)
  }, 30000)

  it('answers 502 when the web service cannot be reached', async () => {
    local = await startLocalWeb()
    const { base, port } = await startRelay()
    startTunnel(port)
    expect(await online(base)).toBe(true)
    await local.close()
    const reply = await exchange(`${base}/n/node-a/api/echo`)
    expect(reply).toMatchObject({ status: 502, text: '{"error":"upstream_failed"}' })
  })

  it('ends the local request at once when the browser goes away, and every local request when the relay connection drops', async () => {
    local = await startLocalWeb()
    const { base, port } = await startRelay()
    startTunnel(port)
    expect(await online(base)).toBe(true)
    // Ten browsers in a row close their page while the event stream is open. Each local stream ends at once and
    // the relay connection carries on: the device answers nothing to an abort, so none of these cancellations
    // can count against the connection.
    for (let count = 0; count < 10; count += 1) {
      const dropped = openStream(`${base}/n/node-a/api/events`)
      await dropped.response
      const closed = local.seen.at(-1)!.closed
      dropped.drop()
      await closed
    }
    expect(logs.filter(line => line.includes('reconnecting'))).toHaveLength(0)
    expect((await exchange(`${base}/n/node-a/api/echo`)).status).toBe(200)

    const kept = [openStream(`${base}/n/node-a/api/events`), openStream(`${base}/n/node-a/api/events`)]
    await Promise.all(kept.map(stream => stream.response))
    const before = local.seen.slice(-2).map(request => request.closed)
    await closeRelay()
    await Promise.all(before)
    expect(await Promise.all(kept.map(stream => stream.ended))).toEqual(['dropped', 'dropped'])
  })
})

describe('Connection lifecycle', () => {
  it('connects with the credential and the device name read at that moment, and tries again when a connection cannot be made', async () => {
    const scripted = await startScriptedRelay()
    fakeTimers()
    local = await startLocalWeb()
    // A daemon whose config cannot be read for one attempt has no name to announce. It must not give up for good.
    let envName: RelayTunnelOptions['envName'] = () => { throw new Error('config unreadable') }
    startTunnel(scripted.port, { envName: () => envName() })
    expect(await settle(() => logs.includes('warn relay tunnel: could not connect (config unreadable); retrying in 1s'))).toBe(true)
    expect(scripted.peers).toHaveLength(0)
    // The next attempt reads the name again and connects as it.
    envName = () => 'studio'
    await vi.advanceTimersByTimeAsync(1500)
    expect(await settle(() => scripted.peers.length === 1)).toBe(true)
    expect(scripted.upgrades).toEqual([{ url: `${RELAY_CONNECT_PATH}?v=${RELAY_PROTOCOL_VERSION}`, headers: expect.objectContaining({
      authorization: `Bearer ${token}`, 'x-wrenyard-node': 'studio', 'x-wrenyard-version': '2.0.0' }) }])
    expect(logs).toContain(`info relay tunnel: connected to ${relayUrl} as "studio"`)
    await scripted.close()
  })

  it('stops reconnecting for good when another connection takes over the device name', async () => {
    fakeTimers()
    local = await startLocalWeb()
    const { base, port } = await startRelay()
    startTunnel(port)
    expect(await online(base)).toBe(true)
    const successor = await FakeDevice.connect(base, token, 'node-a')
    expect(await settle(() => logs.includes('warn relay tunnel: another connection took over this device name; this process stays off the relay until it restarts'))).toBe(true)
    await successor.close()
    // Minutes pass, with time for any attempt in between: the name stays free, because this process never connects again.
    await passTime(10_000)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect((await health(base)).nodes).toEqual([])
  })

  it('reconnects on its own after the relay restarts, waiting longer after every failed try', async () => {
    fakeTimers()
    local = await startLocalWeb()
    const { base, port } = await startRelay()
    startTunnel(port)
    expect(await online(base)).toBe(true)
    await closeRelay()
    // A listener that cuts every connection counts the tries and makes each one fail.
    let tries = 0
    const cutter = createServer()
    cutter.on('connection', socket => { tries += 1; socket.destroy() })
    await listen(cutter, port)
    expect(await settle(() => retries() === 1)).toBe(true)
    // The first retry comes after 1 s, give or take the jitter: not before 0.75 s, by 1.25 s.
    await vi.advanceTimersByTimeAsync(750)
    expect(tries).toBe(0)
    await vi.advanceTimersByTimeAsync(500)
    expect(await settle(() => tries === 1)).toBe(true)
    expect(await settle(() => retries() === 2)).toBe(true)
    // The second after 2 s.
    await vi.advanceTimersByTimeAsync(1050)
    expect(tries).toBe(1)
    await vi.advanceTimersByTimeAsync(1400)
    expect(await settle(() => tries === 2)).toBe(true)
    expect(await settle(() => retries() === 3)).toBe(true)
    // The third after 4 s.
    await vi.advanceTimersByTimeAsync(1800)
    expect(tries).toBe(2)
    await vi.advanceTimersByTimeAsync(3000)
    expect(await settle(() => tries === 3 && retries() === 4)).toBe(true)
    // The relay is back on its port: the next try gets through and the device is online again.
    await closeServer(cutter)
    const restarted = await startRelay({ port })
    expect(await advanceUntil(() => onlineAt(restarted.base), 30_000, 2000)).toBe(true)
    expect(tries).toBe(3)
  }, 20000)

  it('retries a refused credential at the long interval only and warns about it once', async () => {
    fakeTimers()
    local = await startLocalWeb()
    // The relay expects another credential, so it refuses the upgrade with 401.
    const refused = await startRelay({ credential: otherToken })
    startTunnel(refused.port)
    expect(await settle(() => logs.includes('warn relay tunnel: the relay refused the credential; retrying every 60 seconds'))).toBe(true)
    const refusals = () => relayLogs.filter(line => line === 'relay: upgrade rejected status=401').length
    // The retry comes after a minute, give or take the jitter: no second refusal before 47 s, one by 73 s.
    await passTime(47_000)
    expect(refusals()).toBe(1)
    await passTime(26_000)
    expect(await settle(() => refusals() === 2)).toBe(true)
    // The credential is fixed on the relay: the next retry gets through, and the warning was not repeated.
    const port = relay!.port
    await closeRelay()
    const fixed = await startRelay({ port })
    expect(await advanceUntil(() => onlineAt(fixed.base), 100_000, 5000)).toBe(true)
    expect(logs.filter(line => line.includes('refused the credential'))).toHaveLength(1)
    expect(logs).toContain(`info relay tunnel: connected to ${relayUrl} as "node-a"`)
  }, 20000)

  it('pings the relay every 20 seconds, answers its ping, and drops a relay that stays silent for 60 seconds', async () => {
    const scripted = await startScriptedRelay()
    fakeTimers()
    local = await startLocalWeb()
    startTunnel(scripted.port)
    expect(await settle(() => scripted.peers.length === 1)).toBe(true)
    await vi.advanceTimersByTimeAsync(RELAY_HEARTBEAT_MS)
    expect(await settle(() => scripted.frames.some(frame => frame.type === 'ping'))).toBe(true)
    scripted.peers[0]!.send(encodeRelayFrame({ type: 'ping', at: 7 }))
    expect(await settle(() => scripted.frames.some(frame => frame.type === 'pong' && frame.at === 7))).toBe(true)
    // The relay answers nothing from here on: 60 seconds after its last frame the connection is dropped and remade.
    await vi.advanceTimersByTimeAsync(RELAY_IDLE_TIMEOUT_MS)
    expect(await settle(() => logs.includes('warn relay tunnel: the relay fell silent; reconnecting'))).toBe(true)
    expect(await advanceUntil(async () => scripted.peers.length === 2, 5000, 1000)).toBe(true)
    await scripted.close()
  })

  it('sends nothing more for a stream once the relay aborted it', async () => {
    const scripted = await startScriptedRelay()
    local = await startLocalWeb()
    startTunnel(scripted.port)
    expect(await settle(() => scripted.peers.length === 1)).toBe(true)
    const peer = scripted.peers[0]!
    peer.send(encodeRelayFrame({ type: 'req', id: 4, method: 'GET', path: '/api/events', headers: [], body: false }))
    expect(await settle(() => local!.stream() !== undefined && scripted.frames.some(frame => frame.type === 'res' && frame.id === 4)
      && (scripted.bodies.get(4)?.length ?? 0) > 0)).toBe(true)
    // The browser went away: the relay aborts the exchange and forgets it, so an answer to that abort
    // would name a stream it no longer knows.
    const sent = scripted.frames.length
    const body = scripted.bodies.get(4)!.length
    peer.send(encodeRelayFrame({ type: 'abort', id: 4, reason: 'client_closed' }))
    await local!.seen.at(-1)!.closed
    await sleep(50)
    expect(scripted.frames.slice(sent).filter(frame => 'id' in frame && frame.id === 4)).toEqual([])
    expect(scripted.bodies.get(4)!.length).toBe(body)
    await scripted.close()
  })

  it('refuses a path outside the device API without asking the web service, ignores the host the relay sends, and closes with 1001', async () => {
    const scripted = await startScriptedRelay()
    fakeTimers()
    local = await startLocalWeb()
    startTunnel(scripted.port)
    expect(await settle(() => scripted.peers.length === 1)).toBe(true)
    const peer = scripted.peers[0]!

    peer.send(encodeRelayFrame({ type: 'req', id: 1, method: 'GET', path: '/board/tickets', headers: [['host', 'evil.example']], body: false }))
    expect(await settle(() => scripted.frames.length >= 2)).toBe(true)
    expect(scripted.frames).toEqual([{ type: 'res', id: 1, status: 404, headers: [] }, { type: 'end', id: 1 }])
    expect(local!.seen).toHaveLength(0)

    peer.send(encodeRelayFrame({ type: 'req', id: 2, method: 'POST', path: '/api/echo?x=1', body: true, headers: [
      ['Host', 'evil.example'], ['Origin', appOrigin], ['Connection', 'close, x-hop'], ['X-Hop', '1'], ['Content-Type', 'application/json']] }))
    peer.send(encodeRelayData(2, Buffer.from('{"a":1}')))
    peer.send(encodeRelayFrame({ type: 'end', id: 2 }))
    expect(await settle(() => scripted.frames.some(frame => frame.type === 'end' && frame.id === 2))).toBe(true)
    const seen = local.seen.at(-1)!
    expect(seen.headers.host).toBe('relay.example.com')
    expect(seen.headers).toMatchObject({ origin: appOrigin, 'content-type': 'application/json' })
    expect(seen.headers).not.toHaveProperty('x-hop')
    expect(seen.body.toString()).toBe('{"a":1}')
    expect(scripted.frames.find(frame => frame.type === 'res' && frame.id === 2)).toMatchObject({ status: 200, headers: expect.arrayContaining([['content-type', 'application/json']]) })
    expect(Buffer.concat(scripted.bodies.get(2) ?? []).toString()).toBe('{"method":"POST","url":"/api/echo?x=1"}')

    // A stream still open on the local web service ends with the connection, and nothing connects again.
    peer.send(encodeRelayFrame({ type: 'req', id: 3, method: 'GET', path: '/api/events', headers: [], body: false }))
    expect(await settle(() => local!.stream() !== undefined)).toBe(true)
    const open = local!.seen.at(-1)!.closed
    await tunnel!.close()
    tunnel = undefined
    expect(await settle(() => scripted.closeCodes.length === 1)).toBe(true)
    expect(scripted.closeCodes).toEqual([1001])
    await open
    await passTime(10_000)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(scripted.peers).toHaveLength(1)
    await scripted.close()
  })
})

/** A buffer whose bytes follow a position-dependent pattern, so a lost or reordered chunk cannot pass unnoticed. */
function pattern(size: number): Buffer {
  const bytes = Buffer.allocUnsafe(size)
  for (let index = 0; index < size; index += 1) bytes[index] = (index * 31 + (index >> 8)) % 251
  return bytes
}
