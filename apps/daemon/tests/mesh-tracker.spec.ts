// Peer-to-peer mesh spec, section 7.2. The tracker Worker and mesh run in process with isolated state.
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MeshNodeRecord } from '@wrenyard/protocol/mesh'
import { exchange } from '../../relay/tests/fake-browser.ts'
import { trackerFetch } from '../../tracker/src/worker.ts'
import { FakeD1 } from '../../tracker/tests/fake-d1.ts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { deriveMeshKey, meshFor } from '../lib/mesh/index.mts'
import { startWebServer } from '../lib/server/web-server.mts'

const token = 'synthetic-mesh-shared-secret-for-tracker-tests'
const trackerUrl = 'https://tracker.example.com'
const publicUrl = 'https://node-a.example.com'
const minute = 60_000
const cleanup: (() => void | Promise<void>)[] = []
let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mesh-tracker-'))
  vi.stubEnv('WRENYARD_WEB_PORT', '0')
  vi.stubEnv('WRENYARD_STATE_HOME', root); vi.stubEnv('WRENYARD_CONFIG_HOME', join(root, 'config'))
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
})

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(root, { recursive: true, force: true })
})

function startTracker() {
  const db = new FakeD1()
  cleanup.push(() => db.close())
  const credential = deriveMeshKey(token, 'tracker').toString('hex')
  const calls: { at: number; request: Request; status?: number }[] = []
  const tracker = { calls, credential, mode: 'available' }
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    const request = new Request(url, init)
    const call: typeof calls[number] = { at: performance.now(), request: request.clone() }
    calls.push(call)
    if (tracker.mode === 'offline') throw new TypeError('fetch failed')
    if (tracker.mode === 'timeout') return new Promise<Response>((_resolve, reject) => {
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
    })
    const response = await trackerFetch(request, { DB: db, TRACKER_TOKEN: tracker.mode === 'refused' ? 'different-key' : credential })
    call.status = response.status
    return response
  })
  return tracker
}

async function startNode(name: string, options: {
  id?: string; tracker?: boolean; lan?: boolean; addresses?: () => string[]
  publicUrl?: string; seeds?: string[]; reach?: (origin: string) => string
} = {}) {
  const id = options.id ?? randomUUID()
  const stateRoot = join(root, id)
  const { nodes, web } = normalizeWrenyardServiceConfig({
    web: { cfAccess: { teamDomain: 'example.cloudflareaccess.com', aud: 'web' } },
    nodes: { meshToken: token, trackerUrl: options.tracker === false ? undefined : trackerUrl,
      publicUrl: options.publicUrl, seeds: options.seeds, lan: { enabled: options.lan ?? false } },
  }, { configDir: root })
  nodes!.mesh!.lan.port = 0
  const logs: string[] = []
  const mesh = meshFor(nodes, { nodeId: id, stateRoot, web, envName: () => name, version: '2.0.0',
    log: (level, message) => { if (message.startsWith('mesh tracker:')) logs.push(`${level} ${message}`) },
    interfaces: () => (options.addresses?.() ?? ['127.0.0.1']).map(address => ({ address, netmask: '255.255.255.255' })),
    reach: options.reach,
  })!
  const server = await startWebServer({ web, nodes, mesh, nodeId: id, envName: name,
    ipcPath: join(root, 'unused.sock'), workspace: () => stateRoot, warn: error => { throw error },
  })
  mesh.start(server.status)
  const stop = async () => { await mesh.close(); await server.close() }
  cleanup.push(stop)
  return { id, mesh, base: server.status.url!, rename: (label: string) => { name = label }, logs, stop }
}

type TestNode = Awaited<ReturnType<typeof startNode>>

async function settle(condition: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await condition()) return
    await delay(10)
  }
  expect(await condition()).toBe(true)
}

async function throughLan(from: TestNode, to: TestNode): Promise<boolean> {
  const result = await exchange(`${from.base}/n/${to.id}/api/health`)
  return result.status === 200 && JSON.parse(result.text).nodeId === to.id
}

async function recordFrom(request: Request): Promise<MeshNodeRecord> {
  const body = await request.clone().json()
  expect(body.nodeId).toBe(body.record.nodeId)
  return body.record
}

