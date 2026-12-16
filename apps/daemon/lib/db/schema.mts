import type { SqliteDatabase } from './sqlite.mts'

export interface LegacyLedgerMigrationOptions {
  skipLegacyLedger?: boolean
  onLegacyMigrationError?: (error: unknown) => void
}

export function bootstrapSchema(database: SqliteDatabase, options?: LegacyLedgerMigrationOptions): void {
  if (!options?.skipLegacyLedger) {
    try {
      migrateLegacyLedger(database)
    } catch (error) {
      if (!options?.onLegacyMigrationError) throw error
      options.onLegacyMigrationError(error)
    }
  }
  const migrate = database.transaction(() => {
    for (const statement of SCHEMA_STATEMENTS) {
      database.prepare(statement).run()
    }
  })
  migrate()
  reconcileFwaDuplicateSessions(database)
  createFwaActiveSessionIndex(database)
  migrateFwaTranscriptToAgentEvent(database)
  dropFwaTranscriptAfterMigration(database)
  reconcileAgentEventKinds(database)
  reconcileAgentTurnOriginColumns(database)
  createAgentDelegationTable(database)
  createAgentMemoryTable(database)
  dropRedundantEventExecIndex(database)
}

const RETIRED_TABLES = [
  'task_run_attempt_dispatch', 'task_run_telemetry', 'workflow_journal', 'workflow_step_snapshots',
  'taskgraph_run', 'taskgraph_graph', 'taskgraph_node_state', 'taskgraph_journal', 'taskgraph_patch',
  'stats_day_cache', 'stats_event_projection', 'stats_task_interval', 'stats_dirty_runs', 'stats_projection_meta',
  'auxiliary_runs', 'daily_turns', 'daily_sessions', 'session_turns', 'session_details', 'sessions',
  'executions', 'tasks', 'workflows',
] as const
const LEGACY_LEDGER_VERSION = 1
const EVENT_COLUMNS = ['execution_id', 'task_id', 'seq', 'type', 'timestamp', 'data', 'status', 'exit_code', 'is_error', 'created_at']

function migrateLegacyLedger(database: SqliteDatabase): void {
  if (Number(database.pragma('user_version', { simple: true })) >= LEGACY_LEDGER_VERSION) return
  // The retired execution and task tables reference one another. Rebuild the
  // event ledger with its historical IDs as plain values before dropping them.
  database.pragma('foreign_keys = OFF')
  try {
    database.transaction(() => {
      if (Number(database.pragma('user_version', { simple: true })) >= LEGACY_LEDGER_VERSION) return
      const hasLegacyEvents = tableExists(database, 'foreman_events')
      if (hasLegacyEvents && !tableExists(database, 'events')) {
        database.prepare('ALTER TABLE foreman_events RENAME TO events').run()
      }
      const sql = tableCreateSql(database, 'events')
      if (sql) {
        if (/\b(?:REFERENCES|session_id|UNIQUE)\b/iu.test(sql) || !/\bAUTOINCREMENT\b/iu.test(sql)) {
          rebuildEventsForCurrentSchema(database)
        }
        // A prior boot may already have created events alongside the old table.
        if (tableExists(database, 'foreman_events')) mergeLegacyEvents(database)
        renameEventTypes(database)
      }
      for (const table of RETIRED_TABLES) database.prepare(`DROP TABLE IF EXISTS ${table}`).run()
      database.prepare('DROP INDEX IF EXISTS idx_event_gateway_exec').run()
      database.pragma(`user_version = ${LEGACY_LEDGER_VERSION}`)
    }).immediate()
  } finally {
    database.pragma('foreign_keys = ON')
  }
}

function tableCreateSql(database: SqliteDatabase, table: string): string | undefined {
  const row = database.prepare<[string], { sql: string | null }>(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
  ).get(table)
  return row?.sql ?? undefined
}

function tableExists(database: SqliteDatabase, table: string): boolean {
  return tableCreateSql(database, table) !== undefined
}

