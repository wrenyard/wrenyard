import { recordMerge } from '../../../tests/spec/_ticket-delivery.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { createAgentToolRunner, type AgentToolContext } from '../lib/daemon/services/bot-agents/tools.mts'

function reader(workspaceRoot: string, invoke = vi.fn()) {
  const run = createAgentToolRunner({ rpc: { invoke } })
  const context = { workspaceRoot, currentProjectScope: async () => '*' } as AgentToolContext
  return async (name: string, args: object = {}) => {
    const outcome = await run({ name, arguments: JSON.stringify(args) }, context)
    if (typeof outcome.result !== 'string') throw new Error(`Expected a text result for ${name}`)
    expect(outcome.status, outcome.result.slice(0, 200)).toBe('done')
    expect(Buffer.byteLength(outcome.result)).toBeLessThanOrEqual(14 * 1024)
    return JSON.parse(outcome.result)
  }
}

it('rolls up the visible board before filtering, folding and paging, without fetching individual tickets', async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'bot-summary-'))
  vi.stubEnv('WRENYARD_STATE_HOME', root)
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }) })
  const { story, task, done, backlog } = TicketBoard.run(root, false, board => {
    const project = 'reports/export'
    const story = board.create({ title: 'Export', project, type: 'story', story_fields: { user_value: 'Save reports',
      acceptance_criteria: [{ given: 'Report', when: 'Export', then: 'A file downloads' }] } }).key
    board.move(story, 'in_progress', 'local')
    const task = board.create({ title: 'CSV', project, parent: story }).key
    board.create({ title: 'Headers', type: 'subtask', project, parent: task })
    const done = board.create({ title: 'PDF', project, parent: story }).key
    board.move(done, 'in_progress', 'local')
    recordMerge(board, done)
    const backlog = board.create({ title: 'Next release', type: 'story', project, parent: story }).key
    for (let i = 0; i < 65; i++) board.create({ title: `Report ${i}`, project: 'other', description: 'Large body'.repeat(1000) })
    return { story, task, done, backlog }
  })
  const invoke = vi.fn()
  const read = reader(root, invoke)
  const scope = 'workspace'
  const counts = { progress: { completed: 1, total: 3 }, ac_summary: { pending: 1, passed: 0, failed: 0, skipped: 0, total: 1 }, open_descendant_count: 3 }
  const folded = await read('ticket_tree', { scope, rootProject: 'reports', maxDepth: 0 })
  expect(folded).toMatchObject({ total: 3, truncated: true, hint: expect.stringContaining('rootKey'),
    roots: [{ key: story, ...counts, children: [], collapsedCount: 2 }] })
  expect(await read('ticket_tree', { scope, rootKey: task })).toMatchObject({ total: 2, truncated: false,
    roots: [{ key: task, children: [{ type: 'subtask' }] }] })
  expect(await read('ticket_tree', { scope, project: 'reports/export', status: ['done', 'backlog'] })).toMatchObject({ total: 2, roots: [{ key: done }, { key: backlog }] })
  expect(await read('ticket_tree', { scope, type: ['story'] })).toMatchObject({ total: 1, roots: [{ key: story, ...counts }] })
  expect(await read('ticket_tree', { scope, rootKey: story, limit: 1 })).toMatchObject({ truncated: true, nextOffset: 1, total: 3, roots: [{ collapsedCount: 2 }] })
  expect(await read('ticket_tree', { scope })).toMatchObject({ total: 68, truncated: true, hasMore: true })
  const first = await read('ticket_list', { scope })
  expect(first).toMatchObject({ total: 70, hasMore: true, truncated: true, nextOffset: first.rows.length })
  expect(first.rows).toContainEqual(expect.objectContaining({ key: story, ...counts }))
  expect(first.rows.length).toBeLessThanOrEqual(50)
  for (const row of first.rows) for (const field of ['description', 'history', 'comments', 'sessions', 'meta', 'story_fields']) expect(row).not.toHaveProperty(field)
  const second = await read('ticket_list', { scope, offset: first.nextOffset })
  expect(second.hasMore).toBe(false)
  expect(new Set([...first.rows, ...second.rows].map(row => row.key)).size).toBe(70)
  expect(await read('ticket_list', { scope, type: ['story'], status: ['in_progress'] })).toMatchObject({ rows: [{ ...counts }], total: 1 })
  expect(invoke).not.toHaveBeenCalled()
})

