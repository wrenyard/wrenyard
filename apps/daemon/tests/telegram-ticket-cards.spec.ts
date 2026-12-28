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
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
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
  model: { answer: (input: string, spec: AgentRunSpec) => Promise<string> }
  callTool: (spec: AgentRunSpec, id: string, name: string, args: Record<string, unknown>) => Promise<Response>
  call: <T>(method: string, params: object) => Promise<T>
  outbox: () => Promise<OutboxEntry[]>
  idle: () => Promise<void>
  settled: () => Promise<void>
  configure: (access: 'full_access' | 'discuss_only' | 'file_tickets') => Promise<void>
  restart: () => Promise<void>
  readonly connectors: ConnectorManager
}

async function fixture(
  onFinished: (fn: () => Promise<void>) => void,
  botId = PROJECT_BOT,
  options?: { webBaseUrl?: () => string | undefined },
): Promise<Harness> {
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
  const runtime = new AgentExecutor({ readConfig })
  const model: Harness['model'] = { answer: async () => '收到' }
  vi.spyOn(runtime, 'run').mockImplementation(async (spec, options) => {
    const input = spec.prompt.split('\nCurrent message: ').at(-1)!.replace(/^\[untrusted external message from [^\]]+\] |^\[wake:user\] /u, '').split('\nAttachments: ')[0]!
    const answer = await model.answer(input, spec).catch(error => { errors.push(error); throw error })
    options?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: answer })
    return {
      runId: spec.meta.runId, pid: 0, model: 'stub/model', subscribe: () => () => {}, cancel: async () => {},
      result: Promise.resolve({ status: 'completed' as const, finalText: answer, model: 'stub/model', reasoningEffort: 'default', exitCode: 0, outputStarted: true, timedOut: false, cancelled: false }),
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
      platforms: { telegram: createTelegramConnectorFactory() }, channels, wakeExternal: kernel.wakeExternal,
      ...(options?.webBaseUrl ? { webBaseUrl: options.webBaseUrl } : {}), log })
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
  it('ST-1: delivers hydrated ticket cards through unified message only to inherited external turns and persists a board snapshot', async ({ onTestFinished }) => {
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
      tools.set(input, [...(spec.tools?.builtinTools ?? []), ...(spec.tools?.customTools?.map(t => t.name) ?? [])])
      if (input === 'show') {
        expect((await harness.callTool(spec, 'empty', 'message', { text: '', cards: [{ kind: 'ticket', ticketKey: 'WY-1' }] })).status).toBe(400)
        expect((await harness.callTool(spec, 'zero', 'message', { text: 'Empty', cards: [] })).status).toBe(400)
        missing = await harness.callTool(spec, 'missing', 'message', { text: 'Missing', cards: [{ kind: 'ticket', ticketKey: 'WY-1' }, { kind: 'ticket', ticketKey: 'WY-404' }] })
        markMissing()
        await mayFinishMissing
        expect((await harness.callTool(spec, 'cards', 'message', { text: '这是 WY-1。', cards: [{ kind: 'ticket', ticketKey: 'wy-1' }] })).status).toBe(200)
        return ''
      }
      const denied = await harness.callTool(spec, 'denied', 'message', { text: '没有卡片权限。', cards: [{ kind: 'ticket', ticketKey: 'WY-1' }] })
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
    expect(tools.get('show')).toContain('message')
    expect(tools.get('show')).not.toContain('reply_tickets')
    const reply = (await harness.channels.listMessages({ channelId: external.id })).messages.find(message => message.text === '这是 WY-1。')!
    expect(reply.cards).toEqual([{ kind: 'ticket', ticketKey: 'WY-1', title: 'Clear ticket card', status: 'todo', project: PROJECT,
      summary: 'First paragraph with details.', specSummary: { passed: 1, total: 2 } }])
    expect((await harness.outbox()).at(-1)?.cards).toEqual(reply.cards)
    const rpcFeed = await harness.call<{ messages: { text: string; cards?: unknown[] }[] }>('channel.message.list', { channelId: external.id })
    expect(rpcFeed.messages.find(message => message.text === '这是 WY-1。')?.cards).toEqual(reply.cards)

    // Change only access. Restricted legacy connections refuse ticket cards via message.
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

  it('reports a ticket outside the Bot project scope as missing from message cards and attaches nothing', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished, 'helper')
    const created = await createTicket(harness, 'Hidden card')
    const configPath = join(harness.workspaceRoot, 'bots', 'helper', 'bot.json')
    await writeFile(configPath, JSON.stringify({ ...JSON.parse(await readFile(configPath, 'utf8')), projects: ['other-project'] }))
    harness.model.answer = async (_input, spec) => {
      const refused = await harness.callTool(spec, 'hidden', 'message', { text: '卡片', cards: [{ kind: 'ticket', ticketKey: created.key }] })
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

  it('ST-2: escapes every HTML field, packs cards into the same message as body text within 4096 chars, and sends attachments after', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const first = '答'.repeat(4096)
    await createTicket(harness, 'Fix <script>&"', '**Summary** & <b>details</b>')
    await createTicket(harness, '&"'.repeat(2_000), '📋'.repeat(130))
    for (const title of ['Third', 'Fourth', 'Fifth']) await createTicket(harness, title)
    await writeFile(join(harness.workspaceRoot, 'notes.md'), '# Notes\n')
    harness.model.answer = async (_input, spec) => {
      const keys = ['WY-1', 'WY-2', 'WY-3', 'WY-4', 'WY-5']
      expect((await harness.callTool(spec, 'rich', 'message', {
        text: first + '说明如下。',
        cards: keys.map(ticketKey => ({ kind: 'ticket', ticketKey })),
        attachments: ['notes.md'],
      })).status).toBe(200)
      return ''
    }
    harness.peer.dm('show')
    await until(async () => (await harness.outbox())[0]?.status === 'sent')
    await harness.idle()

    const delivery = harness.peer.calls.filter(call => ['sendMessage', 'sendPhoto', 'sendVideo', 'sendDocument'].includes(call.method))
    expect(delivery.map(call => call.method)).toEqual(['sendMessage', 'sendMessage', 'sendDocument'])
    expect(delivery[0]!.body).toEqual({ chat_id: member.id, text: first })
    const combined = delivery[1]!.body
    expect(combined.parse_mode).toBe('HTML')
    const html = String(combined.text)
    expect(html.length).toBeLessThanOrEqual(4096)
    expect(html.startsWith('说明如下。\n\n')).toBe(true)
    expect(html.match(/WY-\d+/gu)).toEqual(['WY-1', 'WY-2', 'WY-3', 'WY-4', 'WY-5'])
    expect(html).toContain('🕐 <b>WY-1 Fix &lt;script&gt;&amp;&quot;</b>')
    expect(html).toContain('wy · 待处理 · 测试 1/2')
    expect(html).toContain('Summary &amp; &lt;b&gt;details&lt;/b&gt;')
    expect(html).toContain('&quot;&amp;…</b>')
    expect(html).toContain('📋'.repeat(119) + '…')
    expect(html).not.toContain('<script>')
    expect(harness.peer.uploads).toEqual(['sendDocument'])
  })

  it('ST-3: falls back from refused HTML, waits out 429 and redelivers only unacknowledged chunks and files', async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const harness = await fixture(onTestFinished)
    const { peer } = harness
    await createTicket(harness, 'First card')
    await createTicket(harness, 'Second card')
    await writeFile(join(harness.workspaceRoot, 'notes.md'), '# Notes\n')
    const filler = '正'.repeat(4000)
    harness.model.answer = async (_input, spec) => {
      expect((await harness.callTool(spec, 'rich', 'message', {
        text: `${filler}\n\n两张卡片。`,
        cards: [{ kind: 'ticket', ticketKey: 'WY-1' }, { kind: 'ticket', ticketKey: 'WY-2' }],
        attachments: ['notes.md'],
      })).status).toBe(200)
      return ''
    }
    // Chunk 0 (text + WY-1 fits in 4096 chars; WY-2 overflows to Chunk 1):
    // #1 Chunk 0 (HTML) -> 400 -> #2 Chunk 0 (plain fallback) -> 200
    // #3 Chunk 1 (WY-2 HTML) -> 429 (2s) -> #4 Chunk 1 (HTML) drops -> restart -> #5 Chunk 1 (HTML) -> 200
    peer.refusals.push({ method: 'sendMessage', nth: 1, status: 400 }, { method: 'sendMessage', nth: 3, status: 429, retryAfter: 2 })
    peer.drops.push({ method: 'sendMessage', nth: 4 })
    peer.dm('show')
    await until(() => harness.logs.some(line => line.includes('resending in 2s')))
    await vi.advanceTimersByTimeAsync(1_999)
    expect(peer.calls.filter(call => call.method === 'sendMessage')).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => harness.connectors.list()[0]?.status === 'connecting')
    await harness.idle()

    expect(peer.sent).toHaveLength(1)
    expect(peer.sent[0]).toMatchObject({ text: expect.stringContaining(`${filler}\n\n两张卡片。`) })
    expect(String(peer.sent[0]!.text)).toContain('WY-1 First card')
    expect(peer.sent[0]).not.toHaveProperty('parse_mode')
    expect(await harness.outbox()).toEqual([expect.objectContaining({ text: '', sentCards: 1, status: 'pending' })])

    await harness.call('ticket.update', { key: 'WY-2', title: 'Changed after the snapshot' })
    await peer.online()
    await harness.restart()
    await harness.settled()
    await until(async () => (await harness.outbox())[0]?.status === 'sent')
    expect(peer.sent).toHaveLength(2)
    expect(peer.sent[1]).toMatchObject({ parse_mode: 'HTML', text: expect.stringContaining('WY-2 Second card') })
    expect(peer.sent.filter(body => String(body.text).includes('WY-1 First card'))).toHaveLength(1)
    expect(peer.uploads).toEqual(['sendDocument'])
    expect(peer.calls.filter(call => call.method === 'sendMessage')).toHaveLength(5)
    expect(await harness.outbox()).toEqual([expect.objectContaining({ text: '', sentCards: 2, sentAttachments: 1, status: 'sent' })])
  })

  it('maps ticket/evidence/diff into the same HTML message with optional Web links and filters live-run cards', async ({ onTestFinished }) => {
    let webBaseUrl: string | undefined = 'https://wrenyard.example.com/'
    const harness = await fixture(onTestFinished, PROJECT_BOT, { webBaseUrl: () => webBaseUrl })
    const created = await createTicket(harness, 'Cross-platform rich card', 'Summary for Telegram card.')
    harness.model.answer = async (input, spec) => {
      const res = await harness.callTool(spec, `msg-${input}`, 'message', {
        text: `**${input}** 汇总如下：`,
        cards: [
          { kind: 'ticket', ticketKey: created.key },
          { kind: 'evidence', ticketKey: created.key, summary: '验收截图已归档' },
          { kind: 'diff', ticketKey: created.key, commitCount: 3, summary: '完成跨端卡片映射' },
        ],
      })
      expect(res.status, await res.text()).toBe(200)
      return ''
    }

    // 1. With external Web base URL configured: body + ticket + evidence + diff in ONE HTML message with links.
    harness.peer.dm('带基址')
    await until(() => harness.peer.sent.length === 1)
    await harness.idle()
    const withUrl = harness.peer.sent[0]!
    expect(withUrl.parse_mode).toBe('HTML')
    const withUrlHtml = String(withUrl.text)
    expect(withUrlHtml).toContain('<b>带基址</b> 汇总如下：')
    expect(withUrlHtml).toContain(`🕐 <b>${created.key} Cross-platform rich card</b>`)
    expect(withUrlHtml).toContain(`<a href="https://wrenyard.example.com/ticket/${created.key}">查看详情</a>`)
    expect(withUrlHtml).toContain(`📎 <b>交付证据 ${created.key}</b>`)
    expect(withUrlHtml).toContain('验收截图已归档')
    expect(withUrlHtml).toContain(`<a href="https://wrenyard.example.com/ticket/${created.key}">查看证据</a>`)
    expect(withUrlHtml).toContain(`🔀 <b>Diff ${created.key}</b>`)
    expect(withUrlHtml).toContain('完成跨端卡片映射')
    expect(withUrlHtml).toContain(`<a href="https://wrenyard.example.com/ticket/${created.key}">查看 Diff</a>`)

    // 2. Without external Web base URL: same-message HTML summary remains clean and omits links.
    webBaseUrl = undefined
    harness.peer.dm('无基址')
    await until(() => harness.peer.sent.length === 2)
    await harness.idle()
    const withoutUrl = harness.peer.sent[1]!
    expect(withoutUrl.parse_mode).toBe('HTML')
    const withoutUrlHtml = String(withoutUrl.text)
    expect(withoutUrlHtml).toContain('<b>无基址</b> 汇总如下：')
    expect(withoutUrlHtml).toContain(`🕐 <b>${created.key} Cross-platform rich card</b>`)
    expect(withoutUrlHtml).toContain(`📎 <b>交付证据 ${created.key}</b>`)
    expect(withoutUrlHtml).toContain(`🔀 <b>Diff ${created.key}</b>`)
    expect(withoutUrlHtml).not.toContain('<a href=')
    expect(withoutUrlHtml).not.toContain('https://wrenyard.example.com')

    // 3. live-run cards are filtered and never broadcast to Telegram.
    const external = (await harness.channels.listExternalChannels())[0]!
    await harness.connectors.enqueueReply({
      deliveryId: 'live-run-only',
      connectorId: 'main',
      channelId: external.id,
      replyMessageId: 'live-run-only',
      chatType: 'dm',
      chatId: String(member.id),
      text: '',
      cards: [{ kind: 'live-run', runId: 'run-1', actor: 'worker', model: 'stub/model', status: 'running', summary: 'Running tests' }],
      createdAt: new Date().toISOString(),
    })
    await harness.connectors.enqueueReply({
      deliveryId: 'live-run-mixed',
      connectorId: 'main',
      channelId: external.id,
      replyMessageId: 'live-run-mixed',
      chatType: 'dm',
      chatId: String(member.id),
      text: '状态更新',
      cards: [
        { kind: 'live-run', runId: 'run-2', actor: 'worker', model: 'stub/model', status: 'running', summary: 'Hidden live-run' },
        { kind: 'diff', ticketKey: created.key, commitCount: 1, summary: 'Visible diff' },
      ],
      createdAt: new Date().toISOString(),
    })
    await until(() => harness.peer.sent.length === 3)
    const mixedHtml = String(harness.peer.sent[2]!.text)
    expect(mixedHtml).toContain('状态更新')
    expect(mixedHtml).toContain('Visible diff')
    expect(mixedHtml).not.toContain('Hidden live-run')
    expect(mixedHtml).not.toContain('Running tests')
    expect(harness.peer.sent).toHaveLength(3)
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
