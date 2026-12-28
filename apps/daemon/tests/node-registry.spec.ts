// Source: Unified peer view and layered transport spec, sections 3.2, 3.3 and 4.4; self-hosted relay and daemon
// outbound tunnel spec, sections 5.2, 5.3 and 9; full peer-to-peer mesh spec, sections 4.1 to 4.5 and 9.
// Every address and credential below is synthetic.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { INVALID_PARAMS } from '@wrenyard/protocol/common'
import { isTransientWrenyardRuntime } from '@wrenyard/paths'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Sandbox } from '../../../tests/spec/_sandbox.ts'
import { resolveEnvName } from '../lib/config/env-name.mts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { deriveMeshKey, loadOrCreateNodeId, meshFor } from '../lib/mesh/index.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { MethodParams, MethodResult, WrenyardMethod } from '../lib/protocol/registry.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { relayTunnelFor, type RelayTunnel, type RelayTunnelOptions } from '../lib/server/relay-tunnel.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { startWebServer } from '../lib/server/web-server.mts'
import { fixedBudget } from './resource-fixtures.ts'

const suiteVersion: string = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version
const relayUrl = 'https://relay.example.org'
/** A synthetic shared credential: long enough for the relay, and it must never leave the daemon. */
const relayToken = 'relay-spec-token-6f1c2d3e4a5b6c7d8e9f0a1b2c3d'
/** What a device needs beside the relay switch: the web service verifies Access and allows the relay's origin. */
const access = { allowedOrigins: ['https://app.example.org', relayUrl], cfAccess: { teamDomain: 'example.cloudflareaccess.com', aud: 'web-app' } }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const publicUrl = 'https://node-a.example.com'
const trackerUrl = 'https://tracker.example.com'
/** A synthetic shared credential of the mesh. It never leaves the daemon; only the subkeys derived from it do. */
const meshToken = 'mesh-spec-token-5e1d4c3b2a697887a6b5c4d3e2f1a0b9c'
const cfAccess = access.cfAccess
/** The four subkeys a device derives from the credential, in the hexadecimal form a Bearer carries. */
const meshKeys = (['connect', 'tracker', 'lanPsk', 'discovery'] as const).map(purpose => deriveMeshKey(meshToken, purpose).toString('hex'))

/** Every WebSocket the tunnel opens, recorded instead of connected: `ws` is replaced for this file, so the relay is never reached. */
const { sockets, FakeWebSocket } = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  const sockets: FakeWebSocket[] = []
  class FakeWebSocket extends EventEmitter {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSING = 2
    static readonly CLOSED = 3
    readyState = FakeWebSocket.CONNECTING
    constructor(readonly url: string, readonly options?: { headers?: Record<string, string> }) { super(); sockets.push(this) }
    send(): void {}
    close(): void { this.readyState = FakeWebSocket.CLOSED; this.emit('close', 1000) }
    terminate(): void { this.readyState = FakeWebSocket.CLOSED; this.emit('close', 1006) }
  }
  return { sockets, FakeWebSocket }
})
vi.mock('ws', async importOriginal => ({ ...await importOriginal<typeof import('ws')>(), WebSocket: FakeWebSocket }))
const normalize = (config: Record<string, unknown>) => normalizeWrenyardServiceConfig({ workspace: { root: tmpdir() }, ...config }, { configDir: tmpdir() })

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

