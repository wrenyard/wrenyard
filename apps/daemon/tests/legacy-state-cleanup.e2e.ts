import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WrenyardIpcClient } from '@wrenyard/control'
import type { TicketActivityResult } from '@wrenyard/protocol/daemon'
import type { CleanupPreviewResult, CleanupRunResult } from '@wrenyard/protocol/storage'
import { loadWrenyardServiceConfig } from '../lib/config/reader.mts'
import { recordMerge } from '../../../tests/spec/_ticket-delivery.ts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { performStorageUsageScan } from '../lib/core/storage/usage.mts'
import { applyLegacyEntry, collectLegacyEntries } from '../lib/core/storage/legacy-state.mts'
import { openDatabase, type SqliteDatabase } from '../lib/db/sqlite.mts'
import { startWrenyardDaemon, type RunningWrenyardDaemon } from '../lib/daemon/daemon.mts'
import type { EventListResult } from '../lib/protocol/registry.mts'

// Legacy retirement specification LRC_10a. Each test owns its state, config and daemon socket.
const cli = fileURLToPath(new URL('../../../bin/wrenyard.mjs', import.meta.url))
const runCli = (...args: string[]) => promisify(execFile)(process.execPath, [cli, 'storage', ...args])
const workspaceHash = '012345abcdef'
const configFields = { tasks: {}, providerMigration: true, routing: [], gateway: {}, daily_session: false }
const retiredDirectories = [
  'pet', 'gdbg', 'gdbg-state', 'gdbg-states', 'gdbg-tasks', 'deliveries', 'workflow-blobs', 'icon-previews',
  'runtime/circuits', 'runtime/gdbg', 'runtime/opencode-codebuddy', 'runtime/locks', 'state', 'components',
  'dispatch-condition', 'artifacts/task_01234567', 'clients/codebuddy', 'clients/codex', 'clients/grok', 'clients/pi',
  'workspace-todos', `todos/${workspaceHash}/daemon`, 'providers',
]
const retiredFiles = ['foreman.db', 'daemon-run.nohup.log', 'runtime/claude-app.json', 'schedules.json']
const retainedState = [
  'active-slot.json', 'slots/current', 'router/current', 'runs/current', 'worktrees/.foreman/1234abcd.json',
  'evidence/ticket/image.png', 'ticket-chats/chat.json', 'ticket-sessions/session.json', 'session/a', 'sessions/a',
  'channels/messages.jsonl', 'bot-agents/current', 'logs/worker.log', 'web-push-keys.json', `todos/${workspaceHash}/0123abcd.json`,
  'routines.json', 'artifacts/channel-attachments/file', 'artifacts/task-not-owned/file',
  'clients/custom/file', 'runtime/custom.json', 'todos/unknown/daemon/note', 'desktop/cache', 'unknown.txt',
]
const retainedConfig = [
  'bots/local-bot/bot.json', 'bark-key', 'cloudflared-token', 'notify-bark.sh', 'config.json.bak-existing',
  'coordinator-rpc.mjs', 'rpc.mjs', 'e2e.sh', 'e2e.sh.old', 'integrate.sh', 'dispatch/note', 'providers/auth.json', 'unknown.txt',
]
const retiredTables = [
  'tasks', 'executions', 'workflows', 'workflow_journal', 'workflow_step_snapshots', 'task_run_attempt_dispatch',
  'task_run_telemetry', 'auxiliary_runs', 'taskgraph_run', 'taskgraph_graph', 'taskgraph_node_state', 'taskgraph_journal',
  'taskgraph_patch', 'stats_day_cache', 'stats_event_projection', 'stats_task_interval', 'stats_dirty_runs',
  'stats_projection_meta', 'daily_turns', 'daily_sessions', 'session_turns', 'session_details', 'sessions',
]
let root: string, state: string, workspace: string, configRoot: string, configPath: string, socket: string
let daemon: RunningWrenyardDaemon | undefined
let config: Record<string, unknown>

