// Peer-to-peer mesh spec, sections 4.4 and 6.1, 6.2, 6.4, 6.5. All sockets are local and all identities are synthetic.
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { createConnection, createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TLSSocket } from 'node:tls'
import { setTimeout as delay } from 'node:timers/promises'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MeshDirectoryEntry, MeshHealth } from '@wrenyard/protocol/mesh'
import { closeServer, listen } from '../../../tests/spec/_sandbox.ts'
import { exchange, openStream, openUpload, type BrowserStream } from '../../relay/tests/fake-browser.ts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { deriveMeshKey, meshFor } from '../lib/mesh/index.mts'
import { requestLan } from '../lib/mesh/lan-http.mts'
import { startWebServer } from '../lib/server/web-server.mts'

const token = 'synthetic-shared-mesh-token-for-lan-tests'
const psk = deriveMeshKey(token, 'lanPsk')
const appOrigin = 'https://app.example.org'
const loopbackToken = 'synthetic-loopback-token-for-lan-tests'
const publicUrl = 'https://node-a.example.com'
const teamDomain = 'example.cloudflareaccess.com'
const aud = 'web-app'
const ids = {
  a: '11111111-1111-4111-8111-111111111111', b: '22222222-2222-4222-8222-222222222222',
  c: '33333333-3333-4333-8333-333333333333', d: '44444444-4444-4444-8444-444444444444',
}
const cleanup: (() => Promise<void>)[] = []
let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wy-mesh-lan-'))
  vi.stubEnv('WRENYARD_WEB_PORT', '0')
  vi.stubEnv('WRENYARD_STATE_HOME', root)
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
})

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(root, { recursive: true, force: true })
})

async function startNode(name: keyof typeof ids, options: {
  port?: number; enabled?: boolean; publicUrl?: string; ipv4Addresses?: () => string[]
  api?: (req: IncomingMessage, res: ServerResponse) => void
  observe?: (req: IncomingMessage, res: ServerResponse) => void
} = {}) {
  const nodeId = ids[name]
  const envName = `node-${name}`
  const stateRoot = join(root, envName)
  const { nodes, web } = normalizeWrenyardServiceConfig({
    web: { allowedOrigins: [appOrigin], loopbackToken, ...(options.publicUrl && { cfAccess: { teamDomain, aud } }) },
    nodes: { meshToken: token, lan: { enabled: options.enabled ?? true, port: options.port ?? 47822 }, publicUrl: options.publicUrl },
  }, { configDir: root })
  // Bind ephemeral ports for the in-process nodes. The occupied-port case uses a real configured port.
  if (options.port === undefined) nodes!.mesh!.lan.port = 0
  const warnings: string[] = []
  const mesh = meshFor(nodes, { nodeId, envName: () => envName, version: '2.0.0', stateRoot, web,
    log: (level, message) => { if (level === 'warn') warnings.push(message) },
    interfaces: () => (options.ipv4Addresses?.() ?? ['127.0.0.1']).map(address => ({ address, netmask: '255.0.0.0' })),
    reach: () => 'http://127.0.0.1:9',
  })!
  if (options.observe) {
    const start = mesh.lan!.start.bind(mesh.lan)
    vi.spyOn(mesh.lan!, 'start').mockImplementation(route => start((req, res) => {
      options.observe!(req, res)
      route(req, res)
    }))
  }
  const server = options.api ? undefined : await startWebServer({ web, nodes, mesh, nodeId, envName,
    ipcPath: join(root, 'unused.sock'), workspace: () => stateRoot, warn: error => { throw error },
  })
  if (options.api) await mesh.lan!.start(options.api)
  mesh.start(server?.status ?? { port: null })
  const stop = async () => { await mesh.close(); await server?.close() }
  cleanup.push(stop)
  return { nodeId, mesh, server, base: server?.status.url, address: mesh.directory.self().lanUrls[0], warnings, stop }
}
type TestNode = Awaited<ReturnType<typeof startNode>>

function entry(node: TestNode, change: Partial<MeshDirectoryEntry> = {}): MeshDirectoryEntry {
  return { ...node.mesh.directory.self(), ageMs: 0, ...change }
}

async function health(node: TestNode, headers?: Record<string, string>): Promise<{ mesh: MeshHealth }> {
  const reply = await exchange(`${node.base}/api/health`, { headers })
  expect(reply.status).toBe(200)
  return JSON.parse(reply.text)
}

