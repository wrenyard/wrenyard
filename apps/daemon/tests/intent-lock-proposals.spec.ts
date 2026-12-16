// Source: Story intent lock, Epic human editing and change proposals, ILP_1a through ILP_1h.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WRENYARD_PROTOCOL_VERSION } from '@wrenyard/control/transport'
import type { ChannelRecord } from '@wrenyard/protocol/channel'
import { handleTicket } from '../../cli/src/commands/ticket.mts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { createIpcServer, type IpcServer } from '../lib/control/ipc-server.mts'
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
import { readProcessIdentity } from '../lib/server/handlers/core.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

let root: string, rpc: RpcRouter, ipc: IpcServer | undefined, channels: ChannelStore, channel: ChannelRecord
let bridge: ChannelTicketBridge, tickets: TicketRouterService, runtime: PiRuntimeService, key: string
const role = { model: 'example/worker', reasoningEffort: 'low' }
const config = () => normalizeWrenyardServiceConfig({ workspace: { root }, models: { default: role, worker: role, bots: role } }, { configDir: root })
const spec = { id: 'CSV', feature: 'Export', rule: 'Format', example: 'Comma separated', kind: 'example' as const, status: 'pending' as const }
const call = <M extends WrenyardMethod,>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
const get = () => call('ticket.get', { key })
const lock = (locked = true) => call('ticket.lock', { key, locked })
const copy = { summary: '只导出用户选中的列', impact: ['保留当前选择的列', '让报告更容易核对'], reason: '保留用户选择的列。' }
const propose = (title = '导出选中的列') => call('ticket.proposal.create', { key, changes: { title }, actor: 'bot:reports-bot', ...copy })
const errorCode = (code: string) => ({ data: { code } })
const epicLockMessage = 'Epic 不可锁定，Epic 由你亲自编辑'
const epicLockError = { ...errorCode('invalid_argument'), message: epicLockMessage }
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
  vi.stubEnv('WRENYARD_IPC_PATH', join(root, 'ipc'))
  vi.stubEnv('WRENYARD_SCOPE', undefined)
  vi.stubEnv('WRENYARD_AGENT_ACTOR', undefined)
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
  await ipc?.dispose()
  ipc = undefined
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

it('ILP_1a freezes intent at every write entry while execution and delivery continue', async () => {
  const actor = 'worker:12345678'
  await lock()
  for (const patch of [{ title: '改名' }, { description: '## 验收标准\n显示报告' }, { type: 'task' }, { parent: null },
    { acceptance: { mode: 'custom', command: 'test' } }, { addPaths: ['report.md'] }, { removePaths: ['report.md'] }, { specs: { replace: true } }]) {
    await expect(rpc.invoke('ticket.update', { key, actor, ...patch, labels: [] })).rejects.toMatchObject(errorCode('ticket_locked'))
  }
  for (const method of ['ticket.unlink', 'ticket.links']) await expect(rpc.invoke(method, { key, parent: null, actor })).rejects.toMatchObject(errorCode('ticket_locked'))
  await expect(call('ticket.link', { key, parent: key, actor })).rejects.toMatchObject(errorCode('ticket_locked'))
  for (const specs of [{ add: [spec] }, { remove: [spec.id] }]) await expect(call('ticket.spec', { key, actor, specs })).rejects.toMatchObject(errorCode('ticket_locked'))
  await expect(rpc.invoke('ticket.spec', { key, actor, specs: { changes: [{ id: spec.id, command: 'changed' }] } })).rejects.toThrow()
  expect((await get()).labels).toEqual(['export'])
  await call('ticket.update', { key, title: '人工修订' })
  await call('ticket.update', { key, actor, addLabels: ['export'] })
  await call('ticket.comment', { key, author: actor, body: '验证导出结果' })
  await expect(call('ticket.startSync', { key, actor })).rejects.toMatchObject(errorCode('forbidden_actor'))
  await tickets.ticketSessions!.planners.pause()
  const dispatch = await call('ticket.startSync', { key })
  expect(dispatch).toMatchObject({ ticket: { syncState: 'syncing', lock: { locked_by: 'local' } } })
  await TicketBoard.mutateAsync(root, board => board.updateSession(key, { sessionId: dispatch.sessionId, status: 'running' }, 'session'))
  await call('ticket.spec', { key, actor, specs: { changes: [{ id: spec.id, status: 'passed', evidence: 'CSV' }] } })
  await expect(call('ticket.deliver', { key, actor })).rejects.toMatchObject(errorCode('delivery_gate_unmet'))
  expect(await rpc.invoke('ticket.syncPlanned', { key, summary: '已对齐 CSV 导出。' }, { actor: `planner:${key}`, plannerSessionId: dispatch.sessionId }))
    .toMatchObject({ status: 'in_progress', syncState: 'synced', title: '人工修订', lock: { locked_by: 'local' } })
})

