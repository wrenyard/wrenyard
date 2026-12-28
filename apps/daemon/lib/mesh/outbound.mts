/**
 * The connections from this device to the gateways of the mesh: at most two, kept up for as long as
 * they last, and replaced from the candidates when one is lost.
 *
 * Candidates are the gateways of the directory and the configured seeds, without this device's own
 * address. A gateway seen within the last half hour comes first, then the others, each group by
 * nodeId, and a bare address last: every device ranks them the same way, so the devices gather on the
 * same gateways and the directory does not split. An established connection is never dropped because
 * the ranking changed. A gateway that refused the connection is left alone for a growing wait, from
 * one second to one minute, and tried again.
 *
 * Another connection that announces this device's identity takes the place of this one (`4001`):
 * this process then stays off the gateways until it restarts, the way the red and green slots of one
 * device hand over.
 */
import type { MeshDirectoryEntry } from '@wrenyard/protocol/mesh'
import { MESH_REQUEST_HOST, RELAY_CLOSE_REPLACED } from '@wrenyard/protocol/relay'
import type { MeshConfig } from '../config/types.mts'
import {
  RELAY_RECONNECT_JITTER, RELAY_RECONNECT_MAX_MS, RELAY_RECONNECT_MIN_MS, RELAY_REFUSED_STATUS,
  startRelayTunnel, type RelayTunnel,
} from '../server/relay-tunnel.mts'
import type { MeshDirectory, MeshLog } from './directory.mts'
import type { MeshExchange, MeshLink } from './exchange.mts'

/** Most gateways one device keeps a connection to. */
export const MESH_MAX_GATEWAYS = 2
/** A gateway seen within this long ranks before one whose record is older. */
export const MESH_RECENT_MS = 30 * 60_000

export interface MeshOutboundOptions {
  /** The identity this device announces. */
  nodeId: string
  config: MeshConfig
  /** The Bearer this device presents: the connect subkey of the shared credential, as hex. */
  credential: string
  directory: MeshDirectory
  exchange: MeshExchange
  /** The port of this device's web service on 127.0.0.1. */
  port: number
  version: string
  /** Required by the tunnel client; a connection to a gateway announces the nodeId instead and never reads the name. */
  envName: () => string
  log: MeshLog
  /** Where a gateway is reached, while its address keeps naming it. Only a test that runs gateways on loopback ports replaces it. */
  reach?: (origin: string) => string
  now?: () => number
}

/** One gateway worth a connection. */
interface Candidate { url: string; nodeId?: string; recent: boolean }
/** A connection that is being made or is up. */
interface Connection {
  url: string
  link: MeshLink
  tunnel?: RelayTunnel
  /** The first directory frame of the connection arrived and named the device behind the address. */
  named?: boolean
}
/** How long a gateway that could not be connected is left alone. */
interface Backoff { attempts: number; notBefore: number }

export class MeshOutbound {
  private readonly connections = new Map<string, Connection>()
  private readonly backoff = new Map<string, Backoff>()
  /** The device behind an address, as the first directory frame over that address named it. */
  private readonly known = new Map<string, string>()
  private readonly now: () => number
  private timer: NodeJS.Timeout | undefined
  private stopped = false
  /** A refused credential is logged once per streak, not once per retry. */
  private refusalLogged = false

  constructor(private readonly options: MeshOutboundOptions) {
    this.now = options.now ?? Date.now
  }

  /** Fills the connections up to the limit; later calls fill what a lost connection freed or a new gateway offers. */
  refresh(): void {
    this.tick()
  }

  /** Closes every connection with 1001 and stops connecting. Resolves once the connections are gone. */
  async close(): Promise<void> {
    await this.stop()
  }

  private async stop(): Promise<void> {
    this.stopped = true
    clearTimeout(this.timer)
    this.timer = undefined
    const closing: Promise<void>[] = []
    for (const connection of this.connections.values()) {
      this.options.exchange.detach(connection.link)
      if (connection.tunnel) closing.push(connection.tunnel.close())
    }
    this.connections.clear()
    await Promise.all(closing)
  }

  private tick(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    if (this.stopped) return
    const now = this.now()
    const candidates = this.candidates()
    while (this.connections.size < MESH_MAX_GATEWAYS) {
      const next = this.pick(candidates, now)
      if (!next) break
      this.connect(next)
    }
    // The earliest moment a gateway that is left alone becomes worth another try.
    const waits = [...this.backoff.values()].map(entry => entry.notBefore).filter(notBefore => notBefore > now)
    if (waits.length === 0) return
    this.timer = setTimeout(() => { this.timer = undefined; this.tick() }, Math.min(...waits) - now)
    this.timer.unref?.()
  }

  /** Every gateway this device could connect to, best first; gateways that disappeared are forgotten. */
  private candidates(): Candidate[] {
    const { config, directory } = this.options
    const self = directory.self().nodeId
    const found = new Map<string, Candidate>()
    for (const entry of directory.entries()) {
      if (entry.publicUrl === undefined || entry.nodeId === self || entry.publicUrl === config.publicUrl) continue
      found.set(entry.publicUrl, { url: entry.publicUrl, nodeId: entry.nodeId, recent: entry.ageMs <= MESH_RECENT_MS })
    }
    for (const seed of config.seeds) {
      if (seed === config.publicUrl || found.has(seed)) continue
      found.set(seed, { url: seed, nodeId: this.known.get(seed), recent: false })
    }
    const all = [...found.values()]
    const urls = new Set(all.map(candidate => candidate.url))
    for (const url of this.backoff.keys()) if (!urls.has(url)) this.backoff.delete(url)
    for (const url of this.known.keys()) if (!urls.has(url)) this.known.delete(url)
    const identified = all.filter(candidate => candidate.nodeId !== undefined)
      .sort((a, b) => Number(a.recent) - Number(b.recent) || (a.nodeId! < b.nodeId! ? -1 : 1))
    return [...identified, ...all.filter(candidate => candidate.nodeId === undefined)]
  }

