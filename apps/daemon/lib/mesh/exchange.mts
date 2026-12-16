/**
 * The exchange of the directory with the devices this device is connected to, over gateway connections
 * in both directions: the devices that connected to this device's gateway and the gateways this device
 * connected to.
 *
 * A link that opens gets the whole directory at once, this device's own record first. From then on a
 * link receives a record only when a newer revision of it is known than the one the link last carried:
 * a change merged in from other links, or a new record of this device. A record that is not newer
 * than what is known changes nothing, so a change dies out once every device has it, and the exchange
 * never circles. Changes are collected for a second before they go out.
 */
import type { MeshDirectoryEntry, MeshNodeRecord } from '@wrenyard/protocol/mesh'
import type { MeshDirectory } from './directory.mts'

/** How long changes are collected before they go out, so that a burst of them travels as one frame. */
export const MESH_EXCHANGE_DEBOUNCE_MS = 1_000

/** One connection over which devices are exchanged. */
export interface MeshLink {
  /** The device at the other end, once the first directory frame it sent named it. */
  nodeId?: string
  /** Sends devices, in frames of at most 256 entries. */
  sendDirectory(nodes: readonly MeshDirectoryEntry[]): void
}

export interface MeshExchangeOptions {
  /** Devices were merged in from another device: a gateway among them may be worth connecting to. */
  onMerged?: (records: MeshNodeRecord[]) => void
  debounceMs?: number
}

export class MeshExchange {
  private readonly links = new Set<MeshLink>()
  /** The revision of each device every link last carried or delivered, by nodeId; absent until the link opened. */
  private readonly carried = new WeakMap<MeshLink, Map<string, number>>()
  /** The newest known revision of every device with a change not yet sent, by nodeId. */
  private pending = new Map<string, number>()
  private timer: NodeJS.Timeout | undefined

  constructor(private readonly directory: MeshDirectory, private readonly options: MeshExchangeOptions = {}) {}

  /** The link is open: it gets the whole directory at once, this device's own record first. */
  attach(link: MeshLink): void {
    this.links.add(link)
    const entries = this.directory.entries()
    const own = entries.find(entry => entry.nodeId === this.directory.self().nodeId)
    const whole = own ? [own, ...entries.filter(entry => entry !== own)] : entries
    link.sendDirectory(whole)
    this.carried.set(link, new Map(whole.map(entry => [entry.nodeId, entry.revision])))
  }

  /** The link is gone. */
  detach(link: MeshLink): void {
    this.links.delete(link)
    this.carried.delete(link)
  }

  /** A link delivered devices: what is new is merged and, after the debounce, goes to the links that do not have it. */
  receive(link: MeshLink | undefined, nodes: readonly MeshDirectoryEntry[]): void {
    // The first frame of a connection names the device that sent it.
    if (link && link.nodeId === undefined && nodes[0] !== undefined) link.nodeId = nodes[0].nodeId
    const fresh = this.directory.merge(nodes)
    if (!fresh.length) return
    // Whatever a link delivered, it carries; nothing of it goes back over that link.
    const carried = link && this.carried.get(link)
    for (const record of fresh) carried?.set(record.nodeId, record.revision)
    this.options.onMerged?.(fresh)
    this.changed(fresh)
  }

  /** The record of this device changed: it goes to every link that has an older one. */
  publish(record: MeshNodeRecord): void {
    this.changed([record])
  }

  /** Stops sending; the links themselves are closed by their owners. */
  close(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.links.clear()
    this.pending.clear()
  }

  private changed(records: readonly MeshNodeRecord[]): void {
    for (const record of records) this.pending.set(record.nodeId, Math.max(this.pending.get(record.nodeId) ?? 0, record.revision))
    if (this.timer) return
    this.timer = setTimeout(() => { this.timer = undefined; this.flush() }, this.options.debounceMs ?? MESH_EXCHANGE_DEBOUNCE_MS)
    this.timer.unref?.()
  }

  private flush(): void {
    const pending = this.pending
    this.pending = new Map()
    if (pending.size === 0 || this.links.size === 0) return
    const entries = this.directory.entries()
    for (const link of this.links) {
      const carried = this.carried.get(link)
      const due = entries.filter(entry => (carried?.get(entry.nodeId) ?? 0) < (pending.get(entry.nodeId) ?? 0))
      if (due.length === 0) continue
      link.sendDirectory(due)
      for (const entry of due) carried?.set(entry.nodeId, entry.revision)
    }
  }
}