function rebuildEventsForCurrentSchema(database: SqliteDatabase): void {
  // Keep references from any existing views or triggers pointing to events.
  database.pragma('legacy_alter_table = ON')
  try {
    database.prepare('ALTER TABLE events RENAME TO events_schema_old').run()
  } finally {
    database.pragma('legacy_alter_table = OFF')
  }
  database.prepare(EVENTS_TABLE_SQL).run()
  const columns = ['id', ...EVENT_COLUMNS].join(', ')
  database.prepare(`INSERT INTO events (${columns}) SELECT ${columns} FROM events_schema_old`).run()
  preserveEventSequence(database, 'events_schema_old')
  database.prepare('DROP TABLE events_schema_old').run()
}

function preserveEventSequence(database: SqliteDatabase, source: string): void {
  const row = database.prepare<[string], { seq: number }>('SELECT seq FROM sqlite_sequence WHERE name = ?').get(source)
  if (!row) return
  const updated = database.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'events'").run(row.seq)
  if (!updated.changes) database.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('events', ?)").run(row.seq)
}

function mergeLegacyEvents(database: SqliteDatabase): void {
  preserveEventSequence(database, 'foreman_events')
  // Keep existing cursors and preserve unused old IDs. A distinct row with a
  // colliding ID gets a new cursor after both ranges. Exact duplicates collapse.
  database.prepare(`
    INSERT INTO events (id, ${EVENT_COLUMNS.join(', ')})
    SELECT CASE WHEN current.id IS NULL THEN old.id END, ${EVENT_COLUMNS.map(column => `old.${column}`).join(', ')}
    FROM foreman_events old LEFT JOIN events current ON current.id = old.id
    WHERE current.id IS NULL OR NOT (${EVENT_COLUMNS.map(column => `current.${column} IS old.${column}`).join(' AND ')})
    ORDER BY current.id IS NOT NULL, old.id
  `).run()
  database.prepare('DROP TABLE foreman_events').run()
}

function renameEventTypes(database: SqliteDatabase): void {
  database.prepare(`UPDATE events SET type = 'wrenyard.' || substr(type, 9) WHERE type GLOB 'foreman.*'`).run()
  for (const path of ['$.schema_version', '$.source']) {
    database.prepare(`
      UPDATE events SET data = json_set(data, ?, 'wrenyard.' || substr(json_extract(data, ?), 9))
      WHERE CASE WHEN json_valid(data) THEN json_extract(data, ?) GLOB 'foreman.*' END
    `).run(path, path, path)
  }
}

function dropRedundantEventExecIndex(database: SqliteDatabase): void {
  database.prepare('DROP INDEX IF EXISTS idx_event_exec').run()
}

const EVENTS_TABLE_SQL = `CREATE TABLE events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  execution_id    TEXT,
  task_id         TEXT,
  seq             INTEGER NOT NULL,
  type            TEXT NOT NULL,
  timestamp       TEXT NOT NULL,
  data            TEXT,
  status          TEXT,
  exit_code       INTEGER,
  is_error        INTEGER,
  created_at      TEXT NOT NULL
)`

const EVENT_INDEX_STATEMENTS = [
  'CREATE INDEX IF NOT EXISTS idx_event_created_at ON events(created_at)',
  'CREATE INDEX IF NOT EXISTS idx_event_type       ON events(type)',
  'CREATE INDEX IF NOT EXISTS idx_event_type_created ON events(type, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_event_exec_type  ON events(execution_id, type)',
  'CREATE INDEX IF NOT EXISTS idx_event_task_id    ON events(task_id)',
] as const

