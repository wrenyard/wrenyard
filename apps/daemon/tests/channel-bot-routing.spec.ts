import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TICKET_AUTHORING_PATH, TICKET_AUTHORING_TEMPLATE } from '@wrenyard/protocol/workspace'
import { agentToolSpecs } from '../lib/daemon/services/bot-agents/tools.mts'
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite.ts'
import { createDocumentAuthority } from '../lib/daemon/services/document-authority.mts'
import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import { channelAttachmentUrl, type ChannelMessage, type ChannelRecord, type DecisionCardPayload } from '@wrenyard/protocol/channel'
import { renderTerminalPng } from '../lib/core/router/acceptance.mts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { escalationEvent, TicketEventBus } from '../lib/core/ticket/event-bus.mts'
import { acknowledgeChannelEvents, pendingChannelEvents } from '../lib/core/ticket/channel-events.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketView } from '../lib/core/ticket/types.mts'
import type { TicketChatListResult } from '@wrenyard/protocol/workspace'
import { PiRuntimeService, piArgs, type PiLaunchSpec, type PiRuntimeListener } from '../lib/daemon/execution/pi-runtime-service.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import { WorkspaceDocService } from '../lib/daemon/services/workspace-doc-service.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { registerWorkspaceDocHandlers } from '../lib/server/handlers/workspace-doc.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

// Source: V2 channel and owner bot spec. Script only the nondeterministic Pi turn.
let root: string, rpc: RpcRouter, kernel: BotAgentKernel, channel: ChannelRecord, store: ChannelStore
let tickets: TicketRouterService, bridge: ChannelTicketBridge, sessions: TicketSessionService
let createKernel: () => BotAgentKernel
let respond: (spec: PiLaunchSpec) => string | Promise<string>
/** The event listener of the latest Pi launch, so a test can stream records into the real turn. */
let emit: PiRuntimeListener | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'channel-routing-'))
  const workspaceRoot = root, stateRoot = join(root, 'state'), workspaceBotsDir = join(root, 'bots')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  await mkdir(workspaceBotsDir)
  await createBotDirectory(join(workspaceBotsDir, 'owner'), { name: 'Coordinator', body: '' })
  await createBotDirectory(join(workspaceBotsDir, 'peer'), { name: 'Design Lead', body: '' })
  await createBotDirectory(join(workspaceBotsDir, 'outside'), { name: 'Other', body: '' })
  rpc = new RpcRouter()
  const config = normalizeWrenyardServiceConfig({ workspace: { root }, router: { intervalMs: 120_000 },
    models: { default: { model: 'bot-model' } } }, { configDir: root })
  const runtime = new PiRuntimeService({ readConfig: () => config })
  respond = () => 'Acknowledged'
  vi.spyOn(runtime, 'launch').mockImplementation(async (spec, options) => {
    expect(spec.role).toBe(spec.owner?.kind === 'planner' ? 'planner' : spec.readOnly ? 'reviewer' : 'bots')
    emit = options?.onEvent
    const reply = await respond(spec)
    options?.onEvent?.({ type: 'record', runId: spec.runId, attempt: 0, record: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } } })
    const model = 'bot-model'
    return { runId: spec.runId, pid: 0, model, subscribe: () => () => {}, kill: async () => {},
      wait: async () => ({ exitCode: 0, model, reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false }) }
  })
  const persistence = createJsonlPersistence({ workspaceRoot, stateRoot })
  const docs = createDocumentAuthority({ workspaceRoot, stateRoot, persistence })
  const workspaceDocs = new WorkspaceDocService(root, docs)
  store = new ChannelStore({ workspaceRoot, stateRoot })
  const events = new TicketEventBus()
  createKernel = () => createBotAgentKernel({ ticketEvents: events, workspaceRoot, workspaceBotsDir, deviceBotsDir: join(root, 'device'), stateDir: join(stateRoot, 'bots'),
    channels: store, rpc, piRuntime: runtime, log: () => {},
    deliverTicketMessage: (ticket, trigger, author) => tickets.chat!.receiveMessage(ticket, trigger, author) })
  kernel = createKernel()
  bridge = new ChannelTicketBridge(root, store, error => { throw error }, events)
  bridge.wakeEscalation = (...args) => kernel.wakeEscalation(...args)
  bridge.wakeOwner = (...args) => kernel.wakeOwner(...args)
  bridge.botRunnable = id => kernel.runnable(id)
  tickets = new TicketRouterService(root, () => config, await fixedBudget(), runtime, bridge, events)
  sessions = new TicketSessionService(root, tickets.engine.projects, runtime, () => config)
  registerTicketHandlers(rpc, tickets, runtime, () => config, (...args) => kernel.deliverMessage(...args), sessions)
  registerWorkspaceDocHandlers(rpc, workspaceDocs)
  registerProjectHandlers(rpc, { workspaceRoot })
  registerChannelHandlers(rpc, store, bridge, kernel.channelActivity)
  registerAgentHandlers(rpc, { kernel })
  await kernel.start()
  channel = await store.createChannel({ name: 'planning', ownerBotId: 'owner', memberBotIds: ['peer'] })
})

