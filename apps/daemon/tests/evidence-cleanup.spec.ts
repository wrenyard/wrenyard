import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resolveWrenyardRouterDir, resolveWrenyardTodosDir, workspaceHash } from '@wrenyard/paths'
import type { CleanupPreviewResult } from '@wrenyard/protocol/storage'
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite.ts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { drainManagedCleanup, previewManagedCleanup, runManagedCleanup, scheduleManagedCleanup } from '../lib/core/storage/cleanup.mts'
import { closeDb, getDb, initDb } from '../lib/db/connection.mts'
import { registerStorageHandlers } from '../lib/server/handlers/storage.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const day = 86_400_000
const now = new Date('2026-12-02T12:00:00Z')
const todoId = '0123abcd'
let root: string, stateRoot: string, workspaceRoot: string, slots: string, todos: string
const options = () => ({ now, stateRoot, workspaceRoot, categories: ['evidence' as const] })

function put(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function evidence(key: string, id = todoId, status = 'done', todoStatus = 'done') {
  const dir = join(stateRoot, 'evidence', key, id)
  put(join(workspaceRoot, 'tickets', `${key}.json`), JSON.stringify({ key, status }))
  put(join(todos, `${id}.json`), JSON.stringify({ id, ticket_key: key, status: todoStatus }))
  put(join(dir, 'capture.png'), 'evidence')
  touchEvidence(dir, 8 * day)
  return dir
}

function touchEvidence(dir: string, age: number) {
  const time = new Date(now.getTime() - age)
  utimesSync(join(dir, 'capture.png'), time, time)
  utimesSync(dir, time, time)
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'evidence-gc-')))
  workspaceRoot = join(root, 'workspace')
  stateRoot = join(root, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  const env = { WRENYARD_STATE_HOME: stateRoot }
  slots = join(resolveWrenyardRouterDir(workspaceRoot, env), 'slots')
  todos = resolveWrenyardTodosDir(workspaceRoot, env)
  await initDb(join(stateRoot, 'wrenyard.db'))
})
afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  await closeDb()
  rmSync(root, { recursive: true, force: true })
})

// GC_1c keeps real Git worktrees and runs Git in child processes: see evidence-cleanup.e2e.ts.
defineSpecSuite({ name: 'evidence_7d_retention_and_gc', requireItemIds: true, features: [
  feature('Acceptance evidence retention', [rule('EVD_1', 'Only expired evidence of a completed, unleased dispatch is collectible', [
    example('EVD_1a', 'Preview and run enforce the seven-day floor on the newest evidence'),
    example('EVD_1b', 'Unfinished tickets, active slots and unverifiable owners retain evidence'),
    example('EVD_1c', 'Symlinks cannot redirect cleanup outside its owned directory'),
  ])]),
  // Source: seven-day managed storage retention acceptance criteria.
  feature('Periodic retention', [rule('GC_1', 'Scheduled and manual cleanup use the same storage policy', [
    example('GC_1a', 'A six-hour timer processes every category in order even when a category fails'),
    example('GC_1b', 'Expired ticket and Bot run records are removed while recent and long-lived data survives'),
    example('GC_1d', 'The IPC preview reports reclaimable bytes by category and leaves state untouched'),
  ])]),
] }, { verify_EVD_1a, verify_EVD_1b, verify_EVD_1c, verify_GC_1a, verify_GC_1b, verify_GC_1d })

async function verify_EVD_1a() {
  const old = evidence('GC-1')
  const boundary = evidence('GC-2', '00000002')
  touchEvidence(boundary, 7 * day)
  const fresh = evidence('GC-3', '00000003')
  const recent = new Date(now.getTime() - 7 * day + 1000)
  utimesSync(join(fresh, 'capture.png'), recent, recent)
  const preview = await previewManagedCleanup(options())
  expect(preview.policy.categories).toMatchObject([{ id: 'evidence', retentionDays: 7, minimumRetentionDays: 7 }])
  expect(preview.candidates.filter(c => c.eligible).map(c => c.path).sort()).toEqual([old, boundary].sort())
  expect(existsSync(old)).toBe(true)
  const result = await runManagedCleanup(options())
  expect(result.outcomes.filter(c => c.status === 'removed').map(c => c.path).sort()).toEqual([old, boundary].sort())
  expect(existsSync(old)).toBe(false)
  expect(existsSync(boundary)).toBe(false)
  expect(existsSync(dirname(old))).toBe(true)
  expect(readFileSync(join(fresh, 'capture.png'), 'utf8')).toBe('evidence')
  expect((await runManagedCleanup(options())).removedLogicalBytes).toBe(0)
}

