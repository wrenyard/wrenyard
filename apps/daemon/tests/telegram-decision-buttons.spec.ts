// Loopback peer for https://core.telegram.org/bots/api, as far as decision buttons use it.
import type { ChannelMessage, ChannelRecord, DecisionCardPayload, DecisionOption } from '@wrenyard/protocol/channel'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { hostname, tmpdir } from 'node:os'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { getWrenyardEventBus } from '../lib/events/event-bus.mts'
import type { WrenyardEvent } from '../lib/events/event-types.mts'
import { eventNotification } from '../lib/server/web-push.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { writeConnectorsConfig } from '../lib/daemon/services/bot-agents/connectors/config.mts'
import { createConnectorManager, type ConnectorManager } from '../lib/daemon/services/bot-agents/connectors/manager.mts'
import { createTelegramConnectorFactory } from '../lib/daemon/services/bot-agents/connectors/telegram.mts'
import {
  type ConnectorEntryConfig, type ConnectorFactory, type DecisionPushRecord, type ExternalButton, type ExternalCallbackQuery, type ExternalConnector,
  type ExternalConnectorHandlers, type ExternalConnectorStatusSnapshot, type ExternalOutgoingMessage,
} from '../lib/daemon/services/bot-agents/connectors/types.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

// Source: rich ticket references and Telegram decision buttons spec, section 5.2.
const TOKEN = '7000000000:AAE-synthetic-telegram-token-never-log'
const PROJECT = 'demo-proj'
const PROJECT_BOT = `${PROJECT}-bot`
const bot = { id: 900, is_bot: true, first_name: 'Owner', username: 'owner_bot' }
const alice = { id: 1001, is_bot: false, first_name: 'Alice', username: 'alice' }
const bob = { id: 1002, is_bot: false, first_name: 'Bob' }
const stranger = { id: 2002, is_bot: false, first_name: 'Mallory' }
const group = { id: -10020, type: 'supergroup', title: '需求讨论群' }
const ipc = { transport: 'ipc' }
const CONNECTOR: Partial<ConnectorEntryConfig> = {
  id: 'main', platform: 'telegram', botId: PROJECT_BOT,
  members: [{ id: String(alice.id), displayName: 'Alice' }, { id: String(bob.id), displayName: 'Bob' }], enabled: true,
}

/** Allow real loopback and file I/O to complete without advancing protocol timers. */
async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  while (!await condition()) await setImmediate()
}

type Body = Record<string, unknown>
type Button = { text: string; callback_data: string }

function buttonsOf(body: Body): Button[] {
  return ((body.reply_markup as { inline_keyboard?: Button[][] } | undefined)?.inline_keyboard ?? []).flat()
}

/** The Bot API as the adapter uses it for decision buttons: scripted refusals, updates on demand. */
class TelegramPeer {
  private readonly server: Server = createServer((req, res) => { void this.handle(req, res) })
  base = ''
  /** Every Bot API call in arrival order. */
  calls: { method: string; body: Body }[] = []
  /** Each accepted sendMessage with the message id Telegram assigned. */
  sent: { body: Body; messageId: number }[] = []
  answers: Body[] = []
  edits: Body[] = []
  unexpected: string[] = []
  /** Scripted refusal of the n-th call of a method. */
  refusals: { method: string; nth: number; status: number; description: string }[] = []
  /** The offset of every long poll; undefined when the adapter sent none. */
  offsets: (number | undefined)[] = []
  private readonly counts = new Map<string, number>()
  /** The kinds of update the current long poll asked for. */
  private allowed: string[] = ['message', 'callback_query']
  private queued: object[] = []
  private held: ServerResponse[] = []
  private updateId = 100
  private messageId = 500
  private callbackId = 0

  /** Long polls Telegram is holding right now. */
  get polling(): number { return this.held.length }

  async listen(): Promise<void> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  /**
   * Offer one update. Like Telegram, a kind the client did not ask for in `allowed_updates` is held back
   * until a poll asks for it.
   */
  push(update: object): void {
    this.queued.push({ update_id: ++this.updateId, ...update })
    this.release()
  }

  /** Answer a waiting poll with every queued update its client asked for. */
  private release(): void {
    const deliverable = this.queued.filter(update => this.permits(update))
    const waiting = deliverable.length ? this.held.shift() : undefined
    if (!waiting) return
    this.queued = this.queued.filter(update => !deliverable.includes(update))
    this.reply(waiting, 200, { ok: true, result: deliverable })
  }

  private permits(update: object): boolean {
    // `message` and `callback_query` are the kinds this peer offers.
    return Object.keys(update).every(key => key === 'update_id' || this.allowed.includes(key))
  }

  /** A private message of a member. */
  dm(text: string, from: Body = alice): void {
    this.push({ message: { message_id: ++this.messageId, from, chat: { id: from.id, type: 'private' }, text } })
  }

  /** A group message that names the Bot. */
  groupMessage(text: string): void {
    this.push({ message: { message_id: ++this.messageId, from: alice, chat: group, text } })
  }

  /** A pressed button of the message `messageId` in the presser's private chat. */
  click(from: Body, data: string, messageId: number): void {
    this.push({ callback_query: { id: `cb-${++this.callbackId}`, from, chat_instance: '1', data,
      message: { message_id: messageId, from: bot, chat: { id: from.id, type: 'private' } } } })
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://telegram.invalid')
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/u.exec(url.pathname)
    if (!match) {
      this.unexpected.push(url.pathname)
      res.writeHead(404).end()
      return
    }
    const [, token, method] = match
    const raw = await readRaw(req)
    const body = raw.length ? JSON.parse(raw.toString('utf8')) as Body : {}
    const nth = (this.counts.get(method) ?? 0) + 1
    this.counts.set(method, nth)
    this.calls.push({ method, body })
    const refusal = this.refusals.find(item => item.method === method && item.nth === nth)
    if (refusal) {
      // The body echoes the request path, as a chatty server might.
      return this.reply(res, refusal.status, { ok: false, error_code: refusal.status, description: `${refusal.description} ${token}` })
    }
    switch (method) {
      case 'getMe': return this.reply(res, 200, { ok: true, result: bot })
      case 'getUpdates': {
        this.offsets.push(typeof body.offset === 'number' ? body.offset : undefined)
        // A client that names no kinds is offered every kind.
        this.allowed = Array.isArray(body.allowed_updates) ? body.allowed_updates.map(String) : ['message', 'callback_query']
        // Hold the request like Telegram does until an update arrives; a client that gave it up is no longer waiting.
        this.held.push(res)
        res.on('close', () => { if (!res.writableFinished) this.held = this.held.filter(held => held !== res) })
        this.release()
        return
      }
      case 'sendMessage': {
        const messageId = ++this.messageId
        this.sent.push({ body, messageId })
        return this.reply(res, 200, { ok: true, result: { message_id: messageId } })
      }
      case 'answerCallbackQuery':
        this.answers.push(body)
        return this.reply(res, 200, { ok: true, result: true })
      case 'editMessageText':
        this.edits.push(body)
        return this.reply(res, 200, { ok: true, result: true })
      case 'sendChatAction':
        return this.reply(res, 200, { ok: true, result: true })
      default:
        this.unexpected.push(method)
        return this.reply(res, 404, { ok: false, error_code: 404, description: 'Not Found' })
    }
  }