afterEach(async () => {
  await tickets?.stop()
  await kernel?.stop()
  await rm(root, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function post(text: string, threadRootId?: string) {
  // Wait for the actual reply before checking that any follow-up work has drained.
  const reply = deferred<void>()
  const unsubscribe = store.subscribeMessages((target, message) => {
    if (target.id === channel.id && message.threadRootId === threadRootId && message.authorKind === 'bot' && message.text) reply.resolve()
  })
  try {
    const result = await rpc.invoke(threadRootId ? 'channel.thread.reply' : 'channel.message.post', {
      channelId: channel.id, authorId: 'user', authorKind: 'user', text, ...(threadRootId ? { threadRootId } : {}),
    }) as { message: ChannelMessage }
    await reply.promise
    await idle()
    return result.message
  } finally {
    unsubscribe()
  }
}

async function idle() {
  await expect.poll(() => kernel.busy || kernel.list().some(bot => bot.queued)).toBe(false)
  expect(kernel.list().map(bot => bot.error).filter(Boolean)).toEqual([])
}

async function messages() { return (await store.listMessages({ channelId: channel.id })).messages }

async function registerProject(id: string) {
  const directory = join(root, 'projects', id)
  const name = id.split('/').at(-1)!
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, `${name}.wyproj`), JSON.stringify({ name, description: id, hosts: { [hostname()]: root } }))
}

const excludedBotTools = ['read', 'ls', 'find', 'grep', 'bash', 'write', 'edit', 'session']

// Source: Unified Bot and Worker messaging spec, UBW_8a.
it.each([
  { bash: true, session: true },
  { bash: { timeoutSeconds: 60 }, session: 'obsolete' },
])('isolates project Bot tools and accepts a valid legacy agent grant (%j)', async legacyTools => {
  const project = 'formats'
  await registerProject(project)
  await store.reconcileProjectChannels([project])
  channel = (await store.getChannelByRootProject(project))!
  const directory = join(root, 'bots', channel.ownerBotId)
  await createBotDirectory(directory, { name: 'Formats', body: 'Review the export workflow.' })
  const configPath = join(directory, 'bot.json')
  const config = JSON.stringify({ tools: { ...legacyTools, memory: true } })
  await writeFile(configPath, config)
  await kernel.reconcileProjectBots(new Set([project]), new Set())
  expect(kernel.runnable(channel.ownerBotId)).toBe(true)

  const { key } = await tickets.operations['ticket.create']({ title: 'Select an export format', project })
  respond = async spec => {
    expect(spec.bot?.tools).toEqual(expect.arrayContaining(['ticket_show', 'memory', 'message', 'evidence_view']))
    expect(spec.bot?.tools.filter(name => excludedBotTools.includes(name))).toEqual([])
    expect(spec.bot?.tools.includes('agent')).toBe(legacyTools.session === true)
    expect(spec.bot?.system).toContain('ask the ticket Bot to check its fact pack')
    // Source: Concise Bot replies spec, section 5.5.
    expect(spec.bot?.system).toContain('send the ruling and any next action directly with message to: "#<KEY>"')
    expect(spec.bot?.system).toContain('skip ticket_comment for this handoff. Reply in the channel thread with one sentence giving the outcome.')
    expect(spec.bot?.system).toContain('Only after the user has decided, send the final ruling to "#<KEY>" with message.')
    expect(spec.bot?.system).not.toContain('then send the outcome to "#<KEY>"')
    expect(spec.bot?.system).not.toContain('(#root)')
    for (const name of ['bash', 'session']) await expect(callTool(spec, name, {})).rejects.toThrow('Invalid bot tool call')
    await callTool(spec, 'load_tools', { groups: ['ticket_read'] })
    expect(await callTool(spec, 'ticket_show', { key })).toMatchObject({ key, title: 'Select an export format' })
    return 'Ticket reviewed'
  }
  await post(`What is the status of ${key}?`)
  expect((await messages()).at(-1)?.text).toBe('Ticket reviewed')
  expect(await readFile(configPath, 'utf8')).toBe(config)
})

// Source: Unified Bot and Worker messaging spec, UBW_8a.
it('starts the ticket Bot with business tools only', async () => {
  const { key } = await tickets.operations['ticket.create']({ title: 'Select an export format', project: 'formats' })
  respond = async spec => {
    const argv = piArgs({ ...spec, model: 'bot-model', reasoningEffort: 'default' })
    expect(argv).toEqual(expect.arrayContaining(['--no-extensions', '--no-mcp', '--no-skills', '--no-context-files']))
    const names = argv[argv.indexOf('--tools') + 1].split(',').sort()
    expect(spec.bot?.system).toContain('Never ask a person a question in this ticket discussion.')
    expect(names).toEqual(['evidence_view', 'instruction', 'message', 'pi_session', 'spec_read', 'ticket_approve_done', 'ticket_deliver', 'ticket_e2e_mark', 'ticket_inspect', 'ticket_retry_delivery', 'ticket_reverify', 'ticket_rework'])
    expect(spec.bot?.system).toContain('Use pi_session for the external Pi sessions of this ticket')
    expect(spec.prompt).toContain('"factPack":')
    // Source: Unified channel and named Bot addressing spec, section 1.3: the Worker is continued through pi_session, never by address.
    expect(spec.bot?.system).not.toContain('to "worker"')
    expect(spec.bot?.system).toContain(`This ticket’s project channel is "#formats": escalate to it with message to: "#formats"`)
    expect(spec.bot?.system).toContain('continue this ticket’s main Worker with pi_session op resume')
    expect(spec.bot?.system).toContain('request rework only with pi_session op resume')
    for (const name of excludedBotTools) await expect(callTool(spec, name, {})).rejects.toThrow('Invalid bot tool call')
    expect(await callTool(spec, 'ticket_inspect', {})).toMatchObject({ key, title: 'Select an export format' })
    return 'Ticket facts checked'
  }
  await expect(rpc.invoke('ticket.chat.send', { key, message: 'Check this ticket' })).resolves.toMatchObject({ text: 'Ticket facts checked' })
})

// Source: Unified channel and named Bot addressing spec, section 1.3. A report closes the loop: the Owner Bot rules and the ruling returns to the ticket channel.
it('answers a ticket channel report with a ruling that is delivered back to that ticket channel', async () => {
  const project = 'formats'
  await store.reconcileProjectChannels([project])
  const destination = (await store.getChannelByRootProject(project))!
  await kernel.ensureProjectBot(project)
  const { key } = await tickets.operations['ticket.create']({ title: 'Select an export format', project })
  const ruling = 'Ruling: keep CSV. JSON is out of scope for this ticket and is filed separately.'
  const rulings: string[] = []
  respond = async spec => {
    if (spec.owner?.kind === 'ticket-bot') {
      if (spec.prompt.includes('Report the blocker')) {
        await callTool(spec, 'message', { to: '#formats', text: 'The export format is undecided.', category: 'product_decision' })
        return 'Reported to the project channel.'
      }
      rulings.push(spec.prompt)
      return ''
    }
    expect(spec.bot?.system).toContain('Handle every report')
    // The Owner Bot reads the report followed by its envelope.
    expect(spec.prompt).toContain(`Current message: [message from ticket-bot:${key}] The export format is undecided.\n\n[report from #${key}] Select an export format · todo · candidate none · gates 0/0\ncategory: product_decision\nevidence: none`)
    await callTool(spec, 'message', { to: `#${key}`, text: ruling })
    return 'Ruled.'
  }
  await expect(rpc.invoke('ticket.chat.send', { key, message: 'Report the blocker' })).resolves.toMatchObject({ text: 'Reported to the project channel.' })
  await idle()
  await expect.poll(() => rulings.length, { timeout: 5000 }).toBe(1)
  expect(JSON.parse(rulings[0].split('\n')[1]).triggers).toMatchObject([{ kind: 'ticket.message', message: { author: '#formats', text: ruling } }])
  const { messages: thread } = await rpc.invoke('ticket.chat.list', { key }) as TicketChatListResult
  expect(thread.filter(message => message.authorId === '#formats')).toMatchObject([{ authorId: '#formats', authorName: '#formats', text: ruling }])
  const feed = (await store.listMessages({ channelId: destination.id })).messages
  const report = feed.find(message => message.cards?.some(card => card.ticketKey === key))!
  expect(report).toMatchObject({ authorId: 'system', cards: [{ kind: 'ticket', ticketKey: key }] })
  expect(await rpc.invoke('channel.thread.list', { channelId: destination.id, threadRootId: report.id })).toMatchObject({ replies: [
    { authorId: `ticket-bot:${key}`, text: 'The export format is undecided.' },
    { authorId: destination.ownerBotId, authorName: '#formats', text: 'Ruled.' },
  ] })
})

it('holds messages to a ticket channel while its decision card waits and relays the ruling after the choice', async () => {
  const project = 'formats'
  await store.reconcileProjectChannels([project])
  const destination = (await store.getChannelByRootProject(project))!
  await kernel.ensureProjectBot(project)
  const { key } = await tickets.operations['ticket.create']({ title: 'Select an export format', project })
  const { key: other } = await tickets.operations['ticket.create']({ title: 'Write the export guide', project })
  const ruling = 'Ruling: export JSON.'
  const received: string[] = []
  const ownerPrompts: string[] = []
  respond = async spec => {
    if (spec.owner?.kind === 'ticket-bot') {
      if (spec.prompt.includes('Report the blocker')) {
        await callTool(spec, 'message', { to: '#formats', text: 'The export format is undecided.', category: 'product_decision' })
        return 'Reported to the project channel.'
      }
      received.push(...JSON.parse(spec.prompt.split('\n')[1]).triggers.map((trigger: { message: { text: string } }) => trigger.message.text))
      return ''
    }
    ownerPrompts.push(spec.prompt)
    if (ownerPrompts.length === 1) {
      await callTool(spec, 'ask_question', { ticketKey: key, prompt: 'Which export format?', options: [{ id: 'json', label: 'JSON' }, { id: 'csv', label: 'CSV' }] })
      await expect(callTool(spec, 'message', { to: `#${key}`, text: 'Waiting for the user to decide.' })).rejects.toThrow('waiting for the user')
      // The card holds back its own ticket only.
      await callTool(spec, 'message', { to: `#${other}`, text: 'Start with the outline.' })
      return 'Awaiting the format decision.'
    }
    await callTool(spec, 'message', { to: `#${key}`, text: ruling })
    return 'Ruled.'
  }
  await rpc.invoke('ticket.chat.send', { key, message: 'Report the blocker' })
  await idle()
  await expect.poll(() => received).toEqual(['Start with the outline.'])
  const { messages: waiting } = await rpc.invoke('ticket.chat.list', { key }) as TicketChatListResult
  expect(waiting.some(message => message.authorId === '#formats' || message.cards?.some(card => card.kind === 'decision'))).toBe(false)

  const { decisionCard } = await tickets.operations['ticket.get']({ key })
  await rpc.invoke('channel.card.action', { channelId: destination.id, messageId: decisionCard!.messageId, action: 'resolve_decision', optionId: 'json' })
  await idle()
  expect(ownerPrompts).toHaveLength(2)
  expect(ownerPrompts[1]).toContain('已决定：JSON')
  await expect.poll(() => received).toEqual(['Start with the outline.', ruling])
})

// Source: Unified Bot and Worker messaging spec, UBW_8a. Restore state written before the tool restriction.
describe('Legacy project Bot session state', () => {
  const project = 'formats'
  const statePath = () => join(root, 'state', 'bots', 'kernel.json')
  const readState = async () => JSON.parse(await readFile(statePath(), 'utf8'))

  beforeEach(async () => {
    await store.reconcileProjectChannels([project])
    channel = (await store.getChannelByRootProject(project))!
  })

  async function restartWith(state: object) {
    await kernel.stop()
    await writeFile(statePath(), JSON.stringify({ version: 1, ...state }))
    kernel = createKernel()
    await kernel.reconcileProjectBots(new Set([project]), new Set())
    registerAgentHandlers(rpc, { kernel })
    await kernel.start()
    expect(kernel.runnable(channel.ownerBotId)).toBe(true)
  }

  it('discards queued session wakes and still handles routine and channel wakes', async () => {
    const botId = channel.ownerBotId
    const createdAt = new Date().toISOString()
    const legacyWake = { id: 'legacy-session-wake', botId, source: 'session', text: '[wake:session] Finished work', createdAt,
      meta: { sessionId: 'previous-work', turn: 1 } }
    const launches = vi.fn((spec: PiLaunchSpec) => spec.prompt.includes('Current message: [wake:routine ') ? 'Routine reply' : 'Channel reply')
    respond = launches
    await restartWith({ bots: { [botId]: { queue: [legacyWake, { ...legacyWake, id: 'legacy-channel-session-wake',
      channel: { channelId: channel.id }, meta: { sessionId: 'previous-work', turn: 2 } }] } } })

    await expect.poll(async () => (await readState()).bots[botId].queue).toEqual([])
    await idle()
    expect(launches).not.toHaveBeenCalled()
    expect(await messages()).toEqual([])

    await kernel.wakeRoutine({ id: '01234567', botId, prompt: 'Check the queue', intervalMinutes: 60, state: 'active', createdAt, runCount: 0 })
    await idle()
    expect(launches).toHaveBeenCalledTimes(1)
    expect(await messages()).toEqual([])
    expect(kernel.alerts()).toEqual([])

    await post('Check the export status')
    expect(launches).toHaveBeenCalledTimes(2)
    expect(await messages()).toMatchObject([
      { authorKind: 'user', text: 'Check the export status' },
      { authorKind: 'bot', authorId: botId, text: 'Channel reply' },
    ])
  })

  it('keeps a routine invisible until its final alert, then records only that conclusion in the DM and activity feed', async () => {
    const botId = 'peer'
    tickets.botAlerts = kernel.alerts
    const routine = { id: '01234567', botId, prompt: 'Check the queue', intervalMinutes: 60, state: 'active' as const, createdAt: new Date().toISOString(), runCount: 0 }
    respond = () => 'NO_REPLY'
    await kernel.wakeRoutine(routine)
    await idle()
    expect(await kernel.events(botId, 0)).toMatchObject({ events: [], activeRuns: [] })
    await kernel.updatePermission({ id: botId, permission: 'agent', enabled: true })
    respond = async spec => {
      if (spec.owner?.kind === 'bot-task') return 'Stalled export in the queue'
      if (!spec.prompt.includes('[wake:agent-task ')) {
        await callTool(spec, 'load_tools', { groups: ['agent'] })
        await callTool(spec, 'agent', { op: 'start', task: 'Check the queue' })
        return 'Checking the queue'
      }
      await callTool(spec, 'notify_user', { title: 'Queue blocked', text: 'Check the stalled export.' })
      expect(await kernel.events(botId, 0)).toMatchObject({ events: [], activeRuns: [] })
      expect(kernel.alerts()).toEqual([])
      expect(kernel.list().find(bot => bot.id === botId)).toMatchObject({ status: 'idle', queued: 0 })
      return 'Internal check completed'
    }
    await kernel.wakeRoutine(routine)
    await expect.poll(() => kernel.alerts()).toHaveLength(1)
    await idle()
    expect((await kernel.events(botId, 0)).events).toMatchObject([
      { type: 'turn.started', text: '' }, { type: 'reply.sent', text: 'Queue blocked\nCheck the stalled export.' }, { type: 'turn.finished' },
    ])
    expect(await rpc.invoke('ticket.activity', {})).toMatchObject({ items: [
      { kind: 'bot.alert', botId, title: 'Queue blocked', detail: 'Check the stalled export.', severity: 'warning' },
    ] })
  })

  // Source: Concise Bot replies spec, section 5.3.
  it('delivers an already queued report whose text and summary exceed the new limits', async () => {
    const { key } = await tickets.operations['ticket.create']({ title: 'Check the export', project })
    const ticket = TicketBoard.run(root, true, board => board.view(key))
    const threadRootId = await store.ticketMessageThread(channel.id, ticket)
    const botId = channel.ownerBotId
    const id = 'legacy-ticket-report'
    const text = '报'.repeat(301)
    const reason = '因'.repeat(121)
    const launches = vi.fn(() => 'Report received')
    respond = launches
    await restartWith({ bots: { [botId]: { queue: [{ id, botId, source: 'message-trigger', text,
      channel: { channelId: channel.id, threadRootId, messageId: id }, messageAuthor: `ticket-bot:${key}`, ticketKeys: [key],
      report: { review: { whatChanged: 'Updated the export.', whatVerified: 'Ran the export checks.', reason } },
    }] } } })
    await expect.poll(async () => (await store.listThread({ channelId: channel.id, threadRootId })).replies).toMatchObject([
      { id, text, cards: [{ kind: 'ticket', ticketKey: key }] }, { text: 'Report received' },
    ])
    expect(launches).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: expect.stringContaining(`reason: ${reason}`) }))
  })

})

