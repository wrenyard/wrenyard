// Source: V2 rich cards spec, channel-to-ticket bridge and inline actions.
import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite.ts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { pendingChannelEvents, ticketCard } from '../lib/core/ticket/channel-events.mts'
import { renderTerminalPng } from '../lib/core/router/acceptance.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { eventNotification } from '../lib/server/web-push.mts'
import { getWrenyardEventBus } from '../lib/events/event-bus.mts'

let workspace: string, stateRoot: string, channelId: string, store: ChannelStore, rpc: RpcRouter
const services: TicketRouterService[] = []
const user = { authorKind: 'user' as const, authorId: 'user' }
const owner = { authorKind: 'bot' as const, authorId: 'planning-bot' }
let bridge: ChannelTicketBridge
const errors: unknown[] = []

function question(fields: { ticketKey?: string; decisionId?: string } = {}) {
  return { kind: 'decision' as const, decisionId: 'format', prompt: 'Which format?', options: [{ id: 'csv', label: 'CSV' }, { id: 'wait', label: 'Wait' }], ...fields }
}

function bind() {
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace },
    models: { default: { model: 'stub/model' } } }, { configDir: workspace })
  store = new ChannelStore({ stateRoot, workspaceRoot: workspace })
  bridge = new ChannelTicketBridge(workspace, store, error => errors.push(error))
  const runtime = new AgentExecutor({ readConfig })
  vi.spyOn(runtime, 'run').mockImplementation(async spec => {
    return { runId: spec.meta.runId, pid: 0, model: 'stub/model', subscribe: () => () => {}, cancel: async () => {},
      result: Promise.resolve({ status: 'completed' as const, finalText: '', model: 'stub/model', reasoningEffort: 'default', exitCode: 0, outputStarted: false, timedOut: false, cancelled: false }) }
  })
  const tickets = new TicketRouterService(workspace, readConfig, budget, runtime, bridge)
  services.push(tickets)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, tickets, runtime, readConfig)
  registerChannelHandlers(rpc, store, bridge)
}

function call<M extends WrenyardMethod>(method: M, params: MethodParams<M>) {
  return rpc.invoke(method, params) as Promise<MethodResult<M>>
}

let budget: Awaited<ReturnType<typeof fixedBudget>>

beforeEach(async () => {
  budget = await fixedBudget()
  workspace = await mkdtemp(join(tmpdir(), 'ticket-channel-'))
  stateRoot = join(workspace, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  bind()
  await store.reconcileProjectChannels(['planning'])
  channelId = (await store.getChannelByRootProject('planning'))!.id
})
afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.stop()))
  vi.restoreAllMocks()
  await rm(workspace, { recursive: true, force: true })
  vi.unstubAllEnvs()
  expect(errors.splice(0)).toEqual([])
})

