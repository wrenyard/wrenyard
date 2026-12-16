import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { MeshHub, presentsBearer, refuseUpgrade } from '@wrenyard/mesh'
import { RELAY_CLOSE_GOING_AWAY, RELAY_CONNECT_PATH, RELAY_MAX_NODE_NAME_LENGTH, RELAY_PROTOCOL_VERSION } from '@wrenyard/protocol/relay'

export interface RelayServerOptions {
  /** The shared device credential; a device presents it as `Authorization: Bearer <token>` when it connects. */
  token: string
  /** Web origins that may read the relay's own answers and receive the login return; the first one is the default page. */
  allowedOrigins: string[]
  host?: string
  port?: number
  /** Receives one line per connection event. It never sees credentials, identity tokens or request content. */
  log?: (line: string) => void
}

export interface RelayServer {
  /** The port the relay listens on; it differs from `port` when that is `0`. */
  port: number
  /** Takes every device offline, fails their pending requests and stops listening. */
  close: () => Promise<void>
}

/** `<path>` of a `/n/<device>/api/...` request: the device name and the API path that follows it. */
const NODE_PATH = /^\/n\/([^/]+)\/(api\/.*)$/u
const keyOf = (name: string) => name.trim().toLowerCase()
/** The parsed request target of an incoming request; undefined when it is not a usable URL. */
function requestUrl(req: IncomingMessage): URL | undefined {
  try { return new URL(req.url ?? '/', 'http://relay.invalid') } catch { return undefined }
}

/**
 * The self-hosted relay: a thin HTTP-over-WSS tunnel. Devices connect outbound over WebSocket; a
 * browser request to `/n/<device>/api/*` is forwarded to that device and its status, headers and
 * streaming body are returned as they are. The relay stores nothing and reads no business content.
 * The devices and the forwarding itself live in the mesh hub; this adds the relay's own endpoints,
 * access rules and CORS answers.
 */
export async function createRelayServer(options: RelayServerOptions): Promise<RelayServer> {
  const token = options.token
  const allowedOrigins = [...options.allowedOrigins]
  if (allowedOrigins.length === 0) throw new Error('The relay needs at least one allowed web origin')
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 47900
  const log = options.log ?? (line => { console.log(line) })
  const hub = new MeshHub({ log: (_event, line) => { log(`relay: ${line}`) } })

  /** The CORS headers that let an allowed web origin read an answer the relay produced itself. */
  function cors(req: IncomingMessage): Record<string, string> {
    const origin = req.headers.origin
    return origin && allowedOrigins.includes(origin)
      ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true', 'Vary': 'Origin' }
      : {}
  }

  /** The relay's own JSON answer; it is never cached and is not written over a response that began. */
  function answer(req: IncomingMessage, res: ServerResponse, status: number, body: unknown) {
    if (res.headersSent || res.destroyed) return
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors(req) })
    res.end(JSON.stringify(body))
  }

  /** The registry key of the device named in a `/n/<name>/` segment; undefined when the segment is not a usable name. */
  function deviceKey(segment: string): string | undefined {
    let name: string
    try { name = decodeURIComponent(segment) } catch { return undefined }
    return name.trim() ? keyOf(name) : undefined
  }

  /** Where `/_relay/auth-return` sends the browser: back to `to` when its origin is allowed, else to the default page. */
  function loginTarget(to: string | null): string {
    let target: string | undefined
    try {
      const parsed = new URL(to ?? '')
      if (allowedOrigins.includes(parsed.origin)) target = parsed.href
    } catch { /* Not a URL: the default page applies. */ }
    return target ?? allowedOrigins[0]!
  }

  function route(req: IncomingMessage, res: ServerResponse) {
    const url = requestUrl(req)
    if (!url) { answer(req, res, 404, { error: 'not_found' }); return }
    if (url.pathname === RELAY_CONNECT_PATH) { res.writeHead(426, { Upgrade: 'websocket', Connection: 'Upgrade', 'Cache-Control': 'no-store' }).end(); return }
    if (url.pathname === '/_relay/health') {
      if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' }).end(); return }
      answer(req, res, 200, { ok: true, protocol: RELAY_PROTOCOL_VERSION, nodes: hub.keys() })
      return
    }
    if (url.pathname === '/_relay/auth-return') { res.writeHead(302, { Location: loginTarget(url.searchParams.get('to')), 'Cache-Control': 'no-store' }).end(); return }
    const match = NODE_PATH.exec(url.pathname)
    if (!match) { answer(req, res, 404, { error: 'not_found' }); return }
    // A device that is not connected is offline at once; nothing waits for it. The relay's CORS grant goes on
    // every answer the hub writes itself; a device that answers brings its own.
    hub.forward(req, res, deviceKey(match[1]) ?? '', `/${match[2]!}${url.search}`, cors(req))
  }

  /** The decoded device name of `X-Wrenyard-Node`; undefined when it is missing, malformed or too long. */
  function announcedName(header: string | string[] | undefined): string | undefined {
    if (typeof header !== 'string') return undefined
    let name: string
    try { name = decodeURIComponent(header) } catch { return undefined }
    return name.trim() && name.length <= RELAY_MAX_NODE_NAME_LENGTH ? name : undefined
  }

  // The device version is logged, so it is kept to a short plain string.
  const VERSION = /^[\w.+-]{1,32}$/u
  const server = createServer((req, res) => {
    try { route(req, res) } catch { if (res.headersSent) res.destroy(); else answer(req, res, 404, { error: 'not_found' }) }
  })
  server.on('upgrade', (req, socket: Duplex, head: Buffer) => {
    // The socket has no error handler of its own; a refused device may reset it at any time.
    socket.on('error', () => {})
    const url = requestUrl(req)
    // The path, the protocol version, the token and then the name decide; a device learns why it was refused.
    if (!url || url.pathname !== RELAY_CONNECT_PATH || url.searchParams.get('v') !== String(RELAY_PROTOCOL_VERSION)) { refuseUpgrade(socket, 426); return }
    if (!presentsBearer(req.headers.authorization, token)) { log('relay: upgrade rejected status=401'); refuseUpgrade(socket, 401); return }
    const name = announcedName(req.headers['x-wrenyard-node'])
    if (name === undefined) { log('relay: upgrade rejected status=400'); refuseUpgrade(socket, 400); return }
    const version = req.headers['x-wrenyard-version']
    hub.upgrade(req, socket, head, { key: keyOf(name), label: `name=${JSON.stringify(name)}`,
      ...(typeof version === 'string' && VERSION.test(version) ? { version } : {}) })
  })
  await new Promise<void>((done, fail) => {
    server.once('error', fail)
    server.listen(port, host, () => { server.off('error', fail); done() })
  })
  const address = server.address()

  return {
    port: address && typeof address === 'object' ? address.port : port,
    async close() {
      hub.close()
      await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections() })
    },
  }
}
