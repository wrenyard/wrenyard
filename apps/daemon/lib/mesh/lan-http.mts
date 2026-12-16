import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http'
import { createServer, request, type RequestOptions } from 'node:https'
import type { ConnectionOptions, TLSSocket } from 'node:tls'
import { relayEndToEndHeaders } from '@wrenyard/protocol/relay'

const identity = 'wrenyard-mesh-v1'
const tls = { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: 'ECDHE-PSK-CHACHA20-POLY1305' } as const
export const LAN_CONNECT_TIMEOUT_MS = 1500
export const LAN_TARGET_HEADER = 'x-wrenyard-lan-target'

export function createLanServer(psk: Buffer, route: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer({ ...tls, handshakeTimeout: LAN_CONNECT_TIMEOUT_MS, pskCallback: (_socket, name) => name === identity ? psk : null }, route)
  server.on('tlsClientError', () => {})
  return server
}

export function requestLan(psk: Buffer, url: URL, options: RequestOptions, receive: (response: IncomingMessage) => void): ClientRequest {
  const connection: RequestOptions & Pick<ConnectionOptions, 'pskCallback'> = {
    ...options, ...tls, agent: false,
    pskCallback: () => ({ psk, identity }), checkServerIdentity: () => undefined,
  }
  const req = request(url, connection, receive)
  // Bound the connection and handshake, leaving the lifetime of an upload or event stream to its caller.
  const timer = setTimeout(() => req.destroy(new Error('LAN connection timed out')), LAN_CONNECT_TIMEOUT_MS)
  req.once('socket', (socket: TLSSocket) => socket.once('secureConnect', () => clearTimeout(timer)))
  req.once('close', () => clearTimeout(timer))
  return req
}

function endToEndHeaders(rawHeaders: string[]) {
  const pairs: [string, string][] = []
  for (let index = 0; index < rawHeaders.length; index += 2) pairs.push([rawHeaders[index]!, rawHeaders[index + 1]!])
  return relayEndToEndHeaders(pairs)
}

function requestHeaders(req: IncomingMessage, nodeId: string, host: string) {
  const headers = endToEndHeaders(req.rawHeaders).filter(([name]) => name !== 'origin' && name !== 'cookie' && name !== 'authorization'
    && name !== 'forwarded' && name !== 'via' && name !== 'x-real-ip' && name !== LAN_TARGET_HEADER && !name.startsWith('x-forwarded-')
    && !name.startsWith('cf-') && !name.startsWith('sec-fetch-'))
  if (req.headers['transfer-encoding']) headers.push(['transfer-encoding', 'chunked'])
  return [...headers.flat(), 'host', host, LAN_TARGET_HEADER, nodeId]
}

function responseHeaders(response: IncomingMessage, ownHeaders: Record<string, string>) {
  const own = new Set(Object.keys(ownHeaders).map(name => name.toLowerCase()))
  const headers = endToEndHeaders(response.rawHeaders).filter(([name]) => !own.has(name)
    && !name.startsWith('access-control-') && !name.startsWith('cross-origin-') && name !== 'timing-allow-origin' && name !== 'set-cookie' && name !== 'vary')
  // Keep the upstream's cache variation alongside the loopback CORS grant.
  const upstreamVary = response.headers.vary
  const vary = upstreamVary === '*' ? '*' : [ownHeaders.Vary, upstreamVary].filter(Boolean).join(', ')
  return [...headers.flat(), ...Object.entries({ ...ownHeaders, ...(vary && { Vary: vary }) }).flat()]
}

export function forwardLan(psk: Buffer, address: string, nodeId: string, path: string, req: IncomingMessage, res: ServerResponse, ownHeaders: Record<string, string>) {
  if (res.destroyed) return
  const fail = () => {
    if (res.destroyed || res.writableEnded) return
    if (res.headersSent) { res.destroy(); return }
    res.writeHead(503, { ...ownHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end('{"error":"node_offline"}')
  }
  const url = new URL(path, address)
  const upstream = requestLan(psk, url, { method: req.method, headers: requestHeaders(req, nodeId, url.host) }, response => {
    response.once('error', fail)
    if (res.destroyed) { response.destroy(); return }
    if (response.statusCode === 421) { response.destroy(); fail(); return }
    res.writeHead(response.statusCode ?? 502, responseHeaders(response, ownHeaders))
    response.pipe(res)
  })
  upstream.once('error', fail)
  req.once('error', () => upstream.destroy())
  res.once('error', () => upstream.destroy())
  res.once('close', () => {
    req.unpipe(upstream)
    if (!res.writableFinished || !upstream.writableFinished) upstream.destroy()
  })
  req.pipe(upstream)
}
