// Source: Peer mesh with stable node identity, LAN discovery and light directory service spec, section 7.1
// (directory service) and its acceptance items. Every address, name and key in this file is synthetic.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TRACKER_MAX_BODY_BYTES, TRACKER_RETENTION_MS, trackerFetch, type TrackerEnv } from '../src/worker.ts'
import { FakeD1 } from './fake-d1.ts'

const key = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0'
const origin = 'https://tracker.example.com'
const nodeA = '6b1f4c2e-0d3a-4a55-9a57-1f0c2d3e4f5a'
const nodeB = 'c2a7e8d1-3b4f-4c6e-8d7a-9e0f1a2b3c4d'
const authorized = { Authorization: `Bearer ${key}` }

interface Directory { nodes: { nodeId: string; envName: string; ageMs: number }[] }

let db: FakeD1
let env: TrackerEnv

const record = (nodeId: string, envName: string) => ({ nodeId, envName, version: '2.0.60', revision: 1 })
/** One request to the tracker as a caller makes it; `init` is what the runtime would hand the Worker. */
function call(path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Response> {
  const { method = 'GET', headers = {}, body } = init
  return trackerFetch(new Request(`${origin}${path}`, { method, headers, body }), env)
}
const announce = (nodeId: string, envName: string) =>
  call('/announce', { method: 'POST', headers: authorized, body: JSON.stringify({ nodeId, record: record(nodeId, envName) }) })
const nodes = () => call('/nodes', { headers: authorized })
const directory = (response: Response) => response.json() as Promise<Directory>
const ids = (list: Directory) => list.nodes.map(node => node.nodeId).sort()
const names = (list: Directory) => list.nodes.map(node => node.envName).sort()
const storedIds = () => db.rows().map(row => row.node_id).sort()

beforeEach(() => {
  db = new FakeD1()
  env = { TRACKER_TOKEN: key, DB: db }
})

afterEach(() => { db.close() })

describe('Tracker directory service', () => {
  it('answers an announce with the whole directory and keeps one row per device', async () => {
    const first = await directory(await announce(nodeA, 'node-a'))
    expect(first.nodes.map(node => node.nodeId)).toEqual([nodeA])
    await announce(nodeA, 'node-a')
    const third = await directory(await announce(nodeB, 'node-b'))
    expect(ids(third)).toEqual([nodeA, nodeB])
    expect(names(third)).toEqual(['node-a', 'node-b'])
    const listed = await directory(await nodes())
    expect(ids(listed)).toEqual([nodeA, nodeB])
    for (const node of listed.nodes) {
      expect(Number.isInteger(node.ageMs), node.nodeId).toBe(true)
      expect(node.ageMs, node.nodeId).toBeGreaterThanOrEqual(0)
      expect(node.ageMs, node.nodeId).toBeLessThan(60_000)
    }
    expect(storedIds()).toEqual([nodeA, nodeB])
  })

  it('shows only the new name once a device renamed itself', async () => {
    await announce(nodeA, 'node-a')
    await announce(nodeB, 'node-b')
    expect(names(await directory(await announce(nodeA, 'node-a-renamed')))).toEqual(['node-a-renamed', 'node-b'])
    expect(names(await directory(await nodes()))).toEqual(['node-a-renamed', 'node-b'])
    expect(storedIds()).toEqual([nodeA, nodeB])
  })

  it('leaves out a device silent for over 7 days and removes its row at the next announce', async () => {
    await announce(nodeA, 'node-a')
    db.seed(nodeB, record(nodeB, 'node-b'), Date.now() - TRACKER_RETENTION_MS - 1000)
    const writes = db.writes
    expect(ids(await directory(await nodes()))).toEqual([nodeA])
    expect(db.writes, 'GET /nodes writes nothing').toBe(writes)
    expect(db.rows()).toHaveLength(2)
    expect(ids(await directory(await announce(nodeA, 'node-a')))).toEqual([nodeA])
    expect(storedIds()).toEqual([nodeA])
  })

  it('answers 401 without reaching the database when the key is missing or wrong', async () => {
    const body = JSON.stringify({ nodeId: nodeA, record: record(nodeA, 'node-a') })
    const headers: Record<string, string>[] = [{}, { Authorization: `Bearer ${key}x` }, { Authorization: key }, { Authorization: `Bearer  ${key}` }]
    for (const credentials of headers) {
      const refused = await call('/announce', { method: 'POST', headers: credentials, body })
      expect(refused.status, JSON.stringify(credentials)).toBe(401)
      expect(await refused.json()).toEqual({ error: 'unauthorized' })
      expect((await call('/nodes', { headers: credentials })).status, JSON.stringify(credentials)).toBe(401)
    }
    expect(db.calls).toBe(0)
    expect(db.rows()).toHaveLength(0)
  })

  it('answers 500 to everything and reaches no database when no key is configured', async () => {
    for (const TRACKER_TOKEN of [undefined, '', '   ']) {
      env = { TRACKER_TOKEN, DB: db }
      expect((await nodes()).status, String(TRACKER_TOKEN)).toBe(500)
      expect((await announce(nodeA, 'node-a')).status, String(TRACKER_TOKEN)).toBe(500)
      expect((await call('/other', { headers: authorized })).status, String(TRACKER_TOKEN)).toBe(500)
    }
    expect(db.calls).toBe(0)
    expect(db.rows()).toHaveLength(0)
  })

  it('rejects an oversized, malformed or inconsistent announce without touching the stored rows', async () => {
    await announce(nodeA, 'node-a')
    const before = db.rows()
    const calls = db.calls
    const oversized = JSON.stringify({ nodeId: nodeA, record: { ...record(nodeA, 'node-a'), filler: 'x'.repeat(TRACKER_MAX_BODY_BYTES) } })
    expect(Buffer.byteLength(oversized)).toBeGreaterThan(TRACKER_MAX_BODY_BYTES)
    const cases: [string, { headers?: Record<string, string>; body: string }][] = [
      ['a body over 8 KiB', { body: oversized }],
      ['a declared length over 8 KiB', { headers: { ...authorized, 'Content-Length': String(TRACKER_MAX_BODY_BYTES + 1) }, body: '{}' }],
      ['a body that is not JSON', { body: '{nodeId: node-a}' }],
      ['a JSON body that is not an object', { body: '[]' }],
      ['a nodeId that is not a UUID', { body: JSON.stringify({ nodeId: 'node-a', record: record('node-a', 'node-a') }) }],
      ['a record that is not an object', { body: JSON.stringify({ nodeId: nodeA, record: 'node-a' }) }],
      ['a record of another device', { body: JSON.stringify({ nodeId: nodeA, record: record(nodeB, 'node-b') }) }],
    ]
    for (const [label, init] of cases) {
      const refused = await call('/announce', { method: 'POST', headers: authorized, ...init })
      expect(refused.status, label).toBeGreaterThanOrEqual(400)
      expect(refused.status, label).toBeLessThan(500)
      expect(db.rows(), label).toEqual(before)
    }
    expect(db.calls, 'a refused announce prepares nothing').toBe(calls)
    expect(ids(await directory(await nodes()))).toEqual([nodeA])
  })

  it('answers 404 for every other path', async () => {
    for (const [path, method] of [['/', 'GET'], ['/announce', 'GET'], ['/nodes', 'POST'], ['/nodes/', 'GET'], ['/other', 'GET']]) {
      expect((await call(path, { method, headers: authorized })).status, `${method} ${path}`).toBe(404)
    }
    expect(db.calls).toBe(0)
  })

  it('never caches an answer and sends no CORS headers', async () => {
    await announce(nodeA, 'node-a')
    for (const response of [await nodes(), await call('/other', { headers: authorized }), await call('/nodes')]) {
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('content-type')).toBe('application/json')
      expect([...response.headers.keys()].filter(name => name.startsWith('access-control-'))).toEqual([])
    }
  })
})
