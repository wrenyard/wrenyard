// Source: Story four-state lifecycle specification, sections 2.1 and 2.3.
import { recordMerge } from '../../../tests/spec/_ticket-delivery.ts'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openPlanner } from './planner-fixture.ts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { CreateInput, Ticket, TicketType } from '../lib/core/ticket/types.mts'

let workspace: string
beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'story-lifecycle-'))
  vi.stubEnv('WRENYARD_STATE_HOME', join(workspace, 'state'))
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(workspace, { recursive: true, force: true })
})

const run = <T,>(action: (board: TicketBoard) => T) => TicketBoard.run(workspace, false, action, undefined, id => id === 'registered-bot')
const create = (type: TicketType, input: Partial<CreateInput> = {}) => run(b => b.create({ title: `Report ${type}`, type, project: 'reports', ...input })).key
const view = (key: string) => run(b => b.view(key))
const pathOf = (key: string) => join(workspace, 'tickets', `${key}.json`)
const stored = (key: string): Ticket => JSON.parse(readFileSync(pathOf(key), 'utf8'))
const error = (code: string, message: string) => expect.objectContaining({ code, message: expect.stringContaining(message) })

it('starts backlog ancestors when the first task is claimed', () => {
  const epic = create('epic', { status: 'todo' })
  const story = create('story', { parent: epic })
  const child = create('story', { parent: story })
  const task = create('task', { parent: child })
  expect([epic, story, child].map(key => view(key).status)).toEqual(['backlog', 'backlog', 'backlog'])
  run(b => b.claim(task, { todo_id: '1234abcd', worktree_id: '1234abcd', branch: 'wrenyard/1234abcd' }))
  expect([epic, story].map(key => view(key).status)).toEqual(['in_progress', 'in_progress'])
  expect(view(child)).toMatchObject({ status: 'in_progress', history: expect.arrayContaining([
    expect.objectContaining({ action: 'transition', from_status: 'backlog', to_status: 'in_progress', actor: 'router' }),
  ]) })
  const secondEpic = create('epic')
  const secondStory = create('story', { parent: secondEpic })
  run(b => b.links(task, { parent: secondStory }, false, 'local'))
  expect([secondEpic, secondStory].map(key => view(key).status)).toEqual(['in_progress', 'in_progress'])
})

it('ST-1 reserves completion and cancellation of planning tickets for people and the root project Bot and keeps Story flow one-way', () => {
  const epic = create('epic')
  const epicActors = ['system', 'router', 'ticket-bot', 'worker', 'session', 'bot:reports-bot-2', 'bot:payments-bot', 'planner:other', 'story-bot:other', 'worker:1234abcd', 'registered-bot']
  for (const actor of epicActors) {
    for (const to of ['done', 'cancelled'] as const) {
      expect(() => run(b => b.move(epic, to, actor, '缩小范围'))).toThrow(error('forbidden_actor', '仅允许人工'))
    }
  }
  expect(() => run(b => b.move(epic, 'cancelled', 'local', '  '))).toThrow(error('invalid_argument', '填写取消原因'))
  run(b => b.move(epic, 'done', 'local'))
  expect(() => run(b => b.reopen(epic, 'in_progress', 'registered-bot'))).toThrow(error('forbidden_actor', '仅允许人工'))
  expect(() => run(b => b.reopen(epic, 'todo', 'local'))).toThrow(error('invalid_transition', 'Choose one of'))
  run(b => b.reopen(epic, 'backlog', 'local'))
  run(b => b.move(epic, 'cancelled', 'local', '  缩小范围  '))
  expect(stored(epic)).toMatchObject({ status: 'cancelled', resolution: 'wontfix', cancelled_reason: '缩小范围' })
  expect(run(b => b.reopen(epic, 'in_progress', 'local'))).toMatchObject({ status: 'in_progress', resolution: null, cancelled_reason: null })

  const story = create('story')
  run(b => b.move(story, 'done', 'local'))
  expect(() => run(b => b.reopen(story, 'in_progress', 'local'))).toThrow(error('invalid_transition', 'Story 流转为强制单向'))
  expect(() => run(b => b.move(story, 'backlog', 'local'))).toThrow(error('invalid_transition', 'Story 流转为强制单向'))
})

