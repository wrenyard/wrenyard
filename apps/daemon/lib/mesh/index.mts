import { join } from 'node:path'
import type { MeshHealth, MeshHealthNode, MeshNodeRecord, MeshReach } from '@wrenyard/protocol/mesh'
import type { MeshConfig, NodeRegistryConfig, WebConfig } from '../config/types.mts'
import { MeshCalls } from './call.mts'
import { MeshDirectory, type MeshLog } from './directory.mts'
import type { DiscoverySocketFactory, LanInterface } from './discovery.mts'
import { MeshExchange } from './exchange.mts'
import { MeshGateway } from './gateway.mts'
import { deriveMeshKey } from './keys.mts'
import { MeshLan } from './lan.mts'
import { MeshOutbound } from './outbound.mts'
import { MeshTracker } from './tracker.mts'

export { loadOrCreateNodeId, nodeIdentityPath } from './node-id.mts'
export { deriveMeshKey } from './keys.mts'
export { MeshDirectory, MESH_DIRECTORY_WRITE_INTERVAL_MS, type MeshDirectoryOptions, type MeshLog } from './directory.mts'
export { MeshExchange, MESH_EXCHANGE_DEBOUNCE_MS, type MeshLink } from './exchange.mts'
export { MeshOutbound, MESH_MAX_GATEWAYS, type MeshOutboundOptions } from './outbound.mts'
export { MeshGateway, type MeshGatewayOptions } from './gateway.mts'

/** How often the record of this device is published anew without a change, so the others keep seeing it. */
export const MESH_SELF_REFRESH_MS = 5 * 60_000
/** How often the name of this device is read again, so a rename reaches the others within seconds. */
export const MESH_NAME_CHECK_MS = 30_000

export interface MeshRuntimeOptions {
  /** The identity of this device. */
  nodeId: string
  /** The mesh part of the node config; present once `nodes.meshToken` is configured. */
  config: MeshConfig
  /** The web block: a device without `web.cfAccess` refuses forwarded browser requests. */
  web?: WebConfig
  /** The device name, read again for every publication of the record of this device. */
  envName: () => string
  version: string
  stateRoot: string
  log: MeshLog
  now?: () => number
  /** Where a gateway is reached, while its address keeps naming it. Only a test that runs gateways on loopback ports sets it. */
  reach?: (origin: string) => string
  /** Override the interface list and UDP sockets in LAN tests. */
  interfaces?: () => LanInterface[]
  createDiscoverySocket?: DiscoverySocketFactory
  /**
   * This process keeps its state in a private root but reads the regular configuration, so it is a temporary
   * process of this device and not a device of its own: the mesh stays off and nothing is announced.
   */
  transient?: boolean
}

/**
 * The mesh of one daemon: the directory of the devices it knows about, the gateway other devices
 * connect to when this device has a public address, the connections to the other gateways, and the
 * directory exchanged over all of them. The daemon wires it once: the web service takes the gateway
 * and the health projection, `start` connects once the web service listens, and `close` runs before
 * the web service is closed.
 */
export class MeshRuntime {
  readonly directory: MeshDirectory
  readonly exchange: MeshExchange
  /** Present only for a device with a public address. */
  readonly gateway: MeshGateway | undefined
  readonly lan: MeshLan | undefined
  readonly calls: MeshCalls
  /** Present once the web service listens and `start` connected this device to the other gateways. */
  private outbound: MeshOutbound | undefined
  /** The Bearer this device presents to a gateway, and the one its own gateway accepts: the connect subkey of the credential, as hex. */
  private readonly credential: string
  private readonly tracker: MeshTracker | undefined
  private nameTimer: NodeJS.Timeout | undefined
  private refreshTimer: NodeJS.Timeout | undefined

  constructor(private readonly options: MeshRuntimeOptions) {
    const { nodeId, config, envName, version, stateRoot, log, now, web } = options
    this.directory = new MeshDirectory({
      path: join(stateRoot, 'mesh', 'directory.json'), nodeId, now, log, onMerge: () => this.lan?.refresh(),
      self: { envName: envName(), version, ...(config.publicUrl !== undefined && { publicUrl: config.publicUrl }), lanUrls: [] },
    })
    this.exchange = new MeshExchange(this.directory, { onMerged: () => this.outbound?.refresh() })
    if (config.trackerUrl !== undefined) this.tracker = new MeshTracker({
      url: config.trackerUrl, credential: deriveMeshKey(config.meshToken, 'tracker').toString('hex'),
      self: () => this.directory.self(), merge: entries => this.exchange.receive(undefined, entries), log,
    })
    this.credential = deriveMeshKey(config.meshToken, 'connect').toString('hex')
    this.gateway = config.publicUrl === undefined ? undefined : new MeshGateway({ credential: this.credential, exchange: this.exchange, log })
    if (config.lan.enabled) this.lan = new MeshLan({
      port: config.lan.port, psk: deriveMeshKey(config.meshToken, 'lanPsk'), directory: this.directory, log, now,
      discoveryKey: deriveMeshKey(config.meshToken, 'discovery'), interfaces: options.interfaces,
      createDiscoverySocket: options.createDiscoverySocket,
      publish: lanUrls => this.publish({ lanUrls }), merge: entries => this.exchange.receive(undefined, entries),
    })
    this.calls = new MeshCalls({ nodeId, version, now, log, key: deriveMeshKey(config.meshToken, 'call'),
      noncePath: join(stateRoot, 'mesh', 'call-nonces.sqlite'),
      send: async (target, request) => await this.lan?.call(target, request) ?? await this.gateway?.call(target, request) ?? { error: 'node_offline' },
    })
    if (!web?.cfAccess) log('warn', 'mesh: web.cfAccess is not configured; forwarded browser requests are refused')
  }

