// Source: Self-hosted VPS relay and daemon outbound tunnel spec, sections 6.2 and 6.3.
import { describe, expect, it } from 'vitest'
import { decodeRelayData, encodeRelayData, encodeRelayFrame, parseRelayFrame, relayEndToEndHeaders, type RelayFrame } from '../src/relay.ts'

const frames: RelayFrame[] = [
  { type: 'req', id: 1, method: 'POST', path: '/api/rpc?x=1', headers: [['origin', 'https://app.wrenyard.com'], ['cookie', 'a=1'], ['cookie', 'b=2']], body: true },
  { type: 'res', id: 0xFFFFFFFF, status: 206, headers: [['content-range', 'bytes 0-1/10']] },
  { type: 'end', id: 7 },
  { type: 'abort', id: 7, reason: 'client_closed' },
  { type: 'credit', id: 7, bytes: 65536 },
  { type: 'ping', at: 1 },
  { type: 'pong', at: 1 },
]

describe('Relay frames', () => {
  it('reads back every text frame it writes and a body chunk inside a binary frame', () => {
    for (const frame of frames) expect(parseRelayFrame(encodeRelayFrame(frame))).toEqual(frame)
    const chunk = Uint8Array.from([1, 2, 3])
    expect(decodeRelayData(encodeRelayData(0x01020304, chunk))?.id).toBe(0x01020304)
    expect(decodeRelayData(encodeRelayData(0x01020304, chunk))?.chunk).toEqual(chunk)
  })

  it('is refused when it is not a frame of the protocol', () => {
    const malformed = [
      'not json', '[]', 'null', '{"type":"nope","id":1}', '{"type":"req"}',
      { type: 'req', id: 0, method: 'GET', path: '/api/health', headers: [], body: false },
      { type: 'req', id: 1, method: 'GET', path: 'api/health', headers: [], body: false },
      { type: 'req', id: 1, method: 'GET', path: '/api/health', headers: {}, body: false },
      { type: 'res', id: 1, status: 99, headers: [] },
      { type: 'res', id: 1, status: 200, headers: [['content-length', '5\r\nx-injected: 1']] },
      { type: 'abort', id: 1, reason: 'because' },
      { type: 'credit', id: 1, bytes: 0 },
      { type: 'end', id: 1.5 },
      { type: 'ping', at: 'now' },
    ]
    for (const value of malformed) expect(parseRelayFrame(typeof value === 'string' ? value : JSON.stringify(value)), JSON.stringify(value)).toBeUndefined()
    expect(decodeRelayData(Uint8Array.of(1, 2, 3, 4))).toBeUndefined()
  })

  it('keeps the end-to-end headers and leaves out the headers of one connection', () => {
    const headers: [string, string][] = [
      ['Host', 'relay.example.com'], ['Connection', 'keep-alive, X-Private'], ['Keep-Alive', 'timeout=5'], ['Transfer-Encoding', 'chunked'], ['Upgrade', 'websocket'],
      ['Proxy-Authorization', 'Basic abc'], ['X-Private', '1'], ['Cf-Access-Jwt-Assertion', 'jwt'], ['Content-Range', 'bytes 0-1/10'], ['Set-Cookie', 'a=1'],
    ]
    expect(relayEndToEndHeaders(headers)).toEqual([
      ['cf-access-jwt-assertion', 'jwt'], ['content-range', 'bytes 0-1/10'], ['set-cookie', 'a=1'],
    ])
  })
})
