// Loopback Bot API and board-backed external replies for rich ticket references, spec section 5.4.
import type { TicketCardPayload } from '@wrenyard/protocol/channel'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { hostname, tmpdir } from 'node:os'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService, type PiLaunchSpec } from '../lib/daemon/execution/pi-runtime-service.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { writeConnectorsConfig } from '../lib/daemon/services/bot-agents/connectors/config.mts'
import { createConnectorManager, type ConnectorManager } from '../lib/daemon/services/bot-agents/connectors/manager.mts'
import { createTelegramConnectorFactory } from '../lib/daemon/services/bot-agents/connectors/telegram.mts'
import type { OutboxEntry } from '../lib/daemon/services/bot-agents/connectors/types.mts'
import { once } from 'node:events'
import { WebSocketServer } from 'ws'
import { createWeComConnectorFactory } from '../lib/daemon/services/bot-agents/connectors/wecom.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

const TOKEN = '7000000000:AAE-synthetic-telegram-token-never-log'
const PROJECT = 'wy'
const PROJECT_BOT = 'wy-bot'
const bot = { id: 900, is_bot: true, first_name: 'Owner', username: 'owner_bot' }
const member = { id: 1001, is_bot: false, first_name: 'Alice', username: 'alice' }
const ipc = { transport: 'ipc' }

async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  while (!await condition()) await setImmediate()
}

type Body = Record<string, unknown>

/** Only the Bot API methods used by these replies; refused and dropped calls remain in `calls`. */
class TelegramPeer {
  private readonly server: Server = createServer((req, res) => { void this.handle(req, res) })
  private port = 0
  private held: ServerResponse[] = []
  private queued: object[] = []
  private updateId = 100
  private messageId = 500
  base = ''
  calls: { method: string; body: Body }[] = []
  sent: Body[] = []
  uploads: string[] = []
  refusals: { method: string; nth: number; status: number; retryAfter?: number }[] = []
  drops: { method: string; nth: number }[] = []
  unexpected: string[] = []

  get polling(): number { return this.held.length }

  async listen(): Promise<void> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
    this.port = (this.server.address() as AddressInfo).port
    this.base = `http://127.0.0.1:${this.port}`
  }

  dm(text: string): void {
    const update = { update_id: ++this.updateId, message: { message_id: ++this.messageId, from: member,
      chat: { id: member.id, type: 'private' }, text } }
    const waiting = this.held.shift()
    if (waiting) this.reply(waiting, 200, { ok: true, result: [update] })
    else this.queued.push(update)
  }

  async offline(): Promise<void> {
    this.server.closeAllConnections()
    if (this.server.listening) await new Promise<void>(resolve => this.server.close(() => resolve()))
  }

  async online(): Promise<void> {
    this.held = []
    await new Promise<void>(resolve => this.server.listen(this.port, '127.0.0.1', resolve))
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/u.exec(new URL(req.url ?? '/', 'http://telegram.invalid').pathname)
    if (!match) {
      this.unexpected.push(req.url ?? '')
      res.writeHead(404).end()
      return
    }
    const method = match[2]!
    const raw = await readRaw(req)
    const body = raw.length && String(req.headers['content-type']).startsWith('application/json') ? JSON.parse(raw.toString('utf8')) as Body : {}
    const nth = this.calls.filter(call => call.method === method).length + 1
    this.calls.push({ method, body })
    if (this.drops.some(item => item.method === method && item.nth === nth)) {
      res.destroy()
      void this.offline()
      return
    }
    const refusal = this.refusals.find(item => item.method === method && item.nth === nth)
    if (refusal) {
      this.reply(res, refusal.status, { ok: false, error_code: refusal.status,
        ...(refusal.retryAfter === undefined ? {} : { parameters: { retry_after: refusal.retryAfter } }) })
      return
    }
    switch (method) {
      case 'getMe': return this.reply(res, 200, { ok: true, result: bot })
      case 'getUpdates': {
        this.held.push(res)
        res.on('close', () => { if (!res.writableFinished) this.held = this.held.filter(held => held !== res) })
        if (this.queued.length) {
          this.held = this.held.filter(held => held !== res)
          this.reply(res, 200, { ok: true, result: this.queued.splice(0) })
        }
        return
      }
      case 'sendMessage':
        this.sent.push(body)
        return this.reply(res, 200, { ok: true, result: { message_id: ++this.messageId } })
      case 'sendPhoto': case 'sendVideo': case 'sendDocument':
        this.uploads.push(method)
        return this.reply(res, 200, { ok: true, result: { message_id: ++this.messageId } })
      case 'sendChatAction': return this.reply(res, 200, { ok: true, result: true })
      default:
        this.unexpected.push(method)
        return this.reply(res, 404, { ok: false, error_code: 404 })
    }
  }

  private reply(res: ServerResponse, status: number, payload: unknown): void {
    if (res.destroyed) return
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(payload))
  }

  async close(): Promise<void> {
    this.server.closeAllConnections()
    if (this.server.listening) await new Promise<void>(resolve => this.server.close(() => resolve()))
  }
}

