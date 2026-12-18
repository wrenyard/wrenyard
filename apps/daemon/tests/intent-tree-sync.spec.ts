import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { RouterStateStore } from '../lib/core/router/state-store.mts'
import { renderTerminalPng } from '../lib/core/router/acceptance.mts'
import { TicketDelivery } from '../lib/core/ticket/delivery.mts'
import { intentHash } from '../lib/core/ticket/intent-tree.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { openPlanner } from './planner-fixture.ts'
import { prepareSyncFiles } from '../lib/core/ticket/sync-plan.mts'
import { prepareTicketUpload } from '../lib/core/ticket/attachments.mts'
import type { SyncWorkInput, SpecTestStatus } from '../lib/core/ticket/types.mts'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), '.intent-'))
  vi.stubEnv('WRENYARD_STATE_HOME', dir)
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }) })
const run = <T,>(action: (board: TicketBoard) => T) => TicketBoard.run(dir, false, action)
function story(status?: SpecTestStatus, parent?: string, labels: string[] = []) {
  return run(b => b.create({ type: 'story', title: 'Export report', project: 'reports', status: 'todo', parent, labels,
    description: 'Users export the report.\n\nAcceptance criteria: a CSV file downloads.',
    spec_tests: status ? [{ feature: 'Export', rule: 'format', example: 'CSV', kind: 'example', status }] : [] })).key
}
function review(key: string) {
  run(b => b.move(key, 'in_progress', 'worker'))
  run(b => b.move(key, 'in_review', 'worker'))
}
function node(key: string) {
  return run(b => b.tree().roots.flatMap(root => [root, ...root.children]).find(node => node.key === key)!)
}
async function image(key: string) {
  const folder = join(dir, 'evidence', key)
  mkdirSync(folder, { recursive: true })
  const path = join(folder, 'result.png')
  writeFileSync(path, await renderTerminalPng(['Report exported']))
  return path
}
const plan = (key: string, summary: string, tasks: { title: string; description?: string }[] = []) =>
  run(b => b.syncPlanned(key, summary, `planner:${key}`, tasks))

it('accepts only the running planner bound to the round and persists the complete dependent plan', async () => {
  const key = story()
  const upload = prepareTicketUpload({ name: 'details.txt', data: Buffer.from('Report').toString('base64') })
  const { actor, plannerSessionId: id } = run(b => {
    b.attach(key, [upload], 'local')
    return openPlanner(b, key)
  })
  for (const identity of ['local', 'bot:reports-bot', 'planner:OTHER-1']) {
    expect(() => run(b => b.syncPlanned(key, '确认', identity))).toThrow(expect.objectContaining({ code: 'forbidden_actor' }))
  }
  run(b => b.updateSession(key, { sessionId: id, status: 'queued' }, 'session'))
  expect(() => plan(key, '确认')).toThrow(expect.objectContaining({ code: 'forbidden_actor' }))
  run(b => b.updateSession(key, { sessionId: id, status: 'running' }, 'session'))
  const path = 'docs/specs/2026-01-01/report.md'
  mkdirSync(join(dir, 'docs/specs/2026-01-01'), { recursive: true })
  writeFileSync(join(dir, path), '# Report')
  const prototype = 'docs/design.html'
  writeFileSync(join(dir, prototype), '<title>Design</title>')
  const tasks: SyncWorkInput[] = [{ title: '显示进度', blocked_by: ['a'], priority: 'high', attachments: [upload.sha256], spec_paths: [path, prototype],
    e2e: [{ title: '导出' }], spec_tests: [{ feature: '报表', rule: '编码', example: '中文', kind: 'example', command: 'verify' }] },
    { ref: 'a', title: '生成报表' }]
  const files = await prepareSyncFiles(dir, run(b => b.view(key)), tasks)
  const saved = run(b => b.syncPlanned(key, '导出', actor, tasks, id, ['是否需要合计？'], files))
  const [first, second] = saved.children
  expect(saved.syncState).toBeUndefined()
  expect(saved.sessions?.[0].planner?.plans[key].questions).toEqual(['是否需要合计？'])
  expect(first.blocks).toEqual([second.key])
  expect(run(b => b.view(second.key))).toMatchObject({ blocked_by: [first.key], priority: 'high', reporter: actor, spec_paths: [path, prototype],
    attachments: [{ id: upload.sha256 }], e2e: [{ title: '导出' }], spec_tests: [{ status: 'pending', command: 'verify' }] })
})

