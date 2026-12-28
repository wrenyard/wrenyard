// Source: Bot Harness permissions and connectors spec, sections 5.5 and 13.4 F.
// Both nodes run the production web routing and transports on isolated loopback ports.
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MESH_CALL_PATH } from '@wrenyard/protocol/mesh'
import { MESH_REQUEST_HOST } from '@wrenyard/protocol/relay'
import { exchange } from '../../relay/tests/fake-browser.ts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { deriveMeshKey, meshFor } from '../lib/mesh/index.mts'
import { requestLan } from '../lib/mesh/lan-http.mts'
import { startWebServer } from '../lib/server/web-server.mts'

const token = 'synthetic-shared-token-for-device-calls'
const gatewayOrigin = 'https://gateway.example.org'
const ids = {
  a: '11111111-1111-4111-8111-111111111111',
  b: '22222222-2222-4222-8222-222222222222',
  c: '33333333-3333-4333-8333-333333333333',
}
const ports = new Map<string, string>()
const cleanup: Array<() => Promise<void>> = []
let root: string
let now: number

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wy-mesh-call-'))
  vi.stubEnv('WRENYARD_WEB_PORT', '0')
  vi.stubEnv('WRENYARD_STATE_HOME', root); vi.stubEnv('WRENYARD_CONFIG_HOME', join(root, 'config'))
  now = Date.now()
})

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  ports.clear()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

async function startNode(name: keyof typeof ids, { lan = false, gateway = false, seed = false, legacy = false } = {}) {
  const nodeId = ids[name]
  const stateRoot = join(root, name)
  const { nodes, web } = normalizeWrenyardServiceConfig({
    web: gateway ? { cfAccess: { teamDomain: 'example.cloudflareaccess.com', aud: 'web-app' } } : {},
    nodes: { meshToken: token, lan: { enabled: lan }, ...(gateway && { publicUrl: gatewayOrigin }), seeds: seed ? [gatewayOrigin] : [] },
  }, { configDir: root })
  nodes!.mesh!.lan.port = 0
  const logs: string[] = []
  const mesh = meshFor(nodes, { nodeId, stateRoot, web, envName: () => `node-${name}`, version: '2.0.0', now: () => now,
    log: (_level, message) => logs.push(message), interfaces: () => [{ address: '127.0.0.1', netmask: '255.0.0.0' }],
    reach: origin => ports.get(origin) ?? 'http://127.0.0.1:9',
  })!
  // An older peer still speaks the same tunnel protocol and serves ordinary HTTP with Web Access.
  const webMesh = legacy ? { health: mesh.health.bind(mesh), lan: mesh.lan, gateway: mesh.gateway } : mesh
  const server = await startWebServer({ web, nodes, mesh: webMesh, nodeId, envName: `node-${name}`, workspace: () => root,
    ipcPath: join(root, 'unused.sock'), warn: error => { throw error } })
  const base = server.status.url!
  if (gateway) ports.set(gatewayOrigin, base)
  mesh.start(server.status)
  async function stop() {
    await mesh.close()
    await server.close()
  }
  cleanup.push(stop)
  return { mesh, nodeId, base, address: mesh.directory.self().lanUrls[0]!, stop, logs }
}

type TestNode = Awaited<ReturnType<typeof startNode>>

async function introduce(a: TestNode, b: TestNode) {
  a.mesh.directory.merge([{ ...b.mesh.directory.self(), ageMs: 0 }])
  await vi.waitFor(() => expect(a.mesh.lan?.online(b.nodeId)).toBe(true))
}

function signed(body: Buffer, { target = ids.b, time = now, key = deriveMeshKey(token, 'call') } = {}) {
  const nonce = randomBytes(16).toString('hex')
  const hash = createHash('sha256').update(body).digest('hex')
  const signature = createHmac('sha256', key).update(JSON.stringify(['1', ids.a, target, String(time), nonce, hash])).digest('hex')
  return { 'content-type': 'application/json', 'x-wrenyard-mesh-call-version': '1',
    'x-wrenyard-mesh-call-from': ids.a, 'x-wrenyard-mesh-call-to': target, 'x-wrenyard-mesh-call-time': String(time),
    'x-wrenyard-mesh-call-nonce': nonce, 'x-wrenyard-mesh-call-signature': signature }
}