function send(url: URL) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = httpRequest(url, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

/**
 * Starts, in-process, what the daemon wires around its identity: the web listener and, once the credential is
 * configured, the mesh directory, both on the node config the daemon would normalize from `config`. `fetch` is
 * replaced so any network call is recorded. A `stateRoot` of a previous start keeps its identity and directory.
 */
async function startNode(config: Record<string, unknown>, stateRoot = mkdtempSync(join(tmpdir(), 'wy-nodes-'))) {
  const root = stateRoot
  vi.stubEnv('WRENYARD_WEB_PORT', '0')
  vi.stubEnv('WRENYARD_STATE_HOME', root); vi.stubEnv('WRENYARD_CONFIG_HOME', join(root, 'config'))
  const fetchMock = vi.fn(() => Promise.reject(new Error('unexpected network request')))
  vi.stubGlobal('fetch', fetchMock)
  const { nodes } = normalizeWrenyardServiceConfig(config, { configDir: root })
  const nodeId = await loadOrCreateNodeId(root)
  const mesh = meshFor(nodes, { nodeId, envName: () => 'studio', version: suiteVersion, stateRoot: root, log: () => {} })
  const server = await startWebServer({ ipcPath: join(root, 'unused.sock'), nodes, nodeId, mesh,
    envName: typeof config.envName === 'string' ? config.envName : 'studio', workspace: () => root, warn: () => {} })
  mesh?.start(server.status)
  const health = async () => JSON.parse((await send(new URL('/api/health', server.status.url!))).body)
  const stop = async () => { await mesh?.close(); await server.close() }
  return { nodes, nodeId, mesh, status: server.status, fetchMock, health, stop, close: async () => { await stop(); rmSync(root, { recursive: true, force: true }) } }
}

/** What the daemon hands the tunnel beside the registry: its version, the device name and the log. */
function tunnelDeps(): Omit<RelayTunnelOptions, 'url' | 'token' | 'port' | 'connectTo'> {
  return { version: suiteVersion, envName: () => 'studio', log: () => {} }
}

describe('Peer registry configuration', () => {
  it('registers named peers with an optional tunnel and a relay that stays off by default', () => {
    const { nodes } = normalize({ nodes: { peers: [{ name: ' Studio ', tunnel: 'https://studio.example.org' }, { name: 'Desk' }], relay: { enabled: false, url: relayUrl } } })
    expect(nodes).toEqual({ peers: [{ name: 'Studio', tunnel: 'https://studio.example.org' }, { name: 'Desk' }], relay: { enabled: false } })
    expect(normalize({ nodes: {} }).nodes).toEqual({ peers: [], relay: { enabled: false } })
    expect(normalize({}).nodes).toBeUndefined()
    // A relay that is off may keep its address and credential in the file; the daemon uses neither.
    expect(normalize({ nodes: { relay: { enabled: false, url: relayUrl, token: 'kept-but-unused' } } }).nodes?.relay).toEqual({ enabled: false })
  })

  it('requires a shared credential of at least 32 characters for an enabled relay', () => {
    const { nodes } = normalize({ web: access, nodes: { relay: { enabled: true, url: relayUrl, token: relayToken } } })
    expect(nodes?.relay).toEqual({ enabled: true, url: relayUrl, token: relayToken })
    expect(() => normalize({ web: access, nodes: { relay: { enabled: true, url: relayUrl } } })).toThrow('nodes.relay.token is required when nodes.relay.enabled is true')
    expect(() => normalize({ web: access, nodes: { relay: { enabled: true, url: relayUrl, token: 'sixteen-char-key' } } })).toThrow('nodes.relay.token requires at least 32 characters when nodes.relay.enabled is true')
  })

  it('requires the web service to verify Access and to allow the relay origin before the relay is enabled', () => {
    const relay = { enabled: true, url: relayUrl, token: relayToken }
    expect(() => normalize({ nodes: { relay } })).toThrow('web.cfAccess is required when nodes.relay.enabled is true')
    expect(() => normalize({ web: { allowedOrigins: ['https://app.example.org'], cfAccess: access.cfAccess }, nodes: { relay } })).toThrow('web.allowedOrigins must include nodes.relay.url when nodes.relay.enabled is true')
    expect(normalize({ web: access, nodes: { relay } }).nodes?.relay).toEqual(relay)
  })

  it('rejects an enabled relay without an address', () => {
    expect(() => normalize({ nodes: { peers: [], relay: { enabled: true } } })).toThrow('nodes.relay.url is required when nodes.relay.enabled is true')
    expect(() => normalize({ nodes: { relay: { enabled: true, url: ' ' } } })).toThrow('nodes.relay.url')
  })

  it.each(['http://studio.example.org', 'https://studio.example.org/', 'https://studio.example.org/board',
    ['https://', 'user:secret', '@studio.example.org'].join(''), 'https://studio.example.org:443'])('rejects a tunnel that is not an exact HTTPS origin: %s', tunnel => {
    expect(() => normalize({ nodes: { peers: [{ name: 'Studio', tunnel }] } })).toThrow('nodes.peers requires a name and an exact HTTPS tunnel origin')
    expect(() => normalize({ nodes: { peers: [{ name: 'Studio' }], relay: { enabled: true, url: tunnel } } })).toThrow('nodes.relay.url requires an exact HTTPS origin')
  })

  it('rejects a peer without a name and a malformed registry', () => {
    for (const peer of [{ tunnel: 'https://studio.example.org' }, { name: '   ' }, 'Studio']) {
      expect(() => normalize({ nodes: { peers: [peer] } })).toThrow('nodes.peers requires a name and an exact HTTPS tunnel origin')
    }
    expect(() => normalize({ nodes: { peers: 'Studio' } })).toThrow('nodes.peers must be an array of peers')
    expect(() => normalize({ nodes: [] })).toThrow('nodes must be an object')
    for (const relay of ['off', { enabled: 'yes' }, [], { enabled: false, token: 7 }, { enabled: true, url: relayUrl, token: ['a'] }]) {
      expect(() => normalize({ nodes: { relay } })).toThrow('Invalid nodes.relay')
    }
  })

  it('keeps the legacy peers and relay as they are, and reads the peer tunnels as seeds once the mesh is on', () => {
    const peers = [{ name: 'Studio', tunnel: 'https://studio.example.org' }, { name: 'Desk' }]
    const relay = { enabled: true, url: relayUrl, token: relayToken }
    expect(normalize({ web: access, nodes: { peers, relay } }).nodes).toEqual({ peers, relay })
    expect(normalize({ nodes: { meshToken } }).nodes?.peers).toEqual([])
    expect(normalize({ nodes: { peers, meshToken } }).nodes?.mesh?.seeds).toEqual(['https://studio.example.org'])
    expect(normalize({ nodes: { peers, meshToken, seeds: ['https://seed.example.com', 'https://studio.example.org'] } }).nodes?.mesh?.seeds)
      .toEqual(['https://seed.example.com', 'https://studio.example.org'])
  })
})

describe('Mesh configuration', () => {
  it('turns the mesh on with a shared credential of at least 32 characters and defaults the LAN switch', () => {
    expect(normalize({ nodes: { meshToken } }).nodes).toEqual({ peers: [], relay: { enabled: false },
      mesh: { meshToken, seeds: [], lan: { enabled: true, port: 47822 } } })
    expect(normalize({ web: { cfAccess }, nodes: { meshToken, publicUrl, trackerUrl, seeds: ['https://node-b.example.com'], lan: { enabled: false, port: 48000 } } })
      .nodes?.mesh).toEqual({ meshToken, publicUrl, trackerUrl, seeds: ['https://node-b.example.com'], lan: { enabled: false, port: 48000 } })
  })

  it('rejects a shared credential shorter than 32 characters or not made of text', () => {
    expect(() => normalize({ nodes: { meshToken: 'sixteen-char-key' } })).toThrow('nodes.meshToken requires at least 32 characters')
    expect(() => normalize({ nodes: { meshToken: 42 } })).toThrow('Invalid nodes.meshToken')
  })

  it.each(['http://node-a.example.com', 'https://node-a.example.com/', 'https://node-a.example.com/n/node-b/api',
    ['https://', 'user:secret', '@node-a.example.com'].join(''), 'https://node-a.example.com:443'])('rejects a mesh address that is not an exact HTTPS origin: %s', origin => {
    expect(() => normalize({ nodes: { meshToken, publicUrl: origin } })).toThrow('nodes.publicUrl requires an exact HTTPS origin')
    expect(() => normalize({ nodes: { meshToken, trackerUrl: origin } })).toThrow('nodes.trackerUrl requires an exact HTTPS origin')
    expect(() => normalize({ nodes: { meshToken, seeds: [origin] } })).toThrow('nodes.seeds requires an exact HTTPS origin for every entry')
    expect(() => normalize({ nodes: { meshToken, seeds: origin } })).toThrow('nodes.seeds must be an array of exact HTTPS origins')
  })

  it('requires the shared credential and Access verification for a public address', () => {
    expect(() => normalize({ web: { cfAccess }, nodes: { publicUrl } })).toThrow('nodes.meshToken is required when nodes.publicUrl is set')
    expect(() => normalize({ nodes: { meshToken, publicUrl } })).toThrow('web.cfAccess is required when nodes.publicUrl is set')
    expect(normalize({ web: { cfAccess }, nodes: { meshToken, publicUrl } }).nodes?.mesh?.publicUrl).toBe(publicUrl)
  })

  it('requires the shared credential for a directory service address', () => {
    expect(() => normalize({ nodes: { trackerUrl } })).toThrow('nodes.meshToken is required when nodes.trackerUrl is set')
  })

  it('keeps the public address separate from explicitly allowed browser origins', () => {
    expect(normalize({ web: { cfAccess }, nodes: { meshToken, publicUrl } }).web?.allowedOrigins).toBeUndefined()
    expect(normalize({ web: { allowedOrigins: ['https://app.example.org'], cfAccess }, nodes: { meshToken, publicUrl } }).web?.allowedOrigins)
      .toEqual(['https://app.example.org'])
    expect(normalize({ web: { allowedOrigins: [publicUrl], cfAccess }, nodes: { meshToken, publicUrl } }).web?.allowedOrigins).toEqual([publicUrl])
  })

  it('rejects a malformed LAN switch', () => {
    for (const lan of ['yes', { enabled: 'yes' }, { port: 0 }, { port: 70000 }, { port: 47822.5 }]) {
      expect(() => normalize({ nodes: { meshToken, lan } })).toThrow('Invalid nodes.lan')
    }
  })

  // Source: duplicate offline ghost nodes of one device. A temporary process of a device has an identity of its own
  // and must not announce it under the device's name and address.
  it('keeps a temporary process of a device off the mesh, with a warning and nothing else, and recognizes it by its roots', async () => {
    const { nodes, web } = normalize({ web: { cfAccess }, nodes: { meshToken, trackerUrl, lan: { enabled: false } } })
    const logs: string[] = []
    const deps = { nodeId: '11111111-1111-4111-8111-111111111111', envName: () => 'studio', version: suiteVersion, stateRoot: mkdtempSync(join(tmpdir(), 'wy-transient-')), web,
      log: (level: string, message: string) => { logs.push(`${level} ${message}`) } }
    try {
      expect(meshFor(nodes, { ...deps, transient: true })).toBeUndefined()
      expect(logs).toEqual(['warn mesh: this process keeps a private state root but reads the regular configuration; it stays off the mesh and announces nothing'])
      logs.length = 0
      const joined = meshFor(nodes, deps)
      expect(joined).toBeDefined()
      await joined!.close()
      expect(logs).toEqual([])
    } finally { rmSync(deps.stateRoot, { recursive: true, force: true }) }
    // The roots tell a temporary process from the device: a private state root with the regular configuration root.
    expect(isTransientWrenyardRuntime({ WRENYARD_STATE_HOME: '/tmp/state' })).toBe(true)
    expect(isTransientWrenyardRuntime({ WRENYARD_STATE_HOME: ' ' })).toBe(false)
    expect(isTransientWrenyardRuntime({ WRENYARD_STATE_HOME: '/tmp/state', WRENYARD_CONFIG_HOME: '/tmp/config' })).toBe(false)
    expect(isTransientWrenyardRuntime({ WRENYARD_CONFIG_HOME: '/tmp/config' })).toBe(false)
    expect(isTransientWrenyardRuntime({})).toBe(false)
  })
})

describe('Stable node identity', () => {
  it('creates the identity on first start and keeps it across a restart and a new device name', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wy-identity-'))
    const first = await startNode({ envName: 'node-a' }, root)
    const { nodeId } = first
    expect(nodeId).toMatch(uuid)
    expect((await first.health()).nodeId).toBe(nodeId)
    expect(readFileSync(join(root, 'node-id'), 'utf8').trim()).toBe(nodeId)
    if (process.platform !== 'win32') expect(statSync(join(root, 'node-id')).mode & 0o777).toBe(0o600)
    await first.stop()
    const renamed = await startNode({ envName: 'renamed' }, root)
    try {
      expect(renamed.nodeId).toBe(nodeId)
      expect(await renamed.health()).toMatchObject({ nodeId, envName: 'renamed' })
    } finally { await renamed.close() }
  })

  it('gives every concurrent first start the same identity', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wy-identity-'))
    const ids = await Promise.all(Array.from({ length: 8 }, () => loadOrCreateNodeId(root)))
    expect(new Set(ids).size).toBe(1)
    expect(ids[0]).toMatch(uuid)
    expect(readdirSync(root)).toEqual(['node-id'])
    rmSync(root, { recursive: true, force: true })
  })

  it('refuses to start on a damaged identity file and leaves the file as it is', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wy-identity-'))
    for (const content of ['not-an-identity', '', '6D1F0A3C-2B7E-4F5A-9C8D-0E1F2A3B4C5D']) {
      writeFileSync(join(root, 'node-id'), content)
      await expect(loadOrCreateNodeId(root)).rejects.toThrow(/node identity file .* does not hold a lowercase UUID/u)
      expect(readFileSync(join(root, 'node-id'), 'utf8')).toBe(content)
    }
    rmSync(root, { recursive: true, force: true })
  })
})

