// Story orchestration: only execution tickets run workers.
import { recordMerge } from '../../../tests/spec/_ticket-delivery.ts'
import { openPlanner } from './planner-fixture.ts'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { intentHash } from '../lib/core/ticket/intent-tree.mts'
import { CHANNEL_EVENTS_FILE } from '../lib/core/ticket/persistence.mts'
import { pendingChannelEvents } from '../lib/core/ticket/channel-events.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { Ticket, TicketView } from '../lib/core/ticket/types.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { projectBotId } from '@wrenyard/protocol/channel'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { agentToolSpecs, createAgentToolRunner, type AgentToolContext } from '../lib/daemon/services/bot-agents/tools.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { installFakePi } from './fake-pi.ts'

let root: string, rpc: RpcRouter, runtime: AgentExecutor, service: TicketRouterService, channels: ChannelStore, bridge: ChannelTicketBridge, sessions: TicketSessionService
let owner: BotAgentKernel | undefined
const board = <T,>(fn: (b: TicketBoard) => T) => TicketBoard.run(root, false, fn)
const make = (type: TicketView['type'], parent?: string, project = 'reports') => board(b => b.create({ title: `Export ${type}`, project, type, parent, status: 'todo', labels: ['export'] }))

const denied = { data: { code: 'forbidden_actor' } }
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'story-orchestration-')))
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  const role = { model: 'ok/reports', reasoningEffort: 'low' }
  const readConfig = () => normalizeWrenyardServiceConfig({ models: { reviewer: role, bots: role, default: role, worker: role } }, { configDir: root })
  const executable = installFakePi(root)
  const budget = await fixedBudget(4)
  runtime = new AgentExecutor({ readConfig, budget, resolveExecutable: async () => executable })
  channels = new ChannelStore({ workspaceRoot: root, stateRoot: join(root, 'state') })
  bridge = new ChannelTicketBridge(root, channels, error => { throw error })
  service = new TicketRouterService(root, readConfig, budget, runtime, bridge)
  sessions = new TicketSessionService(root, service.engine.projects, runtime, readConfig)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, readConfig, (sender, trigger) => {
    if (!owner) throw new Error('The bot message service is unavailable.')
    return owner.deliverMessage(sender, trigger)
  }, sessions)
  registerChannelHandlers(rpc, channels, bridge)
  registerProjectHandlers(rpc, { workspaceRoot: root }, service.engine.projects)
})
afterEach(async () => {
  vi.useRealTimers()
  await owner?.stop()
  owner = undefined
  await service.stop()
  await runtime.shutdown()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

async function startProjectOwner(project: string) {
  const stateRoot = join(root, 'state')
  const kernel = createBotAgentKernel({ workspaceRoot: root, workspaceBotsDir: join(root, 'bots'), deviceBotsDir: join(root, 'device'),
    stateDir: join(stateRoot, 'bots'), channels, rpc, piRuntime: runtime, log: () => {} })
  owner = kernel
  await channels.reconcileProjectChannels([project])
  await kernel.ensureProjectBot(project)
  await kernel.start()
  bridge.botRunnable = kernel.runnable
  bridge.wakeOwner = kernel.wakeOwner
  return kernel
}

async function startPlanner(key: string) {
  await rpc.invoke('ticket.transition', { key, to: 'in_progress' })
  const ticket = await rpc.invoke('ticket.get', { key }) as TicketView
  const planner = ticket.sessions?.find(ref => ref.kind === 'planner' && ref.status === 'queued') ?? ticket.sessions?.find(ref => ref.kind === 'planner')
  if (!planner) throw new Error(`No planner session for ${key}`)
  expect(ticket.sync_thread).toBeUndefined()
  return { sessionId: planner.sessionId, stories: planner.planner?.stories ?? [] }
}

it('SOB_1a never makes an Epic or a Story the execution unit of anything', () => {
  const epic = make('epic'), outer = make('story', epic.key), inner = make('story', outer.key)
  const task = make('task', inner.key), leaf = make('subtask', task.key), lone = make('task'), sub = make('subtask', lone.key), bug = make('bug', inner.key)
  expect(board(b => [epic, outer, inner, task, leaf, lone, sub, bug].map(t => b.executionUnit(t)))).toEqual([undefined, undefined, undefined, task.key, task.key, lone.key, lone.key, bug.key])
  expect(board(b => b.view(inner.key).story_tasks?.map(t => t.key).sort())).toEqual([task.key, leaf.key, bug.key].sort())
})

it('starts planning through ticket_start with project scope alone', async () => {
  const story = make('story'), other = make('story', undefined, 'other')
  await startProjectOwner('reports')
  await sessions.planners.pause()
  const channel = (await channels.getChannelByRootProject('reports'))!
  const names = agentToolSpecs([]).map(tool => tool.name)
  expect(names).not.toContain('intent_sync_start')
  expect(names).toContain('ticket_start')
  const run = createAgentToolRunner({ rpc })
  const ctx = { botId: channel.ownerBotId, workspaceRoot: root, currentProjectScope: async (): ReturnType<AgentToolContext['currentProjectScope']> => new Set(['reports']),
    channel: { channelId: channel.id }, currentPermissions: async (): ReturnType<AgentToolContext['currentPermissions']> => [] } as AgentToolContext
  const start = (key: string) => run({ name: 'ticket_start', arguments: JSON.stringify({ key }) }, ctx)
  expect((await start(other.key)).status).toBe('failed')
  expect((await start(story.key)).status).toBe('done')
  expect(board(b => b.view(story.key)).sessions).toMatchObject([{ kind: 'planner', origin: { by: 'bot', id: channel.ownerBotId } }])
  await expect(rpc.invoke('ticket.syncPlanned', { key: story.key, actor: `bot:${channel.ownerBotId}`, summary: '确认' })).rejects.toMatchObject(denied)
})

// Old boards can contain planner metadata from the retired manual entry.
it('loads an old synced Story without reviving its queued review card', async () => {
  await channels.reconcileProjectChannels(['reports'])
  const channel = (await channels.getChannelByRootProject('reports'))!
  const story = make('story')
  const directory = join(root, 'tickets')
  const path = join(directory, `${story.key}.json`)
  const stored = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...stored, status: 'in_review', meta: { review_summary: {
    whatChanged: '实现已对齐。', whatVerified: '同步核查。', decisionNeeded: true, reason: '请验收。',
    candidate_commit: '', intent_hash: intentHash(story),
  } } }))
  const outbox = join(directory, CHANNEL_EVENTS_FILE)
  const legacy = JSON.stringify([{ id: 'legacy-review', channelId: channel.id, ticket: {
    kind: 'ticket', ticketKey: story.key, project: story.project, title: story.title, status: 'in_review',
  } }])
  writeFileSync(outbox, legacy)
  await bridge.flush()
  // The queue an earlier version left in the workspace is taken over once and never written back (workspace decision 2026-12-08).
  expect(readFileSync(outbox, 'utf8')).toBe(legacy)
  expect(await pendingChannelEvents(root)).toEqual([])
  expect(await channels.listMessages({ channelId: channel.id })).toMatchObject({ messages: [] })
  expect(await rpc.invoke('ticket.get', { key: story.key })).toMatchObject({ status: 'done', syncState: undefined })
  expect(await rpc.invoke('ticket.list', { type: ['story'], status: ['in_review'] })).toEqual([])
})

