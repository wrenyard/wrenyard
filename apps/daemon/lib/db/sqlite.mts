import { DatabaseSync, type SQLInputValue, type StatementResultingChanges } from 'node:sqlite'

/**
 * Thin synchronous wrapper over Node's built-in `node:sqlite` that keeps the
 * subset of the former native driver's API the daemon uses: `prepare`,
 * `pragma`, `transaction`, `exec`, `open` and `inTransaction`. Existing
 * database files open unchanged. The daemon owns this driver inside its
 * database worker.
 */

export type RunResult = StatementResultingChanges

export interface Statement<P extends unknown[] = unknown[], R = unknown> {
  run(...params: P): RunResult
  get(...params: P): R | undefined
  all(...params: P): R[]
}

export interface Transaction<T> {
  (): T
  immediate(): T
}

// SQLite resolves RELEASE and ROLLBACK TO against the innermost savepoint
// carrying the name, so one name serves any nesting depth.
const SAVEPOINT = 'SAVEPOINT `wrenyard_transaction`'
const RELEASE = 'RELEASE `wrenyard_transaction`'
const ROLLBACK_TO = 'ROLLBACK TO `wrenyard_transaction`'

// node:sqlite rejects `undefined` bindings on Node 24; the native driver bound
// them as NULL.
function bindParams(params: readonly unknown[]): SQLInputValue[] {
  if (!params.includes(undefined)) return params as SQLInputValue[]
  return params.map((param) => (param === undefined ? null : param)) as SQLInputValue[]
}

function isThenable(value: unknown): boolean {
  return Boolean(value) && typeof (value as { then?: unknown }).then === 'function'
}

export class SqliteDatabase {
  readonly raw: DatabaseSync

  constructor(path: string, timeout = 5000) {
    this.raw = new DatabaseSync(path, { timeout })
  }

  get open(): boolean {
    return this.raw.isOpen
  }

  get inTransaction(): boolean {
    // isTransaction throws on a closed connection; the native driver reported false.
    return this.raw.isOpen && this.raw.isTransaction
  }

  close(): void {
    if (this.raw.isOpen) this.raw.close()
  }

  exec(sql: string): void {
    this.raw.exec(sql)
  }

  prepare<P extends unknown[] = unknown[], R = unknown>(sql: string): Statement<P, R> {
    const statement = this.raw.prepare(sql)
    return {
      run: (...params: P) => statement.run(...bindParams(params)),
      get: (...params: P) => statement.get(...bindParams(params)) as R | undefined,
      all: (...params: P) => statement.all(...bindParams(params)) as R[],
    }
  }

  /**
   * Runs `PRAGMA <source>`. Without options it returns every result row;
   * `simple` returns the first column of the first row, or undefined when the
   * pragma returns no rows. Prepared on every call, never cached.
   */
  pragma(source: string, options?: { simple?: boolean }): unknown {
    const statement = this.raw.prepare(`PRAGMA ${source}`)
    if (!options?.simple) return statement.all()
    const first = statement.get()
    return first === undefined ? undefined : Object.values(first)[0]
  }

  /**
   * Synchronous transaction with the native driver's semantics. Outside a
   * transaction it runs BEGIN (BEGIN IMMEDIATE for `.immediate()`), the
   * function, then COMMIT; inside one it nests through a SAVEPOINT so an inner
   * failure rolls back only the inner work and the outer transaction stays
   * usable. A thrown error rolls back while the transaction is still active
   * and is re-thrown. A function returning a thenable is rejected with a
   * TypeError and rolled back: the commit must complete before returning.
   */
  transaction<T>(fn: () => T): Transaction<T> {
    if (typeof fn !== 'function') throw new TypeError('Expected first argument to be a function')
    const run = (begin: string): T => {
      const { raw } = this
      const nested = raw.isTransaction
      raw.exec(nested ? SAVEPOINT : begin)
      try {
        const result = fn()
        if (isThenable(result)) throw new TypeError('Transaction function cannot return a promise')
        raw.exec(nested ? RELEASE : 'COMMIT')
        return result
      } catch (error) {
        if (this.inTransaction) {
          raw.exec(nested ? ROLLBACK_TO : 'ROLLBACK')
          if (nested) raw.exec(RELEASE)
        }
        throw error
      }
    }
    const transaction = ((): T => run('BEGIN')) as Transaction<T>
    transaction.immediate = (): T => run('BEGIN IMMEDIATE')
    return transaction
  }
}

export function openDatabase(path: string): SqliteDatabase {
  return new SqliteDatabase(path)
}
