// Story intent protection, human-only Epic editing and proposals stored by older versions.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { encodeFrame, JsonRpcClient } from '@wrenyard/control/transport'
import type { ChannelRecord } from '@wrenyard/protocol/channel'
import { handleTicket } from '../../cli/src/commands/ticket.mts'
import { WrenyardClient } from '../lib/control/client.mts'
import * as ipc from '../lib/control/ipc-client.mts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { createAgentToolRunner, type AgentToolContext } from '../lib/daemon/services/bot-agents/tools.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { pendingChannelEvents } from '../lib/core/ticket/channel-events.mts'
import { channelEventsPath } from '../lib/core/ticket/persistence.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

let root: string, rpc: RpcRouter, channels: ChannelStore, channel: ChannelRecord
let bridge: ChannelTicketBridge, tickets: TicketRouterService, runtime: PiRuntimeService, key: string
const role = { model: 'example/worker', reasoningEffort: 'low' }
const config = () => normalizeWrenyardServiceConfig({ workspace: { root }, models: { default: role, worker: role, bots: role } }, { configDir: root })
const spec = { id: 'CSV', feature: 'Export', rule: 'Format', example: 'Comma separated', kind: 'example' as const, status: 'pending' as const }
const call = <M extends WrenyardMethod,>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
const get = () => call('ticket.get', { key })
const errorCode = (code: string) => ({ data: { code } })
const epicEditMessage = 'Epic 必须由人亲自编辑'
const tool = (name: string, args: object, wakeSource?: AgentToolContext['wakeSource'], botId = 'reports-bot') =>
  createAgentToolRunner({ rpc })({ name, arguments: JSON.stringify(args) },
    { botId, wakeSource, workspaceRoot: root, currentProjectScope: async (): ReturnType<AgentToolContext['currentProjectScope']> => new Set(['reports']),
      currentPermissions: async (): ReturnType<AgentToolContext['currentPermissions']> => [], channel: { channelId: channel.id } } as AgentToolContext)
const click = (messageId: string, optionId: string) => call('channel.card.action', { channelId: channel.id, messageId, action: 'resolve_decision', optionId })
const thread = (threadRootId: string) => call('channel.thread.list', { channelId: channel.id, threadRootId })

function bind() {
  channels = new ChannelStore({ workspaceRoot: root, stateRoot: join(root, 'state') })
  bridge = new ChannelTicketBridge(root, channels, () => {})
  tickets = new TicketRouterService(root, config, budget, runtime, bridge, undefined, id => ['reports-bot', 'peer'].includes(id))
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, tickets, runtime, config)
  registerChannelHandlers(rpc, channels, bridge)
}
let budget: Awaited<ReturnType<typeof fixedBudget>>