async function readRaw(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

interface Harness {
  peer: TelegramPeer
  channels: ChannelStore
  workspaceRoot: string
  logs: string[]
  model: { answer: (input: string, spec: PiLaunchSpec) => Promise<string> }
  callTool: (spec: PiLaunchSpec, id: string, name: string, args: Record<string, unknown>) => Promise<Response>
  call: <T>(method: string, params: object) => Promise<T>
  outbox: () => Promise<OutboxEntry[]>
  idle: () => Promise<void>
  settled: () => Promise<void>
  configure: (access: 'full_access' | 'discuss_only' | 'file_tickets') => Promise<void>
  restart: () => Promise<void>
  readonly connectors: ConnectorManager
}

async function fixture(onFinished: (fn: () => Promise<void>) => void, botId = PROJECT_BOT): Promise<Harness> {
  const peer = new TelegramPeer()
  await peer.listen()
  const root = await mkdtemp(join(tmpdir(), 'telegram-ticket-cards-'))
  const workspaceRoot = join(root, 'workspace')
  const workspaceBotsDir = join(workspaceRoot, 'bots')
  const configDir = join(root, 'config')
  const stateRoot = join(root, 'state')
  const connectorsPath = join(configDir, 'connectors.json')
  const connectorsStatePath = join(stateRoot, 'connectors', 'state.json')
  const logs: string[] = []
  const errors: unknown[] = []
  const log = (level: string, message: string) => { logs.push(`${level} ${message}`) }
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  await mkdir(join(workspaceRoot, 'projects', PROJECT), { recursive: true })
  await writeFile(join(workspaceRoot, 'projects', PROJECT, `${PROJECT}.wyproj`), JSON.stringify({
    name: PROJECT, displayName: '演示项目', description: 'Synthetic project for ticket cards', hosts: { [hostname()]: join(root, 'checkouts', PROJECT) },
  }))
  await mkdir(workspaceBotsDir, { recursive: true })
  await createBotDirectory(join(workspaceBotsDir, 'helper'), { name: 'Helper', body: 'Discuss requests.' }, true, {})
  const entry = { id: 'main', platform: 'telegram', botId, access: 'full_access',
    members: [{ id: String(member.id), displayName: 'Alice' }], enabled: true,
    credentials: { token: TOKEN, apiBaseUrl: peer.base } }
  await writeConnectorsConfig(connectorsPath, [entry])
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspaceRoot },
    models: { default: { model: 'stub/model' } } }, { configDir })
  const runtime = new PiRuntimeService({ readConfig })
  const model: Harness['model'] = { answer: async () => '收到' }
  vi.spyOn(runtime, 'launch').mockImplementation(async (spec, options) => {
    const input = spec.prompt.split('\nCurrent message: ').at(-1)!.replace(/^\[untrusted external message from [^\]]+\] |^\[wake:user\] /u, '').split('\nAttachments: ')[0]!
    const answer = await model.answer(input, spec).catch(error => { errors.push(error); throw error })
    options?.onEvent?.({ type: 'record', runId: spec.runId, attempt: 0,
      record: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: answer }] } } })
    return {
      runId: spec.runId, pid: 0, model: 'stub/model', subscribe: () => () => {}, kill: async () => {},
      wait: async () => ({ model: 'stub/model', reasoningEffort: 'default', exitCode: 0, outputStarted: true, timedOut: false, cancelled: false }),
    }
  })
  const channels = new ChannelStore({ workspaceRoot, stateRoot })
  const rpc = new RpcRouter()
  registerProjectHandlers(rpc, { workspaceRoot })
  const bridge = new ChannelTicketBridge(workspaceRoot, channels, error => { errors.push(error) })
  const tickets = new TicketRouterService(workspaceRoot, readConfig, await fixedBudget(), runtime, bridge)
  registerTicketHandlers(rpc, tickets, runtime, readConfig)
  await channels.reconcileProjectChannels([PROJECT])
  let kernel: BotAgentKernel
  let connectors: ConnectorManager
  const startAgents = async () => {
    kernel = createBotAgentKernel({ workspaceRoot, workspaceBotsDir, deviceBotsDir: join(configDir, 'bots'), stateDir: join(stateRoot, 'bots'),
      piRuntime: runtime, readConfig, rpc, channels, log })
    await kernel.ensureProjectBot(PROJECT)
    connectors = createConnectorManager({ configPath: connectorsPath, stateDir: join(stateRoot, 'connectors'),
      platforms: { telegram: createTelegramConnectorFactory() }, channels, wakeExternal: kernel.wakeExternal, log })
    kernel.attachConnectors(connectors)
    registerAgentHandlers(rpc, { kernel })
    registerChannelHandlers(rpc, channels, bridge, kernel.channelActivity)
    await kernel.start()
  }
  await startAgents()
  const harness: Harness = {
    peer, channels, workspaceRoot, logs, model,
    callTool: (spec, id, name, args) => fetch(spec.env!.WRENYARD_BOT_TOOL_URL!, {
      method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
      body: JSON.stringify({ id, name, arguments: JSON.stringify(args) }),
    }),
    call: (method, params) => rpc.invoke(method as never, params as never, ipc) as Promise<never>,
    outbox: async () => {
      const raw = await readFile(connectorsStatePath, 'utf8').catch(() => '')
      return raw ? (JSON.parse(raw) as { outbox: OutboxEntry[] }).outbox : []
    },
    idle: () => until(() => !kernel.busy && !kernel.list().some(bot => bot.queued)),
    settled: async () => {
      await until(() => connectors.list()[0]?.status === 'connected')
      await until(() => peer.polling === 1)
    },
    restart: async () => {
      await connectors.stop()
      await kernel.stop()
      await startAgents()
    },
    configure: async access => {
      const connection = { ...entry, access }
      await writeConnectorsConfig(connectorsPath, [connection])
      await connectors.reload()
    },
    get connectors() { return connectors },
  }
  onFinished(async () => {
    await connectors.stop()
    await kernel.stop()
    await tickets.stop()
    await peer.close()
    await rm(root, { recursive: true, force: true })
    vi.unstubAllEnvs()
    expect(peer.unexpected).toEqual([])
    expect(peer.calls.some(call => call.method === 'setChatMenuButton')).toBe(false)
    expect(peer.calls.every(call => !('reply_markup' in call.body))).toBe(true)
    expect(JSON.stringify(peer.calls.map(call => call.body))).not.toContain('web_app')
    expect(logs.join('\n')).not.toContain(TOKEN)
    expect(errors).toEqual([])
  })
  await harness.settled()
  return harness
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function createTicket(harness: Harness, title: string, description = 'Ticket summary.') {
  return harness.call<{ key: string }>('ticket.create', { project: PROJECT, title, description, spec_tests: [
    { feature: 'Cards', rule: 'Snapshot', example: 'Read the card', kind: 'example', status: 'passed' },
    { feature: 'Cards', rule: 'Delivery', example: 'Deliver the card', kind: 'example', status: 'pending' },
  ] })
}

