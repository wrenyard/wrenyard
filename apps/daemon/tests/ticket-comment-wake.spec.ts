import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi, type TestContext } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { commentEvent, TicketEventBus, type TicketCommentEvent } from '../lib/core/ticket/event-bus.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { ticketThreadBrief } from '../lib/core/ticket/thread-brief.mts'
import { PiRuntimeService, type PiLaunchSpec, type PiRuntimeListener } from '../lib/daemon/execution/pi-runtime-service.mts'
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
  const runtime = new PiRuntimeService({ readConfig: () => config })
  const wakes: PiLaunchSpec[] = []
  let respond: (spec: PiLaunchSpec) => Promise<string | { text?: string; error?: string }> = async () => 'Comment handled'
  let emit: PiRuntimeListener | undefined
  // Script the model turn. The kernel, tools, RPC handlers and stores run as in production.
  vi.spyOn(runtime, 'launch').mockImplementation(async (spec, options) => {
    wakes.push(spec)
    emit = options?.onEvent
    const outcome = await respond(spec)
    const { text = '', error } = typeof outcome === 'string' ? { text: outcome } : outcome
    if (text) options?.onEvent?.({ type: 'record', runId: spec.runId, attempt: 0, record: { type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text }] } } })
    return { runId: spec.runId, pid: 0, model, subscribe: () => () => {}, kill: async () => {}, wait: async () => ({
      exitCode: error ? 1 : 0, model, reasoningEffort: 'default', outputStarted: Boolean(text), timedOut: false, cancelled: false,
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

async function tool(spec: PiLaunchSpec, name: string, args: object) {
  const response = await fetch(spec.env!.WRENYARD_BOT_TOOL_URL, { method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }) })
  expect(response.ok, await response.text()).toBe(true)
}

// Source: V2 comment wake, worker context and commit hygiene spec, CMW_1a–d.
describe('Ticket comment delivery', () => {
  it('CMW_1a wakes the project owner once and lets it reopen the ticket and reply in the ticket thread', async context => {
    const { bridge, call, comments, feed, idle, kernel, response, wakes, warnings, store, destination } = await setup(context)
    const description = 'Show the complete preview.'
    const feedback = 'Move the caption above the footer. '
    const preview = `${feedback}${'预'.repeat(79 - feedback.length)}🙂`
    const body = `${preview} End of feedback.`
    const { key } = await call('ticket.create', { project, title: 'Review the preview', description })
    await call('ticket.transition', { key, to: 'in_progress' })
    await call('ticket.transition', { key, to: 'in_review' })
    response(async spec => {
      await tool(spec, 'ticket_reopen', { key, to: 'todo', reason: 'Move the caption above the footer.' })
      await tool(spec, 'ticket_comment', { key, body: 'I reopened the ticket for rework.' })
      return 'Rework requested'
    })
    const result = await call('ticket.comment', { key, body })
    expect(result.comments).toMatchObject([{ id: 'c1', author: 'local', body }])
    await idle()
    expect(await call('ticket.get', { key })).toMatchObject({ status: 'todo', description,
      comments: [{ author: 'local', body }, { author: `bot:${owner}`, body: 'I reopened the ticket for rework.' }],
      history: expect.arrayContaining([expect.objectContaining({ from_status: 'in_review', to_status: 'todo', reason: 'Move the caption above the footer.' })]),
    })
    expect(comments).toMatchObject([{ commentId: 'c1', author: 'local', body }])
    const [notice] = await feed()
    expect(notice).toMatchObject({ authorKind: 'system', authorId: 'system', text: expect.stringContaining(preview) })
    expect(notice.text).not.toContain('End of feedback.')
    expect(notice.text).toContain('频道 #preview 的负责人')
    expect(notice.threadRootId).toBeUndefined()
    const event = commentEvent(result, result.comments[0])
    await Promise.all([bridge.dispatchComment(event), bridge.dispatchComment(event),
      kernel.wakeOwner(destination!, notice, 'duplicate', { key: notice.id, event })])
    await idle()
    expect(wakes).toHaveLength(1)
    expect(wakes[0].bot?.system).toContain('You speak for the #preview project channel.')
    for (const part of [key, 'c1', body, 'ticket_reopen', 'ticket_comment']) expect(wakes[0].prompt).toContain(part)
    expect(await feed()).toEqual([notice])
    expect((await store.listThread({ channelId: notice.channelId, threadRootId: notice.id })).replies)
      .toMatchObject([{ authorKind: 'bot', authorId: owner, text: 'Rework requested' }])
    expect(warnings).toEqual([])
  })

  it.for(['sync', 'escalation'] as const)('CMW_1a uses the existing %s thread for the notice and reply', async (thread, context) => {
    const { root, bridge, call, destination, store, feed, idle, wakes } = await setup(context)
    const channelId = destination!.id
    const sync = await store.postMessage({ channelId, authorKind: 'system', authorId: 'ticket-board', text: 'Sync discussion' })
    const { key } = await call('ticket.create', { project, title: 'Review the synced preview' })
    TicketBoard.run(root, false, board => board.bindSyncThread([key], channelId, sync.id))
    let threadRootId = sync.id
    if (thread === 'escalation') {
      await call('ticket.transition', { key, to: 'in_progress' })
      const escalated = TicketBoard.run(root, false, board => board.escalate(key, { reason: 'format', summary: 'Choose the export format.' }))
      threadRootId = escalated.meta!.escalation!.threadRootId
      await bridge.flush()
      await idle()
    }
    const before = await feed()
    const previousWakes = wakes.length
    await call('ticket.comment', { key, body: 'Consider this detail.' })
    await idle()
    expect(wakes).toHaveLength(previousWakes + 1)
    expect(await feed()).toEqual(before)
    expect((await store.listThread({ channelId, threadRootId })).replies.slice(-2)).toMatchObject([
      { threadRootId, authorKind: 'system', authorId: 'system', text: expect.stringContaining('Consider this detail.') },
      { threadRootId, authorKind: 'bot', authorId: owner },
    ])
  })

  it('CMW_1b saves bot and system comments without emitting an event or waking a bot', async context => {
    const { root, bus, call, comments, feed, idle, wakes } = await setup(context, { trigger: true })
    const { key } = await call('ticket.create', { project, title: 'Check automated notes', labels: ['follow'] })
    const authors = ['bot:sample', 'worker:abc', 'router', 'ticket-bot', 'session', owner]
    for (const author of authors) await call('ticket.comment', { key, body: 'Automated note', author })
    const storyBot = 'story-bot:TKT-1'
    await expect(call('ticket.comment', { key, body: 'Automated note', author: storyBot })).rejects.toThrow('Operation outside Story Bot scope.')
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
    const { call, kernel, store, warnings, wakes } = await setup(context)
    const { key } = await call('ticket.create', { project, title: 'Retain feedback during shutdown' })
    const unsubscribe = store.subscribeMessages((_channel, message) => {
      if (message.authorId === 'system') void kernel.stop()
    })
    context.onTestFinished(unsubscribe)
    const body = 'Recheck the export dimensions.'
    expect(await call('ticket.comment', { key, body })).toMatchObject({ comments: [{ body }] })
    expect(await call('ticket.get', { key })).toMatchObject({ comments: [{ body }] })
    expect(warnings).toMatchObject([{ cause: { code: 'bot_unavailable' } }])
    expect(wakes).toEqual([])
  })

  // Source: Bot rework deadlock acceptance, ST-1.
  it('keeps waiting for rework details after an unrelated Bot comment or an attachment without text', async context => {
    const { call, feed, response, wakes, warnings } = await setup(context)
    const { key } = await call('ticket.create', { project, title: 'Adjust the preview caption' })
    await call('ticket.transition', { key, to: 'in_progress' })
    await call('ticket.transition', { key, to: 'in_review' })
    response(async spec => {
      expect(JSON.parse(spec.prompt.split('\n')[1]).triggers).toMatchObject([{ kind: 'human.message', instruction: { id: expect.any(String) } }])
      await tool(spec, 'ticket_rework', { brief: 'Which part should change?' })
      return ''
    })
    await call('ticket.instruct', { key, kind: 'rework' })
    await expect.poll(() => call('ticket.get', { key })).toMatchObject({ status: 'todo', meta: { awaiting_rework_details: true } })
    const brief = 'Move the caption above the footer.'
    await expect(call('ticket.reopen', { key, to: 'todo', actor: 'bot:other-bot', reason: brief })).rejects.toThrow('Cannot reopen')
    const unrelatedBody = 'The sidebar also needs attention.'
    const unrelated = await call('ticket.comment', { key, body: unrelatedBody, author: 'bot:other-bot' })
    expect(unrelated.meta?.awaiting_rework_details).toBe(true)
    expect(unrelated.comments.at(-1)).toMatchObject({ author: 'bot:other-bot', body: unrelatedBody })
    const author = `bot:${owner}`
    const png = await readFile(new URL('../../../docs/images/agents.png', import.meta.url))
    const { token } = await call('ticket.attachment.upload', { name: 'preview.png', data: png.toString('base64') })
    const attachment = await call('ticket.comment', { key, body: ' \n ', author, uploads: [token] })
    expect(attachment.meta?.awaiting_rework_details).toBe(true)
    expect(attachment.comments.at(-1)).toMatchObject({ author, attachments: [expect.any(String)] })
    const clarified = await call('ticket.comment', { key, body: brief, author })
    expect(clarified.status).toBe('todo')
    expect(clarified.meta).not.toHaveProperty('awaiting_rework_details')
    expect(clarified.comments.at(-1)).toMatchObject({ author, body: brief })
    expect(ticketThreadBrief(clarified)).toContain(brief)
    expect(wakes).toHaveLength(1)
    expect(await feed()).toEqual([])
    expect(warnings).toEqual([])
  })

  it('CMW_1d includes a matching bot.json trigger and its comment data in the owner turn', async context => {
    const { call, idle, wakes, warnings } = await setup(context, { trigger: true })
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
    expect(warnings).toEqual([])
  })

  // Source: Independent Bot Harness spec, section 9 (2026-12-11): ticket discussions report typing across queueing, thinking, tool calls and drafting, and report failed separately.
  it('exposes typing only during a ticket discussion turn and reports a failed turn separately', async context => {
    const { call, response, emit } = await setup(context)
    const { key } = await call('ticket.create', { title: 'Review typing status' })
    let launched!: (spec: PiLaunchSpec) => void
    const started = new Promise<PiLaunchSpec>(resolve => { launched = resolve })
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
      // ticket.instruct returns as soon as the trigger is accepted: typing is already active while queued.
      await call('ticket.instruct', { key, kind: 'follow_up', text: 'Check this ticket' })
      await assertTypingOnly()
      const spec = await started
      const stream = (type: string) => emit()?.({ type: 'record', runId: spec.runId, attempt: 0, record: { type: 'message_update', assistantMessageEvent: { type } } })
      stream('thinking_delta')
      await assertTypingOnly()
      await tool(spec, 'ticket_inspect', {})
      await assertTypingOnly()
      stream('text_delta')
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
