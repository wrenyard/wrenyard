import { cachedStatement, getDb } from '../db/connection.mts'
import type { ForemanDatabase } from '../db/types.mts'
import { compactJsonRecord, toJsonText } from '../db/stores/json.mts'
import { notifyAppendCommitted } from './append-notify.mts'
import { getForemanEventBus } from './event-bus.mts'
import type { ForemanEvent, ForemanEventSeverity } from './event-types.mts'

const FOREMAN_EVENT_SCHEMA_VERSION = 'foreman.event.v1'

// The caches must be keyed by the Database object rather than by event-store
// instance: ForemanEventStore instances are constructed per call, and test
// processes re-init the DB with a fresh object, so per-object caches cannot
// leak sequences or row ids across databases.
const executionSequences = new WeakMap<ForemanDatabase, Map<string, number>>()
const knownRowIds = new WeakMap<ForemanDatabase, Map<string, string | null>>()

const MAX_EVENT_STORE_CACHE = 2048

function cacheFor<K, V>(store: WeakMap<ForemanDatabase, Map<K, V>>, db: ForemanDatabase): Map<K, V> {
  let map = store.get(db)
  if (!map) {
    map = new Map()
    store.set(db, map)
  }
  return map
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.size >= MAX_EVENT_STORE_CACHE && !map.has(key)) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

export interface StoredForemanEvent {
  cursor: number
  event: ForemanEvent
}

export interface EventListOptions {
  limit?: number
  kinds?: string[]
}

export interface EventStreamOptions extends EventListOptions {
  signal?: AbortSignal
  pollIntervalMs?: number
}

interface EventRow {
  id: number
  execution_id: string | null
  task_id: string | null
  type: string
  timestamp: string
  data: string | null
  is_error: number | null
}

interface EventPayload {
  schema_version?: string
  event_id?: string
  source?: string
  severity?: ForemanEventSeverity
  refs?: ForemanEvent['refs']
  data?: Record<string, unknown>
}

export class ForemanEventStore {
  constructor(private readonly db: ForemanDatabase) {}

  append(event: ForemanEvent): StoredForemanEvent {
    const payload = compactJsonRecord({
      schema_version: FOREMAN_EVENT_SCHEMA_VERSION,
      event_id: event.id,
      source: event.source,
      severity: event.severity,
      refs: event.refs,
      data: event.data,
    })
    const executionId = this.existingId('executions', event.refs.executionId)
    const taskId = this.existingId('tasks', event.refs.taskId)
    const seq = executionId ? this.nextExecutionSequence(executionId) : 0
    const result = cachedStatement<unknown[]>(
      this.db,
      `INSERT INTO events (
        execution_id, task_id, seq, type, timestamp, data,
        status, exit_code, is_error, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
    ).run(
      executionId,
      taskId,
      seq,
      event.kind,
      event.occurredAt,
      toJsonText(payload),
      event.severity === 'error' ? 1 : 0,
      event.occurredAt,
    )

    // Wake event.list waiters only for rows that were actually committed.
    if (result.changes === 1) notifyAppendCommitted(this.db)

    return {
      cursor: Number(result.lastInsertRowid),
      event,
    }
  }

  listSince(cursor: number, options: EventListOptions = {}): StoredForemanEvent[] {
    const limit = Math.max(1, Math.min(options.limit ?? 100, 1000))
    const kindFilter = options.kinds?.filter((kind) => kind.trim())
    const params: unknown[] = [cursor]
    let where = `id > ?`
    if (kindFilter?.length) {
      where += ` AND type IN (${kindFilter.map(() => '?').join(', ')})`
      params.push(...kindFilter)
    }
    params.push(limit)

    const rows = cachedStatement<unknown[], EventRow>(
      this.db,
      `SELECT id, execution_id, task_id, type, timestamp, data, is_error
      FROM events
      WHERE ${where}
      ORDER BY id ASC
      LIMIT ?`,
    ).all(...params)

    return rows
      .map((row) => this.eventFromRow(row))
      .filter((event): event is StoredForemanEvent => event !== null)
  }

  async *listStream(cursor: number, options: EventStreamOptions = {}): AsyncGenerator<StoredForemanEvent> {
    let nextCursor = cursor
    const pollIntervalMs = options.pollIntervalMs ?? 500
    while (!options.signal?.aborted) {
      const batch = this.listSince(nextCursor, options)
      if (batch.length > 0) {
        for (const stored of batch) {
          nextCursor = stored.cursor
          yield stored
        }
        continue
      }
      await sleep(pollIntervalMs, options.signal)
    }
  }

  private nextExecutionSequence(executionId: string): number {
    const seqs = cacheFor(executionSequences, this.db)
    const cached = seqs.get(executionId)
    if (cached !== undefined) {
      const next = cached + 1
      seqs.set(executionId, next)
      return next
    }
    const row = cachedStatement<[string], { seq: number }>(
      this.db,
      `SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM events WHERE execution_id = ?`,
    ).get(executionId)
    const next = row?.seq ?? 1
    setBounded(seqs, executionId, next)
    return next
  }

  private existingId(table: 'executions' | 'tasks', id: string | undefined): string | null {
    if (!id) return null
    const known = cacheFor(knownRowIds, this.db)
    const key = `${table}:${id}`
    if (known.has(key)) return known.get(key) ?? null
    const row = cachedStatement<[string], { id: string }>(
      this.db,
      `SELECT id FROM ${table} WHERE id = ?`,
    ).get(id)
    const value = row?.id ?? null
    if (value !== null) setBounded(known, key, value)
    return value
  }

  private eventFromRow(row: EventRow): StoredForemanEvent | null {
    const payload = parsePayload(row.data)
    if (payload?.schema_version !== FOREMAN_EVENT_SCHEMA_VERSION) return null
    const event: ForemanEvent = {
      id: typeof payload.event_id === 'string' ? payload.event_id : `foreman:event:${row.id}`,
      kind: row.type,
      source: typeof payload.source === 'string' ? payload.source : 'foreman.daemon',
      severity: payload.severity ?? (row.is_error ? 'error' : 'info'),
      refs: {
        ...(payload.refs ?? {}),
        ...(row.execution_id ? { executionId: row.execution_id } : {}),
        ...(row.task_id ? { taskId: row.task_id } : {}),
      },
      data: payload.data,
      occurredAt: row.timestamp,
    }
    return { cursor: row.id, event }
  }
}

export function getForemanEventStore(): ForemanEventStore {
  return new ForemanEventStore(getDb())
}

export async function appendForemanEvent(event: ForemanEvent): Promise<StoredForemanEvent> {
  const stored = getForemanEventStore().append(event)
  await getForemanEventBus().publish(event)
  return stored
}

function parsePayload(data: string | null): EventPayload | null {
  if (!data) return null
  try {
    const parsed = JSON.parse(data) as unknown
    return parsed && typeof parsed === 'object' ? parsed as EventPayload : null
  } catch {
    return null
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })
}