describe('Telegram ticket cards', () => {
  it('ST-1: offers reply_tickets only to the inherited external turn and persists a board snapshot after a valid call', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished, 'helper')
    const { peer, model } = harness
    const created = await createTicket(harness, 'Clear ticket card', '## Goal\n\n**First paragraph** with [details](https://example.org).\n\nSecond paragraph is not in the summary.')
    expect(created.key).toBe('WY-1')
    const tools = new Map<string, readonly string[]>()
    let missing!: Response
    let markMissing!: () => void
    let finishMissing!: () => void
    const missingCalled = new Promise<void>(resolve => { markMissing = resolve })
    const mayFinishMissing = new Promise<void>(resolve => { finishMissing = resolve })
    model.answer = async (input, spec) => {
      tools.set(input, spec.bot?.tools ?? [])
      if (input === 'show') {
        for (const keys of [[], Array(6).fill('WY-1')]) {
          expect((await harness.callTool(spec, `count-${keys.length}`, 'reply_tickets', { keys })).status).toBe(400)
        }
        missing = await harness.callTool(spec, 'missing', 'reply_tickets', { keys: ['WY-1', 'WY-404'] })
        markMissing()
        await mayFinishMissing
        expect((await harness.callTool(spec, 'cards', 'reply_tickets', { keys: ['wy-1'] })).status).toBe(200)
        return '这是 WY-1。'
      }
      const denied = await harness.callTool(spec, 'denied', 'reply_tickets', { keys: ['WY-1'] })
      expect(denied.status).toBe(400)
      return '没有卡片工具。'
    }

    peer.dm('show')
    await missingCalled
    expect(missing.status).toBe(400)
    expect(await missing.text()).toContain('Ticket WY-404 does not exist')
    const external = (await harness.channels.listExternalChannels())[0]!
    expect((await harness.channels.listMessages({ channelId: external.id })).messages).toHaveLength(1)
    expect(await harness.outbox()).toEqual([])
    expect(peer.sent).toEqual([])
    finishMissing()
    await until(async () => (await harness.outbox())[0]?.status === 'sent')
    await harness.idle()
    expect(tools.get('show')).toContain('reply_tickets')
    const reply = (await harness.channels.listMessages({ channelId: external.id })).messages.find(message => message.text === '这是 WY-1。')!
    expect(reply.cards).toEqual([{ kind: 'ticket', ticketKey: 'WY-1', title: 'Clear ticket card', status: 'todo', project: PROJECT,
      summary: 'First paragraph with details.', specSummary: { passed: 1, total: 2 } }])
    expect((await harness.outbox()).at(-1)?.cards).toEqual(reply.cards)
    const rpcFeed = await harness.call<{ messages: { text: string; cards?: unknown[] }[] }>('channel.message.list', { channelId: external.id })
    expect(rpcFeed.messages.find(message => message.text === '这是 WY-1。')?.cards).toEqual(reply.cards)

    // Change only access. Binding the same Bot must not give restricted turns its card tool.
    for (const access of ['discuss_only', 'file_tickets'] as const) {
      await harness.configure(access)
      await harness.settled()
      peer.dm(access)
      await until(() => tools.has(access))
      await harness.idle()
      expect(tools.get(access)).not.toContain('reply_tickets')
      const messages = (await harness.channels.listMessages({ channelId: external.id })).messages
      expect(messages.at(-1)?.cards).toBeUndefined()
    }
  })

  it('reports a ticket outside the Bot project scope as missing from reply_tickets and attaches nothing', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished, 'helper')
    const created = await createTicket(harness, 'Hidden card')
    const configPath = join(harness.workspaceRoot, 'bots', 'helper', 'bot.json')
    await writeFile(configPath, JSON.stringify({ ...JSON.parse(await readFile(configPath, 'utf8')), projects: ['other-project'] }))
    harness.model.answer = async (_input, spec) => {
      const refused = await harness.callTool(spec, 'hidden', 'reply_tickets', { keys: [created.key] })
      expect(refused.status).toBe(400)
      expect(await refused.text()).toBe(`Ticket ${created.key} does not exist.`)
      return '没有可附带的卡片。'
    }
    harness.peer.dm('hidden')
    await until(() => harness.peer.sent.length > 0)
    await harness.idle()
    const external = (await harness.channels.listExternalChannels())[0]!
    expect((await harness.channels.listMessages({ channelId: external.id })).messages.at(-1)?.cards).toBeUndefined()
  })

  it('ST-2: escapes every HTML field and sends text, card and attachment in that order', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const first = '答'.repeat(4096)
    await createTicket(harness, 'Fix <script>&"', '**Summary** & <b>details</b>')
    await createTicket(harness, '&"'.repeat(2_000), '📋'.repeat(130))
    for (const title of ['Third', 'Fourth', 'Fifth']) await createTicket(harness, title)
    await writeFile(join(harness.workspaceRoot, 'notes.md'), '# Notes\n')
    harness.model.answer = async (_input, spec) => {
      const keys = ['WY-1', 'WY-2', 'WY-3', 'WY-4', 'WY-5']
      expect((await harness.callTool(spec, 'cards', 'reply_tickets', { keys })).status).toBe(200)
      expect((await harness.callTool(spec, 'files', 'reply_files', { paths: ['notes.md'] })).status).toBe(200)
      return first + '说明如下。'
    }
    harness.peer.dm('show')
    await until(async () => (await harness.outbox())[0]?.status === 'sent')
    await harness.idle()

    const delivery = harness.peer.calls.filter(call => ['sendMessage', 'sendPhoto', 'sendVideo', 'sendDocument'].includes(call.method))
    expect(delivery.map(call => call.method)).toEqual([...Array(7).fill('sendMessage'), 'sendDocument'])
    const cards = delivery.slice(2, -1).map(call => call.body)
    expect(cards.every(body => body.parse_mode === 'HTML' && String(body.text).length <= 4096)).toBe(true)
    expect(cards.map(body => String(body.text).match(/WY-\d+/u)?.[0])).toEqual(['WY-1', 'WY-2', 'WY-3', 'WY-4', 'WY-5'])
    expect(cards[1]!.text).toContain('&quot;&amp;…</b>')
    expect(String(cards[1]!.text).split('\n').at(-1)).toBe('📋'.repeat(119) + '…')
    expect(delivery[0]!.body).toEqual({ chat_id: member.id, text: first })
    expect(delivery[1]!.body).toEqual({ chat_id: member.id, text: '说明如下。' })
    expect(delivery[2]!.body.parse_mode).toBe('HTML')
    const html = String(delivery[2]!.body.text)
    expect(html).toContain('🕐 <b>WY-1 Fix &lt;script&gt;&amp;&quot;</b>')
    expect(html).toContain('wy · 待处理 · 测试 1/2')
    expect(html).toContain('Summary &amp; &lt;b&gt;details&lt;/b&gt;')
    expect(html).not.toContain('<script>')
    expect(harness.peer.uploads).toEqual(['sendDocument'])
  })

  it('ST-3: falls back from refused HTML, waits out 429 and redelivers only unacknowledged cards and files', async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const harness = await fixture(onTestFinished)
    const { peer } = harness
    await createTicket(harness, 'First card')
    await createTicket(harness, 'Second card')
    await writeFile(join(harness.workspaceRoot, 'notes.md'), '# Notes\n')
    harness.model.answer = async (_input, spec) => {
      expect((await harness.callTool(spec, 'cards', 'reply_tickets', { keys: ['WY-1', 'WY-2'] })).status).toBe(200)
      expect((await harness.callTool(spec, 'files', 'reply_files', { paths: ['notes.md'] })).status).toBe(200)
      return '两张卡片。'
    }
    peer.refusals.push({ method: 'sendMessage', nth: 2, status: 400 }, { method: 'sendMessage', nth: 4, status: 429, retryAfter: 2 })
    peer.drops.push({ method: 'sendMessage', nth: 5 })
    peer.dm('show')
    await until(() => harness.logs.some(line => line.includes('resending in 2s')))
    await vi.advanceTimersByTimeAsync(1_999)
    expect(peer.calls.filter(call => call.method === 'sendMessage')).toHaveLength(4)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => harness.connectors.list()[0]?.status === 'connecting')
    await harness.idle()

    expect(peer.sent).toHaveLength(2)
    expect(peer.sent[0]).toMatchObject({ text: '两张卡片。' })
    expect(peer.sent[1]).toMatchObject({ text: expect.stringContaining('WY-1 First card') })
    expect(peer.sent[1]).not.toHaveProperty('parse_mode')
    expect(await harness.outbox()).toEqual([expect.objectContaining({ text: '', sentCards: 1, status: 'pending' })])

    await harness.call('ticket.update', { key: 'WY-2', title: 'Changed after the snapshot' })
    await peer.online()
    await harness.restart()
    await harness.settled()
    await until(async () => (await harness.outbox())[0]?.status === 'sent')
    expect(peer.sent).toHaveLength(3)
    expect(peer.sent[2]).toMatchObject({ parse_mode: 'HTML', text: expect.stringContaining('WY-2 Second card') })
    expect(peer.sent.filter(body => String(body.text).includes('WY-1 First card'))).toHaveLength(1)
    expect(peer.uploads).toEqual(['sendDocument'])
    expect(peer.calls.filter(call => call.method === 'sendMessage')).toHaveLength(6)
    expect(await harness.outbox()).toEqual([expect.objectContaining({ text: '', sentCards: 2, sentAttachments: 1, status: 'sent' })])
  })

  it('ST-4: sends plain ticket lines to WeCom after the reply', async ({ onTestFinished }) => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await once(server, 'listening')
    const replies: string[] = []
    server.on('connection', socket => socket.on('message', data => {
      const { cmd, headers, body } = JSON.parse(data.toString())
      if (cmd === 'aibot_send_msg') replies.push(body.markdown.content)
      socket.send(JSON.stringify({ headers, errcode: 0 }))
    }))
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
    const connector = createWeComConnectorFactory({ url })({ id: 'demo', platform: 'wecom', botId: 'helper', members: [],
      credentials: { botId: 'demo', secret: 'synthetic' }, enabled: true }, { stateDir: '', now: Date.now, log: () => {} })
    onTestFinished(async () => {
      await connector.stop()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })
    await connector.start({ onMessage: async () => {}, onStatusChange: () => {} })
    await until(() => connector.status().status === 'connected')
    const card: TicketCardPayload = { kind: 'ticket', ticketKey: 'WY-1', title: '卡片 <标题>', status: 'done', project: PROJECT,
      summary: '摘要 & 说明', specSummary: { passed: 2, total: 2 } }
    await connector.send({ deliveryId: 'example', chatType: 'dm', chatId: 'member', text: '正文', cards: [card],
      attachments: [{ name: 'notes.md', mime: 'text/markdown', path: 'notes.md' }] })
    expect(replies).toEqual([[
      '正文', '✅ WY-1 卡片 <标题>', 'wy · 已完成 · 测试 2/2', '摘要 & 说明', '附件请在工坊查看：notes.md',
    ].join('\n')])
  })
})
