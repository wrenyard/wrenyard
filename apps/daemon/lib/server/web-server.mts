import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { open, realpath, stat } from 'node:fs/promises'
import { basename, extname, join, resolve, sep } from 'node:path'
import type { Duplex } from 'node:stream'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { WrenyardIpcClient, WrenyardRpcError } from '@wrenyard/control'
import { refuseUpgrade } from '@wrenyard/mesh'
import { resolveWrenyardStateRoot } from '@wrenyard/paths'
import { createVerifiedEvidenceHandler, evidenceMime, evidencePath, ticketAttachmentPath } from '@wrenyard/paths/evidence'
import { INTERNAL_ERROR, INVALID_REQUEST, PARSE_ERROR, isTicketDeliveryRequest } from '@wrenyard/protocol/common'
import { MAX_CHANNEL_VIDEO_BYTES } from '@wrenyard/protocol/channel'
import { isNodeId, MESH_CALL_PATH, type MeshHealth, type MeshReach } from '@wrenyard/protocol/mesh'
import { MESH_CONNECT_PATH, MESH_REQUEST_HOST } from '@wrenyard/protocol/relay'
import type { DaemonStatusResult } from '../protocol/methods/daemon.mts'
import { getWrenyardEventBus } from '../events/event-bus.mts'
import type { BotAlertsConfig, NodeRegistryConfig, WebConfig } from '../config/types.mts'
import { assertRealInside } from '../daemon/services/bot-agents/config.mts'
import { parseChannelAttachmentUrl } from '../daemon/services/channel-attachments.mts'
import type { ChannelStore } from '../daemon/services/channel-store.mts'
import { MESH_CALL_MAX_BYTES, MESH_CALL_VERSION, MESH_CALL_VERSION_HEADER, type MeshCalls } from '../mesh/call.mts'
import type { MeshLan } from '../mesh/lan.mts'
import { allowsMeshCall, isLoopbackWebHost, webAccess } from './web-access.mts'
import { WebPushStore, endpointHost, parseDevice, eventNotification, pushErrorCode, sendOutcomeBark } from './web-push.mts'
import { bundledSuiteRoot, bundledSuiteVersion, runningFromBundle } from '../layout/suite-root.mts'
import { resolveEnvName } from '../config/env-name.mts'
import { isProjectVisible, resolveHostVisibleProjects } from '../core/project/visibility.mts'
import { htmlFile } from '../core/ticket/attachments.mts'
import { specFileId } from '../core/ticket/files.mts'
import { TicketBoard } from '../core/ticket/store.mts'
import { isTicketNotificationVisible } from '../core/ticket/visibility.mts'

