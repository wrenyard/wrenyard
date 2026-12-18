import { EventEmitter } from 'node:events'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { MeshHub } from '@wrenyard/mesh'
import { RELAY_CLOSE_PROTOCOL_ERROR, RELAY_PROTOCOL_ERROR_LIMIT, encodeRelayData, encodeRelayFrame, type RelayFrame } from '@wrenyard/protocol/relay'
import { startRelayTunnel } from '../lib/server/relay-tunnel.mts'

class TestSocket extends EventEmitter {
  readyState = 1
  send = vi.fn()
  close = vi.fn((code: number) => { this.readyState = 3; this.emit('close', code) })
  terminate() {}
  receive(frame: RelayFrame) { this.emit('message', Buffer.from(encodeRelayFrame(frame)), false) }
  chunk(id: number) { this.emit('message', encodeRelayData(id, Buffer.from('data')), true) }
}

let socket: TestSocket
beforeEach(() => { socket = new TestSocket() })
vi.mock('ws', () => ({
  WebSocket: class {
    static OPEN = 1
    static CLOSED = 3
    constructor() { return socket }
  },
  WebSocketServer: class {
    handleUpgrade(_req: unknown, _socket: unknown, _head: unknown, accept: (ws: TestSocket) => void) { accept(socket) }
    close() {}
  },
}))

it('ignores in-flight responses across browser cancellations and still closes on the tenth malformed frame', () => {
  const hub = new MeshHub({ directory: true })
  onTestFinished(() => hub.close())
  const upgrade = new IncomingMessage(new Socket())
  hub.upgrade(upgrade, upgrade.socket, Buffer.alloc(0), { key: 'node', label: 'node' })

  for (let id = 1; id <= 12; id++) {
    const req = new IncomingMessage(new Socket())
    hub.forward(req, new ServerResponse(req), 'node', '/api/events')
    const head: RelayFrame = { type: 'res', id, status: 200, headers: [] }
    const streaming = id % 2 === 1
    if (streaming) socket.receive(head)
    req.socket.emit('close')
    expect(socket.send).toHaveBeenLastCalledWith(encodeRelayFrame({ type: 'abort', id, reason: 'client_closed' }))
    socket.send.mockClear()
    if (!streaming) socket.receive(head)
    for (let i = 0; i < 20; i++) socket.chunk(id)
    socket.receive({ type: 'end', id })
    socket.receive({ type: 'abort', id, reason: 'upstream_failed' })
    expect(socket.send).not.toHaveBeenCalled()
  }

  socket.chunk(1)
  expect(socket.send).not.toHaveBeenCalled()
  for (let i = 1; i < RELAY_PROTOCOL_ERROR_LIMIT; i++) socket.chunk(999)
  expect(hub.online('node')).toBe(true)
  // Even a retired ID cannot make a binary frame with no payload valid.
  socket.emit('message', encodeRelayData(1, Buffer.alloc(0)), true)
  expect(socket.close).toHaveBeenCalledWith(RELAY_CLOSE_PROTOCOL_ERROR)
  expect(hub.online('node')).toBe(false)
})

it('ignores late uploads after the tunnel aborts or retires an exchange', () => {
  const tunnel = startRelayTunnel({ url: 'https://relay.example.org', port: 0, token: 'test', version: '1', envName: () => 'node', log: vi.fn() })
  onTestFinished(() => tunnel.close())
  for (const id of [1, 2]) {
    // A refused path ends the answer immediately while the upload is still open.
    socket.receive({ type: 'req', id, method: 'POST', path: '/outside', body: true, headers: [] })
    expect(socket.send).toHaveBeenLastCalledWith(encodeRelayFrame({ type: 'end', id }))
    socket.receive(id === 1 ? { type: 'abort', id, reason: 'client_closed' } : { type: 'end', id })
    socket.send.mockClear()
    for (let i = 0; i < 20; i++) socket.chunk(id)
    socket.receive({ type: 'end', id })
    socket.receive({ type: 'credit', id, bytes: 1 })
    socket.receive({ type: 'abort', id, reason: 'client_closed' })
    expect(socket.send).not.toHaveBeenCalled()
    expect(socket.close).not.toHaveBeenCalled()
  }
  socket.chunk(999)
  expect(socket.send).toHaveBeenCalledWith(encodeRelayFrame({ type: 'abort', id: 999, reason: 'protocol_error' }))
})
