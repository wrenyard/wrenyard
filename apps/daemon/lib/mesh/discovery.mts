import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { createSocket, type Socket, type SocketOptions } from 'node:dgram'
import { isIPv4 } from 'node:net'
import { isNodeId } from '@wrenyard/protocol/mesh'
import type { MeshLog } from './directory.mts'

const GROUP = '239.255.47.82'
const MAGIC = Buffer.from('WYM1')
const IV_BYTES = 12
const TAG_BYTES = 16
const MAX_PACKET_BYTES = 1200
const REPLY_INTERVAL_MS = 1_000

export interface LanInterface { address: string; netmask: string }

export type DiscoverySocket = Pick<Socket, 'on' | 'bind' | 'unref' | 'close' | 'addMembership' | 'dropMembership'
  | 'setBroadcast' | 'setMulticastInterface' | 'send'>

export type DiscoverySocketFactory = (options: SocketOptions) => DiscoverySocket

interface Announcement { nodeId: string; port: number; revision: number }

interface DiscoveryOptions {
  key: Buffer
  port: number
  nodeId: string
  self: () => Announcement | undefined
  onHint: (announcement: Announcement, address: string) => boolean
  log: MeshLog
  createSocket?: DiscoverySocketFactory
}

function encode(key: Buffer, announcement: Announcement): Buffer {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  return Buffer.concat([MAGIC, iv, cipher.update(JSON.stringify(announcement)), cipher.final(), cipher.getAuthTag()])
}

function decode(key: Buffer, packet: Buffer): Announcement | undefined {
  const headerBytes = MAGIC.length + IV_BYTES
  if (packet.length <= headerBytes + TAG_BYTES || packet.length > MAX_PACKET_BYTES || !packet.subarray(0, MAGIC.length).equals(MAGIC)) return
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, packet.subarray(MAGIC.length, headerBytes))
    decipher.setAuthTag(packet.subarray(-TAG_BYTES))
    const plaintext = Buffer.concat([decipher.update(packet.subarray(headerBytes, -TAG_BYTES)), decipher.final()])
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)) as Partial<Announcement> | null
    if (value && Object.keys(value).length === 3 && isNodeId(value.nodeId)
      && typeof value.port === 'number' && Number.isInteger(value.port) && value.port >= 1 && value.port <= 65535
      && typeof value.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision >= 1) {
      return { nodeId: value.nodeId, port: value.port, revision: value.revision }
    }
  } catch {
    // Invalid or unauthenticated packets are normal on a shared UDP port.
  }
}

function subnetBroadcast({ address, netmask }: LanInterface): string | undefined {
  const mask = netmask.split('.').map(Number)
  // Point-to-point and single-address networks have no directed broadcast.
  if (mask.slice(0, 3).every(octet => octet === 255) && mask[3]! >= 254) return
  return address.split('.').map((octet, index) => Number(octet) | (255 ^ mask[index]!)).join('.')
}

interface Sender {
  socket: DiscoverySocket
  multicast: boolean
  broadcast: boolean
}

/** Encrypted IPv4 announcements. Every address received here still needs a TLS hello. */
export class LanDiscovery {
  private readonly createSocket: DiscoverySocketFactory
  private readonly senders = new Map<string, Sender>()
  private receiver: DiscoverySocket | undefined
  private listening = false
  private warned = false
  private nextReply = -Infinity
  private interfaces = new Map<string, LanInterface>()

  constructor(private readonly options: DiscoveryOptions) {
    this.createSocket = options.createSocket ?? createSocket
  }

  start(): void {
    try {
      const socket = this.createSocket({ type: 'udp4', reuseAddr: true })
      this.receiver = socket
      socket.on('error', error => {
        this.warn(error)
        this.close()
      })
      socket.on('message', (packet, remote) => this.receive(packet, remote.address))
      socket.bind(this.options.port, '0.0.0.0', () => {
        if (this.receiver !== socket) return
        this.listening = true
        this.announce()
      })
      socket.unref()
    } catch (error) {
      this.warn(error)
      this.close()
    }
  }

  update(interfaces: LanInterface[]): void {
    this.interfaces = new Map(interfaces.map(network => [network.address, network]))
    this.announce()
  }

  close(): void {
    const receiver = this.receiver
    this.receiver = undefined
    this.listening = false
    if (receiver) this.closeSocket(receiver)
    for (const { socket } of this.senders.values()) this.closeSocket(socket)
    this.senders.clear()
  }

  private announce(): void {
    const receiver = this.receiver
    if (!receiver || !this.listening) return
    for (const [address, sender] of this.senders) {
      if (!this.interfaces.has(address)) {
        this.senders.delete(address)
        this.run(() => receiver.dropMembership(GROUP, address))
        this.closeSocket(sender.socket)
      }
    }
    for (const network of this.interfaces.values()) {
      const sender = this.senders.get(network.address)
      if (sender) this.send(sender, network)
      else this.openSender(receiver, network.address)
    }
  }

  private openSender(receiver: DiscoverySocket, address: string): void {
    this.run(() => receiver.addMembership(GROUP, address))
    try {
      const socket = this.createSocket({ type: 'udp4' })
      const sender: Sender = { socket, multicast: false, broadcast: false }
      this.senders.set(address, sender)
      socket.on('error', error => this.warn(error))
      socket.bind(0, address, () => {
        const network = this.interfaces.get(address)
        if (!network || this.senders.get(address) !== sender) return
        sender.multicast = this.run(() => socket.setMulticastInterface(address))
        sender.broadcast = this.run(() => socket.setBroadcast(true))
        this.send(sender, network)
      })
      socket.unref()
    } catch (error) {
      this.warn(error)
    }
  }

  private send(sender: Sender, network: LanInterface): void {
    const self = this.options.self()
    if (!self) return
    const broadcast = sender.broadcast && subnetBroadcast(network)
    if (!sender.multicast && !broadcast) return
    const packet = encode(this.options.key, self)
    if (sender.multicast) this.sendTo(sender.socket, packet, GROUP)
    if (broadcast) this.sendTo(sender.socket, packet, broadcast)
  }

  private sendTo(socket: DiscoverySocket, packet: Buffer, address: string): void {
    this.run(() => socket.send(packet, this.options.port, address, error => { if (error) this.warn(error) }))
  }

  private receive(packet: Buffer, address: string): void {
    if (!this.listening || !isIPv4(address)) return
    const announcement = decode(this.options.key, packet)
    if (!announcement || announcement.nodeId === this.options.nodeId) return
    const reply = this.options.onHint(announcement, address)
    const now = performance.now()
    if (reply && now >= this.nextReply) {
      this.nextReply = now + REPLY_INTERVAL_MS
      this.announce()
    }
  }

  private run(action: () => void): boolean {
    try { action(); return true }
    catch (error) { this.warn(error); return false }
  }

  private closeSocket(socket: DiscoverySocket): void {
    // A failed bind can leave the socket closed already.
    try { socket.close() } catch { /* already closed */ }
  }

  private warn(error: unknown): void {
    if (this.warned) return
    this.warned = true
    const code = (error as NodeJS.ErrnoException).code
    this.options.log('warn', `mesh discovery: UDP unavailable${code ? ` (${code})` : ''}`)
  }
}