// Source: sync audit and runtime alignment report, nested Story scope and Epic resync.
it('opens planning rounds for a Story subtree and leaves completed descendants alone', async () => {
  await startProjectOwner('reports')
  const parent = make('story'), child = make('story', parent.key), leaf = make('story', child.key)
  await sessions.planners.pause()
  const planner = await startPlanner(parent.key)
  expect(planner.stories).toEqual([parent.key, child.key, leaf.key])
  for (const key of planner.stories) {
    expect(await TicketBoard.readLatest(root, b => b.view(key))).toMatchObject({ status: 'in_progress', sync_round: { requested_by: 'local' } })
  }
  await sessions.interrupt(parent.key, planner.sessionId)
})

it.each(['task', 'bug'] as const)('creates and reparents a %s under Stories with children', async type => {
  const parent = make('story'), middle = make('story', parent.key), leaf = make('story', middle.key)
  const ticket = await rpc.invoke('ticket.create', { type, title: 'Complete export work', project: 'reports', parent: parent.key }) as TicketView
  expect(ticket).toMatchObject({ type, parent: parent.key, status: 'todo' })
  await expect(rpc.invoke('ticket.link', { key: ticket.key, parent: leaf.key })).resolves.toMatchObject({ parent: leaf.key })
  await expect(rpc.invoke('ticket.link', { key: ticket.key, parent: parent.key })).resolves.toMatchObject({ parent: parent.key })
  await expect(rpc.invoke('ticket.update', { key: ticket.key, parent: middle.key })).resolves.toMatchObject({ parent: middle.key })
  await expect(rpc.invoke('ticket.get', { key: ticket.key })).resolves.toMatchObject({ parent: middle.key })
})