async function verify_EVD_1b() {
  const statuses = ['in_progress', 'in_review', 'blocked', 'todo', 'backlog']
  const protectedDirs = statuses.map((status, i) => evidence(`GC-${i + 1}`, String(i).padStart(8, '0'), status))
  protectedDirs.push(evidence('GC-6', todoId))
  put(join(slots, `${todoId}.json`), JSON.stringify({ todo_id: todoId, ticket_key: 'GC-6' }))
  protectedDirs.push(evidence('GC-7', '00000007', 'done', 'verifying'))
  protectedDirs.push(evidence('GC-8', '00000008'))
  rmSync(join(workspaceRoot, 'tickets', 'GC-8.json'))
  protectedDirs.push(evidence('GC-9', '00000009'))
  put(join(todos, '00000009.json'), '{')
  protectedDirs.push(evidence('GC-10', '0000000a'))
  put(join(todos, '0000000a.json'), JSON.stringify({ id: '0000000a', ticket_key: 'GC-9', status: 'done' }))
  protectedDirs.push(evidence('GC-11', '0000000b'))
  const other = resolveWrenyardRouterDir(join(root, 'other-workspace'), { WRENYARD_STATE_HOME: stateRoot })
  put(join(other, 'slots', '0000000b.json'), JSON.stringify({ todo_id: '0000000b', ticket_key: 'GC-11' }))
  const result = await runManagedCleanup(options())
  expect(result.outcomes.filter(c => c.status === 'protected').map(c => c.path).sort()).toEqual(protectedDirs.sort())
  for (const dir of protectedDirs) expect(existsSync(join(dir, 'capture.png'))).toBe(true)
}

async function verify_EVD_1c() {
  const dir = evidence('GC-1')
  const keyDir = dirname(dir)
  const evidenceRoot = dirname(keyDir)
  const external = join(root, 'external')
  // Exercise symlinks at each deletion-path depth with otherwise eligible evidence.
  for (const target of [dir, keyDir, evidenceRoot]) {
    renameSync(target, external)
    symlinkSync(external, target, 'junction')
    const result = await runManagedCleanup(options())
    expect(result.outcomes).toMatchObject([{ path: target, status: 'protected' }])
    expect(readFileSync(join(dir, 'capture.png'), 'utf8')).toBe('evidence')
    rmSync(target)
    renameSync(external, target)
  }
  // A dangling lease symlink must not be mistaken for an absent lease.
  mkdirSync(slots, { recursive: true })
  symlinkSync(external, join(slots, `${todoId}.json`), 'file')
  expect((await runManagedCleanup(options())).outcomes).toMatchObject([{ path: dir, status: 'protected' }])
  expect(existsSync(dir)).toBe(true)
}

function age(path: string, days: number) {
  const time = new Date(now.getTime() - days * day)
  utimesSync(path, time, time)
}

it('collects only expired thumbnail variants under the evidence policy', async () => {
  const dir = join(stateRoot, 'thumbs')
  const digest = 'a'.repeat(64)
  const expired = join(dir, `${digest}-320.webp`)
  const fresh = join(dir, `${digest}-1080.webp`)
  const unknown = join(dir, `${digest}-640.webp`)
  for (const file of [expired, fresh, unknown]) put(file, 'cached')
  age(expired, 8)
  age(unknown, 8)
  age(fresh, 1)
  const preview = await previewManagedCleanup(options())
  expect(preview.candidates.filter(item => item.eligible)).toMatchObject([{ path: expired, logicalBytes: 6 }])
  await runManagedCleanup(options())
  expect(existsSync(expired)).toBe(false)
  expect(existsSync(fresh)).toBe(true)
  expect(existsSync(unknown)).toBe(true)
})

function ticketFile(key: string) { return join(workspaceRoot, 'tickets', `${key}.json`) }
function stateOptions() { return { now, stateRoot, workspaceRoot } }

