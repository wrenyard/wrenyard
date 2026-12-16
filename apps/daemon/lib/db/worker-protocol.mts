import type { RunResult } from './sqlite.mts'

export const DATABASE_WORKER_ROLE = 'wrenyard-database-worker'

export interface SqlWrite {
  sql: string
  params?: unknown[]
  /** The statement inserts an event when its change count is positive. */
  append?: true
}

export interface SqlSavepoint {
  savepoint: SqlStep[]
  onError?: 'continue'
}

export type SqlStep = SqlWrite | SqlSavepoint
export type SqlStepResult = RunResult | SqlStepResult[] | { rolledBack: string }

export type DatabaseOpenOptions =
  | { path: string; kind: 'application'; skipLegacyLedger?: boolean; tolerateLegacyMigrationError?: boolean }
  | { path: string; kind: 'mesh-nonces' }

export interface CompactEventsBatch {
  afterId: number
  cutoff: string
  marker: string
  rowLimit: number
  byteLimit: number
}

export interface CompactedEventsBatch {
  cursor: number
  compacted: number
}

export type DatabaseCommand =
  | { op: 'open'; options: DatabaseOpenOptions }
  | { op: 'close' }
  | { op: 'query' | 'get' | 'run'; sql: string; params: unknown[] }
  | { op: 'pragma'; source: string; simple: boolean }
  | { op: 'transaction'; steps: SqlStep[] }
  | { op: 'compactEvents'; batch: CompactEventsBatch }

export interface DatabaseError {
  name: string
  message: string
  code?: string
  errcode?: number
  errstr?: string
}

export type DatabaseReply =
  | { ok: true; result: unknown; appended?: boolean; durationMs?: number }
  | { ok: false; error: DatabaseError; durationMs?: number }
