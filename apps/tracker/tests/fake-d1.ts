// D1 stand-in over node:sqlite. It loads the schema script of the repository into an in-memory database and
// counts how often the Worker touches it, so a test can prove that a refused request never reached it.
import { readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'
import type { TrackerDatabase, TrackerResult, TrackerStatement } from '../src/worker.ts'

/** One row of the `nodes` table as stored. */
export interface StoredRow { node_id: string; record: string; updated_at: number }

export class FakeD1 implements TrackerDatabase {
  private readonly db = new DatabaseSync(':memory:')
  /** `prepare` calls: the Worker touches the database through nothing else. */
  calls = 0
  /** `run` and `batch` calls, i.e. the statements that write. */
  writes = 0

  constructor() {
    this.db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'))
  }

  prepare(query: string): TrackerStatement {
    this.calls += 1
    return new FakeStatement(this.db.prepare(query), [])
  }

  async batch(statements: TrackerStatement[]): Promise<TrackerResult[]> {
    this.writes += 1
    this.db.exec('BEGIN')
    try {
      // D1 returns the rows of every statement of a batch, empty for those that write.
      const results = statements.map(statement => (statement as FakeStatement).collect())
      this.db.exec('COMMIT')
      return results.map(rows => ({ success: true, results: rows }))
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Every row as stored, ordered by node id. */
  rows(): StoredRow[] {
    return this.db.prepare('SELECT node_id, record, updated_at FROM nodes ORDER BY node_id').all() as unknown as StoredRow[]
  }

  /** Writes a row directly, as a device would have left it when it last announced `updatedAt`. */
  seed(nodeId: string, record: Record<string, unknown>, updatedAt: number): void {
    this.db.prepare('INSERT INTO nodes (node_id, record, updated_at) VALUES (?, ?, ?)').run(nodeId, JSON.stringify(record), updatedAt)
  }

  close(): void {
    this.db.close()
  }
}

class FakeStatement implements TrackerStatement {
  constructor(private readonly statement: StatementSync, private readonly values: SQLInputValue[]) {}

  bind(...values: unknown[]): TrackerStatement {
    return new FakeStatement(this.statement, [...this.values, ...values as SQLInputValue[]])
  }

  async run(): Promise<TrackerResult> {
    this.statement.run(...this.values)
    return { success: true, results: [] }
  }

  async all(): Promise<TrackerResult> {
    return { success: true, results: this.collect() }
  }

  /** Runs the statement with its bound values and returns the rows. */
  collect(): unknown[] {
    return this.statement.all(...this.values)
  }
}