async function reaches(node: TestNode, other: TestNode): Promise<boolean> {
  return (await health(node)).mesh.nodes.some(entry => entry.nodeId === other.nodeId && entry.reach === 'lan')
}

async function settle(condition: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + 2000
  while (performance.now() < deadline) {
    if (await condition()) return
    await delay(10)
  }
  expect(await condition()).toBe(true)
}

function lanGet(address: string, path: string, key = psk) {
  return new Promise<{ status?: number; text: string; cipher: string }>((resolve, reject) => {
    const req = requestLan(key, new URL(path, address), {}, res => {
      const cipher = (res.socket as TLSSocket).getCipher().name
      let text = ''
      res.setEncoding('utf8').on('data', chunk => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, text, cipher }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

async function accessHeaders() {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const kid = 'lan-test-key'
  const issuer = `https://${teamDomain}`
  const keys = [{ ...await exportJWK(publicKey), kid, alg: 'RS256' }]
  vi.stubGlobal('fetch', async (url: URL) => {
    expect(String(url)).toBe(`${issuer}/cdn-cgi/access/certs`)
    return Response.json({ keys })
  })
  const jwt = await new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid }).setIssuer(issuer).setAudience(aud).setExpirationTime('1h').sign(privateKey)
  return { Host: new URL(publicUrl).host, 'Cf-Access-Jwt-Assertion': jwt, Origin: appOrigin }
}

describe('ST-1 authenticated LAN listeners and neighbors', () => {
  it('exchanges directories after a one-sided introduction and encrypts the HTTP exchange', async () => {
    const a = await startNode('a'), b = await startNode('b')
    b.mesh.directory.merge([{ nodeId: ids.c, envName: 'node-c', version: '2.0.0', ageMs: 0, lanUrls: [], revision: 1 }])
    const traffic: Buffer[] = []
    const sockets = new Set<ReturnType<typeof createConnection>>()
    const bridge = createServer(incoming => {
      const outgoing = createConnection({ host: '127.0.0.1', port: Number(new URL(b.address!).port) })
      for (const [from, to] of [[incoming, outgoing], [outgoing, incoming]] as const) {
        sockets.add(from)
        from.on('data', chunk => { traffic.push(chunk) })
        from.on('error', () => to.destroy())
        from.on('close', () => { sockets.delete(from); to.destroy() })
        from.pipe(to)
      }
    })
    const port = await listen(bridge)
    cleanup.push(async () => { for (const socket of sockets) socket.destroy(); await closeServer(bridge) })
    const address = `https://127.0.0.1:${port}`
    // See B's real listener as well as the bridged route, so its self record stays authoritative.
    a.mesh.directory.merge([entry(b, { lanUrls: [address, b.address!] })])
    await settle(async () => await reaches(a, b) && await reaches(b, a))
    const hello = await lanGet(address, '/_mesh/hello')
    expect(hello).toMatchObject({ status: 200, cipher: 'ECDHE-PSK-CHACHA20-POLY1305' })
    expect(JSON.parse(hello.text)).toMatchObject({ record: { nodeId: b.nodeId }, nodes: expect.arrayContaining([expect.objectContaining({ nodeId: a.nodeId })]) })
    expect((await health(a)).mesh.nodes).toEqual(expect.arrayContaining([expect.objectContaining({ nodeId: ids.c })]))
    const wire = Buffer.concat(traffic)
    expect(wire.length).toBeGreaterThan(hello.text.length)
    for (const cleartext of ['/_mesh/hello', 'node-b', b.nodeId, token, psk]) expect(wire.includes(cleartext)).toBe(false)
    for (const path of ['/', '/api', '/api/../', '/_mesh/other', `/n/${a.nodeId}/api/health`]) {
      expect((await lanGet(b.address!, path)).status).toBe(404)
    }
    expect(JSON.parse((await lanGet(b.address!, '/api/health')).text)).toMatchObject({ nodeId: b.nodeId })
    await expect(lanGet(b.address!, '/api/health', deriveMeshKey(`${token}-other`, 'lanPsk'))).rejects.toThrow()
    await expect(exchange(b.address!.replace('https:', 'http:') + '/api/health')).rejects.toThrow()
    await expect(new Promise<void>((resolve, reject) => {
      const req = httpsRequest(new URL('/api/health', b.address), { agent: false }, response => { response.resume(); resolve() })
      req.on('error', reject)
      req.end()
    })).rejects.toThrow()
  })

  it('rejects an address that names a different node and retries on directory and network changes', async () => {
    let addresses = ['127.0.0.1']
    const a = await startNode('a', { ipv4Addresses: () => addresses }), b = await startNode('b'), c = await startNode('c')
    const wrong = entry(b, { lanUrls: [c.address!] })
    a.mesh.directory.merge([wrong])
    // C learns A's introduction only after answering. Its reply must never confirm B.
    await settle(() => c.mesh.directory.entries().some(entry => entry.nodeId === a.nodeId))
    expect(await reaches(a, b)).toBe(false)
    a.mesh.directory.merge([{ ...entry(b), revision: wrong.revision + 1 }])
    await settle(() => reaches(a, b))

    const address = b.address!
    const port = Number(new URL(address).port)
    await b.stop()
    await vi.advanceTimersByTimeAsync(30_000)
    await delay(80)
    expect(await reaches(a, b)).toBe(true)
    await vi.advanceTimersByTimeAsync(30_000)
    await settle(async () => !(await reaches(a, b)))

    await startNode('b', { port })
    expect(await reaches(a, b)).toBe(false)
    addresses = []
    await vi.advanceTimersByTimeAsync(30_000)
    await settle(() => reaches(a, b))
    expect(a.mesh.directory.self().lanUrls).toEqual([])
  })

  it('retries an unreachable directory address after five minutes', async () => {
    const a = await startNode('a', { ipv4Addresses: () => [] }), b = await startNode('b')
    const address = b.address!
    await b.stop()
    a.mesh.directory.merge([entry(b)])
    await delay(50)
    const returned = await startNode('b', { port: Number(new URL(address).port) })
    await vi.advanceTimersByTimeAsync(299_999)
    expect(await reaches(a, returned)).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await settle(() => reaches(a, returned))
  })

  it('skips listening and probing when disabled and still serves requests when the LAN port is taken', async () => {
    const receiver = await startNode('b')
    const available = createServer()
    const disabledPort = await listen(available)
    await closeServer(available)
    const addresses = vi.fn(() => ['127.0.0.1'])
    const disabled = await startNode('a', { port: disabledPort, enabled: false, ipv4Addresses: addresses })
    disabled.mesh.directory.merge([entry(receiver)])
    await vi.advanceTimersByTimeAsync(30_000)
    expect(addresses).not.toHaveBeenCalled()
    await expect(lanGet(`https://127.0.0.1:${disabledPort}`, '/_mesh/hello')).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    expect(await reaches(disabled, receiver)).toBe(false)
    expect(receiver.mesh.directory.entries().map(entry => entry.nodeId)).toEqual([receiver.nodeId])
    expect(disabled.mesh.directory.self().lanUrls).toEqual([])

    const occupied = createServer().listen(0, '0.0.0.0')
    await once(occupied, 'listening')
    cleanup.push(() => closeServer(occupied))
    const { port } = occupied.address() as AddressInfo
    const degraded = await startNode('c', { port })
    expect(degraded.warnings.filter(message => message.includes('mesh LAN'))).toEqual(['mesh LAN: listener unavailable (EADDRINUSE)'])
    expect(degraded.mesh.directory.self().lanUrls).toEqual([])
    degraded.mesh.directory.merge([entry(receiver)])
    await settle(() => reaches(degraded, receiver))
    expect((await exchange(`${degraded.base}/n/${receiver.nodeId}/api/health`)).status).toBe(200)
  })
})

describe('ST-2 loopback proxy', () => {
  it('grants CORS once on the loopback, handles preflight and keeps public and LAN ingress from relaying over LAN', async () => {
    const a = await startNode('a', { publicUrl }), b = await startNode('b')
    a.mesh.directory.merge([entry(b)])
    await settle(() => reaches(a, b))
    const path = `/n/${b.nodeId}/api/health`
    const origin = { Origin: appOrigin, 'Sec-Fetch-Site': 'cross-site' }
    expect((await exchange(`${a.base}${path}`, { headers: origin })).status).toBe(401)
    const headers = { ...origin, Authorization: `Bearer ${loopbackToken}` }
    const result = await exchange(`${a.base}${path}`, { headers })
    expect(result.status).toBe(200)
    expect(JSON.parse(result.text)).toMatchObject({ nodeId: b.nodeId })
    expect(result.rawHeaders.filter((name, index) => index % 2 === 0 && name.toLowerCase() === 'access-control-allow-origin')).toHaveLength(1)
    expect(result.headers).toMatchObject({ 'access-control-allow-origin': appOrigin, 'cross-origin-resource-policy': 'cross-origin' })
    expect((await exchange(`${a.base}${path}`, { method: 'OPTIONS', headers: {
      ...origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Private-Network': 'true',
    } }))).toMatchObject({ status: 204, headers: { 'access-control-allow-origin': appOrigin, 'access-control-allow-private-network': 'true' } })
    for (const method of ['GET', 'OPTIONS']) {
      expect((await exchange(`${a.base}${path}`, { method, headers: { Origin: 'https://unlisted.example.org' } })).status).toBe(403)
    }
    expect((await exchange(`${a.base}${path}`, { headers: { ...headers, 'Cf-Access-Jwt-Assertion': 'injected' } })).status).toBe(403)
    expect(await exchange(`${a.base}/n/${ids.c}/api/health`, { headers })).toMatchObject({ status: 503, text: '{"error":"node_offline"}' })
    const access = await accessHeaders()
    expect((await health(a, access)).mesh.nodes.find(entry => entry.nodeId === b.nodeId)).not.toHaveProperty('reach')
    expect((await exchange(`${a.base}${path}`, { headers: access })).status).toBe(503)
    expect((await lanGet(a.address!, path)).status).toBe(404)
  })

  it('streams uploads, range responses, large downloads and SSE, and stops the remote request on disconnect', async () => {
    const a = await startNode('a')
    const block = Buffer.alloc(64 * 1024, 97)
    const size = 32 * 1024 * 1024
    let received = 0, written = 0
    let uploadAborted = false
    let upstreamHeaders: IncomingMessage['headers'] | undefined
    let events: ServerResponse | undefined
    let closed = false
    const b = await startNode('b', { api: (req, res) => {
      if (req.url === '/api/upload') {
        upstreamHeaders = req.headers
        req.on('data', (chunk: Buffer) => { received += chunk.length })
        req.on('close', () => { if (!req.complete) uploadAborted = true })
        req.on('end', () => { res.end(String(received)) })
      } else if (req.url === '/api/events') {
        events = res
        res.once('close', () => { closed = true })
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Access-Control-Allow-Origin': 'https://upstream.example.org',
          'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin', 'Vary': 'Accept' })
        res.write(': connected\n\n')
      } else if (req.headers.range === 'bytes=1000-1999') {
        res.writeHead(206, { 'Content-Length': '1000', 'Content-Range': `bytes 1000-1999/${size}` }).end(block.subarray(0, 1000))
      } else {
        res.writeHead(200, { 'Content-Length': String(size) })
        function send() {
          while (written < size) {
            written += block.length
            if (!res.write(block)) { res.once('drain', send); return }
          }
          res.end()
        }
        send()
      }
    } })
    a.mesh.directory.merge([entry(b)])
    await settle(() => reaches(a, b))
    const target = `${a.base}/n/${b.nodeId}/api`
    const upload = openUpload(`${target}/upload`, { Origin: appOrigin, Cookie: 'secret=1', Authorization: `Bearer ${loopbackToken}`,
      'Sec-Fetch-Site': 'cross-site', Connection: 'close, x-hop', 'X-Hop': '1', 'Content-Type': 'application/octet-stream' })
    upload.write(block)
    await settle(() => received === block.length)
    expect(upstreamHeaders).toMatchObject({ 'content-type': 'application/octet-stream' })
    for (const name of ['origin', 'cookie', 'authorization', 'sec-fetch-site', 'x-hop']) expect(upstreamHeaders).not.toHaveProperty(name)
    upload.write(block)
    expect(await upload.end()).toMatchObject({ status: 200, text: String(2 * block.length) })
    const interrupted = httpRequest(`${target}/upload`, { method: 'POST' })
    interrupted.on('error', () => {})
    interrupted.write(block)
    await settle(() => received === 3 * block.length)
    interrupted.destroy()
    await settle(() => uploadAborted)

    const partial = await exchange(`${target}/file`, { headers: { Range: 'bytes=1000-1999' } })
    expect(partial).toMatchObject({ status: 206, headers: { 'content-range': `bytes 1000-1999/${size}` }, body: block.subarray(0, 1000) })
    const download = openStream(`${target}/file`)
    expect((await download.response).status).toBe(200)
    let total = (await download.next())!.length
    download.pause()
    await delay(150)
    const stalled = written
    await delay(100)
    expect(written).toBe(stalled)
    expect(written).toBeLessThan(size)
    download.resume()
    for (let chunk = await download.next(); chunk; chunk = await download.next()) total += chunk.length
    expect(await download.ended).toBe('complete')
    expect(total).toBe(size)

    const stream = openStream(`${target}/events`, { headers: { Origin: appOrigin, Authorization: `Bearer ${loopbackToken}` } })
    const response = await stream.response
    expect(response.headers).toMatchObject({ 'access-control-allow-origin': appOrigin, 'cross-origin-resource-policy': 'cross-origin', vary: 'Origin, Accept' })
    expect(response.headers).not.toHaveProperty('cross-origin-opener-policy')
    expect((await stream.next())?.toString()).toBe(': connected\n\n')
    events!.write('data: {"kind":"neighbor"}\n\n')
    expect((await stream.next())?.toString()).toBe('data: {"kind":"neighbor"}\n\n')
    stream.drop()
    await settle(() => closed)
  })
})

function nextEvent(stream: BrowserStream) {
  let pending = ''
  return async () => {
    for (;;) {
      const boundary = pending.indexOf('\n\n')
      if (boundary >= 0) {
        const frame = pending.slice(0, boundary)
        pending = pending.slice(boundary + 2)
        if (frame.startsWith('data: ')) return frame
      } else {
        const chunk = await stream.next()
        if (!chunk) throw new Error('Event stream ended')
        pending += chunk.toString()
      }
    }
  }
}

describe('ST-3 merged LAN event streams', () => {
  it('shares one subscription per neighbor, adjusts to changes and closes after the last opt-in page leaves', async () => {
    const a = await startNode('a')
    let otherEvents: ServerResponse | undefined
    const c = await startNode('c', { observe: (req, res) => {
      if (req.url === '/api/events') otherEvents = res
    } })
    const subscriptions = new Set<ServerResponse>()
    let opened = 0
    const b = await startNode('b', { observe: (req, res) => {
      if (req.url !== '/api/events') return
      opened += 1
      subscriptions.add(res)
      res.once('close', () => subscriptions.delete(res))
    } })
    a.mesh.directory.merge([entry(b)])
    await settle(() => reaches(a, b))
    const first = openStream(`${a.base}/api/events?lan=1`), second = openStream(`${a.base}/api/events?lan=1`)
    const localOnly = openStream(`${a.base}/api/events`)
    await Promise.all([first.response, second.response, localOnly.response])
    const firstEvent = nextEvent(first), secondEvent = nextEvent(second), localEvent = nextEvent(localOnly)
    await settle(() => subscriptions.size === 1)
    expect(opened).toBe(1)

    a.mesh.directory.merge([entry(c)])
    await settle(() => reaches(a, c))
    const remote = [...subscriptions][0]!
    remote.write('data: {"kind":"node-')
    await delay(30)
    // C's event must land even while B has written only half a frame.
    await settle(() => !!otherEvents)
    c.server!.broadcast({ kind: 'node-c' })
    expect(await firstEvent()).toBe('data: {"kind":"node-c"}')
    expect(await secondEvent()).toBe('data: {"kind":"node-c"}')
    remote.write('b"}\n\n')
    expect(await firstEvent()).toBe('data: {"kind":"node-b"}')
    expect(await secondEvent()).toBe('data: {"kind":"node-b"}')
    a.server!.broadcast({ kind: 'local' })
    expect(await localEvent()).toBe('data: {"kind":"local"}')
    expect(await secondEvent()).toBe('data: {"kind":"local"}')

    first.drop()
    remote.write('data: {"kind":"still-open"}\n\n')
    expect(await secondEvent()).toBe('data: {"kind":"still-open"}')
    const record = entry(b)
    a.mesh.directory.merge([{ ...record, lanUrls: [], revision: record.revision + 1 }])
    await settle(() => subscriptions.size === 0)
    a.mesh.directory.merge([{ ...record, revision: record.revision + 2 }])
    await settle(() => subscriptions.size === 1)
    expect(opened).toBe(2)
    second.drop()
    await settle(() => subscriptions.size === 0)
    localOnly.drop()
  })
})