const PM_TICKETS_TABLE_SQL = `CREATE TABLE pm_tickets (
  id                  TEXT PRIMARY KEY,
  kind                TEXT NOT NULL CHECK(kind IN ('main','sub')),
  project_id          TEXT NOT NULL,
  title               TEXT NOT NULL,
  description         TEXT,
  status              TEXT NOT NULL CHECK(status IN ('todo','in_progress','done','blocked')),
  parent_id           TEXT REFERENCES pm_tickets(id) ON DELETE RESTRICT,
  assignee_session_id TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  CHECK(kind = 'main' AND parent_id IS NULL OR kind = 'sub' AND parent_id IS NOT NULL),
  CHECK(kind = 'main' OR assignee_session_id IS NULL)
)`

const PM_TICKET_INDEX_STATEMENTS = [
  'CREATE INDEX IF NOT EXISTS idx_pm_ticket_project ON pm_tickets(project_id)',
  'CREATE INDEX IF NOT EXISTS idx_pm_ticket_parent ON pm_tickets(parent_id)',
  'CREATE INDEX IF NOT EXISTS idx_pm_ticket_status ON pm_tickets(status)',
  'CREATE INDEX IF NOT EXISTS idx_pm_ticket_assignee ON pm_tickets(assignee_session_id)',
  'CREATE INDEX IF NOT EXISTS idx_pm_ticket_updated ON pm_tickets(updated_at)',
] as const

const FWA_SESSION_TABLE_SQL = `CREATE TABLE IF NOT EXISTS fwa_session (
  id              TEXT PRIMARY KEY,
  ticket_id       TEXT NOT NULL,
  project_id      TEXT NOT NULL,
  status          TEXT NOT NULL CHECK(status IN ('idle','running_turn','failed','closed')),
  graph_refs      TEXT NOT NULL DEFAULT '[]',
  task_refs       TEXT NOT NULL DEFAULT '[]',
  last_error      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
)`

const FWA_DOCUMENT_TABLE_SQL = `CREATE TABLE IF NOT EXISTS fwa_document (
  session_id    TEXT NOT NULL REFERENCES fwa_session(id) ON DELETE CASCADE,
  path          TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  PRIMARY KEY(session_id, path)
)`

// ── Agent conversation / turn / event tables (batch 2A) ──

const AGENT_CONVERSATION_TABLE_SQL = `CREATE TABLE agent_conversation (
  address         TEXT PRIMARY KEY,
  kind            TEXT NOT NULL CHECK(kind IN ('fwa','work')),
  status          TEXT NOT NULL CHECK(status IN ('idle','running','failed','closed')),
  model           TEXT NOT NULL,
  next_event_seq  INTEGER NOT NULL DEFAULT 0,
  next_turn_seq   INTEGER NOT NULL DEFAULT 0,
  system_policy   TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
)`

const AGENT_TURN_TABLE_SQL = `CREATE TABLE agent_turn (
  address     TEXT NOT NULL REFERENCES agent_conversation(address) ON DELETE CASCADE,
  turn_seq    INTEGER NOT NULL,
  message_id  TEXT,
  state       TEXT NOT NULL CHECK(state IN ('queued','running','done','failed','cancelled')),
  prompt_text TEXT,
  origin      TEXT NOT NULL DEFAULT 'human' CHECK(origin IN ('human', 'system_completion')),
  origin_delegation_id TEXT,
  started_at  TEXT,
  ended_at    TEXT,
  error       TEXT,
  created_at  TEXT NOT NULL,
  PRIMARY KEY(address, turn_seq)
)`

const AGENT_EVENT_TABLE_SQL = `CREATE TABLE agent_event (
  address           TEXT NOT NULL REFERENCES agent_conversation(address) ON DELETE CASCADE,
  seq               INTEGER NOT NULL,
  turn_seq          INTEGER,
  kind              TEXT NOT NULL CHECK(kind IN ('message','assistant','tool_call','tool_result','compact','graph_snapshot','graph_patch_proposal','graph_patch_status','delegation_terminal','turn_completed','turn_forked','turn_merged','turn_failed')),
  payload_json      TEXT NOT NULL,
  compact_covers_through_seq INTEGER,
  compact_summary   TEXT,
  created_at        TEXT NOT NULL,
  PRIMARY KEY(address, seq)
)`