let box: Sandbox
afterEach(async () => { await box?.dispose(); box = undefined! })

describe('Health check', () => {
  it('publishes the peer registry and the relay switch only when the device registers peers', async () => {
    const peers = [{ name: 'studio', tunnel: 'https://studio.example.org' }, { name: 'desk' }]
    const registered = await startNode({ nodes: { peers, relay: { enabled: false } } })
    try {
      expect(await registered.health()).toMatchObject({ ok: true, envName: 'studio', version: suiteVersion,
        nodes: { peers, relay: { enabled: false } } })
    } finally { await registered.close() }
    const unregistered = await startNode({})
    try {
      expect(await unregistered.health()).toEqual({ ok: true, web: unregistered.status, nodeId: expect.stringMatching(uuid), envName: 'studio', version: suiteVersion })
      expect(unregistered.fetchMock).not.toHaveBeenCalled()
    } finally { await unregistered.close() }
  })

  // Source: Full peer-to-peer mesh spec, sections 4.4, 4.5 and 9.1.
  it('answers with the identity always, and with the other devices of the directory only once the mesh is on, never a credential or a LAN address', async () => {
    const nodeB = '22222222-2222-4222-8222-222222222222'
    const nodeC = '33333333-3333-4333-8333-333333333333'
    const lanUrl = 'https://192.0.2.10:47822'
    const off = await startNode({})
    try {
      const health = await off.health()
      expect(health.nodeId).toMatch(uuid)
      expect(health).not.toHaveProperty('mesh')
      expect(off.mesh).toBeUndefined()
    } finally { await off.close() }
    const on = await startNode({ web: { cfAccess }, nodes: { meshToken, publicUrl, lan: { enabled: false } } })
    try {
      on.mesh!.directory.merge([
        { nodeId: nodeB, envName: 'node-b', version: suiteVersion, publicUrl: 'https://node-b.example.com', lanUrls: [lanUrl], revision: 5, ageMs: 1200 },
        { nodeId: nodeC, envName: 'node-c', version: suiteVersion, lanUrls: [], revision: 9, ageMs: 900 },
      ])
      const health = await on.health()
      expect(health).toMatchObject({ ok: true, nodeId: on.nodeId, envName: 'studio', version: suiteVersion, nodes: { peers: [], relay: { enabled: false } } })
      const [nodeBHealth, nodeCHealth] = health.mesh.nodes
      expect(nodeBHealth).toEqual({ nodeId: nodeB, envName: 'node-b', version: suiteVersion, publicUrl: 'https://node-b.example.com', ageMs: expect.any(Number) })
      expect(nodeCHealth).toEqual({ nodeId: nodeC, envName: 'node-c', version: suiteVersion, ageMs: expect.any(Number) })
      expect(nodeBHealth.ageMs).toBeGreaterThanOrEqual(1200)
      expect(nodeCHealth.ageMs).toBeGreaterThanOrEqual(900)
      const published = JSON.stringify(health)
      for (const secret of [meshToken, ...meshKeys, lanUrl, 'lanUrls']) expect(published).not.toContain(secret)
    } finally { await on.close() }
  })

  it('includes the relay address only while the relay is enabled, and never its credential', async () => {
    const enabled = await startNode({ web: access, nodes: { peers: [], relay: { enabled: true, url: relayUrl, token: relayToken } } })
    try {
      expect((await enabled.health()).nodes.relay).toEqual({ enabled: true, url: relayUrl })
      expect(JSON.stringify(await enabled.health())).not.toContain(relayToken)
    } finally { await enabled.close() }
    const disabled = await startNode({ nodes: { peers: [], relay: { enabled: false, url: relayUrl, token: relayToken } } })
    try {
      expect((await disabled.health()).nodes.relay).toEqual({ enabled: false })
      const published = JSON.stringify(await disabled.health())
      expect(published).not.toContain(relayUrl)
      expect(published).not.toContain(relayToken)
    } finally { await disabled.close() }
  })

  // Source: Self-hosted relay and daemon outbound tunnel spec, sections 2.2 (no billing, no network while off) and 9.2.
  it('opens no connection while the relay is off, and one to the relay with its credential once it is on', async () => {
    const off = await startNode({ nodes: { peers: [{ name: 'desk', tunnel: 'https://desk.example.org' }], relay: { enabled: false, url: relayUrl, token: relayToken } } })
    try {
      expect(relayTunnelFor(off.nodes, off.status, tunnelDeps())).toBeUndefined()
      expect(await off.health()).toMatchObject({ ok: true })
      expect(off.fetchMock).not.toHaveBeenCalled()
    } finally { await off.close() }
    expect(sockets).toHaveLength(0)

    const on = await startNode({ web: access, nodes: { peers: [{ name: 'desk' }], relay: { enabled: true, url: relayUrl, token: relayToken } } })
    let tunnel: RelayTunnel | undefined
    try {
      tunnel = relayTunnelFor(on.nodes, on.status, tunnelDeps())
      expect(tunnel).toBeDefined()
      expect(sockets).toHaveLength(1)
      expect(sockets[0]).toMatchObject({ url: `${relayUrl}/_relay/connect?v=1`, options: { headers: {
        Authorization: `Bearer ${relayToken}`, 'X-Wrenyard-Node': 'studio', 'X-Wrenyard-Version': suiteVersion } } })
      expect(await on.health()).toMatchObject({ ok: true })
      expect(on.fetchMock).not.toHaveBeenCalled()
    } finally { await tunnel?.close(); await on.close() }
    expect(sockets).toHaveLength(1)

    // Without a listening web service there is nothing to forward to: the device stays off the relay and the log says so.
    const warnings: string[] = []
    expect(relayTunnelFor(on.nodes, { port: null }, { ...tunnelDeps(), log: (level, message) => { warnings.push(`${level} ${message}`) } })).toBeUndefined()
    expect(warnings).toEqual(['warn relay tunnel: the web service is not listening; this device stays off the relay'])
    expect(sockets).toHaveLength(1)
  })
})

