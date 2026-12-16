// Source: V2 rich cards spec, channel-to-ticket bridge and inline actions.
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite.ts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { acquireBoardLock } from '../lib/core/ticket/persistence.mts'
import { renderTerminalPng } from '../lib/core/router/acceptance.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

let workspace: string, stateRoot: string, channelId: string, store: ChannelStore, rpc: RpcRouter
const services: TicketRouterService[] = []
const user = { authorKind: 'user' as const, authorId: 'user' }
const errors: unknown[] = []

function bind() {
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace },
    models: { default: { model: 'stub/model' } } }, { configDir: workspace })
  store = new ChannelStore({ stateRoot, workspaceRoot: workspace })
  const bridge = new ChannelTicketBridge(workspace, store, error => errors.push(error))
  const runtime = new PiRuntimeService({ readConfig })
  vi.spyOn(runtime, 'launch').mockImplementation(async spec => {
    const instruction = spec.prompt.startsWith('[ticket-trigger-batch ') && JSON.parse(spec.prompt.split('\n')[1]).triggers.find((trigger: { instruction?: unknown }) => trigger.instruction)?.instruction
    if (instruction) {
      const { kind, text } = instruction
      const rework = kind === 'rework' || (kind === 'option' && text === 'Approve')
      if (kind === 'approve' || rework) {
        const response = await fetch(spec.env!.WRENYARD_BOT_TOOL_URL!, { method: 'POST',
          headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
          body: JSON.stringify({ id: 'decision', name: rework ? 'ticket_rework' : 'ticket_deliver', arguments: JSON.stringify(rework ? { brief: text } : {}) }) })
        if (!response.ok) throw new Error(await response.text())
      }
    }
    return { runId: spec.runId, pid: 0, model: 'stub/model', subscribe: () => () => {}, kill: async () => {},
      wait: async () => ({ model: 'stub/model', reasoningEffort: 'default', exitCode: 0, outputStarted: false, timedOut: false, cancelled: false }) }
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
  it('posts one ticket snapshot to the originating thread and skips unlinked tickets', async () => {
    const { message } = await call('channel.message.post', { channelId, ...user, text: 'Discuss this change' })
    const { key } = await call('ticket.create', { title: 'Add export', sourceChannelId: channelId, sourceThreadId: message.id,
      spec_tests: [{ feature: 'Export', rule: 'format', example: 'CSV', kind: 'example', status: 'passed' }] })
    await call('ticket.create', { title: 'Private discussion' })
    await call('ticket.comment', { key, body: 'Understood' })
    await expect(call('ticket.create', { title: 'Invalid source', sourceChannelId: channelId, sourceThreadId: 'missing' })).rejects.toThrow()
    expect(await call('ticket.list', {})).toHaveLength(2)
    expect((await call('channel.message.list', { channelId })).messages).toEqual([message])
    expect((await call('channel.thread.list', { channelId, threadRootId: message.id })).replies).toMatchObject([
      { authorId: 'system', authorKind: 'system', threadRootId: message.id, cards: [{ kind: 'ticket', ticketKey: key, title: 'Add export', project: null,
        status: 'todo', specSummary: { passed: 1, total: 1 } }] },
    ])
  })

  // Channel authors and local ticket rework spec, ST-1.
  it('loads a historical ticket-bot author and ticket association from disk', async () => {
    const message = { id: 'legacy', channelId, author: 'ticket-bot', ticketKey: 'TKT-1', text: 'Recorded evidence', createdAt: '2026-01-01T00:00:00Z' }
    const messagesDir = join(store.dir, 'messages')
    await mkdir(messagesDir, { recursive: true })
    await writeFile(join(messagesDir, `${channelId}.jsonl`), JSON.stringify(message) + '\n')
    expect((await call('channel.message.list', { channelId })).messages).toMatchObject([
      { id: message.id, authorId: 'ticket-bot', authorKind: 'bot', ticketKey: message.ticketKey },
    ])
  })

  it('approves only a backlog ticket and returns verified delivery evidence to the same thread for rework', async () => {
    const { message: root } = await call('channel.message.post', { channelId, ...user, text: 'Review this change' })
    const thread = { channelId, threadRootId: root.id }
    const epic = await call('ticket.create', { type: 'epic', title: 'Export report', sourceChannelId: channelId, sourceThreadId: root.id })
    const approve = { channelId, messageId: (await call('channel.thread.list', thread)).replies[0].id, action: 'approve_todo' as const }
    expect(await call('channel.card.action', approve)).toMatchObject({ card: { ticketKey: epic.key, status: 'in_progress' } })
    await expect(call('channel.card.action', approve)).rejects.toMatchObject({ data: { code: 'invalid_transition' } })
    const { key } = await call('ticket.create', { type: 'task', title: 'Build export', sourceChannelId: channelId, sourceThreadId: root.id })
    await call('ticket.transition', { key, to: 'in_progress' })
    await call('ticket.transition', { key, to: 'in_review' })
    const dir = join(stateRoot, 'evidence', key)
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'export.png')
    await writeFile(path, await renderTerminalPng(['Export complete']))
    await call('ticket.deliver', { key, evidence: [path], evidence_summary: 'Export complete' })
    const { replies } = await call('channel.thread.list', thread)
    expect(replies.map(message => message.cards?.[0])).toMatchObject([
      { kind: 'ticket', status: 'backlog' }, { kind: 'ticket', status: 'todo' }, { kind: 'ticket', status: 'in_review' },
      { kind: 'evidence', ticketKey: key, summary: 'Export complete', artifacts: [{ uri: `state://evidence/${key}/export.png`, mediaType: 'image' }] },
    ])
    await call('channel.card.action', { channelId, messageId: replies[3].id, action: 'reopen' })
    expect(await call('ticket.get', { key })).toMatchObject({ status: 'todo', resolution: null, meta: { acceptance_evidence: [] } })
    expect((await call('channel.message.list', { channelId })).messages).toEqual([root])
  })

  defineSpecSuite({ name: 'Escalation delivery', requireItemIds: true, features: [feature('Root channel routing', [
    rule('ESC_1', 'Report a blocker from the ticket', [example('ESC_1c', 'Deliver one structured exception to the root channel and retain the worktree')]),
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
    await call('router.tick', {})
    await call('router.tick', {})
    const { messages } = await call('channel.message.list', { channelId: root.id })
    expect(messages).toMatchObject([{ authorId: `ticket-bot:${key}`, authorKind: 'bot', cards: [{ ticketKey: key, escalation: { reason: 'rebase_conflict' } }] }])
    expect((await call('channel.message.list', { channelId })).messages).toHaveLength(1)
    await call('channel.card.action', { channelId: root.id, messageId: messages[0].id, action: 'reopen' })
    expect(await call('ticket.get', { key })).toMatchObject({ status: 'todo', blocked_reason: null, meta: { worktree_id: 'retained' } })
  }

  // Source: Compact inline channel decision card spec, ST-1.
  it('uses the current escalation across reloads and keeps a decision reply in the discussion thread', async () => {
    const { key } = await call('ticket.create', { project: 'planning', title: 'Choose an export format', status: 'todo' })
    const escalate = async () => {
      await call('ticket.transition', { key, to: 'in_progress' })
      const ticket = TicketBoard.run(workspace, false, board => board.escalate(key, { reason: 'format', summary: 'A format must be chosen' }))
      await call('router.tick', {})
      return ticket.meta!.escalation!.threadRootId
    }
    const oldThread = await escalate()
    const request = { channelId, authorId: 'planning-bot', authorKind: 'bot' as const, card: {
      kind: 'decision' as const, decisionId: 'format', ticketKey: key, prompt: 'Which format?', options: [
        { id: 'csv', label: 'CSV', action: { type: 'ticket.transition' as const, to: 'todo' as const } }, { id: 'wait', label: 'Wait' },
      ],
    } }
    const old = (await call('channel.card.post', request)).message
    await call('ticket.reopen', { key })
    const threadRootId = await escalate()
    const expired = 'This escalation is no longer active.'
    await expect(rpc.invoke('channel.card.post', request, { sourceThreadRootId: oldThread })).rejects.toThrow(expired)
    await expect(call('channel.card.post', { ...request, card: { ...request.card, escalationThreadRootId: oldThread } })).rejects.toThrow(expired)
    const { message } = await call('channel.card.post', request)
    bind()
    expect(await call('ticket.get', { key })).toMatchObject({ needsHumanDecision: true, decisionCard: { messageId: message.id } })
    const action = { channelId, messageId: message.id, action: 'resolve_decision' as const, optionId: 'csv' }
    await expect(call('channel.card.action', { ...action, messageId: old.id })).rejects.toThrow(expired)
    await expect(call('channel.card.action', { ...action, reply: '格'.repeat(501) })).rejects.toMatchObject({ data: { details: expect.arrayContaining([expect.stringMatching(/reply.*500/)]) } })
    expect((await call('ticket.get', { key })).status).toBe('blocked')
    const reply = '格'.repeat(500)
    expect(await call('channel.card.action', { ...action, reply })).toMatchObject({ card: { resolvedOptionId: 'csv' } })
    bind()
    expect(await call('channel.card.action', { ...action, reply })).toMatchObject({ card: { resolvedOptionId: 'csv' } })
    const { replies } = await call('channel.thread.list', { channelId, threadRootId })
    expect(replies.filter(row => row.authorKind === 'user')).toMatchObject([{ authorId: 'user', text: expect.stringContaining(reply) }])
    expect((await call('channel.thread.list', { channelId, threadRootId: message.id })).replies).toEqual([])
    await expect.poll(() => call('ticket.get', { key })).toMatchObject({ status: 'todo' })
    expect((await call('ticket.chat.list', { key })).messages).toContainEqual(expect.objectContaining({ authorKind: 'user', text: expect.stringContaining(reply) }))
  })

  // Source: Compact inline channel decision card spec, ST-1.
  it('delivers a generated proposal with a long title and rationale to the main feed', async () => {
    const { key } = await call('ticket.create', { type: 'story', project: 'planning', title: '导'.repeat(160) })
    await call('ticket.proposal.create', { key, actor: 'bot:planning-bot', changes: { title: '导出报表' },
      summary: '导'.repeat(40), impact: ['核'.repeat(60), '对'.repeat(60), '验'.repeat(60)], reason: '便于核对。'.repeat(75) })
    const ticket = await call('ticket.get', { key })
    expect(ticket.decisionCard).toBeDefined()
    const card = ticket.decisionCard!.card
    expect(Array.from(card.prompt)).toHaveLength(40)
    expect(Array.from(card.summary!)).toHaveLength(182)
    const { messages } = await call('channel.message.list', { channelId })
    expect(messages).toMatchObject([{ id: ticket.decisionCard!.messageId, cards: [card] }])
    expect(messages[0].threadRootId).toBeUndefined()
    await call('channel.card.action', { channelId, messageId: messages[0].id, action: 'resolve_decision', optionId: 'accept', reply: '请保留原列顺序' })
    expect((await call('ticket.get', { key })).title).toBe('导出报表')
    expect((await call('channel.thread.list', { channelId, threadRootId: messages[0].id })).replies).toMatchObject([
      { authorKind: 'system' }, { authorKind: 'user', text: expect.stringContaining('请保留原列顺序') },
    ])
  })

  it('delivers pending cards in order after a channel write failure and service restart', async () => {
    const messagesPath = join(store.dir, 'messages')
    await writeFile(messagesPath, 'occupied')
    const { key } = await call('ticket.create', { title: 'Keep this ticket', sourceChannelId: channelId })
    await call('ticket.transition', { key, to: 'blocked', reason: 'Needs a decision' })
    expect(errors.splice(0)).toHaveLength(2)
    await rm(messagesPath)
    await mkdir(messagesPath)
    await writeFile(join(messagesPath, `${channelId}.jsonl`), '{"id":')
    bind()
    await call('router.tick', {})
    bind()
    await call('router.tick', {})
    expect((await call('channel.message.list', { channelId })).messages).toMatchObject([
      { cards: [{ ticketKey: key, status: 'todo' }] }, { cards: [{ ticketKey: key, status: 'blocked' }] },
    ])
  })

  // Source: Compact inline channel decision card spec, December approval revision.
  it('rejects new blocked options through both channel card posting entry points', async () => {
    const { key } = await call('ticket.create', { project: 'planning', title: 'Review export' })
    const request = { channelId, authorKind: 'bot', authorId: 'planning-bot', card: {
      kind: 'decision', ticketKey: key, decisionId: 'approve-export', prompt: 'Approve export?', options: [
        { id: 'approve', label: 'Approve', action: { type: 'ticket.transition', to: 'blocked' } }, { id: 'wait', label: 'Wait' },
      ],
    } } as const
    await expect(call('channel.card.post', request)).rejects.toThrow()
    await expect(store.postCard(request)).rejects.toThrow('cannot set a ticket to blocked')
    expect((await call('channel.message.list', { channelId })).messages).toEqual([])
    expect(await call('ticket.get', { key })).toMatchObject({ status: 'todo', blocked_reason: null })
  })

  // Source: Compact inline channel decision card spec, December approval revision.
  it('interprets a saved temporary-block approval as delivery after reloading the feed', async () => {
    const { key } = await call('ticket.create', { project: 'planning', title: 'Review export' })
    await call('ticket.transition', { key, to: 'in_progress' })
    await call('ticket.transition', { key, to: 'in_review' })
    const card = { kind: 'decision', ticketKey: key, decisionId: 'release', prompt: 'Approve export?', options: [
      { id: 'confirm', label: '确认通过', action: { type: 'ticket.instruct', kind: 'approve' } }, { id: 'wait', label: 'Wait' },
    ] } as const
    const { message } = await call('channel.card.post', { channelId, authorKind: 'bot', authorId: 'planning-bot', card })
    const legacy = { ...card, options: [
      { ...card.options[0], action: { type: 'ticket.transition', to: 'blocked', reason: '用户确认验收通过；单据暂停，待 Owner Bot 恢复验收并触发合入' } },
      { id: 'block', label: 'Block', action: { type: 'ticket.transition', to: 'blocked', reason: 'Waiting for requirements' } },
    ] }
    await writeFile(join(store.dir, 'messages', `${channelId}.jsonl`), `${JSON.stringify({ ...message, cards: [legacy] })}\n`)
    bind()
    const selection = { channelId, messageId: message.id, action: 'resolve_decision' as const }
    await expect(call('channel.card.action', { ...selection, optionId: 'block' })).rejects.toThrow('This decision option is no longer available.')
    expect(await call('ticket.get', { key })).toMatchObject({ status: 'in_review', blocked_reason: null })
    expect(await call('channel.card.action', { ...selection, optionId: 'confirm' })).toMatchObject({ card: { resolvedOptionId: 'confirm' } })
    await expect.poll(() => call('ticket.get', { key })).toMatchObject({ status: 'done', blocked_reason: null })
    const ticket = await call('ticket.get', { key })
    expect(ticket.history.some(entry => entry.to_status === 'blocked')).toBe(false)
    expect(ticket.history.filter(entry => entry.instruction)).toMatchObject([{ instruction: { kind: 'approve', text: '批准交付' } }])
  })

  it('recovers a confirmed action after a failed channel append without repeating the ticket instruction', async () => {
    const { key } = await call('ticket.create', { type: 'task', title: 'Confirm release' })
    await call('ticket.transition', { key, to: 'in_progress' })
    const { message } = await call('channel.card.post', { channelId, authorKind: 'bot', authorId: 'planning-bot', card: {
      kind: 'decision', ticketKey: key, decisionId: 'release', prompt: 'Approve release?', options: [
        { id: 'start', label: 'Approve', action: { type: 'ticket.transition', to: 'todo' } },
        { id: 'wait', label: 'Wait' }, { id: 'finish', label: 'Finish', action: { type: 'ticket.instruct', kind: 'approve' } },
      ],
    } })
    const select = (optionId: string) => call('channel.card.action', { channelId, messageId: message.id, action: 'resolve_decision', optionId })
    await expect(select('finish')).rejects.toMatchObject({ data: { code: 'approval_unavailable' } })
    expect((await call('channel.message.list', { channelId })).messages[0].cards?.[0]).not.toHaveProperty('resolvedOptionId')
    const path = join(store.dir, 'messages', `${channelId}.jsonl`)
    await rename(path, `${path}.saved`)
    await mkdir(path)
    try { await expect(select('start')).rejects.toThrow() } finally {
      await rm(path, { recursive: true })
      await rename(`${path}.saved`, path)
    }
    bind()
    await expect(select('wait')).rejects.toThrow()
    expect(await select('start')).toMatchObject({ card: { resolvedOptionId: 'start' } })
    bind()
    expect(await select('start')).toMatchObject({ card: { resolvedOptionId: 'start' } })
    await expect.poll(() => call('ticket.get', { key })).toMatchObject({ status: 'todo' })
    const ticket = await call('ticket.get', { key })
    expect(ticket.history.filter(item => item.instruction)).toHaveLength(1)
  })

  it('recognizes an already posted card after interruption before acknowledgement', async () => {
    let release: (() => void) | undefined
    const unsubscribe = store.subscribeMessages(() => { release = acquireBoardLock(join(workspace, 'tickets')) })
    try {
      await call('ticket.create', { title: 'Review scope', sourceChannelId: channelId })
      expect(errors.splice(0)).toMatchObject([{ code: 'board_locked' }])
    } finally {
      unsubscribe()
      release?.()
    }
    const before = await call('channel.message.list', { channelId })
    expect(before.messages).toHaveLength(1)
    bind()
    await call('router.tick', {})
    expect(await call('channel.message.list', { channelId })).toEqual(before)
  })

  it('persists one decision on the selected card, preserving its sibling and thread position', async () => {
    const { message: root } = await call('channel.message.post', { channelId, ...user, text: 'Pick an option' })
    const thread = { channelId, threadRootId: root.id }
    const first = { kind: 'decision' as const, decisionId: 'start', prompt: 'Start?', options: [{ id: 'go', label: 'Start' }, { id: 'wait', label: 'Wait' }] }
    const second = { ...first, decisionId: 'follow-up' }
    const { message } = await call('channel.thread.reply', { ...thread, authorId: 'planning-bot', authorKind: 'bot', cards: [first, second] })
    const target = { channelId, messageId: message.id, cardIndex: 1 }
    const resolve = { ...target, action: 'resolve_decision' as const, optionId: 'go' }
    await expect(call('channel.card.action', { ...resolve, optionId: 'missing' })).rejects.toThrow()
    await expect(call('channel.card.action', { ...target, action: 'approve_todo' })).rejects.toThrow()
    await expect(rpc.invoke('channel.card.action', { ...target, action: 'resolve_decision' })).rejects.toThrow()
    const [accepted, conflict] = await Promise.allSettled([call('channel.card.action', resolve), call('channel.card.action', { ...resolve, optionId: 'wait' })])
    expect(accepted).toMatchObject({ status: 'fulfilled', value: { card: { resolvedOptionId: 'go' } } })
    expect(conflict.status).toBe('rejected')
    bind()
    expect(await call('channel.card.action', resolve)).toEqual({ card: { ...second, resolvedOptionId: 'go' } })
    expect((await call('channel.thread.list', thread)).replies).toEqual([{ ...message, cards: [first, { ...second, resolvedOptionId: 'go' }] }])
    expect((await call('channel.message.list', { channelId })).threads).toMatchObject([{ threadRootId: root.id, replyCount: 1 }])
  })
})
