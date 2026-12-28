import { recordMerge } from '../../../tests/spec/_ticket-delivery.ts'
import { toolRequest } from './bot-tool-transport.ts'
import { setImmediate } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TICKET_AUTHORING_PATH, TICKET_AUTHORING_TEMPLATE } from '@wrenyard/protocol/workspace'
import type { ToolSpec } from '@wrenyard/ai/transport'
import { agentToolSpecs } from '../lib/daemon/services/bot-agents/tools.mts'
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite.ts'
import { createDocumentAuthority } from '../lib/daemon/services/document-authority.mts'
import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import { channelAttachmentUrl, type ChannelMessage, type ChannelRecord, type DecisionCardPayload } from '@wrenyard/protocol/channel'
import { renderTerminalPng } from '../lib/core/router/acceptance.mts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { DEFAULT_PI_SESSION_TIMEOUT_MS } from '../lib/config/types.mts'
import { getWrenyardEventBus } from '../lib/events/event-bus.mts'
import { escalationEvent, TicketEventBus } from '../lib/core/ticket/event-bus.mts'
import { acknowledgeChannelEvents, pendingChannelEvents } from '../lib/core/ticket/channel-events.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketView } from '../lib/core/ticket/types.mts'
import type { TicketChatListResult } from '@wrenyard/protocol/workspace'
import { AgentExecutor, type AgentEventListener, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { buildPiArgs } from '../lib/daemon/execution/drivers/pi/pi-args.mts'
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
let respond: (spec: AgentRunSpec) => string | Promise<string>
/** The event listener of the latest Pi launch, so a test can stream records into the real turn. */
let emit: AgentEventListener | undefined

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
  const runtime = new AgentExecutor({ readConfig: () => config })
  const subscribers = new Set<AgentEventListener>()
  vi.spyOn(runtime, 'subscribe').mockImplementation(listener => {
    subscribers.add(listener)
    return () => { subscribers.delete(listener) }
  })
  respond = () => 'Acknowledged'
  vi.spyOn(runtime, 'run').mockImplementation(async (spec, options) => {
    expect(spec).not.toHaveProperty('role')
    expect(spec.modelChain.length).toBeGreaterThan(0)
    emit = event => {
      options?.onEvent?.(event)
      for (const listener of subscribers) listener(event)
    }
    const reply = await respond(spec)
    emit({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: reply })
    const model = 'bot-model'
    return { runId: spec.meta.runId, pid: 0, model, subscribe: () => () => {}, cancel: async () => {},
      result: Promise.resolve({ status: 'completed' as const, finalText: reply, exitCode: 0, model, reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false }) }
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
  tickets = new TicketRouterService(root, () => config, await fixedBudget(), runtime, bridge, events, id => kernel.hasBot(id))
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
  const { message } = await rpc.invoke(threadRootId ? 'channel.thread.reply' : 'channel.message.post', {
    channelId: channel.id, authorId: 'user', authorKind: 'user', text, ...(threadRootId ? { threadRootId } : {}),
  }) as { message: ChannelMessage }
  await idle()
  return message
}

async function idle() {
  while (kernel.busy || kernel.list().some(bot => bot.queued)) await setImmediate()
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
  const toolNames = (spec: AgentRunSpec) => [...(spec.tools?.builtinTools ?? []), ...(spec.tools?.customTools?.map(t => t.name) ?? [])]
  respond = async spec => {
    const names = toolNames(spec)
    expect(names).toEqual(expect.arrayContaining(['ticket_show', 'memory', 'message', 'evidence_view', 'workspace_files_list', 'read', 'edit', 'write']))
    expect(names.filter(name => ['ls', 'find', 'grep', 'bash', 'session'].includes(name) || name.startsWith('workspace_doc_'))).toEqual([])
    expect(names.includes('agent')).toBe(legacyTools.session === true)
    expect(spec.systemPrompt).toContain('ask the ticket Bot to check its fact pack')
    // Source: Concise Bot replies spec, section 5.5.
    expect(spec.systemPrompt).toContain('use ticket_deliver to merge execution work, ticket_rework to request concrete changes or ticket_close to cancel')
    expect(spec.systemPrompt).toContain('Do not relay these actions through message or ticket_comment.')
    expect(spec.systemPrompt).not.toContain('then send the outcome to "#<KEY>"')
    expect(spec.systemPrompt).not.toContain('(#root)')
    for (const name of ['bash', 'session']) await expect(callTool(spec, name, {})).rejects.toThrow('Invalid bot tool call')
    const reads = ['ticket_list', 'ticket_show', 'ticket_tree', 'ticket_changes', 'ticket_diff', 'ticket_chat_read', 'ticket_attachments_list', 'ticket_attachments_view']
    const writes = ['ticket_create', 'ticket_update', 'ticket_comment', 'ticket_start', 'ticket_deliver', 'ticket_rework', 'ticket_close', 'ticket_reopen', 'ticket_ac_mark', 'ticket_link', 'ticket_unlink', 'ticket_spec']
    const tools = agentToolSpecs([], { allProjects: false }).filter(tool => tool.name.startsWith('ticket_'))
    expect(tools.map(tool => tool.name).sort()).toEqual([...reads, ...writes].sort())
    expect(Object.keys(tools.find(tool => tool.name === 'ticket_deliver')!.parameters!.properties!).sort())
      .toEqual(['evidence_summary', 'ignore_checks', 'key', 'reason', 'whatChanged', 'whatVerified'])
    expect(names.filter(name => name.startsWith('ticket_') || name === 'evidence_inspect').sort()).toEqual([...reads, ...writes].sort())
    expect(spec.systemPrompt).toContain('Pending and failed ACs become skipped only on successful merge')
    expect(await callTool(spec, 'load_tools', { groups: ['ticket_read'] })).toEqual({ tools: reads })
    expect(await callTool(spec, 'load_tools', { groups: ['ticket_write'] })).toEqual({ tools: writes })
    expect(await callTool(spec, 'ticket_show', { key })).toMatchObject({ key, title: 'Select an export format' })
    return 'Ticket reviewed'
  }
  const request = await post(`What is the status of ${key}?`)
  expect((await store.listThread({ channelId: channel.id, threadRootId: request.id })).replies).toMatchObject([{ text: 'Ticket reviewed' }])
  expect(await readFile(configPath, 'utf8')).toBe(config)
})

// Source: Unified Bot and Worker messaging spec, UBW_8a.
it('starts the ticket Bot with business tools only', async () => {
  const { key } = await tickets.operations['ticket.create']({ title: 'Select an export format', project: 'formats' })
  respond = async spec => {
    const argv = buildPiArgs({ spec, candidate: { model: 'bot-model', reasoningEffort: 'default' }, prompt: spec.prompt, systemPrompt: spec.systemPrompt, sessionDir: spec.session?.storageDir })
    expect(argv).toEqual(expect.arrayContaining(['--no-extensions', '--no-mcp', '--no-skills', '--no-context-files']))
    const names = argv[argv.indexOf('--tools') + 1].split(',').sort()
    expect(spec.systemPrompt).toContain('Never ask a person a question in this ticket discussion.')
    expect(names).toEqual(['agent_session', 'instruction', 'message', 'spec_read', 'ticket_ac_mark', 'ticket_attachments_list', 'ticket_attachments_view', 'ticket_deliver', 'ticket_inspect', 'ticket_rework'])
    const tools = new Map<string, ToolSpec>()
    for (const tool of spec.tools!.customTools!) {
      tools.set(tool.name, { name: tool.name, description: tool.description ?? '', parameters: (tool.parameters ?? {}) as ToolSpec['parameters'] })
    }
    expect([...tools.keys()].sort()).toEqual(names)
    expect(Object.keys(tools.get('ticket_deliver')!.parameters.properties!).sort()).toEqual(['evidence_summary', 'reason', 'whatChanged', 'whatVerified'])
    expect(tools.get('ticket_ac_mark')!.parameters.properties).toMatchObject({ status: { enum: ['passed', 'failed'] } })
    for (const arg of ['key', 'ignore_checks', 'actor', 'commit', 'candidate_commit', 'todo_id']) {
      await expect(callTool(spec, 'ticket_deliver', { [arg]: true })).rejects.toThrow('Invalid ticket tool arguments')
    }
    await expect(callTool(spec, 'ticket_rework', { key: 'OTHER-1', text: 'Change the format' })).rejects.toThrow('Invalid ticket tool arguments')
    await expect(callTool(spec, 'ticket_ac_mark', { key: 'OTHER-1', id: 'ac1', status: 'passed', note: 'Verified' })).rejects.toThrow('Invalid ticket tool arguments')
    await expect(callTool(spec, 'ticket_ac_mark', { id: 'ac1', status: 'skipped', note: 'Skip' })).rejects.toThrow('passed or failed')
    expect(spec.systemPrompt).toContain('AC states are pending, passed, failed and skipped. You may mark only passed or failed.')
    expect(spec.systemPrompt).toContain('You cannot skip ACs, force delivery past checks or close without merging.')
    expect(spec.systemPrompt).not.toMatch(/ticket_reverify|candidate_commit|ticket_approve_done|ticket_retry_delivery|ticket_e2e_mark/)
    expect(spec.systemPrompt).toContain('Use agent_session for the external agent sessions of this ticket')
    expect(spec.prompt).toContain('"factPack":')
    // Source: Unified channel and named Bot addressing spec, section 1.3: the Worker is continued through agent_session, never by address.
    expect(spec.systemPrompt).not.toContain('to "worker"')
    expect(spec.systemPrompt).toContain(`Report privately to this ticket’s project Bot with message to: "@formats-bot"`)
    expect(spec.systemPrompt).toContain('continue this ticket’s main Worker with agent_session op resume')
    expect(spec.systemPrompt).toContain('Use ticket_rework with concrete changes')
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
  const ownerTurns: AgentRunSpec[] = []
  respond = async spec => {
    if (spec.meta.owner?.kind === 'ticket-bot') {
      if (spec.prompt.includes('Report the blocker')) {
        await callTool(spec, 'message', { to: '@formats-bot', text: 'The export format is undecided.', category: 'product_decision' })
        return 'Reported privately.'
      }
      rulings.push(spec.prompt)
      return ''
    }
    ownerTurns.push(spec)
    await callTool(spec, 'message', { to: `#${key}`, text: ruling })
    return 'Ruled.'
  }
  await expect(rpc.invoke('ticket.chat.send', { key, message: 'Report the blocker' })).resolves.toMatchObject({ text: 'Reported privately.' })
  await idle()
  expect(ownerTurns).toHaveLength(1)
  expect(ownerTurns[0].systemPrompt).toContain('Handle every private ticket Bot report')
  expect(ownerTurns[0].prompt).toContain(`[message from ticket-bot:${key}] The export format is undecided.\n\n[report from #${key}] Select an export format · todo · gates 0/0\ncategory: product_decision\nevidence: none`)
  await expect.poll(() => rulings.length).toBe(1)
  expect(JSON.parse(rulings[0].split('\n')[1]).triggers).toMatchObject([{ kind: 'ticket.message', message: { author: '#formats', text: ruling } }])
  const { messages: thread } = await rpc.invoke('ticket.chat.list', { key }) as TicketChatListResult
  expect(thread.filter(message => message.authorId === '#formats')).toMatchObject([{ authorId: '#formats', authorName: '#formats', text: ruling }])
  expect((await store.listMessages({ channelId: destination.id })).messages).toEqual([])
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
    if (spec.meta.owner?.kind === 'ticket-bot') {
      if (spec.prompt.includes('Report the blocker')) {
        await callTool(spec, 'message', { to: '@formats-bot', text: 'The export format is undecided.', category: 'product_decision' })
        return 'Reported privately.'
      }
      received.push(...JSON.parse(spec.prompt.split('\n')[1]).triggers.map((trigger: { message: { text: string } }) => trigger.message.text))
      return ''
    }
    ownerPrompts.push(spec.prompt)
    if (ownerPrompts.length === 1) {
      await callTool(spec, 'message', {
        text: '请确认导出格式。',
        cards: [{ kind: 'decision', ticketKey: key, prompt: 'Which export format?', options: [{ id: 'json', label: 'JSON' }, { id: 'csv', label: 'CSV' }] }],
      })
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
    const launches = vi.fn((spec: AgentRunSpec) => spec.prompt.includes('Current message: [wake:routine ') ? 'Routine reply' : 'Channel reply')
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

    const request = await post('Check the export status')
    expect(launches).toHaveBeenCalledTimes(2)
    expect(await messages()).toEqual([request])
    expect((await store.listThread({ channelId: channel.id, threadRootId: request.id })).replies).toMatchObject([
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
      if (spec.meta.owner?.kind === 'bot-task') return 'Stalled export in the queue'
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
    const dmEvents = (await kernel.events(botId, 0)).events
    expect(dmEvents).toMatchObject([
      { type: 'turn.started', text: '' }, { type: 'reply.sent', text: 'Queue blocked\nCheck the stalled export.' }, { type: 'turn.finished' },
    ])
    const started = dmEvents.find(event => event.type === 'turn.started') as { id: string }
    const alertId = `alert:${started.id}`
    expect(await rpc.invoke('ticket.activity', {})).toMatchObject({ items: [
      { id: alertId, kind: 'bot.alert', botId, title: 'Queue blocked', detail: 'Check the stalled export.', severity: 'warning', messageId: alertId },
    ] })
    const alertItem = kernel.alerts()[0]!
    expect(alertItem.channelId).toBeUndefined()
    // Follow-up in DM includes the persisted alert in conversation context.
    let followUpPrompt = ''
    respond = spec => {
      followUpPrompt = spec.prompt
      return 'Following up on the queue.'
    }
    await rpc.invoke('agent.wake', { id: botId, text: 'Which export is stalled?' }, { transport: 'ipc' })
    await idle()
    expect(followUpPrompt).toContain('Queue blocked')
    expect(followUpPrompt).toContain('Check the stalled export.')
  })

  it('persists a project Bot routine alert to its project channel before publishing, with single-path connector delivery and thread follow-up', async () => {
    const projectName = 'alerts'
    await registerProject(projectName)
    await store.reconcileProjectChannels([projectName])
    await kernel.reconcileProjectBots(new Set([projectName]), new Set())
    const projectChannel = (await store.getChannelByRootProject(projectName))!
    const botId = projectChannel.ownerBotId
    tickets.botAlerts = kernel.alerts

    const sendProactive = vi.fn(async () => {})
    kernel.attachConnectors({
      start: async () => {},
      summariesForBot: () => [],
      canReplyWithTickets: () => false,
      sendProactive,
      enqueueReply: async () => {},
      setTyping: async () => {},
    })
    const seenEvents: { kind: string; data?: Record<string, unknown> }[] = []
    const unsubscribeEvents = getWrenyardEventBus().subscribe({ handle: event => { seenEvents.push({ kind: event.kind, data: event.data }) } })
    const channelListeners = vi.fn()
    const unsubscribeStore = store.subscribeMessages(channelListeners)
    try {
      const routine = { id: '01234568', botId, prompt: 'Inspect daily health', intervalMinutes: 60, state: 'active' as const, createdAt: new Date().toISOString(), runCount: 0 }
      respond = async spec => {
        await callTool(spec, 'notify_user', { title: 'Daily patrol failed', text: 'Worker pool stalled for 20m.', severity: 'critical' })
        return 'Patrol finished'
      }
      await kernel.wakeRoutine(routine)
      await expect.poll(() => kernel.alerts()).toHaveLength(1)
      await idle()

      const alert = kernel.alerts()[0]!
      expect(alert).toMatchObject({
        kind: 'bot.alert',
        botId,
        channelId: projectChannel.id,
        messageId: alert.id,
        title: 'Daily patrol failed',
        detail: 'Worker pool stalled for 20m.',
        severity: 'critical',
      })
      const feed = (await store.listMessages({ channelId: projectChannel.id })).messages
      expect(feed).toHaveLength(1)
      expect(feed[0]).toMatchObject({
        id: alert.messageId,
        channelId: projectChannel.id,
        authorKind: 'bot',
        authorId: botId,
        text: 'Daily patrol failed\nWorker pool stalled for 20m.',
      })
      // Project Bot alerts land in the project channel without polluting DM.
      expect(kernel.list().some(bot => bot.id === botId)).toBe(false)
      expect(await store.unreadChannelIds()).toContain(projectChannel.id)
      // External connectors get one proactive delivery; channel store listeners and channel.bot_message do not duplicate it.
      expect(sendProactive).toHaveBeenCalledTimes(1)
      expect(sendProactive).toHaveBeenCalledWith(botId, alert.id, expect.stringContaining('Daily patrol failed'))
      expect(channelListeners).not.toHaveBeenCalled()
      expect(seenEvents.filter(event => event.kind === 'channel.bot_message')).toHaveLength(0)
      expect(seenEvents.filter(event => event.kind === 'bot.alert')).toMatchObject([
        { kind: 'bot.alert', data: { channelId: projectChannel.id, messageId: alert.messageId, botId } },
      ])
      expect(await rpc.invoke('ticket.activity', {})).toMatchObject({ items: [
        { id: alert.id, kind: 'bot.alert', botId, channelId: projectChannel.id, messageId: alert.messageId },
      ] })

      // Persisted channelId and messageId survive kernel restart.
      await kernel.stop()
      kernel = createKernel()
      await kernel.start()
      await kernel.reconcileProjectBots(new Set([projectName]), new Set())
      expect(kernel.alerts()).toMatchObject([{ id: alert.id, channelId: projectChannel.id, messageId: alert.messageId }])

      // Replying in a thread on the persisted alert message wakes the project Bot with the alert as root context.
      let threadPrompt = ''
      respond = spec => {
        threadPrompt = spec.prompt
        return 'Restarting the stalled worker.'
      }
      await rpc.invoke('channel.thread.reply', {
        channelId: projectChannel.id,
        threadRootId: alert.messageId,
        authorKind: 'user',
        authorId: 'user',
        text: 'Please investigate and restart it.',
      })
      await idle()
      expect(threadPrompt).toContain('Daily patrol failed')
      expect(threadPrompt).toContain('Worker pool stalled for 20m.')
      const thread = await store.listThread({ channelId: projectChannel.id, threadRootId: alert.messageId! })
      expect(thread.replies.at(-1)).toMatchObject({ authorKind: 'bot', authorId: botId, text: 'Restarting the stalled worker.' })
    } finally {
      unsubscribeEvents()
      unsubscribeStore()
    }
  })

  it('resumes a queued public escalation privately and asks in the original discussion', async () => {
    await registerProject(project)
    const { id: channelId, ownerBotId: botId } = channel
    const source = await store.postMessage({ channelId, authorKind: 'bot', authorId: botId, text: 'Export options' })
    const ticket = TicketBoard.run(root, false, board => {
      const { key } = board.create({ project, title: 'Export', sourceChannelId: channelId, sourceThreadId: source.id })
      board.move(key, 'in_progress', 'local')
      return board.escalate(key, { reason: 'format', summary: 'Select an export format' })
    })
    const threadRootId = ticket.meta!.escalation!.threadRootId
    respond = async spec => {
      expect(spec.prompt).toContain('Select an export format')
      await callTool(spec, 'message', { text: '请确认导出格式。', cards: [{ kind: 'decision', ...question, ticketKey: ticket.key }] })
      return 'Private handoff complete.'
    }
    await restartWith({ bots: { [botId]: { queue: [{ id: 'old-escalation', botId, source: 'ticket-trigger',
      channel: { channelId, threadRootId }, text: '[ticket.escalated] Handle this ticket in this thread.', ticketKeys: [ticket.key] }] } } })
    await idle()
    expect(await messages()).toEqual([source])
    expect((await store.listThread({ channelId, threadRootId: source.id })).replies).toMatchObject([
      { authorId: botId, cards: [{ kind: 'decision', ticketKey: ticket.key }] },
    ])
  })

  // Source: Concise Bot replies spec, section 5.3.
  it('delivers an already queued report whose text and summary exceed the new limits', async () => {
    const { key } = await tickets.operations['ticket.create']({ title: 'Check the export', project })
    const threadRootId = `ticket-message:${key}`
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
    await idle()
    expect(await messages()).toEqual([])
    expect(launches).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: expect.stringContaining(`reason: ${reason}`) }))
  })

})

