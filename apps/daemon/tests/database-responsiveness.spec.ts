import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDb, initDb, type DatabaseConnection } from '../lib/db/connection.mts'
import { openDatabase } from '../lib/db/sqlite.mts'
import type { SqlWrite } from '../lib/db/worker-protocol.mts'
import { appendGeneration } from '../lib/events/append-notify.mts'
import { registerCoreHandlers } from '../lib/server/handlers/core.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

let root: string
let path: string
let db: DatabaseConnection
let rpc: RpcRouter
const transport = { transport: 'ipc' }
const oldDate = '2020-01-01T00:00:00.000Z'

function event(id: number, text: string): SqlWrite {
  return {
    sql: "INSERT INTO events (id, seq, type, timestamp, created_at, data) VALUES (?, ?, 'message', ?, ?, ?)",
    params: [id, id, oldDate, oldDate, JSON.stringify({ text })],
    append: true,
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'database-responsiveness-'))
  vi.stubEnv('WRENYARD_STATE_HOME', root)
  path = join(root, 'wrenyard.db')
  db = await initDb(path)
  rpc = new RpcRouter()
  registerCoreHandlers(rpc, { workspaceRoot: root, startedAt: Date.now() })
})

afterEach(async () => {
  await closeDb()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

it('answers a control RPC while the writer waits and preserves FIFO order through cleanup', async () => {
  await db.transaction(Array.from({ length: 27 }, (_, index) => event(index + 1, 'expired')))
  const lock = openDatabase(path)
  try {
    lock.exec('BEGIN IMMEDIATE')
    const order: string[] = []
    const write = db.transaction([event(28, 'last expired event')]).then(() => { order.push('commit') })
    const read = rpc.invoke('event.list', { since: 27 }, transport).then(page => { order.push('event.list'); return page })
    const cleanup = rpc.invoke('storage.cleanup.run', { categories: ['database'] }, transport)
    try {
      await setImmediate()
      await expect(rpc.invoke('health.ping', {}, transport)).resolves.toMatchObject({ ok: true })
      expect(order).toEqual([])
      expect(appendGeneration(db)).toBe(1)
    } finally {
      lock.exec('ROLLBACK')
      await Promise.allSettled([write, read, cleanup])
    }
    await expect(write).resolves.toBeUndefined()
    await expect(read).resolves.toMatchObject({ count: 1, cursor: 28, events: [{ data: { text: 'last expired event' } }] })
    expect(order).toEqual(['commit', 'event.list'])
    await expect(cleanup).resolves.toMatchObject({ outcomes: [{ status: 'removed', reason: expect.stringContaining('compacted 28 event payloads') }] })
    expect(await db.get('SELECT COUNT(*) AS count FROM events WHERE json_extract(data, \'$.retention\') = \'compacted\'')).toEqual({ count: 28 })
  } finally {
    lock.close()
  }
})

it('wakes an event poll only after commit and rolls back failed savepoints and failed commits', async () => {
  await db.run('CREATE TABLE parent (id INTEGER PRIMARY KEY)')
  await db.run('CREATE TABLE child (parent_id REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)')
  const controller = new AbortController()
  const poll = rpc.invoke('event.list', { waitMs: 30_000 }, { ...transport, signal: controller.signal })
  try {
    await db.idle()
    await expect(db.transaction([event(1, 'failed commit'), { sql: 'INSERT INTO child VALUES (99)' }])).rejects.toThrow(/FOREIGN KEY/)
    await db.transaction([{ savepoint: [event(2, 'rolled back'), event(2, 'duplicate')], onError: 'continue' }])
    expect(appendGeneration(db)).toBe(0)
    expect(await db.query('SELECT id FROM events')).toEqual([])

    const results = await db.transaction([
      event(3, 'outer before'),
      { savepoint: [event(4, 'inner'), event(4, 'duplicate')], onError: 'continue' },
      { savepoint: [event(5, 'released savepoint')] },
      event(6, 'outer after'),
    ])
    expect(results[1]).toEqual({ rolledBack: expect.stringContaining('UNIQUE') })
    await expect(poll).resolves.toMatchObject({ count: 3, cursor: 6, events: [{ id: 3 }, { id: 5 }, { id: 6 }] })
    expect(appendGeneration(db)).toBe(1)
    await db.transaction([{ ...event(3, 'ignored'), sql: event(3, 'ignored').sql.replace('INSERT', 'INSERT OR IGNORE') }])
    expect(appendGeneration(db)).toBe(1)
  } finally {
    controller.abort()
    await poll.catch(() => {})
  }
})

it('fences queued SQL and pending event polls when closing before a replacement opens', async () => {
  const poll = rpc.invoke('event.list', { waitMs: 30_000 }, transport)
  await db.idle()
  const lock = openDatabase(path)
  try {
    lock.exec('BEGIN IMMEDIATE')
    const inFlight = db.transaction([event(1, 'in flight')])
    const queued = db.transaction([event(2, 'obsolete')])
    const settled = Promise.allSettled([inFlight, queued])
    await setImmediate()
    const closed = closeDb()
    const opened = initDb(join(root, 'replacement.db'))
    lock.exec('ROLLBACK')
    await closed
    const replacement = await opened
    await expect(poll).resolves.toEqual({ events: [], count: 0, cursor: 0 })
    expect((await settled).map(result => result.status)).toEqual(['fulfilled', 'rejected'])
    expect(await replacement.query('SELECT id FROM events')).toEqual([])
    expect(lock.prepare('SELECT id FROM events ORDER BY id').all()).toEqual([{ id: 1 }])
    await expect(db.query('SELECT id FROM events')).rejects.toThrow('connection is closed')
  } finally {
    lock.close()
  }
})