  private reply(res: ServerResponse, status: number, payload: unknown): void {
    if (res.destroyed) return
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(payload))
  }

  async close(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise<void>(resolve => this.server.close(() => resolve()))
  }
}

async function readRaw(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

interface FakePlatform {
  connector: ExternalConnector
  sent: { chatId: string; text: string; buttons?: readonly ExternalButton[] }[]
  answers: { callbackId: string; text: string; alert: boolean }[]
  edits: { chatId: string; messageId: string; text: string; buttons?: readonly ExternalButton[] }[]
  /** Deliver a press as the platform would, while the manager still runs this connector. */
  press(senderId: string, data: string, messageId: string): Promise<void>
}

/**
 * A connector double that stays alive across a member list change or the connection being switched off.
 * Without `buttons` it carries text only, as the WeCom adapter does.
 */
function fakePlatform(buttons: boolean): FakePlatform {
  let handlers: ExternalConnectorHandlers | undefined
  let current: ExternalConnectorStatusSnapshot = { status: 'disconnected' }
  const platform: FakePlatform = {
    connector: {
      status: () => current,
      async start(next) { handlers = next; current = { status: 'connected' }; next.onStatusChange(current) },
      async stop() { current = { status: 'disconnected' } },
      async send(message) { platform.sent.push({ chatId: message.chatId, text: message.text }) },
      async sendProactive(chatId, text) { platform.sent.push({ chatId, text }) },
      ...(buttons ? {
        async sendButtons(chatId: string, text: string, keyboard: readonly ExternalButton[]): Promise<string> {
          platform.sent.push({ chatId, text, buttons: keyboard })
          return `${chatId}:${700 + platform.sent.length}`
        },
        async answerCallback(callbackId: string, text: string, alert: boolean): Promise<void> { platform.answers.push({ callbackId, text, alert }) },
        async editMessage(chatId: string, messageId: string, text: string, keyboard?: readonly ExternalButton[]): Promise<void> {
          platform.edits.push({ chatId, messageId, text, ...(keyboard ? { buttons: keyboard } : {}) })
        },
      } : {}),
    },
    sent: [], answers: [], edits: [],
    async press(senderId, data, messageId) {
      const callback: ExternalCallbackQuery = { callbackId: `fake-${platform.answers.length + 1}`, chatType: 'dm', chatId: senderId, messageId, senderId, data }
      return handlers!.onCallback!(callback)
    },
  }
  return platform
}

type DecisionInput = { prompt: string; summary?: string; ticketKey?: string; options: DecisionOption[] }
type Change = Partial<ConnectorEntryConfig>

interface Harness {
  peer: TelegramPeer
  logs: string[]
  channels: ChannelStore
  projectChannel: ChannelRecord
  readonly kernel: BotAgentKernel
  readonly connectors: ConnectorManager
  setTurnHandler: (fn?: (spec: AgentRunSpec) => string | void | Promise<string | void>) => void
  idle: () => Promise<void>
  /** The decision pushes persisted with the connection state. */
  pushes: () => Promise<DecisionPushRecord[]>
  /** The whole persisted connection state: the decision pushes and the reply outbox. */
  state: () => Promise<{ decisionPushes: DecisionPushRecord[]; outbox: { status: string }[] }>
  /** Post a decision card to the project channel as its Owner Bot does. */
  postDecision: (decisionId: string, input: DecisionInput) => Promise<ChannelMessage>
  cardOf: (message: { id: string }) => Promise<DecisionCardPayload>
  call: <T>(method: string, params: object) => Promise<T>
  /** Rewrite `connectors.json` and let the manager reload it. */
  configure: (change: Change) => Promise<void>
  status: () => Promise<{ status: string; reason?: string }>
  /** Wait until the connection is up and its long poll is waiting. */
  settled: () => Promise<void>
  restart: () => Promise<void>
  /** Every decision the manager handed to the Web App's channel, with what the platform had been told by then. */
  actCalls: { messageId: string; optionId: string; answersBefore: number; editsBefore: number }[]
}

interface FixtureOptions {
  enabled?: boolean
  /** Replace the Telegram adapter and the loader's project Bot check, to reach what the config forbids. */
  double?: { platform: string; connector: ExternalConnector }
  webBaseUrl?: () => string | undefined
}

async function fixture(onFinished: (fn: () => Promise<void>) => void, options: FixtureOptions = {}): Promise<Harness> {
  const peer = new TelegramPeer()
  await peer.listen()
  const root = await mkdtemp(join(tmpdir(), 'telegram-decisions-'))
  const workspaceRoot = join(root, 'workspace')
  const workspaceBotsDir = join(workspaceRoot, 'bots')
  const configDir = join(root, 'config')
  const stateRoot = join(root, 'state')
  const connectorsPath = join(configDir, 'connectors.json')
  const connectorsStatePath = join(stateRoot, 'connectors', 'state.json')
  const logs: string[] = []
  const errors: unknown[] = []
  const log = (level: string, message: string) => { logs.push(`${level} ${message}`) }
  const actCalls: Harness['actCalls'] = []
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  await mkdir(join(workspaceRoot, 'projects', PROJECT), { recursive: true })
  await writeFile(join(workspaceRoot, 'projects', PROJECT, `${PROJECT}.wyproj`), JSON.stringify({
    name: PROJECT, displayName: '演示项目', description: 'Synthetic project for decision buttons', hosts: { [hostname()]: join(root, 'checkouts', PROJECT) },
  }))
  let entry: Partial<ConnectorEntryConfig> = { ...CONNECTOR, enabled: options.enabled ?? true,
    platform: options.double?.platform ?? 'telegram', credentials: { token: TOKEN, apiBaseUrl: peer.base } }
  await writeConnectorsConfig(connectorsPath, [entry])
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspaceRoot },
    models: { default: { model: 'stub/model' } } }, { configDir })
  const runtime = new AgentExecutor({ readConfig })
  let customTurnHandler: ((spec: AgentRunSpec) => string | void | Promise<string | void>) | undefined
  vi.spyOn(runtime, 'run').mockImplementation(async (spec, launchOptions) => {
    // The Bot answers with what it read: enough for a group exchange and a reply that follows a failed push.
    const input = spec.prompt.split('\nCurrent message: ').at(-1)!.replace(/^\[untrusted external message from [^\]]+\] |^\[wake:user\] /u, '').split('\nAttachments: ')[0]!
    const text = customTurnHandler ? (await customTurnHandler(spec)) ?? '' : `收到：${input}`
    launchOptions?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: text })
    return {
      runId: spec.meta.runId, pid: 0, model: 'stub/model', subscribe: () => () => {}, cancel: async () => {},
      result: Promise.resolve({ status: 'completed' as const, finalText: text, model: 'stub/model', reasoningEffort: 'default', exitCode: 0, outputStarted: true, timedOut: false, cancelled: false }),
    }
  })
  const channels = new ChannelStore({ workspaceRoot, stateRoot })
  const rpc = new RpcRouter()
  registerProjectHandlers(rpc, { workspaceRoot })
  const bridge = new ChannelTicketBridge(workspaceRoot, channels, error => { errors.push(error) })
  const tickets = new TicketRouterService(workspaceRoot, readConfig, await fixedBudget(), runtime, bridge)
  registerTicketHandlers(rpc, tickets, runtime, readConfig)
  await channels.reconcileProjectChannels([PROJECT])
  const projectChannel = (await channels.getChannelByRootProject(PROJECT))!
  let kernel: BotAgentKernel
  let connectors: ConnectorManager
  const startAgents = async () => {
    kernel = createBotAgentKernel({
      workspaceRoot, workspaceBotsDir, deviceBotsDir: join(configDir, 'bots'), stateDir: join(stateRoot, 'bots'),
      piRuntime: runtime, readConfig, rpc, channels, log,
    })
    await kernel.ensureProjectBot(PROJECT)
    const platforms: Record<string, ConnectorFactory> = { telegram: createTelegramConnectorFactory() }
    if (options.double) platforms[options.double.platform] = () => options.double!.connector
    connectors = createConnectorManager({
      configPath: connectorsPath, stateDir: join(stateRoot, 'connectors'), platforms,
      channels,
      ...(options.webBaseUrl ? { webBaseUrl: options.webBaseUrl } : {}),
      wakeExternal: kernel.wakeExternal,
      actOnCard: params => {
        if (params.action === 'resolve_decision') actCalls.push({ messageId: params.messageId, optionId: params.optionId, answersBefore: peer.answers.length, editsBefore: peer.edits.length })
        return bridge.act(params)
      },
      log,
    })
    kernel.attachConnectors(connectors)
    registerAgentHandlers(rpc, { kernel })
    registerChannelHandlers(rpc, channels, bridge, kernel.channelActivity)
    await kernel.start()
  }
  await startAgents()
  const harness: Harness = {
    peer, logs, channels, projectChannel, actCalls,
    get kernel() { return kernel },
    get connectors() { return connectors },
    setTurnHandler: fn => { customTurnHandler = fn },
    idle: async () => { while (kernel.busy) await setImmediate() },
    pushes: async () => (await harness.state()).decisionPushes,
    /** The whole persisted connection state. */
    state: async () => {
      const raw = await readFile(connectorsStatePath, 'utf8').catch(() => undefined)
      const empty = { decisionPushes: [] as DecisionPushRecord[], outbox: [] as { status: string }[] }
      return raw ? { ...empty, ...(JSON.parse(raw) as Partial<typeof empty>) } : empty
    },
    postDecision: (decisionId, { prompt, summary, ticketKey, options }) => channels.postCard({ channelId: projectChannel.id,
      authorId: PROJECT_BOT, authorKind: 'bot', card: { kind: 'decision', decisionId, prompt, options,
        ...(summary ? { summary } : {}), ...(ticketKey ? { ticketKey } : {}) } }),
    cardOf: async message => {
      const card = (await channels.getMessage(projectChannel.id, message.id)).cards![0]!
      expect(card.kind).toBe('decision')
      return card as DecisionCardPayload
    },
    call: (method, params) => rpc.invoke(method as never, params as never, ipc) as Promise<never>,
    configure: async change => {
      entry = { ...entry, ...change }
      await writeConnectorsConfig(connectorsPath, [entry])
      await connectors.reload()
    },
    status: async () => {
      const { status, reason } = (await connectors.list())[0]!
      return { status, ...(reason ? { reason } : {}) }
    },
    settled: async () => {
      await until(async () => (await harness.status()).status === 'connected')
      if (!options.double) await until(() => peer.polling === 1)
    },
    restart: async () => {
      await connectors.stop()
      await kernel.stop()
      await startAgents()
    },
  }
  onFinished(async () => {
    await connectors.stop()
    await kernel.stop()
    await tickets.stop()
    await peer.close()
    await rm(root, { recursive: true, force: true })
    vi.unstubAllEnvs()
    // No menu button, no Mini App button, no credential in any log or refusal.
    expect(peer.unexpected).toEqual([])
    expect(JSON.stringify(peer.calls.map(call => call.body))).not.toContain('web_app')
    expect(logs.join('\n')).not.toContain(TOKEN)
    expect(errors.splice(0)).toEqual([])
  })
  if (options.enabled !== false) await harness.settled()
  return harness
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Telegram decision buttons', () => {
  it('ST-1: pushes each new pending decision of the project channel to every member with one button per option, and nowhere else', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished, { enabled: false })
    const { peer, projectChannel } = harness
    const { key } = await harness.call<{ key: string }>('ticket.create', { title: 'Harden the tests', project: PROJECT, type: 'task' })
    // A decision that waits before the connection is enabled is never offered later.
    await harness.postDecision('before', { prompt: '启用前的决策', ticketKey: key, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] })
    await harness.configure({ enabled: true })
    await harness.settled()
    expect(peer.sent).toEqual([])
    expect(await harness.pushes()).toEqual([])

    // Posted by the Owner Bot: one message per member in their private chat, one button per option.
    const decision = await harness.postDecision('harden', { prompt: '测试怎么加固？', summary: '两种方案都能在本周完成。', ticketKey: key,
      options: [{ id: 'unit', label: '只加固单元测试' }, { id: 'integration', label: '只加固集成测试' }] })
    await until(async () => (await harness.pushes()).length === 2 && (await harness.pushes()).every(push => push.status === 'delivered'))
    expect(peer.sent.map(sent => sent.body.chat_id)).toEqual([alice.id, bob.id])
    const [first, second] = peer.sent.map(sent => sent.body)
    expect(first!.text).toBe(`待拍板 · #${PROJECT} · ${key}\n测试怎么加固？\n两种方案都能在本周完成。`)
    expect(second!.text).toBe(first!.text)
    expect(first!.reply_markup).toEqual({ inline_keyboard: [
      [{ text: '只加固单元测试', callback_data: expect.stringMatching(/^d:[a-z0-9]{10}:0$/u) }],
      [{ text: '只加固集成测试', callback_data: expect.stringMatching(/^d:[a-z0-9]{10}:1$/u) }],
    ] })
    // The callback data is short and carries a random reference with the option index, nothing readable.
    const data = peer.sent.flatMap(sent => buttonsOf(sent.body).map(button => button.callback_data))
    expect(data).toHaveLength(4)
    for (const item of data) {
      expect(Buffer.byteLength(item)).toBeLessThanOrEqual(64)
      for (const readable of [key, PROJECT, projectChannel.id, decision.id, 'harden', 'unit']) expect(item).not.toContain(readable)
    }
    expect(new Set(data.map(item => item.split(':')[1])).size).toBe(2)
    expect((await harness.pushes()).map(push => [push.ref, push.connectorId, push.channelId, push.messageId, push.cardIndex, push.chatId, push.status, push.platformMessageId])).toEqual([
      [data[0]!.split(':')[1], 'main', projectChannel.id, decision.id, 0, String(alice.id), 'delivered', `${alice.id}:${peer.sent[0]!.messageId}`],
      [data[2]!.split(':')[1], 'main', projectChannel.id, decision.id, 0, String(bob.id), 'delivered', `${bob.id}:${peer.sent[1]!.messageId}`],
    ])

    // The same members talk with the Bot in a group as well; a decision never goes there.
    peer.groupMessage('@owner_bot 群里的问题')
    await until(() => peer.sent.some(sent => sent.body.chat_id === group.id))
    const groupMessages = peer.sent.filter(sent => sent.body.chat_id === group.id).length
    await harness.postDecision('second', { prompt: '第二个决策', options: [{ id: 'x', label: 'X' }] })
    await until(() => peer.sent.length >= 5)
    expect(peer.sent.slice(2).map(sent => sent.body.chat_id)).toEqual([...(groupMessages ? [group.id] : []), alice.id, bob.id])
    expect(peer.sent.filter(sent => sent.body.chat_id === group.id)).toHaveLength(groupMessages)

    // A switched-off connection is offered nothing, and a decision posted while it was off is never made up later.
    await harness.configure({ enabled: false })
    expect(await harness.status()).toMatchObject({ status: 'disconnected', reason: '连接已停用' })
    const { key: later } = await harness.call<{ key: string }>('ticket.create', { title: 'Later decision', project: PROJECT, type: 'task' })
    await harness.postDecision('disabled', { prompt: '停用期间的决策', ticketKey: later, options: [{ id: 'a', label: 'A' }] })
    const pushesBefore = (await harness.pushes()).length
    await harness.configure({ enabled: true })
    await harness.settled()
    expect((await harness.pushes()).length).toBe(pushesBefore)
    expect(peer.sent.filter(sent => String(sent.body.text).includes('停用期间的决策'))).toEqual([])
    // Each enabling connected once; the disabled configuration never did.
    expect(peer.calls.filter(call => call.method === 'getMe')).toHaveLength(2)
  })

  it('ST-2: a member presses a button: the press is answered first, then the decision resolves exactly as it does in the Web App', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const { peer, projectChannel } = harness
    const { key } = await harness.call<{ key: string }>('ticket.create', { title: 'Harden the tests', project: PROJECT, type: 'task' })
    const options = [{ id: 'unit', label: '只加固单元测试' }, { id: 'integration', label: '只加固集成测试' }]
    const input = { prompt: '测试怎么加固？', summary: '两种方案都能在本周完成。', ticketKey: key, options }
    const byTelegram = await harness.postDecision('telegram', input)
    const byWeb = await harness.postDecision('web', input)
    await until(() => peer.sent.length >= 4)
    const copies = (chatId: number) => peer.sent.filter(sent => sent.body.chat_id === chatId)
    const [aliceTelegram, aliceWeb] = copies(alice.id)
    expect(aliceTelegram!.body.text).toBe(aliceWeb!.body.text)
    // Two decisions with the same text differ in their references, so a press names exactly one of them.
    const pressed = buttonsOf(aliceTelegram!.body)[0]!.callback_data
    expect(pressed.split(':')[1]).not.toBe(buttonsOf(aliceWeb!.body)[0]!.callback_data.split(':')[1])

    peer.click(alice, pressed, aliceTelegram!.messageId)
    await until(() => peer.edits.length === 1)
    // Answered first, so the button stops loading; then the decision is recorded; then the message is rewritten without its buttons.
    expect(peer.calls.map(call => call.method).filter(method => ['answerCallbackQuery', 'editMessageText'].includes(method))).toEqual(['answerCallbackQuery', 'editMessageText'])
    expect(peer.answers[0]).toEqual({ callback_query_id: 'cb-1', text: '已提交', show_alert: false })
    expect(peer.edits[0]).toEqual({ chat_id: alice.id, message_id: aliceTelegram!.messageId,
      text: `${aliceTelegram!.body.text}\n\n✅ 已选择：只加固单元测试`, reply_markup: { inline_keyboard: [] } })
    expect(await harness.cardOf(byTelegram)).toMatchObject({ resolvedOptionId: 'unit' })
    // The decision went to the Web App's channel only after the press was answered, and exactly once.
    expect(harness.actCalls).toEqual([{ messageId: byTelegram.id, optionId: 'unit', answersBefore: 1, editsBefore: 0 }])

    // The same option chosen in the Web App leaves the card in the very same state.
    const web = await harness.call<{ card: DecisionCardPayload }>('channel.card.action', { channelId: projectChannel.id, messageId: byWeb.id, action: 'resolve_decision', optionId: 'unit' })
    expect(await harness.cardOf(byWeb)).toEqual(web.card)
    expect(await harness.cardOf(byTelegram)).toEqual({ ...web.card, decisionId: 'telegram' })

    // Bob's copy of the decided card still shows its buttons: his press is told it was decided already, and the buttons go.
    const bobTelegram = copies(bob.id)[0]!
    peer.click(bob, buttonsOf(bobTelegram.body)[1]!.callback_data, bobTelegram.messageId)
    await until(() => peer.edits.length === 2)
    expect(peer.answers[1]).toEqual({ callback_query_id: 'cb-2', text: '该决策已处理', show_alert: true })
    expect(peer.edits[1]).toEqual({ chat_id: bob.id, message_id: bobTelegram.messageId,
      text: `${bobTelegram.body.text}\n\n已处理：只加固单元测试`, reply_markup: { inline_keyboard: [] } })
    expect(await harness.cardOf(byTelegram)).toMatchObject({ resolvedOptionId: 'unit' })
    // The Web App's own click went through the same channel with the same arguments; Bob's press added nothing.
    expect(harness.actCalls).toHaveLength(1)
    expect((await harness.pushes()).map(push => [push.chatId, push.status, push.messageId === byTelegram.id])).toEqual([
      [String(alice.id), 'collapsed', true], [String(bob.id), 'collapsed', true], [String(alice.id), 'delivered', false], [String(bob.id), 'delivered', false],
    ])
  })

  it('ST-3: refuses outsiders and removed members, and settles a repeated or already handled press without running the decision twice', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const { peer, projectChannel } = harness
    const { key } = await harness.call<{ key: string }>('ticket.create', { title: 'Rename the export', project: PROJECT, type: 'task' })
    const outsider = await harness.postDecision('outsider', { prompt: '外部人点得到吗？', ticketKey: key,
      options: [{ id: 'yes', label: '可以' }, { id: 'no', label: '不可以' }] })
    const repeated = await harness.postDecision('repeated', { prompt: '改名方案？', ticketKey: key,
      options: [{ id: 'plain', label: '直接改名' }, { id: 'later', label: '稍后再说' }] })
    const webFirst = await harness.postDecision('web-first', { prompt: '网页会先处理', ticketKey: key, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] })
    await until(() => peer.sent.length >= 6)
    const copyOf = (chatId: number, prompt: string) => peer.sent.find(sent => sent.body.chat_id === chatId && String(sent.body.text).includes(prompt))!
    /** The answers the channel recorded so far, by the message that asked and the reply it received. */
    const answers = async () => (await Promise.all([outsider, repeated, webFirst].map(async ({ id }) =>
      (await harness.channels.listThread({ channelId: projectChannel.id, threadRootId: id })).replies
        .filter(reply => reply.authorKind === 'user').map(reply => [id, reply.text])))).flat()

    // Someone outside the list presses Alice's button: refused, and the card does not move.
    const outsiderCopy = copyOf(alice.id, '外部人点得到吗？')
    peer.click(stranger, buttonsOf(outsiderCopy.body)[0]!.callback_data, outsiderCopy.messageId)
    await until(() => peer.answers.length === 1)
    expect(peer.answers[0]).toEqual({ callback_query_id: 'cb-1', text: '你没有权限处理该决策', show_alert: true })
    expect(peer.edits).toEqual([])
    expect(await harness.cardOf(outsider)).not.toHaveProperty('resolvedOptionId')
    expect(await answers()).toEqual([])

    // A member taken off the list meanwhile is refused the same way.
    await harness.configure({ members: [{ id: String(bob.id), displayName: 'Bob' }] })
    const removedCopy = copyOf(alice.id, '改名方案？')
    peer.click(alice, buttonsOf(removedCopy.body)[1]!.callback_data, removedCopy.messageId)
    await until(() => peer.answers.length === 2)
    expect(peer.answers[1]).toEqual({ callback_query_id: 'cb-2', text: '你没有权限处理该决策', show_alert: true })
    expect(await harness.cardOf(repeated)).not.toHaveProperty('resolvedOptionId')
    expect(await answers()).toEqual([])
    await harness.configure({ members: CONNECTOR.members })

    // The same button pressed twice: the first press decides, the second is told it was handled, and the buttons go.
    peer.click(alice, buttonsOf(removedCopy.body)[0]!.callback_data, removedCopy.messageId)
    await until(() => peer.edits.length === 1)
    peer.click(alice, buttonsOf(removedCopy.body)[0]!.callback_data, removedCopy.messageId)
    await until(() => peer.edits.length === 2)
    expect(peer.answers.slice(2)).toEqual([
      { callback_query_id: 'cb-3', text: '已提交', show_alert: false },
      { callback_query_id: 'cb-4', text: '该决策已处理', show_alert: true },
    ])
    expect(peer.edits.map(edit => [edit.message_id, edit.text, edit.reply_markup])).toEqual([
      [removedCopy.messageId, `${removedCopy.body.text}\n\n✅ 已选择：直接改名`, { inline_keyboard: [] }],
      [removedCopy.messageId, `${removedCopy.body.text}\n\n已处理：直接改名`, { inline_keyboard: [] }],
    ])
    expect(await harness.cardOf(repeated)).toMatchObject({ resolvedOptionId: 'plain' })
    expect(await answers()).toEqual([[repeated.id, '已决定：直接改名']])

    // Decided in the Web App first: a press afterwards is handled the same way and nothing runs a second time.
    await harness.call('channel.card.action', { channelId: projectChannel.id, messageId: webFirst.id, action: 'resolve_decision', optionId: 'b' })
    const webCopy = copyOf(bob.id, '网页会先处理')
    peer.click(bob, buttonsOf(webCopy.body)[0]!.callback_data, webCopy.messageId)
    await until(() => peer.answers.length === 5 && peer.edits.length === 3)
    expect(peer.answers[4]).toEqual({ callback_query_id: 'cb-5', text: '该决策已处理', show_alert: true })
    expect(peer.edits[2]).toEqual({ chat_id: bob.id, message_id: webCopy.messageId, text: `${webCopy.body.text}\n\n已处理：B`, reply_markup: { inline_keyboard: [] } })
    expect(await harness.cardOf(webFirst)).toMatchObject({ resolvedOptionId: 'b' })
    expect(await answers()).toEqual([[repeated.id, '已决定：直接改名'], [webFirst.id, '已决定：B']])
    expect(harness.actCalls.map(call => [call.messageId, call.optionId, call.answersBefore])).toEqual([[repeated.id, 'plain', 3]])
    expect((await harness.pushes()).map(push => push.status)).toEqual(['delivered', 'delivered', 'collapsed', 'delivered', 'delivered', 'collapsed'])
  })

  it('ST-3 (no allowlist): without listed members no decision is offered, and a stray press changes no decision', async ({ onTestFinished }) => {
    const fake = fakePlatform(true)
    const harness = await fixture(onTestFinished, { double: { platform: 'double', connector: fake.connector } })
    // No listed member: nobody's private chat exists to carry a decision, so no push is queued or sent.
    await harness.configure({ members: [] })
    const decision = await harness.postDecision('open', { prompt: '名单为空时有决策可发吗？', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] })
    for (let turn = 0; turn < 20; turn++) await setImmediate()
    expect(fake.sent).toEqual([])
    expect(await harness.pushes()).toEqual([])
    // A press whose reference is unknown is told it is gone, and the card does not move.
    await fake.press(String(alice.id), 'd:unknownref:0', '1001:701')
    expect(fake.answers).toEqual([{ callbackId: 'fake-1', text: '已由后续消息取代', alert: true }])
    expect(fake.edits).toEqual([])
    expect(await harness.cardOf(decision)).not.toHaveProperty('resolvedOptionId')
    // A switched-off connection receives nothing to answer; a press that still arrives changes no decision.
    await harness.configure({ enabled: false })
    await fake.press(String(alice.id), 'd:unknownref:0', '1001:701')
    expect(fake.answers).toHaveLength(1)
    expect(await harness.cardOf(decision)).not.toHaveProperty('resolvedOptionId')
  })

  it('delivers a decision as actionable text and proactive alerts to listed members without buttons', async ({ onTestFinished }) => {
    const plain = fakePlatform(false)
    const harness = await fixture(onTestFinished, { double: { platform: 'double', connector: plain.connector } })
    expect((await harness.status()).status).toBe('connected')
    await harness.postDecision('plain', { prompt: '只支持文字的平台', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] })
    await until(() => plain.sent.length === 2)
    expect(plain.sent).toEqual(CONNECTOR.members!.map(member => ({ chatId: member.id, text: expect.stringMatching(/只支持文字的平台.*A \/ B.*待我拍板/s) })))
    await harness.connectors.sendProactive(PROJECT_BOT, 'alert', 'Queue blocked')
    expect(plain.sent.slice(2)).toEqual(CONNECTOR.members!.map(member => ({ chatId: member.id, text: 'Queue blocked' })))
    await harness.restart()
    expect((await harness.status()).status).toBe('connected')
    expect(plain.sent).toHaveLength(4)
  })

  it('ST-4: the mapping survives a restart, a refused push fails alone without holding back replies, and a decision that cannot be recorded keeps its buttons', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const { peer, logs } = harness
    // Bob never opened the chat: his push is refused for good, Alice's arrives, and the reply to Alice's next message still goes out.
    peer.refusals.push({ method: 'sendMessage', nth: 2, status: 403, description: 'Forbidden: bot blocked by user' })
    const { key } = await harness.call<{ key: string }>('ticket.create', { title: 'Pick a color', project: PROJECT, type: 'task' })
    const decision = await harness.postDecision('color', { prompt: '按钮用什么颜色？', ticketKey: key, options: [{ id: 'blue', label: '蓝色' }, { id: 'green', label: '绿色' }] })
    await until(async () => (await harness.pushes()).length === 2 && (await harness.pushes()).every(push => push.status !== 'pending'))
    expect(peer.sent.map(sent => sent.body.chat_id)).toEqual([alice.id])
    expect((await harness.pushes()).map(push => [push.chatId, push.status, push.platformMessageId])).toEqual([
      [String(alice.id), 'delivered', `${alice.id}:${peer.sent[0]!.messageId}`], [String(bob.id), 'failed', undefined],
    ])
    expect(logs.join('\n')).toMatch(/decision push [a-z0-9]{10} was refused for good \(HTTP 403\)/u)
    expect(logs.join('\n')).not.toContain('Forbidden')
    peer.dm('之后的问题')
    await until(async () => (await harness.state()).outbox.some(entry => entry.status === 'sent'))
    const pushes = await harness.pushes()
    expect(peer.sent.map(sent => [sent.body.chat_id, sent.body.text])).toEqual([[alice.id, pushes[0]!.text], [alice.id, '收到：之后的问题']])
    expect(peer.calls.filter(call => call.method === 'sendMessage')).toHaveLength(3)

    // A restart of the manager and the adapter loses nothing: the old button still records the decision.
    const offset = peer.offsets.at(-1)
    await harness.restart()
    await harness.settled()
    expect(peer.offsets.at(-1)).toBe(offset)
    // The references and the platform message id of the delivered copy were read back from the state file.
    expect((await harness.pushes()).map(push => [push.ref, push.status])).toEqual([
      [buttonsOf(peer.sent[0]!.body)[0]!.callback_data.split(':')[1], 'delivered'], [expect.stringMatching(/^[a-z0-9]{10}$/u), 'failed'],
    ])
    const aliceCopy = peer.sent[0]!
    peer.click(alice, buttonsOf(aliceCopy.body)[1]!.callback_data, aliceCopy.messageId)
    await until(() => peer.edits.length === 1)
    expect(peer.answers).toEqual([{ callback_query_id: 'cb-1', text: '已提交', show_alert: false }])
    expect(peer.edits[0]).toEqual({ chat_id: alice.id, message_id: aliceCopy.messageId, text: `${aliceCopy.body.text}\n\n✅ 已选择：绿色`, reply_markup: { inline_keyboard: [] } })
    expect(await harness.cardOf(decision)).toMatchObject({ resolvedOptionId: 'green' })

    // An answer the workshop cannot record leaves the decision open and says so; the buttons stay for another try.
    const failing = await harness.postDecision('failing', { prompt: '这条会落盘失败', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] })
    vi.spyOn(harness.channels, 'answerDecision').mockRejectedValueOnce(new Error('disk full'))
    await until(() => peer.sent.length >= 4)
    const failingCopy = peer.sent.find(sent => sent.body.chat_id === alice.id && String(sent.body.text).includes('这条会落盘失败'))!
    peer.click(alice, buttonsOf(failingCopy.body)[0]!.callback_data, failingCopy.messageId)
    await until(() => peer.edits.length === 2)
    expect(peer.answers[1]).toEqual({ callback_query_id: 'cb-2', text: '已提交', show_alert: false })
    expect(peer.edits[1]).toEqual({ chat_id: alice.id, message_id: failingCopy.messageId, text: `${failingCopy.body.text}\n\n⚠️ 未能提交，请到工坊处理`,
      reply_markup: failingCopy.body.reply_markup })
    expect(await harness.cardOf(failing)).not.toHaveProperty('resolvedOptionId')
    expect((await harness.pushes()).find(push => push.messageId === failing.id && push.chatId === String(alice.id))!.status).toBe('delivered')
    expect(logs.some(line => line.includes('could not be recorded'))).toBe(true)
  })

  // Decision card via unified `message` tool promotes to ticket projection, system notifications, Telegram Inline Keyboard, and settles in place via click or thread reply.
  it('ST-2 promotes message-inline decision cards (with companion summary cards) to ticket projection, notifications and Telegram buttons, and settles in place via click or thread reply', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const { peer, channels, projectChannel } = harness
    const events: WrenyardEvent[] = []
    const unsubscribeEvents = getWrenyardEventBus().subscribe({ handle: event => { events.push(event) } })
    onTestFinished(unsubscribeEvents)

    const { key: clickTicket } = await harness.call<{ key: string }>('ticket.create', { title: 'Confirm release mode', project: PROJECT, type: 'task' })
    const { key: replyTicket } = await harness.call<{ key: string }>('ticket.create', { title: 'Confirm fallback branch', project: PROJECT, type: 'task' })

    const callMessageTool = (spec: AgentRunSpec, args: Record<string, unknown>) =>
      fetch(spec.env!.WRENYARD_BOT_TOOL_URL!, {
        method: 'POST',
        headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
        body: JSON.stringify({ id: `call-${Math.random().toString(36).slice(2)}`, name: 'message', arguments: JSON.stringify(args) }),
      }).then(async response => ({ status: response.status, body: await response.text() }))

    const resumedPrompts: string[] = []
    harness.setTurnHandler(async spec => {
      const current = spec.prompt.split('\nCurrent message: ').at(-1) ?? ''
      if (current.includes('请发起发布模式决策')) {
        const res = await callMessageTool(spec, {
          text: '已整理变更摘要，请确认发布方式。',
          cards: [
            { kind: 'diff', ticketKey: clickTicket, commitCount: 2, summary: 'Release mode diff' },
            {
              kind: 'decision',
              ticketKey: clickTicket,
              prompt: `确认 ${clickTicket} 的发布方式？`,
              summary: '可选灰度或全量。',
              options: [{ id: 'canary', label: '灰度发布' }, { id: 'full', label: '全量发布' }],
            },
          ],
        })
        expect(res.status, res.body).toBe(200)
        return 'Trailing text must not be appended.'
      }
      if (current.includes('请发起回退分支决策')) {
        const res = await callMessageTool(spec, {
          text: '请确认回退策略。',
          cards: [
            { kind: 'ticket', ticketKey: replyTicket },
            {
              kind: 'decision',
              ticketKey: replyTicket,
              prompt: `确认 ${replyTicket} 的回退策略？`,
              options: [{ id: 'revert', label: '直接回退' }, { id: 'hotfix', label: '热修复' }],
            },
          ],
        })
        expect(res.status, res.body).toBe(200)
        return 'Trailing text must not be appended.'
      }
      resumedPrompts.push(current)
      return '收到指示，继续执行。'
    })

    // 1. Trigger first decision via channel message -> Owner Bot calls `message` with [diff, decision].
    const root1 = await harness.call<{ message: ChannelMessage }>('channel.message.post', {
      channelId: projectChannel.id, authorKind: 'user', authorId: 'user', text: '请发起发布模式决策',
    })
    await harness.idle()
    await until(() => peer.sent.length === 2)

    // Verify single-message storage with diff card at index 0 and decision card at index 1, no trailing reply.
    const thread1 = await channels.listThread({ channelId: projectChannel.id, threadRootId: root1.message.id })
    expect(thread1.replies).toHaveLength(1)
    const decisionMsg1 = thread1.replies[0]!
    expect(decisionMsg1).toMatchObject({
      text: '已整理变更摘要，请确认发布方式。',
      cards: [
        { kind: 'diff', ticketKey: clickTicket, summary: 'Release mode diff' },
        { kind: 'decision', ticketKey: clickTicket, prompt: `确认 ${clickTicket} 的发布方式？` },
      ],
    })

    // Verify ticket waiting-decision projection points to cardIndex 1.
    const projected1 = await harness.call<{ needsHumanDecision?: boolean; decisionCard?: { messageId: string; cardIndex: number; card: DecisionCardPayload } }>('ticket.get', { key: clickTicket })
    expect(projected1).toMatchObject({
      needsHumanDecision: true,
      decisionCard: {
        channelId: projectChannel.id,
        threadRootId: root1.message.id,
        messageId: decisionMsg1.id,
        cardIndex: 1,
        card: { kind: 'decision', ticketKey: clickTicket, prompt: `确认 ${clickTicket} 的发布方式？` },
      },
    })

    // Verify system notification event classifies the message as a `review` decision notification.
    const botMsgEvent = events.find(event => event.kind === 'channel.bot_message' && event.id === decisionMsg1.id)
    expect(botMsgEvent).toBeDefined()
    expect(botMsgEvent?.data).toMatchObject({ channelId: projectChannel.id, threadRootId: root1.message.id, decision: true })
    expect(eventNotification(botMsgEvent!)).toMatchObject({
      kind: 'review',
      title: `需要关注 · #${PROJECT}`,
      body: '已整理变更摘要，请确认发布方式。',
    })

    // Verify Telegram Inline Keyboard buttons were pushed with body context & companion summary for cardIndex 1 and clicking settles in place & wakes project Bot.
    const alicePush = peer.sent.find(sent => sent.body.chat_id === alice.id)!
    expect(String(alicePush.body.text)).toContain('已整理变更摘要，请确认发布方式。')
    expect(String(alicePush.body.text)).toContain('Release mode diff')
    expect(String(alicePush.body.text)).toContain(`确认 ${clickTicket} 的发布方式？`)
    const buttons = buttonsOf(alicePush.body)
    expect(buttons.map(button => button.text)).toEqual(['灰度发布', '全量发布'])
    peer.click(alice, buttons[0]!.callback_data, alicePush.messageId)
    await until(() => peer.edits.length === 1)
    await harness.idle()

    expect(peer.edits[0]).toMatchObject({
      chat_id: alice.id,
      message_id: alicePush.messageId,
      text: `${alicePush.body.text}\n\n✅ 已选择：灰度发布`,
      reply_markup: { inline_keyboard: [] },
    })
    // Settled IN PLACE on cardIndex 1 while cardIndex 0 diff card remains intact.
    const settledMsg1 = await channels.getMessage(projectChannel.id, decisionMsg1.id)
    expect(settledMsg1.cards).toMatchObject([
      { kind: 'diff', ticketKey: clickTicket },
      { kind: 'decision', ticketKey: clickTicket, resolvedOptionId: 'canary' },
    ])
    const afterClickTicket = await harness.call<{ needsHumanDecision?: boolean; decisionCard?: unknown }>('ticket.get', { key: clickTicket })
    expect(afterClickTicket.decisionCard).toBeUndefined()
    expect(afterClickTicket.needsHumanDecision).toBeFalsy()
    expect(resumedPrompts).toHaveLength(1)
    expect(resumedPrompts[0]).toContain('已决定：灰度发布')

    // 2. Trigger second decision via channel message -> settle by replying in the same Thread with free text.
    const root2 = await harness.call<{ message: ChannelMessage }>('channel.message.post', {
      channelId: projectChannel.id, authorKind: 'user', authorId: 'user', text: '请发起回退分支决策',
    })
    await harness.idle()
    const thread2 = await channels.listThread({ channelId: projectChannel.id, threadRootId: root2.message.id })
    expect(thread2.replies).toHaveLength(1)
    const decisionMsg2 = thread2.replies[0]!
    expect(await harness.call('ticket.get', { key: replyTicket })).toMatchObject({
      needsHumanDecision: true,
      decisionCard: { messageId: decisionMsg2.id, cardIndex: 1 },
    })

    await harness.call('channel.thread.reply', {
      channelId: projectChannel.id,
      threadRootId: root2.message.id,
      authorKind: 'user',
      authorId: 'user',
      text: '先保持现状，明天再合并。',
    })
    await harness.idle()

    const settledMsg2 = await channels.getMessage(projectChannel.id, decisionMsg2.id)
    expect(settledMsg2.cards).toMatchObject([
      { kind: 'ticket', ticketKey: replyTicket },
      { kind: 'decision', ticketKey: replyTicket, resolvedOptionId: 'stale' },
    ])
    const afterReplyTicket = await harness.call<{ needsHumanDecision?: boolean; decisionCard?: unknown }>('ticket.get', { key: replyTicket })
    expect(afterReplyTicket.decisionCard).toBeUndefined()
    expect(afterReplyTicket.needsHumanDecision).toBeFalsy()
    expect(resumedPrompts).toHaveLength(2)
    expect(resumedPrompts[1]).toContain('先保持现状，明天再合并。')
  })

  it('does not broadcast live-run cards posted to the project channel to Telegram, and supports HTML + 400 fallback on decision buttons', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished, { webBaseUrl: () => 'https://wrenyard.example.com' })
    const { peer, channels, projectChannel } = harness
    const { key } = await harness.call<{ key: string }>('ticket.create', { title: 'Verify live-run isolation', project: PROJECT, type: 'task' })

    // Posting a live-run card in the project channel must never push to Telegram.
    await channels.postCard({
      channelId: projectChannel.id,
      authorId: PROJECT_BOT,
      authorKind: 'bot',
      card: { kind: 'live-run', runId: 'run-channel-1', ticketKey: key, actor: 'worker', model: 'stub/model', status: 'running', summary: 'Running in background' },
    })
    for (let turn = 0; turn < 20; turn++) await setImmediate()
    expect(peer.sent).toEqual([])
    expect(await harness.pushes()).toEqual([])

    // Decision with Markdown body context sends HTML + Web link and degrades to plain text on HTTP 400.
    peer.refusals.push({ method: 'sendMessage', nth: 1, status: 400, description: 'Bad Request: can not parse entities' })
    await channels.postMessage({
      channelId: projectChannel.id,
      authorId: PROJECT_BOT,
      authorKind: 'bot',
      text: '**高风险变更**：请确认是否继续。',
      cards: [{
        kind: 'decision',
        decisionId: 'md-fallback',
        ticketKey: key,
        prompt: '是否继续执行？',
        options: [{ id: 'go', label: '继续' }, { id: 'stop', label: '暂停' }],
      }],
    })
    await until(() => peer.sent.length === 2)
    const alicePush = peer.sent.find(sent => sent.body.chat_id === alice.id)!
    const bobPush = peer.sent.find(sent => sent.body.chat_id === bob.id)!
    // Alice's first attempt (HTML) got 400 and fell back to plain text; Bob's succeeded with HTML.
    expect(alicePush.body.parse_mode).toBeUndefined()
    expect(String(alicePush.body.text)).toContain('高风险变更：请确认是否继续。')
    expect(String(alicePush.body.text)).toContain(`https://wrenyard.example.com/ticket/${key}`)
    expect(bobPush.body.parse_mode).toBe('HTML')
    expect(String(bobPush.body.text)).toContain('<b>高风险变更</b>：请确认是否继续。')
    expect(buttonsOf(alicePush.body).map(button => button.text)).toEqual(['继续', '暂停'])
  })
})