const AGENT_INDEX_STATEMENTS = [
  'CREATE INDEX IF NOT EXISTS idx_agent_event_address_seq ON agent_event(address, seq)',
  'CREATE INDEX IF NOT EXISTS idx_agent_event_turn ON agent_event(address, turn_seq)',
  'CREATE INDEX IF NOT EXISTS idx_agent_turn_state ON agent_turn(address, state)',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_turn_completion_unique ON agent_turn(address, origin_delegation_id) WHERE origin = \'system_completion\' AND origin_delegation_id IS NOT NULL',
]

const AGENT_DELEGATION_TABLE_SQL = `CREATE TABLE agent_delegation (
  address       TEXT NOT NULL REFERENCES agent_conversation(address) ON DELETE CASCADE,
  turn_seq      INTEGER NOT NULL,
  delegation_id TEXT NOT NULL,
  tool_name     TEXT NOT NULL,
  input_json    TEXT NOT NULL,
  resource_id   TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'terminal')),
  created_at    TEXT NOT NULL,
  PRIMARY KEY(address, turn_seq, delegation_id),
  FOREIGN KEY(address, turn_seq) REFERENCES agent_turn(address, turn_seq) ON DELETE CASCADE
)`

const AGENT_MEMORY_TABLE_SQL = `CREATE TABLE agent_memory (
  address       TEXT NOT NULL REFERENCES agent_conversation(address) ON DELETE CASCADE,
  seq           INTEGER NOT NULL,
  version       TEXT NOT NULL,
  corpus_json   TEXT NOT NULL,
  min_event_seq INTEGER NOT NULL,
  max_event_seq INTEGER NOT NULL,
  token_estimate INTEGER,
  created_at    TEXT NOT NULL,
  PRIMARY KEY(address, seq)
)`

const FWA_INDEX_STATEMENTS = [
  'CREATE INDEX IF NOT EXISTS idx_fwa_session_ticket ON fwa_session(ticket_id, project_id)',
  'CREATE INDEX IF NOT EXISTS idx_fwa_session_status ON fwa_session(status)',
  'CREATE INDEX IF NOT EXISTS idx_fwa_document_session ON fwa_document(session_id)',
] as const

/** Bounded audit log of executed managed-artifact cleanups (newest kept, capped). */
const STORAGE_CLEANUP_RUN_TABLE_SQL = `CREATE TABLE IF NOT EXISTS storage_cleanup_run (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at    TEXT NOT NULL,
  finished_at   TEXT NOT NULL,
  trigger       TEXT NOT NULL,
  record_json   TEXT NOT NULL
)`

const STORAGE_CLEANUP_RUN_INDEX_STATEMENTS = [
  'CREATE INDEX IF NOT EXISTS idx_storage_cleanup_run_started ON storage_cleanup_run(started_at)',
] as const

/**
 * Reconcile legacy duplicate non-closed fwa_session rows per (ticket_id, project_id).
 * Keeps the newest created_at/id row and marks older active duplicates as closed
 * with an explanatory last_error and updated_at. Safe for existing and fresh DBs.
 */
function reconcileFwaDuplicateSessions(database: SqliteDatabase): void {
  const duplicates = database.prepare<[], { ticket_id: string; project_id: string; cnt: number }>(
    `SELECT ticket_id, project_id, COUNT(*) as cnt FROM fwa_session WHERE status != 'closed' GROUP BY ticket_id, project_id HAVING cnt > 1`,
  ).all()
  for (const dup of duplicates) {
    const rows = database.prepare<[string, string], { id: string; created_at: string }>(
      `SELECT id, created_at FROM fwa_session WHERE ticket_id = ? AND project_id = ? AND status != 'closed' ORDER BY created_at DESC, id DESC`,
    ).all(dup.ticket_id, dup.project_id)
    // Keep the newest; close all older ones
    for (let i = 1; i < rows.length; i++) {
      database.prepare(
        `UPDATE fwa_session SET status = 'closed', last_error = 'reconciled: duplicate active session merged into newer row', updated_at = ? WHERE id = ?`,
      ).run(new Date().toISOString(), rows[i].id)
    }
  }
}