it('ST-1 lets the root project channel Bot close Stories and Epics and reopen Epics under its own identity', () => {
  const owner = 'bot:reports-bot'
  const epic = create('epic', { project: 'reports/monthly' })
  const story = create('story', { parent: epic, project: 'reports/monthly' })
  const dropped = create('story', { parent: epic })
  const task = create('task', { parent: story })
  run(b => b.move(story, 'in_progress', owner))
  expect(() => run(b => b.move(story, 'done', owner))).toThrow(expect.objectContaining({ code: 'open_child_tasks' }))
  expect(() => run(b => b.move(epic, 'done', owner))).toThrow(expect.objectContaining({ code: 'open_child_stories' }))
  expect(() => run(b => b.move(dropped, 'cancelled', owner))).toThrow(error('invalid_argument', '填写取消原因'))
  run(b => { b.move(task, 'in_progress', 'local'); recordMerge(b, task) })

  const last = (key: string) => view(key).history.findLast(entry => entry.action === 'transition')
  run(b => b.move(story, 'done', owner))
  expect(last(story)).toMatchObject({ actor: owner, to_status: 'done' })
  run(b => b.move(dropped, 'cancelled', owner, '移出本期范围'))
  expect(last(dropped)).toMatchObject({ actor: owner, to_status: 'cancelled', reason: '移出本期范围' })
  for (const key of [story, dropped]) {
    expect(() => run(b => b.reopen(key, 'in_progress', owner))).toThrow(error('invalid_transition', 'Story 流转为强制单向'))
  }
  run(b => b.move(epic, 'done', owner))
  expect(() => run(b => b.reopen(epic, 'in_progress', 'bot:payments-bot'))).toThrow(error('forbidden_actor', '仅允许人工'))
  run(b => b.reopen(epic, 'in_progress', owner))
  expect(last(epic)).toMatchObject({ actor: owner, from_status: 'done', to_status: 'in_progress' })
  run(b => b.move(epic, 'cancelled', owner, '不再需要'))
  expect(last(epic)).toMatchObject({ actor: owner, to_status: 'cancelled' })
  // Closing authority does not extend to the content of an Epic.
  const open = create('epic')
  expect(() => run(b => b.update(open, { title: '改名' }, owner))).toThrow(expect.objectContaining({ code: 'epic_requires_human' }))
})

it('ST-1 keeps unbound planning tickets for people', () => {
  for (const type of ['epic', 'story'] as const) {
    const key = create(type, { project: null })
    for (const actor of ['bot:reports-bot', 'bot:null-bot', 'ticket-bot']) {
      expect(() => run(b => b.move(key, 'done', actor))).toThrow(error('forbidden_actor', '仅允许人工'))
      expect(() => run(b => b.move(key, 'cancelled', actor, '缩小范围'))).toThrow(error('forbidden_actor', '仅允许人工'))
    }
    run(b => b.move(key, 'done', 'local'))
  }
})