// Source: Intent Tree and Story Sync specification, December 5 work placement decision.
it('expects subtasks for work on a parent Story to belong to a Task or Bug', async () => {
  const parent = make('story')
  make('story', parent.key)
  const task = make('task', parent.key)
  await expect(rpc.invoke('ticket.update', { key: task.key, type: 'subtask' }))
    .rejects.toMatchObject({ data: { code: 'invalid_parent' } })
  await expect(rpc.invoke('ticket.create', { type: 'subtask', title: 'Handle quoted cells', project: 'reports', parent: task.key }))
    .resolves.toMatchObject({ parent: task.key, type: 'subtask' })
})

// Source: Intent Tree and Story Sync specification, December 5 work placement decision.
it('places planned work at any depth within the synced Story and rejects parents outside its scope atomically', async () => {
  await channels.reconcileProjectChannels(['reports'])
  const parent = make('story'), middle = make('story', parent.key, 'reports/export'), leaf = make('story', middle.key)
  const outside = make('story'), foreign = make('story', undefined, 'other')
  const caller = board(b => {
    for (const story of [outside, foreign]) openPlanner(b, story.key)
    return openPlanner(b, parent.key)
  })
  // A descendant in a different root project must fail the project check even though it has an open round.
  await rpc.invoke('ticket.link', { key: foreign.key, parent: parent.key })
  const plan = { key: parent.key, summary: '导出需要补齐。' }
  const tasks = [
    { title: 'Add the export action' },
    { title: 'Fix the export format', type: 'bug', parent: middle.key },
    { title: 'Add the totals row', parent: leaf.key.toLowerCase() },
  ]
  for (const invalidParent of [outside.key, foreign.key]) {
    await expect(rpc.invoke('ticket.syncPlanned', { ...plan, tasks: [...tasks, { title: 'Out of scope work', parent: invalidParent }] }, caller))
      .rejects.toMatchObject({ data: { code: 'invalid_parent' } })
    expect(await rpc.invoke('ticket.list', { type: ['task', 'bug'] })).toEqual([])
    expect(board(b => b.view(parent.key)).sync_round?.planned_at).toBeUndefined()
  }
  await rpc.invoke('ticket.syncPlanned', { ...plan, tasks }, caller)
  const filed = await rpc.invoke('ticket.list', { type: ['task', 'bug'] })
  expect(filed).toHaveLength(tasks.length)
  expect(filed).toEqual(expect.arrayContaining([
    expect.objectContaining({ title: tasks[0].title, type: 'task', parent: parent.key, status: 'todo', delivery_target: { branch: 'main', isDefault: true } }),
    expect.objectContaining({ title: tasks[1].title, type: 'bug', parent: middle.key, project: middle.project, status: 'todo' }),
    expect.objectContaining({ title: tasks[2].title, type: 'task', parent: leaf.key, status: 'todo' }),
  ]))
})