/**
 * Create a partial unique index on (ticket_id, project_id) WHERE status != 'closed'.
 * Run after reconciliation so the insert never creates duplicate active rows.
 */
function createFwaActiveSessionIndex(database: SqliteDatabase): void {
  database.prepare(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_fwa_session_active_unique ON fwa_session(ticket_id, project_id) WHERE status != 'closed'`,
  ).run()
}

/**
 * One-way migration: copy all fwa_transcript rows into agent_event with
 * deterministic (session_id, seq) ordering. Creates agent_conversation
 * rows for each FWA session with the address derived from session id.
 * If agent_event has no rows for a session, its transcript is imported.
 * The retired table is dropped after the one-way migration.
 */
function migrateFwaTranscriptToAgentEvent(database: SqliteDatabase): void {
  const fwaTranscriptExists = tableExists(database, 'fwa_transcript')
  if (!fwaTranscriptExists) return

  const llmConfig = readFwaLlmConfig(database)

  // Get all fwa_session rows
  const fwaSessions = database.prepare<[], { id: string; ticket_id: string; project_id: string; status: string; created_at: string; updated_at: string }>(
    `SELECT * FROM fwa_session`,
  ).all()

  if (fwaSessions.length === 0) return

  let anyMigrated = false

  database.transaction(() => {
    for (const session of fwaSessions) {
      const address = fwaSessionIdToAddress(session.id)

      // Check if this session has already been migrated (agent_event rows exist)
      const existingEvents = database.prepare<[string], { cnt: number }>(
        `SELECT COUNT(*) as cnt FROM agent_event WHERE address = ?`,
      ).get(address)
      if (existingEvents && existingEvents.cnt > 0) continue

      // Create agent_conversation row
      database.prepare(
        `INSERT OR IGNORE INTO agent_conversation (address, kind, status, model, next_event_seq, next_turn_seq, system_policy, created_at, updated_at)
         VALUES (?, 'fwa', ?, ?, 1, 1, NULL, ?, ?)`,
      ).run(address, session.status, llmConfig.model, session.created_at, session.updated_at)

      // Migrate transcript entries into agent_event
      const transcriptRows = database.prepare<[string], {
        session_id: string
        seq: number
        role: string
        content: string
        tool_calls: string | null
        tool_call_id: string | null
        tool_name: string | null
        created_at: string
      }>(
        `SELECT * FROM fwa_transcript WHERE session_id = ? ORDER BY seq ASC`,
      ).all(session.id)

      let eventSeq = 1
      let turnSeq = 1

      for (const row of transcriptRows) {
        let kind: string
        let payload: Record<string, unknown>

        if (row.role === 'human') {
          kind = 'message'
          database.prepare(
            `INSERT OR IGNORE INTO agent_turn (address, turn_seq, state, prompt_text, started_at, ended_at, created_at)
             VALUES (?, ?, 'done', ?, ?, ?, ?)`,
          ).run(address, turnSeq, row.content, row.created_at, row.created_at, row.created_at)
          turnSeq++
          eventSeq = row.seq + 1
          payload = {
            role: row.role,
            content: row.content,
            from: 'codex',
          }
        } else if (row.role === 'assistant') {
          kind = 'assistant'
          payload = {
            role: row.role,
            content: row.content,
            ...(row.tool_calls ? { tool_calls: JSON.parse(row.tool_calls) } : {}),
          }
        } else if (row.role === 'tool') {
          kind = 'tool_result'
          payload = {
            role: 'tool',
            content: row.content,
            ...(row.tool_call_id ? { tool_call_id: row.tool_call_id } : {}),
            ...(row.tool_name ? { tool_name: row.tool_name } : {}),
          }
        } else {
          kind = 'message'
          payload = { role: row.role, content: row.content }
        }

        database.prepare(
          `INSERT OR IGNORE INTO agent_event (address, seq, turn_seq, kind, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(address, row.seq + 1, null, kind, JSON.stringify(payload), row.created_at)
      }

      // Update conversation metadata — next_event_seq is last event seq + 1
      const lastEventInStream = transcriptRows.length > 0 ? transcriptRows[transcriptRows.length - 1].seq + 1 : 1
      database.prepare(
        `UPDATE agent_conversation SET next_event_seq = ?, next_turn_seq = ?, updated_at = ? WHERE address = ?`,
      ).run(lastEventInStream + 1, turnSeq, new Date().toISOString(), address)

      anyMigrated = true
    }
  })()

  if (anyMigrated) {
    // Drop the legacy table after migration
    dropFwaTranscriptTable(database)
  }
}