function postLan(node: TestNode, body: Buffer, headers: Record<string, string>) {
  return new Promise<{ status: number | undefined; text: string }>((resolve, reject) => {
    const req = requestLan(deriveMeshKey(token, 'lanPsk'), new URL(MESH_CALL_PATH, node.address), { method: 'POST', headers }, res => {
      let text = ''
      res.setEncoding('utf8').on('data', chunk => { text += chunk })
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

async function expectOffline(caller: TestNode, nodeId: string) {
  const start = performance.now()
  await expect(caller.mesh.calls.call(nodeId, 'capabilities')).resolves.toMatchObject({ ok: false, error: 'node_offline' })
  expect(performance.now() - start).toBeLessThan(500)
}

describe('Authenticated device calls', () => {
  it('queries a LAN neighbor and returns offline as soon as the stopped listener refuses the connection', async () => {
    const a = await startNode('a', { lan: true })
    const b = await startNode('b', { lan: true })
    await introduce(a, b)
    await expect(a.mesh.calls.call(b.nodeId, 'capabilities')).resolves.toEqual({ ok: true, result: { version: '2.0.0', methods: ['capabilities'] } })
    await b.stop()
    await expectOffline(a, b.nodeId)
    await expectOffline(a, b.nodeId)
  })

  it('calls a device connected to the local gateway without a web identity and returns offline on disconnect', async () => {
    const a = await startNode('a', { gateway: true })
    const b = await startNode('b', { seed: true })
    b.mesh.calls.register('echo', (params, caller) => ({ params, sender: caller.nodeId }))
    await vi.waitFor(() => expect(a.mesh.gateway?.online(b.nodeId)).toBe(true))
    await expect(a.mesh.calls.call(b.nodeId, 'capabilities')).resolves.toEqual({ ok: true, result: { version: '2.0.0', methods: ['capabilities', 'echo'] } })
    // Concurrent replies larger than the credit window exercise the same flow control as browser requests.
    const params = 'x'.repeat(200 * 1024)
    b.mesh.calls.register('repeat', input => String(input).repeat(2))
    await expect(Promise.all([a.mesh.calls.call(b.nodeId, 'repeat', params), a.mesh.calls.call(b.nodeId, 'echo', params)])).resolves.toEqual([
      { ok: true, result: params.repeat(2) }, { ok: true, result: { params, sender: a.nodeId } },
    ])
    await b.stop()
    await vi.waitFor(() => expect(a.mesh.gateway?.online(b.nodeId)).toBe(false))
    await expectOffline(a, b.nodeId)
    await expectOffline(a, ids.c)
  })

  it('rejects the wrong key, tampering, expired timestamps and a different target without executing a capability', async () => {
    const b = await startNode('b', { lan: true })
    const handler = vi.fn(() => 'done')
    b.mesh.calls.register('inspect', handler)
    const body = Buffer.from('{"method":"inspect","params":{"value":"original"}}')
    const wrongKey = deriveMeshKey(`${token}-different`, 'call')
    const tampered = Buffer.from(body.toString().replace('original', 'modified'))
    const cases = [
      { body, headers: signed(body, { key: wrongKey }), error: 'unauthorized' },
      { body: tampered, headers: signed(body), error: 'unauthorized' },
      { body, headers: signed(body, { time: now - 300_001 }), error: 'clock_skew' },
      { body, headers: signed(body, { target: ids.c }), error: 'unauthorized' },
      { body, headers: { 'content-type': 'application/json' }, error: 'unauthorized' },
    ]
    for (const request of cases) {
      const reply = await postLan(b, request.body, request.headers)
      expect(reply, request.error).toEqual({ status: 401, text: JSON.stringify({ error: request.error }) })
    }
    expect(handler).not.toHaveBeenCalled()
  })

  it('executes exactly once across concurrent deliveries and a receiver restart', async () => {
    const b = await startNode('b', { lan: true })
    const handler = vi.fn(() => 'done')
    b.mesh.calls.register('inspect', handler)
    const body = Buffer.from('{"method":"inspect","params":null}')
    const headers = signed(body, { time: now + 300_000 })
    const replies = await Promise.all([postLan(b, body, headers), postLan(b, body, headers)])
    expect(replies.map(reply => reply.status).sort()).toEqual([200, 409])
    expect(replies.find(reply => reply.status === 409)?.text).toBe('{"error":"replay"}')
    await b.stop()
    now += 600_000
    const restarted = await startNode('b', { lan: true })
    restarted.mesh.calls.register('inspect', handler)
    await expect(postLan(restarted, body, headers)).resolves.toEqual({ status: 409, text: '{"error":"replay"}' })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('keeps signed calls on the registered capability endpoint and web requests behind their existing access check', async () => {
    const a = await startNode('a', { gateway: true })
    const b = await startNode('b', { seed: true })
    await vi.waitFor(() => expect(a.mesh.gateway?.online(b.nodeId)).toBe(true))
    const body = Buffer.from('{"method":"ticket.list","params":{}}')
    const headers = signed(body)
    await expect(exchange(`${b.base}/api/rpc`, { method: 'POST', body, headers: { ...headers, Host: MESH_REQUEST_HOST } })).resolves.toMatchObject({ status: 401 })
    await expect(exchange(`${a.base}/n/${b.nodeId}/api/rpc`, { method: 'POST', body, headers: { ...headers, Host: new URL(gatewayOrigin).host } })).resolves.toMatchObject({ status: 401 })
    await expect(a.mesh.calls.call(b.nodeId, 'ticket.list')).resolves.toMatchObject({ ok: false, error: 'method_not_found' })
    for (const Host of [new URL(a.base).host, new URL(gatewayOrigin).host]) {
      await expect(exchange(`${a.base}${MESH_CALL_PATH}`, { method: 'POST', body, headers: { ...headers, Host } })).resolves.toMatchObject({ status: 404 })
    }
    await expect(exchange(`${a.base}/n/${b.nodeId}${MESH_CALL_PATH}`, { method: 'POST', body, headers })).resolves.toMatchObject({ status: 404 })
  })

  it('reports why an older peer cannot answer on either route', async () => {
    const a = await startNode('a', { lan: true, gateway: true })
    const b = await startNode('b', { seed: true, legacy: true })
    const c = await startNode('c', { lan: true, legacy: true })
    await vi.waitFor(() => expect(a.mesh.gateway?.online(b.nodeId)).toBe(true))
    await introduce(a, c)
    for (const peer of [b, c]) {
      await expect(a.mesh.calls.call(peer.nodeId, 'capabilities')).resolves.toMatchObject({ ok: false, error: 'version_too_old', message: expect.stringContaining('too old') })
    }
  })

  it('enforces the incoming size limit and keeps credentials and request contents out of logs', async () => {
    const b = await startNode('b', { lan: true })
    const content = 'synthetic request content for one call'
    const handler = vi.fn(() => { throw new Error(content) })
    b.mesh.calls.register('inspect', handler)
    const body = Buffer.from(JSON.stringify({ method: 'inspect', params: content }))
    const headers = signed(body)
    const limit = 256 * 1024
    const tooLarge = Buffer.concat([body, Buffer.alloc(limit + 1 - body.length, 32)])
    await expect(postLan(b, tooLarge, signed(tooLarge))).resolves.toMatchObject({ status: 413 })
    expect(handler).not.toHaveBeenCalled()
    const boundary = tooLarge.subarray(0, limit)
    const boundaryHeaders = signed(boundary)
    await expect(postLan(b, boundary, boundaryHeaders)).resolves.toEqual({ status: 500, text: '{"error":"call_failed"}' })
    expect(handler).toHaveBeenCalledOnce()
    const logs = b.logs.join('\n')
    expect(logs).toContain(`mesh call: from=${ids.a} method=inspect result=call_failed`)
    for (const value of [token, deriveMeshKey(token, 'call').toString('hex'), headers['x-wrenyard-mesh-call-signature'],
      boundaryHeaders['x-wrenyard-mesh-call-signature'], content, body.toString()]) expect(logs).not.toContain(value)
  })

  it('aborts early with timeout when a per-call timeoutMs is provided', async () => {
    const a = await startNode('a', { gateway: true })
    const b = await startNode('b', { seed: true })
    await vi.waitFor(() => expect(a.mesh.gateway?.online(b.nodeId)).toBe(true))
    b.mesh.calls.register('slow', () => new Promise((resolve) => {
      const timer = setTimeout(() => resolve('late'), 5_000)
      timer.unref?.()
    }))
    const started = performance.now()
    const reply = await a.mesh.calls.call(b.nodeId, 'slow', {}, { timeoutMs: 80 })
    const elapsed = performance.now() - started
    expect(reply).toMatchObject({ ok: false, error: 'timeout' })
    expect(elapsed).toBeLessThan(1_000)
  })
})
