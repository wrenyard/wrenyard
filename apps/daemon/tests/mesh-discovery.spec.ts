// Peer-to-peer mesh spec, section 6.3. UDP and interface changes are injected; TLS hellos use loopback.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import type { RemoteInfo, SocketOptions } from 'node:dgram'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { LanDiscovery, type DiscoverySocket, type LanInterface } from '../lib/mesh/discovery.mts'
import { deriveMeshKey, meshFor } from '../lib/mesh/index.mts'
import { startWebServer } from '../lib/server/web-server.mts'

const token = 'synthetic-shared-mesh-token-for-discovery-tests'
const key = deriveMeshKey(token, 'discovery')
const group = '239.255.47.82'
const networks = [
  { address: '10.0.1.5', netmask: '255.255.255.0' },
  { address: '192.168.8.2', netmask: '255.255.255.0' },
]
const cleanup: (() => Promise<void>)[] = []
let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mesh-discovery-'))
  vi.stubEnv('WRENYARD_WEB_PORT', '0')
  vi.stubEnv('WRENYARD_STATE_HOME', root); vi.stubEnv('WRENYARD_CONFIG_HOME', join(root, 'config'))
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
})

afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function udp(failure?: 'bind' | 'send') {
  const transmissions: { packet: Buffer; port: number; target: string; source: string }[] = []
  class Socket extends EventEmitter<{ message: [Buffer, RemoteInfo]; error: [NodeJS.ErrnoException] }> {
    address = ''
    addMembership = vi.fn()
    dropMembership = vi.fn()
    setMulticastInterface = vi.fn()
    setBroadcast = vi.fn()
    close = vi.fn()
    unref = vi.fn()
    send(packet: Buffer, port: number, target: string, callback: (error: Error | null) => void) {
      transmissions.push({ packet, port, target, source: this.address })
      if (failure === 'send') callback(Object.assign(new Error('send denied'), { code: 'EACCES' }))
      else callback(null)
    }
    bind(_port: number, address: string, callback: () => void) {
      this.address = address
      queueMicrotask(() => {
        if (failure === 'bind') this.emit('error', Object.assign(new Error('bind denied'), { code: 'EACCES' }))
        else callback()
      })
    }
  }
  const sockets: Socket[] = []
  return {
    sockets,
    createSocket: (_options: SocketOptions): DiscoverySocket => {
      const socket = new Socket()
      sockets.push(socket)
      return socket as unknown as DiscoverySocket
    },
    transmissions: () => transmissions,
    receive: (packet: Buffer, address = '127.0.0.1') => sockets[0]!.emit('message', packet, { address, port: 55555, family: 'IPv4', size: packet.length }),
  }
}

async function startNode(envName: string, {
  interfaces = () => networks, transport = udp(), port = 0, enabled = true,
}: { interfaces?: () => LanInterface[]; transport?: ReturnType<typeof udp>; port?: number; enabled?: boolean } = {}) {
  const nodeId = randomUUID()
  const stateRoot = join(root, nodeId)
  const { nodes, web } = normalizeWrenyardServiceConfig({ nodes: { meshToken: token, lan: { enabled, port: port || 47822 } } }, { configDir: root })
  nodes!.mesh!.lan.port = port
  const warnings: string[] = []
  const mesh = meshFor(nodes, {
    nodeId, envName: () => envName, version: '2.0.0', stateRoot, web, interfaces, createDiscoverySocket: transport.createSocket,
    log: (level, message) => { if (level === 'warn') warnings.push(message) },
  })!
  const server = await startWebServer({ web, nodes, mesh, nodeId, envName,
    ipcPath: join(root, 'unused.sock'), workspace: () => stateRoot, warn: error => { throw error },
  })
  mesh.start(server.status)
  const stop = async () => { await mesh.close(); await server.close() }
  cleanup.push(stop)
  return { mesh, nodeId, transport, warnings, stop }
}

function seal(value: unknown, secret = key): Buffer {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', secret, iv)
  return Buffer.concat([Buffer.from('WYM1'), iv, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()])
}

function open(packet: Buffer) {
  const decipher = createDecipheriv('aes-256-gcm', key, packet.subarray(4, 16))
  decipher.setAuthTag(packet.subarray(-16))
  return JSON.parse(Buffer.concat([decipher.update(packet.subarray(16, -16)), decipher.final()]).toString())
}