it('ILP_1b restricts lock state to human actors on Stories', async () => {
  for (const type of ['task', 'subtask', 'bug'] as const) {
    const t = await call('ticket.create', { title: type, type, parent: key })
    await expect(call('ticket.lock', { key: t.key, locked: true })).rejects.toMatchObject(errorCode('invalid_argument'))
  }
  const epic = await call('ticket.create', { type: 'epic', title: '报告' })
  const agents = ['reports-bot', 'peer', 'router', 'bot:reports-bot', `story-bot:${key}`, 'worker:12345678']
  for (const actor of ['human', 'local', ...agents]) {
    for (const locked of [false, true]) {
      await expect(call('ticket.lock', { key: epic.key, actor, locked })).rejects.toMatchObject(epicLockError)
    }
  }
  expect((await call('ticket.get', { key: epic.key })).lock).toBeFalsy()
  expect(await call('ticket.lock', { key, actor: 'human', locked: true })).toMatchObject({ lock: { locked_by: 'human' } })
  await lock(false)
  expect(await call('ticket.lock', { key, actor: 'reviewer', locked: true })).toMatchObject({ lock: { locked_by: 'reviewer' } })
  for (const actor of agents) {
    for (const locked of [false, true]) {
      await expect(call('ticket.lock', { key, actor, locked })).rejects.toMatchObject(errorCode('forbidden_actor'))
    }
  }
  for (const actor of ['bot:reports-bot', `story-bot:${key}`, 'worker:12345678']) {
    await expect(rpc.invoke('ticket.lock', { key: epic.key, locked: true }, { actor })).rejects.toMatchObject(epicLockError)
    await expect(rpc.invoke('ticket.lock', { key, actor: 'local', locked: false }, { actor })).rejects.toMatchObject(errorCode('forbidden_actor'))
    await expect(rpc.invoke('channel.card.action', { channelId: channel.id, messageId: 'decision', action: 'resolve_decision', optionId: 'accept' }, { actor })).rejects.toMatchObject(errorCode('forbidden_actor'))
  }
})

it.each(['ticket-trigger', 'routine', 'message', 'agent-task', 'onboarding', undefined] as const)('ILP_1c requires a proposal for a %s wake', async wake => {
  const edit = { key, title: '修订导出需求' }
  expect(await tool('ticket_update', edit, wake)).toMatchObject({ status: 'failed', result: expect.stringContaining('提案') })
  await expect(call('ticket.update', { ...edit, actor: 'bot:reports-bot' })).rejects.toMatchObject(errorCode('intent_change_requires_proposal'))
  expect(await tool('ticket_update', { ...edit, intentAuthority: 'conversation' }, wake)).toMatchObject({ status: 'failed' })
  expect((await get()).title).toBe('导出报告')
})