  /** Starts tracker discovery and connects to gateways when the local web service can handle forwarded requests. */
  start(web: { port: number | null }): void {
    const { nodeId, config, envName, version, log, reach, now } = this.options
    if (web.port === null) {
      log('warn', 'mesh: the web service is not listening; this device connects to no gateway')
      if (!this.tracker) return
    } else {
      this.outbound = new MeshOutbound({
        nodeId, config, credential: this.credential, directory: this.directory, exchange: this.exchange, port: web.port, version, envName, log, reach, now,
      })
      this.outbound.refresh()
    }
    this.tracker?.start()
    this.nameTimer = setInterval(() => {
      if (this.options.envName() !== this.directory.self().envName) this.publish({})
    }, MESH_NAME_CHECK_MS)
    this.nameTimer.unref?.()
    this.armRefresh()
  }

  /** Whether a peer device is currently reachable for mesh calls (via LAN or gateway). */
  online(nodeId: string): boolean {
    return Boolean(this.lan?.online(nodeId) || this.gateway?.online(nodeId))
  }

  /** What `/api/health` publishes of the mesh: the other devices in the directory, without their LAN addresses. */
  health(route?: MeshReach): MeshHealth {
    const nodes: MeshHealthNode[] = []
    for (const entry of this.directory.entries()) {
      if (entry.nodeId === this.options.nodeId) continue
      const online = route === 'mesh' ? this.gateway?.online(entry.nodeId) : route === 'lan' && this.lan?.online(entry.nodeId)
      nodes.push({
        nodeId: entry.nodeId, envName: entry.envName, version: entry.version, ageMs: entry.ageMs,
        ...(entry.publicUrl !== undefined && { publicUrl: entry.publicUrl }), ...(online && { reach: route }),
      })
    }
    return { nodes }
  }

  /** Publishes a change of the record of this device and sends it to every connected device. */
  publish(change: Partial<Omit<MeshNodeRecord, 'nodeId' | 'revision'>> = {}): void {
    const record = this.directory.publish({ envName: this.options.envName(), version: this.options.version, ...change })
    this.exchange.publish(record)
    this.tracker?.refresh()
    this.armRefresh()
  }

  /** Closes the connections to the other gateways, takes the connected devices offline and saves the directory. */
  async close(): Promise<void> {
    this.tracker?.close()
    clearInterval(this.nameTimer)
    this.nameTimer = undefined
    clearTimeout(this.refreshTimer)
    this.refreshTimer = undefined
    await this.lan?.close()
    await this.outbound?.close()
    this.gateway?.close()
    this.exchange.close()
    await Promise.all([this.calls.close(), this.directory.close()])
  }

  /** The record goes out again after five minutes without a change, which keeps it seen on the other devices. */
  private armRefresh(): void {
    clearTimeout(this.refreshTimer)
    this.refreshTimer = setTimeout(() => { this.refreshTimer = undefined; this.publish({}) }, MESH_SELF_REFRESH_MS)
    this.refreshTimer.unref?.()
  }
}

/** Starts the mesh of a daemon that configured `nodes.meshToken`. */
export function startMesh(options: MeshRuntimeOptions): MeshRuntime {
  return new MeshRuntime(options)
}

/**
 * The mesh of a daemon once `nodes.meshToken` is configured, or undefined while the mesh is off, so that nothing of it runs.
 * A temporary process of a device stays off the mesh as well: it would announce an identity of its own under the
 * device's name and address, and the other devices would list a ghost next to the device.
 */
export function meshFor(registry: NodeRegistryConfig | undefined, deps: Omit<MeshRuntimeOptions, 'config'>): MeshRuntime | undefined {
  if (!registry?.mesh) return undefined
  if (deps.transient) {
    deps.log('warn', 'mesh: this process keeps a private state root but reads the regular configuration; it stays off the mesh and announces nothing')
    return undefined
  }
  return startMesh({ ...deps, config: registry.mesh })
}
