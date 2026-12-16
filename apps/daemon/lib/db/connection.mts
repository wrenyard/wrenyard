import { join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import { resolveWrenyardStateRoot } from '@wrenyard/paths'
import { notifyAppendCommitted } from '../events/append-notify.mts'
import type { LegacyLedgerMigrationOptions } from './schema.mts'
import type { RunResult } from './sqlite.mts'
import { runningFromBundle } from '../layout/suite-root.mts'
import { DATABASE_WORKER_ROLE, type CompactEventsBatch, type CompactedEventsBatch, type DatabaseCommand, type DatabaseError, type DatabaseOpenOptions, type DatabaseReply, type SqlStep, type SqlStepResult } from './worker-protocol.mts'

// The release daemon ships as a single file, so its worker bundle is embedded.
declare const __WRENYARD_DATABASE_WORKER__: string | undefined

const SLOW_QUERY_THRESHOLD_MS = 100
let slowQueryLogger: ((info: { op: 'query' | 'get' | 'run'; sql: string; durationMs: number }) => void) | undefined

export function setSlowQueryLogger(fn: typeof slowQueryLogger | null): void {
  slowQueryLogger = fn ?? undefined
}

function toError({ name, message, ...details }: DatabaseError): Error {
  return Object.assign(new Error(message), { name, ...details })
}

function startWorker(): Worker {
  if (typeof __WRENYARD_DATABASE_WORKER__ === 'string') {
    return new Worker(__WRENYARD_DATABASE_WORKER__, { eval: true, execArgv: [] })
  }
  if (runningFromBundle) {
    // A bundle built without the embedded worker starts the bundled worker
    // module through the service entry point in the same file.
    return new Worker(new URL(import.meta.url), { argv: ['run'], workerData: DATABASE_WORKER_ROLE, execArgv: [] })
  }
  return new Worker(new URL('./database-worker.mts', import.meta.url), { execArgv: [] })
}

/** One FIFO and one owning worker per connection. Each transaction is one queue entry. */
export class DatabaseConnection {
  private readonly worker: Worker
  private readonly stopped = new AbortController()
  private readonly exited: Promise<void>
  private tail = Promise.resolve()
  private closing: Promise<void> | undefined
  private reply: { resolve: (reply: DatabaseReply) => void; reject: (error: Error) => void } | undefined

  private constructor() {
    this.worker = startWorker()
    this.worker.on('message', (reply: DatabaseReply) => {
      const pending = this.reply
      this.reply = undefined
      pending?.resolve(reply)
    })
    this.worker.on('error', error => this.fail(error))
    this.exited = new Promise(resolve => {
      this.worker.once('exit', code => {
        this.fail(new Error(`Database worker exited with code ${code}`))
        resolve()
      })
    })
  }

  static async connect(options: DatabaseOpenOptions, onMigrationError?: (error: Error) => void): Promise<DatabaseConnection> {
    const db = new DatabaseConnection()
    try {
      const errors = await db.enqueue<DatabaseError[]>({ op: 'open', options })
      for (const error of errors) onMigrationError?.(toError(error))
      return db
    } catch (error) {
      await db.close().catch(() => {})
      throw error
    }
  }

  get open(): boolean { return !this.signal.aborted }
  get signal(): AbortSignal { return this.stopped.signal }

  query<T = unknown>(sql: string, ...params: unknown[]): Promise<T[]> {
    return this.enqueue({ op: 'query', sql, params })
  }

  get<T = unknown>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    return this.enqueue({ op: 'get', sql, params })
  }

  run(sql: string, ...params: unknown[]): Promise<RunResult> {
    return this.enqueue({ op: 'run', sql, params })
  }

  pragma<T = unknown>(source: string, options?: { simple?: boolean }): Promise<T> {
    return this.enqueue({ op: 'pragma', source, simple: options?.simple === true })
  }

  transaction(steps: SqlStep[]): Promise<SqlStepResult[]> {
    return this.enqueue({ op: 'transaction', steps })
  }

  compactEvents(batch: CompactEventsBatch): Promise<CompactedEventsBatch | undefined> {
    return this.enqueue({ op: 'compactEvents', batch })
  }

  /** Wait for the work already admitted to the FIFO. Callers gate new work separately. */
  idle(): Promise<void> { return this.tail }

  close(): Promise<void> {
    if (this.closing) return this.closing
    const wasOpen = this.open
    this.stopped.abort(new Error('Wrenyard DB connection is closed'))
    this.closing = this.tail.then(async () => {
      try {
        if (wasOpen && this.worker.threadId !== -1) {
          const reply = await this.send({ op: 'close' })
          if (!reply.ok) throw toError(reply.error)
        }
      } finally {
        await this.exited
      }
    })
    return this.closing
  }

  private enqueue<T>(command: DatabaseCommand): Promise<T> {
    const result = this.tail.then(async () => {
      this.signal.throwIfAborted()
      const reply = await this.send(command)
      this.reportSlowQuery(command, reply.durationMs)
      if (!reply.ok) throw toError(reply.error)
      // Already-dispatched writes still report their actual outcome during
      // close. The retired connection has no active event subscribers.
      if (reply.appended && this.open) notifyAppendCommitted(this)
      return reply.result as T
    })
    this.tail = result.then(() => {}, () => {})
    return result
  }

  private send(command: DatabaseCommand): Promise<DatabaseReply> {
    return new Promise((resolve, reject) => {
      this.reply = { resolve, reject }
      try {
        this.worker.postMessage(command)
      } catch (error) {
        this.reply = undefined
        reject(error)
      }
    })
  }

  private fail(error: Error): void {
    this.stopped.abort(error)
    this.reply?.reject(error)
    this.reply = undefined
  }

  private reportSlowQuery(command: DatabaseCommand, durationMs = 0): void {
    if (!('sql' in command) || durationMs < SLOW_QUERY_THRESHOLD_MS) return
    try {
      slowQueryLogger?.({ op: command.op, sql: command.sql.slice(0, 200), durationMs })
    } catch {
      // Diagnostics cannot change the outcome of a database operation.
    }
  }
}