it('direct storage cleanup reclaims orphaned Worker temporary directories safely', async () => {
  const orphan = join(stateRoot, 'worker-tmp', '11111111')
  const metadataHeld = join(stateRoot, 'worker-tmp', '22222222')
  const pathHeld = join(stateRoot, 'worker-tmp', '33333333')
  const ticketHeld = join(stateRoot, 'worker-tmp', '44444444')
  for (const path of [orphan, metadataHeld, pathHeld, ticketHeld]) mkdirSync(join(path, 'profile'), { recursive: true })
  put(join(stateRoot, 'worktrees', WORKTREE_METADATA_DIR, '22222222.json'), JSON.stringify({ id: '22222222', project: 'app', path: join(stateRoot, 'worktrees', '22222222') }))
  mkdirSync(join(stateRoot, 'worktrees', '33333333'), { recursive: true })
  const key = TicketBoard.run(workspaceRoot, false, board => board.create({ title: 'Keep the ticket temp', project: 'app' }).key)
  TicketBoard.run(workspaceRoot, false, board => board.claim(key, { todo_id: '44444444', worktree_id: '44444444', branch: 'wrenyard/44444444' }))

  await runManagedCleanup({ ...stateOptions(), categories: ['logs'] })

  expect(existsSync(orphan)).toBe(false)
  expect(existsSync(metadataHeld)).toBe(true)
  expect(existsSync(pathHeld)).toBe(true)
  expect(existsSync(ticketHeld)).toBe(true)
})

function ticketRecords(key: string, days: number, writeChat = true) {
  const hash = workspaceHash(workspaceRoot)
  const chat = join(stateRoot, 'ticket-chats', hash, `${key}.jsonl`)
  const chatDir = join(stateRoot, 'ticket-chats', hash, key)
  const chatEvents = join(chatDir, 'pi', 'session.jsonl')
  const sessionRoot = join(stateRoot, 'ticket-sessions', hash)
  const sessionId = randomUUID()
  const id = createHash('sha256').update(JSON.stringify([sessionRoot, key, sessionId])).digest('hex')
  const session = join(sessionRoot, key, id)
  const events = join(session, 'events.jsonl')
  if (writeChat) {
    const text = JSON.stringify({ id: randomUUID(), role: 'user', text: 'Discuss the change', createdAt: now.toISOString() }) + '\n'
    put(chat, text)
    put(chatEvents, text)
    for (const path of [chat, chatEvents, dirname(chatEvents), chatDir]) age(path, days)
  }
  put(events, JSON.stringify({ type: 'session', id: sessionId }) + '\n')
  age(events, days)
  age(session, days)
  return { chat, chatDir, session, sessionId }
}

it('collects expired chats and sessions of done and cancelled tickets despite leftover Bot state', async () => {
  const expired: string[] = [], keep: string[] = []
  for (const [index, status] of ['done', 'cancelled', 'todo', 'in_progress'].entries()) {
    const key = `GC-${index + 1}`
    put(ticketFile(key), JSON.stringify({ key, status }))
    const { chat, chatDir, session } = ticketRecords(key, 8)
    for (const name of ['bot.json', 'triggers.jsonl']) {
      const marker = join(chatDir, name)
      put(marker, '{}\n')
      age(marker, 8)
    }
    age(chatDir, 8)
    if (status === 'done' || status === 'cancelled') expired.push(chat, chatDir, session)
    else keep.push(chat, chatDir)
  }
  put(ticketFile('GC-5'), JSON.stringify({ key: 'GC-5', status: 'cancelled' }))
  const recent = ticketRecords('GC-5', 3)
  keep.push(recent.chat, recent.chatDir, recent.session)
  const result = await runManagedCleanup({ ...stateOptions(), categories: ['ticket-chats', 'ticket-sessions'] })
  for (const path of expired) {
    expect(result.outcomes).toContainEqual(expect.objectContaining({ path, status: 'removed' }))
    expect(existsSync(path)).toBe(false)
  }
  for (const path of keep) expect(existsSync(path)).toBe(true)
})

function botRoot() { return join(stateRoot, 'bot-agents', createHash('sha256').update(workspaceRoot).digest('hex')) }

function botRecord(days: number, layout: { reviewerKey?: string; ticketKeys?: string[]; unfinished?: boolean; role?: string } = {}) {
  const id = randomUUID()
  const dir = layout.reviewerKey ? join(botRoot(), 'reviewer', layout.reviewerKey, id) : join(botRoot(), 'runs', id)
  const events = join(dir, 'events.jsonl')
  put(events, JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: 'Report' } }) + '\n')
  if (!layout.unfinished) {
    const result = join(dir, 'result.json')
    put(result, JSON.stringify({ run_id: id, role: layout.reviewerKey ? 'reviewer' : layout.role ?? 'bots', exit_code: 0, finished_at: new Date(now.getTime() - days * day).toISOString(), ticket_keys: layout.ticketKeys }))
    age(result, days)
  }
  age(events, days)
  age(dir, days)
  return dir
}

function addEvent(seq: number, days: number, data: string) {
  const date = new Date(now.getTime() - days * day).toISOString()
  return getDb().run('INSERT INTO events (seq, type, timestamp, created_at, data) VALUES (?, ?, ?, ?, ?)', seq, 'message', date, date, data)
}