export type WebStatus = NonNullable<DaemonStatusResult['web']>
export const disabledWeb: WebStatus = { enabled: false, url: null, port: null }
const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json', '.ico': 'image/x-icon' }
const apiOnlyPage = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Wrenyard</title></head><body>
<p>请前往 <a href="https://app.wrenyard.com">app.wrenyard.com</a> 打开工坊界面。</p>
</body></html>
`

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
}

/** What `/api/health` publishes of the node block: the legacy peers and where the relay is. The credentials stay in the daemon. */
function publishedNodes(nodes: NodeRegistryConfig) {
  return { peers: nodes.peers, relay: nodes.relay.enabled ? { enabled: true, url: nodes.relay.url } : { enabled: false } }
}

/** The health check. `nodeId` always answers; `mesh` lists the other devices of the directory only once the mesh is on. */
function healthReport(status: WebStatus, nodeId: string, envName: string, version: string, mesh: MeshHealth | undefined, nodes: NodeRegistryConfig | undefined) {
  return { ok: true, web: status, nodeId, envName, version, ...(mesh && { mesh }), ...(nodes && { nodes: publishedNodes(nodes) }) }
}

/** Mesh routes available to the web service and the reachability it publishes. */
export interface WebMesh {
  /** Project reachability for the kind of forwarding available to this request. */
  health(route?: MeshReach): MeshHealth
  calls?: Pick<MeshCalls, 'receive'>
  lan?: Pick<MeshLan, 'start' | 'forward' | 'subscribe'>
  /** Forwards to other devices and accepts their connections; absent while this device has no public address. */
  gateway?: {
    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void
    forward(req: IncomingMessage, res: ServerResponse, nodeId: string, path: string, answerHeaders: Record<string, string>): void
  }
}

/** `<path>` of `/n/<nodeId>/api/...`: the device and the API path that follows it. */
const NODE_PATH = /^\/n\/([^/]+)\/(api\/.*)$/u
/** A path segment as the browser wrote it; undefined when its escaping is broken. */
function safeDecode(segment: string): string | undefined {
  try { return decodeURIComponent(segment) } catch { return undefined }
}

/** Whether a request URL targets a read-only media endpoint (direct or mesh-forwarded). */
function isReadonlyMediaPath(rawUrl: string | undefined): boolean {
  if (!rawUrl?.startsWith('/') || rawUrl.startsWith('//')) return false
  let pathname: string
  try { pathname = new URL(rawUrl, 'http://localhost').pathname } catch { return false }
  if (pathname.startsWith('/n/')) {
    const match = NODE_PATH.exec(pathname)
    const nodeId = match === null ? undefined : safeDecode(match[1]!)
    if (match === null || !isNodeId(nodeId)) return false
    pathname = `/${match[2]}`
  }
  return pathname.startsWith('/api/evidence/') || pathname.startsWith('/api/channel-media/')
}

async function serveStatic(dir: string, pathname: string, req: IncomingMessage, res: ServerResponse) {
  if (!(await stat(join(dir, 'index.html')).catch(() => null))?.isFile()) {
    if (pathname !== '/') { res.writeHead(404).end(); return }
    res.writeHead(200, { 'Content-Type': mime['.html']!, 'Content-Length': Buffer.byteLength(apiOnlyPage), 'Cache-Control': 'no-store' })
    res.end(req.method === 'HEAD' ? undefined : apiOnlyPage)
    return
  }
  let path: string
  try { path = decodeURIComponent(pathname) } catch { res.writeHead(400).end(); return }
  if (/[\\:\0]/.test(path) || path.split('/').some(part => part.startsWith('.'))) { res.writeHead(404).end(); return }
  try {
    const root = await realpath(dir)
    let file = resolve(root, '.' + path)
    if (!extname(file) && !(await stat(file).catch(() => null))?.isFile()) file = join(root, 'index.html')
    if (path === '/') file = join(root, 'index.html')
    if (!(await realpath(file)).startsWith(root + sep)) { res.writeHead(404).end(); return }
    const handle = await open(file)
    try {
      const info = await handle.stat()
      if (!info.isFile()) { res.writeHead(404).end(); return }
      if (pathname === '/prototype.html') res.setHeader('Content-Security-Policy', "frame-ancestors 'self'; base-uri 'none'; object-src 'none'")
      res.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream', 'Content-Length': info.size })
      if (req.method === 'HEAD') res.end()
      else await pipeline(handle.createReadStream(), res)
    } finally { await handle.close() }
  } catch { if (!res.headersSent) res.writeHead(404).end() }
}

async function readJsonBytes(req: IncomingMessage, res: ServerResponse, limit: number) {
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') { res.writeHead(415).end(); return }
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > limit) { res.writeHead(413, { Connection: 'close' }).end(); return }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, bytes)
}

async function jsonBody(req: IncomingMessage, res: ServerResponse, limit: number, allowChannelUpload = false) {
  const bytes = await readJsonBytes(req, res, allowChannelUpload ? 4 * Math.ceil(MAX_CHANNEL_VIDEO_BYTES / 3) + 4096 : limit)
  if (!bytes) return
  try {
    const body = JSON.parse(bytes.toString())
    if (bytes.length > limit && body?.method !== 'channel.attachment.upload') { res.writeHead(413).end(); return }
    return body
  }
  catch { json(res, 400, { error: PARSE_ERROR }) }
}

export async function resolveWebEvidence(url: string, currentWorkspace: () => string) {
  const match = /^\/api\/evidence\/([A-Z][A-Z0-9]+-\d+)\/([a-f0-9]{64}|spec:[a-f0-9]{8})$/.exec(new URL(url, 'http://localhost').pathname)
  if (!match) return null
  const [, key, digest] = match
  const workspace = currentWorkspace()
  if (!workspace) return null
  const isCurrent = () => currentWorkspace() === workspace
  const media = await TicketBoard.readMedia(workspace, key, digest)
  if (!media) return null
  if (media.specPaths) {
    const spec = media.specPaths.find(path => htmlFile.test(path) && specFileId(path) === digest)
    if (!spec) return null
    const path = await realpath(resolve(workspace, spec))
    await assertRealInside(workspace, path)
    const info = await stat(path)
    if (!info.isFile()) return null
    return { path, mime: 'text/html' as const, digest: null, bytes: info.size, downloadName: basename(spec), isCurrent }
  }
  const { attachment, artifact } = media
  if (attachment) {
    const path = ticketAttachmentPath(workspace, key, attachment.path)
    if (!path) return null
    const name = attachment.name || basename(path)
    return attachment.mime === 'text/html'
      ? { path, mime: attachment.mime, digest, downloadName: name, isCurrent }
      : { path, mime: attachment.mime, digest, inlineName: name, isCurrent }
  }
  const path = await evidencePath(resolveWrenyardStateRoot(), key, artifact.uri)
  const mime = path && evidenceMime(path, artifact.kind)
  return path && mime ? { path, mime, digest, inlineName: basename(path), isCurrent } : null
}

export async function startWebServer(options: { web?: WebConfig; nodes?: NodeRegistryConfig; nodeId: string; mesh?: WebMesh; envName?: string; ipcPath: string; workspace: () => string;
  channels?: () => Pick<ChannelStore, 'resolveAttachment'>; warn: (error: unknown) => void;
  currentEnvName?: () => string;
  bark?: () => BotAlertsConfig['bark'];
  logPush?: Parameters<typeof WebPushStore.open>[1] }) {
  const logPush: Parameters<typeof WebPushStore.open>[1] = options.logPush ?? ((level, message, fields) => {
    if (level === 'warn') options.warn(new Error(`${message} ${JSON.stringify(fields)}`))
  })
  const port = process.env.WRENYARD_WEB_PORT ?? '47821'
  const devWeb = join(bundledSuiteRoot, 'apps/web/out/web')
  const dir = process.env.WRENYARD_WEB_DIR || (runningFromBundle ? join(bundledSuiteRoot, '../web') : devWeb)
  const envName = resolveEnvName(options)
  const version = bundledSuiteVersion
  const stateRoot = resolveWrenyardStateRoot()
  let pushStore: WebPushStore | undefined
  let pushReady: Promise<WebPushStore | undefined> | undefined
  let pushClosed = false
  function ensurePush(): Promise<WebPushStore | undefined> {
    if (pushClosed) return Promise.resolve(undefined)
    pushReady ??= WebPushStore.open(stateRoot, logPush).then(async store => {
      if (pushClosed) { await store.close(); return undefined }
      pushStore = store
      return store
    }).catch(error => { options.warn(error); return undefined })
    return pushReady
  }
  async function closePush() {
    pushClosed = true
    const pending = pushReady
    if (pending) await pending
    await pushStore?.close()
  }
  const publicUrl = options.nodes?.mesh?.publicUrl
  const authorize = webAccess(options.web, publicUrl)
  let status = disabledWeb
  const clients = new Map<ServerResponse, string>()
  function broadcast(event: unknown) {
    const frame = `data: ${JSON.stringify(event)}\n\n`
    for (const client of clients.keys()) if (!client.write(frame)) client.destroy()
  }
  // Each RPC request owns an IPC connection. Closing the browser request also cancels daemon long polls.
  async function request<T>(res: ServerResponse, method: string, params: unknown): Promise<T> {
    const client = new WrenyardIpcClient({ path: options.ipcPath })
    const close = () => client.close()
    res.once('close', close)
    const waitsForWork = method === 'ticket.chat.send' || isTicketDeliveryRequest(method, params) || method === 'channel.attachment.upload'
    try { return await client.request<T>(method, params, waitsForWork ? { timeoutMs: null } : undefined) } finally { res.off('close', close); close() }
  }
  const evidence = createVerifiedEvidenceHandler(url => resolveWebEvidence(url, options.workspace))
  const channelMedia = createVerifiedEvidenceHandler(async url => {
    const target = parseChannelAttachmentUrl(new URL(url).pathname)
    const channels = options.channels?.()
    if (!target || !channels) return null
    const workspace = options.workspace()
    const media = await channels.resolveAttachment(target.channelId, target.messageId, target.sha256)
    return media && {
      ...media,
      ...(!('downloadName' in media && media.downloadName) && !('inlineName' in media && media.inlineName)
        ? { inlineName: basename(media.path) }
        : {}),
      isCurrent: () => options.workspace() === workspace && options.channels?.() === channels,
    }
  })
  /** The CORS grant of one request that passed the access check: the headers of an API answer for an allowed web origin. */
  const corsHeaders = (corsOrigin: string | undefined): Record<string, string> => corsOrigin === undefined ? {}
    : { 'Access-Control-Allow-Origin': corsOrigin, 'Access-Control-Allow-Credentials': 'true', 'Vary': 'Origin' }

  const exposedHeaders = { 'Access-Control-Expose-Headers': 'content-length, content-range, content-type, content-disposition' }
  function preflight(res: ServerResponse, headers: Record<string, string> = {}) {
    res.writeHead(204, { ...headers, 'Access-Control-Allow-Methods': 'GET, HEAD, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type, authorization, range', 'Access-Control-Max-Age': '600',
      'Access-Control-Allow-Private-Network': 'true' }).end()
  }

  /** The loopback authorizes a LAN proxy request. A public gateway leaves successful response grants to the target. */
  function routeNode(req: IncomingMessage, res: ServerResponse, url: URL, access: Awaited<ReturnType<typeof authorize>>) {
    const own = {
      'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': access.corsOrigin === undefined ? 'same-origin' : 'cross-origin', ...corsHeaders(access.corsOrigin),
    }
    const answer = (status: number, body: unknown) => {
      if (res.headersSent || res.destroyed) return
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...own })
      res.end(JSON.stringify(body))
    }
    const match = NODE_PATH.exec(url.pathname)
    const nodeId = match === null ? undefined : safeDecode(match[1]!)
    if (match === null || !isNodeId(nodeId) || `/${match[2]}` === MESH_CALL_PATH) { answer(404, { error: 'not_found' }); return }
    const path = `/${match[2]}${url.search}`
    if (isLoopbackWebHost(req.headers.host, status.port)) {
      if (req.method === 'OPTIONS' && access.corsOrigin) { preflight(res, own); return }
      const headers = { ...own, ...(access.corsOrigin && exposedHeaders) }
      if (!options.mesh?.lan?.forward(req, res, nodeId, path, headers)) answer(503, { error: 'node_offline' })
      return
    }
    if (req.headers.host === MESH_REQUEST_HOST || !options.mesh?.gateway) { answer(404, { error: 'not_found' }); return }
    options.mesh.gateway.forward(req, res, nodeId, path, own)
  }

  async function route(req: IncomingMessage, res: ServerResponse, lan = false) {
    const origin = lan ? 'https://lan.invalid' : `http://${req.headers.host}`
    const path = (req.url ?? '/').split('?')[0]!
    const readonlyMedia = isReadonlyMediaPath(req.url)
    if (!lan && path.startsWith('/n/') && options.mesh) {
      const access = await authorize(req.headers, status.port, false, req.method, readonlyMedia)
      if (access.status !== 200) { res.writeHead(access.status).end(); return }
      routeNode(req, res, new URL(req.url!, origin), access)
      return
    }
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'; object-src 'none'")
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    if (path === MESH_CALL_PATH) {
      if (!allowsMeshCall(req.headers.host, lan)) { res.writeHead(404).end(); return }
      const calls = options.mesh?.calls
      if (calls) {
        res.setHeader(MESH_CALL_VERSION_HEADER, MESH_CALL_VERSION)
        if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return }
        const bytes = await readJsonBytes(req, res, MESH_CALL_MAX_BYTES)
        if (!bytes) return
        const response = await calls.receive(req.headers, bytes)
        res.writeHead(response.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(response.body)
        return
      }
    }
    const api = path.startsWith('/api/')
    // The login return is the one API path a browser navigates to from another site (the Access login); it is the one API path that counts as a document navigation.
    const documentNavigation = req.method === 'GET' && (!api || path === '/api/auth-return')
    const access = lan ? { status: 200 } : await authorize(req.headers, status.port, documentNavigation, req.method, readonlyMedia)
    if (access.status !== 200) { res.writeHead(access.status).end(); return }
    if (api && access.corsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', access.corsOrigin)
      res.setHeader('Access-Control-Allow-Credentials', 'true')
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
      res.setHeader('Vary', 'Origin')
      if (req.method === 'OPTIONS') { preflight(res); return }
      res.setHeader('Access-Control-Expose-Headers', exposedHeaders['Access-Control-Expose-Headers'])
    }
    const pushRequest = path.startsWith('/api/push/')
    const push = pushRequest ? await ensurePush() : undefined
    if (pushRequest && (!push || pushClosed)) {
      if (!res.destroyed && !res.writableEnded) res.writeHead(503).end()
      return
    }
    if (path === '/api/push/vapid-public-key' && push) {
      if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET' }).end(); return }
      json(res, 200, { publicKey: push.publicKey }); return
    }
    if (push && (path === '/api/push/subscribe' || path === '/api/push/status' || path === '/api/push/test')) {
      const subscription = path === '/api/push/subscribe'
      if (req.method !== 'POST' && !(subscription && req.method === 'DELETE')) {
        res.writeHead(405, { Allow: subscription ? 'POST, DELETE' : 'POST' }).end(); return
      }
      const body = await jsonBody(req, res, 8192)
      if (res.writableEnded) return
      if (pushClosed) {
        if (!res.destroyed) res.writeHead(503).end()
        return
      }
      let host: string
      let device: ReturnType<typeof parseDevice> | undefined
      try {
        if (typeof body?.endpoint !== 'string') throw new Error('Missing push endpoint')
        host = endpointHost(body.endpoint)
        if (subscription && req.method === 'POST') device = parseDevice(body)
      } catch {
        if (subscription) logPush('warn', 'Web Push subscription rejected', { reason: 'invalid_subscription' })
        json(res, 400, { error: 'invalid_subscription' }); return
      }
      if (!subscription) {
        const result = path === '/api/push/test' ? await push.test(body.endpoint) : push.status(body.endpoint)
        if (!res.destroyed && !res.writableEnded) json(res, 200, result)
        return
      }
      try {
        if (device) await push.subscribe(device)
        else await push.remove(body.endpoint)
      } catch (error) {
        if (pushClosed && (error as NodeJS.ErrnoException).code === 'store_closed') {
          if (!res.destroyed && !res.writableEnded) res.writeHead(503).end()
          return
        }
        logPush('warn', 'Web Push subscription write failed', { host, method: req.method, code: pushErrorCode(error) })
        const code = (error as NodeJS.ErrnoException).code
        json(res, 500, { error: code === 'durability_failed' ? 'durability_failed' : 'subscription_write_failed' }); return
      }
      if (!res.destroyed && !res.writableEnded) res.writeHead(204).end()
      return
    }
    if (path === '/api/rpc') {
      if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return }
      const body = await jsonBody(req, res, 16 * 1024 * 1024, true)
      if (res.writableEnded) return
      if (typeof body?.method !== 'string') { json(res, 400, { error: INVALID_REQUEST }); return }
      // Keep the legacy methods IPC-only. Web clients read config.models.get.
      if (body.method === 'gateway.connection' || body.method === 'gateway.settings') {
        json(res, 403, { error: 'ipc_only' }); return
      }
      try { json(res, 200, { result: await request(res, body.method, body.params ?? {}) }) }
      catch (error) { json(res, 200, { error: error instanceof WrenyardRpcError ? { code: error.code, message: error.message, data: error.data } : INTERNAL_ERROR }) }
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }).end(); return }
    if (path === '/api/health') {
      const host = req.headers.host
      const reach = lan || host === MESH_REQUEST_HOST ? undefined : isLoopbackWebHost(host, status.port) ? 'lan' : 'mesh'
      json(res, 200, healthReport(status, options.nodeId, envName, version, options.mesh?.health(reach), options.nodes))
      return
    }
    if (path === '/api/auth-return') {
      const allowed = new Set(options.web?.allowedOrigins ?? [])
      if (publicUrl) allowed.add(publicUrl)
      const raw = new URL(req.url!, origin).searchParams.get('to') ?? ''
      let target: string | undefined
      try {
        const parsed = new URL(raw)
        if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && allowed.has(parsed.origin)) target = parsed.toString()
      } catch { /* Fall back to first allowed origin. */ }
      target ??= options.web?.allowedOrigins?.[0] ?? publicUrl
      if (!target) { res.writeHead(400).end(); return }
      res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' }).end(); return
    }
    if (path === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
      if (req.method === 'HEAD') { res.end(); return }
      res.write(': connected\n\n')
      const params = new URL(req.url!, origin).searchParams
      const device = params.get('device') ?? ''
      clients.set(res, /^[0-9a-f]{64}$/.test(device) ? device : '')
      res.once('close', () => clients.delete(res))
      if (!lan && isLoopbackWebHost(req.headers.host, status.port) && params.get('lan') === '1') options.mesh?.lan?.subscribe(res)
      return
    }
    if (path.startsWith('/api/evidence/') || path.startsWith('/api/channel-media/')) {
      if (res.destroyed) return
      const abort = new AbortController()
      res.once('close', () => { if (!res.writableFinished) abort.abort() })
      const handler = path.startsWith('/api/channel-media/') ? channelMedia : evidence
      const response = await handler(new Request(origin + req.url, { method: req.method, signal: abort.signal,
        headers: req.headers.range ? { range: req.headers.range } : {} }))
      if (res.destroyed) { await response.body?.cancel(); return }
      res.writeHead(response.status, Object.fromEntries(response.headers))
      if (response.body) await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>), res)
      else res.end()
      return
    }
    if (path === '/api' || path.startsWith('/api/')) { res.writeHead(404).end(); return }
    await serveStatic(dir, path, req, res)
  }
  function handle(req: IncomingMessage, res: ServerResponse, lan = false) {
    void route(req, res, lan).catch(() => {
      if (res.destroyed) return
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  }
  const server = createServer((req, res) => handle(req, res))
  // Only the devices of the mesh upgrade a connection here. Without the mesh Node itself closes every upgrade request.
  if (options.mesh) server.on('upgrade', (req, socket: Duplex, head: Buffer) => {
    socket.on('error', () => {})
    let pathname: string | undefined
    try { pathname = new URL(req.url ?? '/', 'http://mesh.invalid').pathname } catch { /* Not a request target: the socket is closed below. */ }
    if (pathname !== MESH_CONNECT_PATH) { socket.destroy(); return }
    // A device without a public address accepts no connection at all.
    if (!options.mesh?.gateway) { refuseUpgrade(socket, 404); return }
    options.mesh.gateway.upgrade(req, socket, head)
  })
  try {
    if (!/^\d+$/.test(port) || Number(port) > 65535) throw new Error('Invalid WRENYARD_WEB_PORT')
    await new Promise<void>((done, fail) => {
      server.once('error', fail)
      server.listen(Number(port), '127.0.0.1', () => { server.off('error', fail); done() })
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Missing web server address')
    status = { enabled: true, url: `http://127.0.0.1:${addr.port}`, port: addr.port }
  } catch (error) { options.warn(error) }
  await options.mesh?.lan?.start((req, res) => handle(req, res, true))
  if (!server.listening && !options.mesh?.lan) { await closePush(); return { status, close: async () => {}, broadcast } }
  const unsubscribe = getWrenyardEventBus().subscribe({ async handle(event) {
    if (pushClosed) return
    const workspace = options.workspace()
    if (event.data?.workspace && event.data.workspace !== workspace) return
    if (event.kind === 'ticket.status_changed' || event.kind === 'ticket.escalated') {
      const key = event.data?.ticketKey ?? event.data?.key
      if (typeof key === 'string') {
        const ticket = await TicketBoard.read(workspace, board => board.findView(key))
        if (pushClosed) return
        if (ticket) {
          const projects = resolveHostVisibleProjects(workspace)
          if (!isProjectVisible(ticket.project, projects)) return
          if (!isTicketNotificationVisible(ticket, projects, options.currentEnvName?.() ?? envName)) {
            broadcast({ kind: 'workspace.changed' })
            return
          }
        }
      }
    }
    if (pushClosed) return
    broadcast(event)
    const notification = eventNotification(event, options.currentEnvName?.() ?? envName)
    if (notification) {
      if (event.kind === 'ticket.status_changed' && event.data?.status === 'done') {
        void sendOutcomeBark(notification, event.data.resolution, options.bark?.(), logPush)
      }
      broadcast({ kind: 'web.notification', data: notification })
      const online = new Set([...clients].filter(([client]) => !client.destroyed).map(([, device]) => device))
      return ensurePush().then(push => { if (!pushClosed) return push?.dispatch(notification, online) })
    }
  } })
  const heartbeat = setInterval(() => { for (const client of clients.keys()) if (!client.write(': heartbeat\n\n')) client.destroy() }, 15000)
  return { status, broadcast, async close() {
    pushClosed = true
    clearInterval(heartbeat)
    unsubscribe()
    try {
      await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections() })
    } finally {
      await closePush()
    }
  } }
}
