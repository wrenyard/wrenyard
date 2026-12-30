import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi, type TestContext } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { commentEvent, TicketEventBus, type TicketCommentEvent } from '../lib/core/ticket/event-bus.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { ticketThreadBrief } from '../lib/core/ticket/thread-brief.mts'
import { AgentExecutor, type AgentEventListener, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { createBotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const project = 'preview/exports'
const owner = 'preview-bot'
const model = 'fixture/model'

async function setup({ onTestFinished }: TestContext, { channel = true, enabled = true, trigger = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ticket-comments-'))
  const stateRoot = join(root, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  const workspaceBotsDir = join(root, 'bots')
  await mkdir(workspaceBotsDir)
  const store = new ChannelStore({ workspaceRoot: root, stateRoot })
  if (channel) await store.reconcileProjectChannels([project])
  const destination = await store.getChannelByRootProject(project)
  const botDir = join(workspaceBotsDir, owner)
  await createBotDirectory(botDir, { name: owner, body: 'Handle comments about the preview.' })
  await writeFile(join(botDir, 'bot.json'), JSON.stringify({ enabled, ...(trigger && { triggers: [{
    id: 'comment', on: 'ticket.commented', channelId: destination!.id, filter: { project, labels: ['follow'] },
    prompt: 'Follow comment {{commentId}} by {{author}}: {{body}}',
  }] }) }))

  const config = normalizeWrenyardServiceConfig({ workspace: { root } }, { configDir: root })
  const runtime = new AgentExecutor({ readConfig: () => config })
  const wakes: AgentRunSpec[] = []
  let respond: (spec: AgentRunSpec) => Promise<string | { text?: string; error?: string }> = async () => 'Comment handled'
  let emit: AgentEventListener | undefined
  // Script the model turn. The kernel, tools, RPC handlers and stores run as in production.
  vi.spyOn(runtime, 'run').mockImplementation(async (spec, options) => {
    wakes.push(spec)
    emit = options?.onEvent
    const outcome = await respond(spec)
    const { text = '', error } = typeof outcome === 'string' ? { text: outcome } : outcome
    if (text) options?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: text })
    return { runId: spec.meta.runId, pid: 0, model, subscribe: () => () => {}, cancel: async () => {}, result: Promise.resolve({
      status: error ? 'failed' as const : 'completed' as const, finalText: text, exitCode: error ? 1 : 0, model, reasoningEffort: 'default', outputStarted: Boolean(text), timedOut: false, cancelled: false,
      ...(error && { error }),
    }) }
  })
  const rpc = new RpcRouter()
  const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
  const bus = new TicketEventBus()
  const comments: TicketCommentEvent[] = []
  bus.subscribe(event => { if (event.type === 'ticket.commented') comments.push(event) })
  const warnings: unknown[] = []
  const bridge = new ChannelTicketBridge(root, store, error => warnings.push(error), bus)
  const tickets = new TicketRouterService(root, () => config, await fixedBudget(), runtime, bridge, bus, id => kernel.hasBot(id))
  registerTicketHandlers(rpc, tickets, runtime, () => config)
  registerProjectHandlers(rpc, { workspaceRoot: root })
  const kernel = createBotAgentKernel({ ticketEvents: bus, workspaceRoot: root, workspaceBotsDir, deviceBotsDir: join(root, 'device'),
    stateDir: join(stateRoot, 'bots'), channels: store, rpc, piRuntime: runtime, log: (level, message) => { if (level !== 'info') warnings.push(message) } })
  bridge.wakeOwner = kernel.wakeOwner
  bridge.wakeEscalation = kernel.wakeEscalation
  bridge.botRunnable = kernel.runnable
  registerChannelHandlers(rpc, store, bridge, kernel.channelActivity)
  onTestFinished(async () => {
    try {
      await kernel.stop()
      await tickets.stop()
      await runtime.shutdown()
    } finally {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      await rm(root, { recursive: true, force: true })
    }
  })
  if (destination?.rootProject) await kernel.ensureProjectBot(destination.rootProject)
  await kernel.start()
  const response = (handler: typeof respond) => { respond = handler }
  const idle = () => expect.poll(() => kernel.busy).toBe(false)
  const feed = () => call('channel.message.list', { channelId: destination!.id }).then(result => result.messages)
  return { root, call, bridge, store, kernel, bus, comments, destination, warnings, wakes, response, idle, feed, emit: () => emit }
}

async function tool(spec: AgentRunSpec, name: string, args: object) {
  const response = await fetch(spec.env!.WRENYARD_BOT_TOOL_URL, { method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }) })
  expect(response.ok, await response.text()).toBe(true)
}

