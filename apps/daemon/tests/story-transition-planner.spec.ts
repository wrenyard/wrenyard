import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketView } from '../lib/core/ticket/types.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { agentToolSpecs, createAgentToolRunner, type AgentToolContext } from '../lib/daemon/services/bot-agents/tools.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { installFakePi } from './fake-pi.ts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

let root: string
let rpc: RpcRouter
let runtime: AgentExecutor
let service: TicketRouterService
let channels: ChannelStore
let bridge: ChannelTicketBridge
let sessions: TicketSessionService
let owner: BotAgentKernel | undefined

const board = <T,>(action: (store: TicketBoard) => T) => TicketBoard.run(root, false, action)
const create = (type: 'epic' | 'story' | 'task', project: string | null = 'reports', parent?: string) =>
  board(store => store.create({ type, title: `${type} for export`, project, parent, status: type === 'story' || type === 'epic' ? 'backlog' : 'todo' })).key
const view = (key: string) => board(store => store.view(key))

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'story-transition-planner-')))
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  const role = { model: 'fixture/model', reasoningEffort: 'low' as const }
  const readConfig = () => normalizeWrenyardServiceConfig({ models: { default: role, worker: role, planner: role, reviewer: role, bots: role } }, { configDir: root })
  const executable = installFakePi(root)
  const budget = await fixedBudget(4)
  runtime = new AgentExecutor({ readConfig, budget, resolveExecutable: async () => executable })
  channels = new ChannelStore({ workspaceRoot: root, stateRoot: join(root, 'state') })
  bridge = new ChannelTicketBridge(root, channels, error => { throw error })
  service = new TicketRouterService(root, readConfig, budget, runtime, bridge)
  sessions = new TicketSessionService(root, service.engine.projects, runtime, readConfig)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, readConfig, undefined, sessions)
  registerChannelHandlers(rpc, channels, bridge)
  await sessions.planners.pause()
})

afterEach(async () => {
  await owner?.stop()
  owner = undefined
  await service.stop()
  await runtime.shutdown()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

const transition = (key: string, actor?: string, reason?: string) => rpc.invoke('ticket.transition', { key, to: 'in_progress', ...(actor && { actor }), ...(reason && { reason }) }) as Promise<TicketView>
const plannerSessions = (key: string) => view(key).sessions?.filter(session => session.kind === 'planner') ?? []

it('ST-1 starts one planner for a human Story transition silently and records reopen reasons', async () => {
  await channels.reconcileProjectChannels(['reports'])
  const channel = (await channels.getChannelByRootProject('reports'))!
  const fresh = create('story')
  const started = await transition(fresh, undefined, '开始拆分')
  expect(started).toMatchObject({ status: 'in_progress', sync_round: { requested_by: 'local' }, sessions: [
    { kind: 'planner', status: 'queued', origin: { by: 'user' }, planner: { request: { reason: '开始拆分' } } },
  ] })
  expect(started.sync_thread).toBeUndefined()
  expect((await channels.listMessages({ channelId: channel.id })).messages).toEqual([])

  const completed = create('story')
  const completedStart = await transition(completed)
  await sessions.interrupt(completed, completedStart.sessions!.find(session => session.kind === 'planner')!.sessionId)
  await rpc.invoke('ticket.transition', { key: completed, to: 'done' })
  await expect(rpc.invoke('ticket.reopen', { key: completed, reason: '重新核对完成项' })).rejects.toThrow('Story 流转为强制单向')

  const cancelled = create('story')
  const cancelledStart = await transition(cancelled)
  await sessions.interrupt(cancelled, cancelledStart.sessions!.find(session => session.kind === 'planner')!.sessionId)
  await rpc.invoke('ticket.transition', { key: cancelled, to: 'cancelled', reason: '暂时取消' })
  await expect(rpc.invoke('ticket.reopen', { key: cancelled, reason: '恢复执行' })).rejects.toThrow('Story 流转为强制单向')
})

it('ST-2 starts a planner for a runnable project channel Bot', async () => {
  await channels.reconcileProjectChannels(['reports'])
  const channel = (await channels.getChannelByRootProject('reports'))!
  const kernel = createBotAgentKernel({ workspaceRoot: root, workspaceBotsDir: join(root, 'bots'), deviceBotsDir: join(root, 'device'),
    stateDir: join(root, 'state', 'bots'), channels, rpc, piRuntime: runtime, log: () => {} })
  owner = kernel
  await kernel.ensureProjectBot('reports')
  await kernel.start()
  bridge.botRunnable = kernel.runnable
  const key = create('story')
  const run = createAgentToolRunner({ rpc })
  const ctx = { botId: channel.ownerBotId, workspaceRoot: root, channel: { channelId: channel.id },
    currentProjectScope: async () => new Set(['reports']), currentPermissions: async () => [] } as unknown as AgentToolContext
  const outcome = await run({ name: 'ticket_start', arguments: JSON.stringify({ key }) }, ctx)
  expect(outcome.status).toBe('done')
  expect(plannerSessions(key)).toMatchObject([{ status: 'queued', origin: { by: 'bot', id: channel.ownerBotId } }])
  expect(view(key).sync_thread).toBeUndefined()
  expect((await channels.listMessages({ channelId: channel.id })).messages).toEqual([])
  expect(agentToolSpecs([]).map(tool => tool.name)).toContain('ticket_start')
})

it('ST-3 makes repeated and concurrent Story starts idempotent', async () => {
  const repeated = create('story')
  await transition(repeated)
  const again = await transition(repeated)
  expect(again.status).toBe('in_progress')
  expect(plannerSessions(repeated)).toHaveLength(1)

  const concurrent = create('story')
  const results = await Promise.all([transition(concurrent), transition(concurrent)])
  expect(results.every(result => result.status === 'in_progress')).toBe(true)
  expect(plannerSessions(concurrent)).toHaveLength(1)
})

it('ST-4 excludes unbound tickets, Epics, ancestor settlement and internal actors', async () => {
  const unbound = create('story', null)
  await transition(unbound)
  const epic = create('epic')
  await transition(epic)
  const story = create('story')
  const task = create('task', 'reports', story)
  await rpc.invoke('ticket.transition', { key: task, to: 'in_progress', actor: 'router' })
  await transition(story, 'router')
  expect(plannerSessions(unbound)).toEqual([])
  expect(plannerSessions(epic)).toEqual([])
  expect(plannerSessions(story)).toEqual([])
})

it('ST-5 keeps the Story in progress when the planner service is unavailable', async () => {
  const key = create('story')
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  service.ticketSessions = undefined
  const result = await service.operations['ticket.transition']({ key, to: 'in_progress' }) as TicketView
  expect(result).toMatchObject({ key, status: 'in_progress' })
  expect(plannerSessions(key)).toEqual([])
  expect(warning).toHaveBeenCalledWith(expect.stringContaining(`automatically dispatch planner for ${key}`), expect.anything())
  warning.mockRestore()
})
