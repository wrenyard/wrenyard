// External connector contract: Bot-owned permissions, optional allowlist, context isolation and reliable delivery.
import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import type { AgentPermissionsListResult } from '@wrenyard/protocol/agent'
import type { ChannelListResult, ChannelMessageListResult } from '@wrenyard/protocol/channel'
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, type TestContext, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { loadConnectorsConfig, writeConnectorsConfig } from '../lib/daemon/services/bot-agents/connectors/config.mts'
import { createConnectorManager, type ConnectorManager } from '../lib/daemon/services/bot-agents/connectors/manager.mts'
import { EXTERNAL_REPLY_EXPIRY_MS, UNAUTHORIZED_EXTERNAL_REPLY, type ConnectorMember } from '../lib/daemon/services/bot-agents/connectors/types.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { createDocumentAuthority } from '../lib/daemon/services/document-authority.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { WorkspaceDocService } from '../lib/daemon/services/workspace-doc-service.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { registerWorkspaceDocHandlers } from '../lib/server/handlers/workspace-doc.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

const SECRET_CREDENTIAL = 'ext-secret-token-never-expose-9876'
const ipc = { transport: 'ipc' }
const alice = { id: 'ext-alice', displayName: 'Alice' }
const bob = { id: 'ext-bob', displayName: 'Bob' }

interface Harness {
  root: string
  workspaceRoot: string
  configDir: string
  connectorsPath: string
  connectorsStatePath: string
  rpc: RpcRouter
  channels: ChannelStore
  kernel: BotAgentKernel
  connectors: ConnectorManager
  tickets: TicketRouterService
  launches: AgentRunSpec[]
  logs: string[]
  nowMs: { value: number }
  setTurnHandler: (handler: (spec: AgentRunSpec) => Promise<string | void>) => void
  failNextWake: () => void
  restart: () => Promise<void>
  idle: () => Promise<void>
}

async function createHarness({ onTestFinished, signal }: TestContext): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'external-connector-'))
  const workspaceRoot = join(root, 'workspace')
  const configDir = join(root, 'config')
  const stateRoot = join(root, 'state')
  const workspaceBotsDir = join(workspaceRoot, 'bots')
  const connectorsPath = join(configDir, 'connectors.json')

  await mkdir(workspaceBotsDir, { recursive: true })
  await mkdir(configDir, { recursive: true })
  await mkdir(join(workspaceRoot, 'projects', 'visible-proj'), { recursive: true })
  await mkdir(join(workspaceRoot, 'projects', 'hidden-proj'), { recursive: true })
  await writeFile(join(workspaceRoot, 'projects', 'visible-proj', 'visible-proj.wyproj'),
    JSON.stringify({ name: 'visible-proj', displayName: '可见项目', description: 'Public demo project', hosts: { [hostname()]: join(root, 'checkouts', 'visible-proj') } }))
  await writeFile(join(workspaceRoot, 'projects', 'hidden-proj', 'hidden-proj.wyproj'),
    JSON.stringify({ name: 'hidden-proj', displayName: '内部项目', description: 'Internal secret project', hosts: { [hostname()]: join(root, 'checkouts', 'hidden-proj') } }))

  // An independent Bot with every permission enabled, and the named Bot `chief`.
  const helperDir = join(workspaceBotsDir, 'helper')
  await createBotDirectory(helperDir, { name: '需求助手', body: '你是热情清晰的需求助手。' }, true, {
    agent: true, message: true,
  })
  await createBotDirectory(join(workspaceBotsDir, 'chief'), { name: '工坊主管', body: '你是工坊主管。' }, false)

  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspaceRoot }, envName: 'Fixture' }, { configDir })
  const runtime = new AgentExecutor({ readConfig })
  const launches: AgentRunSpec[] = []
  const logs: string[] = []
  const nowMs = { value: Date.parse('2026-12-12T10:00:00.000Z') }
  let turnHandler: (spec: AgentRunSpec) => Promise<string | void> = async spec => `收到：${spec.prompt.slice(-30)}`

  vi.spyOn(runtime, 'run').mockImplementation(async (spec, launchOptions) => {
    launches.push(spec)
    const answer = (await turnHandler(spec)) ?? '已收到你的消息。'
    launchOptions?.onEvent?.({
      type: 'turn.finished',
      runId: spec.meta.runId,
      attempt: 0,
      ts: Date.now(),
      finalText: answer,
    })
    return {
      runId: spec.meta.runId,
      pid: 0,
      model: 'fixture/bot',
      subscribe: () => () => {},
      cancel: async () => {},
      result: Promise.resolve({ status: 'completed' as const, finalText: answer, exitCode: 0, model: 'fixture/bot', reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false }),
    }
  })

  const channels = new ChannelStore({ workspaceRoot, stateRoot, now: () => new Date(nowMs.value) })
  const rpc = new RpcRouter()
  const persistence = createJsonlPersistence({ workspaceRoot, stateRoot })
  const docs = new WorkspaceDocService(workspaceRoot, createDocumentAuthority({ workspaceRoot, stateRoot, persistence }))
  const bridge = new ChannelTicketBridge(workspaceRoot, channels, error => { throw error })
  const tickets = new TicketRouterService(workspaceRoot, readConfig, await fixedBudget(), runtime, bridge)
  let wakeFailuresRemaining = 0
  async function startAgents(): Promise<{ kernel: BotAgentKernel; connectors: ConnectorManager }> {
    const kernel = createBotAgentKernel({
      workspaceRoot,
      workspaceBotsDir,
      deviceBotsDir: join(configDir, 'bots'),
      stateDir: join(stateRoot, 'bots'),
      piRuntime: runtime,
      readConfig,
      rpc,
      channels,
      now: () => nowMs.value,
      log: (level, message) => { logs.push(`[${level}] ${message}`) },
    })
    const connectors = createConnectorManager({
      configPath: connectorsPath,
      stateDir: join(stateRoot, 'connectors'),
      allowMock: true,
      channels,
      wakeExternal: async request => {
        if (wakeFailuresRemaining > 0) {
          wakeFailuresRemaining -= 1
          throw new Error('simulated wake acceptance failure')
        }
        return kernel.wakeExternal(request)
      },
      now: () => nowMs.value,
      log: (level, message) => { logs.push(`[${level}] ${message}`) },
    })
    kernel.attachConnectors(connectors)
    registerAgentHandlers(rpc, { kernel })
    registerChannelHandlers(rpc, channels, bridge, kernel.channelActivity)
    await kernel.ensureProjectBot('visible-proj')
    await kernel.start()
    return { kernel, connectors }
  }
  registerProjectHandlers(rpc, { workspaceRoot })
  registerTicketHandlers(rpc, tickets, runtime, readConfig)
  registerWorkspaceDocHandlers(rpc, docs)
  await writeConnectorsConfig(connectorsPath, [{
    id: 'mock-main',
    platform: 'mock',
    botId: 'helper',
    members: [alice, bob],
    credentials: { botId: 'mock-bot-1', secret: SECRET_CREDENTIAL },
    enabled: true,
  }])

  const started = await startAgents()

  const harness: Harness = {
    root,
    workspaceRoot,
    configDir,
    connectorsPath,
    connectorsStatePath: join(stateRoot, 'connectors', 'state.json'),
    rpc,
    channels,
    kernel: started.kernel,
    connectors: started.connectors,
    tickets,
    launches,
    logs,
    nowMs,
    setTurnHandler: handler => { turnHandler = handler },
    failNextWake: () => { wakeFailuresRemaining = 1 },
    restart: async () => {
      await harness.connectors.stop()
      await harness.kernel.stop()
      const next = await startAgents()
      harness.kernel = next.kernel
      harness.connectors = next.connectors
    },
    idle: async () => {
      // Let tool calls and file I/O finish within the test deadline.
      while (harness.kernel.busy || harness.kernel.list().some(bot => bot.queued > 0)) {
        await setImmediate(undefined, { signal })
      }
    },
  }

  onTestFinished(async () => {
    await harness.connectors.stop()
    await harness.kernel.stop()
    await tickets.stop()
    await rm(root, { recursive: true, force: true })
  })

  return harness
}