  /** The first candidate that is neither connected nor left alone right now. */
  private pick(candidates: Candidate[], now: number): Candidate | undefined {
    const connected = new Set([...this.connections.values()].flatMap(connection => connection.link.nodeId === undefined ? [] : [connection.link.nodeId]))
    return candidates.find(candidate => {
      const nodeId = candidate.nodeId ?? this.known.get(candidate.url)
      return !this.connections.has(candidate.url) && (nodeId === undefined || !connected.has(nodeId))
        && (this.backoff.get(candidate.url)?.notBefore ?? 0) <= now
    })
  }

  private connect(candidate: Candidate): void {
    const connection: Connection = { url: candidate.url, link: { nodeId: candidate.nodeId, sendDirectory: nodes => connection.tunnel?.sendDirectory(nodes) } }
    this.connections.set(candidate.url, connection)
    connection.tunnel = startRelayTunnel({
      url: candidate.url, connectTo: this.options.reach?.(candidate.url) ?? candidate.url, token: this.options.credential, port: this.options.port,
      version: this.options.version, envName: this.options.envName, log: this.options.log,
      mesh: {
        nodeId: this.options.nodeId, host: MESH_REQUEST_HOST,
        onOpen: () => this.opened(connection),
        onDirectory: nodes => this.received(connection, nodes),
        onDisconnect: close => this.lost(connection, close),
      },
    })
  }

  private opened(connection: Connection): void {
    this.backoff.delete(connection.url)
    this.refusalLogged = false
    this.options.log('info', `mesh: connected to the gateway ${connection.url}`)
    this.options.exchange.attach(connection.link)
  }

  private received(connection: Connection, nodes: MeshDirectoryEntry[]): void {
    const link = connection.link
    const unnamed = link.nodeId === undefined
    // The first frame of a connection opens with the gateway's own record: that, and not what the directory
    // guessed of this address, is the device behind it.
    const named = !connection.named && nodes[0] !== undefined ? nodes[0].nodeId : undefined
    if (named !== undefined) {
      connection.named = true
      link.nodeId = named
      // A record of any other device under this address is a leftover, and whatever the directory guessed of the
      // address gives way before the frame is merged.
      this.known.set(connection.url, named)
      this.options.directory.backs(connection.url, named)
    }
    this.options.exchange.receive(link, nodes)
    if (named === undefined || !unnamed) return
    // A bare address turned out to be a device this device already reaches over another connection: the duplicate is closed.
    const twin = [...this.connections.values()].find(other => other !== connection && other.link.nodeId === link.nodeId)
    if (!twin) return
    this.options.log('info', `mesh: ${connection.url} is the device behind ${twin.url}; closing the duplicate connection`)
    void connection.tunnel?.close().then(() => { this.forget(connection); this.tick() })
  }

  private lost(connection: Connection, close: { code: number; refused?: number; stable: boolean; silent: boolean }): void {
    this.forget(connection)
    if (close.code === RELAY_CLOSE_REPLACED) {
      this.options.log('warn', 'mesh: another connection announced this device; this process stays off the gateways until it restarts')
      void this.stop()
      return
    }
    const wait = this.holdBack(connection.url, close)
    if (close.refused === RELAY_REFUSED_STATUS) {
      // The credential differs on one side. It is fixed by a change on the gateway or in the config, not by trying often.
      if (!this.refusalLogged) this.options.log('warn', `mesh: the gateway ${connection.url} refused the credential; retrying every 60 seconds`)
      this.refusalLogged = true
    } else {
      const why = close.silent ? 'it fell silent' : `code ${close.code}`
      this.options.log('warn', `mesh: lost the gateway ${connection.url} (${why}); trying another gateway, this one again in ${seconds(wait)}`)
    }
    this.tick()
  }

  /** Leaves the gateway alone for a wait that doubles each time, from one second to one minute; a connection that stayed up starts the wait over. */
  private holdBack(url: string, close: { refused?: number; stable: boolean }): number {
    const now = this.now()
    let entry = this.backoff.get(url)
    if (!entry || close.stable) entry = { attempts: 0, notBefore: 0 }
    let wait = RELAY_RECONNECT_MAX_MS
    if (close.refused !== RELAY_REFUSED_STATUS) {
      entry.attempts += 1
      wait = Math.min(RELAY_RECONNECT_MIN_MS * 2 ** (entry.attempts - 1), RELAY_RECONNECT_MAX_MS)
    }
    entry.notBefore = now + Math.round(wait * (1 + (Math.random() * 2 - 1) * RELAY_RECONNECT_JITTER))
    this.backoff.set(url, entry)
    return wait
  }

  private forget(connection: Connection): void {
    if (this.connections.get(connection.url) === connection) this.connections.delete(connection.url)
    this.options.exchange.detach(connection.link)
  }
}

/** A wait in seconds, as the log names it. */
function seconds(ms: number): string {
  return `${Math.round(ms / 100) / 10}s`
}