function put(path: string, contents = 'fixture') {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'wy-legacy-')))
  state = join(root, 'state')
  workspace = join(root, 'workspace')
  configRoot = join(root, 'config')
  configPath = join(configRoot, 'config.json')
  socket = process.platform === 'win32' ? `\\\\.\\pipe\\wy-${randomUUID()}` : join('/tmp', `wy-${randomUUID()}.sock`)
  for (const path of [state, workspace, configRoot]) mkdirSync(path)
  for (const [name, value] of Object.entries({
    HOME: root, USERPROFILE: root, WRENYARD_STATE_HOME: state, WRENYARD_CONFIG_HOME: configRoot, WRENYARD_CONFIG: configPath,
    WRENYARD_WORKSPACE: undefined, WRENYARD_IPC_PATH: undefined, WRENYARD_WEB_PORT: '0', WRENYARD_WEB_DIR: join(root, 'no-web'),
    PI_CODING_AGENT_DIR: join(root, 'pi'),
  })) vi.stubEnv(name, value)
  config = {
    workspace: { root: workspace }, service: { ipc: { path: socket } },
    models: { default: { model: 'fixture/model' } }, custom: { routing: 'keep', nested: [1, null] },
  }
  put(configPath, JSON.stringify(config))
})

afterEach(async () => {
  try {
    await daemon?.stop()
  } finally {
    daemon = undefined
    vi.unstubAllEnvs()
    if (process.platform !== 'win32') rmSync(socket, { force: true })
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

async function start() {
  daemon = await startWrenyardDaemon(loadWrenyardServiceConfig(configPath), {}, { configPath })
  return daemon
}

async function request<T>(method: string, params = {}): Promise<T> {
  const client = new WrenyardIpcClient({ path: socket })
  try { return await client.request<T>(method, params) } finally { client.close() }
}

function seedState() {
  for (const path of retiredDirectories) put(join(state, path, 'payload'))
  for (const path of retiredFiles) put(join(state, path), path === 'foreman.db' ? '' : 'retired')
  for (const path of retainedState) put(join(state, path), path === 'routines.json' ? JSON.stringify({ version: 1, routines: [] }) : 'preserve')
}

function legacyDb() {
  const db = openDatabase(join(state, 'wrenyard.db'))
  db.pragma('foreign_keys = OFF')
  return db
}

const eventTime = '2026-01-01T00:00:00.000Z'
const eventSchema = '(id INTEGER PRIMARY KEY AUTOINCREMENT, execution_id TEXT REFERENCES executions(id), task_id TEXT REFERENCES tasks(id), seq INTEGER NOT NULL, type TEXT NOT NULL, timestamp TEXT NOT NULL, data TEXT, status TEXT, exit_code INTEGER, is_error INTEGER, created_at TEXT NOT NULL, UNIQUE(execution_id, seq))'
function addEvent(db: SqliteDatabase, table: 'events' | 'foreman_events', id: number, type: string, data: string, executionId: string | null = null) {
  db.prepare(`INSERT INTO ${table} (id, execution_id, seq, type, timestamp, data, created_at) VALUES (?, ?, 0, ?, ?, ?, ?)`).run(id, executionId, type, eventTime, data, eventTime)
}

it('previews and applies the explicit legacy category through the CLI without altering protected entries', async () => {
  await start()
  seedState()
  const original = JSON.stringify({ ...config, ...configFields }, null, 4) + '\n'
  put(configPath, original)
  for (const path of retainedConfig) put(join(configRoot, path), 'user-owned')
  const preview = JSON.parse((await runCli('preview', '--category', 'legacy', '--json')).stdout) as CleanupPreviewResult
  const eligible = preview.candidates.filter(candidate => candidate.eligible)
  expect(eligible.map(item => item.path).sort()).toEqual([...retiredDirectories, ...retiredFiles].map(path => join(state, path)).concat(configPath).sort())
  expect(preview.candidates.find(item => item.path === join(state, 'daemon-run.nohup.log'))).toMatchObject({ logicalBytes: 7, reason: 'legacy daemon log' })
  for (const path of retainedState.map(path => join(state, path)).concat(retainedConfig.map(path => join(configRoot, path)))) {
    expect(preview.candidates.some(item => !item.eligible && (item.path === path || path.startsWith(item.path + '/')))).toBe(true)
  }
  expect(readFileSync(configPath, 'utf8')).toBe(original)
  expect(readdirSync(configRoot).filter(name => name.startsWith('config.json.bak-'))).toEqual(['config.json.bak-existing'])
  for (const item of eligible) expect(existsSync(item.path)).toBe(true)
  expect(await daemon!.db.get('SELECT COUNT(*) AS count FROM storage_cleanup_run')).toEqual({ count: 0 })
  const usage = (await performStorageUsageScan()).categories.find(item => item.id === 'legacy')
  expect(usage?.bytes).toBeGreaterThan(7)
  expect((await request<CleanupPreviewResult>('storage.cleanup.preview')).categories.map(item => item.id)).not.toContain('legacy')
  await expect(runCli('run', '--category', 'legacy')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('--apply') })
  expect(existsSync(join(state, 'pet'))).toBe(true)

  const apply = async () => JSON.parse((await runCli('run', '--apply', '--category', 'legacy', '--json')).stdout) as CleanupRunResult
  const result = await apply()
  expect(result.outcomes.filter(item => item.status === 'removed')).toHaveLength(eligible.length)
  for (const path of [...retiredDirectories, ...retiredFiles]) expect(existsSync(join(state, path))).toBe(false)
  for (const path of retainedState) expect(existsSync(join(state, path))).toBe(true)
  for (const path of retainedConfig) expect(readFileSync(join(configRoot, path), 'utf8')).toBe('user-owned')
  expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual(config)
  const backups = readdirSync(configRoot).filter(name => /^config\.json\.bak-.*-legacy$/u.test(name))
  expect(backups).toHaveLength(1)
  const backup = join(configRoot, backups[0])
  expect(readFileSync(backup, 'utf8')).toBe(original)
  if (process.platform !== 'win32') expect(lstatSync(backup).mode & 0o777).toBe(0o600)
  expect((await apply()).outcomes.every(item => item.status === 'protected')).toBe(true)
  expect(readdirSync(configRoot).filter(name => name.endsWith('-legacy'))).toEqual(backups)
}, 30_000)

it('refuses outward links, unsafe ancestry, config links and changed candidates', async () => {
  await start()
  const outside = join(root, 'outside')
  const external = join(outside, 'feature.json')
  put(external, JSON.stringify(configFields))
  put(join(outside, 'circuits', 'keep'))
  symlinkSync(outside, join(state, 'pet'), 'junction')
  symlinkSync(outside, join(state, 'runtime'), 'junction')
  mkdirSync(join(state, 'components'))
  symlinkSync(external, join(state, 'components', 'link'), 'file')
  put(join(state, 'foreman.db'), 'nonempty')
  rmSync(configPath)
  symlinkSync(external, configPath, 'file')
  const preview = await request<CleanupPreviewResult>('storage.cleanup.preview', { categories: ['legacy'] })
  for (const path of ['pet', 'runtime', 'components']) {
    expect(preview.candidates).toContainEqual(expect.objectContaining({ path: join(state, path), eligible: false, reason: expect.stringContaining('symlink') }))
  }
  expect(preview.candidates).toContainEqual(expect.objectContaining({ path: configPath, eligible: false, reason: expect.stringContaining('symlink') }))
  expect((await request<CleanupRunResult>('storage.cleanup.run', { categories: ['legacy'] })).removedLogicalBytes).toBe(0)
  expect(readFileSync(external, 'utf8')).toBe(JSON.stringify(configFields))
  expect(readFileSync(join(state, 'foreman.db'), 'utf8')).toBe('nonempty')
  expect(readFileSync(join(outside, 'circuits', 'keep'), 'utf8')).toBe('fixture')

  const changed = join(state, 'deliveries')
  put(join(changed, 'owned'))
  const candidate = (await collectLegacyEntries(state)).find(item => item.path === changed)!
  expect(candidate.action).toBe('remove')
  rmSync(changed, { recursive: true })
  symlinkSync(outside, changed, 'junction')
  expect(await applyLegacyEntry(candidate, new Date())).toBeUndefined()
  expect(lstatSync(changed).isSymbolicLink()).toBe(true)
})

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('keeps the original config when creating its backup fails', async () => {
  await start()
  const original = JSON.stringify({ ...config, ...configFields })
  put(configPath, original)
  chmodSync(configRoot, 0o500)
  try {
    const run = await request<CleanupRunResult>('storage.cleanup.run', { categories: ['legacy'] })
    expect(run.outcomes).toContainEqual(expect.objectContaining({ path: configPath, status: 'failed' }))
    expect(readFileSync(configPath, 'utf8')).toBe(original)
    expect(readdirSync(configRoot).some(name => name.startsWith('config.json.bak-'))).toBe(false)
  } finally {
    chmodSync(configRoot, 0o700)
  }
  const retry = await request<CleanupRunResult>('storage.cleanup.run', { categories: ['legacy'] })
  expect(retry.outcomes).toContainEqual(expect.objectContaining({ path: configPath, status: 'removed' }))
  expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual(config)
})

it('removes allowlisted startup state, migrates the old ledger, reclaims its pages and serves activity', async () => {
  seedState()
  put(configPath, JSON.stringify({ ...config, ...configFields }))
  const old = legacyDb()
  try {
    old.pragma('auto_vacuum = INCREMENTAL')
    for (const table of retiredTables) old.prepare(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, payload BLOB)`).run()
    old.prepare("INSERT INTO auxiliary_runs (id, payload) VALUES ('retired', zeroblob(1048576))").run()
    old.prepare('CREATE TABLE custom_table (id TEXT)').run()
    old.prepare(`CREATE TABLE foreman_events ${eventSchema}`).run()
    addEvent(old, 'foreman_events', 4, 'foreman.activity.completed', JSON.stringify({ schema_version: 'foreman.event.v1', source: 'foreman.activity', data: { message: 'Kept history' } }), 'exec_historical')
    addEvent(old, 'foreman_events', 5, 'foreman.taskgraph', '{invalid-json')
    addEvent(old, 'foreman_events', 6, 'message', 'not-json')
  } finally { old.close() }
  const bytesBefore = lstatSync(join(state, 'wrenyard.db')).size
  const key = TicketBoard.run(workspace, false, board => {
    const ticket = board.create({ title: 'Existing activity', type: 'task', status: 'todo' })
    board.move(ticket.key, 'in_progress', 'local')
    recordMerge(board, ticket.key)
    return ticket.key
  })

  const service = await start()
  const tables = (await service.db.query<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table'")).map(row => row.name)
  expect(tables).toEqual(expect.arrayContaining(['events', 'custom_table', 'agent_event', 'pm_tickets', 'storage_cleanup_run']))
  for (const name of [...retiredTables, 'foreman_events']) expect(tables).not.toContain(name)
  expect(await service.db.query('SELECT id, type, data FROM events ORDER BY id')).toEqual([
    { id: 4, type: 'wrenyard.activity.completed', data: JSON.stringify({ schema_version: 'wrenyard.event.v1', source: 'wrenyard.activity', data: { message: 'Kept history' } }) },
    { id: 5, type: 'wrenyard.taskgraph', data: '{invalid-json' },
    { id: 6, type: 'message', data: 'not-json' },
  ])
  expect(await service.db.pragma('foreign_key_check')).toEqual([])
  expect(await service.db.pragma('freelist_count', { simple: true })).toBe(0)
  expect(lstatSync(join(state, 'wrenyard.db')).size).toBeLessThan(bytesBefore)
  expect((await request<EventListResult>('event.list')).events).toMatchObject([
    { id: 4, type: 'wrenyard.activity.completed', execution_id: 'exec_historical', data: { message: 'Kept history' } }, { id: 6, type: 'message' },
  ])
  expect((await request<TicketActivityResult>('ticket.activity')).items).toContainEqual(expect.objectContaining({ ticketKey: key, kind: 'done' }))
  for (const path of [...retiredFiles, ...retiredDirectories]) expect(existsSync(join(state, path))).toBe(false)
  for (const path of retainedState) expect(existsSync(join(state, path))).toBe(true)
  expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({ ...config, ...configFields })
  const log = join(state, 'logs', 'daemon.log')
  expect(readFileSync(log, 'utf8')).toMatch(/info: legacy cleanup summary/)

  await service.stop()
  put(join(state, 'pet', 'added-after-migration'))
  await start()
  expect(existsSync(join(state, 'pet', 'added-after-migration'))).toBe(true)
  expect(readFileSync(log, 'utf8').match(/legacy cleanup summary/gu)).toHaveLength(1)
  expect((await request<EventListResult>('event.list')).events[0]).toMatchObject({ id: 4 })
}, 20_000)

it('merges both event tables without losing colliding rows or changing existing cursors', async () => {
  const old = legacyDb()
  try {
    old.prepare(`CREATE TABLE events ${eventSchema}`).run()
    old.prepare(`CREATE TABLE foreman_events ${eventSchema}`).run()
    addEvent(old, 'events', 2, 'message', '{"message":"Current"}', 'exec_historical')
    addEvent(old, 'foreman_events', 2, 'foreman.event', '{"message":"Collision"}', 'exec_historical')
    addEvent(old, 'events', 3, 'message', '{"message":"Duplicate"}')
    addEvent(old, 'foreman_events', 3, 'message', '{"message":"Duplicate"}')
    addEvent(old, 'foreman_events', 20, 'foreman.event', '{"message":"Old tail"}')
    addEvent(old, 'foreman_events', 40, 'message', '{}')
    old.prepare('DELETE FROM foreman_events WHERE id = 40').run()
  } finally { old.close() }
  await start()
  expect((await request<EventListResult>('event.list')).events).toMatchObject([
    { id: 2, data: { message: 'Current' } }, { id: 3, data: { message: 'Duplicate' } },
    { id: 20, data: { message: 'Old tail' } }, { id: 41, type: 'wrenyard.event', data: { message: 'Collision' } },
  ])
})

it('protects a linked database from the startup ledger migration', async () => {
  const external = join(root, 'existing.db')
  const old = openDatabase(external)
  try {
    old.prepare('CREATE TABLE auxiliary_runs (id TEXT PRIMARY KEY)').run()
    old.prepare("INSERT INTO auxiliary_runs VALUES ('existing')").run()
  } finally { old.close() }
  const path = join(state, 'wrenyard.db')
  symlinkSync(external, path, 'file')
  const service = await start()
  expect(await request('health.ping')).toMatchObject({ ok: true })
  expect(await service.db.query('SELECT id FROM auxiliary_runs')).toEqual([{ id: 'existing' }])
  expect(lstatSync(path).isSymbolicLink()).toBe(true)
  expect(readFileSync(join(state, 'logs', 'daemon.log'), 'utf8')).toMatch(/warn: legacy cleanup summary.*protected/)
})

it('continues startup after a ledger migration failure and retries the rolled-back changes on the next boot', async () => {
  const old = legacyDb()
  try {
    old.prepare('CREATE VIEW tasks AS SELECT 1 AS id').run()
    old.prepare('CREATE TABLE auxiliary_runs (id TEXT)').run()
    old.prepare(`CREATE TABLE foreman_events ${eventSchema}`).run()
    addEvent(old, 'foreman_events', 7, 'foreman.event', '{}')
  } finally { old.close() }
  const service = await start()
  expect(await request('health.ping')).toMatchObject({ ok: true })
  expect(await service.db.get('SELECT type FROM foreman_events')).toEqual({ type: 'foreman.event' })
  expect(await service.db.query('SELECT id FROM auxiliary_runs')).toEqual([])
  expect(readFileSync(join(state, 'logs', 'daemon.log'), 'utf8')).toMatch(/warn: legacy cleanup summary.*ledger migration/)
  await service.db.run('DROP VIEW tasks')
  await service.stop()
  await start()
  expect((await request<EventListResult>('event.list')).events).toMatchObject([{ id: 7, type: 'wrenyard.event' }])
})