defineSpecSuite({ name: 'Owner escalation handling', requireItemIds: true, features: [feature('Root channel decisions', [
  rule('ESC_1', 'Only the owner handles the exception', [example('ESC_1d', 'Wake the root owner and admit its decision after a router escalation')]),
])] }, { verify_ESC_1d })

// Source: Channel ask_question and tiered Bot authority spec, section 3.
async function verify_ESC_1d() {
  const { project, destination, key, threadRootId } = await escalated()
  const channelId = destination.id
  await store.updateChannel({ channelId, memberBotIds: ['peer'] })
  const related = await tickets.operations['ticket.create']({ title: 'Related work', status: 'todo', project })
  respond = async spec => {
    expect(spec.prompt).toContain('[ticket.escalated]')
    expect(spec.prompt).toContain('Reply in this thread with one sentence giving the outcome.')
    expect(spec.prompt).toContain('use ask_question with ticketKey')
    expect(spec.prompt).toContain('Never ask such a question only in plain text')
    expect(spec.prompt).toContain('Plain text is only for progress updates or conclusions about work already completed that do not require a response.')
    expect(spec.prompt).toContain('apply delivery approval on a verified ticket in review with ticket_instruct and kind approve')
    expect(spec.bot?.system).toContain('You speak for the #formats project channel.')
    expect(spec.bot?.system).toContain('Whenever a reply requires the user to decide, approve, confirm or choose, you MUST call ask_question and send a decision card.')
    expect(spec.bot?.system).toContain('Plain text is only for progress updates or conclusions about work already completed that do not require a response.')
    expect(spec.bot?.system).toContain('Never ask that question only in plain text')
    expect(spec.bot?.system).not.toContain('ask the user in your reply')
    const child = await callTool(spec, 'ticket_create', { title: 'Prepare the chosen format', project, parent: key, status: 'todo' })
    expect(child).toMatchObject({ parent: key, sourceChannelId: channelId })
    expect(await callTool(spec, 'ask_question', { ...question, ticketKey: key.toLowerCase() })).toMatchObject({ threadRootId })
    return 'Awaiting format decision'
  }
  await bridge.flush()
  await idle()
  expect(await rpc.invoke('ticket.get', { key })).toMatchObject({ needsHumanDecision: true, decisionCard: { channelId, threadRootId, card: { ...question, ticketKey: key } } })
  const card = { kind: 'decision', decisionId: 'other', ...question }
  await expect(rpc.invoke('channel.card.post', { channelId, card, authorKind: 'bot', authorId: 'peer' })).rejects.toThrow(/Owner Bot/)
  await expect(rpc.invoke('channel.card.post', { channelId: channel.id, card, authorKind: 'bot', authorId: 'owner' })).rejects.toThrow(/Owner Bot/)
  expect((await store.listMessages({ channelId })).messages.map(message => message.id)).toEqual([threadRootId])
  expect(await messages()).toHaveLength(1)
  respond = async spec => {
    await callTool(spec, 'load_tools', { groups: ['ticket_write'] })
    await expect(callTool(spec, 'ticket_link', { key: related.key, blocks: [key] })).rejects.toThrow(/root project channel owner/)
    await expect(callTool(spec, 'ticket_create', { title: 'Dependent work', blocked_by: [key] })).rejects.toThrow(/root project channel owner/)
    return 'Referred to the project owner'
  }
  await post('Review the related work')
  expect(await rpc.invoke('ticket.get', { key })).toMatchObject({ status: 'blocked', blocked_by: [], blocks: [], needsHumanDecision: true })
}

const question = { prompt: 'Use JSON?', summary: 'This sets the export format.', options: [{ id: 'go', label: 'Proceed' }, { id: 'wait', label: 'Wait' }] }

/** A ticket of the formats project whose escalation waits to be handed to the project channel Bot. */
async function escalated() {
  const project = 'formats/json'
  await registerProject('formats')
  await registerProject(project)
  await store.reconcileProjectChannels([project])
  const destination = (await store.getChannelByRootProject(project))!
  await kernel.ensureProjectBot('formats')
  const { key } = await tickets.operations['ticket.create']({ title: 'Select format', project, status: 'todo', sourceChannelId: channel.id })
  await tickets.operations['ticket.transition']({ key, to: 'in_progress' })
  const ticket = TicketBoard.run(root, false, board => board.escalate(key, { reason: 'format', summary: 'Select a serialization format' }))
  return { project, destination, key, threadRootId: ticket.meta!.escalation!.threadRootId }
}

// Source: Channel ask_question and tiered Bot authority spec, sections 3.1 and 3.2.
describe('频道提问', () => {
  /** Let the project Bot ask about the escalated ticket in its thread, then record who hears what follows. */
  async function asked() {
    const context = await escalated()
    respond = async spec => {
      await callTool(spec, 'ask_question', { ...question, ticketKey: context.key })
      return 'Asked.'
    }
    await bridge.flush()
    await idle()
    const owner: string[] = []
    respond = spec => {
      if (spec.owner?.kind === 'ticket-bot') return ''
      owner.push(spec.prompt.split('\nCurrent message: ').at(-1)!)
      return 'Noted.'
    }
    const { decisionCard } = await tickets.operations['ticket.get']({ key: context.key })
    const channelId = context.destination.id
    const people = async (threadRootId: string) => (await store.listThread({ channelId, threadRootId })).replies.filter(reply => reply.authorKind === 'user')
    /** What the ticket Bot was told, after any reply still on its way to it has arrived. */
    const ticketReplies = async () => {
      const pending: string[] = []
      await store.flushTicketReplies((_key, message) => { pending.push(message.text) })
      const { messages } = await rpc.invoke('ticket.chat.list', { key: context.key }) as TicketChatListResult
      return [...pending, ...messages.filter(message => message.authorKind === 'user').map(message => message.text)]
    }
    return { ...context, channelId, decision: decisionCard!, owner, people, ticketReplies }
  }

  it('ST-3 点选只传达意愿并唤醒频道 Bot', async () => {
    const { channelId, key, threadRootId, decision, owner, people, ticketReplies } = await asked()
    const before = await tickets.operations['ticket.get']({ key })
    const reply = 'Use the compact format, @peer.'
    const selection = { channelId, messageId: decision.messageId, action: 'resolve_decision', optionId: 'go', reply }
    const [first, replay] = await Promise.all([rpc.invoke('channel.card.action', selection), rpc.invoke('channel.card.action', selection)])
    expect(first).toMatchObject({ card: { resolvedOptionId: 'go' } })
    expect(replay).toEqual(first)
    await idle()
    expect(await people(threadRootId)).toMatchObject([{ authorId: 'user', text: `已决定：Proceed\n${reply}` }])
    expect(owner).toHaveLength(1)
    expect(owner[0]).toContain('已决定：Proceed')
    expect(await ticketReplies()).toEqual([])
    const after = await tickets.operations['ticket.get']({ key })
    expect(after.decisionCard).toBeUndefined()
    expect(after.needsHumanDecision).toBeFalsy()
    expect({ status: after.status, history: after.history }).toEqual({ status: before.status, history: before.history })
  })

  it('ST-4 自由文本回复令话题中的提问失效', async () => {
    const { channelId, key, project, threadRootId, decision, owner, people, ticketReplies } = await asked()
    const other = await tickets.operations['ticket.create']({ title: 'Write the guide', project })
    const otherThread = await store.ticketMessageThread(channelId, await tickets.operations['ticket.get']({ key: other.key }))
    const elsewhere = await store.postCard({ channelId, threadRootId: otherThread, authorKind: 'bot', authorId: 'formats-bot',
      card: { kind: 'decision', decisionId: 'guide', ticketKey: other.key, ...question } })
    const say = (text: string) => rpc.invoke('channel.thread.reply', { channelId, threadRootId, authorKind: 'user', authorId: 'user', text })
    await say('Neither. Use YAML.')
    await idle()
    expect(await store.getCard(channelId, decision.messageId, 0)).toMatchObject({ resolvedOptionId: 'stale' })
    expect((await tickets.operations['ticket.get']({ key })).decisionCard).toBeUndefined()
    expect(await people(threadRootId)).toMatchObject([{ text: 'Neither. Use YAML.' }])
    expect(owner).toHaveLength(1)
    expect(owner[0]).toContain('Neither. Use YAML.')
    expect(await ticketReplies()).toEqual([])
    await expect(rpc.invoke('channel.card.action', { channelId, messageId: decision.messageId, action: 'resolve_decision', optionId: 'go' })).rejects.toThrow('already been resolved')
    expect(await tickets.operations['ticket.get']({ key: other.key })).toMatchObject({ needsHumanDecision: true, decisionCard: { messageId: elsewhere.id } })

    // Without an open question a reply reaches both Bots again.
    await say('Also add a header.')
    await idle()
    expect(await ticketReplies()).toEqual(['Also add a header.'])
    expect(owner).toHaveLength(2)
  })

  it('places a question by thread, ticket and trigger message, replaces the open one and refuses a closed or foreign ticket', async () => {
    const { destination, project } = await escalated()
    await registerProject('reports')
    channel = destination
    const create = (title: string, target: string) => tickets.operations['ticket.create']({ title, project: target })
    const open = await create('Write the guide', project), closed = await create('Old guide', project), foreign = await create('Unrelated', 'reports')
    await tickets.operations['ticket.close']({ key: closed.key, reason: 'Done elsewhere', resolution: 'wontfix' })
    const placed: { messageId: string; threadRootId: string }[] = []
    respond = async spec => {
      if (spec.owner?.kind === 'ticket-bot') return ''
      const ask = async (fields: object = {}) => { placed.push(await callTool(spec, 'ask_question', { ...question, ...fields })) }
      if (spec.prompt.includes('in thread ')) await ask({ ticketKey: open.key })
      else {
        await expect(ask({ ticketKey: closed.key })).rejects.toThrow(/already closed.*Leave out ticketKey/)
        await expect(ask({ ticketKey: foreign.key })).rejects.toThrow(/does not exist in #formats.*Leave out ticketKey/)
        await expect(ask({ options: [question.options[0]] })).rejects.toThrow('2 to 4 options')
        await expect(ask({ ticketKey: open.key, prompt: '格'.repeat(121) })).rejects.toThrow('120 characters')
        await expect(ask({ options: [{ ...question.options[0], action: {} }, question.options[1]] })).rejects.toThrow('invalid fields')
        await ask()
        await ask({ ticketKey: open.key })
      }
      return 'Asked.'
    }
    const { id } = await post('Which format?')
    const ticketThread = `ticket-message:${open.key}`
    expect(placed.map(item => item.threadRootId)).toEqual([id, ticketThread])
    await post('Please ask again here', id)
    expect(placed.at(-1)!.threadRootId).toBe(id)
    const settled = async (messageId: string) => (await store.getCard(destination.id, messageId, 0) as DecisionCardPayload).resolvedOptionId
    expect(await Promise.all(placed.map(item => settled(item.messageId)))).toEqual(['stale', undefined, undefined])
    respond = async spec => {
      placed.push(await callTool(spec, 'ask_question', question), await callTool(spec, 'ask_question', { ...question, prompt: 'Use CSV?' }))
      return 'Asked twice.'
    }
    const second = await post('And the header?')
    expect(placed.slice(3).map(item => item.threadRootId)).toEqual([second.id, second.id])
    expect(await Promise.all(placed.slice(3).map(item => settled(item.messageId)))).toEqual(['stale', undefined])
  })
})

// Project bot sync orchestration: the real kernel receives the sync, plans it and hears the inbox reply.
// Source: reported regression where verified execution tickets stayed in review without an owner response.
function recordExecutionReview(decisionNeeded = true): TicketView {
  return TicketBoard.run(root, false, board => {
    const { key } = board.create({ title: 'Validate export options', type: 'bug', project: 'formats/json', status: 'todo' })
    board.claim(key, { todo_id: '12345678', worktree_id: '12345678', branch: 'export' })
    const candidate = board.handoff(key, 'abcd1234')
    return board.recordReview(key, 'abcd1234', reviewIntentHash(candidate), {
      whatChanged: 'Added the export options.', whatVerified: 'Export tests passed.', reason: 'Confirm the available options.', decisionNeeded,
    }, [])
  })
}

it('retries an acknowledged review after a failed owner turn and a kernel restart', async () => {
  await store.reconcileProjectChannels(['formats/json'])
  const destination = (await store.getChannelByRootProject('formats/json'))!
  await kernel.ensureProjectBot('formats')
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const review = recordExecutionReview()
  const threadRootId = review.meta!.escalation!.threadRootId
  const thread = () => store.listThread({ channelId: destination.id, threadRootId })
  const launches: PiLaunchSpec[] = []
  respond = spec => {
    launches.push(spec)
    throw new Error('Temporary model failure')
  }
  await bridge.flush()
  await expect.poll(() => kernel.channelActivity(destination.id, threadRootId)).toMatchObject([{ botId: 'formats-bot', status: 'failed' }])
  expect(await pendingChannelEvents(root)).toEqual([])
  expect((await thread()).replies).toEqual([])
  await kernel.stop()
  kernel = createKernel()
  await kernel.start()
  respond = spec => { launches.push(spec); return 'The verified export is ready for delivery.' }
  await store.replyInThread({ channelId: destination.id, threadRootId, authorKind: 'bot', authorId: 'peer', text: 'Legacy owner note' })
  clock.mockReturnValue(now + 299_999)
  await bridge.reconcileReviews()
  expect(launches).toHaveLength(1)
  clock.mockReturnValue(now + 300_000)
  await Promise.all([bridge.reconcileReviews(), bridge.reconcileReviews()])
  await expect.poll(thread).toMatchObject({ replies: [{ authorId: 'peer' }, { authorId: destination.ownerBotId, text: 'The verified export is ready for delivery.' }] })
  expect(launches).toHaveLength(2)
  expect(launches[1].prompt).toContain('decide how to proceed')
  expect(launches[1].prompt).toContain(review.key)
  clock.mockReturnValue(now + 900_000)
  await bridge.reconcileReviews()
  expect(launches).toHaveLength(2)
  expect((await store.listMessages({ channelId: destination.id })).messages.map(message => message.id)).toEqual([threadRootId])
  expect(await messages()).toEqual([])
})

it('routes a review handoff with a stale owner name to the current root owner', async () => {
  await store.reconcileProjectChannels(['formats/json'])
  const destination = (await store.getChannelByRootProject('formats/json'))!
  const review = recordExecutionReview()
  const threadRootId = review.meta!.escalation!.threadRootId
  await bridge.flush()
  const rootMessage = await store.getMessage(destination.id, threadRootId)
  await kernel.ensureProjectBot('formats')
  const staleChannel = { ...destination, ownerBotId: 'peer', memberBotIds: ['peer'] }
  expect(await kernel.wakeEscalation(staleChannel, rootMessage, escalationEvent(review))).toBe(true)
  const thread = () => store.listThread({ channelId: destination.id, threadRootId })
  await expect.poll(thread).toMatchObject({ replies: [{ authorId: destination.ownerBotId, text: 'Acknowledged' }] })
  expect(await messages()).toEqual([])
})

it('escalates once in the same thread while the owner turn is still running', async () => {
  await store.reconcileProjectChannels(['formats/json'])
  const destination = (await store.getChannelByRootProject('formats/json'))!
  await kernel.ensureProjectBot('formats')
  const review = recordExecutionReview()
  const threadRootId = review.meta!.escalation!.threadRootId
  const thread = () => store.listThread({ channelId: destination.id, threadRootId })
  let finish!: (answer: string) => void
  const answer = new Promise<string>(resolve => { finish = resolve })
  const launches: PiLaunchSpec[] = []
  respond = spec => { launches.push(spec); return answer }
  try {
    await bridge.flush()
    await expect.poll(() => launches.length).toBe(1)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_000)
    await Promise.all([bridge.reconcileReviews(), bridge.reconcileReviews()])
    expect((await thread()).replies).toMatchObject([{ authorKind: 'system', cards: [{ kind: 'ticket', ticketKey: review.key,
      escalation: { reason: 'review_owner_unanswered' } }] }])
    expect(launches).toHaveLength(1)
  } finally { finish('Review complete.') }
  await idle()
})