it('ILP_1c grants conversation edits to the root owner for the user turn only', async () => {
  const edit = { key, title: '修订导出需求' }
  expect(await tool('ticket_update', edit, 'user', 'peer')).toMatchObject({ status: 'failed' })
  await expect(call('ticket.update', { ...edit, intentAuthority: 'conversation', actor: 'bot:reports-bot' })).rejects.toMatchObject(errorCode('forbidden_actor'))
  expect(await tool('ticket_update', edit, 'user')).toMatchObject({ status: 'done' })
  expect((await get()).history.at(-1)).toMatchObject({ actor: 'bot:reports-bot', field: 'title' })
  await lock()
  expect(await tool('ticket_update', edit, 'user')).toMatchObject({ status: 'failed', result: expect.stringContaining('锁定') })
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
  await lock()
  await expect(call('ticket.proposal.create', input)).rejects.toMatchObject(errorCode('ticket_locked'))
  await lock(false)
  await call('ticket.transition', { key, to: 'in_progress' })
  expect(await tool('ticket_proposal_create', { key, changes, ...copy }, 'routine')).toMatchObject({ status: 'done' })
  const [ticket] = await call('ticket.list', { type: ['story'] })
  const proposal = ticket.proposals![0]
  expect(proposal).toMatchObject({ id: expect.stringMatching(/^prop-[0-9a-f]{8}$/), original: { title: '导出报告' }, changes, status: 'pending', author: 'reports-bot' })
  const card = ticket.decisionCard!.card
  expect(ticket.needsHumanDecision).toBe(true)
  // PDC_1c. The actual channel message uses only the decision copy.
  expect(card).toMatchObject({ kind: 'decision', decisionId: proposal.decision_id, ticketKey: key, prompt: copy.summary, summary: copy.impact.join('；') })
  expect(card.options.map(o => o.label)).toEqual(['同意修改', '同意并锁定', '保持原样'])
  expect((await thread(proposal.decision_id)).root).toMatchObject({ text: '', cards: [card] })
  await expect(call('channel.card.post', { channelId: channel.id, authorKind: 'bot', authorId: 'reports-bot', card })).rejects.toMatchObject(errorCode('card_invalid'))
})