describe('Workspace-scope reads', () => {
  async function fixture() {
    const workspace = mkdtempSync(join(tmpdir(), 'wy-scope-'))
    const stateRoot = join(workspace, 'state')
    vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace } }, { configDir: workspace })
    const channels = new ChannelStore({ workspaceRoot: workspace, stateRoot, envName: () => resolveEnvName(readConfig()) })
    const bridge = new ChannelTicketBridge(workspace, channels, error => { throw error })
    const budget = await fixedBudget()
    const runtime = new AgentExecutor({ readConfig, budget })
    const service = new TicketRouterService(workspace, readConfig, budget, runtime, bridge)
    const rpc = new RpcRouter()
    registerProjectHandlers(rpc, { workspaceRoot: workspace })
    registerTicketHandlers(rpc, service, runtime, readConfig)
    const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
    onTestFinished(async () => {
      invalidateProjectCache()
      await service.stop()
      await runtime.shutdown()
      rmSync(workspace, { recursive: true, force: true })
    })
    function define(id: string, ...hosts: string[]) {
      const name = id.split('/').at(-1)
      const file = join(workspace, 'projects', id, `${name}.wyproj`)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify({ name, description: 'Project fixture', hosts: Object.fromEntries(hosts.map(host => [host, workspace])) }))
      invalidateProjectCache()
    }
    return { rpc, call, define }
  }

  it('keeps the default scope to the projects registered on this device and marks host visibility on request', async () => {
    const { rpc, call, define } = await fixture()
    define('alpha', hostname())
    define('beta', 'remote-device.invalid')
    expect((await call('project.catalog', {})).map(project => project.name)).toEqual(['alpha'])
    expect(await call('project.catalog', { scope: 'host' })).toEqual([{ name: 'alpha' }])
    expect(await call('project.catalog', { scope: 'workspace' })).toEqual([
      { name: 'alpha', hostVisible: true }, { name: 'beta', hostVisible: false },
    ])
    await expect(rpc.invoke('project.catalog', { scope: 'galaxy' })).rejects.toMatchObject({ code: INVALID_PARAMS.code,
      data: { details: [expect.stringContaining('scope')] } })
  })

  it('lists the tickets of every project on request and keeps other devices out of the inbox', async () => {
    const { rpc, call, define } = await fixture()
    define('alpha', hostname())
    define('beta', 'Boreal')
    const epic = await call('ticket.create', { title: 'Local epic', type: 'epic', project: 'alpha' })
    const local = await call('ticket.create', { title: 'Local task', project: 'alpha', parent: epic.key })
    const remote = await call('ticket.create', { title: 'Remote task', project: 'beta', parent: epic.key, env: 'Boreal' })
    const remoteStory = await call('ticket.create', { title: 'Remote story', type: 'story', project: 'beta' })
    expect((await call('ticket.list', {})).map(ticket => ticket.key).sort()).toEqual([epic.key, local.key].sort())
    expect((await call('ticket.list', { project: 'beta' }))).toEqual([])
    expect(await call('ticket.tree', { project: 'beta' })).toEqual({ roots: [], bugs: [] })
    expect(await call('ticket.get', { key: epic.key })).toMatchObject({ progress: { total: 1 } })

    const listed = await call('ticket.list', { scope: 'workspace' })
    expect(listed.map(ticket => ticket.key).sort()).toEqual([epic.key, local.key, remote.key, remoteStory.key].sort())
    expect(listed.find(ticket => ticket.key === remote.key)).toMatchObject({ key: remote.key, inboxVisible: false })
    expect(listed.find(ticket => ticket.key === local.key)).not.toHaveProperty('inboxVisible')
    expect((await call('ticket.list', { project: 'beta', scope: 'workspace' })).map(ticket => ticket.key).sort()).toEqual([remote.key, remoteStory.key].sort())
    const tree = await call('ticket.tree', { project: 'beta', scope: 'workspace' })
    expect(tree.roots.map(node => node.key).sort()).toEqual([remote.key, remoteStory.key].sort())
    expect((await call('ticket.tree', { project: 'beta' })).roots).toEqual([])
    expect(await call('ticket.get', { key: epic.key, scope: 'workspace' })).toMatchObject({ progress: { total: 2 } })
    const invalidScope = { code: INVALID_PARAMS.code, data: { details: expect.arrayContaining([expect.stringContaining('scope')]) } }
    for (const [method, params] of [['ticket.list', { scope: 'galaxy' }], ['ticket.tree', { scope: 'galaxy' }],
      ['ticket.get', { key: epic.key, scope: 'galaxy' }]] as const) {
      await expect(rpc.invoke(method, params)).rejects.toMatchObject(invalidScope)
    }
  })
})