it('restores a legacy review on startup and wakes the root owner when it becomes runnable on a later sweep', async () => {
  await store.reconcileProjectChannels(['formats/json'])
  const destination = (await store.getChannelByRootProject('formats/json'))!
  const review = recordExecutionReview()
  const ticketPath = join(root, 'tickets', `${review.key}.json`)
  const stored = JSON.parse(await readFile(ticketPath, 'utf8'))
  delete stored.meta.escalation
  stored.meta.todo_id = null
  await writeFile(ticketPath, JSON.stringify(stored))
  await acknowledgeChannelEvents(root, new Set((await pendingChannelEvents(root)).map(event => event.id)))
  const feed = async () => (await store.listMessages({ channelId: destination.id })).messages
  const errors: unknown[] = []
  const launches: PiLaunchSpec[] = []
  respond = spec => { launches.push(spec); return 'Review received.' }
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  try {
    tickets.start(() => true, error => errors.push(error))
    await expect.poll(feed).toMatchObject([{ cards: [{ ticketKey: review.key, escalation: { reason: 'review_requested' } }] }])
    expect(kernel.runnable(destination.ownerBotId)).toBe(false)
    expect(launches).toHaveLength(0)
    const [{ id: threadRootId }] = await feed()
    await kernel.ensureProjectBot('formats')
    await vi.advanceTimersByTimeAsync(60_000)
    await expect.poll(() => store.listThread({ channelId: destination.id, threadRootId })).toMatchObject({ replies: [{ authorId: destination.ownerBotId, text: 'Review received.' }] })
    expect(launches).toHaveLength(1)
    expect(await tickets.operations['ticket.get']({ key: review.key })).toMatchObject({ status: 'in_progress', meta: { awaiting_decision: {}, escalation: { threadRootId } } })
    expect(errors).toEqual([])
  } finally {
    await tickets.stop()
    vi.useRealTimers()
  }
})

it('does not wake a review with an active owner decision card again', async () => {
  await registerProject('formats')
  await registerProject('formats/json')
  await store.reconcileProjectChannels(['formats/json'])
  const destination = (await store.getChannelByRootProject('formats/json'))!
  await kernel.ensureProjectBot('formats')
  const review = recordExecutionReview()
  const launches: PiLaunchSpec[] = []
  respond = async spec => {
    launches.push(spec)
    await callTool(spec, 'ask_question', { ticketKey: review.key, prompt: 'Which format should we publish?', options: [{ id: 'json', label: 'JSON' }, { id: 'csv', label: 'CSV' }] })
    return ''
  }
  await bridge.flush()
  await expect.poll(() => tickets.operations['ticket.get']({ key: review.key })).toMatchObject({ decisionCard: { threadRootId: review.meta!.escalation!.threadRootId } })
  await idle()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000)
  await bridge.reconcileReviews()
  expect(launches).toHaveLength(1)
  expect((await store.listThread({ channelId: destination.id, threadRootId: review.meta!.escalation!.threadRootId })).replies).toHaveLength(1)
})

it('does not hand an automatic delivery verdict to the owner', async () => {
  await store.reconcileProjectChannels(['formats/json'])
  const destination = (await store.getChannelByRootProject('formats/json'))!
  await kernel.ensureProjectBot('formats')
  const automatic = recordExecutionReview(false)
  await bridge.flush()
  await bridge.reconcileReviews()
  await idle()
  expect((await store.listMessages({ channelId: destination.id })).messages).toEqual([])
  expect(await tickets.operations['ticket.get']({ key: automatic.key })).toMatchObject({ meta: { review_summary: { decisionNeeded: false } } })
})