defineSpecSuite({ name: 'Owner escalation handling', requireItemIds: true, features: [feature('Root channel decisions', [
  rule('ESC_1', 'Only the owner posts the decision card', [example('ESC_1d', 'Wake the root owner and admit its decision after a router escalation')]),
])] }, { verify_ESC_1d })

// Source: Channel ask_question and tiered Bot authority spec, section 3.
async function verify_ESC_1d() {
  const { project, destination, key } = await escalated()
  const channelId = destination.id
  let threadRootId: string | undefined
  await store.updateChannel({ channelId, memberBotIds: ['peer'] })
  await registerProject('reports')
  const related = await tickets.operations['ticket.create']({ title: 'Related work', status: 'todo', project: 'reports' })
  respond = async spec => {
    expect(spec.prompt).toContain('[ticket.escalated]')
    expect(spec.systemPrompt).toContain('Your final text stays private')
    expect(spec.prompt).toContain('Select a serialization format')
    expect(spec.prompt).toContain('"suggestedOptions":["CSV","JSON"]')
    expect(spec.prompt).toContain('"status":"blocked"')
    expect(spec.prompt).toContain('use message with non-empty text and a decision card carrying ticketKey')
    expect(spec.prompt).toContain('Never ask such a question only in plain text')
    expect(spec.prompt).toContain('Plain text is only for progress updates or conclusions about work already completed that do not require a response.')
    expect(spec.prompt).toContain('ticket_deliver')
    expect(spec.systemPrompt).toContain('You speak for the #formats project channel.')
    expect(spec.systemPrompt).toContain('Whenever a reply requires the user to decide, approve, confirm or choose, you MUST call message with non-empty text and a decision card')
    expect(spec.systemPrompt).toContain('Plain text is only for progress updates or conclusions about work already completed that do not require a response.')
    expect(spec.systemPrompt).toContain('Never ask that question only in plain text')
    expect(spec.systemPrompt).not.toContain('ask the user in your reply')
    const child = await callTool(spec, 'ticket_create', { title: 'Prepare the chosen format', project, parent: key, status: 'todo' })
    expect(child).toMatchObject({ parent: key, sourceChannelId: channelId })
    const asked = await callTool(spec, 'message', { text: '请确认导出格式。', cards: [{ kind: 'decision', ...question, ticketKey: key.toLowerCase() }] })
    threadRootId = asked.threadRootId
    expect(threadRootId).toBe(asked.messageId)
    return 'Awaiting format decision'
  }
  await bridge.flush()
  await idle()
  expect(await rpc.invoke('ticket.get', { key })).toMatchObject({ needsHumanDecision: true, decisionCard: { channelId, threadRootId, card: { ...question, ticketKey: key } } })
  const card = { kind: 'decision', decisionId: 'other', ...question }
  await expect(rpc.invoke('channel.card.post', { channelId, card, authorKind: 'bot', authorId: 'peer' })).rejects.toThrow(/Owner Bot/)
  await expect(rpc.invoke('channel.card.post', { channelId: channel.id, card, authorKind: 'bot', authorId: 'owner' })).rejects.toThrow(/Owner Bot/)
  expect((await store.listMessages({ channelId })).messages).toMatchObject([
    { id: threadRootId, authorId: destination.ownerBotId, cards: [{ kind: 'decision', ticketKey: key }] },
  ])
  expect(await messages()).toEqual([])
  await kernel.updatePermission({ id: 'owner', projects: ['reports'] })
  respond = async spec => {
    await callTool(spec, 'load_tools', { groups: ['ticket_write'] })
    await expect(callTool(spec, 'ticket_link', { key: related.key, blocks: [key] })).rejects.toThrow(/does not exist/)
    await expect(callTool(spec, 'ticket_create', { title: 'Dependent work', project: 'reports', blocked_by: [key] })).rejects.toThrow(/does not exist/)
    return 'Referred to the project owner'
  }
  await post('Review the related work')
  expect((await messages()).at(-1)?.text).toBe('Referred to the project owner')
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
  TicketBoard.run(root, false, board => board.escalate(key, { reason: 'format', summary: 'Select a serialization format', suggestedOptions: ['CSV', 'JSON'] }))
  return { project, destination, key }
}

