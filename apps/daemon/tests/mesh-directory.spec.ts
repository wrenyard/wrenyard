// Source: Full peer-to-peer mesh spec, sections 4.3 and 4.4. Every address and credential below is synthetic.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MESH_DIRECTORY_MAX_AGE_MS, type MeshDirectoryEntry, type MeshNodeRecord } from '@wrenyard/protocol/mesh'
import { MeshDirectory, deriveMeshKey } from '../lib/mesh/index.mts'

const selfId = '11111111-1111-4111-8111-111111111111'
const nodeB = '22222222-2222-4222-8222-222222222222'

const directories: MeshDirectory[] = []
const roots: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => directory.close()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A directory cache on a fake clock: the clock starts at a fixed time and moves only when a test says so. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'wy-mesh-directory-'))
  roots.push(root)
  const path = join(root, 'mesh', 'directory.json')
  let clock = 1_700_000_000_000
  const warnings: string[] = []
  const open = () => {
    const directory = new MeshDirectory({ path, nodeId: selfId, self: { envName: 'node-a', version: '2.0.0', lanUrls: [] }, now: () => clock,
      log: (level, message) => { if (level === 'warn') warnings.push(message) } })
    directories.push(directory)
    return directory
  }
  return { path, warnings, open, advance: (ms: number) => { clock += ms } }
}

function record(nodeId: string, envName: string, revision: number, extra: Partial<MeshNodeRecord> = {}): MeshNodeRecord {
  return { nodeId, envName, version: '2.0.0', lanUrls: [], revision, ...extra }
}
const seen = (record: MeshNodeRecord, ageMs: number): MeshDirectoryEntry => ({ ...record, ageMs })
const device = (entries: MeshDirectoryEntry[], nodeId: string) => entries.find(entry => entry.nodeId === nodeId)

describe('Mesh directory', () => {
  it('keeps only the newest record of a device, so an old record that arrives later changes nothing', () => {
    const directory = fixture().open()
    directory.merge([seen(record(nodeB, 'node-b-new', 5), 1000)])
    expect(directory.merge([seen(record(nodeB, 'node-b-old', 4), 1000)])).toEqual([])
    expect(device(directory.entries(), nodeB)).toMatchObject({ envName: 'node-b-new', revision: 5 })
  })

  it('keeps only the new name of a device that was renamed', () => {
    const directory = fixture().open()
    directory.merge([seen(record(nodeB, 'node-b-old', 4, { publicUrl: 'https://old.example.com', lanUrls: ['https://192.0.2.10:47822'] }), 1000)])
    directory.merge([seen(record(nodeB, 'node-b-new', 5, { publicUrl: 'https://new.example.com' }), 1000)])
    expect(device(directory.entries(), nodeB)).toEqual({ nodeId: nodeB, envName: 'node-b-new', version: '2.0.0', revision: 5,
      publicUrl: 'https://new.example.com', lanUrls: [], ageMs: 1000 })
  })

  it('publishes a revision of its own record above one received from elsewhere', () => {
    const directory = fixture().open()
    const received = record(selfId, 'node-a-elsewhere', directory.self().revision + 10)
    expect(directory.merge([seen(received, 0)])).toEqual([directory.self()])
    expect(directory.self().revision).toBeGreaterThan(received.revision)
    expect(directory.self().envName).toBe('node-a')
    expect(device(directory.entries(), selfId)).toMatchObject({ envName: 'node-a', revision: directory.self().revision })
    // A revision that is not higher is somebody behind: the own record stays as it is.
    expect(directory.merge([seen(record(selfId, 'node-a-elsewhere', directory.self().revision), 0)])).toEqual([])
    expect(device(directory.entries(), selfId)?.envName).toBe('node-a')
  })

  it('counts the age of a device from the local clock, not from the clock of the sender', () => {
    const { open, advance } = fixture()
    const directory = open()
    directory.merge([seen(record(nodeB, 'node-b', 1), 5000)])
    expect(device(directory.entries(), nodeB)?.ageMs).toBe(5000)
    advance(2000)
    expect(device(directory.entries(), nodeB)?.ageMs).toBe(7000)
  })

  it('drops a device that was not seen for seven days, from the memory and from the cache', async () => {
    const { open, advance, path } = fixture()
    const directory = open()
    directory.merge([seen(record(nodeB, 'node-b', 1), 0)])
    await directory.flush()
    expect(readFileSync(path, 'utf8')).toContain('node-b')
    advance(MESH_DIRECTORY_MAX_AGE_MS)
    expect(device(directory.entries(), nodeB)).toBeDefined()
    advance(1000)
    expect(device(directory.entries(), nodeB)).toBeUndefined()
    await directory.flush()
    expect(readFileSync(path, 'utf8')).not.toContain('node-b')
  })

  it('keeps the directory across a restart and continues its own revision', async () => {
    const { open } = fixture()
    const first = open()
    const own = first.self()
    first.merge([seen(record(nodeB, 'node-b', 7, { publicUrl: 'https://node-b.example.com', lanUrls: ['https://192.0.2.10:47822'] }), 0)])
    await first.close()
    const second = open()
    expect(second.entries()).toEqual([
      { nodeId: selfId, envName: 'node-a', version: '2.0.0', lanUrls: [], revision: expect.any(Number), ageMs: 0 },
      { nodeId: nodeB, envName: 'node-b', version: '2.0.0', publicUrl: 'https://node-b.example.com', lanUrls: ['https://192.0.2.10:47822'], revision: 7, ageMs: 0 },
    ])
    expect(second.self().revision).toBeGreaterThan(own.revision)
  })

  it('starts from an empty directory when the cache file is damaged', () => {
    const withoutSeenAt = JSON.stringify({ nodes: [{ nodeId: nodeB, envName: 'node-b', version: '2.0.0', lanUrls: [], revision: 1 }] })
    for (const content of ['{"nodes": [{"nodeId": "2222"', '[]', '{"nodes": "node-b"}', withoutSeenAt]) {
      const { open, path, warnings } = fixture()
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content)
      const directory = open()
      expect(directory.entries().map(entry => entry.nodeId)).toEqual([selfId])
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toMatch(/mesh directory cache .* is damaged/u)
    }
  })
})

describe('Mesh subkeys', () => {
  it('derives four subkeys from the shared credential that differ from each other and from it', () => {
    const token = 'mesh-spec-token-5e1d4c3b2a697887a6b5c4d3e2f1a0b9c'
    const purposes = ['connect', 'tracker', 'lanPsk', 'discovery'] as const
    const keys = purposes.map(purpose => deriveMeshKey(token, purpose))
    expect(new Set(keys.map(key => key.toString('hex'))).size).toBe(4)
    for (const key of keys) {
      expect(key).toHaveLength(32)
      expect(key.equals(Buffer.from(token))).toBe(false)
      expect(token).not.toContain(key.toString('hex'))
    }
    expect(deriveMeshKey(token, 'tracker').equals(keys[1]!)).toBe(true)
  })
})
