import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { resolveWrenyardRouterDir, resolveWrenyardTodosDir, workspaceHash } from '@wrenyard/paths'
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite.ts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { runManagedCleanup } from '../lib/core/storage/cleanup.mts'
import { closeDb, initDb } from '../lib/db/connection.mts'

const day = 86_400_000
const now = new Date('2026-12-02T12:00:00Z')
const todoId = '0123abcd'
let root: string, stateRoot: string, workspaceRoot: string, slots: string, todos: string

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

// GC_1c keeps real Git worktrees and runs Git in child processes; the other items are in evidence-cleanup.spec.ts.
defineSpecSuite({ name: 'evidence_7d_retention_and_gc', requireItemIds: true, features: [
  // Source: seven-day managed storage retention acceptance criteria.
  feature('Periodic retention', [rule('GC_1', 'Scheduled and manual cleanup use the same storage policy', [
    example('GC_1c', 'In-progress, review and blocked tickets retain their records and real Git worktrees'),
  ])]),
] }, { verify_GC_1c })

function age(path: string, days: number) {
  const time = new Date(now.getTime() - days * day)
  utimesSync(path, time, time)
}

function ticketFile(key: string) { return join(workspaceRoot, 'tickets', `${key}.json`) }
function stateOptions() { return { now, stateRoot, workspaceRoot } }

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

async function verify_GC_1c() {
  const checkout = join(root, 'checkout')
  execFileSync('git', ['init', '-q', '-b', 'main', checkout])
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', 'chore: initialize fixture'], { cwd: checkout })
  put(join(workspaceRoot, 'projects', 'app', 'app.fmproj'), JSON.stringify({ name: 'app', description: 'App', hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
  const projectManager = new ProjectManager({ workspaceRoot, stateRoot })
  const keep = [botRecord(10)]
  for (const [index, status] of ['in_progress', 'in_review', 'blocked'].entries()) {
    const key = `GC-${index + 1}`
    const id = String(index + 1).padStart(8, '0')
    const worktree = await projectManager.createWorktree('app', undefined, { id })
    age(join(worktree.path, '.git'), 10)
    age(worktree.path, 10)
    const dir = evidence(key, id, status)
    touchEvidence(dir, 10 * day)
    const { chat, chatDir, session } = ticketRecords(key, 10)
    put(ticketFile(key), JSON.stringify({ key, status, project: 'app', meta: { worktree_id: id, todo_id: id } }))
    keep.push(worktree.path, dir, chat, chatDir, session, botRecord(10, { ticketKeys: [key] }), botRecord(10, { reviewerKey: key }))
  }
  const running = ticketRecords('GC-4', 10)
  put(ticketFile('GC-4'), JSON.stringify({ key: 'GC-4', status: 'done', sessions: [{ sessionId: running.sessionId, status: 'running' }] }))
  keep.push(running.chat, running.chatDir, running.session)
  const leased = ticketRecords('GC-5', 10)
  put(ticketFile('GC-5'), JSON.stringify({ key: 'GC-5', status: 'done', meta: { todo_id: todoId } }))
  put(join(slots, `${todoId}.json`), JSON.stringify({ todo_id: todoId, ticket_key: 'GC-5' }))
  keep.push(leased.chat, leased.chatDir, leased.session)
  const standalone = botRecord(10, { ticketKeys: [] })
  const result = await runManagedCleanup({ ...stateOptions(), projectManager })
  expect(result.outcomes.filter(o => o.status === 'removed').map(o => o.path)).toEqual([standalone])
  expect(existsSync(standalone)).toBe(false)
  const protectedPaths = result.outcomes.filter(o => o.status === 'protected').map(o => o.path)
  expect(protectedPaths).toEqual(expect.arrayContaining(keep))
  for (const path of keep) expect(existsSync(path)).toBe(true)
}