async function callBotTool(spec: AgentRunSpec, id: string, name: string, args: Record<string, unknown>) {
  return fetch(spec.env!.WRENYARD_BOT_TOOL_URL!, {
    method: 'POST',
    headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
    body: JSON.stringify({ id, name, arguments: JSON.stringify(args) }),
  })
}

/** Replace the harness's one connector; omitted fields keep the loaded `mock-main` defaults. */
async function setConnector(harness: Harness, change: { botId?: string; members?: ConnectorMember[] }) {
  await writeConnectorsConfig(harness.connectorsPath, [{
    id: 'mock-main',
    platform: 'mock',
    botId: 'helper',
    members: [alice, bob],
    credentials: { botId: 'mock-bot-1', secret: SECRET_CREDENTIAL },
    enabled: true,
    ...change,
  }])
  await harness.connectors.reload()
}

/** The task launches of the Bot background service, as the turn handler tells them from Bot turns. */
const isTaskLaunch = (spec: AgentRunSpec) => spec.meta.owner?.kind === 'bot-task'
const isTaskResult = (spec: AgentRunSpec) => spec.prompt.includes('[wake:agent-task ')
const specTools = (spec: AgentRunSpec) => [...(spec.tools?.builtinTools ?? []), ...(spec.tools?.customTools?.map(t => t.name) ?? [])]

/** The external conversation of one chat, and the `[authorId, authorName]` pairs of its ledger. */
async function externalFeed(harness: Harness, chatType: 'dm' | 'group', chatId?: string) {
  const externalChannels = await harness.channels.listExternalChannels()
  const channel = externalChannels.find(item => item.external?.chatType === chatType && (chatId === undefined || item.external.chatId === chatId))!
  const feed = await harness.rpc.invoke('channel.message.list', { channelId: channel.id }) as ChannelMessageListResult
  return { channel, texts: feed.messages.map(message => message.text), authors: feed.messages.map(message => [message.authorId, message.authorName]) }
}

