// Source: unified ticket status and work queue spec, sections 4.2 and 4.3.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ChannelRecord } from '@wrenyard/protocol/channel'
import type { RuntimeTodoRecord, TicketQueueRow, TicketRunState } from '@wrenyard/protocol/workspace'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import type { ResourceBudgetManager } from '../lib/core/resources/budget-manager.mts'
import { workerFiles } from '../lib/core/router/state-store.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketView } from '../lib/core/ticket/types.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { getWrenyardEventBus } from '../lib/events/event-bus.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

const project = 'reports'
const todoId = '1234abcd'
const start = Date.parse('2026-12-23T10:00:00Z')
let root: string, rpc: RpcRouter, kernel: BotAgentKernel, channels: ChannelStore, channel: ChannelRecord
let bridge: ChannelTicketBridge, tickets: TicketRouterService, runtime: AgentExecutor, budget: ResourceBudgetManager
let respond: (spec: AgentRunSpec) => Promise<string>
let changes: number
let failures: string[]
let stopObserving: () => void

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  root = await mkdtemp(join(tmpdir(), 'ticket-idle-'))
  const stateRoot = join(root, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  await mkdir(join(root, 'projects', project), { recursive: true })
  await writeFile(join(root, 'projects', project, `${project}.wyproj`), JSON.stringify({ name: project, description: project, hosts: { [hostname()]: root, beta: root } }))
  const config = normalizeWrenyardServiceConfig({ workspace: { root }, models: { default: { model: 'bot-model' } } }, { configDir: root })
  runtime = new AgentExecutor({ readConfig: () => config })
  respond = async () => '已处理。'
  vi.spyOn(runtime, 'run').mockImplementation(async (spec, options) => {
    const text = await respond(spec)
    options?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: text })
    const model = 'bot-model'
    return { runId: spec.meta.runId, pid: 0, model, subscribe: () => () => {}, cancel: async () => {},
      result: Promise.resolve({ status: 'completed' as const, finalText: text, exitCode: 0, model, reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false }) }
  })
  failures = []
  rpc = new RpcRouter()
  channels = new ChannelStore({ workspaceRoot: root, stateRoot })
  kernel = createBotAgentKernel({ workspaceRoot: root, workspaceBotsDir: join(root, 'bots'), deviceBotsDir: join(root, 'device'),
    stateDir: join(stateRoot, 'bots'), channels, rpc, piRuntime: runtime, log: (level, message) => { if (level === 'error') failures.push(message) } })
  bridge = new ChannelTicketBridge(root, channels, error => { throw error })
  bridge.wakeEscalation = (...args) => kernel.wakeEscalation(...args)
  budget = await fixedBudget()
  tickets = new TicketRouterService(root, () => config, budget, runtime, bridge)
  tickets.channelActivity = (...args) => kernel.ticketActivity(...args)
  registerTicketHandlers(rpc, tickets, runtime, () => config)
  registerProjectHandlers(rpc, { workspaceRoot: root })
  await channels.reconcileProjectChannels([project])
  channel = (await channels.getChannelByRootProject(project))!
  await kernel.ensureProjectBot(project)
  await kernel.start()
  changes = 0
  stopObserving = getWrenyardEventBus().subscribe({ handle(event) {
    if (event.kind === 'ticket.board_changed' && event.data?.workspace === root) changes++
  } })
})