describe('ST-1 tracker announcements and recovery', () => {
  it('announces startup and coalesces address changes and renames at intervals of at least one minute', async () => {
    const tracker = startTracker()
    let addresses = ['127.0.0.1']
    const node = await startNode('node-a', { lan: true, addresses: () => addresses })
    const started = tracker.calls[0]!
    expect(started.request).toMatchObject({ url: `${trackerUrl}/announce`, method: 'POST' })
    expect(started.request.headers.get('authorization')).toBe(`Bearer ${tracker.credential}`)
    const requestText = JSON.stringify([...started.request.headers]) + await started.request.clone().text()
    for (const secret of [token, ...(['connect', 'lanPsk', 'discovery'] as const).map(purpose => deriveMeshKey(token, purpose).toString('hex'))]) {
      expect(requestText).not.toContain(secret)
    }
    expect(await recordFrom(started.request)).toMatchObject({ nodeId: node.id, envName: 'node-a', lanUrls: [expect.stringMatching(/^https:\/\/127\.0\.0\.1:/u)] })
    await settle(() => started.status === 200)

    addresses = []
    await vi.advanceTimersByTimeAsync(30_000)
    node.rename('node-a-renamed')
    await vi.advanceTimersByTimeAsync(minute - 30_001)
    expect(tracker.calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(tracker.calls).toHaveLength(2)
    const renamed = await recordFrom(tracker.calls[1]!.request)
    expect(renamed).toMatchObject({ envName: 'node-a-renamed', lanUrls: [] })
    await settle(() => tracker.calls[1]!.status === 200)

    addresses = ['127.0.0.1']
    await vi.advanceTimersByTimeAsync(minute)
    expect(tracker.calls).toHaveLength(3)
    expect(await recordFrom(tracker.calls[2]!.request)).toMatchObject({ envName: renamed.envName, lanUrls: [expect.any(String)] })
    expect(tracker.calls.map(call => call.at)).toEqual([started.at, started.at + minute, started.at + 2 * minute])
  })

  it('announces every ten minutes within the daily budget and skips reporting without a tracker URL', async () => {
    const tracker = startTracker()
    await startNode('node-unconfigured', { tracker: false })
    await vi.advanceTimersByTimeAsync(10 * minute)
    expect(tracker.calls).toHaveLength(0)
    const devices = 5
    await Promise.all(Array.from({ length: devices }, (_, index) => startNode(`node-stable-${index}`)))
    const first = tracker.calls[0]!.at
    expect(tracker.calls).toHaveLength(devices)
    const latestBatch = () => tracker.calls.slice(-devices)
    for (let interval = 1; interval <= 144; interval++) {
      await settle(() => latestBatch().every(call => call.status === 200))
      await vi.advanceTimersByTimeAsync(10 * minute - 1)
      expect(tracker.calls).toHaveLength(interval * devices)
      await vi.advanceTimersByTimeAsync(1)
      expect(tracker.calls).toHaveLength((interval + 1) * devices)
      expect(latestBatch().every(call => call.at === first + interval * 10 * minute)).toBe(true)
    }
    await settle(() => latestBatch().every(call => call.status === 200))
    expect(tracker.calls).toHaveLength(725)
    expect(tracker.calls.length).toBeLessThan(1_000)
  })

  it('retries timeout, rejection and unreachability with capped backoff and logs only transitions', async () => {
    const tracker = startTracker()
    tracker.mode = 'timeout'
    const node = await startNode('node-a')
    await vi.advanceTimersByTimeAsync(9_999)
    expect(node.logs).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(node.logs).toEqual([expect.stringMatching(/^warn /u)])
    expect(tracker.calls[0]!.request.signal.aborted).toBe(true)
    node.rename('node-a-renamed')

    tracker.mode = 'refused'
    await vi.advanceTimersByTimeAsync(minute - 1)
    expect(tracker.calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await settle(() => tracker.calls[1]?.status === 401)
    expect(await recordFrom(tracker.calls[1]!.request)).toMatchObject({ envName: 'node-a-renamed' })
    tracker.mode = 'offline'
    for (const [index, wait] of [2, 4, 8, 10, 10].entries()) {
      await vi.advanceTimersByTimeAsync(wait * minute - 1)
      expect(tracker.calls).toHaveLength(index + 2)
      await vi.advanceTimersByTimeAsync(1)
      expect(tracker.calls).toHaveLength(index + 3)
    }
    expect(node.logs).toHaveLength(1)

    tracker.mode = 'available'
    await vi.advanceTimersByTimeAsync(10 * minute)
    await settle(() => tracker.calls[7]?.status === 200 && node.logs.length === 2)
    expect(node.logs[1]).toMatch(/^info /u)
    tracker.mode = 'offline'
    await vi.advanceTimersByTimeAsync(10 * minute)
    expect(tracker.calls).toHaveLength(9)
    expect(node.logs).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(minute)
    expect(tracker.calls).toHaveLength(10)
    expect(node.logs).toHaveLength(3)
  })

  it('introduces LAN-only neighbors and restores the direct route from disk with the tracker offline', async () => {
    const tracker = startTracker()
    const a = await startNode('node-a', { lan: true })
    expect(a.mesh.health('lan').nodes).toEqual([])
    await settle(() => tracker.calls[0]?.status === 200)
    await vi.advanceTimersByTimeAsync(10 * minute - 1)
    const b = await startNode('node-b', { lan: true })
    // The injected loopback interfaces never send UDP. Neither device has seeds or a public address.
    expect(b.mesh.health('lan').nodes).toEqual([])
    await settle(async () => await throughLan(a, b) && await throughLan(b, a))
    expect(b.mesh.health('lan').nodes).toEqual([expect.objectContaining({ nodeId: a.id, reach: 'lan' })])
    expect(tracker.calls).toHaveLength(2)

    tracker.mode = 'offline'
    await vi.advanceTimersByTimeAsync(1)
    expect(tracker.calls).toHaveLength(3)
    expect(a.logs).toEqual([expect.stringMatching(/^warn /u)])
    expect(await throughLan(a, b)).toBe(true)
    await a.stop()
    const restarted = await startNode('node-a', { id: a.id, lan: true })
    await settle(() => throughLan(restarted, b))
    expect(tracker.calls).toHaveLength(4)
  })

  it('connects to a gateway learned through the tracker and falls back to a seed during an outage', async () => {
    const tracker = startTracker()
    const a = await startNode('node-a', { publicUrl })
    await settle(() => tracker.calls[0]?.status === 200)
    const reach = (origin: string) => {
      expect(origin).toBe(publicUrl)
      return a.base
    }
    const b = await startNode('node-b', { reach })
    await settle(() => a.mesh.gateway!.online(b.id))
    expect(tracker.calls).toHaveLength(2)

    tracker.mode = 'offline'
    await vi.advanceTimersByTimeAsync(10 * minute)
    expect(a.mesh.gateway!.online(b.id)).toBe(true)
    const c = await startNode('node-c', { reach, seeds: [publicUrl] })
    await settle(() => a.mesh.gateway!.online(c.id))
    expect(c.logs).toEqual([expect.stringMatching(/^warn /u)])
  })
})