it('shows current state and recent comments, with opt-in sections and no duplicate get', async () => {
  const key = 'EX-1'
  const ticket = { key, title: 'Export', status: 'blocked', blocked_reason: 'Needs input', description: 'Details'.repeat(10000),
    children: [{ key: 'EX-2', title: 'Report', meta: { heavy: true } }], history: [{ summary: 'Earlier' }], sessions: [{ status: 'completed' }],
    comments: [1, 2, 3, 4].map(id => ({ id, body: `Comment ${id}` })), meta: { attempts: 1 }, run_state: { phase: 'idle' },
    spec_summary: { passed: 2, total: 2 }, ac: [{ status: 'failed' }, { status: 'skipped' }] }
  const invoke = vi.fn().mockResolvedValue(ticket)
  const read = reader('', invoke)
  const core = await read('ticket_show', { key })
  expect(invoke).toHaveBeenCalledTimes(1)
  expect(core).toMatchObject({ key, blocked_reason: 'Needs input', run_state: ticket.run_state, comments: ticket.comments.slice(-3),
    children: [{ key: 'EX-2' }], spec_summary: ticket.spec_summary, ac_summary: { failed: 1, skipped: 1, total: 2 }, truncated: true })
  for (const field of ['history', 'sessions', 'meta']) expect(core).not.toHaveProperty(field)
  expect(core.children[0]).not.toHaveProperty('meta')
  const include = ['history', 'comments', 'sessions', 'meta']
  expect(await read('ticket_show', { key, include })).toMatchObject({ history: ticket.history, comments: ticket.comments, sessions: ticket.sessions, meta: ticket.meta })
  expect(invoke).toHaveBeenLastCalledWith('ticket.get', { key }, expect.anything())
})

it('bounds chat, changes, projects and a single oversized patch, with usable continuation arguments', async () => {
  const key = 'EX-1'
  const files = Array.from({ length: 120 }, (_, i) => ({ path: `src/${i}.ts` }))
  const patch = '中文🙂\n"'.repeat(8000)
  const invoke = vi.fn(async (method: string) => {
    if (method === 'ticket.get') return { key }
    if (method === 'ticket.chat.list') return { messages: files.slice(0, 10).map(({ path }) => ({ id: path, text: '文'.repeat(1500) })), hasMore: false }
    if (method === 'ticket.changes') return { files, commits: [{ sha: 'abc', changedFiles: files }] }
    if (method === 'ticket.diff') return { files: [{ path: 'one', patch }], omittedFiles: 0 }
    if (method === 'project.list') return files.map(({ path }) => ({ name: path, delivery: { checks: [patch] } }))
    throw new Error(method)
  })
  const read = reader('', invoke)
  const chat = await read('ticket_chat_read', { key })
  expect(chat).toMatchObject({ truncated: true, hasMore: true, before: chat.messages[0].id })
  expect(chat.messages.at(-1).id).toBe('src/9.ts')
  expect(invoke).toHaveBeenLastCalledWith('ticket.chat.list', { key, limit: 10 }, expect.anything())
  const changes = await read('ticket_changes', { key })
  expect(changes.files).toHaveLength(20)
  expect(changes.commits).toEqual([{ sha: 'abc' }])
  expect(await read('project_list')).toMatchObject({ total: 120, truncated: true, nextOffset: 50 })
  let part = await read('ticket_diff', { key })
  expect(part).toMatchObject({ truncated: true, hint: expect.stringContaining('resultCursor') })
  let text = part.chunk
  while (part.truncated) {
    part = await read('ticket_diff', { key, resultCursor: part.nextCursor })
    text += part.chunk
  }
  expect(JSON.parse(text).files[0].patch).toBe(patch)
})