// Source: Channel ask_question and tiered Bot authority spec, section 3.4.
describe('频道 Bot 单据权限', () => {
  const owner = 'bot:formats-bot'
  const instruct = (key: string, input: object, actor = owner) => rpc.invoke('ticket.instruct', { key, ...input }, { actor }) as Promise<TicketView>
  // The ticket Bot may still be writing the board, so read without its lock.
  const read = (key: string) => TicketBoard.readLatest(root, board => board.view(key))
  const spoken = async (key: string) => (await rpc.invoke('ticket.chat.list', { key }) as TicketChatListResult).messages.filter(message => message.authorKind !== 'system')
  const ticketTurns: string[] = []

  beforeEach(async () => {
    ticketTurns.length = 0
    await registerProject('formats')
    await registerProject('formats/json')
    await store.reconcileProjectChannels(['formats/json'])
    await kernel.ensureProjectBot('formats')
  })

  it('ST-1 频道 Bot 可以批准本项目待裁定的单据', async () => {
    const review = recordExecutionReview()
    tickets.engine.state.writeTodo({ id: '12345678', project: 'formats/json', ticket_key: review.key, attempt: 1, worktree_id: '12345678',
      worktree_path: root, branch: 'export', status: 'ready', candidate_commit: 'abcd1234', worker: {} } as Parameters<typeof tickets.engine.state.writeTodo>[0])
    respond = async spec => {
      if (spec.owner?.kind === 'ticket-bot') {
        ticketTurns.push(spec.prompt)
        return ''
      }
      expect(spec.prompt).toContain('use ticket_instruct with kind approve')
      expect(spec.prompt).toContain('apply the decision with ticket_instruct once the user has decided')
      expect(spec.prompt).not.toMatch(/ticket_transition to done|inbox card accepts/)
      await callTool(spec, 'load_tools', { groups: ['ticket_write'] })
      await expect(callTool(spec, 'ticket_instruct', { key: review.key, kind: 'approve', optionId: 'x' })).rejects.toThrow('unknown argument')
      const approved = await callTool(spec, 'ticket_instruct', { key: review.key, kind: 'approve', text: '按验收范围交付。' })
      expect(approved).toMatchObject({ status: 'in_progress', meta: { pending_instruction: { kind: 'approve' }, human_approval: {} } })
      return '已批准交付。'
    }
    await bridge.flush()
    await expect.poll(() => ticketTurns.length, { timeout: 5000 }).toBe(1)
    await idle()
    expect((await read(review.key)).history.filter(entry => entry.instruction)).toMatchObject([{ actor: owner, instruction: { kind: 'approve', text: '按验收范围交付。' } }])
    expect(JSON.parse(ticketTurns[0].split('\n')[1]).triggers).toMatchObject([{ message: { author: '#formats', text: '按验收范围交付。' }, instruction: { kind: 'approve' } }])
    expect(ticketTurns[0]).toContain('Call ticket_deliver')
    expect(await spoken(review.key)).toContainEqual(expect.objectContaining({ authorKind: 'bot', authorId: '#formats', text: '按验收范围交付。' }))
  })

  // Unified ticket status spec, section 3.3: a verdict that needs a decision holds the ticket without a status change.
  it('单据 Bot 提交待裁决结论后保持进行中，未经批准不能交付', async () => {
    const { key } = recordExecutionReview()
    const held = await read(key)
    expect(held).toMatchObject({ status: 'in_progress', meta: { awaiting_decision: { actor: 'ticket-bot' }, review_summary: { decisionNeeded: true } } })
    expect(held.history.filter(entry => entry.action === 'transition').map(entry => entry.to_status)).toEqual(['in_progress'])
    await expect(rpc.invoke('ticket.deliver', { key })).rejects.toMatchObject({ data: { code: 'instruction_required' } })
    await expect(rpc.invoke('ticket.transition', { key, to: 'done' })).rejects.toMatchObject({ data: { code: 'instruction_required' } })
    expect(await read(key)).toEqual(held)
    respond = async spec => {
      await callTool(spec, 'ticket_rework', { brief: '补上空文件导出的提示。' })
      return ''
    }
    await instruct(key, { kind: 'rework', text: '补上空文件导出的提示。' })
    await expect.poll(() => read(key), { timeout: 5000 }).toMatchObject({ status: 'todo' })
    expect((await read(key)).meta?.awaiting_decision).toBeUndefined()
  })

  it('ST-2 频道 Bot 可以在返工次数用尽后追加一轮', async () => {
    const { key } = recordExecutionReview()
    const limit = tickets.maxWorkerRounds
    TicketBoard.run(root, false, board => {
      for (let round = 0; round < limit; round++) board.chargeWorkerRound(key, limit)
      board.escalate(key, { reason: 'external_blocker', summary: 'The Worker round budget is exhausted.' })
    })
    expect(() => TicketBoard.run(root, false, board => board.chargeWorkerRound(key, limit))).toThrow(expect.objectContaining({ code: 'worker_round_limit' }))
    const brief = '补上空文件导出的提示。'
    respond = async spec => {
      expect(spec.prompt).toContain(brief)
      await callTool(spec, 'ticket_rework', { brief })
      return ''
    }
    const accepted = await instruct(key, { kind: 'rework', text: brief })
    expect(accepted.meta?.worker_rounds ?? 0).toBe(0)
    expect(accepted.history.at(-1)).toMatchObject({ actor: owner, instruction: { kind: 'rework', text: brief } })
    await expect.poll(() => read(key), { timeout: 5000 }).toMatchObject({ status: 'todo' })
    expect((await read(key)).meta?.worker_rounds ?? 0).toBe(0)
  })

  it('ST-3 下层和无关 Bot 不能越权', async () => {
    const { key } = recordExecutionReview()
    const { key: story } = await tickets.operations['ticket.create']({ title: '导出报表', type: 'story', project: 'formats/json' })
    const before = await read(key)
    for (const actor of ['ticket-bot', `ticket-bot:${key}`, 'bot:reports-bot', 'bot:peer']) {
      for (const input of [{ kind: 'approve' }, { kind: 'rework', text: 'Change the export.' }]) {
        await expect(instruct(key, input, actor)).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
      }
    }
    for (const kind of ['follow_up', 'option']) await expect(instruct(key, { kind, text: 'Check it' })).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
    await expect(instruct(story, { kind: 'rework', text: 'Split it again.' })).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
    expect(await read(key)).toEqual(before)
  })

  it.each([
    ['候选未验证', (key: string) => TicketBoard.run(root, false, board => {
      board.claim(key, { todo_id: '12345678', worktree_id: '12345678', branch: 'export' })
      board.handOffFailure(key, 'The candidate needs a decision.')
    })],
    ['需求已变', (key: string) => TicketBoard.run(root, false, board => {
      board.claim(key, { todo_id: '12345678', worktree_id: '12345678', branch: 'export' })
      const candidate = board.handoff(key, 'abcd1234')
      board.recordReview(key, 'abcd1234', reviewIntentHash(candidate), { whatChanged: 'Export', whatVerified: 'Tests', reason: 'Scope', decisionNeeded: true }, [])
      board.update(key, { description: '导出时附带筛选条件。' }, 'local')
    })],
    ['存在失败记录', (key: string) => TicketBoard.run(root, false, board => {
      board.claim(key, { todo_id: '12345678', worktree_id: '12345678', branch: 'export' })
      board.handoff(key, 'abcd1234')
      board.recordGateFailure(key, { code: 'spec_test_failed', detail: 'Checks failed.' })
      board.handOffFailure(key, 'Checks failed.')
    })],
  ])('ST-4 批准不能绕过交付门禁：%s', async (_name, prepare) => {
    const { key } = await tickets.operations['ticket.create']({ title: 'Validate export options', type: 'bug', project: 'formats/json', status: 'todo' })
    prepare(key)
    const before = await read(key)
    await expect(instruct(key, { kind: 'approve' })).rejects.toMatchObject({ data: { code: 'approval_unavailable' } })
    for (const text of [undefined, '  ', '打回返工']) {
      await expect(instruct(key, { kind: 'rework', ...(text && { text }) })).rejects.toMatchObject({ data: { code: 'invalid_argument' } })
    }
    expect(await read(key)).toEqual(before)
  })
})

// Source: project Bot owns Epic and Story spec, sections 3.4 and 3.5.
describe('项目频道 Bot 管理 Story 与 Epic', () => {
  const owner = 'bot:reports-bot'
  const story_fields = { user_value: '用户可以核对报表', acceptance_criteria: [{ given: '已有报表', when: '用户导出', then: '系统显示合计' }] }
  const create = (input: object) => rpc.invoke('ticket.create', { project: 'reports', title: '导出报表', ...input }) as Promise<TicketView>
  const get = (key: string) => tickets.operations['ticket.get']({ key })

  beforeEach(async () => {
    await registerProject('reports')
    await registerProject('payments')
    await store.reconcileProjectChannels(['reports', 'payments'])
    await kernel.ensureProjectBot('reports')
    channel = (await store.getChannelByRootProject('reports'))!
    // Planner rounds stay queued: only their dispatch is observed.
    await sessions.planners.pause()
  })

  it('ST-2 启动 Story 时自动触发规划员，且不提供规划员会话工具', async () => {
    const { key } = await create({ type: 'story', story_fields })
    respond = async spec => {
      expect(spec.bot?.tools.filter(name => name === 'pi_session' || name.includes('sync'))).toEqual([])
      await callTool(spec, 'load_tools', { groups: ['ticket_write'] })
      await callTool(spec, 'ticket_transition', { key, to: 'in_progress' })
      return '已启动。'
    }
    await post('启动这个 Story')
    const story = await get(key)
    expect(story.status).toBe('in_progress')
    expect(story.sessions).toMatchObject([{ kind: 'planner', status: 'queued', origin: { by: 'bot', id: 'reports-bot' } }])
  })

  it('ST-2 勾选进行中 Story 的验收标准并关闭单据，未满足条件或越权时拒绝', async () => {
    const epic = await create({ type: 'epic' })
    const story = await create({ type: 'story', parent: epic.key, story_fields })
    const foreign = await create({ type: 'story', project: 'payments', story_fields })
    const task = await create({ type: 'task', parent: story.key, story_ac_ids: ['ac1'] })
    const mark = { key: story.key, id: 'ac1', status: 'passed', note: '导出证据显示合计' }
    TicketBoard.run(root, false, board => board.move(foreign.key, 'in_progress', 'local'))
    const reply = async (action: (spec: PiLaunchSpec) => Promise<void>) => {
      respond = async spec => {
        if (spec.owner?.kind === 'ticket-bot') return ''
        await callTool(spec, 'load_tools', { groups: ['ticket_write'] })
        await action(spec)
        return '已处理。'
      }
      await post('处理这个 Story')
    }
    await reply(async spec => {
      await expect(callTool(spec, 'ticket_story_ac_mark', mark)).rejects.toThrow('进行中的 Story')
      TicketBoard.run(root, false, board => board.move(story.key, 'in_progress', 'local'))
      await expect(callTool(spec, 'ticket_story_ac_mark', mark)).rejects.toThrow(`未完成的关联任务：${task.key}`)
      await expect(callTool(spec, 'ticket_story_ac_mark', { ...mark, note: ' ' })).rejects.toThrow('备注')
      await expect(callTool(spec, 'ticket_story_ac_mark', { ...mark, actor: 'local' })).rejects.toThrow('unknown argument')
      await expect(callTool(spec, 'ticket_story_ac_mark', { ...mark, key: foreign.key })).rejects.toThrow('does not exist')
      await expect(callTool(spec, 'ticket_close', { key: story.key })).rejects.toThrow(task.key)
    })
    for (const actor of ['bot:payments-bot', 'bot:peer', 'ticket-bot']) {
      await expect(rpc.invoke('ticket.storyAc.mark', mark, { actor })).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
    }
    expect(() => TicketBoard.run(root, false, board => board.markStoryAc(story.key, 'ac1', 'passed', '核对', `story-bot:${story.key}`)))
      .toThrow(expect.objectContaining({ code: 'forbidden_actor' }))
    TicketBoard.run(root, false, board => { board.move(task.key, 'in_progress', 'local'); board.move(task.key, 'done', 'local') })
    await reply(async spec => {
      await callTool(spec, 'ticket_story_ac_mark', mark)
      await callTool(spec, 'ticket_close', { key: story.key })
      await callTool(spec, 'ticket_transition', { key: epic.key, to: 'done' })
      await callTool(spec, 'ticket_reopen', { key: epic.key })
    })
    const closed = await get(story.key)
    expect(closed.story_fields!.acceptance_criteria[0]).toMatchObject({ status: 'passed', checked_by: owner, note: mark.note })
    expect(closed).toMatchObject({ status: 'done', resolution: 'done' })
    expect(closed.history.at(-1)).toMatchObject({ actor: owner, to_status: 'done' })
    expect((await get(epic.key)).history.slice(-2)).toMatchObject([{ actor: owner, to_status: 'done' }, { actor: owner, to_status: 'in_progress' }])
  })

  it('ST-2 只能向本项目执行单的讨论串发消息', async () => {
    const epic = await create({ type: 'epic' })
    const story = await create({ type: 'story', story_fields })
    const task = await create({ type: 'task' })
    const foreign = await create({ type: 'task', project: 'payments' })
    respond = async spec => {
      if (spec.owner?.kind === 'ticket-bot') return ''
      const refusal = await callTool(spec, 'message', { to: `#${story.key}`, text: '补充合计' }).catch(error => String(error))
      expect(refusal).toContain(`${story.key} is a Story and has no ticket channel. Act on it with the ticket tools or discuss it in the project channel.`)
      // The targets on offer name execution tickets only.
      expect(refusal).toContain(`from #reports: "#${task.key}" (ticket channels of this project)`)
      await expect(callTool(spec, 'message', { to: `#${epic.key}`, text: '补充合计' })).rejects.toThrow('is an Epic and has no ticket channel')
      await expect(callTool(spec, 'message', { to: `#${foreign.key}`, text: '补充合计' })).rejects.toThrow('Invalid address')
      await callTool(spec, 'message', { to: `#${task.key}`, text: '补充合计' })
      return '已转达。'
    }
    await post('转达给执行单')
    const { messages: thread } = await rpc.invoke('ticket.chat.list', { key: task.key }) as TicketChatListResult
    expect(thread.filter(message => message.authorId === '#reports')).toMatchObject([{ text: '补充合计' }])
  })

  it('ST-4 固定提示词禁止为核对 AC 或关单默认派发 agent', async () => {
    const systems = new Map<string, string>()
    respond = spec => { systems.set(channel.ownerBotId, spec.bot!.system!); return '收到。' }
    await kernel.updatePermission({ id: 'reports-bot', permission: 'agent', enabled: true })
    await post('这个 Story 可以关闭吗？')
    const system = systems.get('reports-bot')!
    expect(system).toContain('You own every Epic and Story of this project.')
    for (const tool of ['ticket_show', 'ticket_changes', 'ticket_diff', 'ticket_evidence', 'evidence_view', 'ticket_chat_read', 'ticket_story_ac_mark']) {
      expect(system).toContain(tool)
    }
    expect(system).toContain('judge only from the ticket panel')
    expect(system).toContain('Never start agent (the background read-only Reviewer) to read the codebase or rerun tests in order to check acceptance criteria or to close a Story or Epic.')
    expect(system).toContain('The only exceptions are ticket panel evidence that is clearly missing or contradictory so that no judgment is possible, or a user who explicitly asks you to check the code repository.')
    expect(system).toContain('close or move it directly without asking first')
    expect(system).not.toContain('change Story requirements or close a ticket')
    // The generated identity states the same rule.
    expect(system).toContain('禁止默认派发 agent 查代码或重跑测试')

    channel = await store.createChannel({ name: 'general', ownerBotId: 'owner', memberBotIds: [] })
    await post('这个 Story 可以关闭吗？')
    expect(systems.get('owner')).not.toContain('You own every Epic and Story')
  })
})