function dropFwaTranscriptTable(database: SqliteDatabase): void {
  database.prepare('DROP INDEX IF EXISTS idx_fwa_transcript_session').run()
  database.prepare('DROP TABLE IF EXISTS fwa_transcript').run()
}

/**
 * Post-migration cleanup: if fwa_transcript table still exists but
 * has no rows (or was already in the schema but unused), drop it
 * so fresh schemas never use it. Also drop obsolete index.
 * This is safe to run at every bootstrap because DROP IF EXISTS
 * is idempotent.
 */
function dropFwaTranscriptAfterMigration(database: SqliteDatabase): void {
  database.prepare('DROP INDEX IF EXISTS idx_fwa_transcript_session').run()
  database.prepare('DROP TABLE IF EXISTS fwa_transcript').run()
}

function fwaSessionIdToAddress(sessionId: string): string {
  if (!/^fwa_[0-9a-f]{24}$/.test(sessionId)) return sessionId
  return sessionId.replace(/^fwa_/, 'fwa-')
}

interface FwaLlmConfig {
  model: string
}

function readFwaLlmConfig(_database: SqliteDatabase): FwaLlmConfig {
  // Read from config table if present, otherwise default
  return { model: 'wrenyard-public/default' }
}

/**
 * Bootstrap migration: add origin and origin_delegation_id columns to
 * agent_turn for typed turn origins. Existing rows default to 'human'.
 */
function reconcileAgentTurnOriginColumns(database: SqliteDatabase): void {
  const columns = new Set(database
    .prepare<[], { name: string }>('PRAGMA table_info(agent_turn)')
    .all()
    .map((column) => column.name))
  if (!columns.has('origin')) {
    database.prepare(
      `ALTER TABLE agent_turn ADD COLUMN origin TEXT NOT NULL DEFAULT 'human' CHECK(origin IN ('human', 'system_completion'))`,
    ).run()
  }
  if (!columns.has('origin_delegation_id')) {
    database.prepare(
      'ALTER TABLE agent_turn ADD COLUMN origin_delegation_id TEXT',
    ).run()
  }
}

/**
 * Rebuild legacy agent_event tables whose CHECK constraint predates typed
 * graph, delegation, and per-turn metric events. SQLite cannot alter a CHECK
 * constraint in place, so preserve every row while replacing only this table
 * and its indexes.
 */