beforeEach(async () => {
  budget = await fixedBudget(1)
  root = realpathSync(mkdtempSync(join(tmpdir(), 'intent-')))
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  const project = join(root, 'projects', 'reports')
  mkdirSync(project, { recursive: true })
  const checkout = join(root, 'checkout')
  writeFileSync(join(project, 'reports.fmproj'), JSON.stringify({ name: 'reports', description: 'Reports', hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
  runtime = new PiRuntimeService({ readConfig: config, resolveExecutable: async () => join(root, 'model.mjs') })
  bind()
  await channels.reconcileProjectChannels(['reports'])
  channel = (await channels.getChannelByRootProject('reports'))!
  const story = await call('ticket.create', { title: '导出报告', type: 'story', project: 'reports', spec_tests: [spec], labels: ['export'] })
  key = story.key
})
afterEach(async () => {
  await runtime.shutdown()
  await tickets.stop()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

it('ILP_1a freezes intent at every write entry while execution and delivery continue', async () => {
  const actor = 'worker:12345678'
  const denied = errorCode('forbidden_actor')
  for (const patch of [{ title: '改名' }, { description: '## 验收标准\n显示报告' }, { human_input: '原话' }, { type: 'task' }, { parent: null },
    { acceptance: { mode: 'custom', command: 'test' } }, { addPaths: ['report.md'] }, { removePaths: ['report.md'] }, { specs: { replace: true } }]) {
    await expect(rpc.invoke('ticket.update', { key, actor, ...patch, labels: [] })).rejects.toMatchObject(denied)
  }
  for (const method of ['ticket.unlink', 'ticket.links']) await expect(rpc.invoke(method, { key, parent: null, actor })).rejects.toMatchObject(denied)
  await expect(call('ticket.link', { key, parent: key, actor })).rejects.toMatchObject(denied)
  for (const specs of [{ add: [spec] }, { remove: [spec.id] }]) await expect(call('ticket.spec', { key, actor, specs })).rejects.toMatchObject(denied)
  await expect(rpc.invoke('ticket.spec', { key, actor, specs: { changes: [{ id: spec.id, command: 'changed' }] } })).rejects.toThrow()
  expect((await get()).labels).toEqual(['export'])
  await call('ticket.update', { key, title: '人工修订' })
  await call('ticket.update', { key, actor, addLabels: ['export'] })
  await call('ticket.comment', { key, author: actor, body: '验证导出结果' })
  await tickets.ticketSessions!.planners.pause()
  const dispatch = await call('ticket.transition', { key, to: 'in_progress' })
  const planner = dispatch.sessions?.find(session => session.kind === 'planner')
  if (!planner) throw new Error('Planner session was not queued')
  const sessionId = planner.sessionId
  await TicketBoard.mutateAsync(root, board => board.updateSession(key, { sessionId, status: 'running' }, 'session'))
  await call('ticket.spec', { key, actor, specs: { changes: [{ id: spec.id, status: 'passed', evidence: 'CSV' }] } })
  await expect(call('ticket.deliver', { key, actor })).rejects.toMatchObject(errorCode('delivery_gate_unmet'))
  await expect(rpc.invoke('ticket.update', { key, title: '导出选中的列' }, { actor: `planner:${key}`, plannerSessionId: sessionId }))
    .rejects.toMatchObject(errorCode('story_immutable'))
  expect(await rpc.invoke('ticket.syncPlanned', { key, summary: '已对齐 CSV 导出。' }, { actor: `planner:${key}`, plannerSessionId: sessionId }))
    .toMatchObject({ status: 'in_progress', syncState: undefined, title: '人工修订' })
})

it('ignores retired fields on disk and preserves human edits and transitions', async () => {
  const path = join(root, 'tickets', `${key}.json`)
  const stored = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...stored, lock: { locked_by: 'local' } }))
  expect(await get()).not.toHaveProperty('lock')
  await call('ticket.update', { key, actor: 'human', title: '人工修订' })
  expect(await call('ticket.transition', { key, to: 'in_progress' })).toMatchObject({ title: '人工修订', status: 'in_progress' })
  expect(JSON.parse(readFileSync(path, 'utf8'))).not.toHaveProperty('lock')
})

it('binds managed CLI updates to the agent and allows a local human edit', async () => {
  vi.spyOn(ipc, 'connectIpcWrenyardClient').mockImplementation(async () => {
    const client = new JsonRpcClient({ handshake: false, transport: {
      async send(frame) { client.handleIncoming(encodeFrame(await rpc.handleMessage(JSON.parse(frame)))) },
    } })
    return new WrenyardClient(client)
  })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const epic = await call('ticket.create', { type: 'epic', title: '报告' })
  for (const [scope, actor] of [['agent', undefined], [undefined, 'bot:peer'], [undefined, `planner:${key}`]]) {
    vi.stubEnv('WRENYARD_SCOPE', scope)
    vi.stubEnv('WRENYARD_AGENT_ACTOR', actor)
    expect(await handleTicket(['update', key, '--title', '直接修改'])).toBe(1)
    expect(errors).toHaveBeenLastCalledWith(expect.stringContaining('forbidden_actor'))
    expect(await handleTicket(['update', epic.key, '--title', '直接修改'])).toBe(1)
    expect(errors).toHaveBeenLastCalledWith(expect.stringContaining('epic_requires_human'))
    expect(await handleTicket(['update', key, '--title', '直接修改', '--actor=local'])).toBe(1)
    expect(errors).toHaveBeenLastCalledWith(expect.stringContaining('forbidden_actor'))
  }
  expect((await get()).title).toBe('导出报告')
  vi.stubEnv('WRENYARD_SCOPE', undefined)
  vi.stubEnv('WRENYARD_AGENT_ACTOR', undefined)
  expect(await handleTicket(['update', key, '--title', '人工修订'])).toBe(0)
  expect((await get()).title).toBe('人工修订')
})

it('refuses Story and Epic edits by other bots and managed actors', async () => {
  const epic = await call('ticket.create', { type: 'epic', title: '报告' })
  for (const actor of ['reports-bot', 'peer', 'router', 'bot', 'worker', 'planner', 'reviewer', 'bot:reports-bot', `planner:${key}`, 'worker:12345678']) {
    if (actor !== 'bot:reports-bot') await expect(call('ticket.update', { key, actor, title: '修订' })).rejects.toMatchObject(errorCode('forbidden_actor'))
    await expect(call('ticket.update', { key: epic.key, actor, title: '修订' })).rejects.toMatchObject(errorCode('epic_requires_human'))
  }
  await expect(rpc.invoke('ticket.update', { key, title: '修订' }, { actor: 'reports-bot' })).rejects.toMatchObject(errorCode('forbidden_actor'))
  for (const actor of ['reports-bot', 'bot:reports-bot', `story-bot:${key}`, 'worker:12345678']) {
    await expect(rpc.invoke('ticket.update', { key, actor: 'local', title: '修订' }, { actor })).rejects.toMatchObject(errorCode('forbidden_actor'))
    await expect(rpc.invoke('channel.card.action', { channelId: channel.id, messageId: 'decision', action: 'resolve_decision', optionId: 'accept' }, { actor })).rejects.toMatchObject(errorCode('forbidden_actor'))
  }
})

it.each(['user', 'routine'] as const)('ILP_1h rejects Epic intent edits on a %s wake', async wakeSource => {
  const epic = await call('ticket.create', { type: 'epic', title: '报告计划', project: 'reports', spec_tests: [spec] })
  const { key } = epic
  const actor = 'bot:reports-bot'
  const denied = { ...errorCode('epic_requires_human'), message: epicEditMessage }
  const specs = { replace: true, add: [{ ...spec, example: 'Tab separated' }] }
  for (const patch of [{ title: '调整报告计划' }, { description: '更新报告范围' }, { specs }]) {
    await expect(rpc.invoke('ticket.update', { key, actor, ...patch }, { actor, wakeSource })).rejects.toMatchObject(denied)
    expect(await tool('ticket_update', { key, ...patch }, wakeSource)).toEqual({ status: 'failed', result: epicEditMessage })
  }
  await expect(rpc.invoke('ticket.spec', { key, actor, specs }, { actor, wakeSource })).rejects.toMatchObject(denied)
  await expect(rpc.invoke('ticket.link', { key, actor, parent: epic.key }, { actor, wakeSource })).rejects.toMatchObject(denied)
  expect(await call('ticket.get', { key })).toMatchObject({ title: epic.title, description: epic.description, spec_tests: epic.spec_tests, history: epic.history })
})

// Channel ask_question and tiered Bot authority contract.
it('keeps stored proposals readable, expires unanswered cards and never applies them', async () => {
  const proposal = (id: string, status: string) => ({ id, author: 'reports-bot', created_at: '2026-12-01T00:00:00.000Z', summary: '只导出用户选中的列',
    impact: ['保留当前选择的列'], reason: '保留用户选择的列。', original: { title: '导出报告' }, changes: { title: '导出选中的列' },
    base_intent_hash: 'hash', base_type: 'story', base_parent: null, status, decision_id: `${key}-${id}`, channel_id: channel.id })
  const proposals = [proposal('prop-1', 'accepted'), proposal('prop-2', 'pending')]
  const path = join(root, 'tickets', `${key}.json`)
  const before = JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), proposals })
  writeFileSync(path, before)
  const message = ({ id, decision_id }: { id: string; decision_id: string }) => ({ id: decision_id, channelId: channel.id, authorKind: 'bot', authorId: 'reports-bot',
    text: '', createdAt: '2026-12-01T00:00:00.000Z', cards: [{ kind: 'decision', decisionId: decision_id, ticketKey: key, prompt: '只导出用户选中的列',
      options: [['accept', '同意修改'], ['retired', '旧选项'], ['reject', '保持原样']].map(([decision, label]) => ({ id: decision, label,
        action: { type: 'ticket.proposal.resolve', proposalId: id, decision } })) }] })
  const [settled, waiting] = proposals.map(message)
  mkdirSync(join(channels.dir, 'messages'), { recursive: true })
  writeFileSync(join(channels.dir, 'messages', `${channel.id}.jsonl`), [settled, waiting,
    { type: 'decision_resolved', messageId: settled.id, cardIndex: 0, optionId: 'accept_once' },
    { id: 'reply', channelId: channel.id, threadRootId: waiting.id, authorKind: 'user', authorId: 'user', text: '再想想', createdAt: '2026-12-02T00:00:00.000Z' },
  ].map(line => `${JSON.stringify(line)}\n`).join(''))
  bind()

  const ticket = await get()
  expect(ticket).toMatchObject({ title: '导出报告', proposals })
  expect(ticket.needsHumanDecision).toBeFalsy()
  expect(ticket.decisionCard).toBeUndefined()
  const options = [{ id: 'accept', label: '同意修改' }, { id: 'reject', label: '保持原样' }]
  expect((await thread(settled.id)).root.cards![0]).toMatchObject({ resolvedOptionId: 'accept', options })
  expect(await thread(waiting.id)).toMatchObject({ root: { cards: [{ resolvedOptionId: 'stale', options }] }, replies: [{ text: '再想想' }] })
  await expect(click(waiting.id, 'accept')).rejects.toMatchObject(errorCode('card_invalid'))
  expect(readFileSync(path, 'utf8')).toBe(before)
})