async function verify_GC_1a() {
  const old = evidence('GC-1')
  const ticket = ticketRecords('GC-1', 8)
  const bot = botRecord(8, { ticketKeys: [] })
  const logs = join(stateRoot, 'logs', 'closed', 'old')
  const finishedAt = new Date(now.getTime() - 8 * day).toISOString()
  put(join(logs, '.wrenyard-artifact.json'), JSON.stringify({ version: 1, kind: 'log', producer: 'wrenyard', state: 'done', created_at: finishedAt, finished_at: finishedAt, closed: true }))
  const client = join(stateRoot, 'clients', 'pi', 'runs', 'finished')
  put(join(client, '.wrenyard-run.json'), JSON.stringify({ version: 1, client_family: 'pi', run_id: 'finished', state: 'done', created_at: finishedAt, finished_at: finishedAt }))
  // An invalid category root must not stop the remaining scheduled runs.
  put(join(stateRoot, 'artifacts'), 'invalid directory')
  put(join(stateRoot, 'gdbg-old', 'log'), 'debug output')
  put(join(stateRoot, 'worktrees', WORKTREE_METADATA_DIR, `${todoId}.json`), '{}')
  put(join(stateRoot, 'sessions', 'durable', 'files', 'input.txt'), 'attachment')
  // A fresh attachment of a typed ticket is inventoried and retained.
  put(ticketFile('GC-1'), JSON.stringify({ key: 'GC-1', type: 'task', status: 'done' }))
  const attachment = join(stateRoot, 'attachments', workspaceHash(workspaceRoot), 'GC-1', 'capture.png')
  put(attachment, 'attachment')
  await addEvent(1, 35, JSON.stringify({ message: 'old event' }))
  const recentPayload = JSON.stringify({ message: 'recent event' })
  await addEvent(2, 20, recentPayload)

  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(now)
  const errors: string[] = []
  const timer = scheduleManagedCleanup(() => workspaceRoot, category => { errors.push(category) })
  try {
    vi.advanceTimersByTime(6 * 60 * 60_000 - 1)
    expect(await getDb().query('SELECT id FROM storage_cleanup_run')).toEqual([])
    vi.advanceTimersByTime(1)
    expect(await drainManagedCleanup(10_000)).toBe(true)
  } finally {
    clearInterval(timer)
  }
  const runs = await getDb().query<{ trigger: string; record_json: string }>('SELECT trigger, record_json FROM storage_cleanup_run ORDER BY id')
  expect(runs.map(run => ({ trigger: run.trigger, category: JSON.parse(run.record_json).outcomes[0]?.category }))).toEqual([
    'logs', 'evidence', 'attachments', 'worktrees', 'debug', 'clients', 'database', 'ticket-chats', 'ticket-sessions', 'bot-agents', 'sessions',
  ].map(category => ({ trigger: 'scheduled', category })))
  expect(errors).toEqual(['artifacts'])
  for (const path of [old, ticket.chat, ticket.chatDir, ticket.session, bot, logs, client]) expect(existsSync(path)).toBe(false)
  expect(existsSync(attachment)).toBe(true)
  expect(await getDb().query('SELECT data FROM events ORDER BY seq')).toEqual([
    { data: JSON.stringify({ schema_version: 'wrenyard.event.v1', retention: 'compacted' }) }, { data: recentPayload },
  ])
}

