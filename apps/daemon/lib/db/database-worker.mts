import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { parentPort } from 'node:worker_threads'
import { bootstrapSchema } from './schema.mts'
import { openDatabase, SqliteDatabase, type Statement } from './sqlite.mts'
import type { CompactEventsBatch, CompactedEventsBatch, DatabaseCommand, DatabaseError, DatabaseOpenOptions, DatabaseReply, SqlStep, SqlStepResult } from './worker-protocol.mts'

function chmodBestEffort(path: string, mode: number): void {
  try {
    chmodSync(path, mode)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EINVAL')) throw error
  }
}

function openConnection(options: DatabaseOpenOptions): { db: SqliteDatabase; migrationErrors: DatabaseError[] } {
  const { path } = options
  const migrationErrors: DatabaseError[] = []
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    if (options.kind === 'application') chmodBestEffort(dirname(path), 0o700)
  }
  const fresh = path === ':memory:' || !existsSync(path)
  const db = options.kind === 'application' ? openDatabase(path) : new SqliteDatabase(path, 1000)
  try {
    if (options.kind === 'mesh-nonces') {
      db.exec(`CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS nonces_expires ON nonces(expires);`)
    } else {
      if (path !== ':memory:') chmodBestEffort(path, 0o600)
      // Set the page layout before WAL initializes a fresh file header. Existing
      // files in NONE mode are handled by the startup-only VACUUM worker.
      if (fresh) db.pragma('auto_vacuum = INCREMENTAL')
      db.pragma('journal_mode = WAL')
      db.pragma('synchronous = NORMAL')
      db.pragma('cache_size = -16000')
      db.pragma('foreign_keys = ON')
      bootstrapSchema(db, {
        skipLegacyLedger: options.skipLegacyLedger,
        onLegacyMigrationError: options.tolerateLegacyMigrationError
          ? error => { migrationErrors.push(describeError(error)) }
          : undefined,
      })
    }
    return { db, migrationErrors }
  } catch (error) {
    db.close()
    throw error
  }
}

function describeError(error: unknown): DatabaseError {
  if (!(error instanceof Error)) return { name: 'Error', message: String(error) }
  const { name, message, code, errcode, errstr } = error as Error & Partial<DatabaseError>
  return { name, message, code, errcode, errstr }
}

class DatabaseExecutor {
  private readonly statements = new Map<string, Statement>()

  readonly db: SqliteDatabase

  constructor(db: SqliteDatabase) {
    this.db = db
  }

  execute(command: Exclude<DatabaseCommand, { op: 'open' | 'close' }>): DatabaseReply {
    switch (command.op) {
      case 'query': return { ok: true, result: this.prepare(command.sql).all(...command.params) }
      case 'get': return { ok: true, result: this.prepare(command.sql).get(...command.params) }
      case 'run': return { ok: true, result: this.prepare(command.sql).run(...command.params) }
      case 'pragma': return { ok: true, result: this.db.pragma(command.source, { simple: command.simple }) }
      case 'compactEvents': return { ok: true, result: this.compactEvents(command.batch) }
      case 'transaction': {
        const { results, appended } = this.db.transaction(() => this.writeSteps(command.steps))()
        return { ok: true, result: results, appended }
      }
    }
  }

  private prepare(sql: string): Statement {
    const cached = this.statements.get(sql)
    if (cached) return cached
    if (this.statements.size >= 512) this.statements.clear()
    const statement = this.db.prepare(sql)
    this.statements.set(sql, statement)
    return statement
  }

  private compactEvents(batch: CompactEventsBatch): CompactedEventsBatch | undefined {
    const { afterId, rowLimit, cutoff, marker, byteLimit } = batch
    // Limit the raw rows scanned even when none are eligible for compaction.
    const window = this.prepare('SELECT id FROM events WHERE id > ? ORDER BY id LIMIT ?').all(afterId, rowLimit) as { id: number }[]
    if (!window.length) return undefined
    const ids = window.map(row => row.id)
    const placeholders = ids.map(() => '?').join(', ')
    const rows = this.prepare(`SELECT id, COALESCE(LENGTH(data), 0) AS bytes FROM events
      WHERE id IN (${placeholders}) AND created_at < ?
        AND execution_id IS NULL AND task_id IS NULL AND type IN ('message','tool_call','tool_result')
        AND data IS NOT NULL AND data != ? ORDER BY id`).all(...ids, cutoff, marker) as { id: number; bytes: number }[]
    if (!rows.length) return { cursor: ids.at(-1)!, compacted: 0 }

    return this.db.transaction(() => {
      const update = this.prepare('UPDATE events SET data = ? WHERE id = ?')
      let bytes = 0
      let compacted = 0
      let cursor = afterId
      for (const row of rows) {
        if (bytes >= byteLimit) break
        bytes += row.bytes
        update.run(marker, row.id)
        compacted += 1
        cursor = row.id
      }
      // Resume after the last update so the byte budget cannot skip a row.
      return { cursor, compacted }
    })()
  }

  private writeSteps(steps: SqlStep[]): { results: SqlStepResult[]; appended: boolean } {
    const results: SqlStepResult[] = []
    let appended = false
    for (const step of steps) {
      if ('savepoint' in step) {
        try {
          const nested = this.db.transaction(() => this.writeSteps(step.savepoint))()
          results.push(nested.results)
          appended ||= nested.appended
        } catch (error) {
          // Some SQLite errors (such as ON CONFLICT ROLLBACK) abort the entire
          // transaction. Only a failure that left the outer transaction active
          // can be handled by continuing after a savepoint.
          if (step.onError !== 'continue' || !this.db.inTransaction) throw error
          results.push({ rolledBack: describeError(error).message })
        }
      } else {
        const result = this.prepare(step.sql).run(...(step.params ?? []))
        results.push(result)
        appended ||= step.append === true && Number(result.changes) > 0
      }
    }
    return { results, appended }
  }
}

const port = parentPort
if (!port) throw new Error('The database worker requires a parent port')
let executor: DatabaseExecutor | undefined
port.on('message', (command: DatabaseCommand) => {
  const start = performance.now()
  let reply: DatabaseReply
  try {
    if (command.op === 'open') {
      const { db, migrationErrors } = openConnection(command.options)
      executor = new DatabaseExecutor(db)
      reply = { ok: true, result: migrationErrors }
    } else if (command.op === 'close') {
      executor?.db.close()
      reply = { ok: true, result: undefined }
    } else {
      if (!executor) throw new Error('The database worker has no open connection')
      reply = executor.execute(command)
    }
  } catch (error) {
    reply = { ok: false, error: describeError(error) }
  }
  port.postMessage({ ...reply, durationMs: performance.now() - start } satisfies DatabaseReply)
  if (command.op === 'close') port.close()
})