describe('external connector contract', () => {
  let harness: Harness

  beforeEach(async context => {
    harness = await createHarness(context)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('ST-1: loads entries of the earlier model whatever their retired access keys hold, binds project Bots, and disallows mock outside isolated environments', async () => {
    if (process.platform !== 'win32') {
      const info = await lstat(harness.connectorsPath)
      expect(info.mode & 0o777).toBe(0o600)
      await chmod(harness.connectorsPath, 0o644)
      await loadConnectorsConfig(harness.connectorsPath, { allowMock: true })
      expect((await lstat(harness.connectorsPath)).mode & 0o777).toBe(0o600)
    }

    const prodLoad = await loadConnectorsConfig(harness.connectorsPath, { allowMock: false })
    expect(prodLoad.entries[0]!.enabled).toBe(false)
    expect(prodLoad.entries[0]!.error).toContain('mock')

    // `access` and `visibleProjects` of the earlier model are ignored whatever they hold: a project Bot, an empty
    // allowlist and an unknown tier value all load exactly like an entry without them.
    const legacyPath = join(harness.configDir, 'legacy.json')
    await writeFile(legacyPath, JSON.stringify({ version: 1, connectors: [
      { id: 'legacy-discuss', platform: 'mock', botId: 'helper', access: 'discuss_only', visibleProjects: ['visible-proj'], members: [alice], credentials: {}, enabled: true },
      { id: 'legacy-file', platform: 'mock', botId: 'helper', access: 'file_tickets', visibleProjects: [], members: [], credentials: {}, enabled: true },
      { id: 'legacy-inherited', platform: 'mock', botId: 'visible-proj-bot', access: 'full_access', visibleProjects: ['hidden-proj'], members: [], credentials: {}, enabled: true },
      { id: 'legacy-unknown', platform: 'mock', botId: 'chief', access: 'whatever', visibleProjects: 'not a list', credentials: { secret: SECRET_CREDENTIAL }, enabled: true },
    ] }))
    const legacy = await loadConnectorsConfig(legacyPath, { allowMock: true })
    expect(legacy.errors).toEqual([])
    expect(legacy.entries.map(entry => [entry.id, entry.enabled, entry.error])).toEqual([
      ['legacy-discuss', true, undefined], ['legacy-file', true, undefined], ['legacy-inherited', true, undefined], ['legacy-unknown', true, undefined],
    ])
    for (const entry of legacy.entries) {
      expect(entry).not.toHaveProperty('access')
      expect(entry).not.toHaveProperty('visibleProjects')
    }
    expect(legacy.entries.at(-1)!.members).toEqual([])

    // An unknown key is still an error, and the message never carries a credential.
    await writeFile(legacyPath, JSON.stringify({ version: 1, connectors: [
      { id: 'legacy-typo', platform: 'mock', botId: 'helper', acess: 'full_access', credentials: { secret: SECRET_CREDENTIAL }, enabled: true },
    ] }))
    const typo = await loadConnectorsConfig(legacyPath, { allowMock: true })
    expect(typo.entries[0]!.error).toBe('unknown field: acess')
    expect(typo.entries[0]!.enabled).toBe(false)
    expect(typo.errors.join('\n')).not.toContain(SECRET_CREDENTIAL)

    // Live: the connector bound to the project Bot starts and is reported on the project channel's entry.
    await setConnector(harness, { botId: 'visible-proj-bot', members: [] })
    expect(harness.connectors.getMock('mock-main')?.status()).toEqual({ status: 'connected' })
    const connected = await harness.rpc.invoke('agent.permissions.list', {}, ipc) as AgentPermissionsListResult
    const project = connected.bots.find(item => item.bot.id === 'visible-proj-bot')!
    expect(project.project).toBe('visible-proj')
    expect(project.connectors).toEqual([expect.objectContaining({ id: 'mock-main', platform: 'mock', status: 'connected' })])
    expect(project.connectors![0]).not.toHaveProperty('access')
    expect(connected.bots.find(item => item.bot.id === 'helper')!.connectors).toBeUndefined()
    expect(JSON.stringify(connected)).not.toContain(SECRET_CREDENTIAL)
    expect(harness.logs.filter(line => line.includes('external connector config'))).toEqual([])
  })

  it('ST-2: an empty allowlist lets every sender wake the bound Bot, named by the platform display name or else the platform user id', async () => {
    await setConnector(harness, { botId: 'chief', members: [] })
    const mock = harness.connectors.getMock('mock-main')!
    const origins: string[] = []
    harness.setTurnHandler(async spec => {
      origins.push(spec.systemPrompt?.split('\n\n').at(-1) ?? '')
      return '主管已收到。'
    })
    await mock.emitMessage({ messageId: 'open-1', chatType: 'dm', chatId: 'dm-carol', senderId: 'ext-carol', senderName: 'Carol Chen', text: '主管好' })
    await mock.emitMessage({ messageId: 'open-2', chatType: 'dm', chatId: 'dm-dave', senderId: 'ext-dave', senderName: '  ', text: '没有显示名的发信人' })
    await harness.idle()

    expect(harness.launches).toHaveLength(2)
    expect(mock.sent.map(item => [item.chatId, item.text])).toEqual([['dm-carol', '主管已收到。'], ['dm-dave', '主管已收到。']])
    expect(origins).toEqual([
      'This conversation comes from "Carol Chen" on mock, and your reply is sent back there.',
      'This conversation comes from "ext-dave" on mock, and your reply is sent back there.',
    ])
    expect((await externalFeed(harness, 'dm', 'dm-carol')).authors).toEqual([['ext:ext-carol', 'Carol Chen'], ['chief', undefined]])
    expect((await externalFeed(harness, 'dm', 'dm-dave')).authors).toEqual([['ext:ext-dave', 'ext-dave'], ['chief', undefined]])
    const listed = await harness.rpc.invoke('agent.permissions.list', {}, ipc) as AgentPermissionsListResult
    const chief = listed.bots.find(item => item.bot.id === 'chief')!.connectors![0]!
    expect(chief).toMatchObject({ id: 'mock-main', status: 'connected' })
    expect(chief).not.toHaveProperty('lastRejectedMemberId')
    expect(mock.sent.some(item => item.text === UNAUTHORIZED_EXTERNAL_REPLY)).toBe(false)
  })

  it('ST-3: blocks non-members without invoking model, deduplicates messages, replays after reconnect once, and marks 24h expired replies', async () => {
    const mock = harness.connectors.getMock('mock-main')!
    harness.setTurnHandler(async () => '这是机器人回复')

    // 1) Non-member gets one fixed notice per day, never writes to ledger, never invokes model.
    await mock.emitMessage({ messageId: 'unauth-1', chatType: 'dm', chatId: 'dm-stranger', senderId: 'stranger-42', senderName: 'Mallory', text: '你好' })
    await mock.emitMessage({ messageId: 'unauth-2', chatType: 'dm', chatId: 'dm-stranger', senderId: 'stranger-42', text: '再问一次' })
    expect(harness.launches).toHaveLength(0)
    expect(mock.sent).toHaveLength(1)
    expect(mock.sent[0]!.text).toBe(UNAUTHORIZED_EXTERNAL_REPLY)
    expect(await harness.rpc.invoke('channel.list', {}) as ChannelListResult).not.toHaveProperty('externalChannels')

    const permList = await harness.rpc.invoke('agent.permissions.list', {}, ipc) as AgentPermissionsListResult
    const helperPerm = permList.bots.find(entry => entry.bot.id === 'helper')!
    expect(helperPerm.connectors).toEqual([expect.objectContaining({
      id: 'mock-main',
      platform: 'mock',
      status: 'connected',
      lastRejectedMemberId: 'stranger-42',
    })])
    expect(JSON.stringify(permList)).not.toContain(SECRET_CREDENTIAL)

    // 2) Duplicate messageId delivered twice (concurrently + again sequentially) is processed and replied once.
    const dupMessage = { messageId: 'dup-msg-1', chatType: 'dm' as const, chatId: 'dm-alice', senderId: 'ext-alice', text: '重复投递测试' }
    await Promise.all([mock.emitMessage(dupMessage), mock.emitMessage(dupMessage)])
    await harness.idle()
    await mock.emitMessage(dupMessage)
    await harness.idle()
    expect(harness.launches).toHaveLength(1)
    const sentReplies = mock.sent.filter(item => item.chatId === 'dm-alice')
    expect(sentReplies).toHaveLength(1)
    expect(sentReplies[0]!.text).toBe('这是机器人回复')

    // 3) Reply generated while disconnected is buffered in persistent outbox and sent once upon reconnect.
    harness.setTurnHandler(async () => {
      mock.disconnect(`网络断开 secret=${SECRET_CREDENTIAL}`)
      return '断线期间生成的回复'
    })
    await mock.emitMessage({ messageId: 'offline-msg-1', chatType: 'dm', chatId: 'dm-alice', senderId: 'ext-alice', text: '断线测试' })
    await harness.idle()

    // Credential inside disconnect reason is scrubbed from status & logs.
    const disconnectedList = await harness.rpc.invoke('agent.permissions.list', {}, ipc) as AgentPermissionsListResult
    const connStatus = disconnectedList.bots.find(entry => entry.bot.id === 'helper')!.connectors![0]!
    expect(connStatus.status).toBe('disconnected')
    expect(connStatus.reason).toContain('网络断开')
    expect(connStatus.reason).not.toContain(SECRET_CREDENTIAL)
    expect(harness.logs.join('\n')).not.toContain(SECRET_CREDENTIAL)

    // Still not sent while disconnected, but already stored in ledger.
    expect(mock.sent.filter(item => item.text === '断线期间生成的回复')).toHaveLength(0)
    const dmChannel = (await harness.channels.listExternalChannels())[0]!
    const feedBeforeReconnect = await harness.rpc.invoke('channel.message.list', { channelId: dmChannel.id }) as ChannelMessageListResult
    expect(feedBeforeReconnect.messages.some(msg => msg.text === '断线期间生成的回复')).toBe(true)

    // Reconnect replays the buffered reply exactly once.
    mock.reconnect()
    await expect.poll(() => mock.sent.filter(item => item.text === '断线期间生成的回复').length).toBe(1)
    mock.disconnect('短暂重连测试')
    mock.reconnect()
    await harness.connectors.flushOutbox('mock-main')
    expect(mock.sent.filter(item => item.text === '断线期间生成的回复')).toHaveLength(1)

    // 4) Reply undelivered for 24h expires and is marked in the conversation ledger.
    harness.setTurnHandler(async () => {
      mock.disconnect('长时断线')
      return '即将过期的回复'
    })
    await mock.emitMessage({ messageId: 'expire-msg-1', chatType: 'dm', chatId: 'dm-alice', senderId: 'ext-alice', text: '超时测试' })
    await harness.idle()
    expect(mock.sent.filter(item => item.text === '即将过期的回复')).toHaveLength(0)

    harness.nowMs.value += EXTERNAL_REPLY_EXPIRY_MS + 1000
    await harness.connectors.flushOutbox('mock-main')
    mock.reconnect()
    await harness.connectors.flushOutbox('mock-main')
    expect(mock.sent.filter(item => item.text === '即将过期的回复')).toHaveLength(0)

    const feedAfterExpiry = await harness.rpc.invoke('channel.message.list', { channelId: dmChannel.id }) as ChannelMessageListResult
    const expiredReply = feedAfterExpiry.messages.find(msg => msg.text === '即将过期的回复')
    expect(expiredReply?.deliveryError).toContain('24 小时')
  })

  it('ST-4: builds the short-term context of an external conversation from its own ledger only', async () => {
    await harness.kernel.updatePermission({ id: 'helper', permission: 'message', enabled: false })
    const internalChannel = await harness.channels.createChannel({ name: 'internal-ops', ownerBotId: 'helper' })
    await harness.channels.postMessage({ channelId: internalChannel.id, authorId: 'user', authorKind: 'user', text: 'SECRET_INTERNAL_CHANNEL_MSG' })
    await harness.idle()
    harness.kernel.wake('helper', 'SECRET_PRIVATE_DM_MSG')
    await harness.idle()

    const prompts: string[] = []
    harness.setTurnHandler(async spec => {
      expect(specTools(spec)).not.toContain('message')
      prompts.push(spec.prompt)
      return `回复 ${prompts.length}`
    })
    const mock = harness.connectors.getMock('mock-main')!
    await mock.emitMessage({ messageId: 'iso-group-1', chatType: 'group', chatId: 'grp-product', chatTitle: '需求讨论群', senderId: 'ext-bob', text: 'OTHER_EXTERNAL_GROUP_MSG' })
    await harness.idle()
    await mock.emitMessage({ messageId: 'iso-dm-1', chatType: 'dm', chatId: 'dm-alice', senderId: 'ext-alice', text: 'EXTERNAL_DM_FIRST_MSG' })
    await harness.idle()
    await mock.emitMessage({ messageId: 'iso-dm-2', chatType: 'dm', chatId: 'dm-alice', senderId: 'ext-alice', text: 'EXTERNAL_DM_SECOND_MSG' })
    await harness.idle()

    // Each turn reads one external conversation: the group its own, the DM its own earlier turns.
    const [groupPrompt, dmFirst, dmSecond] = prompts
    expect(groupPrompt).toContain('External group conversation on mock.')
    expect(groupPrompt).toContain('OTHER_EXTERNAL_GROUP_MSG')
    expect(dmFirst).toContain('External direct conversation on mock.')
    expect(dmFirst).toContain('Current message: [wake:user] EXTERNAL_DM_FIRST_MSG')
    expect(dmSecond).toContain('"text":"EXTERNAL_DM_FIRST_MSG"')
    expect(dmSecond).toContain('"text":"回复 2"')
    expect(dmSecond).toContain('Current message: [wake:user] EXTERNAL_DM_SECOND_MSG')
    for (const prompt of prompts) {
      expect(prompt).not.toContain('SECRET_INTERNAL_CHANNEL_MSG')
      expect(prompt).not.toContain('SECRET_PRIVATE_DM_MSG')
    }
    expect(dmFirst).not.toContain('OTHER_EXTERNAL_GROUP_MSG')
    expect(dmSecond).not.toContain('OTHER_EXTERNAL_GROUP_MSG')
    expect(groupPrompt).not.toContain('EXTERNAL_DM_FIRST_MSG')

    // External DM and group keep separate, complete ledgers, but neither the list nor unread set exposes them.
    const group = await externalFeed(harness, 'group')
    const dm = await externalFeed(harness, 'dm')
    expect(group.texts).toEqual(['OTHER_EXTERNAL_GROUP_MSG', '回复 1'])
    expect(dm.texts).toEqual(['EXTERNAL_DM_FIRST_MSG', '回复 2', 'EXTERNAL_DM_SECOND_MSG', '回复 3'])
    const listed = await harness.rpc.invoke('channel.list', {}) as ChannelListResult
    expect(listed.channels.some(channel => channel.external)).toBe(false)
    expect(listed).not.toHaveProperty('externalChannels')
    expect(listed.unreadChannelIds ?? []).not.toContain(group.channel.id)
    expect(listed.unreadChannelIds ?? []).not.toContain(dm.channel.id)
    await expect(harness.rpc.invoke('channel.message.post', {
      channelId: dm.channel.id, authorId: 'user', authorKind: 'user', text: 'web write attempt',
    })).rejects.toThrow('read-only')
  })

  it('ST-5: gives an external conversation the Bot’s own tools, rules, skills and memory, plus one origin sentence, re-checking its permissions per call', async () => {
    const helperDir = join(harness.workspaceRoot, 'bots', 'helper')
    await writeFile(join(helperDir, 'AGENTS.md'), 'OWN_BOT_RULES')
    await writeFile(join(helperDir, 'MEMORY.md'), '- [style](memory/style.md) — OWN_MEMORY_INDEX\n')
    await writeFile(join(helperDir, 'memory', 'style.md'), '---\ndescription: Style\ntype: feedback\n---\n\nOWN_MEMORY_BODY\n')
    await writeFile(join(harness.workspaceRoot, 'AGENTS.md'), 'OWN_WORKSPACE_RULES')
    await writeFile(join(harness.workspaceRoot, 'MEMORY.md'), 'OWN_WORKSPACE_MEMORY_INDEX')
    await mkdir(join(harness.workspaceRoot, 'instructions'), { recursive: true })
    await writeFile(join(harness.workspaceRoot, 'instructions', 'brief.md'), '---\ndescription: How to write a brief\n---\n# Brief\nOWN_SKILL_BODY\n')
    await mkdir(join(harness.workspaceRoot, 'projects', 'visible-proj', 'instructions'), { recursive: true })
    await writeFile(join(harness.workspaceRoot, 'projects', 'visible-proj', 'instructions', 'visible.md'), '---\ndescription: Visible project skill\n---\n# Visible\nPROJECT_SKILL_BODY\n')
    await harness.restart()

    let dmSystem = ''
    let dmTools: readonly string[] = []
    let observed!: {
      system: string
      tools: readonly string[]
      prompt: string
      cwd: string
      loads: Record<string, number>
      instruction: string
      memoryRead: string
      create: { status: number; key?: string }
      doc: { status: number; allowed?: boolean; path?: string }
      retiredDoc: number
      memorySave: number
      task: { status: number; taskId?: string }
      createAfterRevoke: string
    }
    harness.setTurnHandler(async spec => {
      if (isTaskLaunch(spec)) return 'Retry ceiling is 3 in settings.ts:12.'
      if (isTaskResult(spec)) return '调研结论已返回。'
      if (!spec.prompt.startsWith('External ')) {
        dmSystem = spec.systemPrompt ?? ''
        dmTools = specTools(spec)
        return '私信参考回复'
      }
      const loads: Record<string, number> = {}
      for (const group of ['ticket_read', 'ticket_write', 'docs_read', 'docs_write', 'agent', 'memory', 'routine', 'history']) {
        loads[group] = (await callBotTool(spec, `load-${group}`, 'load_tools', { groups: [group] })).status
      }
      const instruction = await callBotTool(spec, 'instr', 'instruction', { name: 'brief' })
      const memoryRead = await callBotTool(spec, 'mem-read', 'memory', { op: 'read', name: 'style' })
      const create = await callBotTool(spec, 'create', 'ticket_create', { project: 'visible-proj', title: 'External ticket', type: 'task' })
      const retiredDoc = await callBotTool(spec, 'doc-retired', 'workspace_doc_create', { project: 'visible-proj', kind: 'spec', name: 'external-spec', content: '# Spec' })
      const docGuard = await fetch(spec.env!.WRENYARD_BOT_TOOL_URL!, {
        method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
        body: JSON.stringify({ guard: 'write', input: { path: 'docs/specs/2026-01-01/external-spec.md', content: '---\nprojects: [visible-proj]\n---\n# Spec\nWritten from the external conversation.' } }),
      })
      const memorySave = await callBotTool(spec, 'mem-save', 'memory', { op: 'save', name: 'external-note', description: 'Saved from the external conversation', type: 'project', content: 'OWN_MEMORY_WRITE' })
      const task = await callBotTool(spec, 'agent', 'agent', { op: 'start', task: 'Check the export settings' })
      // The Bot's project scope is read again on every call.
      await harness.rpc.invoke('agent.permissions.update', { id: 'helper', projects: [] }, ipc)
      const createAfterRevoke = await callBotTool(spec, 'create-2', 'ticket_create', { project: 'visible-proj', title: 'Blocked after revoke', type: 'task' })
      const docGuardBody = await docGuard.json() as { allowed: boolean; path?: string }
      observed = {
        system: spec.systemPrompt ?? '',
        tools: specTools(spec),
        prompt: spec.prompt,
        cwd: spec.cwd,
        loads,
        instruction: await instruction.text(),
        memoryRead: await memoryRead.text(),
        create: { status: create.status, ...(create.status === 200 ? { key: (JSON.parse(await create.text()) as { key: string }).key } : {}) },
        doc: { status: docGuard.status, allowed: docGuardBody.allowed, path: docGuardBody.path },
        retiredDoc: retiredDoc.status,
        memorySave: memorySave.status,
        task: { status: task.status, ...(task.status === 200 ? { taskId: (JSON.parse(await task.text()) as { taskId: string }).taskId } : {}) },
        createAfterRevoke: await createAfterRevoke.text(),
      }
      return '已建单、写文档、写记忆并派出任务。'
    })

    // The Bot's own DM is the reference for what the external conversation receives.
    harness.kernel.wake('helper', 'DM_REFERENCE_MSG')
    await harness.idle()
    const mock = harness.connectors.getMock('mock-main')!
    await mock.emitMessage({ messageId: 'own-1', chatType: 'dm', chatId: 'dm-alice', senderId: 'ext-alice', text: '帮我建单、写文档、记一条记忆，并去查一下导出配置' })
    await harness.idle()

    // External turns share the exact unified tool surface (no retired reply_files/reply_tickets/channel_post_card/ask_question or workspace_doc_*).
    expect(observed.tools).toEqual(dmTools)
    expect(dmTools).toContain('evidence_view')
    expect(observed.tools).toEqual(expect.arrayContaining(['message', 'instruction', 'load_tools', 'ticket_create', 'ticket_update', 'workspace_files_list',
      'read', 'edit', 'write', 'memory', 'routine', 'agent', 'workspace_vcs_commit']))
    for (const retired of ['reply_files', 'reply_tickets', 'channel_post_card', 'ask_question', 'workspace_doc_list', 'workspace_doc_read', 'workspace_doc_create', 'workspace_doc_update']) {
      expect(observed.tools).not.toContain(retired)
      expect(observed.system).not.toContain(retired)
    }
    for (const [group, status] of Object.entries(observed.loads)) expect(status, group).toBe(200)
    expect(observed.cwd).toBe(harness.workspaceRoot)

    // System prompt: every section of the DM prompt, the image hint, and one sentence about the platform; nothing about tiers.
    const parts = (system: string) => system.split('\n\n')
    const directory = (system: string) => parts(system).find(part => part.startsWith('Available tool groups'))!
    const historyGroup = '- history: View uploaded images from the current channel conversation.'
    expect(directory(dmSystem)).toContain(historyGroup)
    expect(directory(observed.system)).toBe(directory(dmSystem))
    const expected = parts(dmSystem)
    expected.splice(expected.length - 2, 0, 'Use ticket_attachments_view for ticket media and evidence_view for channel attachments. Channel attachments remain limited to this conversation and topic.')
    expected.push('This conversation comes from "Alice" on mock, and your reply is sent back there.')
    expect(observed.system).toBe(expected.join('\n\n'))
    for (const section of [
      'You are the Wrenyard bot "需求助手" (helper).',
      '你是热情清晰的需求助手。',
      '## AGENTS.md\nOWN_BOT_RULES',
      '## memories\n- [style](memory/style.md) — OWN_MEMORY_INDEX',
      'Workspace root:',
      '- brief (Brief): How to write a brief',
      'This is a private bot conversation.',
    ]) {
      expect(observed.system, section).toContain(section)
    }
    for (const privateText of ['Workspace memory index', 'OWN_WORKSPACE_MEMORY_INDEX']) {
      expect(dmSystem).not.toContain(privateText)
      expect(observed.system).not.toContain(privateText)
      expect(observed.prompt).not.toContain(privateText)
    }
    for (const retired of ['Effective external access', 'Visible projects', 'allowlisted member', 'untrusted', 'PROJECT_SKILL_BODY', 'OWN_MEMORY_BODY']) {
      expect(observed.system, retired).not.toContain(retired)
      expect(observed.prompt, retired).not.toContain(retired)
    }
    expect(observed.prompt).toContain('External direct conversation on mock.')
    expect(observed.prompt).toContain('Current message: [wake:user] 帮我建单、写文档、记一条记忆，并去查一下导出配置')

    // Rules, skills and memory are reached through the same tools as in the DM.
    expect(observed.instruction).toBe('# Brief\nOWN_SKILL_BODY\n')
    expect(observed.memoryRead).toContain('OWN_MEMORY_BODY')

    // Writes land with the Bot's own authority: ticket, document, memory and a background task.
    expect(observed.create.status).toBe(200)
    expect(observed.retiredDoc).toBe(400)
    expect(observed.doc).toEqual({ status: 200, allowed: true, path: 'docs/specs/2026-01-01/external-spec.md' })
    expect(observed.memorySave).toBe(200)
    expect(observed.task.status).toBe(200)
    expect(observed.task.taskId).toMatch(/^task-/)
    const created = await harness.rpc.invoke('ticket.get', { key: observed.create.key }) as { project: string; status: string; sourceChannelId?: string; reporter?: string }
    expect(created).toMatchObject({ project: 'visible-proj', status: 'todo', reporter: 'bot:helper' })
    expect(created.sourceChannelId).toBeUndefined()
    expect(await readFile(join(helperDir, 'memory', 'external-note.md'), 'utf8')).toContain('OWN_MEMORY_WRITE')
    expect(await readFile(join(helperDir, 'MEMORY.md'), 'utf8')).toContain('external-note')

    expect(observed.createAfterRevoke).toBe("Project 'visible-proj' is not registered")
    expect(await harness.rpc.invoke('ticket.list', {})).toHaveLength(1)
    const state = JSON.parse(await readFile(join(harness.root, 'state', 'bots', 'kernel.json'), 'utf8')) as { tasks: Record<string, { task: string }> }
    expect(Object.values(state.tasks).map(task => task.task)).toEqual(['Check the export settings'])

    // The reply reached the platform, addressed to the message that started the turn; the task result
    // still returns to this conversation.
    expect(mock.sent).toEqual([
      expect.objectContaining({ chatId: 'dm-alice', replyToMessageId: 'own-1', text: '已建单、写文档、写记忆并派出任务。' }),
      expect.objectContaining({ chatId: 'dm-alice', replyToMessageId: 'own-1', text: '调研结论已返回。' }),
    ])
  })

  it('lets a project Bot file and edit tickets from an external conversation within its project channel scope', async () => {
    await harness.channels.reconcileProjectChannels(['visible-proj'])
    const projectChannel = (await harness.channels.getChannelByRootProject('visible-proj'))!
    for (const project of ['visible-proj', 'hidden-proj']) await mkdir(join(harness.workspaceRoot, 'projects', project, 'instructions'), { recursive: true })
    await writeFile(join(harness.workspaceRoot, 'projects', 'visible-proj', 'instructions', 'brief.md'), '---\ndescription: Project brief\n---\n# Brief\nVISIBLE_PROJECT_SKILL\n')
    await writeFile(join(harness.workspaceRoot, 'projects', 'hidden-proj', 'instructions', 'brief.md'), '---\ndescription: Hidden brief\n---\n# Brief\nHIDDEN_PROJECT_SKILL\n')
    const hidden = await harness.rpc.invoke('ticket.create', { title: 'Hidden project ticket', project: 'hidden-proj', type: 'task', status: 'backlog' }) as { key: string; title: string }
    await setConnector(harness, { botId: 'visible-proj-bot', members: [alice] })

    let observed!: {
      system: string; tools: readonly string[]; prompt: string; create: string; storyCreate: string
      foreignCreate: string; foreignUpdate: string; ownUpdate: string; storyUpdate: string
    }
    harness.setTurnHandler(async spec => {
      if (isTaskLaunch(spec)) return 'Findings.'
      expect((await callBotTool(spec, 'load', 'load_tools', { groups: ['ticket_read', 'ticket_write'] })).status).toBe(200)
      const create = await callBotTool(spec, 'create', 'ticket_create', { title: 'Task filed from the external conversation', type: 'task', project: 'visible-proj' })
      const createText = await create.text()
      const ownKey = (JSON.parse(createText) as { key: string }).key
      // External user messages still require the Bot to propose Story changes.
      const storyCreate = await callBotTool(spec, 'story', 'ticket_create', { title: 'Story filed from the external conversation', type: 'story', project: 'visible-proj',
        story_fields: {
          user_value: '用户可以按日期范围导出报表',
          acceptance_criteria: [{ given: '用户打开报表页', when: '用户选择日期范围并点击导出', then: '系统生成对应范围并包含合计的报表' }],
          notes: '仅覆盖当前报表导出流程。',
        } })
      const storyCreateText = await storyCreate.text()
      const storyKey = (JSON.parse(storyCreateText) as { key: string }).key
      const foreignCreate = await callBotTool(spec, 'create-2', 'ticket_create', { title: 'Outside the project', project: 'hidden-proj', type: 'task' })
      const foreignUpdate = await callBotTool(spec, 'update-2', 'ticket_update', { key: hidden.key, title: 'Edited from outside' })
      const ownUpdate = await callBotTool(spec, 'update', 'ticket_update', { key: ownKey, title: 'Renamed from the external conversation' })
      const storyUpdate = await callBotTool(spec, 'story-update', 'ticket_update', { key: storyKey, title: 'Story renamed from the external conversation' })
      observed = {
        system: spec.systemPrompt ?? '',
        tools: specTools(spec),
        prompt: spec.prompt,
        create: createText,
        storyCreate: storyCreateText,
        foreignCreate: await foreignCreate.text(),
        foreignUpdate: await foreignUpdate.text(),
        ownUpdate: await ownUpdate.text(),
        storyUpdate: await storyUpdate.text(),
      }
      return '已建单并改好标题。'
    })
    await harness.connectors.getMock('mock-main')!.emitMessage({
      messageId: 'project-1', chatType: 'dm', chatId: 'dm-alice', senderId: 'ext-alice', text: '给我建一个任务，再把标题改一下',
    })
    await harness.idle()

    // Identity, project guidance and the project's own skill index, as in the project channel.
    expect(observed.system).toContain('You speak for the #visible-proj project channel.')
    expect(observed.system).toContain('You are the project bot for visible-proj. Read the project intent tree')
    expect(observed.system).toContain('- brief (Brief): Project brief')
    expect(observed.system).not.toContain('Hidden brief')
    expect(observed.system.split('\n\n').at(-1)).toBe('This conversation comes from "Alice" on mock, and your reply is sent back there.')
    expect(observed.tools).toContain('message')
    expect(observed.prompt).toContain('External direct conversation on mock.')

    // The default scope allows only the Bot's own project.
    const created = JSON.parse(observed.create) as { project: string; status: string; sourceChannelId?: string; reporter: string }
    expect(created).toMatchObject({ project: 'visible-proj', status: 'todo', sourceChannelId: projectChannel.id, reporter: 'bot:visible-proj-bot' })
    const story = JSON.parse(observed.storyCreate) as { key: string; type: string; status: string; sourceChannelId: string }
    expect(story).toMatchObject({ type: 'story', status: 'backlog', sourceChannelId: projectChannel.id })
    expect(await harness.rpc.invoke('ticket.get', { key: story.key })).toMatchObject({ human_input: '给我建一个任务，再把标题改一下' })
    expect(observed.foreignCreate).toBe("Project 'hidden-proj' is not registered")
    expect(observed.foreignUpdate).toBe('Ticket [hidden] does not exist.')
    expect((JSON.parse(observed.ownUpdate) as { title: string }).title).toBe('Renamed from the external conversation')
    expect((JSON.parse(observed.storyUpdate) as { title: string }).title).toBe('Story renamed from the external conversation')
    expect(await harness.rpc.invoke('ticket.get', { key: hidden.key })).toMatchObject({ title: 'Hidden project ticket' })
    expect(harness.connectors.getMock('mock-main')!.sent).toEqual([expect.objectContaining({
      chatId: 'dm-alice', replyToMessageId: 'project-1', text: '已建单并改好标题。',
    })])
    expect((await externalFeed(harness, 'dm')).channel).toMatchObject({ ownerBotId: 'visible-proj-bot', memberBotIds: ['visible-proj-bot'] })
  })

  it('returns a background task conclusion to the originating external conversation exactly once', async () => {
    const mock = harness.connectors.getMock('mock-main')!
    const findings = 'Retry ceiling is 3 in settings.ts:12.'
    const summary = '调研完成：重试上限是 3。'
    const prompts: string[] = []
    harness.setTurnHandler(async spec => {
      if (isTaskLaunch(spec)) return findings
      if (isTaskResult(spec)) {
        prompts.push(spec.prompt)
        return summary
      }
      if (spec.prompt.includes('重试上限是多少？')) {
        expect((await callBotTool(spec, 'load', 'load_tools', { groups: ['agent'] })).status).toBe(200)
        expect((await callBotTool(spec, 'start', 'agent', { op: 'start', task: 'Check the retry ceiling' })).status).toBe(200)
        return '我去查一下重试上限。'
      }
      return '群聊里的回复。'
    })
    // Another external conversation of the same Bot must not receive the result.
    await mock.emitMessage({ messageId: 'group-1', chatType: 'group', chatId: 'grp-product', chatTitle: '需求讨论群', senderId: 'ext-bob', text: '群里的另一个话题' })
    await harness.idle()
    await mock.emitMessage({ messageId: 'task-1', chatType: 'dm', chatId: 'dm-alice', senderId: 'ext-alice', text: '重试上限是多少？' })
    await harness.idle()

    // One result wake, in the DM conversation, carrying the task conclusion as its input.
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('Current message: [wake:agent-task task-')
    expect(prompts[0]).toContain(`completed]\n${findings}`)
    expect(prompts[0]).toContain('External direct conversation on mock.')
    expect((await externalFeed(harness, 'dm')).texts).toEqual(['重试上限是多少？', '我去查一下重试上限。', summary])
    expect((await externalFeed(harness, 'group')).texts).toEqual(['群里的另一个话题', '群聊里的回复。'])
    expect((await harness.kernel.events('helper', 0)).events).toEqual([])

    // Exactly one outbox record for the conclusion, delivered once, addressed to the request that started the task.
    const readOutbox = async () => (JSON.parse(await readFile(harness.connectorsStatePath, 'utf8')) as { outbox: { deliveryId: string; text: string; status: string }[] }).outbox
    const results = (await readOutbox()).filter(item => item.text === summary)
    expect(results).toHaveLength(1)
    expect(results[0]!.deliveryId).toMatch(/^ext-out:result-task-/)
    expect(results[0]!.status).toBe('sent')
    expect(mock.sent.filter(item => item.text === summary)).toEqual([expect.objectContaining({ chatId: 'dm-alice', replyToMessageId: 'task-1' })])

    // A daemon restart neither wakes the Bot again nor delivers the conclusion twice.
    await harness.restart()
    await harness.idle()
    expect(harness.connectors.getMock('mock-main')!.sent).toEqual([])
    expect(harness.launches.filter(spec => isTaskResult(spec))).toHaveLength(1)
    expect((await externalFeed(harness, 'dm')).texts).toEqual(['重试上限是多少？', '我去查一下重试上限。', summary])
    expect((await readOutbox()).filter(item => item.text === summary)).toHaveLength(1)
  })

  it('re-wakes a redelivered message after a failed wake and processes it exactly once, including after a restart', async () => {
    harness.failNextWake()
    const mock = harness.connectors.getMock('mock-main')!
    const incoming = { messageId: 'retry-wake-1', chatType: 'dm' as const, chatId: 'dm-alice', senderId: 'ext-alice', text: '唤醒失败后重投' }

    await expect(mock.emitMessage(incoming)).rejects.toThrow('simulated wake acceptance failure')
    expect(harness.launches).toHaveLength(0)
    expect(mock.sent).toHaveLength(0)
    const stateRaw = await readFile(harness.connectorsStatePath, 'utf8').catch(() => '{"processedMessageKeys":[]}')
    const state = JSON.parse(stateRaw) as { processedMessageKeys: string[] }
    expect(state.processedMessageKeys.some(key => key.endsWith('\nretry-wake-1'))).toBe(false)

    // The ledger already holds the inbound message, so the wake must still happen on redelivery.
    await mock.emitMessage(incoming)
    await harness.idle()
    expect(harness.launches).toHaveLength(1)
    expect(mock.sent).toHaveLength(1)

    await mock.emitMessage(incoming)
    await harness.idle()
    expect(harness.launches).toHaveLength(1)
    expect(mock.sent).toHaveLength(1)

    // A daemon restart keeps the same exactly-once guarantee for this message and its reply.
    await harness.restart()
    const restartedMock = harness.connectors.getMock('mock-main')!
    await restartedMock.emitMessage(incoming)
    await harness.idle()
    expect(harness.launches).toHaveLength(1)
    expect(restartedMock.sent).toHaveLength(0)
  })

  it('accepts redelivery once the unavailable bot returns without prematurely marking the message processed', async () => {
    const botDir = join(harness.workspaceRoot, 'bots', 'helper')
    const away = join(harness.root, 'away')
    await rename(botDir, away)
    await harness.restart()
    const incoming = { messageId: 'absent', chatType: 'dm' as const, chatId: 'direct', senderId: 'ext-alice', text: '稍后再试' }
    const mock = harness.connectors.getMock('mock-main')!
    await mock.emitMessage(incoming)
    expect(harness.launches).toHaveLength(0)
    expect(mock.sent).toHaveLength(0)
    const state = await readFile(harness.connectorsStatePath, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (state) expect(JSON.parse(state).processedMessageKeys).toEqual([])
    await rename(away, botDir)
    await harness.restart()
    const restored = harness.connectors.getMock('mock-main')!
    await restored.emitMessage(incoming)
    await restored.emitMessage(incoming)
    await harness.idle()
    expect(harness.launches).toHaveLength(1)
    expect(restored.sent).toHaveLength(1)
  })

  it('reports malformed connectors.json without leaking embedded credentials', async () => {
    await writeFile(harness.connectorsPath,
      `{"credentials":{"secret":${SECRET_CREDENTIAL}}}`)
    const loaded = await loadConnectorsConfig(harness.connectorsPath, { allowMock: true })
    expect(loaded.errors).toEqual(['connectors.json has invalid JSON'])
    expect(loaded.errors.join('\n')).not.toContain(SECRET_CREDENTIAL)

    await harness.connectors.reload()
    const logs = harness.logs.join('\n')
    expect(logs).toContain('connectors.json has invalid JSON')
    expect(logs).not.toContain(SECRET_CREDENTIAL)
  })

  it('ST-2: sends text, hydrated ticket/evidence/diff cards and attachments in one external message via unified message tool', async () => {
    const created = await harness.rpc.invoke('ticket.create', {
      title: 'External rich ticket',
      description: '## Summary\n\nFirst paragraph for external card.\n\nMore detail.',
      project: 'visible-proj',
    }) as { key: string }
    await writeFile(join(harness.workspaceRoot, 'summary.md'), '# Summary\n')
    const toolResults: { status: number; body: string }[] = []
    harness.setTurnHandler(async spec => {
      const post = async (args: Record<string, unknown>, id: string) => {
        const res = await callBotTool(spec, id, 'message', args)
        return { status: res.status, body: await res.text() }
      }
      toolResults.push(await post({ text: '', cards: [{ kind: 'ticket', ticketKey: created.key }] }, 'empty'))
      toolResults.push(await post({
        text: 'Live run',
        cards: [{ kind: 'live-run', runId: 'r1', actor: 'worker', model: 'm', status: 'running', summary: 'Working' }],
      }, 'live'))
      toolResults.push(await post({
        text: '这是单据进展、证据、变更与说明附件。',
        cards: [
          { kind: 'ticket', ticketKey: created.key.toLowerCase() },
          { kind: 'evidence', ticketKey: created.key },
          { kind: 'diff', ticketKey: created.key, commitCount: 0, summary: 'Patch summary' },
        ],
        attachments: ['summary.md'],
      }, 'rich'))
      return '不应再发出第二条割裂消息。'
    })

    const mock = harness.connectors.getMock('mock-main')!
    await mock.emitMessage({ messageId: 'rich-1', chatType: 'dm', chatId: 'dm-alice', senderId: 'ext-alice', text: '把最新进展发给我' })
    await harness.idle()

    expect(toolResults.map(r => r.status), JSON.stringify(toolResults)).toEqual([400, 400, 200])
    expect(toolResults[1].body).toContain('live-run')
    expect(mock.sent).toHaveLength(1)
    expect(mock.sent[0]).toMatchObject({
      text: '这是单据进展、证据、变更与说明附件。',
      cards: [
        { kind: 'ticket', ticketKey: created.key, title: 'External rich ticket', status: 'todo', project: 'visible-proj', summary: 'First paragraph for external card.', specSummary: { passed: 0, total: 0 } },
        { kind: 'evidence', ticketKey: created.key, summary: 'External rich ticket', artifacts: [] },
        { kind: 'diff', ticketKey: created.key, commitCount: 0, summary: 'Patch summary' },
      ],
      attachments: [{ name: 'summary.md', mime: 'text/markdown' }],
    })
    const external = (await harness.channels.listExternalChannels())[0]!
    const ledger = (await harness.channels.listMessages({ channelId: external.id })).messages
    expect(ledger).toHaveLength(2)
    expect(ledger[1]).toMatchObject({
      authorKind: 'bot',
      text: '这是单据进展、证据、变更与说明附件。',
      cards: mock.sent[0].cards,
      attachments: [{ name: 'summary.md', mime: 'text/markdown' }],
    })
  })
})