it('counts effective work consistently before archiving Stories and allows only finished or cancelled children at completion', () => {
  const epic = create('epic')
  const story = create('story', { parent: epic })
  const cancelled = create('story', { parent: epic })
  const legacy = create('story', { parent: epic })
  const task = create('task', { parent: story })
  const bug = create('bug', { parent: story })
  const subtask = create('subtask', { parent: task })
  const legacySubtask = create('subtask', { parent: task })
  const direct = create('task', { parent: epic })
  const directSubtask = create('subtask', { parent: direct })
  create('task', { parent: cancelled })
  run(b => {
    b.move(task, 'in_progress', 'local')
    recordMerge(b, task)
    b.move(bug, 'cancelled', 'bot:reports-bot', '不再处理')
    b.move(legacySubtask, 'cancelled', 'local', '重复工作', 'duplicate', true)
    for (const key of [subtask, directSubtask]) {
      b.move(key, 'in_progress', 'local')
      recordMerge(b, key)
    }
    b.move(cancelled, 'cancelled', 'local', '调整范围')
  })
  writeFileSync(pathOf(legacy), JSON.stringify({ ...stored(legacy), status: 'done', resolution: 'duplicate', history: [
    { action: 'transition', to_status: 'done', reason: '重复需求' },
  ] }))
  expect(view(legacy)).toMatchObject({ status: 'cancelled', cancelled_reason: '重复需求' })
  expect(() => run(b => b.move(epic, 'done', 'local'))).toThrow(expect.objectContaining({ code: 'open_child_stories' }))
  const open = create('task', { parent: story })
  expect(() => run(b => b.move(story, 'done', 'local'))).toThrow(expect.objectContaining({ code: 'open_child_tasks' }))
  run(b => { b.move(open, 'cancelled', 'local'); b.move(story, 'done', 'local') })

  // Both the direct task and the archived Story contribute a task and a subtask.
  const progress = { completed: 3, total: 4 }
  const tree = run(b => b.tree())
  expect(tree.roots).toMatchObject([{ key: epic, status: 'in_progress', progress, children: [{ key: direct }, { key: directSubtask }] }])
  expect(view(epic).progress).toEqual(progress)
  expect(view(story).progress).toEqual({ completed: 2, total: 2 })
  const archived = run(b => b.tree('reports', undefined, null, { includeArchived: true }))
  expect(archived.roots).toMatchObject([{ key: epic, progress, children: [
    { key: story, status: 'done', progress: view(story).progress }, { key: cancelled, status: 'cancelled' },
    { key: legacy, status: 'cancelled' }, { key: direct }, { key: directSubtask },
  ] }])
  expect(run(b => b.list({ type: ['story'], includeArchived: false }))).toEqual([])
    run(b => b.move(epic, 'done', 'local'))
    expect(() => run(b => b.reopen(story, 'in_progress', 'local'))).toThrow(error('invalid_transition', 'Story 流转为强制单向'))
    const finalTree = run(b => b.tree('reports', undefined, null, { includeArchived: true }))
    const finalEpic = finalTree.roots.find(node => node.key === epic)!
    expect(finalEpic).toMatchObject({ key: epic, status: 'done' })
    expect(finalEpic.children.find(node => node.key === story)).toMatchObject({ key: story, status: 'done' })
    expect(finalEpic.children.find(node => node.key === direct)).toBeTruthy()
    expect(finalEpic.children.find(node => node.key === directSubtask)).toBeTruthy()
  expect(readdirSync(join(workspace, 'tickets')).sort()).toEqual(run(b => b.list()).map(ticket => `${ticket.key}.json`).sort())
})

it('skips cancelled child Stories and keeps sync idle when a planned task is cancelled', () => {
  const epic = create('epic')
  const story = create('story', { parent: epic })
  const child = create('story', { parent: story })
  run(b => b.move(child, 'cancelled', 'local', '移出本期范围'))
  const { actor, stories } = run(b => openPlanner(b, epic))
  expect(stories).toEqual([story])
  const plan = run(b => b.syncPlanned(story, '补齐导出。', actor, [{ title: 'Add export' }]))
  expect(plan).toMatchObject({ syncState: undefined, status: 'in_progress', progress: { completed: 0, total: 1 } })
  expect(plan).not.toHaveProperty('sync_round')
  const task = plan.story_tasks![0].key
  run(b => b.move(task, 'blocked', 'local', 'Waiting for access'))
  expect(view(story).syncState).toBeUndefined()
  run(b => b.move(task, 'cancelled', 'local'))
  expect(view(story)).toMatchObject({ syncState: undefined, status: 'in_progress', progress: { completed: 0, total: 0 }, history: plan.history })
  expect(view(story)).not.toHaveProperty('sync_round')
})

it('normalizes legacy planning statuses on read without rewriting the ticket files', () => {
  const epic = create('epic')
  const story = create('story', { parent: epic })
  run(b => b.sync(story, 'local'))
  const legacyEpic = JSON.stringify({ ...stored(epic), status: 'todo' })
  const record = stored(story)
  const legacyStory = JSON.stringify({ ...record, status: 'blocked', iteration: 42,
    sync_snapshot: { source: 'sync', intent_hash: 'old' }, sync_round: { ...record.sync_round, intent_hash: 'old' } })
  writeFileSync(pathOf(epic), legacyEpic)
  writeFileSync(pathOf(story), legacyStory)
  expect(view(epic).status).toBe('backlog')
  expect(view(story)).toMatchObject({ status: 'in_progress', syncState: 'syncing' })
  expect(readFileSync(pathOf(epic), 'utf8')).toBe(legacyEpic)
  expect(readFileSync(pathOf(story), 'utf8')).toBe(legacyStory)
  expect(view(story)).not.toHaveProperty('iteration')
  expect(view(story)).not.toHaveProperty('sync_snapshot')
  expect(view(story).sync_round).not.toHaveProperty('intent_hash')
  expect(() => run(b => b.update(story, { priority: 'high' }, 'local'))).toThrow(error('story_immutable', '进行中或已关闭的 Story 不可修改内容'))
  expect(stored(story)).toHaveProperty('sync_snapshot')
  expect(stored(story).sync_round).toHaveProperty('intent_hash')
})