// Source: V2 comment wake, worker context and commit hygiene spec, CMW_1a–d.
describe('Ticket comment delivery', () => {
  it('CMW_1a wakes the project owner silently once and lets it reopen and comment inside the ticket without channel echo', async context => {
    const { bridge, call, comments, feed, idle, kernel, response, wakes, warnings, destination } = await setup(context)
    const description = 'Show the complete preview.'
    const feedback = 'Move the caption above the footer. '
    const preview = `${feedback}${'预'.repeat(79 - feedback.length)}🙂`
    const body = `${preview} End of feedback.`
    const { key } = await call('ticket.create', { project, title: 'Review the preview', description })
    await call('ticket.close', { key })
    response(async spec => {
      if (spec.meta.owner?.kind === 'ticket-bot') return ''
      await tool(spec, 'ticket_reopen', { key, to: 'todo', reason: 'Move the caption above the footer.' })
      await tool(spec, 'ticket_comment', { key, body: 'I reopened the ticket for rework.' })
      return 'Rework requested'
    })
    const result = await call('ticket.comment', { key, body })
    expect(result.comments).toMatchObject([{ id: 'c1', author: 'local', body }])
    await idle()
    expect(await call('ticket.get', { key })).toMatchObject({ status: 'todo', description,
      comments: [{ author: 'local', body }, { author: `bot:${owner}`, body: 'I reopened the ticket for rework.' }],
      history: expect.arrayContaining([expect.objectContaining({ from_status: 'cancelled', to_status: 'todo' })]),
    })
    expect(comments).toMatchObject([{ commentId: 'c1', author: 'local', body }])
    expect(await feed()).toEqual([])
    const event = commentEvent(result, result.comments[0])
    const dedupKey = `ticket.comment:${key}:c1`
    await Promise.all([bridge.dispatchComment(event), bridge.dispatchComment(event),
      kernel.wakeOwner(destination!, 'duplicate', { key: dedupKey, event })])
    await idle()
    const ownerWakes = wakes.filter(spec => spec.meta.owner?.kind !== 'ticket-bot')
    expect(ownerWakes).toHaveLength(1)
    expect(ownerWakes[0].systemPrompt).toContain('You speak for the #preview project channel.')
    expect(ownerWakes[0].systemPrompt).toContain('Your final text stays private.')
    for (const part of [key, 'c1', body, 'ticket_rework', 'ticket_reopen', 'ticket_comment', '后台静默', 'decision']) {
      expect(ownerWakes[0].prompt).toContain(part)
    }
    expect(await feed()).toEqual([])
    expect(warnings).toEqual([])
  })

  it.for(['sync', 'escalation'] as const)('CMW_1a keeps %s thread free of system notices and bot auto-replies while allowing ticket rework', async (thread, context) => {
    const { root, bridge, call, destination, store, feed, idle, response, wakes, warnings } = await setup(context)
    const channelId = destination!.id
    const sync = await store.postMessage({ channelId, authorKind: 'system', authorId: 'ticket-board', text: 'Sync discussion' })
    const { key } = await call('ticket.create', { project, title: 'Review the synced preview' })
    TicketBoard.run(root, false, board => board.bindSyncThread([key], channelId, sync.id))
    const threadRootId = sync.id
    await call('ticket.transition', { key, to: 'in_progress' })
    if (thread === 'escalation') {
      TicketBoard.run(root, false, board => board.escalate(key, { reason: 'format', summary: 'Choose the export format.' }))
      await bridge.flush()
      await idle()
      expect(await feed()).toEqual([sync])
    }
    const beforeFeed = await feed()
    const beforeReplies = (await store.listThread({ channelId, threadRootId })).replies
    const previousOwnerWakes = wakes.filter(spec => spec.meta.owner?.kind !== 'ticket-bot').length
    response(async spec => {
      if (spec.meta.owner?.kind === 'ticket-bot') return ''
      await tool(spec, 'ticket_rework', { key, text: 'Tighten the preview spacing.' })
      await tool(spec, 'ticket_comment', { key, body: 'Sent back for spacing rework.' })
      return 'Silent turn summary should stay private'
    })
    await call('ticket.comment', { key, body: 'Consider this detail.' })
    await idle()
    expect(wakes.filter(spec => spec.meta.owner?.kind !== 'ticket-bot')).toHaveLength(previousOwnerWakes + 1)
    expect(await call('ticket.get', { key })).toMatchObject({
      status: 'todo',
      comments: expect.arrayContaining([
        expect.objectContaining({ author: 'local', body: 'Consider this detail.' }),
        expect.objectContaining({ author: `bot:${owner}`, body: 'Tighten the preview spacing.' }),
        expect.objectContaining({ author: `bot:${owner}`, body: 'Sent back for spacing rework.' }),
      ]),
    })
    expect(await feed()).toEqual(beforeFeed)
    expect((await store.listThread({ channelId, threadRootId })).replies).toEqual(beforeReplies)
    expect(warnings).toEqual([])
  })

  it('allows explicit message decision cards from a silent comment wake to reach the project channel without echoing final text', async context => {
    const { root, call, destination, store, feed, idle, response, warnings } = await setup(context)
    const channelId = destination!.id
    const sync = await store.postMessage({ channelId, authorKind: 'system', authorId: 'ticket-board', text: 'Planning thread' })
    const threaded = await call('ticket.create', { project, title: 'Clarify threaded preview scope' })
    TicketBoard.run(root, false, board => board.bindSyncThread([threaded.key], channelId, sync.id))
    response(async spec => {
      if (spec.meta.owner?.kind === 'ticket-bot') return ''
      await tool(spec, 'message', {
        text: '评论涉及导出范围变更，请确认是否纳入当前单据。',
        cards: [{
          kind: 'decision',
          ticketKey: threaded.key,
          prompt: '是否将页脚改造纳入当前单据？',
          options: [{ id: 'include', label: '纳入当前单据' }, { id: 'split', label: '拆分新单' }],
        }],
      })
      return '已发送决策卡等待拍板。'
    })
    await call('ticket.comment', { key: threaded.key, body: '顺手把页脚布局也改了吧。' })
    await idle()
    const threadReplies = (await store.listThread({ channelId, threadRootId: sync.id })).replies
    expect(threadReplies).toHaveLength(1)
    expect(threadReplies[0]).toMatchObject({
      authorKind: 'bot',
      authorId: owner,
      text: '评论涉及导出范围变更，请确认是否纳入当前单据。',
      cards: [expect.objectContaining({ kind: 'decision', ticketKey: threaded.key, prompt: '是否将页脚改造纳入当前单据？' })],
    })
    expect(await store.pendingDecision(destination!, threaded.key)).toMatchObject({
      threadRootId: sync.id,
      card: expect.objectContaining({ kind: 'decision', ticketKey: threaded.key }),
    })
    expect(await feed()).toEqual([sync])

    const standalone = await call('ticket.create', { project, title: 'Clarify standalone preview scope' })
    response(async spec => {
      if (spec.meta.owner?.kind === 'ticket-bot') return ''
      await tool(spec, 'message', {
        to: '#preview',
        text: '需要确认默认导出格式。',
        cards: [{
          kind: 'decision',
          ticketKey: standalone.key,
          prompt: '默认导出哪种格式？',
          options: [{ id: 'csv', label: 'CSV' }, { id: 'json', label: 'JSON' }],
        }],
      })
      return '不应回显的静默总结。'
    })
    await call('ticket.comment', { key: standalone.key, body: '导出格式请拍板一下。' })
    await idle()
    const botFeedMessages = (await feed()).filter(message => message.authorKind === 'bot')
    expect(botFeedMessages).toHaveLength(1)
    expect(botFeedMessages[0]).toMatchObject({
      authorId: owner,
      text: '需要确认默认导出格式。',
      cards: [expect.objectContaining({ kind: 'decision', ticketKey: standalone.key, prompt: '默认导出哪种格式？' })],
    })
    expect(await store.pendingDecision(destination!, standalone.key)).toMatchObject({
      card: expect.objectContaining({ kind: 'decision', ticketKey: standalone.key }),
    })
    expect(warnings).toEqual([])
  })

  it('CMW_1b saves bot and system comments without emitting an event or waking a bot', async context => {
    const { root, bus, call, comments, feed, idle, wakes } = await setup(context, { trigger: true })
    const { key } = await call('ticket.create', { project, title: 'Check automated notes', labels: ['follow'] })
    const authors = ['bot:sample', 'worker:abc', 'router', 'ticket-bot', 'session', owner]
    for (const author of authors) await call('ticket.comment', { key, body: 'Automated note', author })
    const storyBot = 'story-bot:TKT-1'
    await expect(call('ticket.comment', { key, body: 'Automated note', author: storyBot })).rejects.toThrow('The Story Bot is retired.')
    TicketBoard.run(root, false, board => board.comment(key, 'Automated note', storyBot), bus)
    await idle()
    expect((await call('ticket.get', { key })).comments.map(comment => comment.author)).toEqual([...authors, storyBot])
    expect(comments).toEqual([])
    expect(wakes).toEqual([])
    expect(await feed()).toEqual([])
  })

  it.for([
    { channel: false, enabled: true, code: 'channel_unavailable' },
    { channel: true, enabled: false, code: 'bot_unavailable' },
  ])('CMW_1c keeps the comment when the owner handoff fails with $code', async (options, context) => {
    const { call, comments, destination, feed, idle, wakes, warnings } = await setup(context, options)
    const { key } = await call('ticket.create', { project, title: 'Retain unhandled feedback' })
    const saved = { id: 'c1', author: 'local', body: 'Preserve this feedback.' }
    expect(await call('ticket.comment', { key, body: saved.body })).toMatchObject({ comments: [saved] })
    expect(await call('ticket.get', { key })).toMatchObject({ comments: [saved] })
    await idle()
    expect(comments).toMatchObject([{ commentId: saved.id, author: saved.author, body: saved.body }])
    expect(warnings).toMatchObject([{ cause: { code: options.code } }])
    expect(wakes).toEqual([])
    if (destination) expect(await feed()).toEqual([])
  })

  it('CMW_1c keeps the comment if the owner stops before the wake is accepted', async context => {
    const { bridge, call, feed, kernel, warnings, wakes } = await setup(context)
    const { key } = await call('ticket.create', { project, title: 'Retain feedback during shutdown' })
    const wakeOwner = bridge.wakeOwner!
    bridge.wakeOwner = async (...args) => {
      await kernel.stop()
      return wakeOwner(...args)
    }
    const body = 'Recheck the export dimensions.'
    expect(await call('ticket.comment', { key, body })).toMatchObject({ comments: [{ body }] })
    expect(await call('ticket.get', { key })).toMatchObject({ comments: [{ body }] })
    expect(warnings).toMatchObject([{ cause: { code: 'bot_unavailable' } }])
    expect(wakes).toEqual([])
    expect(await feed()).toEqual([])
  })

  // Source: Bot rework deadlock acceptance, ST-1.
  it('refuses an empty rework brief without waking the ticket Bot', async context => {
    const { call, wakes } = await setup(context)
    const { key } = await call('ticket.create', { project, title: 'Adjust the preview caption' })
    await expect(call('ticket.rework', { key, text: '  ' })).rejects.toThrow('Invalid params')
    expect(wakes).toEqual([])
  })

  it('CMW_1d includes a matching bot.json trigger and its comment data in the owner turn', async context => {
    const { call, feed, idle, wakes, warnings } = await setup(context, { trigger: true })
    const matching = await call('ticket.create', { project, title: 'Track feedback', labels: ['follow'] })
    const other = await call('ticket.create', { project, title: 'Keep other feedback separate' })
    const body = 'Move the preview caption.'
    await call('ticket.comment', { key: matching.key, body })
    await idle()
    await call('ticket.comment', { key: other.key, body: 'A different comment.' })
    await idle()
    expect(wakes).toHaveLength(2)
    expect(wakes[0].prompt).toContain(`[ticket.commented] Follow comment c1 by local: ${body}`)
    expect(wakes[0].prompt).toContain(JSON.stringify(body))
    expect(wakes[1].prompt).not.toContain('[ticket.commented]')
    expect(await feed()).toEqual([])
    expect(warnings).toEqual([])
  })

  // Source: Independent Bot Harness spec, section 9 (2026-12-11): ticket discussions report typing across queueing, thinking, tool calls and drafting, and report failed separately.
  it('exposes typing only during a ticket discussion turn and reports a failed turn separately', async context => {
    const { call, response, emit } = await setup(context)
    const { key } = await call('ticket.create', { title: 'Review typing status' })
    let launched!: (spec: AgentRunSpec) => void
    const started = new Promise<AgentRunSpec>(resolve => { launched = resolve })
    let release!: (answer: string) => void
    const finished = new Promise<string>(resolve => { release = resolve })
    response(async spec => {
      launched(spec)
      return finished
    })
    const assertTypingOnly = async () => {
      const chat = await call('ticket.chat.list', { key })
      expect(chat.activeRuns).toEqual([expect.objectContaining({ botId: 'ticket-bot', status: 'typing' })])
      expect(chat.activeRuns[0]).not.toHaveProperty('toolKind')
    }
    try {
      void call('ticket.chat.send', { key, message: 'Check this ticket' })
      const spec = await started
      const stream = (type: 'thinking.delta' | 'text.delta') => emit()?.({ type, runId: spec.meta.runId, attempt: 0, ts: Date.now(), delta: '' })
      stream('thinking.delta')
      await assertTypingOnly()
      await tool(spec, 'ticket_inspect', {})
      await assertTypingOnly()
      stream('text.delta')
      await assertTypingOnly()
      expect(JSON.stringify(await call('ticket.chat.list', { key }))).not.toContain('ticket_inspect')
    } finally {
      release('Ticket checked')
    }
    await expect.poll(async () => (await call('ticket.chat.list', { key })).activeRuns).toEqual([])
    expect((await call('ticket.chat.list', { key })).messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ authorId: 'ticket-bot', text: 'Ticket checked' }),
    ]))

    // A failed turn exposes failed with its reason until another turn succeeds.
    response(async () => ({ error: 'Model backend unavailable' }))
    await expect(call('ticket.chat.send', { key, message: 'Try again' })).rejects.toThrow('Model backend unavailable')
    expect((await call('ticket.chat.list', { key })).activeRuns).toEqual([
      expect.objectContaining({ botId: 'ticket-bot', status: 'failed', error: 'Model backend unavailable' }),
    ])

    response(async () => 'Recovered reply')
    await expect(call('ticket.chat.send', { key, message: 'Retry now' })).resolves.toMatchObject({ text: 'Recovered reply' })
    expect((await call('ticket.chat.list', { key })).activeRuns).toEqual([])
  })
})