it('lets the project Bot change a backlog Story after the user agrees and keeps other bots out', async () => {
  await registerProject('reports')
  await store.reconcileProjectChannels(['reports'])
  const projectChannel = (await store.getChannelByRootProject('reports'))!
  await kernel.ensureProjectBot('reports')
  channel = await store.updateChannel({ channelId: projectChannel.id, memberBotIds: ['peer'] })
  const { key } = await rpc.invoke('ticket.create', { type: 'story', project: 'reports', title: '导出报告' }) as TicketView
  respond = async spec => {
    expect(spec.bot?.system).toContain('「原：…」→「改：…」')
    expect(spec.bot?.system).toContain('Only after the user agrees')
    await callTool(spec, 'load_tools', { groups: ['ticket_write'] })
    await callTool(spec, 'ticket_update', { key, title: '导出月报' })
    return '已改为导出月报。'
  }
  await post('同意，改成月报')
  expect(await tickets.operations['ticket.get']({ key })).toMatchObject({ title: '导出月报', status: 'backlog' })
  expect((await messages()).flatMap(message => message.cards ?? [])).toEqual([])
})

it('routes an unaddressed post to the channel owner', async () => {
  await post('What is ready?')
  expect((await messages()).map(m => m.authorId)).toEqual(['user', 'owner'])
})

it('wakes mentioned channel members by ID or display name once per member', async () => {
  await post('Please review @Design Lead, @peer and @outside')
  await post('@peer and @Coordinator please discuss')
  const bots = (await messages()).filter(m => m.authorKind === 'bot')
  expect(bots[0].authorId).toBe('peer')
  expect(bots.slice(1).map(m => m.authorId).sort()).toEqual(['owner', 'peer'])
})

it('ignores system mentions and a bot mentioning only itself', async () => {
  for (const authorKind of ['system', 'bot'] as const) {
    await rpc.invoke('channel.message.post', { channelId: channel.id, authorId: 'peer', authorKind, text: '@Design Lead' })
  }
  await idle()
  expect((await messages()).map(m => m.authorKind)).toEqual(['system', 'bot'])
})

it('keeps a reciprocal mention relay in its thread and stops after four bot-to-bot handoffs', async () => {
  const parent = await post('Start discussion')
  respond = spec => spec.bot?.system.includes('"Coordinator" (owner)') ? '@Design Lead please continue' : '@owner please continue'
  await post('@peer begin', parent.id)
  const thread = await store.listThread({ channelId: channel.id, threadRootId: parent.id })
  expect(thread.replies.map(m => m.authorId)).toEqual(['user', 'peer', 'owner', 'peer', 'owner', 'peer'])
  expect(await messages()).toHaveLength(2)
})

it('keeps a direct message and its Pi answer in the addressed bot conversation', async () => {
  await rpc.invoke('agent.wake', { id: 'peer', text: 'Private @owner' }, { transport: 'ipc' })
  await idle()
  const result = await rpc.invoke('agent.events', { id: 'peer', afterSeq: 0 }, { transport: 'ipc' })
  expect(result).toMatchObject({ events: [{ type: 'turn.started', text: 'Private @owner' }, { type: 'reply.sent', text: 'Acknowledged' }, { type: 'turn.finished', status: 'completed' }] })
  expect((await kernel.events('owner', 0)).events).toEqual([])
  expect(kernel.groupEvents({ latest: true }).messages).toEqual([])
  expect(await messages()).toEqual([])
})

// Source: message origin request (2026-12-12): the Bot keeps reading its wake tag; a person reads the message body and where it came from.
it('records a private message without its wake tag and keeps the origin the sender named', async () => {
  const prompts: string[] = []
  respond = spec => { prompts.push(spec.prompt); return 'Acknowledged' }
  const origin = { source: 'cli', device: 'example-host' }
  const ipc = { transport: 'ipc' }
  await rpc.invoke('agent.wake', { id: 'peer', text: 'From the terminal', origin }, ipc)
  await idle()
  expect(prompts).toEqual(['[wake:user] From the terminal'])
  expect(await rpc.invoke('agent.events', { id: 'peer', afterSeq: 0, limit: 1 }, ipc)).toMatchObject({
    events: [{ type: 'turn.started', text: 'From the terminal', origin }],
  })
  await expect(rpc.invoke('agent.wake', { id: 'peer', text: 'Invalid', origin: { source: 'cli' } }, ipc)).rejects.toThrow()
})

it('restores the origin of a private message queued before a restart', async () => {
  const origin = { source: 'connector', connector: 'wecom' }
  const wake = { id: 'queued', botId: 'peer', source: 'user', text: '[wake:user] Hello', origin }
  await kernel.stop()
  await writeFile(join(root, 'state', 'bots', 'kernel.json'), JSON.stringify({ version: 1, bots: { peer: { queue: [wake] } } }))
  respond = spec => { expect(spec.prompt).toBe('[wake:user] Hello'); return 'Acknowledged' }
  kernel = createKernel()
  await kernel.start()
  await idle()
  expect((await kernel.events('peer', 0)).events[0]).toMatchObject({ type: 'turn.started', text: 'Hello', origin })
})

it('keeps the source on group and channel messages after reloading', async () => {
  const origin = { source: 'connector', connector: 'wecom' }
  const ipc = { transport: 'ipc' }
  const text = '@peer Hello'
  await rpc.invoke('agent.group.send', { text, origin }, ipc)
  await rpc.invoke('channel.message.post', { channelId: channel.id, authorKind: 'user', authorId: 'user', text, origin })
  await idle()
  await kernel.stop()
  kernel = createKernel()
  await kernel.start()
  expect(kernel.groupEvents({ latest: true }).messages[0]).toMatchObject({ text, origin })
  const reopened = new ChannelStore({ workspaceRoot: root, stateRoot: join(root, 'state') })
  expect((await reopened.listMessages({ channelId: channel.id })).messages[0]).toMatchObject({ text, origin })
})

async function privateSessionFixture() {
  const stateDir = join(root, 'state', 'bots')
  const kernelState = async () => JSON.parse(await readFile(join(stateDir, 'kernel.json'), 'utf8'))
  const wake = (text: string) => rpc.invoke('agent.wake', { id: 'peer', text }, { transport: 'ipc' })
  const events = (afterSeq = 0) => rpc.invoke('agent.events', { id: 'peer', afterSeq }, { transport: 'ipc' })
  await wake('First message')
  await idle()
  const { sessionId } = (await kernelState()).bots.peer
  expect(sessionId).toEqual(expect.any(String))
  const digest = createHash('sha256').update(root).digest('hex')
  const path = join(stateDir, 'session', digest, 'sessions', `${sessionId}.jsonl`)
  expect(await readFile(path, 'utf8')).not.toContain('[wake:user]')
  const restart = async () => {
    await kernel.stop()
    kernel = createKernel()
    registerAgentHandlers(rpc, { kernel })
    await kernel.start()
  }
  return { sessionId, path, kernelState, restart, wake, events }
}

// Source: Bot session recovery request, message and event polling scenarios.
it('rebuilds a deleted persisted bot session on the next private wake', async () => {
  const session = await privateSessionFixture()
  await rm(session.path)
  await session.restart()
  expect((await session.kernelState()).bots.peer.sessionId).toBe(session.sessionId)
  respond = spec => {
    expect(spec.prompt).toBe('[wake:user] Hello again')
    return 'Welcome back'
  }
  await session.wake('Hello again')
  await idle()
  const { sessionId } = (await session.kernelState()).bots.peer
  expect(sessionId).toEqual(expect.any(String))
  expect(sessionId).not.toBe(session.sessionId)
  await session.restart()
  expect(await session.events()).toMatchObject({ events: [
    { type: 'turn.started', turn: 1, text: 'Hello again' },
    { type: 'reply.sent', turn: 1, text: 'Welcome back' },
    { type: 'turn.finished', turn: 1, status: 'completed' },
  ] })
})

