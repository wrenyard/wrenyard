/**
 * The node mesh (protocol v2): the stable identity of a device, the record it
 * publishes about itself and the directory every device keeps of the others.
 *
 * Shared by the daemon and the directory service. This module describes and
 * checks wire data only; it never opens a connection or moves a byte. The frames
 * that carry a directory extend the ones in `./relay.ts`.
 */

/** Shortest shared device credential (`nodes.meshToken`) a device accepts. */
export const MESH_MIN_TOKEN_LENGTH = 32
/** Default LAN port; TCP and UDP share one port number. */
export const MESH_DEFAULT_LAN_PORT = 47822
/** Most LAN addresses one record lists. */
export const MESH_MAX_LAN_URLS = 8
/** How long a device stays in a directory without being seen again. */
export const MESH_DIRECTORY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/**
 * HKDF `info` labels of the subkeys a device derives from the shared
 * credential (HKDF-SHA256, empty salt, 32 bytes). The credential itself is
 * never sent and never used directly.
 */
export const MESH_KEY_INFOS = {
  connect: 'wrenyard/mesh/connect/v1',
  tracker: 'wrenyard/mesh/tracker/v1',
  lanPsk: 'wrenyard/mesh/lan-psk/v1',
  discovery: 'wrenyard/mesh/discovery/v1',
  call: 'wrenyard/mesh/call/v1',
} as const

export const MESH_CALL_PATH = '/api/mesh/call'
export type MeshKeyPurpose = keyof typeof MESH_KEY_INFOS

/** What a device publishes about itself. A new name or address is a record with a higher `revision`. */
export interface MeshNodeRecord {
  /** Lowercase UUID of the device; it does not change with the name. */
  nodeId: string
  envName: string
  version: string
  publicUrl?: string
  /** `https://<IPv4>:<port>`. A browser cannot use them, so they never reach the Web App. */
  lanUrls: string[]
  /** Increased only by the device itself: max(now in ms, previous + 1). */
  revision: number
}

/** A record on its way between devices or services, with its age measured by the sender. */
export interface MeshDirectoryEntry extends MeshNodeRecord {
  /** How long ago the sender saw the device. The receiver counts from its own clock. */
  ageMs: number
}

/** How the answering device can reach another device for the asking browser right now. */
export type MeshReach = 'lan' | 'mesh'

/** What `/api/health` publishes of another device: its directory entry without what a browser cannot use. */
export interface MeshHealthNode {
  nodeId: string
  envName: string
  version: string
  publicUrl?: string
  ageMs: number
  /** Present only when the answering device forwards to that device for this request: `lan` for a loopback request, `mesh` for a public one. */
  reach?: MeshReach
}

/** The mesh part of `/api/health`; published only once `nodes.meshToken` is configured. */
export interface MeshHealth {
  nodes: MeshHealthNode[]
}

const NODE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/u

export function isNodeId(value: unknown): value is string {
  return typeof value === 'string' && NODE_ID.test(value)
}

/** An exact HTTPS origin: scheme, host and optional port, and nothing else. */
export function isExactHttpsOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || !URL.canParse(value)) return false
  const url = new URL(value)
  return url.protocol === 'https:' && url.origin === value
}

function isLanUrl(value: unknown): boolean {
  if (!isExactHttpsOrigin(value)) return false
  const url = new URL(value)
  // A LAN listener on port 443 has no explicit port in its canonical HTTPS origin.
  return IPV4.test(url.hostname)
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

function fields(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** The record in `value` with only its known fields, or undefined when a field is missing or malformed. */
export function parseMeshNodeRecord(value: unknown): MeshNodeRecord | undefined {
  const raw = fields(value)
  if (!raw || !isNodeId(raw.nodeId) || !isText(raw.envName) || !isText(raw.version)) return undefined
  if (raw.publicUrl !== undefined && !isExactHttpsOrigin(raw.publicUrl)) return undefined
  if (!Array.isArray(raw.lanUrls) || raw.lanUrls.length > MESH_MAX_LAN_URLS || !raw.lanUrls.every(isLanUrl)) return undefined
  if (!isCount(raw.revision) || raw.revision < 1) return undefined
  return {
    nodeId: raw.nodeId, envName: raw.envName, version: raw.version,
    ...(raw.publicUrl !== undefined && { publicUrl: raw.publicUrl }),
    lanUrls: [...raw.lanUrls] as string[], revision: raw.revision,
  }
}

/** The entry in `value`, or undefined when its record or its age is malformed. */
export function parseMeshDirectoryEntry(value: unknown): MeshDirectoryEntry | undefined {
  const raw = fields(value)
  const record = parseMeshNodeRecord(raw)
  if (!raw || !record || !isCount(raw.ageMs)) return undefined
  return { ...record, ageMs: raw.ageMs }
}