it.each(['cycle', 'unknown', 'foreign'])('rejects a %s dependency without creating any work', kind => {
  const key = story()
  const { actor } = run(b => openPlanner(b, key))
  const foreign = run(b => b.create({ type: 'story', title: 'Other', project: 'other' }))
  expect(() => run(b => b.syncPlanned(key, '导出', actor, [{ title: '独立任务' },
    { title: '生成报表', ref: 'a', blocked_by: [kind === 'cycle' ? 'b' : kind === 'foreign' ? foreign.key : 'unknown'] },
    { title: '下载报表', ref: 'b', blocked_by: ['a'] }]))).toThrow(expect.objectContaining({ code: 'invalid_sync_plan' }))
  expect(run(b => b.view(key)).children).toEqual([])
})

it('ITS_1a hashes intent and test definitions independently of workflow and test results', () => {
  const key = story('pending')
  const hash = () => intentHash(run(b => b.view(key)))
  const initial = hash()
  run(b => b.comment(key, 'Reviewed the draft', 'owner'))
  run(b => b.update(key, { priority: 'low', addLabels: ['review'], assignee: 'worker', specs: { changes: [{ id: 'ST-1', status: 'passed', evidence: 'ok' }] } }, 'owner'))
  run(b => b.move(key, 'in_progress', 'worker'))
  expect(hash()).toBe(initial)
  const ticket = run(b => b.view(key))
  for (const edit of [{ title: 'Export as JSON' }, { description: 'Acceptance criteria: export both formats' },
    { acceptance: { mode: 'custom' as const, command: 'verify', expect_output: ['JSON'] } }, { spec_paths: ['export.md'] },
    { spec_tests: [{ ...ticket.spec_tests[0], command: 'check-format' }] }]) {
    expect(intentHash({ ...ticket, ...edit })).not.toBe(initial)
  }
})

it('counts execution tickets at every planning level and excludes cancelled branches from tree and detail progress', () => {
  const epic = run(b => b.create({ type: 'epic', title: 'Reporting', project: 'reports' })).key
  const parent = story(undefined, epic), child = story(undefined, parent), leaf = story(undefined, child)
  run(b => {
    b.create({ type: 'task', title: 'Add export menu', parent, project: 'reports' })
    const bug = b.create({ type: 'bug', title: 'Fix CSV encoding', parent: leaf, project: 'reports' })
    b.move(bug.key, 'in_progress', 'local')
    b.move(bug.key, 'done', 'local')
    const partial = { completed: 1, total: 2 }, full = { completed: 1, total: 1 }
    expect(b.tree().roots[0]).toMatchObject({ progress: partial, children: [
      { key: parent, progress: partial, children: [
        { key: child, progress: full, children: [{ key: leaf, progress: full }] },
        { type: 'task' },
      ] },
    ] })
    expect(b.view(parent).progress).toEqual(partial)
    b.move(child, 'cancelled', 'local', 'Deferred CSV support')
    expect(b.view(leaf).progress).toEqual({ completed: 0, total: 0 })
    expect(b.tree().roots[0].progress).toEqual({ completed: 0, total: 1 })
    b.move(epic, 'cancelled', 'local', 'Deferred reporting')
    expect(b.view(parent).progress).toEqual({ completed: 0, total: 0 })
  })
})

it('SYN_1a projects a Story sync state alongside the in-flight flag', () => {
  const epic = run(b => b.create({ type: 'epic', title: 'Reporting', project: 'reports' })).key
  const key = story('passed', epic)
  run(b => b.create({ type: 'task', title: 'Add CSV writer', project: 'reports', parent: key }))
  const root = run(b => b.tree()).roots.find(node => node.key === epic)!
  expect(root.children.map(child => child.key)).toContain(key)
  const row = node(key)
  for (const field of ['sync', 'intent_hash', 'confirmed_by', 'evidence_expired']) expect(row).not.toHaveProperty(field)
  expect(row).toMatchObject({ syncing: false, syncState: undefined })
  const { ticket } = run(b => b.sync(key, 'local'))
  expect(node(key)).toMatchObject({ syncing: true, syncState: 'syncing', status: 'in_progress' })
  expect(node(epic).syncing).toBe(true)
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(ticket.sync_round!.deadline_at!) + 1 })
  expect(node(key)).toMatchObject({ syncing: false, syncState: 'timed_out' })
  const retry = run(b => b.sync(key, 'local')).ticket
  expect(retry.syncState).toBe('syncing')
  expect(retry.sync_round?.requested_at).not.toBe(ticket.sync_round?.requested_at)
})

