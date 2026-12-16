import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, type SqliteDatabase } from '../lib/db/sqlite.mts'

// Node SQLite migration spec (2026-12-07): the compat layer over node:sqlite
// keeps the native driver's transaction, pragma and binding semantics for
// schema bootstrap, migrations and cleanup.

const roots: string[] = []
const databases: SqliteDatabase[] = []

function createSchema(db: SqliteDatabase): void {
  db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT)')
}

function memoryDatabase(): SqliteDatabase {
  const db = openDatabase(':memory:')
  databases.push(db)
  createSchema(db)
  return db
}

function fileDatabase(): { db: SqliteDatabase; path: string } {
  const root = mkdtempSync(join(tmpdir(), 'wy-sqlite-compat-'))
  roots.push(root)
  const path = join(root, 'compat.db')
  const db = openDatabase(path)
  databases.push(db)
  return { db, path }
}

function insert(db: SqliteDatabase, body: string): void {
  db.prepare<[string]>('INSERT INTO notes (body) VALUES (?)').run(body)
}

function bodies(db: SqliteDatabase): Array<string | null> {
  return db.prepare<[], { body: string | null }>('SELECT body FROM notes ORDER BY id').all().map((row) => row.body)
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('SQLite compat layer', () => {
  it('reports open and transaction state before, during and after a transaction and after close', () => {
    const db = memoryDatabase()
    expect(db.open).toBe(true)
    expect(db.inTransaction).toBe(false)
    db.transaction(() => { expect(db.inTransaction).toBe(true) })()
    expect(db.inTransaction).toBe(false)
    db.close()
    expect(db.open).toBe(false)
    expect(db.inTransaction).toBe(false)
  })

  it('commits an outer transaction before the call returns', () => {
    const { db, path } = fileDatabase()
    db.pragma('journal_mode = WAL')
    createSchema(db)
    const reader = openDatabase(path)
    databases.push(reader)
    db.transaction(() => {
      insert(db, 'committed')
      expect(bodies(reader)).toEqual([])
    })()
    expect(bodies(reader)).toEqual(['committed'])
  })

  it('rolls back every write of a transaction whose function throws and re-throws the error', () => {
    const db = memoryDatabase()
    const attempt = () => db.transaction(() => {
      insert(db, 'first')
      insert(db, 'second')
      throw new Error('boom')
    })()
    expect(attempt).toThrow('boom')
    expect(bodies(db)).toEqual([])
    expect(db.inTransaction).toBe(false)
    db.transaction(() => insert(db, 'retry'))()
    expect(bodies(db)).toEqual(['retry'])
  })

  it('commits a nested transaction together with the enclosing one', () => {
    const db = memoryDatabase()
    db.transaction(() => {
      insert(db, 'outer')
      db.transaction(() => insert(db, 'inner'))()
      expect(db.inTransaction).toBe(true)
    })()
    expect(bodies(db)).toEqual(['outer', 'inner'])
  })

  it('rolls back only the failing nested transaction and keeps the enclosing one usable', () => {
    const db = memoryDatabase()
    db.transaction(() => {
      insert(db, 'outer')
      const inner = () => db.transaction(() => {
        insert(db, 'inner')
        throw new Error('inner failed')
      })()
      expect(inner).toThrow('inner failed')
      expect(db.inTransaction).toBe(true)
      insert(db, 'after')
    })()
    expect(bodies(db)).toEqual(['outer', 'after'])
  })

  it('rolls back the enclosing transaction together with its nested work when it fails', () => {
    const db = memoryDatabase()
    const outer = () => db.transaction(() => {
      db.transaction(() => insert(db, 'inner'))()
      throw new Error('outer failed')
    })()
    expect(outer).toThrow('outer failed')
    expect(bodies(db)).toEqual([])
    expect(db.inTransaction).toBe(false)
  })

  it('takes the write lock up front in the immediate variant and releases it on commit', () => {
    const { db, path } = fileDatabase()
    db.pragma('journal_mode = WAL')
    createSchema(db)
    const other = openDatabase(path)
    databases.push(other)
    other.pragma('busy_timeout = 0')
    db.transaction(() => {
      expect(() => other.exec('BEGIN IMMEDIATE')).toThrow(/locked/)
      insert(db, 'immediate')
    }).immediate()
    expect(bodies(db)).toEqual(['immediate'])
    other.exec('BEGIN IMMEDIATE')
    other.exec('ROLLBACK')
  })

  it('nests the immediate variant as a savepoint inside an enclosing transaction', () => {
    const db = memoryDatabase()
    db.transaction(() => {
      insert(db, 'outer')
      db.transaction(() => { expect(db.inTransaction).toBe(true) }).immediate()
    })()
    expect(bodies(db)).toEqual(['outer'])
  })

  it('rejects a transaction function that returns a promise and rolls back its writes', () => {
    const db = memoryDatabase()
    const attempt = () => db.transaction(async () => { insert(db, 'async') })()
    expect(attempt).toThrow(TypeError)
    expect(attempt).toThrow('Transaction function cannot return a promise')
    expect(bodies(db)).toEqual([])
    expect(db.inTransaction).toBe(false)
  })

  it('returns the first column for simple pragmas and every row otherwise', () => {
    const { db } = fileDatabase()
    expect(db.pragma('journal_mode = WAL')).toEqual([{ journal_mode: 'wal' }])
    expect(db.pragma('user_version = 7')).toEqual([])
    expect(db.pragma('user_version')).toEqual([{ user_version: 7 }])
    expect(db.pragma('user_version', { simple: true })).toBe(7)
    expect(db.pragma('foreign_keys = OFF', { simple: true })).toBeUndefined()
    expect(db.pragma('foreign_keys', { simple: true })).toBe(0)
    expect(db.pragma('foreign_keys = ON', { simple: true })).toBeUndefined()
    expect(db.pragma('wal_checkpoint(TRUNCATE)')).toMatchObject([{ busy: 0 }])
  })

  it('returns one row per reclaimed page from incremental_vacuum', () => {
    const { db } = fileDatabase()
    // Page layout first: once WAL initializes the header the flag no longer takes effect.
    expect(db.pragma('auto_vacuum = INCREMENTAL')).toEqual([])
    expect(db.pragma('auto_vacuum', { simple: true })).toBe(2)
    expect(db.pragma('journal_mode = WAL')).toEqual([{ journal_mode: 'wal' }])
    createSchema(db)
    const insertBody = db.prepare<[string]>('INSERT INTO notes (body) VALUES (?)')
    for (let i = 0; i < 800; i++) insertBody.run('x'.repeat(200))
    db.prepare('DELETE FROM notes WHERE id BETWEEN 101 AND 700').run()
    const freeBefore = db.pragma('freelist_count', { simple: true }) as number
    const moved = db.pragma('incremental_vacuum(4)') as unknown[]
    expect(freeBefore).toBeGreaterThan(4)
    expect(moved).toHaveLength(4)
    expect(db.pragma('freelist_count', { simple: true })).toBe(freeBefore - 4)
  })

  it('binds undefined parameters as NULL', () => {
    const db = memoryDatabase()
    db.prepare<[number | undefined, string | undefined]>('INSERT INTO notes (id, body) VALUES (?, ?)').run(1, undefined)
    db.prepare<[undefined, string]>('INSERT INTO notes (id, body) VALUES (?, ?)').run(undefined, 'text')
    expect(bodies(db)).toEqual([null, 'text'])
    const select = db.prepare<[number, undefined], { a: number; b: null }>('SELECT ? AS a, ? AS b')
    expect(select.get(1, undefined)).toEqual({ a: 1, b: null })
    expect(select.all(1, undefined)).toEqual([{ a: 1, b: null }])
  })
})
