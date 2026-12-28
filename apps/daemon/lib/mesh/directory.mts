import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { MESH_DIRECTORY_MAX_AGE_MS, parseMeshDirectoryEntry, parseMeshNodeRecord, type MeshDirectoryEntry, type MeshNodeRecord } from '@wrenyard/protocol/mesh'

export type MeshLog = (level: 'info' | 'warn', message: string) => void

/** Longest wait between two cache writes; the first change after a write is saved at once. */
export const MESH_DIRECTORY_WRITE_INTERVAL_MS = 10_000

export interface MeshDirectoryOptions {
  /** The cache file, `<state root>/mesh/directory.json`. */
  path: string
  /** The identity of this device. */
  nodeId: string
  /** What this device says about itself in its record; the directory chooses the revision. */
  self: Omit<MeshNodeRecord, 'nodeId' | 'revision'>
  now?: () => number
  log?: MeshLog
  writeIntervalMs?: number
  onMerge?: () => void
}

/** A device as this directory knows it: its newest record, and when it was last seen by the local clock. */
interface KnownNode { record: MeshNodeRecord; lastSeen: number }

/** One line of the cache file: a record and when it was last seen, in milliseconds since the epoch of this device. */
interface CachedNode extends MeshNodeRecord { lastSeen: number }

/**
 * The devices this device knows about, itself included, keyed by their stable identity.
 *
 * A device is known by one record only. A record with a higher revision replaces the previous one, whatever
 * its name or addresses, and one that is not higher changes nothing: an old record never overwrites a new
 * one, and a rename leaves only the new name. An entry was last seen "ageMs" ago by the local clock, so the
 * clocks of two devices are never compared. A device not seen for seven days is dropped.
 *
 * A public address belongs to one device. Under one address the directory keeps the device seen there most
 * recently, and a record of any other device under it is dropped as soon as a newer one arrives; the leftover of
 * a temporary process that once read a device's configuration goes out that way on every device. This device
 * is sure of two addresses: behind its own it stands itself, and behind the address of a gateway it is connected
 * to stands the device that gateway named, whatever else is said of that address.
 *
 * The directory is cached in one file, so a restart begins where the previous run stopped. The first change
 * is written at once and later ones at most every ten seconds. A damaged file starts an empty directory.
 */
export class MeshDirectory {
  private readonly nodes = new Map<string, KnownNode>()
  private readonly now: () => number
  private readonly log: MeshLog
  private readonly writeIntervalMs: number
  private own: MeshNodeRecord
  /** The device behind each public address this device is sure of, by address: this device behind its own, and the device a gateway connection named. */
  private readonly backing = new Map<string, string>()
  /** The cache differs from its file. */
  private dirty = false
  private writeTimer: NodeJS.Timeout | undefined
  /** The cache writes started so far, in order; the last one settles last. */
  private writes: Promise<void> = Promise.resolve()

  constructor(private readonly options: MeshDirectoryOptions) {
    this.now = options.now ?? Date.now
    this.log = options.log ?? (() => {})
    this.writeIntervalMs = options.writeIntervalMs ?? MESH_DIRECTORY_WRITE_INTERVAL_MS
    this.own = { ...options.self, nodeId: options.nodeId, revision: 0 }
    this.load()
    this.backs(this.own.publicUrl, this.own.nodeId)
    this.publish({})
  }

  /** The record this device publishes about itself. */
  self(): MeshNodeRecord {
    return this.own
  }

  /**
   * The device behind the public address `url`: this device behind its own address, or the device a gateway
   * connection named. The records of every other device under that address are dropped, now and from now on.
   */
  backs(url: string | undefined, nodeId: string): void {
    if (url === undefined || this.backing.get(url) === nodeId) return
    this.backing.set(url, nodeId)
    if (this.dropOthers(url, nodeId)) this.changed()
  }

  /** The records of every device under `url` but `nodeId`. Returns whether anything was dropped. */
  private dropOthers(url: string, nodeId: string): boolean {
    let dropped = false
    for (const [other, node] of this.nodes) {
      if (other !== nodeId && node.record.publicUrl === url) {
        this.nodes.delete(other)
        dropped = true
      }
    }
    return dropped
  }

  /**
   * Whether the record of `nodeId`, last seen at `lastSeen` under the public address `url`, has a place in the
   * directory. It has none when a device the directory is sure of stands there and it is another one, or when a
   * device seen there later is known: the record is older and loses. Otherwise the devices seen there earlier are
   * dropped, and the caller stores the record.
   */
  private settle(url: string, nodeId: string, lastSeen: number): boolean {
    const behind = this.backing.get(url)
    if (behind !== undefined) {
      if (behind !== nodeId) return false
      this.dropOthers(url, nodeId)
      return true
    }
    let older = false
    let newer = false
    for (const [other, node] of this.nodes) {
      if (other === nodeId || node.record.publicUrl !== url) continue
      // Seen there at the same time or later: the record is the older one, and the known one stays.
      if (node.lastSeen >= lastSeen) { newer = true; break }
      older = true
    }
    if (newer) return false
    return !older || this.dropOthers(url, nodeId)
  }

  /**
   * Publishes a change of the record of this device with a revision above every revision seen for it,
   * `above` included, and returns the record.
   */
  publish(change: Partial<Omit<MeshNodeRecord, 'nodeId' | 'revision'>>, above = 0): MeshNodeRecord {
    const now = this.now()
    const seen = Math.max(this.own.revision, this.nodes.get(this.own.nodeId)?.record.revision ?? 0, above)
    this.own = { ...this.own, ...change, revision: Math.max(now, seen + 1) }
    this.nodes.set(this.own.nodeId, { record: this.own, lastSeen: now })
    this.backs(this.own.publicUrl, this.own.nodeId)
    this.changed()
    return this.own
  }