it('SYN_1b opens one round per Story, idempotently, and an Epic opens rounds for its Stories', () => {
  const epic = run(b => b.create({ type: 'epic', title: 'Reporting', project: 'reports' })).key
  const first = story('pending', epic), second = story(undefined, epic), synced = story(undefined, epic)
  run(b => openPlanner(b, synced))
  plan(synced, '实现已对齐。')
  // A synced Story stays in progress until a person closes it; closed Stories are left out of an Epic sync.
  run(b => b.move(synced, 'done', 'local'))
  const opened = run(b => b.sync(first, 'local'))
  expect(opened).toMatchObject({ stories: [first], ticket: { status: 'in_progress', sync_round: { requested_by: 'local' } } })
  expect(run(b => b.sync(first, 'local')).ticket.history).toEqual(opened.ticket.history)
  // The Story keeps its spec results: a sync round no longer resets them to pending.
  expect(opened.ticket.spec_tests[0].status).toBe('pending')
  const all = run(b => b.sync(epic, 'local'))
  expect(all.stories.sort()).toEqual([first, second].sort())
  expect(run(b => b.view(synced))).toMatchObject({ status: 'done', syncState: undefined })
  const task = run(b => b.create({ type: 'task', title: 'Add CSV writer', project: 'reports' })).key
  expect(() => run(b => b.sync(task, 'local'))).toThrow('只能同步 Epic 或 Story')
})

it('SYN_1c reopens a delivered Story for a new round and detaches its retired router binding', () => {
  const key = story('passed')
  run(b => { const { actor } = openPlanner(b, key); b.syncPlanned(key, '实现已对齐。', actor); b.move(key, 'done', 'local') })
  const path = join(dir, 'tickets', `${key}.json`)
  const record = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...record, meta: { todo_id: 'abcd1234', worktree_id: `report-${key}`, branch: `report-${key}` } }))
  expect(run(b => b.view(key)).status).toBe('done')
  const { ticket } = run(b => b.sync(key, 'local', 'Totals are missing'))
  expect(ticket).toMatchObject({ status: 'in_progress', meta: { todo_id: null, worktree_id: null } })
  expect(ticket.history.at(-1)).toMatchObject({ field: 'sync_round', reason: 'Totals are missing' })
})

it('SYN_2a never makes an Epic or a Story an execution unit', () => {
  const epic = run(b => b.create({ type: 'epic', title: 'Reporting', project: 'reports' }))
  const key = story(undefined, epic.key)
  const task = run(b => b.create({ type: 'task', title: 'Add CSV writer', project: 'reports', parent: key }))
  const subtask = run(b => b.create({ type: 'subtask', title: 'Escape quoted cells', project: 'reports', parent: task.key }))
  run(b => {
    expect(b.executionUnit(epic)).toBeUndefined()
    expect(b.executionUnit(b.view(key))).toBeUndefined()
    expect(b.executionUnit(task)).toBe(task.key)
    expect(b.executionUnit(subtask)).toBe(task.key)
    expect(b.view(task.key).story_key).toBeUndefined()
    expect(b.view(key).story_tasks?.map(t => t.key).sort()).toEqual([task.key, subtask.key].sort())
  })
})

// Source: Story lifecycle specification, single-shot Planner sync.
it('SYN_3a ends sync while the planned tasks with the Story labels are still queued', async () => {
  const key = story('pending', undefined, ['export'])
  run(b => openPlanner(b, key))
  const planned = plan(key, '导出缺少合计行。', [{ title: '为报表导出添加合计行', description: '当导出 CSV 时，末行应包含合计。' }, { title: '导出按钮显示进度' }])
  expect(planned.status).toBe('in_progress')
  const tasks = planned.story_tasks!
  expect(tasks).toHaveLength(2)
  for (const { key: task } of tasks) {
    expect(run(b => b.view(task))).toMatchObject({ type: 'task', status: 'todo', parent: key, project: 'reports', labels: ['export'], reporter: `planner:${key}` })
  }
  expect(node(key)).toMatchObject({ syncing: false, syncState: undefined })
  expect(run(b => b.list({ type: ['story'] }))[0].syncState).toBeUndefined()
  const [first, second] = tasks.map(task => task.key)
  review(first)
  const delivery = new TicketDelivery(dir, new ProjectManager({ workspaceRoot: dir }), new RouterStateStore(dir))
  await delivery.deliver(first, { evidence: [await image(first)] })
  expect(run(b => b.view(key)).status).toBe('in_progress')
  review(second)
  run(b => b.move(second, 'done', 'router'))
  // The Story stays in progress for a person to close.
  const synced = run(b => b.view(key))
  expect(synced).toMatchObject({ status: 'in_progress', syncState: undefined, spec_tests: [{ status: 'pending' }] })
  expect(synced.sync_round).toBeUndefined()
  expect(synced.meta?.review_summary).toBeUndefined()
  expect(synced.meta?.acceptance_evidence).toBeUndefined()
  expect(synced.history.at(-1)).toMatchObject({ field: 'sync_round', reason: '导出缺少合计行。', summary: 'Sync round completed' })
  expect(() => run(b => b.move(key, 'done', 'router'))).toThrow(expect.objectContaining({ code: 'forbidden_actor' }))
  expect(run(b => b.move(key, 'done', 'local')).status).toBe('done')
  expect(run(b => b.view(first)).meta?.acceptance_evidence.map(item => item.uri)).toEqual([`state://evidence/${first}/result.png`])
})