describe('channel ticket bridge', () => {
  it('keeps creation, blocking and cancellation out of the originating thread', async () => {
    const { message } = await call('channel.message.post', { channelId, ...user, text: 'Discuss this change' })
    const { key } = await call('ticket.create', { title: 'Add export', sourceChannelId: channelId, sourceThreadId: message.id,
      spec_tests: [{ feature: 'Export', rule: 'format', example: 'CSV', kind: 'example', status: 'passed' }] })
    await call('ticket.create', { title: 'Private discussion' })
    await call('ticket.transition', { key, to: 'blocked', reason: 'Check scope' })
    await call('ticket.close', { key, reason: 'No longer needed', resolution: 'wontfix' })
    await expect(call('ticket.create', { title: 'Invalid source', sourceChannelId: channelId, sourceThreadId: 'missing' })).rejects.toThrow()
    expect(await call('ticket.list', {})).toHaveLength(2)
    expect((await call('channel.message.list', { channelId })).messages).toEqual([message])
    expect((await call('channel.thread.list', { channelId, threadRootId: message.id })).replies).toEqual([])
    expect(await pendingChannelEvents(workspace)).toEqual([])
  })

  // Channel authors and local ticket rework spec, ST-1.
  it('loads historical ticket reports and settles their decisions across reloads', async () => {
    const ticket = await call('ticket.create', { project: 'planning', title: 'Export' })
    const ticketKey = ticket.key, threadRootId = `ticket-message:${ticketKey}`
    const base = { channelId, createdAt: '2026-01-01T00:00:00Z' }
    const history = [
      { ...base, id: 'legacy', author: 'ticket-bot', ticketKey, text: 'Recorded evidence' },
      { ...base, id: threadRootId, authorKind: 'system', authorId: 'system', text: '', cards: [ticketCard(ticket)] },
      { ...base, id: 'report', threadRootId, authorKind: 'bot', authorId: `ticket-bot:${ticketKey}`, text: 'Review', cards: [ticketCard(ticket)] },
      { ...base, id: 'ask', threadRootId, ...owner, text: '', cards: [question({ ticketKey })] },
    ]
    const messagesDir = join(store.dir, 'messages')
    await mkdir(messagesDir, { recursive: true })
    await writeFile(join(messagesDir, `${channelId}.jsonl`), history.map(row => JSON.stringify(row)).join('\n') + '\n')
    bind()
    expect((await call('channel.message.list', { channelId })).messages).toMatchObject([
      { id: 'legacy', authorId: 'ticket-bot', authorKind: 'bot', ticketKey }, history[1],
    ])
    expect((await call('ticket.get', { key: ticketKey })).decisionCard).toMatchObject({ threadRootId, messageId: 'ask' })
    await call('channel.card.action', { channelId, messageId: 'ask', action: 'resolve_decision', optionId: 'csv' })
    bind()
    expect((await call('channel.thread.list', { channelId, threadRootId })).replies).toMatchObject([
      history[2], { id: 'ask', cards: [{ resolvedOptionId: 'csv' }] }, { authorKind: 'user', text: '已决定：CSV' },
    ])
  })

  it('supports explicitly posted ticket and evidence actions without posting delivery cards', async () => {
    const { message: root } = await call('channel.message.post', { channelId, ...user, text: 'Review this change' })
    const thread = { channelId, threadRootId: root.id }
    const epic = await call('ticket.create', { type: 'epic', title: 'Export report', sourceChannelId: channelId, sourceThreadId: root.id })
    const { message: snapshot } = await call('channel.card.post', { ...thread, ...owner, card: ticketCard(epic) })
    const approve = { channelId, messageId: snapshot.id, action: 'approve_todo' as const }
    expect(await call('channel.card.action', approve)).toMatchObject({ card: { ticketKey: epic.key, status: 'in_progress' } })
    await expect(call('channel.card.action', approve)).rejects.toMatchObject({ data: { code: 'invalid_transition' } })
    const { key } = await call('ticket.create', { type: 'task', title: 'Build export', sourceChannelId: channelId, sourceThreadId: root.id })
    await call('ticket.transition', { key, to: 'in_progress' })
    const dir = join(stateRoot, 'evidence', key)
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'export.png')
    await writeFile(path, await renderTerminalPng(['Export complete']))
    await call('ticket.close', { key })
    const { replies } = await call('channel.thread.list', thread)
    expect(replies).toEqual([snapshot])
    const { message: evidence } = await call('channel.card.post', { ...thread, ...owner, card: {
      kind: 'evidence', ticketKey: key, summary: 'Export complete', artifacts: [{ uri: `state://evidence/${key}/export.png`, mediaType: 'image' }] } })
    await call('channel.card.action', { channelId, messageId: evidence.id, action: 'reopen' })
    expect(await call('ticket.get', { key })).toMatchObject({ status: 'todo', resolution: null })
    expect((await call('channel.message.list', { channelId })).messages).toEqual([root])
  })

  defineSpecSuite({ name: 'Escalation delivery', requireItemIds: true, features: [feature('Root channel routing', [
    rule('ESC_1', 'Report a blocker from the ticket', [example('ESC_1c', 'Deliver one structured exception to the root owner and retain the worktree')]),
  ])] }, { verify_ESC_1c })

  async function verify_ESC_1c() {
    const project = 'exporter/csv'
    const { key } = await call('ticket.create', { title: 'Inspect checkout', status: 'todo', project, sourceChannelId: channelId })
    const failure = { code: 'rebase_conflict', detail: 'Default branch changed' }
    TicketBoard.run(workspace, false, board => board.claim(key, { todo_id: '12345678', worktree_id: 'retained', branch: 'wrenyard/retained' }))
    const blocked = TicketBoard.run(workspace, false, board => board.escalate(key, { reason: failure.code, summary: failure.detail }))
    expect(blocked.status).toBe('blocked')
    await store.reconcileProjectChannels([project])
    const root = (await store.getChannelByRootProject(project))!
    bind()
    const wake = vi.fn(async () => true)
    bridge.wakeEscalation = wake
    await bridge.flush()
    await bridge.flush()
    expect(wake).toHaveBeenCalledExactlyOnceWith(root, expect.objectContaining({ ticketKey: key, reason: failure.code, summary: failure.detail, ticket: blocked }))
    expect(await call('ticket.get', { key })).toMatchObject({ needsHumanDecision: true, projectChannelId: root.id })
    expect((await call('ticket.get', { key })).projectThreadRootId).toBeUndefined()
    expect((await call('channel.message.list', { channelId: root.id })).messages).toEqual([])
    expect((await call('channel.message.list', { channelId })).messages).toEqual([])
    const { message } = await call('channel.card.post', { channelId: root.id, authorId: root.ownerBotId, authorKind: 'bot', card: ticketCard(blocked) })
    await call('ticket.rework', { key, text: 'Fix the export' })
    expect(await call('ticket.get', { key })).toMatchObject({ status: 'todo', blocked_reason: null, meta: { worktree_id: 'retained' } })
  }

  // Source: Channel ask_question and tiered Bot authority spec, sections 3.1 and 3.3.
  it.each(['blocked', 'in_progress'] as const)('ST-2 提问发到对应话题并进入待关注与通知（单据处于 %s）', async status => {
    const { key } = await call('ticket.create', { project: 'planning', title: 'Choose an export format', status: 'todo' })
    await call('ticket.transition', { key, to: 'in_progress' })
    const { message: { id: threadRootId } } = await call('channel.message.post', { channelId, ...user, text: 'Export options' })
    TicketBoard.run(workspace, false, board => board.escalate(key, { reason: 'format', summary: 'A format must be chosen' }))
    await call('router.tick', {})
    if (status === 'in_progress') {
      await call('ticket.transition', { key, to: 'todo' })
      await call('ticket.transition', { key, to: 'in_progress' })
    }
    const notices: ReturnType<typeof eventNotification>[] = []
    const unsubscribe = getWrenyardEventBus().subscribe({ handle(event) { if (event.kind === 'channel.bot_message') notices.push(eventNotification(event)) } })
    const { message } = await call('channel.card.post', { channelId, threadRootId, ...owner, card: question({ ticketKey: key }) }).finally(unsubscribe)
    expect(message.threadRootId).toBe(threadRootId)
    expect(notices).toMatchObject([{ kind: 'review', title: '需要关注 · #planning', body: 'Which format?' }])
    bind()
    expect(await call('ticket.get', { key })).toMatchObject({ status, needsHumanDecision: true, decisionCard: { channelId, threadRootId, messageId: message.id } })
    expect(await call('ticket.summaries', { attentionOnly: true })).toMatchObject({ rows: [{ key, reviewNeeded: true, decision: { messageId: message.id } }] })
    // A reply from the ticket detail joins the question in its thread and settles it.
    expect(await call('ticket.botReply', { key, text: 'Use CSV' })).toMatchObject({ threadRootId })
    expect((await call('ticket.get', { key })).decisionCard).toBeUndefined()
  })

  it('keeps an answer in the thread of its question across reloads and hides the question of a closed ticket', async () => {
    const { key } = await call('ticket.create', { project: 'planning', title: 'Choose an export format', status: 'todo' })
    const { message } = await call('channel.card.post', { channelId, ...owner, card: question({ ticketKey: key }) })
    const answer = { channelId, messageId: message.id, action: 'resolve_decision' as const, optionId: 'csv' }
    await expect(call('channel.card.action', { ...answer, reply: '格'.repeat(501) })).rejects.toMatchObject({ data: { details: expect.arrayContaining([expect.stringMatching(/reply.*500/)]) } })
    const reply = '格'.repeat(500)
    const settled = await call('channel.card.action', { ...answer, reply })
    expect(settled).toMatchObject({ card: { resolvedOptionId: 'csv' } })
    bind()
    expect(await call('channel.card.action', { ...answer, reply })).toEqual(settled)
    expect((await call('channel.thread.list', { channelId, threadRootId: message.id })).replies).toMatchObject([{ authorKind: 'user', text: `已决定：CSV\n${reply}` }])
    expect(await call('ticket.get', { key })).toMatchObject({ status: 'todo', history: expect.not.arrayContaining([expect.objectContaining({ instruction: expect.anything() })]) })
    expect((await call('ticket.chat.list', { key })).messages.filter(row => row.authorKind === 'user')).toEqual([])

    await call('channel.card.post', { channelId, ...owner, card: question({ ticketKey: key, decisionId: 'later' }) })
    expect((await call('ticket.get', { key })).decisionCard).toBeDefined()
    await call('ticket.close', { key, reason: 'No longer needed', resolution: 'wontfix' })
    expect((await call('ticket.get', { key })).decisionCard).toBeUndefined()
    expect((await call('channel.list', { includeDecisions: true })).decisions).toEqual([])
  })

  it('acknowledges historical status and evidence events without looking up deleted tickets or posting cards', async () => {
    const ticket = ticketCard(await call('ticket.create', { title: 'Keep this ticket', sourceChannelId: channelId }))
    await writeFile(join(workspace, 'tickets', '_channel-events.json'), JSON.stringify([
      { id: 'status', channelId, ticket },
      { id: 'delivery', channelId, ticket: { ...ticket, ticketKey: 'OLD-9' }, evidence: [{ kind: 'screenshot', uri: 'old.png' }] },
    ]))
    expect(await pendingChannelEvents(workspace)).toHaveLength(2)
    await bridge.flush()
    expect(await pendingChannelEvents(workspace)).toEqual([])
    expect((await call('channel.message.list', { channelId })).messages).toEqual([])
  })

  it('refuses new cards that carry retired fields, a reserved option or a second open question', async () => {
    const { key } = await call('ticket.create', { project: 'planning', title: 'Review export' })
    const card = question({ ticketKey: key })
    const withAction = { ...card, options: [{ ...card.options[0], action: { type: 'ticket.instruct', kind: 'approve' } }, card.options[1]] }
    for (const retired of [withAction, { ...card, reviewMessageId: 'review' }, { ...card, escalationThreadRootId: 'thread' }]) {
      await expect(rpc.invoke('channel.card.post', { channelId, ...owner, card: retired })).rejects.toThrow()
      await expect(store.postCard({ channelId, ...owner, card: retired })).rejects.toMatchObject({ code: 'card_invalid' })
    }
    await expect(store.postCard({ channelId, ...owner, card: { ...card, options: [{ id: 'stale', label: 'Stale' }, card.options[1]] } })).rejects.toThrow('reserves the option id stale')
    await expect(store.postMessage({ channelId, ...owner, cards: [card, { ...card, decisionId: 'second' }] })).rejects.toThrow('only open question')
    expect((await call('channel.message.list', { channelId })).messages).toEqual([])
  })

  it('leaves a question open when its answer cannot be stored and records a retry once', async () => {
    const { message } = await call('channel.card.post', { channelId, ...owner, card: question() })
    const select = (optionId: string) => call('channel.card.action', { channelId, messageId: message.id, action: 'resolve_decision', optionId })
    const path = join(store.dir, 'messages', `${channelId}.jsonl`)
    await rename(path, `${path}.saved`)
    await mkdir(path)
    try { await expect(select('csv')).rejects.toThrow() } finally {
      await rm(path, { recursive: true })
      await rename(`${path}.saved`, path)
    }
    expect((await call('channel.message.list', { channelId })).messages[0].cards?.[0]).not.toHaveProperty('resolvedOptionId')
    bind()
    expect(await select('wait')).toMatchObject({ card: { resolvedOptionId: 'wait' } })
    await expect(select('csv')).rejects.toThrow('already been resolved')
    expect((await call('channel.thread.list', { channelId, threadRootId: message.id })).replies).toMatchObject([{ text: '已决定：Wait' }])
  })

  it('retries a Router environment blocker privately after the owner becomes available', async () => {
    const { key } = await call('ticket.create', { project: 'planning', title: 'Inspect checkout' })
    await call('ticket.transition', { key, to: 'in_progress' })
    TicketBoard.run(workspace, false, board => board.environmentBlocked(key, 'worktree_busy'))
    bridge.wakeEscalation = async () => false
    await bridge.flush()
    expect(await pendingChannelEvents(workspace)).toHaveLength(1)
    bind()
    const wake = vi.fn(async () => true)
    bridge.wakeEscalation = wake
    await bridge.flush()
    expect(wake).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: channelId }), expect.objectContaining({
      reason: '环境阻塞', summary: 'worktree_busy', ticket: expect.objectContaining({ key, status: 'blocked' }),
    }))
    expect(await pendingChannelEvents(workspace)).toEqual([])
    expect((await call('channel.message.list', { channelId })).messages).toEqual([])
  })

  it('settles the selected card of an older message with two questions and expires its sibling', async () => {
    const { message: root } = await call('channel.message.post', { channelId, ...user, text: 'Pick an option' })
    const thread = { channelId, threadRootId: root.id }
    const [first, second] = [question(), question({ decisionId: 'follow-up' })]
    const message = { id: 'older', ...thread, ...owner, text: '', cards: [first, second], createdAt: new Date().toISOString() }
    await appendFile(join(store.dir, 'messages', `${channelId}.jsonl`), `${JSON.stringify(message)}\n`)
    bind()
    const target = { channelId, messageId: message.id, cardIndex: 1 }
    const resolve = { ...target, action: 'resolve_decision' as const, optionId: 'csv' }
    await expect(call('channel.card.action', { ...resolve, optionId: 'missing' })).rejects.toThrow()
    await expect(call('channel.card.action', { ...target, action: 'approve_todo' })).rejects.toThrow()
    await expect(rpc.invoke('channel.card.action', { ...target, action: 'resolve_decision' })).rejects.toThrow()
    const [accepted, conflict] = await Promise.allSettled([call('channel.card.action', resolve), call('channel.card.action', { ...resolve, optionId: 'wait' })])
    expect(accepted).toMatchObject({ status: 'fulfilled', value: { card: { resolvedOptionId: 'csv' } } })
    expect(conflict.status).toBe('rejected')
    bind()
    expect((await call('channel.thread.list', thread)).replies).toMatchObject([
      { id: 'older', cards: [{ ...first, resolvedOptionId: 'stale' }, { ...second, resolvedOptionId: 'csv' }] }, { authorKind: 'user', text: '已决定：CSV' },
    ])
  })
})