  /**
   * Merges entries received from another device or from the directory service. Only this device increases
   * its own revision: a higher one from elsewhere is overtaken at once. Returns the records that were new,
   * so the caller can pass them on.
   */
  merge(entries: readonly MeshDirectoryEntry[]): MeshNodeRecord[] {
    const now = this.now()
    const fresh: MeshNodeRecord[] = []
    for (const entry of entries) {
      const parsed = parseMeshDirectoryEntry(entry)
      if (!parsed) continue
      if (parsed.nodeId === this.own.nodeId) {
        if (parsed.revision > this.own.revision) fresh.push(this.publish({}, parsed.revision))
        continue
      }
      const known = this.nodes.get(parsed.nodeId)
      if (known && known.record.revision >= parsed.revision) continue
      const lastSeen = Math.max(now - parsed.ageMs, known?.lastSeen ?? 0)
      // One device behind each public address: an older record of another device under it loses.
      if (parsed.publicUrl !== undefined && !this.settle(parsed.publicUrl, parsed.nodeId, lastSeen)) continue
      const { ageMs, ...record } = parsed
      this.nodes.set(parsed.nodeId, { record, lastSeen })
      fresh.push(record)
    }
    if (fresh.length) {
      this.changed()
      this.options.onMerge?.()
    }
    return fresh
  }

  /** Every known device with its age counted from now. Devices not seen for seven days are gone. */
  entries(): MeshDirectoryEntry[] {
    const now = this.now()
    this.prune(now)
    return [...this.nodes.values()]
      .map(({ record, lastSeen }) => ({ ...record, ageMs: now - lastSeen }))
      .sort((a, b) => (a.nodeId < b.nodeId ? -1 : 1))
  }

  /** Writes the cache now when it differs from its file. Never rejects: a failed write is logged. */
  flush(): Promise<void> {
    if (this.dirty) {
      this.dirty = false
      this.writes = this.writes.then(() => this.write(this.snapshot()))
    }
    return this.writes
  }

  /** Stops writing the cache on a timer and saves what changed. */
  async close(): Promise<void> {
    clearTimeout(this.writeTimer)
    this.writeTimer = undefined
    await this.flush()
  }

  /** Reads the cache. Anything but a well-formed file leaves an empty directory and a warning. */
  private load(): void {
    let text: string
    try {
      text = readFileSync(this.options.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.damaged(error instanceof Error ? error.message : String(error))
      return
    }
    const cached = this.parseCache(text)
    if (!cached) return
    // Earliest seen first, so that under one public address the device seen there last is the one that stays.
    for (const { lastSeen, ...record } of cached.sort((a, b) => a.lastSeen - b.lastSeen)) {
      if (record.publicUrl !== undefined && !this.settle(record.publicUrl, record.nodeId, lastSeen)) continue
      this.nodes.set(record.nodeId, { record, lastSeen })
    }
    this.prune()
  }

  /** The cached devices, or undefined when the file is not what this version wrote. */
  private parseCache(text: string): CachedNode[] | undefined {
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { this.damaged('not JSON'); return undefined }
    const nodes = (parsed as { nodes?: unknown } | null)?.nodes
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(nodes)) { this.damaged('not a directory'); return undefined }
    const cached: CachedNode[] = []
    for (const value of nodes) {
      const record = parseMeshNodeRecord(value)
      const lastSeen = (value as { lastSeen?: unknown } | null)?.lastSeen
      if (!record || typeof lastSeen !== 'number' || !Number.isSafeInteger(lastSeen) || lastSeen < 0) { this.damaged('a device entry is malformed'); return undefined }
      cached.push({ ...record, lastSeen })
    }
    return cached
  }

  private damaged(reason: string): void {
    this.log('warn', `mesh directory cache ${this.options.path} is damaged (${reason}); starting from an empty directory`)
  }

  /** Forgets every device not seen for seven days. This device is never dropped: it is always known to itself. */
  private prune(now = this.now()): void {
    let dropped = false
    for (const [nodeId, node] of this.nodes) {
      if (nodeId === this.own.nodeId) continue
      if (now - node.lastSeen > MESH_DIRECTORY_MAX_AGE_MS) {
        this.nodes.delete(nodeId)
        dropped = true
      }
    }
    if (dropped) this.changed()
  }

  /** Marks the cache out of date: the first change is written at once, later ones at most every ten seconds. */
  private changed(): void {
    this.dirty = true
    if (this.writeTimer) return
    void this.flush()
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined
      if (this.dirty) this.changed()
    }, this.writeIntervalMs)
    this.writeTimer.unref?.()
  }

  private snapshot(): string {
    const nodes = [...this.nodes.values()].map(({ record, lastSeen }) => ({ ...record, lastSeen }))
    return `${JSON.stringify({ nodes }, null, 2)}\n`
  }

  /** Replaces the cache file in one step, so a reader never sees it half written. */
  private async write(data: string): Promise<void> {
    const { path } = this.options
    const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(temporary, data, { mode: 0o600 })
      await rename(temporary, path)
    } catch (error) {
      await unlink(temporary).catch(() => {})
      this.log('warn', `mesh directory cache could not be written: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
