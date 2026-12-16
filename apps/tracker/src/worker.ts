/**
 * The node directory ("tracker") of the Wrenyard mesh: one Cloudflare Worker over one D1 table.
 *
 * A device announces itself now and then with `POST /announce` and gets the whole directory back at once;
 * `GET /nodes` returns the same directory for operations to check. The tracker keeps addresses only: it
 * forwards no traffic and holds no connection. A device that has not announced for 7 days is left out of
 * every answer, and its row is removed at the next announce.
 *
 * Every request presents the derived tracker key as `Authorization: Bearer <key>`. The key is compared in
 * constant time, and a failed comparison never reaches the database. Without a configured key the Worker
 * answers 500 to everything. Answers are never cached and carry no CORS headers: browsers do not talk to
 * the tracker.
 *
 * Only Web standard APIs are used. `schema.sql` creates the one table and `wrangler.example.jsonc` shows a
 * deployment.
 */

/** Longest accepted request body; a whole announce is a few hundred bytes. */
export const TRACKER_MAX_BODY_BYTES = 8 * 1024
/** A device that has not announced for this long leaves the directory. */
export const TRACKER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
/** Most entries one answer carries; the most recently announced devices come first. */
export const TRACKER_MAX_NODES = 256

/** A `nodeId` in its canonical form: a lowercase UUID. */
const NODE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/** One announce: the primary key and the record as the table stores it. */
const UPSERT = 'INSERT INTO nodes (node_id, record, updated_at) VALUES (?, ?, ?) '
  + 'ON CONFLICT(node_id) DO UPDATE SET record = excluded.record, updated_at = excluded.updated_at'
/** Every device that has not announced since `?`. */
const REMOVE_STALE = 'DELETE FROM nodes WHERE updated_at < ?'
/** The directory: every device that announced since `?`, most recent first. */
const LIST = `SELECT record, updated_at FROM nodes WHERE updated_at >= ? ORDER BY updated_at DESC, node_id LIMIT ${TRACKER_MAX_NODES}`

export interface TrackerEnv {
  /** The derived tracker key; absent or blank means the Worker is not configured and answers 500. */
  TRACKER_TOKEN?: string
  /** The D1 binding of the `nodes` table. */
  DB: TrackerDatabase
}

/** The part of a D1 binding the tracker uses; the `node:sqlite` stand-in of the tests has the same shape. */
export interface TrackerDatabase {
  prepare(query: string): TrackerStatement
  /** Runs the statements one after the other in one transaction and returns the result of each. */
  batch(statements: TrackerStatement[]): Promise<TrackerResult[]>
}

export interface TrackerStatement {
  bind(...values: unknown[]): TrackerStatement
  run(): Promise<TrackerResult>
  all(): Promise<TrackerResult>
}

export interface TrackerResult {
  success: boolean
  /** The rows a `SELECT` returned; empty for every other statement. */
  results: unknown[]
}

/** One device as the table stores it: the announced record as JSON text and the server time of its last announce. */
interface NodeRow { record: string; updated_at: number }

/**
 * Handles one request. The key check comes first for every path, so an unauthenticated caller learns
 * nothing and nothing is read or written on its behalf.
 */
export async function trackerFetch(request: Request, env: TrackerEnv): Promise<Response> {
  const key = env.TRACKER_TOKEN?.trim() ?? ''
  if (!key) return answer(500, { error: 'not_configured' })
  if (!await presentsKey(request.headers.get('authorization'), key)) return answer(401, { error: 'unauthorized' })
  const { pathname } = new URL(request.url)
  const now = Date.now()
  if (pathname === '/announce' && request.method === 'POST') return announce(request, env.DB, now)
  if (pathname === '/nodes' && request.method === 'GET') return list(env.DB, now)
  return answer(404, { error: 'not_found' })
}

export default { fetch: trackerFetch }

/** `POST /announce`: validate the body, then write the device's row, remove the stale rows and answer the directory. */
async function announce(request: Request, db: TrackerDatabase, now: number): Promise<Response> {
  const body = await readBody(request, TRACKER_MAX_BODY_BYTES)
  if (body === undefined) return answer(413, { error: 'body_too_large' })
  const parsed = parseAnnounce(new TextDecoder().decode(body))
  if (!parsed) return answer(400, { error: 'invalid_announce' })
  // One batch is one transaction and one round trip: the device's row, the stale rows, then the directory.
  const cutoff = now - TRACKER_RETENTION_MS
  const [, , listed] = await db.batch([
    db.prepare(UPSERT).bind(parsed.nodeId, JSON.stringify(parsed.record), now),
    db.prepare(REMOVE_STALE).bind(cutoff),
    db.prepare(LIST).bind(cutoff),
  ])
  return answer(200, { nodes: entries(listed.results, now) })
}

/** `GET /nodes`: the directory and nothing else; this path never writes. */
async function list(db: TrackerDatabase, now: number): Promise<Response> {
  const listed = await db.prepare(LIST).bind(now - TRACKER_RETENTION_MS).all()
  return answer(200, { nodes: entries(listed.results, now) })
}

/**
 * The body of `POST /announce` is `{ "nodeId": "<uuid>", "record": MeshNodeRecord }`. The tracker checks
 * only that `nodeId` is a UUID and that `record` is an object of the same device; it does not read the
 * other fields. Undefined for anything else.
 */
function parseAnnounce(text: string): { nodeId: string; record: Record<string, unknown> } | undefined {
  let body: unknown
  try { body = JSON.parse(text) } catch { return undefined }
  if (!isRecord(body) || typeof body.nodeId !== 'string' || !NODE_ID.test(body.nodeId)) return undefined
  if (!isRecord(body.record) || body.record.nodeId !== body.nodeId) return undefined
  return { nodeId: body.nodeId, record: body.record }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The directory entries of stored rows: each record with `ageMs`, the time since its last announce. */
function entries(rows: unknown[], now: number): Record<string, unknown>[] {
  const nodes: Record<string, unknown>[] = []
  for (const row of rows as NodeRow[]) {
    let record: unknown
    try { record = JSON.parse(row.record) } catch { continue }
    nodes.push({ ...(record as Record<string, unknown>), ageMs: now - row.updated_at })
  }
  return nodes
}

/** The request body up to `limit` bytes; undefined when it is longer. A declared length above the limit is refused unread. */
async function readBody(request: Request, limit: number): Promise<Uint8Array | undefined> {
  if (Number(request.headers.get('content-length')) > limit) return undefined
  const reader = request.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) { await reader.cancel(); return undefined }
    chunks.push(value)
  }
  const body = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength }
  return body
}

/** Constant-time check of `Authorization: Bearer <key>`; both sides are hashed first, so the length does not leak. */
async function presentsKey(header: string | null, key: string): Promise<boolean> {
  if (header === null || !header.startsWith('Bearer ')) return false
  const [presented, wanted] = await Promise.all([sha256(header.slice(7)), sha256(key)])
  let difference = 0
  for (let index = 0; index < wanted.byteLength; index++) difference |= presented[index] ^ wanted[index]
  return difference === 0
}

function sha256(text: string): Promise<Uint8Array> {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)).then(buffer => new Uint8Array(buffer))
}

/** The tracker's JSON answer; it is never cached and offers no CORS. */
function answer(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } })
}