it('closes only open descendants in one confirmed transaction, including work below archived tickets', async () => {
  const epic = make('epic'), story = make('story', epic.key), child = make('story', story.key)
  const task = make('task', child.key), subtask = make('subtask', task.key), blocker = make('bug', epic.key)
  const cancelled = make('story', epic.key), nested = make('task', cancelled.key), done = make('story', epic.key)
  const external = make('task')
  board(b => {
    b.move(done.key, 'done', 'local')
    b.move(cancelled.key, 'cancelled', 'local', 'Removed')
    b.move(task.key, 'blocked', 'local')
    b.links(task.key, { blocked_by: [blocker.key] }, false, 'local')
    b.links(epic.key, { blocked_by: [external.key] }, false, 'local')
  })
  const stored = (key: string): Ticket => JSON.parse(readFileSync(join(root, 'tickets', `${key}.json`), 'utf8'))
  const read = () => board(b => Object.fromEntries(b.list().map(({ key }) => [key, stored(key)])))
  const before = read()
  const close = (recursive?: boolean) => rpc.invoke('ticket.close', { key: epic.key, recursive })
  await expect(close()).rejects.toMatchObject({ data: { code: 'open_child_stories' } })
  await expect(close(true)).rejects.toMatchObject({ data: { code: 'delivery_gate_unmet' } })
  expect(read()).toEqual(before)
  board(b => {
    for (const { key } of [blocker, subtask, task, nested]) {
      b.move(key, 'in_progress', 'local')
      recordMerge(b, key)
    }
  })
  const reviewed = read()
  await expect(close(true)).rejects.toMatchObject({ data: { code: 'unresolved_blockers' } })
  expect(read()).toEqual(reviewed)
  board(b => b.links(epic.key, { blocked_by: [external.key] }, true, 'local'))
  await expect(close(true)).resolves.toMatchObject({ status: 'done' })
  const after = read()
  for (const { key } of [epic, story, child, task, subtask, blocker, nested]) {
    expect(after[key]).toMatchObject({ status: 'done', resolution: 'done' })
  }
  for (const { key } of [done, cancelled]) {
    expect(after[key]).toEqual(before[key])
  }
  expect(after[external.key].status).toBe('todo')
})

// Source: Story lifecycle specification, single-shot Planner sync.
it('syncs each Story independently and auto-closes the parent when the last task finishes', async () => {
  await channels.reconcileProjectChannels(['reports'])
  const parent = make('story'), child = make('story', parent.key), leaf = make('story', child.key), sibling = make('story', parent.key)
  const caller = board(b => openPlanner(b, parent.key))
  expect(caller.ticket.sync_round).not.toHaveProperty('intent_hash')
  const get = (key: string) => rpc.invoke('ticket.get', { key }) as Promise<TicketView>
  const plan = (key: string, tasks: { title: string }[] = []) => rpc.invoke('ticket.syncPlanned', { key, summary: '已核查导出。', tasks }, caller)
  const planned = await plan(parent.key, [{ title: 'Add the export action' }]) as TicketView
  for (const view of [planned, await get(parent.key)]) {
    expect(view.syncState).toBeUndefined()
    expect(view).not.toHaveProperty('sync_snapshot')
    expect(view).toMatchObject({ status: 'in_progress',
      story_tasks: [{ parent: parent.key, status: 'todo' }], progress: { completed: 0, total: 1 } })
    expect(view).not.toHaveProperty('sync_round')
  }
  expect((await get(child.key)).syncState).toBe('syncing')
  const [task] = planned.story_tasks!
  await expect(rpc.invoke('ticket.transition', { key: parent.key, to: 'in_review' })).rejects.toMatchObject({
    data: { code: 'invalid_transition' }, message: expect.stringContaining('状态 in_review 已移除'),
  })
  await expect(rpc.invoke('ticket.transition', { key: parent.key, to: 'done' })).rejects.toMatchObject({ data: { code: 'open_child_stories' } })
  await expect(plan(child.key)).resolves.toMatchObject({ status: 'in_progress', syncState: undefined })
  expect((await get(leaf.key)).syncState).toBe('syncing')
  await expect(plan(leaf.key)).resolves.toMatchObject({ status: 'in_progress', syncState: undefined })
  expect((await get(sibling.key)).syncState).toBe('syncing')
  await expect(plan(sibling.key)).resolves.toMatchObject({ status: 'in_progress', syncState: undefined })
  await expect(get(parent.key)).resolves.toMatchObject({ status: 'in_progress', syncState: undefined })
  // Planning alone does not complete child Stories without finished work.
  await expect(rpc.invoke('ticket.transition', { key: parent.key, to: 'done' })).rejects.toMatchObject({ data: { code: 'open_child_stories' } })
  board(b => { b.move(leaf.key, 'done', 'local'); b.move(child.key, 'done', 'local'); b.move(sibling.key, 'done', 'local') })
  await expect(rpc.invoke('ticket.transition', { key: parent.key, to: 'done' })).rejects.toMatchObject({ data: { code: 'open_child_tasks' } })
  await rpc.invoke('ticket.transition', { key: task.key, to: 'in_progress' })
  await service.engine.verifyStoryAc!(board(b => recordMerge(b, task.key)))
  await expect(get(parent.key)).resolves.toMatchObject({ status: 'done', resolution: 'done', syncState: undefined, progress: { completed: 1, total: 1 },
    history: [...planned.history, { action: 'transition', actor: 'system', from_status: 'in_progress', to_status: 'done', reason: '全部子单已完成，自动关闭' }] })
})

