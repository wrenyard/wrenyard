/**
 * The gateway of a device with a public address: other devices connect to it over an outbound
 * WebSocket, and a browser request to `/n/<nodeId>/api/*` on this device's public address is
 * forwarded to that device. The web service owns the HTTP server and the access check of every
 * request; the gateway decides who may connect and does the forwarding.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { MeshHub, presentsBearer, refuseUpgrade, type MeshHubReply, type MeshHubRequest, type MeshPeer } from '@wrenyard/mesh'
import { isNodeId, MESH_CALL_PATH } from '@wrenyard/protocol/mesh'
import { MESH_CONNECT_PATH, MESH_PROTOCOL_VERSION } from '@wrenyard/protocol/relay'
import type { MeshLog } from './directory.mts'
import type { MeshExchange, MeshLink } from './exchange.mts'

export interface MeshGatewayOptions {
  /** The Bearer a device presents to connect: the connect subkey of the shared credential, as hex. */
  credential: string
  exchange: MeshExchange
  log: MeshLog
}

/** The request target of an incoming request, or undefined when it is not a usable URL. */
function requestUrl(req: IncomingMessage): URL | undefined {
  try { return new URL(req.url ?? '/', 'http://mesh.invalid') } catch { return undefined }
}

/** The nodeId a device announced as `X-Wrenyard-Node`; undefined when it is missing or malformed. */
function announcedNodeId(header: string | string[] | undefined): string | undefined {
  if (typeof header !== 'string') return undefined
  let value: string
  try { value = decodeURIComponent(header) } catch { return undefined }
  return isNodeId(value) ? value : undefined
}

export class MeshGateway {
  private readonly hub: MeshHub
  /** The link of every connected device, by nodeId. */
  private readonly links = new Map<string, MeshLink>()

  constructor(private readonly options: MeshGatewayOptions) {
    this.hub = new MeshHub({
      directory: true,
      onDirectory: (peer, nodes) => { const link = this.links.get(peer.key); if (link) options.exchange.receive(link, nodes) },
      log: (event, line) => { options.log(event === 'replaced' ? 'warn' : 'info', `mesh gateway: ${line}`) },
    })
  }

  /**
   * The WebSocket upgrade of a device. Only `/_mesh/connect?v=2` with the derived credential and a
   * nodeId as identity is accepted; every other upgrade on this device's web service is refused.
   */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    // The socket has no error handler of its own; a refused device may reset it at any time.
    socket.on('error', () => {})
    const url = requestUrl(req)
    // The path, the protocol version, the credential and then the identity decide; a device learns why it was refused.
    if (!url || url.pathname !== MESH_CONNECT_PATH || url.searchParams.get('v') !== String(MESH_PROTOCOL_VERSION)) { refuseUpgrade(socket, 426); return }
    if (!presentsBearer(req.headers.authorization, this.options.credential)) {
      this.options.log('warn', 'mesh gateway: upgrade rejected status=401')
      refuseUpgrade(socket, 401)
      return
    }
    const nodeId = announcedNodeId(req.headers['x-wrenyard-node'])
    if (nodeId === undefined) {
      this.options.log('warn', 'mesh gateway: upgrade rejected status=400')
      refuseUpgrade(socket, 400)
      return
    }
    const peer: MeshPeer | undefined = this.hub.upgrade(req, socket, head, { key: nodeId, label: `node_id=${JSON.stringify(nodeId)}` })
    if (!peer) return
    const link: MeshLink = { nodeId, sendDirectory: nodes => peer.sendDirectory(nodes) }
    this.links.set(nodeId, link)
    peer.onDisconnect(() => {
      this.options.exchange.detach(link)
      if (this.links.get(nodeId) === link) this.links.delete(nodeId)
    })
    // The device is online: it gets the whole directory now.
    this.options.exchange.attach(link)
  }

  /** Forwards a browser request for the device `nodeId` to that device; a device that is not connected is answered 503 at once. */
  forward(req: IncomingMessage, res: ServerResponse, nodeId: string, path: string, answerHeaders: Record<string, string>): void {
    this.hub.forward(req, res, nodeId, path, answerHeaders)
  }

  call(nodeId: string, request: MeshHubRequest): Promise<MeshHubReply> {
    return this.hub.request(nodeId, MESH_CALL_PATH, request)
  }

  /** Whether the device is connected to this gateway right now. */
  online(nodeId: string): boolean {
    return this.hub.online(nodeId)
  }

  /** Takes every connected device offline with 1001 and stops the heartbeat. */
  close(): void {
    this.hub.close()
    this.links.clear()
  }
}