it('SYN_3b keeps sync idle after a no-work plan and later intent edits', () => {
  const key = story()
  run(b => openPlanner(b, key))
  expect(() => plan(key, '   ')).toThrow('human-readable')
  const synced = plan(key, '实现与描述一致，无需补齐。')
  expect(synced).toMatchObject({ status: 'in_progress', syncState: undefined })
  expect(synced.history.at(-1)).toMatchObject({ field: 'sync_round', reason: '实现与描述一致，无需补齐。' })
  expect(plan(key, 'again')).toEqual(synced)
  expect(run(b => b.update(key, { description: 'Acceptance criteria: export a filtered report.' }, 'local')).syncState).toBeUndefined()
  expect(node(key)).toMatchObject({ syncing: false, syncState: undefined })
})

it('SYN_3c waits for the plan before completing sync, even when an early task already finished', () => {
  const key = story()
  run(b => openPlanner(b, key))
  const early = run(b => b.create({ type: 'task', title: '修正导出编码', project: 'reports', parent: key, status: 'todo' })).key
  review(early)
  run(b => b.move(early, 'done', 'router'))
  expect(run(b => b.view(key)).status).toBe('in_progress')
  const planned = plan(key, '只剩编码问题，已修复。')
  expect(planned).toMatchObject({ status: 'in_progress', syncState: undefined })
  const idle = story()
  expect(() => plan(idle, 'x')).toThrow(expect.objectContaining({ code: 'forbidden_actor' }))
})

it('SYN_3d returns the saved plan when the planner submits twice', () => {
  const key = story()
  run(b => openPlanner(b, key))
  const original = plan(key, '还差一个任务。', [{ title: '为报表导出添加合计行' }])
  expect(plan(key, '再计划一次')).toEqual(original)
})

it('keeps nested Stories in their Epic sync round and assigns work to the nearest Story', () => {
  const epic = run(b => b.create({ type: 'epic', title: 'Reporting', project: 'reports' })).key
  const outer = story(undefined, epic), middle = story(undefined, outer), inner = story(undefined, middle)
  const task = run(b => b.create({ type: 'task', title: 'Encode report', parent: inner })).key
  expect(run(b => b.view(epic)).ancestors).toEqual([])
  expect(run(b => b.view(outer)).ancestors).toEqual([epic])
  expect(run(b => b.view(task)).ancestors).toEqual([epic, outer, middle, inner])
  expect(run(b => b.view(outer)).story_tasks).toEqual([])
  expect(run(b => b.view(inner)).story_tasks).toMatchObject([{ key: task }])
  expect(run(b => b.sync(outer, 'local')).stories).toEqual([outer, middle, inner])
  expect(node(epic).syncing).toBe(true)
  expect(run(b => b.sync(epic, 'local')).stories.sort()).toEqual([inner, middle, outer].sort())
  for (const parent of [outer, middle, inner]) {
    expect(() => run(b => b.update(outer, { parent }, 'local'))).toThrow(expect.objectContaining({ code: 'link_cycle' }))
  }
  expect(() => run(b => b.links(outer, { parent: inner }, false, 'local'))).toThrow(expect.objectContaining({ code: 'link_cycle' }))
  expect(run(b => b.view(outer)).parent).toBe(epic)
  expect(() => story(undefined, task)).toThrow(expect.objectContaining({ code: 'invalid_parent' }))
  expect(() => run(b => b.update(middle, { type: 'task' }, 'local'))).toThrow(expect.objectContaining({ code: 'invalid_parent' }))
  run(b => b.update(inner, { parent: outer }, 'local'))
  expect(run(b => b.view(inner)).parent).toBe(outer)
  expect(run(b => b.view(task)).ancestors).toEqual([epic, outer, inner])
})

it('rejects a cycle in a stored parent chain when building the detail view', () => {
  const parent = run(b => b.create({ type: 'task', title: 'Prepare data' })).key
  const child = run(b => b.create({ type: 'task', title: 'Read data', parent })).key
  const path = join(dir, 'tickets', `${parent}.json`)
  const record = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...record, parent: child }))
  expect(() => run(b => b.view(child))).toThrow(expect.objectContaining({ code: 'link_cycle' }))
})

it('rejects a self-parent during creation without allocating the key', () => {
  expect(() => run(b => b.create({ type: 'story', title: 'Self', parent: 'TKT-1' }))).toThrow(expect.objectContaining({ code: 'link_cycle' }))
  expect(run(b => b.create({ type: 'story', title: 'Root' })).key).toBe('TKT-1')
})