async function verify_GC_1b() {
  put(ticketFile('GC-1'), JSON.stringify({ key: 'GC-1', status: 'done' }))
  put(ticketFile('GC-2'), JSON.stringify({ key: 'GC-2', status: 'done' }))
  put(ticketFile('GC-3'), JSON.stringify({ key: 'GC-3', status: 'done' }))
  const { sessionId: _oldId, ...old } = ticketRecords('GC-1', 8)
  const { sessionId: _recentId, ...recent } = ticketRecords('GC-2', 3)
  const { sessionId: _boundaryId, ...boundary } = ticketRecords('GC-3', 7)
  const sameTicketRecent = ticketRecords('GC-1', 3, false).session
  // Bot runs recorded before the model slots merged name the Bot they served.
  const expired = [...Object.values(old), botRecord(8, { reviewerKey: 'GC-1' }), botRecord(8, { ticketKeys: [], role: 'channelBot' }),
    botRecord(8, { role: 'ticketBot' }), botRecord(8)]
  const keep = [...Object.values(recent), ...Object.values(boundary), sameTicketRecent, botRecord(3, { reviewerKey: 'GC-1' }),
    botRecord(3, { ticketKeys: ['GC-1'] }), botRecord(10, { unfinished: true })]
  const pending = randomUUID()
  const privatePi = join(botRoot(), 'pi', 'bot', 'dm', 'main')
  const oldWake = join(privatePi, randomUUID())
  const pendingWake = join(privatePi, pending)
  for (const path of [oldWake, pendingWake]) {
    const transcript = join(path, 'session.jsonl')
    put(transcript, '{"type":"session"}\n')
    age(transcript, 8)
    age(path, 8)
  }
  const oldLegacy = join(botRoot(), 'pi', 'other', 'dm', 'main', 'session.jsonl')
  put(oldLegacy, '{"type":"session"}\n')
  age(oldLegacy, 8)
  expired.push(oldWake, oldLegacy)
  keep.push(pendingWake)
  const kernel = join(botRoot(), 'kernel.json')
  put(kernel, JSON.stringify({ version: 1, bots: { bot: { queue: [{ id: pending, inflight: { run_id: pending } }] } } }))
  keep.push(kernel)
  for (const path of [join(botRoot(), 'session', workspaceHash(workspaceRoot), 'sessions', 'bot.jsonl'), join(privatePi, 'session.jsonl'),
    join(stateRoot, 'sessions', 'general', 'files', 'attachment.txt'), join(stateRoot, 'session', workspaceHash(workspaceRoot), 'sessions', 'general.jsonl')]) {
    put(path, 'durable state')
    age(path, 30)
    keep.push(path)
  }
  // An old record symlink must never redirect deletion to a long-lived session.
  const symlink = join(dirname(old.session), 'a'.repeat(64))
  symlinkSync(dirname(keep.at(-1)!), symlink, 'junction')
  keep.push(symlink)
  const result = await runManagedCleanup(stateOptions())
  expect(result.outcomes.filter(o => o.status === 'removed').map(o => o.path).sort()).toEqual(expired.sort())
  for (const path of expired) expect(existsSync(path)).toBe(false)
  for (const path of keep) expect(existsSync(path)).toBe(true)
  expect(readFileSync(ticketFile('GC-1'), 'utf8')).toBe(JSON.stringify({ key: 'GC-1', status: 'done' }))
}

async function verify_GC_1d() {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  const evidencePath = evidence('GC-1')
  const { chat, chatDir, session } = ticketRecords('GC-1', 8)
  const bot = botRecord(8, { ticketKeys: ['GC-1'] })
  const event = JSON.stringify({ body: '回收预览'.repeat(64) })
  await addEvent(1, 32, event)
  await addEvent(2, 8, JSON.stringify({ body: 'recent event' }))
  const files = readdirSync(stateRoot, { recursive: true }).sort()
  const fileContents = readFileSync(ticketFile('GC-1'), 'utf8')
  const rpc = new RpcRouter()
  registerStorageHandlers(rpc, () => workspaceRoot)
  await expect(rpc.invoke('storage.cleanup.preview', { categories: ['ticket-records'] }, { transport: 'ipc' })).rejects.toThrow()
  const preview = await rpc.invoke('storage.cleanup.preview', {}, { transport: 'ipc' }) as CleanupPreviewResult
  expect(preview.categories).toHaveLength(12)
  expect(preview.policy.categories.find(c => c.id === 'database')).toMatchObject({ retentionDays: 31 })
  expect(preview.candidates.filter(c => c.eligible && c.category !== 'database').map(c => c.path).sort()).toEqual([evidencePath, chat, chatDir, session, bot].sort())
  for (const category of ['evidence', 'ticket-chats', 'ticket-sessions', 'bot-agents']) {
    const summary = preview.categories.find(item => item.id === category)
    const bytes = preview.candidates.filter(c => c.category === category && c.eligible).reduce((sum, c) => sum + c.logicalBytes, 0)
    expect(bytes).toBeGreaterThan(0)
    expect(summary?.eligibleBytes).toBe(bytes)
  }
  const compacted = JSON.stringify({ schema_version: 'wrenyard.event.v1', retention: 'compacted' })
  expect(preview.categories.find(c => c.id === 'database')?.eligibleBytes).toBe(Buffer.byteLength(event) - Buffer.byteLength(compacted))
  expect(readdirSync(stateRoot, { recursive: true }).sort()).toEqual(files)
  expect(readFileSync(ticketFile('GC-1'), 'utf8')).toBe(fileContents)
  expect(await getDb().query('SELECT id FROM storage_cleanup_run')).toEqual([])
  expect(await getDb().get('SELECT data FROM events ORDER BY seq LIMIT 1')).toEqual({ data: event })
}