// Source: sync audit and runtime alignment report, default local trunk delivery.
it('uses the project default target on tasks and bugs split from an untagged Story', async () => {
  await channels.reconcileProjectChannels(['wrenyard'])
  const story = make('story', undefined, 'wrenyard')
  const caller = board(b => openPlanner(b, story.key))
  await rpc.invoke('ticket.syncPlanned', { key: story.key, summary: '还需要修正导出。',
    tasks: [{ title: 'Add the total row' }, { type: 'bug', title: 'Fix the column order' }] }, caller)
  const tasks = await rpc.invoke('ticket.list', { parent: story.key }) as TicketView[]
  expect(tasks.map(task => task.type)).toEqual(['task', 'bug'])
  for (const task of tasks) {
    const saved = JSON.parse(readFileSync(join(root, 'tickets', `${task.key}.json`), 'utf8'))
    expect(saved).toMatchObject({ labels: ['export'], status: 'todo' })
    expect(saved).not.toHaveProperty('deliver_to')
  }
})

// Source: sync audit and runtime alignment report, avoiding duplicate plans for unfinished work.
it('rejects a duplicate plan atomically and records the covering task in the revised summary', async () => {
  await channels.reconcileProjectChannels(['reports'])
  const parent = make('story'), leaf = make('story', parent.key)
  const newTask = { title: 'Export CSV headings', parent: leaf.key }
  const existing = board(b => b.create({ type: 'task', title: 'Export CSV totals', project: 'reports', parent: leaf.key }))
  const completed = board(b => b.create({ type: 'task', title: newTask.title, project: 'reports', parent: leaf.key }))
  board(b => {
    b.move(completed.key, 'in_progress', 'local')
    recordMerge(b, completed.key)
  })
  const caller = board(b => openPlanner(b, parent.key))
  const plan = { key: parent.key, summary: '导出需要补齐。' }
  for (const [duplicate, message] of [
    [{ title: 'export  csv totals', parent: leaf.key }, existing.key],
    [newTask, newTask.title],
  ] as const) {
    await expect(rpc.invoke('ticket.syncPlanned', { ...plan, tasks: [newTask, duplicate] }, caller)).rejects.toMatchObject({
      data: { code: 'duplicate_sync_task' }, message: expect.stringContaining(message),
    })
    expect(board(b => b.view(parent.key)).sync_round?.planned_at).toBeUndefined()
    expect(board(b => b.view(leaf.key)).story_tasks?.map(task => task.key)).toEqual([existing.key, completed.key])
  }
  const summary = `导出合计已由 ${existing.key} 覆盖。`
  const revised = await rpc.invoke('ticket.syncPlanned', { ...plan, summary, tasks: [newTask] }, caller) as TicketView
  expect(revised.history.at(-1)).toMatchObject({ field: 'sync_round', reason: summary })
  const active = board(b => b.view(leaf.key)).story_tasks?.filter(task => task.status !== 'done')
  expect(active?.map(task => task.title)).toEqual([existing.title, newTask.title])
})

it.each(['reports', 'My_Project', 'a'.repeat(60), '---'])('SOB_1i preserves the root project in its bot ID (%s)', root => {
  expect(projectBotId(root)).toBe(`${root}-bot`)
})
