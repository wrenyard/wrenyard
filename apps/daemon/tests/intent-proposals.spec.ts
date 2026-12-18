// Story change proposals and human-only Epic editing.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { encodeFrame, JsonRpcClient } from '@wrenyard/control/transport'
import type { ChannelRecord } from '@wrenyard/protocol/channel'
import { handleTicket } from '../../cli/src/commands/ticket.mts'
import { WrenyardClient } from '../lib/control/client.mts'
import * as ipc from '../lib/control/ipc-client.mts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { createAgentToolRunner, type AgentToolContext } from '../lib/daemon/services/bot-agents/tools.mts'
import { channelTargets } from '../lib/daemon/services/bot-agents/group.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { fixedBudget } from './resource-fixtures.ts'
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
const copy = { summary: '只导出用户选中的列', impact: ['保留当前选择的列', '让报告更容易核对'], reason: '保留用户选择的列。' }
const propose = (title = '导出选中的列') => call('ticket.proposal.create', { key, changes: { title }, actor: 'bot:reports-bot', ...copy })
const errorCode = (code: string) => ({ data: { code } })
const epicProposalMessage = 'Epic 不可提议，必须由人亲自编辑'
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
  const denied = errorCode('intent_change_requires_proposal')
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
  await expect(call('ticket.startSync', { key, actor })).rejects.toMatchObject(errorCode('forbidden_actor'))
  await tickets.ticketSessions!.planners.pause()
  const dispatch = await call('ticket.startSync', { key })
  expect(dispatch).toMatchObject({ ticket: { syncState: 'syncing' } })
  await TicketBoard.mutateAsync(root, board => board.updateSession(key, { sessionId: dispatch.sessionId, status: 'running' }, 'session'))
  await call('ticket.spec', { key, actor, specs: { changes: [{ id: spec.id, status: 'passed', evidence: 'CSV' }] } })
  await expect(call('ticket.deliver', { key, actor })).rejects.toMatchObject(errorCode('delivery_gate_unmet'))
  expect(await rpc.invoke('ticket.syncPlanned', { key, summary: '已对齐 CSV 导出。' }, { actor: `planner:${key}`, plannerSessionId: dispatch.sessionId }))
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
  for (const [scope, actor] of [['agent', undefined], [undefined, 'bot:reports-bot'], [undefined, `planner:${key}`]]) {
    vi.stubEnv('WRENYARD_SCOPE', scope)
    vi.stubEnv('WRENYARD_AGENT_ACTOR', actor)
    expect(await handleTicket(['update', key, '--title', '直接修改'])).toBe(1)
    expect(errors).toHaveBeenLastCalledWith(expect.stringContaining('intent_change_requires_proposal'))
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

it('requires human approval for registered bots and managed actors', async () => {
  const epic = await call('ticket.create', { type: 'epic', title: '报告' })
  for (const actor of ['reports-bot', 'peer', 'router', 'bot', 'worker', 'planner', 'reviewer', 'bot:reports-bot', `planner:${key}`, 'worker:12345678']) {
    await expect(call('ticket.update', { key, actor, title: '修订' })).rejects.toMatchObject(errorCode('intent_change_requires_proposal'))
    await expect(call('ticket.update', { key: epic.key, actor, title: '修订' })).rejects.toMatchObject(errorCode('epic_requires_human'))
  }
  await expect(rpc.invoke('ticket.update', { key, title: '修订' }, { actor: 'reports-bot' })).rejects.toMatchObject(errorCode('intent_change_requires_proposal'))
  for (const actor of ['reports-bot', 'bot:reports-bot', `story-bot:${key}`, 'worker:12345678']) {
    await expect(rpc.invoke('ticket.update', { key, actor: 'local', title: '修订' }, { actor })).rejects.toMatchObject(errorCode('forbidden_actor'))
    await expect(rpc.invoke('channel.card.action', { channelId: channel.id, messageId: 'decision', action: 'resolve_decision', optionId: 'accept' }, { actor })).rejects.toMatchObject(errorCode('forbidden_actor'))
  }
})

it.each(['user', 'ticket-trigger', 'routine', 'message', 'agent-task', 'onboarding', undefined] as const)('ILP_1c requires a proposal for a %s wake', async wake => {
  const edit = { key, title: '修订导出需求' }
  expect(await tool('ticket_update', edit, wake)).toMatchObject({ status: 'failed', result: expect.stringContaining('提案') })
  await expect(call('ticket.update', { ...edit, actor: 'bot:reports-bot' })).rejects.toMatchObject(errorCode('intent_change_requires_proposal'))
  expect((await get()).title).toBe('导出报告')
})

it('keeps Story enrichment pending human approval', async () => {
  bridge.wakeEnrichment = async () => true
  const story = await call('ticket.create', { type: 'story', project: 'reports', human_input: '导出报告' })
  const actor = 'bot:reports-bot'
  const context = { actor, enrichment: { key: story.key, requestedAt: story.meta!.enrichment!.requested_at, deadline: Date.now() + 10000 } }
  const changes = { title: '导出选中的列', description: '## 验收标准\n显示报告' }
  await expect(rpc.invoke('ticket.update', { key: story.key, ...changes }, context)).rejects.toMatchObject(errorCode('intent_change_requires_proposal'))
  await rpc.invoke('ticket.proposal.create', { key: story.key, changes, ...copy }, context)
  const pending = await call('ticket.get', { key: story.key })
  expect(pending).toMatchObject({ title: story.title, description: '', needsHumanDecision: true, meta: { enrichment: { status: 'done' } } })
  await click(pending.proposals![0].decision_id, 'accept')
  expect(await call('ticket.get', { key: story.key })).toMatchObject(changes)
})

it('ILP_1d admits only meaningful owner proposals and projects the card on an active Story', async () => {
  const changes = { title: '导出选中的列' }
  const input = { key, changes, ...copy, actor: 'bot:reports-bot' }
  for (const actor of ['local', 'human', 'reports-bot', 'bot:peer', 'worker:12345678', `story-bot:${key}`]) {
    await expect(call('ticket.proposal.create', { ...input, actor })).rejects.toMatchObject(errorCode('forbidden_actor'))
  }
  for (const invalid of [{}, { labels: [] }, { type: 'bug' }, { spec_tests: [{ ...spec, evidence: 'passed' }] }, { spec_tests: [{ ...spec, status: 'passed' }] },
    { spec_tests: [spec] }, { title: '导出报告' }, { title: '更新 src/format.ts' }, { description: '正文缺少验收条件' }]) {
    await expect(rpc.invoke('ticket.proposal.create', { ...input, changes: invalid })).rejects.toThrow()
  }
  await expect(call('ticket.proposal.create', { ...input, reason: ' ' })).rejects.toThrow()
  const task = await call('ticket.create', { type: 'task', title: '准备报告', project: 'reports' })
  await expect(call('ticket.proposal.create', { ...input, key: task.key })).rejects.toMatchObject(errorCode('invalid_argument'))
  const feed = () => call('channel.message.list', { channelId: channel.id })
  const before = await feed()
  for (const project of ['reports', undefined]) {
    const epic = await call('ticket.create', { type: 'epic', title: '报告计划', project })
    await expect(call('ticket.proposal.create', { ...input, key: epic.key }))
      .rejects.toMatchObject({ ...errorCode('invalid_argument'), message: epicProposalMessage })
    if (project) {
      expect(await tool('ticket_proposal_create', { key: epic.key, changes, ...copy }, 'routine'))
        .toEqual({ status: 'failed', result: epicProposalMessage })
    }
    expect((await call('ticket.get', { key: epic.key })).proposals).toBeUndefined()
  }
  expect((await feed()).messages).toEqual(before.messages)
  await call('ticket.transition', { key, to: 'in_progress' })
  expect(await tool('ticket_proposal_create', { key, changes, ...copy }, 'routine')).toMatchObject({ status: 'done' })
  const [ticket] = await call('ticket.list', { type: ['story'] })
  const proposal = ticket.proposals![0]
  expect(proposal).toMatchObject({ id: expect.stringMatching(/^prop-[0-9a-f]{8}$/), original: { title: '导出报告' }, changes, status: 'pending', author: 'reports-bot' })
  const card = ticket.decisionCard!.card
  expect(ticket.needsHumanDecision).toBe(true)
  // PDC_1c. The actual channel message uses only the decision copy.
  expect(card).toMatchObject({ kind: 'decision', decisionId: proposal.decision_id, ticketKey: key, prompt: copy.summary, summary: copy.impact.join('；') })
  expect(card.options.map(o => o.label)).toEqual(['同意修改', '保持原样'])
  expect((await thread(proposal.decision_id)).root).toMatchObject({ text: '', cards: [card] })
  await expect(call('channel.card.post', { channelId: channel.id, authorKind: 'bot', authorId: 'reports-bot', card })).rejects.toMatchObject(errorCode('card_invalid'))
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

// Source: Plain-language proposal decision card specification, PDC_1a and PDC_1b.
async function expectRejectedCopy(patch: Record<string, unknown>) {
  const path = join(root, 'tickets', `${key}.json`)
  const before = readFileSync(path, 'utf8')
  const feed = () => call('channel.message.list', { channelId: channel.id })
  const { messages } = await feed()
  await expect(rpc.invoke('ticket.proposal.create', { key, changes: { title: '导出新的报表' }, ...copy, ...patch },
    { actor: 'bot:reports-bot' })).rejects.toMatchObject(errorCode('invalid_argument'))
  expect(readFileSync(path, 'utf8')).toBe(before)
  expect((await feed()).messages).toEqual(messages)
}

it.each([
  ['missing summary', { summary: undefined }], ['missing highlights', { impact: undefined }],
  ['empty highlights', { impact: [] }], ['blank highlight', { impact: ['  '] }],
  ['too many highlights', { impact: [...copy.impact, ...copy.impact] }],
] as const)('PDC_1a rejects %s before changing the ticket or posting to the channel', async (_name, patch) => {
  await propose()
  await expectRejectedCopy(patch)
})

it.each([
  ['long summary', { summary: '字'.repeat(41) }], ['short summary', { summary: '少于六字' }],
  ['non-Chinese summary', { summary: 'Export selected columns' }], ['multiline summary', { summary: '导出新版报表\n列名放在首行' }],
  ['long highlight', { impact: ['字'.repeat(61)] }], ['short highlight', { impact: ['太短了'] }],
  ['non-Chinese highlight', { impact: ['Faster export'] }], ['multiline highlight', { impact: ['保留列顺序\r\n支持快速核对'] }],
] as const)('PDC_1b rejects %s', async (_name, patch) => {
  await expectRejectedCopy(patch)
})

it.each([
  '+ 添加一个新字段', '- 删除旧的配置项', '@@ 变更导出方式', '保留列名 # 调整导出方式', '```示例代码```', '~~~围栏示例~~~',
  '在此处调用 `save()`', '采用 const value = 1 作为结果', '| 要点表格 |', '改用 src/a.ts 文件', '打开 src/assets 目录',
  '保存到 C:\\temp\\output 文件夹', '保留 ST-1 验收功能', '调整 PDC_1a 验收规则',
])('PDC_1b rejects technical text in the summary and highlights: %s', async text => {
  await expectRejectedCopy({ summary: text })
  await expectRejectedCopy({ impact: [copy.impact[0], text] })
})

it('PDC_1b saves valid Chinese decision copy verbatim on a Story', async () => {
  // Self-contained minimal decision card spec §3.6 keeps the original quote in storage and in the channel explanation.
  const plain = { summary: '  把报告导出移到下一期  ', impact: ['「原：导出报告」→「改：先交付报表查看功能」', '接口还需  两周才能交付'] }
  await call('ticket.proposal.create', { key, changes: { title: '先交付报表查看功能' }, actor: 'bot:reports-bot', ...copy, ...plain })
  const stored = JSON.parse(readFileSync(join(root, 'tickets', `${key}.json`), 'utf8'))
  expect(stored.proposals).toMatchObject([{ ...plain, reason: copy.reason, status: 'pending' }])
  expect((await thread(stored.proposals[0].decision_id)).root.cards![0]).toMatchObject({ prompt: plain.summary.trim(), summary: plain.impact.join('；') })
})

it.each(['accept', 'reject'] as const)('ILP_1e records %s once across the RPC and card entrances', async decision => {
  const p = (await propose()).proposals![0]
  await expect(call('ticket.proposal.resolve', { key, proposalId: p.id, decision, actor: 'worker:12345678' })).rejects.toMatchObject(errorCode('forbidden_actor'))
  await expect(call('ticket.proposal.resolve', { key, proposalId: p.id, decision, actor: `story-bot:${key}` })).rejects.toMatchObject(errorCode('forbidden_actor'))
  // Channel unread dots, CUR_1e: the proposal result receipt does not create an unread message.
  expect((await call('channel.list', {})).unreadChannelIds).toEqual([channel.id])
  await call('channel.read.mark', { channelId: channel.id })
  await click(p.decision_id, decision)
  await call('ticket.proposal.resolve', { key, proposalId: p.id, decision })
  expect((await call('channel.list', {})).unreadChannelIds).toEqual([])
  const ticket = await get()
  expect(ticket.title).toBe(decision === 'reject' ? '导出报告' : '导出选中的列')
  expect(ticket.needsHumanDecision).toBeFalsy()
  expect(ticket.proposals![0]).toMatchObject({ original: { title: '导出报告' }, status: decision === 'reject' ? 'rejected' : 'accepted', resolved_by: 'local' })
  const t = await thread(p.decision_id)
  expect(t.root.cards![0]).toMatchObject({ resolvedOptionId: decision })
  expect(t.replies).toHaveLength(1)
  expect(channelTargets(channel, t.replies[0], [{ id: 'reports-bot', enabled: true, name: 'PM' }], 0)).toEqual(['reports-bot'])
})

it('ILP_1e expires superseded proposals without losing either decision receipt', async () => {
  await Promise.all([propose('第一种格式'), propose('第二种格式')])
  const [old, current] = (await get()).proposals!
  expect([old.status, current.status]).toEqual(['stale', 'pending'])
  expect((await thread(old.decision_id)).replies[0].text).toContain('已被新提案取代')
  expect((await get()).decisionCard?.card.decisionId).toBe(current.decision_id)
  await call('ticket.update', { key, title: '人工修订' })
  await expect(click(current.decision_id, 'accept')).rejects.toMatchObject(errorCode('proposal_stale'))
  expect((await thread(current.decision_id)).replies[0].text).toContain('提案已过期')
  expect((await get()).needsHumanDecision).toBeFalsy()
})

it('restores pending proposal cards without retired options', async () => {
  const [pending] = (await propose()).proposals!
  const path = join(channels.dir, 'messages', `${channel.id}.jsonl`)
  const message = JSON.parse(readFileSync(path, 'utf8'))
  const options = message.cards[0].options
  options.splice(1, 0, { id: 'retired', label: '旧选项', action: { ...options[0].action, decision: 'retired' } })
  writeFileSync(path, JSON.stringify(message) + '\n')
  bind()
  expect((await get()).decisionCard?.card.options.map(option => option.id)).toEqual(['accept', 'reject'])
  await click(pending.decision_id, 'accept')
  expect((await get()).title).toBe('导出选中的列')
})

it('ILP_1e replays interrupted card delivery and resolution after restart', async () => {
  vi.spyOn(channels, 'postCard').mockRejectedValueOnce(new Error('Channel write interrupted'))
  await expect(propose()).rejects.toMatchObject(errorCode('channel_write_pending'))
  const [pending] = (await get()).proposals!
  await expect(channels.updateChannel({ channelId: channel.id, ownerBotId: 'peer' })).rejects.toThrow(/fixed/)
  bind()
  await bridge.flush()
  expect((await get()).decisionCard?.card.decisionId).toBe(pending.decision_id)

  vi.spyOn(channels, 'replyInThread').mockRejectedValueOnce(new Error('Thread write interrupted'))
  await expect(click(pending.decision_id, 'accept')).rejects.toMatchObject(errorCode('channel_write_pending'))
  bind()
  await expect(click(pending.decision_id, 'reject')).rejects.toMatchObject(errorCode('proposal_resolved'))
  await click(pending.decision_id, 'accept')
  expect(await get()).toMatchObject({ title: '导出选中的列', proposals: [{ status: 'accepted' }] })
  expect((await thread(pending.decision_id)).replies).toHaveLength(1)
})