it('clears a deleted bot session on event polling even when its events were cached', async () => {
  const session = await privateSessionFixture()
  expect(await session.events()).toMatchObject({ lastSeq: 3 })
  await rm(dirname(session.path), { recursive: true })
  await expect(session.events()).resolves.toEqual({ events: [], lastSeq: 0, activeRuns: [] })
  expect((await session.kernelState()).bots.peer).not.toHaveProperty('sessionId')
  await expect(session.events(3)).resolves.toEqual({ events: [], lastSeq: 3, activeRuns: [] })
  expect(kernel.list().find(bot => bot.id === 'peer')).not.toHaveProperty('sessionId')
  await session.wake('Start fresh')
  await idle()
  expect(await session.events()).toMatchObject({ events: [
    { type: 'turn.started', turn: 1, text: 'Start fresh' },
    { type: 'reply.sent', turn: 1, text: 'Acknowledged' },
    { type: 'turn.finished', turn: 1, status: 'completed' },
  ] })
})

it('surfaces corrupt bot session data and keeps the persisted session reference', async () => {
  const session = await privateSessionFixture()
  await writeFile(session.path, 'corrupt ledger line\n')
  await session.restart()
  await expect(session.events()).rejects.toThrow('session ledger is corrupt')
  expect((await session.kernelState()).bots.peer.sessionId).toBe(session.sessionId)
})

// Source: Channel image uploads, project Bot acceptance.
it('passes image references to the root project Bot and returns verified pixels through its evidence tool', async () => {
  await store.reconcileProjectChannels(['design'])
  const destination = (await store.getChannelByRootProject('design'))!
  const channelId = destination.id
  await kernel.ensureProjectBot('design')
  const author = { channelId, authorId: 'user', authorKind: 'user' as const }
  const outside = await store.postMessage({ ...author, authorId: 'board', authorKind: 'system', text: 'Other conversation' })
  const threadRoot = await store.postMessage({ ...author, authorId: 'board', authorKind: 'system', text: 'Export feedback' })
  const image = await renderTerminalPng(['Export menu clips the label'])
  const stage = () => store.stageAttachment({ channelId, name: 'layout.png', data: image.toString('base64') })
  const outsideImage = await store.replyInThread({ ...author, authorKind: 'system', threadRootId: outside.id, uploads: [(await stage()).token] })
  const forbidden = channelAttachmentUrl(channelId, outsideImage.id, outsideImage.attachments![0].sha256)
  const viewed: string[] = []
  respond = async spec => {
    const current = JSON.parse(spec.prompt.slice(spec.prompt.indexOf('\nCurrent message: ') + '\nCurrent message: '.length))
    expect(current).toMatchObject({ text: 'The export menu clips this label.', attachments: [{ name: 'layout.png', mime: 'image/png' }] })
    expect(spec.prompt).not.toContain(root)
    const id = current.attachments[0].id
    await callTool(spec, 'load_tools', { groups: ['history'] })
    const [metadata, pixels] = await callTool(spec, 'evidence_view', { id }, true)
    expect(JSON.parse(metadata.text)).toMatchObject({ id, imageStatus: 'available' })
    expect(pixels).toEqual({ type: 'image', mimeType: 'image/png', data: image.toString('base64') })
    const [text, missing] = await callTool(spec, 'evidence_view', { id })
    expect(JSON.parse(text.text).imageStatus).toBe('text-only')
    expect(missing).toBeUndefined()
    await expect(callTool(spec, 'evidence_view', { id: forbidden }, true)).rejects.toThrow(/from this conversation/)
    viewed.push(id)
    return 'I can see the clipped label.'
  }
  const { message } = await rpc.invoke('channel.thread.reply', { ...author, threadRootId: threadRoot.id,
    text: 'The export menu clips this label.', uploads: [(await stage()).token] }) as { message: ChannelMessage }
  await idle()
  expect(viewed).toEqual([channelAttachmentUrl(channelId, message.id, message.attachments![0].sha256)])
  expect((await store.listThread({ channelId, threadRootId: threadRoot.id })).replies.at(-1)?.text).toBe('I can see the clipped label.')
})

async function callTool(spec: PiLaunchSpec, name: string, args: object, acceptsImages = false) {
  const response = await fetch(spec.env!.WRENYARD_BOT_TOOL_URL, { method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id: crypto.randomUUID(), name, arguments: JSON.stringify(args), acceptsImages }) })
  const body = await response.text()
  if (!response.ok) throw new Error(body)
  return JSON.parse(body)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

defineSpecSuite({ name: 'channel_bot_reply_feedback', requireItemIds: true, features: [feature('Channel reply progress', [
  rule('CBF_1', 'Activity follows the bot turn in its conversation', [
    example('CBF_1a', 'Expose typing only across queueing, thinking, tool calls and drafting until the reply is delivered'),
    example('CBF_1b', 'Expose a scoped failure and clear it after a successful retry'),
  ]),
])] }, {
  async verify_CBF_1a() { await verifyActivity(false); await verifyActivity(true) },
  verify_CBF_1b,
})

async function verifyActivity(inThread: boolean) {
  const channelId = channel.id
  const { message: rootMessage } = await rpc.invoke('channel.message.post', {
    channelId, authorKind: 'system', authorId: 'system', text: 'Discussion',
  }) as { message: ChannelMessage }
  const threadRootId = rootMessage.id
  const feed = () => rpc.invoke('channel.message.list', { channelId })
  const thread = () => rpc.invoke('channel.thread.list', { channelId, threadRootId })
  const dm = () => rpc.invoke('agent.events', { id: 'owner', afterSeq: 0 }, { transport: 'ipc' })
  const [selected, other] = inThread ? [thread, feed] : [feed, thread]
  const privateTurn = deferred<string>(), reply = deferred<string>()
  const launched = deferred<PiLaunchSpec>(), releaseTool = deferred<void>()
  respond = spec => {
    if (!spec.prompt.startsWith('Channel ')) return privateTurn.promise
    launched.resolve(spec)
    return reply.promise
  }
  // Pause the card write to inspect the real HTTP tool call before and after it commits.
  const postCard = store.postCard.bind(store)
  const paused = vi.spyOn(store, 'postCard').mockImplementation(async (...args) => { await releaseTool.promise; return postCard(...args) })
  try {
    await rpc.invoke('agent.wake', { id: 'owner', text: 'Private work' }, { transport: 'ipc' })
    expect(await dm()).toMatchObject({ activeRuns: [{ botId: 'owner', status: 'typing', startedAt: expect.any(String), updatedAt: expect.any(String) }] })
    const { message } = await rpc.invoke(inThread ? 'channel.thread.reply' : 'channel.message.post', {
      channelId, ...(inThread && { threadRootId }), authorKind: 'user', authorId: 'user', text: 'Share the review',
    }) as { message: ChannelMessage }
    const activity = { botId: 'owner', replyToMessageId: message.id, startedAt: expect.any(String), updatedAt: expect.any(String), ...(inThread && { threadRootId }) }
    const assertTypingOnly = async () => {
      const result = await selected() as { activeRuns?: Record<string, unknown>[] }
      expect(result).toMatchObject({ activeRuns: [{ ...activity, status: 'typing' }] })
      expect(result.activeRuns?.[0]).not.toHaveProperty('toolKind')
      expect(await other()).toMatchObject({ activeRuns: [] })
    }
    // Queued behind the private turn: already typing in this scope only.
    await assertTypingOnly()
    privateTurn.resolve('Finished private work')
    const spec = await launched.promise
    expect(await dm()).toMatchObject({ activeRuns: [] })
    await assertTypingOnly()
    const stream = (type: string) => emit!({ type: 'record', runId: spec.runId, attempt: 0, record: { type: 'message_update', assistantMessageEvent: { type } } })
    stream('thinking_delta')
    await assertTypingOnly()
    stream('text_delta')
    await assertTypingOnly()
    await callTool(spec, 'load_tools', { groups: ['card'] })
    const tool = callTool(spec, 'channel_post_card', { channelId, card: { kind: 'diff-tbd', ticketKey: 'TKT-1', commitCount: 0, summary: 'Review' } })
    await expect.poll(() => paused.mock.calls.length).toBe(1)
    // Tool execution never leaks a phase or tool name.
    await assertTypingOnly()
    expect(JSON.stringify(await selected())).not.toContain('channel_post_card')
    stream('text_delta')
    await assertTypingOnly()
    releaseTool.resolve()
    await tool
    await assertTypingOnly()
    stream('text_delta')
    await assertTypingOnly()
  } finally {
    privateTurn.resolve('Done'); releaseTool.resolve(); reply.resolve('Review complete')
    paused.mockRestore()
  }
  await idle()
  expect(await selected()).toMatchObject({ activeRuns: [], [inThread ? 'replies' : 'messages']: expect.arrayContaining([
    expect.objectContaining({ cards: [expect.objectContaining({ summary: 'Review' })] }), expect.objectContaining({ authorId: 'owner', text: 'Review complete' }),
  ]) })
}

async function verify_CBF_1b() {
  const parent = await post('Open thread')
  const params = { channelId: channel.id, threadRootId: parent.id }
  const thread = () => rpc.invoke('channel.thread.list', params)
  const dm = () => rpc.invoke('agent.events', { id: 'peer', afterSeq: 0 }, { transport: 'ipc' })
  const input = { ...params, authorKind: 'user', authorId: 'user', text: 'Please reply' }
  // A file in place of the run directory makes the real turn setup fail.
  const sessionsPath = join(root, 'state', 'bots', 'runs')
  await rm(sessionsPath, { recursive: true })
  await writeFile(sessionsPath, 'occupied')
  const { message } = await rpc.invoke('channel.thread.reply', input) as { message: ChannelMessage }
  await expect.poll(thread).toMatchObject({ activeRuns: [{ botId: 'owner', status: 'failed', error: expect.stringMatching(/ENOTDIR/), replyToMessageId: message.id }] })
  expect(await rpc.invoke('channel.message.list', { channelId: channel.id })).toMatchObject({ activeRuns: [] })
  await rpc.invoke('agent.wake', { id: 'peer', text: 'Private failure' }, { transport: 'ipc' })
  await expect.poll(dm).toMatchObject({ activeRuns: [{ botId: 'peer', status: 'failed', error: expect.stringMatching(/ENOTDIR/) }] })
  await rm(sessionsPath)
  await rpc.invoke('channel.thread.reply', input)
  await rpc.invoke('agent.wake', { id: 'peer', text: 'Private retry' }, { transport: 'ipc' })
  await idle()
  expect(await thread()).toMatchObject({ activeRuns: [], replies: expect.arrayContaining([expect.objectContaining({ authorId: 'owner', text: 'Acknowledged' })]) })
  expect(await dm()).toMatchObject({ activeRuns: [] })
}