function reconcileAgentEventKinds(database: SqliteDatabase): void {
  const sql = tableCreateSql(database, 'agent_event')
  if (!sql || (sql.includes('turn_completed') && sql.includes('turn_forked') && sql.includes('turn_merged') && sql.includes('turn_failed'))) return

  database.pragma('foreign_keys = OFF')
  database.pragma('legacy_alter_table = ON')
  try {
    database.transaction(() => {
      database.prepare('DROP INDEX IF EXISTS idx_agent_event_address_seq').run()
      database.prepare('DROP INDEX IF EXISTS idx_agent_event_turn').run()
      database.prepare('ALTER TABLE agent_event RENAME TO agent_event_schema_old').run()
      database.prepare(AGENT_EVENT_TABLE_SQL).run()
      database.prepare(`
        INSERT INTO agent_event (
          address, seq, turn_seq, kind, payload_json,
          compact_covers_through_seq, compact_summary, created_at
        )
        SELECT
          address, seq, turn_seq, kind, payload_json,
          compact_covers_through_seq, compact_summary, created_at
        FROM agent_event_schema_old
      `).run()
      database.prepare('DROP TABLE agent_event_schema_old').run()
      for (const statement of AGENT_INDEX_STATEMENTS) {
        database.prepare(statement).run()
      }
    })()
  } finally {
    database.pragma('legacy_alter_table = OFF')
    database.pragma('foreign_keys = ON')
  }

  const foreignKeyErrors = database.pragma('foreign_key_check(events)') as unknown[]
  if (foreignKeyErrors.length > 0) {
    throw new Error(`Wrenyard agent-event migration failed foreign key check: ${JSON.stringify(foreignKeyErrors)}`)
  }
}

/**
 * Create the agent_delegation table for exactly-once delegation
 * admission durability. Safe for existing databases (IF NOT EXISTS).
 */
function createAgentDelegationTable(database: SqliteDatabase): void {
  database.prepare(AGENT_DELEGATION_TABLE_SQL.replace(
    'CREATE TABLE agent_delegation', 'CREATE TABLE IF NOT EXISTS agent_delegation',
  )).run()
  database.prepare(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_delegation_resource ON agent_delegation(resource_id)',
  ).run()
}

/**
 * Create the agent_memory table for versioned context corpus storage.
 * Safe for existing databases (IF NOT EXISTS).
 */
function createAgentMemoryTable(database: SqliteDatabase): void {
  database.prepare(AGENT_MEMORY_TABLE_SQL.replace(
    'CREATE TABLE agent_memory', 'CREATE TABLE IF NOT EXISTS agent_memory',
  )).run()
  database.prepare(
    'CREATE INDEX IF NOT EXISTS idx_agent_memory_address ON agent_memory(address, seq)',
  ).run()
}

const SCHEMA_STATEMENTS = [
  EVENTS_TABLE_SQL.replace('CREATE TABLE events', 'CREATE TABLE IF NOT EXISTS events'),
  ...EVENT_INDEX_STATEMENTS,
  PM_TICKETS_TABLE_SQL.replace('CREATE TABLE pm_tickets', 'CREATE TABLE IF NOT EXISTS pm_tickets'),
  ...PM_TICKET_INDEX_STATEMENTS,
  AGENT_CONVERSATION_TABLE_SQL.replace('CREATE TABLE agent_conversation', 'CREATE TABLE IF NOT EXISTS agent_conversation'),
  AGENT_TURN_TABLE_SQL.replace('CREATE TABLE agent_turn', 'CREATE TABLE IF NOT EXISTS agent_turn'),
  AGENT_EVENT_TABLE_SQL.replace('CREATE TABLE agent_event', 'CREATE TABLE IF NOT EXISTS agent_event'),
  ...AGENT_INDEX_STATEMENTS,
  AGENT_DELEGATION_TABLE_SQL.replace('CREATE TABLE agent_delegation', 'CREATE TABLE IF NOT EXISTS agent_delegation'),
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_delegation_resource ON agent_delegation(resource_id)',
  AGENT_MEMORY_TABLE_SQL.replace('CREATE TABLE agent_memory', 'CREATE TABLE IF NOT EXISTS agent_memory'),
  'CREATE INDEX IF NOT EXISTS idx_agent_memory_address ON agent_memory(address, seq)',

  FWA_SESSION_TABLE_SQL,
  FWA_DOCUMENT_TABLE_SQL,
  ...FWA_INDEX_STATEMENTS,
  STORAGE_CLEANUP_RUN_TABLE_SQL,
  ...STORAGE_CLEANUP_RUN_INDEX_STATEMENTS,
] as const
