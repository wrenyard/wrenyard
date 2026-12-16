import { parseMeshDirectoryEntry, type MeshDirectoryEntry, type MeshNodeRecord } from '@wrenyard/protocol/mesh'
import type { MeshLog } from './directory.mts'

const ANNOUNCE_INTERVAL_MS = 10 * 60_000
const CHANGE_INTERVAL_MS = 60_000
const REQUEST_TIMEOUT_MS = 10_000

interface TrackerOptions {
  url: string
  credential: string
  self: () => MeshNodeRecord
  merge: (nodes: MeshDirectoryEntry[]) => void
  log: MeshLog
}

/** Announces the current record and consumes the directory in the same request. */
export class MeshTracker {
  private timer: NodeJS.Timeout | undefined
  private scheduledFor: number | undefined
  private request: AbortController | undefined
  private last: { record: MeshNodeRecord; started: number } | undefined
  private retryMs = 0
  private closed = false

  constructor(private readonly options: TrackerOptions) {}

  start(): void {
    if (!this.last && !this.closed) void this.announce()
  }

  /** Use the newest record after the change interval, including changes made during a request. */
  refresh(): void {
    if (!this.last || this.request || this.retryMs || this.closed) return
    const { record, started } = this.last
    const current = this.options.self()
    // The mesh also updates its revision periodically to refresh gossip and LAN records.
    const changed = current.envName !== record.envName || current.version !== record.version
      || current.publicUrl !== record.publicUrl || current.lanUrls.join() !== record.lanUrls.join()
    this.schedule(started + (changed ? CHANGE_INTERVAL_MS : ANNOUNCE_INTERVAL_MS))
  }

  close(): void {
    this.closed = true
    clearTimeout(this.timer)
    this.request?.abort()
  }

  private schedule(at: number): void {
    if (this.scheduledFor === at) return
    clearTimeout(this.timer)
    this.scheduledFor = at
    this.timer = setTimeout(() => {
      this.scheduledFor = undefined
      void this.announce()
    }, Math.max(0, Math.ceil(at - performance.now())))
    this.timer.unref?.()
  }

  private async announce(): Promise<void> {
    const record = this.options.self()
    const request = new AbortController()
    this.last = { record, started: performance.now() }
    this.request = request
    const timeout = setTimeout(() => request.abort(), REQUEST_TIMEOUT_MS)
    timeout.unref?.()
    let entries: MeshDirectoryEntry[] | undefined
    try {
      const response = await fetch(new URL('/announce', this.options.url), {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.options.credential}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeId: record.nodeId, record }),
        redirect: 'error',
        signal: request.signal,
      })
      if (response.ok) {
        const body: { nodes?: unknown } | null = await response.json()
        if (Array.isArray(body?.nodes)) entries = body.nodes.map(parseMeshDirectoryEntry).filter(entry => entry !== undefined)
      } else {
        await response.body?.cancel()
      }
    } catch {
      // Log the state transition below without exposing remote error text or request headers.
    } finally {
      clearTimeout(timeout)
      this.request = undefined
    }
    if (this.closed) return
    if (!entries) {
      if (!this.retryMs) this.options.log('warn', 'mesh tracker: unavailable; retrying with backoff')
      this.retryMs = Math.min(this.retryMs ? this.retryMs * 2 : CHANGE_INTERVAL_MS, ANNOUNCE_INTERVAL_MS)
      this.schedule(performance.now() + this.retryMs)
      return
    }
    if (this.retryMs) this.options.log('info', 'mesh tracker: available again')
    this.retryMs = 0
    this.options.merge(entries)
    this.refresh()
  }
}