// Source: Channel ask_question and tiered Bot authority spec, sections 3.1 and 3.2.
describe('频道提问', () => {
  /** Let the project Bot ask about the escalated ticket in its thread, then record who hears what follows. */
  async function asked() {
    const context = await escalated()
    respond = async spec => {
      await callTool(spec, 'message', { text: '请确认导出格式。', cards: [{ kind: 'decision', ...question, ticketKey: context.key }] })
      return 'Asked.'
    }
    await bridge.flush()
    await idle()
    const owner: string[] = []
    respond = spec => {
      if (spec.meta.owner?.kind === 'ticket-bot') return ''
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
    return { ...context, channelId, threadRootId: decisionCard!.threadRootId, decision: decisionCard!, owner, people, ticketReplies }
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
    const elsewhere = await store.postCard({ channelId, authorKind: 'bot', authorId: 'formats-bot',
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

    // The project Bot owns the conversation even after the decision is settled.
    await say('Also add a header.')
    await idle()
    expect(await ticketReplies()).toEqual([])
    expect(owner).toHaveLength(2)
  })

  it('keeps a ticket question, a business card and the reply text together in one message under the user request', async () => {
    await registerProject('formats')
    await store.reconcileProjectChannels(['formats'])
    await kernel.ensureProjectBot('formats')
    channel = (await store.getChannelByRootProject('formats'))!
    const channelId = channel.id
    const { key } = await tickets.operations['ticket.create']({ title: 'Export format', project: 'formats' })
    const card = { kind: 'diff', ticketKey: key, commitCount: 0, summary: 'Export changes' }
    respond = async spec => {
      await callTool(spec, 'message', {
        text: 'CSV is still available.',
        cards: [card, { kind: 'decision', ...question, ticketKey: key }],
      })
      return 'Trailing duplicate should not post.'
    }
    const request = await post(`Review ${key}`)
    expect(await messages()).toEqual([request])
    const { replies } = await store.listThread({ channelId, threadRootId: request.id })
    expect(replies).toMatchObject([
      {
        authorId: channel.ownerBotId,
        text: 'CSV is still available.',
        cards: [card, { kind: 'decision', ticketKey: key }],
      },
    ])
  })

  it('allows explicit announcements and thread replies without echoing the final text', async () => {
    await store.reconcileProjectChannels(['formats'])
    await kernel.ensureProjectBot('formats')
    channel = (await store.getChannelByRootProject('formats'))!
    let system: string | undefined
    respond = async spec => {
      system = spec.systemPrompt
      await callTool(spec, 'message', { to: '#formats', text: 'Exports are ready.' })
      return 'Announced.'
    }
    const request = await post('Announce the release')
    expect(system).toContain('in the thread of the user\'s message by default')
    expect(system).toContain(`message(to: "#formats:${request.id}")`)
    expect(system).toContain('message(to: "#formats")')
    respond = async spec => {
      await callTool(spec, 'message', { to: `#formats:${request.id}`, text: 'CSV and JSON.' })
      return 'Sent.'
    }
    const followUp = await post('Which formats?', request.id)
    expect(await messages()).toMatchObject([request, { authorId: channel.ownerBotId, text: 'Exports are ready.' }])
    expect((await store.listThread({ channelId: channel.id, threadRootId: request.id })).replies).toMatchObject([
      followUp, { authorId: channel.ownerBotId, text: 'CSV and JSON.' },
    ])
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
      if (spec.meta.owner?.kind === 'ticket-bot') return ''
      const ask = async (fields: object = {}) => {
        placed.push(await callTool(spec, 'message', { text: '请确认导出格式。', cards: [{ kind: 'decision', ...question, ...fields }] }))
      }
      if (spec.prompt.includes('in thread ')) await ask({ ticketKey: open.key })
      else {
        await expect(ask({ ticketKey: closed.key })).rejects.toThrow(/already closed.*Leave out ticketKey/)
        await expect(ask({ ticketKey: foreign.key })).rejects.toThrow(/does not exist in #formats.*Leave out ticketKey/)
        await expect(ask({ options: [question.options[0]] })).rejects.toThrow('2 to 4 options')
        await expect(ask({ ticketKey: open.key, prompt: '格'.repeat(121) })).rejects.toThrow('120 characters')
        await expect(ask({ options: [{ ...question.options[0], action: {} }, question.options[1]] })).rejects.toThrow(/\{ id, label \}/)
        await ask()
        await ask({ ticketKey: open.key })
      }
      return 'Asked.'
    }
    const { id } = await post('Which format?')
    expect(placed.map(item => item.threadRootId)).toEqual([id, id])
    await post('Please ask again here', id)
    expect(placed.at(-1)!.threadRootId).toBe(id)
    const settled = async (messageId: string) => (await store.getCard(destination.id, messageId, 0) as DecisionCardPayload).resolvedOptionId
    expect(await Promise.all(placed.map(item => settled(item.messageId)))).toEqual(['stale', 'stale', undefined])
    respond = async spec => {
      placed.push(
        await callTool(spec, 'message', { text: '请确认。', cards: [{ kind: 'decision', ...question }] }),
        await callTool(spec, 'message', { text: '或者用 CSV？', cards: [{ kind: 'decision', ...question, prompt: 'Use CSV?' }] }),
      )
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
  const launches: AgentRunSpec[] = []
  respond = spec => {
    launches.push(spec)
    throw new Error('Temporary model failure')
  }
  await bridge.flush()
  await expect.poll(() => kernel.busy).toBe(false)
  expect(launches).toHaveLength(1)
  expect(await pendingChannelEvents(root)).toEqual([])
  expect((await store.listMessages({ channelId: destination.id })).messages).toEqual([])
  await kernel.stop()
  kernel = createKernel()
  await kernel.reconcileProjectBots(new Set(['formats']), new Set())
  await kernel.start()
  respond = spec => { launches.push(spec); return 'The verified export is ready for delivery.' }
  clock.mockReturnValue(now + 299_999)
  await bridge.reconcileReviews()
  expect(launches).toHaveLength(1)
  clock.mockReturnValue(now + 300_000)
  await Promise.all([bridge.reconcileReviews(), bridge.reconcileReviews()])
  await idle()
  expect(launches).toHaveLength(2)
  expect(launches[1].prompt).toContain('decide how to proceed')
  expect(launches[1].prompt).toContain(review.key)
  expect(launches[1].prompt).toContain('Export tests passed.')
  expect(launches[1].prompt).not.toMatch(/candidate_commit|abcd1234/)
  TicketBoard.run(root, false, board => board.queueRework(review.key, 'Rework the export', 'local'))
  clock.mockReturnValue(now + 900_000)
  await bridge.reconcileReviews()
  await idle()
  expect(launches).toHaveLength(2)
  expect((await store.listMessages({ channelId: destination.id })).messages).toEqual([])
  expect(await messages()).toEqual([])
})

it('routes a review handoff with a stale owner name to the current root owner', async () => {
  await store.reconcileProjectChannels(['formats/json'])
  const destination = (await store.getChannelByRootProject('formats/json'))!
  const review = recordExecutionReview()
  await bridge.flush()
  expect(await pendingChannelEvents(root)).toHaveLength(1)
  await kernel.ensureProjectBot('formats')
  const staleChannel = { ...destination, ownerBotId: 'peer', memberBotIds: ['peer'] }
  const launches = vi.fn(() => 'Acknowledged')
  respond = launches
  expect(await kernel.wakeEscalation(staleChannel, escalationEvent(review))).toBe(true)
  await bridge.flush()
  await idle()
  expect(launches).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: expect.stringContaining(review.key) }))
  expect((await store.listMessages({ channelId: destination.id })).messages).toEqual([])
  expect(await messages()).toEqual([])
})

it('keeps a slow private review visible in attention without duplicating the turn or posting a timeout card', async () => {
  await store.reconcileProjectChannels(['formats/json'])
  const destination = (await store.getChannelByRootProject('formats/json'))!
  await kernel.ensureProjectBot('formats')
  const review = recordExecutionReview()
  let finish!: (answer: string) => void
  const answer = new Promise<string>(resolve => { finish = resolve })
  const launches: AgentRunSpec[] = []
  respond = spec => { launches.push(spec); return answer }
  try {
    await bridge.flush()
    await expect.poll(() => launches.length).toBe(1)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_000)
    await Promise.all([bridge.reconcileReviews(), bridge.reconcileReviews()])
    const waiting = await tickets.operations['ticket.get']({ key: review.key })
    expect(waiting.needsHumanDecision).toBe(true)
    expect(waiting.projectThreadRootId).toBeUndefined()
    expect((await store.listMessages({ channelId: destination.id })).messages).toEqual([])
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
  const launches: AgentRunSpec[] = []
  respond = spec => { launches.push(spec); return 'Review received.' }
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  try {
    tickets.start(() => true, error => errors.push(error))
    await expect.poll(() => tickets.operations['ticket.get']({ key: review.key })).toMatchObject({ meta: { escalation: { reason: 'review_requested' } } })
    expect(await feed()).toEqual([])
    expect(kernel.runnable(destination.ownerBotId)).toBe(false)
    expect(launches).toHaveLength(0)
    await kernel.ensureProjectBot('formats')
    await vi.advanceTimersByTimeAsync(60_000)
    await expect.poll(() => launches.length).toBe(1)
    await idle()
    expect(await feed()).toEqual([])
    expect(await tickets.operations['ticket.get']({ key: review.key })).toMatchObject({ status: 'in_progress', needsHumanDecision: true, meta: { awaiting_decision: {} } })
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
  const launches: AgentRunSpec[] = []
  respond = async spec => {
    launches.push(spec)
    await callTool(spec, 'message', {
      text: '请确认发布格式。',
      cards: [{ kind: 'decision', ticketKey: review.key, prompt: 'Which format should we publish?', options: [{ id: 'json', label: 'JSON' }, { id: 'csv', label: 'CSV' }] }],
    })
    return ''
  }
  await bridge.flush()
  await idle()
  const { decisionCard } = await tickets.operations['ticket.get']({ key: review.key })
  expect(decisionCard?.threadRootId).toBe(decisionCard!.messageId)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000)
  await bridge.reconcileReviews()
  expect(launches).toHaveLength(1)
  expect((await store.listMessages({ channelId: destination.id })).messages).toMatchObject([
    { id: decisionCard!.messageId, authorId: destination.ownerBotId, cards: [{ kind: 'decision', ticketKey: review.key }] },
  ])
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
  const rework = (key: string, text: string, actor = owner) => rpc.invoke('ticket.rework', { key, text }, { actor }) as Promise<TicketView>
  // The ticket Bot may still be writing the board, so read without its lock.
  const read = (key: string) => TicketBoard.readLatest(root, board => board.view(key))

  beforeEach(async () => {
    await registerProject('formats')
    await registerProject('formats/json')
    await store.reconcileProjectChannels(['formats/json'])
    await kernel.ensureProjectBot('formats')
  })

  it('privately reports a cleanup blocker once while an approved delivery finishes', async () => {
    const { key } = recordExecutionReview()
    const result = { candidate: 'abcd1234', commit: 'abcd1234', released: false, evidence: [] }
    TicketBoard.run(root, false, board => {
      board.stageDeliveryCleanup(key, { branch: 'export', result, completion: {} })
      board.environmentBlocked(key, 'worktree_busy')
      board.environmentBlocked(key, 'worktree_busy')
    })
    const launches = vi.fn(() => 'Waiting for cleanup.')
    respond = launches
    await bridge.flush()
    await idle()
    expect(launches).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: expect.stringContaining('worktree_busy') }))
    expect(await read(key)).toMatchObject({ status: 'in_progress', meta: { pending_cleanup: { result } } })
    const done = TicketBoard.run(root, false, board => board.completeDelivery(key, {}, { ...result, released: true }))
    expect(done.status).toBe('done')
    expect(done.meta?.escalation).toBeUndefined()
    await bridge.flush()
    const destination = (await store.getChannelByRootProject('formats'))!
    expect((await store.listMessages({ channelId: destination.id })).messages).toEqual([])
  })

  it('ST-1 项目 Bot 直接返工不唤醒单据 Bot', async () => {
    const review = recordExecutionReview()
    let turns = 0
    respond = async spec => {
      if (spec.meta.owner?.kind === 'ticket-bot') {
        turns++
        return ''
      }
      expect(spec.prompt).toContain('ticket_deliver')
      await callTool(spec, 'load_tools', { groups: ['ticket_write'] })
      for (const arg of ['commit', 'candidate_commit', 'todo_id']) {
        await expect(callTool(spec, 'ticket_deliver', { key: review.key, [arg]: 'abcd1234' })).rejects.toThrow('unknown argument')
      }
      await callTool(spec, 'ticket_rework', { key: review.key, text: '补上空文件导出的提示。' })
      return '已安排返工。'
    }
    await bridge.flush()
    await idle()
    expect((await read(review.key)).status).toBe('todo')
    expect(turns).toBe(0)
  })

  // Unified ticket status spec, section 3.3: a verdict that needs a decision holds the ticket without a status change.
  it('单据 Bot 提交待裁决结论后保持进行中，只能通过交付完成', async () => {
    const { key } = recordExecutionReview()
    const held = await read(key)
    expect(held).toMatchObject({ status: 'in_progress', meta: { awaiting_decision: { actor: 'ticket-bot' }, review_summary: { decisionNeeded: true } } })
    expect(held.history.filter(entry => entry.action === 'transition').map(entry => entry.to_status)).toEqual(['in_progress'])
    await expect(rpc.invoke('ticket.transition', { key, to: 'done' })).rejects.toMatchObject({ data: { code: 'invalid_transition' } })
    expect(await read(key)).toEqual(held)
    expect((await rework(key, '补上空文件导出的提示。')).status).toBe('todo')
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
    const accepted = await rework(key, brief)
    expect(accepted.meta?.worker_rounds ?? 0).toBe(0)
    expect(accepted.history.at(-2)).toMatchObject({ actor: owner, reason: brief })
    await expect.poll(() => read(key), { timeout: 5000 }).toMatchObject({ status: 'todo' })
    expect((await read(key)).meta?.worker_rounds ?? 0).toBe(0)
  })

  it('ST-3 下层和无关 Bot 不能越权', async () => {
    const { key } = recordExecutionReview()
    const { key: story } = await tickets.operations['ticket.create']({ title: '导出报表', type: 'story', project: 'formats/json' })
    const before = await read(key)
    for (const actor of [`ticket-bot:${key}`, 'bot:reports-bot', 'bot:peer']) {
      await expect(rework(key, 'Change the export.', actor)).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
      await expect(rpc.invoke('ticket.deliver', { key }, { actor })).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
    }
    await expect(rework(story, 'Split it again.')).rejects.toMatchObject({ data: { code: 'invalid_transition' } })
    expect(await read(key)).toEqual(before)
  })

  it.each(['ticket.start', 'ticket.close', 'ticket.reopen'])('denies %s to the ticket Bot', async method => {
    const { key } = recordExecutionReview()
    await expect(rpc.invoke(method, { key }, { actor: 'ticket-bot' })).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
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
      const names = [...(spec.tools?.builtinTools ?? []), ...(spec.tools?.customTools?.map(t => t.name) ?? [])]
      expect(names.filter(name => name === 'pi_session' || name === 'agent_session' || name.includes('sync'))).toEqual([])
      await callTool(spec, 'load_tools', { groups: ['ticket_write'] })
      await callTool(spec, 'ticket_start', { key })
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
    const reply = async (action: (spec: AgentRunSpec) => Promise<void>) => {
      respond = async spec => {
        if (spec.meta.owner?.kind === 'ticket-bot') return ''
        await callTool(spec, 'load_tools', { groups: ['ticket_write'] })
        await action(spec)
        return '已处理。'
      }
      await post('处理这个 Story')
    }
    await reply(async spec => {
      await expect(callTool(spec, 'ticket_ac_mark', mark)).rejects.toThrow('进行中的 Story')
      TicketBoard.run(root, false, board => board.move(story.key, 'in_progress', 'local'))
      await expect(callTool(spec, 'ticket_ac_mark', mark)).rejects.toThrow(`未完成的关联任务：${task.key}`)
      await expect(callTool(spec, 'ticket_ac_mark', { ...mark, note: ' ' })).rejects.toThrow()
      await expect(callTool(spec, 'ticket_ac_mark', { ...mark, actor: 'local' })).rejects.toThrow('unknown argument')
      await expect(callTool(spec, 'ticket_ac_mark', { ...mark, key: foreign.key })).rejects.toThrow('does not exist')
      await expect(callTool(spec, 'ticket_close', { key: story.key })).rejects.toThrow(task.key)
    })
    for (const actor of ['bot:payments-bot', 'bot:peer', 'ticket-bot']) {
      await expect(rpc.invoke('ticket.ac.mark', mark, { actor })).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
    }
    expect(() => TicketBoard.run(root, false, board => board.markAc(story.key, 'ac1', 'passed', '核对', `story-bot:${story.key}`)))
      .toThrow(expect.objectContaining({ code: 'forbidden_actor' }))
    TicketBoard.run(root, false, board => { board.move(task.key, 'in_progress', 'local'); recordMerge(board, task.key) })
    await reply(async spec => {
      await callTool(spec, 'ticket_ac_mark', mark)
      expect((await get(story.key)).status).toBe('done')
      expect((await get(epic.key)).status).toBe('in_progress')
      await expect(callTool(spec, 'ticket_close', { key: epic.key })).rejects.toThrow('人类确认')
      await rpc.invoke('ticket.close', { key: epic.key })
      await callTool(spec, 'ticket_reopen', { key: epic.key })
    })
    const closed = await get(story.key)
    expect(closed.story_fields!.acceptance_criteria[0]).toMatchObject({ status: 'passed', checked_by: owner, note: mark.note })
    expect(closed).toMatchObject({ status: 'done', resolution: 'done' })
    expect(closed.history.at(-1)).toMatchObject({ actor: 'system', to_status: 'done', reason: '全部子单已完成且 AC 核验通过，自动关闭' })
    expect((await get(epic.key)).history.slice(-2)).toMatchObject([{ actor: 'local', to_status: 'done' }, { actor: owner, to_status: 'in_progress' }])
  })

  it('ST-2 只能向本项目执行单的讨论串发消息', async () => {
    const epic = await create({ type: 'epic' })
    const story = await create({ type: 'story', story_fields })
    const task = await create({ type: 'task' })
    const foreign = await create({ type: 'task', project: 'payments' })
    respond = async spec => {
      if (spec.meta.owner?.kind === 'ticket-bot') return ''
      const refusal = await callTool(spec, 'message', { to: `#${story.key}`, text: '补充合计' }).catch(error => String(error))
      expect(refusal).toContain(`${story.key} is a Story and has no ticket channel. Act on it with the ticket tools or discuss it in the project channel.`)
      // The targets on offer name execution tickets only.
      expect(refusal).toContain(`from #reports: "#reports", "#reports:<threadId>", "#${task.key}" (ticket channels of this project)`)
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
    respond = spec => { systems.set(channel.ownerBotId, spec.systemPrompt!); return '收到。' }
    await kernel.updatePermission({ id: 'reports-bot', permission: 'agent', enabled: true })
    await post('这个 Story 可以关闭吗？')
    const system = systems.get('reports-bot')!
    expect(system).toContain('You own every Epic and Story of this project.')
    for (const tool of ['ticket_show', 'ticket_changes', 'ticket_diff', 'ticket_attachments_list', 'ticket_attachments_view', 'ticket_chat_read', 'ticket_ac_mark']) {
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
    expect(spec.systemPrompt).toContain('「原：…」→「改：…」')
    expect(spec.systemPrompt).toContain('Only after the user agrees')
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
  respond = spec => spec.systemPrompt?.includes('"Coordinator" (owner)') ? '@Design Lead please continue' : '@owner please continue'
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

async function callTool(spec: AgentRunSpec, name: string, args: object, acceptsImages = false) {
  const response = await toolRequest(spec.env!.WRENYARD_BOT_TOOL_URL, { method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN },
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
  const launched = deferred<AgentRunSpec>(), releaseTool = deferred<void>()
  respond = spec => {
    if (!spec.prompt.startsWith('Channel ')) return privateTurn.promise
    launched.resolve(spec)
    return reply.promise
  }
  const { key: reviewTicketKey } = await tickets.operations['ticket.create']({ title: 'Review work' })
  // Pause the message write to inspect the real HTTP tool call before and after it commits.
  const postBotMessage = store.postBotMessage.bind(store)
  const paused = vi.spyOn(store, 'postBotMessage').mockImplementation(async (...args) => { await releaseTool.promise; return postBotMessage(...args) })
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
    const stream = (type: 'thinking.delta' | 'text.delta') => emit!({ type, runId: spec.meta.runId, attempt: 0, ts: Date.now(), delta: '' })
    stream('thinking.delta')
    await assertTypingOnly()
    stream('text.delta')
    await assertTypingOnly()
    const tool = callTool(spec, 'message', {
      text: 'Review complete',
      cards: [{ kind: 'diff', ticketKey: reviewTicketKey, commitCount: 0, summary: 'Review' }],
    })
    await expect.poll(() => paused.mock.calls.length).toBe(1)
    // Tool execution never leaks a phase or tool name.
    await assertTypingOnly()
    expect(JSON.stringify((await selected() as { activeRuns?: unknown }).activeRuns)).not.toContain('message')
    stream('text.delta')
    await assertTypingOnly()
    releaseTool.resolve()
    await tool
    await assertTypingOnly()
    stream('text.delta')
    await assertTypingOnly()
  } finally {
    privateTurn.resolve('Done'); releaseTool.resolve(); reply.resolve('Review complete')
    paused.mockRestore()
  }
  await idle()
  expect(await selected()).toMatchObject({ activeRuns: [], [inThread ? 'replies' : 'messages']: expect.arrayContaining([
    expect.objectContaining({ authorId: 'owner', text: 'Review complete', cards: [expect.objectContaining({ kind: 'diff', summary: 'Review' })] }),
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
    if (spec.meta.owner?.kind === 'bot-task') return taskDone.promise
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
    if (spec.meta.owner?.kind === 'ticket-bot') return ''
    const invoke = (name: string, args: object) => callTool(spec, name, args)
    expect(spec.systemPrompt).toContain('Registered projects:\n(none)')
    expect(spec.systemPrompt).toContain(TICKET_AUTHORING_PATH)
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
    for (const target of [key, other.key]) {
      await expect(invoke('ticket_close', { key: target, resolution: 'duplicate' })).rejects.toThrow('cannot change this ticket')
    }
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
    if (spec.meta.owner?.kind === 'ticket-bot') return ''
    const system = spec.systemPrompt
    expect(system).toContain(`Workspace root: ${root}`)
    expect(system).not.toContain('Consult the project owner before revising a spec.')
    // The index names the instruction without its file path; the body comes from the `instruction` tool.
    expect(system).toContain('## Instructions\nCall the `instruction` tool with the instruction name only when its description matches the current task.\n- documents (documents): documents')
    expect(system).not.toContain(join(root, 'instructions'))
    const instruction = async (name: string) => {
      const response = await toolRequest(spec.env!.WRENYARD_BOT_TOOL_URL!, { method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
        body: JSON.stringify({ id: crypto.randomUUID(), name: 'instruction', arguments: JSON.stringify({ name }) }) })
      return { status: response.status, text: await response.text() }
    }
    expect(await instruction('documents')).toEqual({ status: 200, text: 'Read project specs first.' })
    expect(await instruction('missing')).toMatchObject({ status: 400, text: expect.stringContaining('Unknown or unapproved instruction') })
    expect(system).toContain(`- ${project}: ${root}`)
    const invoke = (name: string, args: object) => callTool(spec, name, args)
    await invoke('load_tools', { groups: ['ticket_read', 'ticket_write', 'docs_read', 'docs_write'] })
    const { key } = await invoke('ticket_create', { title: 'Decide scope', status: 'backlog' })
    expect(await invoke('ticket_update', { key, title: 'Discuss scope' })).toMatchObject({ key, project: null, reporter: 'bot:owner' })
    expect(await invoke('ticket_list', {})).toMatchObject({ rows: [{ key }] })
    expect(await invoke('ticket_show', { key })).toMatchObject({ title: 'Discuss scope', sourceChannelId: channel.id })
    await expect(invoke('ticket_reopen', { key })).rejects.toThrow()
    expect(await invoke('ticket_attachments_list', { key })).toMatchObject({ key, attachments: [] })
    await invoke('project_list', {})
    await invoke('project_describe', { project })
    // Worktree pool and hierarchy spec, section 2.3: a pure group has no worktrees, so listing them fails with the shared message.
    await expect(invoke('project_worktree_list', { project })).rejects.toThrow('是纯分组或非 Git 项目，不支持 worktree')
    await expect(invoke('workspace_doc_create', { project, kind: 'spec', name: 'scope', content: '# Scope' })).rejects.toThrow()
    expect(await invoke('workspace_files_list', { kind: 'project' })).toEqual({ files: [`projects/${project}/${project}.fmproj`] })
    const guard = async (tool: 'read' | 'edit' | 'write', input: Record<string, unknown>) => {
      const response = await toolRequest(spec.env!.WRENYARD_BOT_TOOL_URL!, {
        method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
        body: JSON.stringify({ guard: tool, input }),
      })
      return await response.json() as { allowed: boolean; path?: string }
    }
    const specPath = 'docs/specs/2026-01-01/scope.md'
    const header = `---\nprojects: [${project}]\n---\n\n`
    expect(await guard('write', { path: specPath, content: `${header}# Scope` })).toEqual({ allowed: true, path: specPath })
    await mkdir(join(root, 'docs', 'specs', '2026-01-01'), { recursive: true })
    await writeFile(join(root, specPath), `${header}# Scope`)
    expect(await invoke('workspace_files_list', { kind: 'docs' })).toEqual({ files: [specPath] })
    expect(await guard('read', { path: specPath })).toEqual({ allowed: true, path: specPath })
    expect(await guard('edit', { path: specPath, oldText: '# Scope', newText: '# Revised scope' })).toEqual({ allowed: true, path: specPath })
    expect(await guard('edit', { path: specPath, oldText: `projects: [${project}]`, newText: 'projects: []' })).toMatchObject({ allowed: false })
    await expect(invoke('message', { text: 'Scope update', authorId: 'user' })).rejects.toThrow('unknown argument')
    await invoke('message', { text: key, cards: [{ kind: 'diff', ticketKey: key, commitCount: 0, summary: 'Discuss scope' }] })
    return key
  }
  const rootMessage = await post('Open a discussion')
  const [, answer] = await messages()
  expect((await store.listThread({ channelId: channel.id, threadRootId: rootMessage.id })).replies).toEqual([])
  // Nobody has spoken on the ticket: its thread holds system events only.
  const { messages: thread } = await (rpc.invoke('ticket.chat.list', { key: answer.text }) as Promise<TicketChatListResult>)
  expect(thread).toEqual([])
  expect(thread.every(message => message.authorKind === 'system')).toBe(true)
  expect(answer).toMatchObject({ authorId: 'owner', authorKind: 'bot', cards: [{ kind: 'diff', ticketKey: answer.text }] })
})

it('launches channel Bot turns with the unified two-hour timeout', async () => {
  const seen: number[] = []
  respond = spec => {
    if (spec.timeoutMs !== undefined) seen.push(spec.timeoutMs)
    return 'Acknowledged.'
  }
  await post('Run a long channel task')
  expect(seen).toEqual([DEFAULT_PI_SESSION_TIMEOUT_MS])
})