it('acknowledges proposal events queued by an older version without posting them', async () => {
  const card = { kind: 'ticket', ticketKey: key, title: '导出报告', project: 'reports', status: 'backlog', specSummary: { passed: 0, total: 1 } } as const
  const events = [{ id: `${key}-prop-1`, channelId: channel.id, ticket: card, proposalCard: { author: 'reports-bot', card: {} } },
    { id: `${key}-prop-1-result`, channelId: channel.id, ticket: card, reason: '同意修改', proposalResult: { decisionId: `${key}-prop-1`, optionId: 'accept' } }]
  const path = channelEventsPath(join(root, 'tickets'))
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(events))
  await bridge.flush()
  expect(await pendingChannelEvents(root)).toEqual([])
  expect((await call('channel.message.list', { channelId: channel.id })).messages).toEqual([])
})

it('rejects the retired proposal methods and card actions', async () => {
  for (const method of ['ticket.proposal.create', 'ticket.proposal.resolve']) await expect(rpc.invoke(method, { key })).rejects.toThrow()
  expect(await tool('ticket_proposal_create', { key }, 'user')).toMatchObject({ status: 'failed' })
  await expect(rpc.invoke('channel.card.post', { channelId: channel.id, authorKind: 'bot', authorId: 'reports-bot', card: { kind: 'decision', decisionId: 'choice',
    ticketKey: key, prompt: '是否修改？', options: [{ id: 'accept', label: '同意修改', action: { type: 'ticket.proposal.resolve', proposalId: 'prop-1', decision: 'accept' } }] } }))
    .rejects.toThrow()
})