interface DatabaseSlot {
  path: string
  opening: Promise<DatabaseConnection>
  ready: Promise<DatabaseConnection>
  db?: DatabaseConnection
}

let current: DatabaseSlot | undefined
let closing: Promise<void> | undefined

export async function initDb(path = join(resolveWrenyardStateRoot(), 'wrenyard.db'), migration?: LegacyLedgerMigrationOptions): Promise<DatabaseConnection> {
  const nextPath = path === ':memory:' ? path : resolve(path)
  if (closing) await closing
  if (current) {
    if (current.path !== nextPath) throw new Error(`Wrenyard DB already initialized at ${current.path}`)
    return current.ready
  }
  const opening = DatabaseConnection.connect({
    path: nextPath, kind: 'application', skipLegacyLedger: migration?.skipLegacyLedger,
    tolerateLegacyMigrationError: migration?.onLegacyMigrationError !== undefined,
  }, migration?.onLegacyMigrationError)
  const ready = opening.then(db => {
    if (current !== slot) throw new Error('Wrenyard DB was closed during initialization')
    slot.db = db
    return db
  }, error => {
    if (current === slot) current = undefined
    throw error
  })
  const slot: DatabaseSlot = { path: nextPath, opening, ready }
  current = slot
  return ready
}

export function getDb(): DatabaseConnection {
  if (!current?.db?.open) throw new Error('Wrenyard DB has not been initialized')
  return current.db
}

export function closeDb(): Promise<void> {
  const slot = current
  if (!slot) return closing ?? Promise.resolve()
  current = undefined
  const stopped = slot.db?.close() ?? slot.opening.then(db => db.close(), () => {})
  closing = stopped.finally(() => { closing = undefined })
  return closing
}

/** Reclaim free pages in bounded requests, honoring the stop check between chunks. */
export async function runIncrementalVacuum(db: DatabaseConnection, pageChunk = 64, shouldStop?: () => boolean): Promise<number> {
  let reclaimed = 0
  while (!shouldStop?.()) {
    const moved = await db.pragma<unknown[]>(`incremental_vacuum(${pageChunk})`)
    reclaimed += moved.length
    if (moved.length < pageChunk) break
  }
  return reclaimed
}