describe('ST-1 encrypted LAN discovery', () => {
  it('announces on each interface at startup, after subnet changes and every thirty seconds', async () => {
    let interfaces = networks
    const node = await startNode('synthetic-device-name', { interfaces: () => interfaces })
    const sent = node.transport.transmissions
    const expected = [
      ['10.0.1.5', group], ['10.0.1.5', '10.0.1.255'],
      ['192.168.8.2', group], ['192.168.8.2', '192.168.8.255'],
    ]
    const first = sent()[0]!
    expect(sent().map(({ source, target }) => [source, target])).toEqual(expected)
    const receiver = node.transport.sockets[0]!
    expect(receiver.addMembership.mock.calls).toEqual([[group, '10.0.1.5'], [group, '192.168.8.2']])
    for (const socket of node.transport.sockets.slice(1)) {
      expect(socket.setMulticastInterface).toHaveBeenCalledWith(socket.address)
      expect(socket.setBroadcast).toHaveBeenCalledWith(true)
    }
    expect(first.packet.subarray(0, 4).toString()).toBe('WYM1')
    expect(first.packet.length).toBeLessThanOrEqual(1200)
    expect(open(first.packet)).toEqual({ nodeId: node.nodeId, port: first.port, revision: node.mesh.directory.self().revision })
    for (const value of [node.nodeId, 'synthetic-device-name', token, key]) expect(first.packet.includes(value)).toBe(false)

    await vi.advanceTimersByTimeAsync(29_999)
    expect(sent()).toHaveLength(4)
    await vi.advanceTimersByTimeAsync(1)
    expect(sent().slice(4).map(({ source, target }) => [source, target])).toEqual(expected)
    expect(sent()[4]!.packet.subarray(4, 16)).not.toEqual(first.packet.subarray(4, 16))

    interfaces = [{ ...networks[0]!, netmask: '255.255.255.128' }, { address: '10.2.0.4', netmask: '255.255.255.0' }]
    await vi.advanceTimersByTimeAsync(1_000)
    expect(sent().slice(8).map(({ source, target }) => [source, target])).toEqual([
      ['10.0.1.5', group], ['10.0.1.5', '10.0.1.127'], ['10.2.0.4', group], ['10.2.0.4', '10.2.0.255'],
    ])
    expect(receiver.dropMembership).toHaveBeenCalledWith(group, '192.168.8.2')
    expect(receiver.addMembership).toHaveBeenLastCalledWith(group, '10.2.0.4')
    await node.stop()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(sent()).toHaveLength(12)
    expect(node.transport.sockets.every(socket => socket.close.mock.calls.length === 1)).toBe(true)
    const disabled = await startNode('node-disabled', { enabled: false })
    expect(disabled.transport.sockets).toHaveLength(0)
  })

  it('discards invalid and self announcements silently and limits replies across unknown nodes', async () => {
    const transport = udp()
    const self = { nodeId: randomUUID(), port: 47822, revision: 1 }
    const onHint = vi.fn(() => true)
    const log = vi.fn()
    const discovery = new LanDiscovery({ ...self, key, self: () => self, onHint, log, createSocket: transport.createSocket })
    cleanup.push(async () => discovery.close())
    discovery.start()
    discovery.update(networks)
    await vi.advanceTimersByTimeAsync(0)
    const record = { ...self, nodeId: randomUUID() }
    const packet = seal(record)
    const tampered = Buffer.from(packet)
    tampered[16] = tampered[16]! ^ 1
    for (const invalid of [seal(record, deriveMeshKey(`${token}-other`, 'discovery')), tampered,
      packet.subarray(0, -1), Buffer.concat([packet, Buffer.alloc(1200)]), seal({ ...record, port: 65536 }),
      seal({ ...record, revision: 0 }), seal({ ...record, envName: 'unexpected' }), seal(self),
    ]) transport.receive(invalid)
    expect(transport.transmissions()).toHaveLength(4)
    expect(onHint).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()

    transport.receive(packet, '10.0.1.6')
    expect(onHint).toHaveBeenCalledWith(record, '10.0.1.6')
    for (let count = 1; count < 50; count++) transport.receive(seal({ ...record, nodeId: randomUUID() }))
    expect(onHint).toHaveBeenCalledTimes(50)
    expect(transport.transmissions()).toHaveLength(8)
    await vi.advanceTimersByTimeAsync(999)
    transport.receive(seal({ ...record, nodeId: randomUUID() }))
    expect(transport.transmissions()).toHaveLength(8)
    await vi.advanceTimersByTimeAsync(1)
    transport.receive(seal({ ...record, nodeId: randomUUID() }))
    expect(transport.transmissions()).toHaveLength(12)
  })

  it('uses the UDP source as a clue and confirms both peers through TLS without directory seeds', async () => {
    const a = await startNode('node-a')
    const b = await startNode('node-b')
    const packet = b.transport.transmissions()[0]!.packet
    a.transport.receive(packet)
    expect(a.mesh.health('lan').nodes).toEqual([])
    expect(a.transport.transmissions()).toHaveLength(8)
    b.transport.receive(a.transport.transmissions()[4]!.packet)
    expect(b.mesh.health('lan').nodes).toEqual([])
    await vi.waitFor(() => {
      expect(a.mesh.health('lan').nodes).toContainEqual(expect.objectContaining({ nodeId: b.nodeId, reach: 'lan' }))
      expect(b.mesh.health('lan').nodes).toContainEqual(expect.objectContaining({ nodeId: a.nodeId, reach: 'lan' }))
    })
  })

  it('cannot confirm a replayed identity when a different device now answers at its address', async () => {
    const old = await startNode('node-old')
    const { port, packet } = old.transport.transmissions()[0]!
    await old.stop()
    const replacement = await startNode('node-replacement', { port })
    const receiver = await startNode('node-receiver')
    receiver.transport.receive(packet)
    receiver.transport.receive(packet)
    expect(receiver.transport.transmissions()).toHaveLength(8)
    // The real TLS hello introduced the receiver to the replacement, whose identity fails the check.
    await vi.waitFor(() => expect(replacement.mesh.health().nodes).toContainEqual(expect.objectContaining({ nodeId: receiver.nodeId })))
    expect(receiver.mesh.health('lan').nodes).toEqual([])
  })

  it.each(['bind', 'send'] as const)('warns once after UDP %s denial and still confirms a directory address', async failure => {
    const receiver = await startNode('node-receiver', { transport: udp(failure) })
    const peer = await startNode('node-peer', { interfaces: () => [{ address: '127.0.0.1', netmask: '255.0.0.0' }] })
    receiver.mesh.directory.merge([{ ...peer.mesh.directory.self(), ageMs: 0 }])
    await vi.waitFor(() => expect(receiver.mesh.health('lan').nodes).toContainEqual(expect.objectContaining({ nodeId: peer.nodeId, reach: 'lan' })))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(receiver.warnings.filter(message => message.includes('mesh discovery'))).toEqual(['mesh discovery: UDP unavailable (EACCES)'])
  })
})