it.each([['conversation', 'user'], ['autonomous', 'routine']] as const)('ILP_1h rejects Epic intent edits with %s authority', async (intentAuthority, wakeSource) => {
  const epic = await call('ticket.create', { type: 'epic', title: '报告计划', project: 'reports', spec_tests: [spec] })
  const { key } = epic
  const actor = 'bot:reports-bot'
  const denied = { ...errorCode('epic_requires_human'), message: epicEditMessage }
  const specs = { replace: true, add: [{ ...spec, example: 'Tab separated' }] }
  for (const patch of [{ title: '调整报告计划' }, { description: '更新报告范围' }, { specs }]) {
    await expect(rpc.invoke('ticket.update', { key, actor, intentAuthority, ...patch }, { actor, wakeSource })).rejects.toMatchObject(denied)
    expect(await tool('ticket_update', { key, ...patch }, wakeSource)).toEqual({ status: 'failed', result: epicEditMessage })
  }
  await expect(rpc.invoke('ticket.spec', { key, actor, intentAuthority, specs }, { actor, wakeSource })).rejects.toMatchObject(denied)
  await expect(rpc.invoke('ticket.link', { key, actor, intentAuthority, parent: epic.key }, { actor, wakeSource })).rejects.toMatchObject(denied)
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

it('ILP_1b rejects accepting and locking an Epic proposal without changing the ticket or card', async () => {
  const [proposal] = (await propose()).proposals!
  const epic = await call('ticket.update', { key, type: 'epic' })
  const before = await call('ticket.get', { key: epic.key })
  const beforeThread = await thread(proposal.decision_id)
  for (const actor of ['human', 'local', 'bot:reports-bot', `story-bot:${key}`, 'worker:12345678']) {
    await expect(call('ticket.proposal.resolve', { key: epic.key, proposalId: proposal.id, decision: 'accept_and_lock', actor }))
      .rejects.toMatchObject(epicLockError)
  }
  await expect(click(proposal.decision_id, 'accept_and_lock')).rejects.toMatchObject(epicLockError)
  await connectCli()
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  for (const args of [['lock', epic.key], ['unlock', epic.key], ['proposal', 'accept', epic.key, proposal.id, '--lock']]) {
    expect(await handleTicket(args)).toBe(1)
    expect(errors).toHaveBeenLastCalledWith(`invalid_argument: ${epicLockMessage}`)
  }
  expect(await call('ticket.get', { key: epic.key })).toEqual(before)
  expect(await thread(proposal.decision_id)).toEqual(beforeThread)
})

it.each(['accept', 'accept_and_lock', 'reject'] as const)('ILP_1e records %s once across the RPC and card entrances', async decision => {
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
  expect(Boolean(ticket.lock)).toBe(decision === 'accept_and_lock')
  expect(ticket.needsHumanDecision).toBeFalsy()
  expect(ticket.proposals![0]).toMatchObject({ original: { title: '导出报告' }, status: decision === 'reject' ? 'rejected' : 'accepted', resolved_by: 'local' })
  const t = await thread(p.decision_id)
  expect(t.root.cards![0]).toMatchObject({ resolvedOptionId: decision })
  expect(t.replies).toHaveLength(1)
  expect(channelTargets(channel, t.replies[0], [{ id: 'reports-bot', enabled: true, name: 'PM' }], 0)).toEqual(['reports-bot'])
})

it('ILP_1e expires superseded and locked proposals without losing either decision receipt', async () => {
  await Promise.all([propose('第一种格式'), propose('第二种格式')])
  const [old, current] = (await get()).proposals!
  expect([old.status, current.status]).toEqual(['stale', 'pending'])
  expect((await thread(old.decision_id)).replies[0].text).toContain('已被新提案取代')
  expect((await get()).decisionCard?.card.decisionId).toBe(current.decision_id)
  await lock()
  expect((await thread(current.decision_id)).replies[0].text).toContain('节点已锁定')
  await expect(click(current.decision_id, 'accept')).rejects.toMatchObject(errorCode('proposal_stale'))
  expect((await get()).needsHumanDecision).toBeFalsy()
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
  await expect(click(pending.decision_id, 'accept_and_lock')).rejects.toMatchObject(errorCode('channel_write_pending'))
  bind()
  await expect(click(pending.decision_id, 'reject')).rejects.toMatchObject(errorCode('proposal_resolved'))
  await click(pending.decision_id, 'accept_and_lock')
  expect(await get()).toMatchObject({ title: '导出选中的列', lock: { locked_by: 'local' }, proposals: [{ status: 'accepted' }] })
  expect((await thread(pending.decision_id)).replies).toHaveLength(1)
})

async function connectCli() {
  rpc.register('health.ping', () => ({ ok: true as const, uptimeMs: 0, protocolVersion: WRENYARD_PROTOCOL_VERSION, identity: readProcessIdentity() }))
  ipc = await createIpcServer({ path: process.env.WRENYARD_IPC_PATH!, onMessage: request => rpc.handleMessage(request) })
}

it('ILP_1b exercises local CLI lock, tree marker, filtered list and proposal decisions over IPC', async () => {
  await connectCli()
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  for (const command of ['lock', 'unlock']) {
    expect(await handleTicket([command, key])).toBe(0)
    expect(await handleTicket(['tree'])).toBe(0)
    expect(output.mock.lastCall?.[0].includes('🔒')).toBe(command === 'lock')
  }
  const first = (await propose()).proposals![0]
  expect(await handleTicket(['proposal', 'list', '--project', 'reports', '--status', 'pending', '--json'])).toBe(0)
  expect(JSON.parse(output.mock.lastCall![0])).toMatchObject([{ key, id: first.id }])
  expect(await handleTicket(['proposal', 'reject', key, first.id])).toBe(0)
  const next = (await propose()).proposals!.at(-1)!
  expect(await handleTicket(['proposal', 'accept', key, next.id, '--lock'])).toBe(0)
  expect((await get()).lock?.locked_by).toBe('local')
  expect((await thread(next.decision_id)).root.cards![0]).toMatchObject({ resolvedOptionId: 'accept_and_lock' })
})
