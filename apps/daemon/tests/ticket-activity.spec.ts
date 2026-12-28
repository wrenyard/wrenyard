import { recordMerge } from '../../../tests/spec/_ticket-delivery.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TicketActivityParams, TicketActivityResult } from '@wrenyard/protocol/daemon'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

let workspace: string
let rpc: RpcRouter
let budget: Awaited<ReturnType<typeof fixedBudget>>
let runtime: AgentExecutor
let service: TicketRouterService
let channels: ChannelStore
let decision: { channelId: string; messageId: string };
let keys: { completed: string; rework: string; review: string; closed: string }
const at = (hour: number) => new Date(`2026-01-09T${String(hour).padStart(2, '0')}:00:00Z`)
const activity = (params: TicketActivityParams = {}) => rpc.invoke('ticket.activity', params) as Promise<TicketActivityResult>

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'activity-spec-'))
  const stateRoot = join(workspace, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(at(8))
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace } }, { configDir: workspace })
  channels = new ChannelStore({ stateRoot, workspaceRoot: workspace })
  await channels.reconcileProjectChannels(['design'])
  const bridge = new ChannelTicketBridge(workspace, channels, error => { throw error })
  budget = await fixedBudget()
  runtime = new AgentExecutor({ readConfig: config })
  service = new TicketRouterService(workspace, config, budget, runtime, bridge)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, config)

  const mutate = <T,>(hour: number, action: (board: TicketBoard) => T) => {
    vi.setSystemTime(at(hour))
    return TicketBoard.run(workspace, false, action)
  }
  keys = mutate(9, board => {
    const completed = board.create({ title: 'Export reports', type: 'task', status: 'todo' }).key
    const rework = board.create({ title: 'Validate reports', type: 'task', status: 'todo' }).key
    const review = board.create({ title: 'Review design', type: 'story', project: 'design', status: 'todo' }).key
    const closed = board.create({ title: 'Duplicate report', type: 'bug', status: 'todo' }).key
    const epic = board.create({ title: 'Reports', type: 'epic', status: 'todo' }).key
    board.move(epic, 'in_progress', 'local')
    return { completed, rework, review, closed }
  })
  mutate(10, board => board.move(keys.completed, 'in_progress', 'local'))
  mutate(11, board => {
    board.move(keys.rework, 'in_progress', 'local')
  })
  mutate(12, board => {
    recordMerge(board, keys.completed)
  })
  mutate(13, board => board.move(keys.review, 'in_progress', 'local'))
  mutate(15, board => board.move(keys.closed, 'cancelled', 'local', 'Duplicate', 'duplicate', true))
  const channel = (await channels.getChannelByRootProject('design'))!
  const message = await channels.postCard({ channelId: channel.id, authorId: channel.ownerBotId, authorKind: 'bot',
    card: { kind: 'decision', ticketKey: keys.review, decisionId: 'design', prompt: 'Approve design?', options: [{ id: 'ok', label: 'Approve' }] } })
  decision = { channelId: channel.id, messageId: message.id }
})

afterEach(async () => {
  await service.stop()
  await runtime.shutdown()
  budget.close()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  await rm(workspace, { recursive: true, force: true })
})

// Activity feed specification ACT_1a and the December 4 notification decision.
it('projects completions and current human reviews without historical starts', async () => {
  const { items } = await activity({ workspace })
  expect(items.map(item => [item.ticketKey, item.kind, item.at])).toEqual([
    [keys.review, 'review', at(13).toISOString()],
    [keys.completed, 'done', at(12).toISOString()],
  ])
  expect(items.find(item => item.kind === 'review')).toMatchObject({ title: 'Review design', ticketType: 'story', detail: '待验收' })
  expect(await activity()).toEqual({ items, readState: { lastReadAt: new Date(0).toISOString(), readIds: [] } })
})

it('projects all five completion types including a manually completed Epic', async () => {
  vi.setSystemTime(at(16))
  TicketBoard.run(workspace, false, board => {
    const epic = board.create({ type: 'epic', title: 'Reports' })
    const story = board.create({ type: 'story', parent: epic.key, title: 'Export' })
    const task = board.create({ type: 'task', parent: story.key, title: 'CSV export' })
    const subtask = board.create({ type: 'subtask', parent: task.key, title: 'Columns' })
    const bug = board.create({ type: 'bug', parent: story.key, title: 'Encoding' })
    expect(() => board.completeBranch(epic.key, 'local')).toThrow('ticket.deliver')
    for (const { key } of [subtask, task, bug]) {
      board.move(key, 'in_progress', 'local')
      expect(() => board.move(key, 'done', 'local')).toThrow('ticket.deliver')
      recordMerge(board, key)
    }
    board.completeBranch(epic.key, 'local')
  })
  const { items } = await activity({ since: at(16).toISOString() })
  expect(items.map(item => item.ticketType).sort()).toEqual(['bug', 'epic', 'story', 'subtask', 'task'])
  expect(items.every(item => item.kind === 'done' && item.detail === '已完成')).toBe(true)
})

// Activity feed specification ACT_1b.
it('applies the cutoff and limit and removes reviews that no longer need a decision', async () => {
  expect((await activity({ since: at(12).toISOString() })).items).toHaveLength(2)
  expect((await activity({ since: at(12).toISOString(), limit: 1 })).items.map(item => item.ticketKey)).toEqual([keys.review])
  await channels.answerDecision(decision.channelId, decision.messageId, 0, 'ok')
  expect((await activity({ since: at(12).toISOString() })).items.map(item => item.kind)).toEqual(['done'])
  await expect(activity({ since: 'invalid' })).rejects.toMatchObject({ code: -32602 })
})