// Source: Independent Bot Harness spec, section 9 (2026-12-11): typing stops while a background task runs and returns when its conclusion arrives.
it('hides typing while a background agent task runs and shows typing again when its conclusion arrives', async () => {
  await kernel.updatePermission({ id: 'owner', permission: 'agent', enabled: true })
  const feed = () => rpc.invoke('channel.message.list', { channelId: channel.id })
  const dm = () => rpc.invoke('agent.events', { id: 'owner', afterSeq: 0 }, { transport: 'ipc' })
  const taskDone = deferred<string>()
  const conclusionStarted = deferred<void>()
  const releaseConclusion = deferred<string>()
  respond = async spec => {
    if (spec.owner?.kind === 'bot-task') return taskDone.promise
    if (spec.prompt.includes('[wake:agent-task ')) {
      conclusionStarted.resolve()
      return releaseConclusion.promise
    }
    await callTool(spec, 'load_tools', { groups: ['agent'] })
    await callTool(spec, 'agent', { op: 'start', task: 'Inspect logs' })
    return 'Checking in the background.'
  }
  await rpc.invoke('channel.message.post', { channelId: channel.id, authorKind: 'user', authorId: 'user', text: 'Check logs' })
  await idle()
  // Foreground replied and handed off to the background task: no typing shown while the task runs.
  expect(await feed()).toMatchObject({ activeRuns: [] })
  expect(await dm()).toMatchObject({ activeRuns: [] })
  taskDone.resolve('Found retry limit 3')
  await conclusionStarted.promise
  expect(await feed()).toMatchObject({ activeRuns: [{ botId: 'owner', status: 'typing' }] })
  releaseConclusion.resolve('Retry limit is 3.')
  await idle()
  expect(await feed()).toMatchObject({ activeRuns: [] })
})

it('exposes native ticket operations in a private bot turn', async () => {
  respond = async spec => {
    if (spec.owner?.kind === 'ticket-bot') return ''
    const invoke = (name: string, args: object) => callTool(spec, name, args)
    expect(spec.bot?.system).toContain('Registered projects:\n(none)')
    expect(spec.bot?.system).toContain(TICKET_AUTHORING_PATH)
    expect(agentToolSpecs([]).find(tool => tool.name === 'ticket_create')?.description).toContain(TICKET_AUTHORING_TEMPLATE)
    await invoke('load_tools', { groups: ['ticket_read', 'ticket_write'] })
    await expect(invoke('ticket_create', { title: 'Update src/export.ts' })).rejects.toThrow('文件路径')
    await expect(invoke('ticket_create', { title: 'TAS_1a/1b/1c' })).rejects.toThrow('编号')
    await expect(invoke('ticket_create', { title: '导出', description: '按规格 docs/export.md 实现' })).rejects.toThrow('用户问题')
    await expect(invoke('ticket_create', { title: '导出', type: 'story', description: '当用户导出时，页面报错。' })).rejects.toThrow('验收标准')
    const { key } = await invoke('ticket_create', { title: 'Review export' })
    const story = { type: 'story', title: '支持 1.2.3.4 版本的 CI/CD 报告', description: '根据规格，用户可以导出已完成的报告。详情见 docs/export.md。\n预期结果：报告保留所选日期。' }
    expect(await invoke('ticket_update', { key, ...story })).toMatchObject(story)
    const other = await invoke('ticket_create', { title: 'Enable export' })
    await expect(invoke('ticket_comment', { key, body: 'Ready', author: 'user' })).rejects.toThrow('unknown argument')
    expect(await invoke('ticket_comment', { key, body: 'Ready' })).toMatchObject({ comments: [{ author: 'bot:owner', body: 'Ready' }] })
    await expect(invoke('ticket_link', { key })).rejects.toThrow()
    await invoke('ticket_link', { key, blocked_by: [other.key] })
    expect(await invoke('ticket_show', { key: other.key })).toMatchObject({ blocks: [key] })
    await invoke('ticket_unlink', { key, blocked_by: [other.key] })
    expect(await invoke('ticket_show', { key: other.key })).toMatchObject({ blocks: [] })
    const item = { feature: 'Export', rule: 'Format', example: 'CSV', kind: 'example', status: 'pending' }
    const added = await invoke('ticket_spec', { key: other.key, specs: { add: [item] } })
    const id = added.spec_tests[0].id
    await invoke('ticket_spec', { key: other.key, specs: { changes: [{ id, status: 'passed', evidence: 'CSV exported' }] } })
    expect(await invoke('ticket_spec', { key: other.key })).toMatchObject({ spec_tests: [{ id, status: 'passed', evidence: 'CSV exported' }] })
    expect(await invoke('ticket_spec', { key: other.key, specs: { remove: [id] } })).toMatchObject({ spec_tests: [] })
    await expect(invoke('ticket_close', { key })).rejects.toThrow('仅允许人工')
    await expect(invoke('ticket_close', { key, resolution: 'duplicate', reason: 'Already tracked' })).rejects.toThrow('仅允许人工')
    const closed = await invoke('ticket_close', { key: other.key, resolution: 'duplicate', reason: 'Already tracked' })
    expect(closed).toMatchObject({ status: 'done', resolution: 'duplicate' })
    expect(closed.history.every((event: { actor: string }) => event.actor === 'bot:owner')).toBe(true)
    return key
  }
  await rpc.invoke('agent.wake', { id: 'owner', text: 'Review the export tickets' }, { transport: 'ipc' })
  await idle()
  expect((await kernel.events('owner', 0)).events.at(-1)).toMatchObject({ type: 'turn.finished', status: 'completed' })
})

it('lets the bot operate on tickets, projects, documents, evidence and cards through its turn tools', async () => {
  const project = 'sample'
  const projectDir = join(root, 'projects', project)
  await mkdir(projectDir, { recursive: true })
  await writeFile(join(projectDir, 'sample.fmproj'), JSON.stringify({ name: project, description: 'Example project', hosts: { [hostname()]: root } }))
  await mkdir(join(root, 'instructions'))
  await writeFile(join(root, 'instructions', 'documents.md'), 'Read project specs first.')
  await writeFile(join(root, 'AGENTS.md'), 'Consult the project owner before revising a spec.')
  respond = async spec => {
    if (spec.owner?.kind === 'ticket-bot') return ''
    const system = spec.bot?.system
    expect(system).toContain(`Workspace root: ${root}`)
    expect(system).not.toContain('Consult the project owner before revising a spec.')
    // The index names the instruction without its file path; the body comes from the `instruction` tool.
    expect(system).toContain('## Instructions\nCall the `instruction` tool with the instruction name only when its description matches the current task.\n- documents (documents): documents')
    expect(system).not.toContain(join(root, 'instructions'))
    const instruction = async (name: string) => {
      const response = await fetch(spec.env!.WRENYARD_BOT_TOOL_URL!, { method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
        body: JSON.stringify({ id: crypto.randomUUID(), name: 'instruction', arguments: JSON.stringify({ name }) }) })
      return { status: response.status, text: await response.text() }
    }
    expect(await instruction('documents')).toEqual({ status: 200, text: 'Read project specs first.' })
    expect(await instruction('missing')).toMatchObject({ status: 400, text: expect.stringContaining('Unknown or unapproved instruction') })
    expect(system).toContain(`- ${project}: ${root}`)
    const invoke = (name: string, args: object) => callTool(spec, name, args)
    await invoke('load_tools', { groups: ['ticket_read', 'ticket_write', 'docs_read', 'docs_write', 'card'] })
    const { key } = await invoke('ticket_create', { title: 'Decide scope', status: 'backlog' })
    expect(await invoke('ticket_update', { key, title: 'Discuss scope' })).toMatchObject({ key, project: null, reporter: 'bot:owner' })
    expect(await invoke('ticket_list', {})).toMatchObject([{ key }])
    expect(await invoke('ticket_show', { key })).toMatchObject({ title: 'Discuss scope', sourceChannelId: channel.id })
    await expect(invoke('ticket_transition', { key, to: 'bogus' })).rejects.toThrow()
    await expect(invoke('ticket_transition', { key, to: 'backlog' })).rejects.toThrow('Backlog is only available for Story and Epic')
    await invoke('ticket_transition', { key, to: 'blocked', reason: 'Need scope' })
    expect(await invoke('ticket_reopen', { key })).toMatchObject({ status: 'todo' })
    expect(await invoke('evidence_inspect', { key })).toEqual({ key, artifacts: [], spec_tests: [] })
    await invoke('project_list', {})
    await invoke('project_describe', { project })
    // Worktree pool and hierarchy spec, section 2.3: a pure group has no worktrees, so listing them fails with the shared message.
    await expect(invoke('project_worktree_list', { project })).rejects.toThrow('是纯分组或非 Git 项目，不支持 worktree')
    const doc = await invoke('workspace_doc_create', { project, kind: 'spec', name: 'scope', content: '# Scope' })
    expect(await invoke('workspace_doc_list', { project, kind: 'spec' })).toMatchObject({ documents: [{ name: doc.name }] })
    const identity = { project, kind: 'spec', name: doc.name }
    // Workspace 2.0 spec, section C2: a new document lives in the root library with the project in its frontmatter, which updates must keep.
    const header = `---\nprojects: [${project}]\n---\n\n`
    const read = await invoke('workspace_doc_read', identity)
    await invoke('workspace_doc_update', { ...identity, base_version: read.version, content: `${header}# Revised scope` })
    expect(await invoke('workspace_doc_read', identity)).toMatchObject({ content: `${header}# Revised scope` })
    await expect(invoke('workspace_doc_update', { ...identity, base_version: read.version, content: 'stale' })).rejects.toThrow()
    await expect(invoke('channel_post_card', { channelId: channel.id, authorId: 'user' })).rejects.toThrow('unknown argument')
    await invoke('channel_post_card', { channelId: channel.id, card: { kind: 'diff-tbd', ticketKey: key, commitCount: 0, summary: 'Discuss scope' } })
    return key
  }
  const rootMessage = await post('Open a discussion')
  const [, card, answer] = await messages()
  expect((await store.listThread({ channelId: channel.id, threadRootId: rootMessage.id })).replies).toMatchObject([
    { authorKind: 'system', cards: [{ kind: 'ticket', ticketKey: answer.text, status: 'todo' }] },
    { authorKind: 'system', cards: [{ kind: 'ticket', ticketKey: answer.text, status: 'blocked' }] },
  ])
  // Nobody has spoken on the ticket: its thread holds system events only.
  const { messages: thread } = await (rpc.invoke('ticket.chat.list', { key: answer.text }) as Promise<TicketChatListResult>)
  expect(thread.length).toBeGreaterThan(0)
  expect(thread.every(message => message.authorKind === 'system')).toBe(true)
  expect(card).toMatchObject({ authorId: 'owner', authorKind: 'bot', cards: [{ kind: 'diff-tbd', ticketKey: answer.text }] })
})