afterEach(async () => {
  expect(failures).toEqual([])
  stopObserving()
  await tickets.stop()
  await kernel.stop()
  await runtime.shutdown()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

const board = <T,>(action: (store: TicketBoard) => T) => TicketBoard.run(root, false, action)

/** A managed ticket whose verified candidate waits for the project channel. */
function awaitingTicket(env?: string, sourceThreadId?: string): string {
  const candidate = 'c'.repeat(40)
  return board(store => {
    const { key } = store.create({ title: 'Export monthly totals', project, env, ...(sourceThreadId && { sourceChannelId: channel.id, sourceThreadId }) })
    store.claim(key, { todo_id: todoId, worktree_id: todoId, branch: `wrenyard/${todoId}` })
    store.handoff(key, candidate)
    store.recordReview(key, candidate, reviewIntentHash(store.view(key)), {
      whatChanged: 'Added totals', whatVerified: 'Gates finished', decisionNeeded: true, reason: 'Choose the layout',
    }, [])
    return key
  })
}

function claimedTicket(): string {
  return board(store => {
    const { key } = store.create({ title: 'Export monthly totals', project })
    store.claim(key, { todo_id: todoId, worktree_id: todoId, branch: `wrenyard/${todoId}` })
    return key
  })
}

/** The list summary and the detail carry the same signal. */
async function runState(key: string): Promise<TicketRunState | undefined> {
  const { rows } = await rpc.invoke('ticket.summaries', {}) as { rows: TicketQueueRow[] }
  const detail = await rpc.invoke('ticket.get', { key }) as TicketView
  const row = rows.find(item => item.key === key)!
  expect(row.run_state).toEqual(detail.run_state)
  return row.run_state
}

function writeTodo(key: string, fields: Partial<RuntimeTodoRecord> = {}) {
  const now = new Date().toISOString()
  const todo: RuntimeTodoRecord = { id: todoId, ticket_key: key, project, status: 'queued', attempt: 1, worktree_id: todoId, worktree_path: null,
    branch: `wrenyard/${todoId}`, base_sha: '', candidate_commit: null, verified_commit: null, merged_commit: null, error: null, blocked_reason: null,
    created_at: now, updated_at: now, worker: { client: 'pi', model: 'fixture/model', reasoning_effort: 'low', pid: null,
      started_at: null, finished_at: null, exit_code: null, ...workerFiles(key, todoId, 1) }, ...fields }
  tickets.engine.state.writeTodo(todo)
}

function deferred() {
  let resolve!: (text: string) => void
  const promise = new Promise<string>(done => { resolve = done })
  return { promise, resolve }
}

async function callTool(spec: AgentRunSpec, name: string, args: object) {
  const response = await fetch(spec.env!.WRENYARD_BOT_TOOL_URL!, { method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
    body: JSON.stringify({ id: name, name, arguments: JSON.stringify(args) }) })
  if (!response.ok) throw new Error(await response.text())
}

it('ST-2 reports no idle time while the project Bot, a queued wake or a background task of the topic still works', async () => {
  const turn = deferred(), followUp = deferred(), research = deferred()
  const started: string[] = []
  await kernel.updatePermission({ id: channel.ownerBotId, permission: 'agent', enabled: true })
  respond = async spec => {
    if (spec.meta.owner?.kind === 'ticket-bot') return '已收到。'
    if (spec.meta.owner?.kind === 'bot-task') { started.push('task'); return research.promise }
    if (spec.prompt.includes('Task result')) return '任务结论已处理。'
    if (spec.prompt.includes('Please check the totals')) {
      started.push('follow-up')
      await callTool(spec, 'load_tools', { groups: ['agent'] })
      await callTool(spec, 'agent', { op: 'start', project, task: 'Check the totals' })
      return followUp.promise
    }
    started.push('turn')
    return turn.promise
  }
  const { id: threadRootId } = await channels.postMessage({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId, text: 'Export discussion' })
  const key = awaitingTicket(undefined, threadRootId)
  const { updated_at } = board(store => store.view(key))
  await bridge.flush()
  const topic = { channelId: channel.id, threadRootId }
  await expect.poll(() => started).toEqual(['turn'])
  vi.setSystemTime(start + 300_000)
  expect(await runState(key)).toEqual({ phase: 'reviewing', topic })

  // The next wake of the topic waits behind the running turn.
  await channels.replyInThread({ channelId: channel.id, threadRootId, authorKind: 'user', authorId: 'user', text: 'Please check the totals' })
  turn.resolve('已看过。')
  await expect.poll(() => started).toEqual(['turn', 'follow-up', 'task'])
  expect(await runState(key)).toEqual({ phase: 'reviewing', topic })

  // The turn that started the background task is over, but its result is still to come.
  vi.setSystemTime(start + 600_000)
  followUp.resolve('我去查一下。')
  await expect.poll(() => kernel.busy).toBe(false)
  expect(await runState(key)).toEqual({ phase: 'reviewing', topic })

  vi.setSystemTime(start + 900_000)
  const before = changes
  research.resolve('Task result: totals match')
  await expect.poll(() => kernel.ticketActivity(key, topic).active).toBe(false)
  await expect.poll(() => kernel.busy).toBe(false)
  expect(await runState(key)).toEqual({ idle_since: new Date(start + 900_000).toISOString(), topic })
  expect(changes).toBeGreaterThan(before)
  expect(board(store => store.view(key)).updated_at).toBe(updated_at)

  // An open question already asks for a person.
  await channels.postCard({ channelId: channel.id, threadRootId, authorKind: 'bot', authorId: channel.ownerBotId,
    card: { kind: 'decision', decisionId: 'layout', ticketKey: key, prompt: 'Which layout?', options: [{ id: 'wide', label: 'Wide' }, { id: 'tall', label: 'Tall' }] } })
  expect(await runState(key)).toEqual({ topic })
})

it('ST-2 leaves the signal to the device that owns the ticket', async () => {
  const key = awaitingTicket('beta')
  vi.setSystemTime(start + 600_000)
  expect(await runState(key)).toBeUndefined()
})

it('ST-2 opens the topic a ticket was raised from before the planning thread of its Story', async () => {
  const post = async (text: string) => (await channels.postMessage({ channelId: channel.id, authorKind: 'system', authorId: 'system', text })).id
  const source = await post('Totals are missing'), planning = await post('Planning')
  const { raised, planned, foreign, missing } = board(store => {
    const raise = (sourceChannelId: string, sourceThreadId: string, parent?: string) => store.move(store.create({ title: 'Add totals', project,
      parent, sourceChannelId, sourceThreadId }).key, 'in_progress', 'local').key
    const story = store.create({ type: 'story', title: 'Export totals', project })
    store.bindSyncThread([story.key], channel.id, planning)
    return { raised: raise(channel.id, source), planned: raise(channel.id, source, story.key),
      foreign: raise('ch_other', source), missing: raise(channel.id, 'msg-on-another-device') }
  })
  const messages = async () => (await channels.listMessages({ channelId: channel.id })).messages.map(message => message.id)
  const before = await messages()
  const idle_since = new Date(start).toISOString()
  vi.setSystemTime(start + 61_000)
  for (const key of [raised, planned]) expect(await runState(key)).toEqual({ idle_since, topic: { channelId: channel.id, threadRootId: source } })
  // A topic in another channel, or one this device does not hold, opens nothing and creates nothing.
  for (const key of [foreign, missing]) expect(await runState(key)).toEqual({ idle_since })
  expect(await messages()).toEqual(before)
})

it('ST-2 opens the planning thread of the Story when the ticket never reported', async () => {
  const message = await channels.postMessage({ channelId: channel.id, authorKind: 'system', authorId: 'system', text: 'Planning' })
  const key = board(store => {
    const story = store.create({ type: 'story', title: 'Export totals', project })
    store.bindSyncThread([story.key], channel.id, message.id)
    const task = store.create({ title: 'Add totals', project, parent: story.key })
    return store.move(task.key, 'in_progress', 'local').key
  })
  expect(await runState(key)).toEqual({ idle_since: new Date(start).toISOString(), topic: { channelId: channel.id, threadRootId: message.id } })
})

it.each<[string, () => string]>([
  ['等待项目确认', () => {
    const key = awaitingTicket()
    tickets.engine.state.writeSlot({ todo_id: todoId, ticket_key: key, project, attempt: 1, started_at: new Date().toISOString(), continuation: true })
    return key
  }],
  ['准备执行', claimedTicket],
  ['等待单据助手处理', () => {
    const key = claimedTicket()
    board(store => store.recordGateFailure(key, { code: 'failed_spec_tests', detail: 'CSV test failed' }))
    return key
  }],
])('ST-3 counts idle time through the inferred stage %s', async (label, prepare) => {
  const key = prepare()
  writeTodo(key, { status: 'in_progress' })
  vi.setSystemTime(start + 600_000)
  expect((await rpc.invoke('ticket.get', { key }) as TicketView).live_stage?.label).toBe(label)
  expect(await runState(key)).toEqual({ idle_since: new Date(start).toISOString() })
})

it('ST-3 does not count idle time while the ticket waits for machine capacity', async () => {
  const key = claimedTicket()
  writeTodo(key)
  tickets.engine.state.writeSlot({ todo_id: todoId, ticket_key: key, project, attempt: 1, started_at: new Date().toISOString(), continuation: false })
  expect(await runState(key)).toEqual({ idle_since: new Date(start).toISOString() })
  // Other Workers hold every place, so the Router refuses this one.
  const acquire = vi.spyOn(budget, 'tryAcquire').mockReturnValue(undefined)
  const before = changes
  await tickets.engine.tick({ model: 'fixture/model', reasoningEffort: 'low', workerTimeoutMs: 120_000 })
  expect(acquire).toHaveBeenCalledWith('pi-worker', expect.objectContaining({ ticketKey: key }))
  expect(changes).toBeGreaterThan(before)
  vi.setSystemTime(start + 600_000)
  expect(await runState(key)).toEqual({ phase: 'waiting' })
  expect((await rpc.invoke('ticket.get', { key }) as TicketView).live_stage?.label).toBe('等待设备计算资源')
})

it('ST-3 holds a cutover pause and starts an upstream cooldown only when it ends', async () => {
  const key = claimedTicket()
  board(store => store.addSession(key, { sessionId: `router-${todoId}-1`, kind: 'router-worker', model: 'fixture/model', origin: { by: 'router' } }, 'router'))
  const paused_at = new Date(start).toISOString()
  const pause = { phase: 'worker', paused_at, forced: false, elapsed_ms: 0 } as const
  writeTodo(key, { status: 'in_progress', paused: { ...pause, reason: 'cutover_paused' } })
  vi.setSystemTime(start + 600_000)
  expect(await runState(key)).toEqual({ phase: 'waiting' })
  expect((await rpc.invoke('ticket.get', { key }) as TicketView).live_stage?.label).toBe('等待设备计算资源')

  const resume_after = new Date(start + 900_000).toISOString()
  writeTodo(key, { status: 'in_progress', paused: { ...pause, reason: 'upstream_paused', pause_kind: 'upstream_quota', pause_detail: 'HTTP 429', resume_after, count: 1 } })
  expect(await runState(key)).toEqual({ phase: 'waiting', idle_since: resume_after })
  vi.setSystemTime(start + 1_200_000)
  writeTodo(key, { status: 'in_progress', paused: { ...pause, reason: 'upstream_paused', pause_kind: 'upstream_quota', pause_detail: 'HTTP 429', resume_after, count: 1 } })
  expect(await runState(key)).toEqual({ idle_since: resume_after })
})
