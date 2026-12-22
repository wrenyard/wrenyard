// L3 half of channel-bot-routing.spec.ts: these tests start real child processes (git). The in-process cases stay in
// channel-bot-routing.spec.ts. docs/development.md describes the test tiers.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createDocumentAuthority } from '../lib/daemon/services/document-authority.mts'
import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketEventBus } from '../lib/core/ticket/event-bus.mts'
import type { ChannelRecord } from '@wrenyard/protocol/channel'
import { PiRuntimeService, type PiLaunchSpec, type PiRuntimeListener } from '../lib/daemon/execution/pi-runtime-service.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { WorkspaceDocService } from '../lib/daemon/services/workspace-doc-service.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { registerWorkspaceDocHandlers } from '../lib/server/handlers/workspace-doc.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

// Source: V2 channel and owner bot spec. Script only the nondeterministic Pi turn.
let root: string, rpc: RpcRouter, kernel: BotAgentKernel, channel: ChannelRecord, store: ChannelStore
let tickets: TicketRouterService, bridge: ChannelTicketBridge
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
  registerTicketHandlers(rpc, tickets, runtime, () => config, (...args) => kernel.deliverMessage(...args))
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

async function idle() {
  await expect.poll(() => kernel.busy || kernel.list().some(bot => bot.queued)).toBe(false)
  expect(kernel.list().map(bot => bot.error).filter(Boolean)).toEqual([])
}

it('SOB_1k posts the planner summary without waking the project owner until a follow-up', async () => {
  const projectDir = join(root, 'projects', 'reports')
  await mkdir(projectDir, { recursive: true })
  await writeFile(join(projectDir, 'reports.fmproj'), JSON.stringify({ name: 'reports', description: 'Reports project', hosts: { [hostname()]: root } }))
  await store.reconcileProjectChannels(['reports'])
  const destination = (await store.getChannelByRootProject('reports'))!
  expect(destination.ownerBotId).toBe('reports-bot')
  expect(await kernel.ensureProjectBot('reports')).toBe(true)
  expect(await kernel.ensureProjectBot('reports')).toBe(false)
  expect(kernel.runnable('reports-bot')).toBe(true)
  const story = await tickets.operations['ticket.create']({ type: 'story', title: '导出报表', project: 'reports', status: 'todo',
    description: '用户可以导出报表。\n\n验收标准：下载得到 CSV 文件。' })
  const turns: string[] = []
  respond = async spec => {
    turns.push(spec.prompt)
    if (spec.role === 'planner') {
      expect(spec.bot?.tools).toContain('intent_sync_plan')
      expect(spec.bot?.tools).not.toContain('intent_sync_start')
      expect(spec.prompt).toContain(story.key)
      await expect(callTool(spec, 'intent_sync_plan', { key: story.key, summary: '' })).rejects.toThrow()
      await callTool(spec, 'intent_sync_plan', { key: story.key, summary: '实现已与描述一致。' })
      return '已核查，无需补齐。'
    }
    return '收到，会调整。'
  }
  const started = await tickets.operations['ticket.transition']({ key: story.key, to: 'in_progress' })
  const sync = { sessionId: started.sessions?.find(session => session.kind === 'planner')?.sessionId, channelId: started.sync_thread?.channel_id, threadRootId: started.sync_thread?.thread_root_id }
  expect(sync).toMatchObject({ sessionId: expect.any(String), channelId: destination.id })
  await expect.poll(async () => (await tickets.operations['ticket.get']({ key: story.key })).comments.length).toBe(1)
  expect(turns).toHaveLength(1)
  const synced = await tickets.operations['ticket.get']({ key: story.key })
  expect(synced.status).toBe('in_progress')
  expect(synced.syncState).toBeUndefined()
  expect(synced.needsHumanDecision).toBeUndefined()
  await expect.poll(() => rpc.invoke('channel.thread.list', { channelId: destination.id, threadRootId: sync.threadRootId }))
    .toMatchObject({ replies: [{ authorKind: 'system', text: synced.comments[0].body }] })
  await tickets.operations['ticket.botReply']({ key: story.key, text: '合计行放在最上面' })
  await idle()
  expect(turns).toHaveLength(2)
  expect(turns[1]).toContain('合计行放在最上面')
}, 30_000)

async function callTool(spec: PiLaunchSpec, name: string, args: object, acceptsImages = false) {
  const response = await fetch(spec.env!.WRENYARD_BOT_TOOL_URL, { method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id: crypto.randomUUID(), name, arguments: JSON.stringify(args), acceptsImages }) })
  const body = await response.text()
  if (!response.ok) throw new Error(body)
  return JSON.parse(body)
}
