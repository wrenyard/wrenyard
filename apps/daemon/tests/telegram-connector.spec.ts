// Loopback peer for https://core.telegram.org/bots/api
import type { AgentConnectorSummary, AgentPermissionsListResult } from '@wrenyard/protocol/agent'
import type { ChannelMessage } from '@wrenyard/protocol/channel'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { crc32, deflateSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { writeConnectorsConfig } from '../lib/daemon/services/bot-agents/connectors/config.mts'
import { createConnectorManager, type ConnectorManager } from '../lib/daemon/services/bot-agents/connectors/manager.mts'
import { createTelegramConnectorFactory } from '../lib/daemon/services/bot-agents/connectors/telegram.mts'
import { UNAUTHORIZED_EXTERNAL_REPLY } from '../lib/daemon/services/bot-agents/connectors/types.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const TOKEN = '7000000000:AAE-synthetic-telegram-token-never-log'
const bot = { id: 900, is_bot: true, first_name: 'Helper', username: 'helper_bot' }
const member = { id: 1001, is_bot: false, first_name: 'Alice', username: 'alice' }
const stranger = { id: 2002, is_bot: false, first_name: 'Mallory' }
const group = { id: -10020, type: 'supergroup', title: '需求讨论群' }
const ipc = { transport: 'ipc' }

// Allow real loopback and file I/O to complete without advancing protocol timers.
async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  while (!await condition()) await setImmediate()
}

type Body = Record<string, unknown>
interface Recorded { method: string; body: Body; at: number }

/** The parts of one `multipart/form-data` upload, as the Bot API reads them. */
function readMultipart(contentType: string, body: Buffer): { fields: Record<string, string>; file?: { field: string; name: string; mime: string; data: Buffer } } {
  const delimiter = Buffer.from(`--${/boundary=(.+)$/u.exec(contentType)?.[1] ?? ''}`)
  const fields: Record<string, string> = {}
  let file: { field: string; name: string; mime: string; data: Buffer } | undefined
  const parts: Buffer[] = []
  // Each part runs from behind one delimiter to the CRLF in front of the next; the last delimiter closes with `--`.
  for (let at = body.indexOf(delimiter); at >= 0; at = body.indexOf(delimiter, at + delimiter.length)) {
    const next = body.indexOf(delimiter, at + delimiter.length)
    parts.push(body.subarray(at + delimiter.length + 2, next < 0 ? undefined : next - 2))
  }
  for (const part of parts) {
    const split = part.indexOf('\r\n\r\n')
    if (split < 0) continue
    const lines = part.subarray(0, split).toString('utf8').split('\r\n')
    const disposition = /Content-Disposition: form-data; name="([^"]+)"(?:; filename="([^"]+)")?/u.exec(lines[0] ?? '')
    const data = part.subarray(split + 4)
    if (!disposition) continue
    if (disposition[2]) file = { field: disposition[1]!, name: disposition[2]!, mime: /Content-Type: (.+)$/u.exec(lines[1] ?? '')?.[1] ?? '', data }
    else fields[disposition[1]!] = data.toString('utf8')
  }
  return { fields, ...(file && { file }) }
}

/** A minimal baseline JPEG of 40x32 pixels: the header readers and the payload check of the workshop accept it. */
const JPEG = Buffer.from(
  'ffd8ffe000104a46494600010100000100010000' + 'ffc0000b080020002801011100' + 'ffda0008010100003f0000' + 'ffd9', 'hex')
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n')

/** A minimal MP4: an `ftyp`, a `moov` and an `mdat` box, which is what the workshop checks for. */
const MP4 = Buffer.from('000000106674797069736f6d00000000' + '00000008666d6f76' + '000000086d646174', 'hex')

/** A 2x2 opaque PNG, encoded here so the test needs no image tooling. */
const PNG = (() => {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, crc])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(2, 0)
  header.writeUInt32BE(2, 4)
  header[8] = 8
  header[9] = 2
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(6, 0x40)])
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.concat([row, row]))), chunk('IEND', Buffer.alloc(0))])
})()

/** The Bot API as far as the adapter uses it: one scripted response per method, updates on demand. */
class TelegramPeer {
  private readonly server: Server = createServer((req, res) => { void this.handle(req, res) })
  base = ''
  private port = 0
  /** Every Bot API call in arrival order. */
  calls: Recorded[] = []
  /** Bodies of the messages Telegram accepted, in order. */
  sent: Body[] = []
  /** Files uploaded with sendPhoto, sendVideo or sendDocument, in order. */
  uploads: { method: string; chatId: string; field: string; name: string; mime: string; data: Buffer }[] = []
  /** Files a `file_id` resolves to; one without `path` is above the Bot API download limit. */
  files = new Map<string, { path?: string; data?: Buffer }>()
  /** The paths of every file download requested. */
  downloads: string[] = []
  /** Drop the connection and go offline when the n-th call of a method arrives. */
  drops: { method: string; nth: number }[] = []
  /** Every sendChatAction with its arrival time. */
  actions: Recorded[] = []
  /** The offset of every long poll; undefined when the adapter sent none. */
  offsets: (number | undefined)[] = []
  /** Long polls whose client gave up before an answer. */
  abortedPolls = 0
  paths: string[] = []
  unexpected: string[] = []
  me: Body = bot
  /** The refusal every later poll receives; undefined answers polls normally. */
  updates: { status: number; description: string; retryAfter?: number } | undefined
  /** Scripted refusal of the n-th call of a method. */
  refusals: { method: string; nth: number; status: number; retryAfter?: number }[] = []
  private readonly counts = new Map<string, number>()
  private queued: object[] = []
  private held: { res: ServerResponse; token: string }[] = []
  private updateId = 100
  private messageId = 500

  async listen(): Promise<string> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
    this.port = (this.server.address() as AddressInfo).port
    this.base = `http://127.0.0.1:${this.port}`
    return this.base
  }

  /** Offer one update to the next long poll, or answer a poll that is already waiting. */
  push(update: object): number {
    const withId = { update_id: ++this.updateId, ...update }
    const waiting = this.held.shift()
    if (waiting) this.reply(waiting.res, 200, { ok: true, result: [withId] })
    else this.queued.push(withId)
    return withId.update_id
  }

  /** Script the answer of every later poll, and answer the polls already waiting the same way. */
  refusePolls(refusal?: TelegramPeer['updates']): void {
    this.updates = refusal
    for (const waiting of this.held.splice(0)) {
      if (refusal) this.refusePoll(waiting.res, refusal, waiting.token)
      else this.held.push(waiting)
    }
  }

  /** A private message; `text` undefined leaves room for media fields in `extra`. */
  dm(text: string | undefined, from: Body = member, extra: object = {}): { update: number; message: number } {
    const message = { message_id: ++this.messageId, from, chat: { id: from.id, type: 'private' }, ...(text !== undefined ? { text } : {}), ...extra }
    return { update: this.push({ message }), message: message.message_id }
  }

  /** A group message; `text` undefined leaves room for media fields in `extra`. */
  group(text: string | undefined, extra: object = {}): { update: number; message: number } {
    const message = { message_id: ++this.messageId, from: member, chat: group, ...(text !== undefined ? { text } : {}), ...extra }
    return { update: this.push({ message }), message: message.message_id }
  }

  /** Refuse connections like a network outage, on the port the adapter already knows. */
  async offline(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise<void>(resolve => this.server.close(() => resolve()))
  }

  async online(): Promise<void> {
    this.held = []
    await new Promise<void>(resolve => this.server.listen(this.port, '127.0.0.1', resolve))
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://telegram.invalid')
    const file = /^\/file\/bot[^/]+\/(.+)$/u.exec(url.pathname)
    if (file && req.method === 'GET') {
      this.downloads.push(file[1]!)
      const stored = [...this.files.values()].find(item => item.path === file[1])
      if (!stored?.data) { res.writeHead(404).end(); return }
      res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(stored.data)
      return
    }
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/u.exec(url.pathname)
    if (!match) {
      this.unexpected.push(url.pathname)
      res.writeHead(404).end()
      return
    }
    const [, token, method] = match
    this.paths.push(url.pathname)
    const raw = await readRaw(req)
    const body = raw.length && String(req.headers['content-type']).startsWith('application/json') ? JSON.parse(raw.toString('utf8')) as Body : {}
    const nth = (this.counts.get(method) ?? 0) + 1
    this.counts.set(method, nth)
    const at = Date.now()
    this.calls.push({ method, body, at })
    if (this.drops.some(item => item.method === method && item.nth === nth)) {
      // The connection is lost mid-request, as a network outage would.
      res.destroy()
      void this.offline()
      return
    }
    const refusal = this.refusals.find(item => item.method === method && item.nth === nth)
    if (refusal) {
      // The body echoes the request path, as a proxy or a chatty server might.
      this.reply(res, refusal.status, { ok: false, error_code: refusal.status, description: `refused ${token}`,
        ...(refusal.retryAfter !== undefined ? { parameters: { retry_after: refusal.retryAfter } } : {}) })
      return
    }
    switch (method) {
      case 'getMe': {
        const status = this.me.status
        return typeof status === 'number'
          ? this.reply(res, status, { ok: false, error_code: status, description: `${this.me.description} ${token}` })
          : this.reply(res, 200, { ok: true, result: this.me })
      }
      case 'getUpdates': {
        this.offsets.push(typeof body.offset === 'number' ? body.offset : undefined)
        res.on('close', () => { if (!res.writableFinished) this.abortedPolls += 1 })
        if (this.updates) return this.refusePoll(res, this.updates, token)
        if (this.queued.length) {
          const updates = this.queued
          this.queued = []
          return this.reply(res, 200, { ok: true, result: updates })
        }
        // Hold the request like Telegram does until an update arrives.
        this.held.push({ res, token })
        return
      }
      case 'getFile': {
        const stored = this.files.get(String(body.file_id))
        if (!stored) return this.reply(res, 400, { ok: false, error_code: 400, description: 'Bad Request: file is invalid' })
        return this.reply(res, 200, { ok: true, result: { file_id: body.file_id, ...(stored.path ? { file_path: stored.path } : {}) } })
      }
      case 'sendMessage':
        this.sent.push(body)
        return this.reply(res, 200, { ok: true, result: { message_id: ++this.messageId } })
      case 'sendPhoto': case 'sendVideo': case 'sendDocument': {
        const upload = readMultipart(String(req.headers['content-type']), raw)
        const file = upload.file
        if (!file) { this.unexpected.push(`${method} without a file`); return this.reply(res, 400, { ok: false, error_code: 400, description: 'Bad Request' }) }
        this.uploads.push({ method, chatId: upload.fields.chat_id!, field: file.field, name: file.name, mime: file.mime, data: file.data })
        return this.reply(res, 200, { ok: true, result: { message_id: ++this.messageId } })
      }
      case 'sendChatAction':
        this.actions.push({ method, body, at })
        return this.reply(res, 200, { ok: true, result: true })
      default:
        this.unexpected.push(method)
        return this.reply(res, 404, { ok: false, error_code: 404, description: 'Not Found' })
    }
  }

  private refusePoll(res: ServerResponse, refusal: NonNullable<TelegramPeer['updates']>, token: string): void {
    const { status, description, retryAfter } = refusal
    this.reply(res, status, { ok: false, error_code: status, description: `${description} ${token}`,
      ...(retryAfter !== undefined ? { parameters: { retry_after: retryAfter } } : {}) })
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

async function readJson(req: IncomingMessage): Promise<Body> {
  const text = (await readRaw(req)).toString('utf8')
  return text ? JSON.parse(text) as Body : {}
}

interface Harness {
  peer: TelegramPeer
  inputs: string[]
  workspaceRoot: string
  /** `answer` is the model's reply; `timedOutAfterMs` makes the turn end with a timeout once that much fake time passed. */
  model: { answer: (input: string, spec: AgentRunSpec) => Promise<string>; timedOutAfterMs?: number }
  /** Call one Bot tool of the running turn as the model would. */
  callTool: (spec: AgentRunSpec, id: string, name: string, args: Record<string, unknown>) => Promise<Response>
  logs: string[]
  offsetPath: string
  connectorsStatePath: string
  channels: ChannelStore
  readonly kernel: BotAgentKernel
  readonly connectors: ConnectorManager
  summary: () => Promise<AgentConnectorSummary>
  waitForStatus: (status: string) => Promise<void>
  idle: () => Promise<void>
  restart: () => Promise<void>
  configure: (token: string) => Promise<void>
}

/** Open one received image with `evidence_view`, as the model does after loading `history`. */
async function callBotToolView(callTool: Harness['callTool'], spec: AgentRunSpec, id: string) {
  const response = await callTool(spec, 'view', 'evidence_view', { id })
  return { status: response.status, text: await response.text() }
}

async function fixture(onFinished: (fn: () => Promise<void>) => void): Promise<Harness> {
  const peer = new TelegramPeer()
  const baseUrl = await peer.listen()
  const root = await mkdtemp(join(tmpdir(), 'telegram-'))
  const workspaceRoot = join(root, 'workspace')
  const workspaceBotsDir = join(workspaceRoot, 'bots')
  const configDir = join(root, 'config')
  const connectorsPath = join(configDir, 'connectors.json')
  const stateRoot = join(root, 'state')
  const logs: string[] = []
  const log = (level: string, message: string) => { logs.push(`${level} ${message}`) }
  await mkdir(workspaceBotsDir, { recursive: true })
  await createBotDirectory(join(workspaceBotsDir, 'helper'), { name: 'Helper', body: 'Discuss requests.' }, true, {})
  const configure = (token: string) => writeConnectorsConfig(connectorsPath, [{
    id: 'main', platform: 'telegram', botId: 'helper', members: [{ id: String(member.id), displayName: 'Alice' }],
    credentials: { token, apiBaseUrl: baseUrl },
  }])
  await configure(TOKEN)
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspaceRoot } }, { configDir })
  const runtime = new AgentExecutor({ readConfig })
  const inputs: string[] = []
  const model: Harness['model'] = { answer: async (input: string) => `答：${input}` }
  vi.spyOn(runtime, 'run').mockImplementation(async (spec, options) => {
    // The message reaches the model as a user message; the files of the message follow it on their own line.
    const input = spec.prompt.split('\nCurrent message: ').at(-1)!.replace(/^\[wake:user\] /u, '').split('\nAttachments: ')[0]!
    inputs.push(input)
    const timedOutAfterMs = model.timedOutAfterMs
    const answer = timedOutAfterMs === undefined ? await model.answer(input, spec) : ''
    if (timedOutAfterMs === undefined) {
      options?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: answer })
    }
    return {
      runId: spec.meta.runId, pid: 0, model: 'fixture/bot', subscribe: () => () => {}, cancel: async () => {},
      result: (async () => {
        if (timedOutAfterMs !== undefined) await new Promise<void>(resolve => { setTimeout(resolve, timedOutAfterMs) })
        return { status: timedOutAfterMs !== undefined ? 'timed_out' as const : 'completed' as const, finalText: answer, exitCode: 0, model: 'fixture/bot', reasoningEffort: 'default', outputStarted: true, timedOut: timedOutAfterMs !== undefined, cancelled: false }
      })(),
    }
  })
  const channels = new ChannelStore({ workspaceRoot, stateRoot })
  const rpc = new RpcRouter()
  registerProjectHandlers(rpc, { workspaceRoot })
  let kernel: BotAgentKernel
  let connectors: ConnectorManager
  const startAgents = async () => {
    kernel = createBotAgentKernel({
      workspaceRoot, workspaceBotsDir, deviceBotsDir: join(configDir, 'bots'), stateDir: join(stateRoot, 'bots'),
      piRuntime: runtime, readConfig, rpc, channels, log,
    })
    connectors = createConnectorManager({
      configPath: connectorsPath, stateDir: join(stateRoot, 'connectors'), platforms: { telegram: createTelegramConnectorFactory() },
      channels, wakeExternal: kernel.wakeExternal, log,
    })
    kernel.attachConnectors(connectors)
    registerAgentHandlers(rpc, { kernel })
    await kernel.start()
  }
  await startAgents()

  const summary = async () => {
    const result = await rpc.invoke('agent.permissions.list', {}, ipc) as AgentPermissionsListResult
    return result.bots.find(entry => entry.bot.id === 'helper')!.connectors![0]!
  }
  const harness: Harness = {
    peer, inputs, model, logs, channels, workspaceRoot,
    callTool: (spec, id, name, args) => fetch(spec.env!.WRENYARD_BOT_TOOL_URL!, {
      method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
      body: JSON.stringify({ id, name, arguments: JSON.stringify(args) }),
    }),
    offsetPath: join(stateRoot, 'connectors', 'telegram', 'main.json'),
    connectorsStatePath: join(stateRoot, 'connectors', 'state.json'),
    get kernel() { return kernel },
    get connectors() { return connectors },
    summary,
    waitForStatus: (status: string) => until(async () => (await summary()).status === status),
    idle: () => until(() => !kernel.busy && !kernel.list().some(bot => bot.queued)),
    restart: async () => {
      await connectors.stop()
      await kernel.stop()
      await startAgents()
    },
    configure: async token => {
      await configure(token)
      await connectors.reload()
    },
  }
  onFinished(async () => {
    await connectors.stop()
    await kernel.stop()
    await peer.close()
    await rm(root, { recursive: true, force: true })
    expect(peer.unexpected).toEqual([])
    expect(peer.paths.every(path => /^\/bot[^\s/]+\/(getMe|getUpdates|getFile|sendMessage|sendPhoto|sendVideo|sendDocument|sendChatAction)$/u.test(path))).toBe(true)
    expect(logs.join('\n')).not.toContain(TOKEN)
    expect(JSON.stringify(await summary().catch(() => ({})))).not.toContain(TOKEN)
  })
  await harness.waitForStatus('connected')
  // The first long poll is waiting, so a pushed update is answered at once.
  await until(() => peer.offsets.length === 1)
  return harness
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Telegram Bot API long polling', () => {
  it('ST-1: routes direct and addressed group messages to the Bot and sends a 9000-character reply as three plain-text parts in order', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const { peer, inputs, model, idle, channels } = harness
    expect(await harness.summary()).toEqual({ id: 'main', platform: 'telegram', status: 'connected', account: '@helper_bot' })
    const long = '答'.repeat(9000)
    model.answer = async input => input === '私聊问题' ? long : `答：${input}`
    peer.dm('私聊问题')
    const mention = peer.group('@helper_bot 群聊问题')
    peer.group('群里没有提到机器人的消息')
    const replied = peer.group('回复机器人的消息', { reply_to_message: { message_id: 7, from: bot, chat: group, text: '之前的回复' } })
    const command = peer.group('/status@Helper_Bot')
    peer.group('@helper_bot')
    peer.dm(undefined, member, { sticker: { file_id: 'CAACAg', width: 1, height: 1 } , caption: '贴图说明' })
    peer.dm('陌生人的消息', stranger)
    await until(() => peer.sent.length >= 8)
    await idle()
    expect(inputs).toEqual(['私聊问题', '群聊问题', '回复机器人的消息', '/status'])
    const to = (chatId: number) => peer.sent.filter(part => part.chat_id === chatId)
    expect(to(member.id).map(part => part.text)).toEqual([long.slice(0, 4096), long.slice(4096, 8192), long.slice(8192), '暂时只能处理文字'])
    expect(to(group.id).map(part => [part.text, part.reply_parameters])).toEqual([
      ['答：群聊问题', { message_id: mention.message }],
      ['答：回复机器人的消息', { message_id: replied.message }],
      ['答：/status', { message_id: command.message }],
    ])
    // Plain text without a parse mode; only a group answers as a reply to the message that started the turn.
    expect(peer.sent.every(part => !('parse_mode' in part))).toBe(true)
    expect(to(member.id).every(part => !('reply_parameters' in part))).toBe(true)
    // Media the connector cannot read get the fixed answer and a stranger the fixed notice; neither wakes the Bot.
    expect(to(stranger.id)).toEqual([expect.objectContaining({ text: UNAUTHORIZED_EXTERNAL_REPLY })])

    const external = await channels.listExternalChannels()
    const texts = async (chatId: number) => {
      const channel = external.find(item => item.external?.chatId === String(chatId))!
      return (await channels.listMessages({ channelId: channel.id })).messages.map(message => message.text)
    }
    expect(await texts(member.id)).toEqual(['私聊问题', long, '[贴图]\n贴图说明', '暂时只能处理文字'])
    expect(await texts(group.id)).toEqual(['群聊问题', '回复机器人的消息', '/status', '答：群聊问题', '答：回复机器人的消息', '答：/status'])
    expect(peer.paths.filter(path => path.endsWith('/getMe'))).toHaveLength(1)
    expect(peer.offsets[0]).toBeUndefined()
  })

  it('ST-2: stores the polling offset, resumes behind the last accepted update after a restart and aborts a pending poll on stop', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const { peer, inputs, idle } = harness
    const first = peer.dm('第一条')
    await until(() => inputs.length === 1)
    const second = peer.dm('第二条')
    await until(() => inputs.length === 2 && peer.sent.length === 2)
    await idle()
    expect(peer.sent.map(part => part.text)).toEqual(['答：第一条', '答：第二条'])
    // Each accepted update moves the stored offset past itself before the next poll.
    expect(JSON.parse(await readFile(harness.offsetPath, 'utf8'))).toEqual({ version: 1, offset: second.update + 1 })
    expect(peer.offsets.slice(0, 3)).toEqual([undefined, first.update + 1, second.update + 1])

    // A daemon restart resumes polling behind the last accepted update instead of asking Telegram again for it.
    const pollsBefore = peer.offsets.length
    await harness.restart()
    await harness.waitForStatus('connected')
    await until(() => peer.offsets.length > pollsBefore)
    expect(peer.offsets[pollsBefore]).toBe(second.update + 1)
    // A message Telegram replays is known to the daemon: it neither wakes the Bot nor is answered twice.
    peer.push({ update_id: second.update, message: { message_id: second.message, from: member, chat: { id: member.id, type: 'private' }, text: '第二条' } })
    const third = peer.dm('第三条')
    await until(() => inputs.length === 3)
    await idle()
    expect(inputs).toEqual(['第一条', '第二条', '第三条'])
    expect(peer.sent.map(part => part.text)).toEqual(['答：第一条', '答：第二条', '答：第三条'])

    // Stopping at once gives up the long poll that is waiting for the next update.
    expect(peer.offsets.at(-1)).toBe(third.update + 1)
    await harness.connectors.stop()
    expect((await harness.summary()).status).toBe('disconnected')
    await until(() => peer.abortedPolls === 1)
  })

  it('ST-3: waits out a 429 on the second part and resends it, so all three parts arrive once each', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const { peer, inputs, model, idle } = harness
    const long = '答'.repeat(9000)
    model.answer = async () => long
    peer.refusals.push({ method: 'sendMessage', nth: 2, status: 429, retryAfter: 3 })
    peer.dm('分段回复')
    await until(() => peer.calls.filter(call => call.method === 'sendMessage').length >= 2 && inputs.length === 1)
    expect(peer.sent.map(part => part.text)).toEqual([long.slice(0, 4096)])
    // The source and acknowledged part count let the connector restore formatting on redelivery.
    const readOutbox = async () => (JSON.parse(await readFile(harness.connectorsStatePath, 'utf8')) as { outbox: { text: string; status: string; sentTextParts?: number }[] }).outbox
    expect(await readOutbox()).toEqual([expect.objectContaining({ text: long, sentTextParts: 1, status: 'pending' })])
    await vi.advanceTimersByTimeAsync(2_999)
    expect(peer.sent).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => peer.sent.length === 3)
    await idle()
    expect(peer.sent.map(part => part.text)).toEqual([long.slice(0, 4096), long.slice(4096, 8192), long.slice(8192)])
    expect(await readOutbox()).toEqual([expect.objectContaining({ text: '', status: 'sent' })])
  })

  it('ST-4: reports an invalid token and a polling conflict with a reason, stops asking, and never exposes the token', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const { peer, configure } = harness
    // 401 on getMe once the connection dropped and the connector comes back.
    peer.me = { status: 401, description: 'Unauthorized' }
    await peer.offline()
    await harness.waitForStatus('connecting')
    expect((await harness.summary()).reason).toContain('1s后重连')
    await peer.online()
    await vi.advanceTimersByTimeAsync(1_000)
    await harness.waitForStatus('error')
    const rejected = await harness.summary()
    expect(rejected).toEqual({ id: 'main', platform: 'telegram', status: 'error', reason: 'Bot Token 无效，已停止重试，请在设置页更新' })
    const calls = peer.calls.length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(peer.calls).toHaveLength(calls)

    // A changed token restarts the connector; 409 on the first poll is a terminal conflict as well.
    peer.me = bot
    peer.refusePolls({ status: 409, description: 'Conflict: terminated by other getUpdates request' })
    const identities = peer.calls.filter(call => call.method === 'getMe').length
    await configure(`${TOKEN}-changed`)
    await until(() => peer.calls.filter(call => call.method === 'getMe').length > identities)
    await harness.waitForStatus('error')
    const conflict = await harness.summary()
    expect(conflict).toEqual({ id: 'main', platform: 'telegram', status: 'error', reason: '该 Bot 正被其他程序轮询或设置了 Webhook，已停止重试' })
    const later = peer.calls.length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(peer.calls).toHaveLength(later)

    expect(harness.logs.join('\n')).not.toContain(TOKEN)
    expect(harness.logs.join('\n')).not.toContain('Conflict')
    expect(JSON.stringify([rejected, conflict])).not.toContain(TOKEN)
  })

  it('ST-5: shows typing every few seconds while the Bot works and stops once the reply is sent or the turn fails', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const { peer, inputs, model, idle } = harness
    const typings = () => peer.actions.filter(action => action.body.action === 'typing')
    let respond!: (answer: string) => void
    model.answer = () => new Promise<string>(resolve => { respond = resolve })
    peer.dm('需要十秒的问题')
    await until(() => inputs.length === 1)
    await until(() => typings().length === 1)
    expect(typings()[0]!.body.chat_id).toBe(member.id)
    await vi.advanceTimersByTimeAsync(4_500)
    await until(() => typings().length >= 2)
    await vi.advanceTimersByTimeAsync(5_500)
    await until(() => typings().length >= 3)
    expect(peer.sent).toEqual([])
    respond('完成了')
    await until(() => peer.sent.length === 1)
    await idle()
    // Nothing follows the reply: the next refresh would be due 4.5 seconds later.
    const replyIndex = peer.calls.findIndex(call => call.method === 'sendMessage')
    expect(peer.calls.slice(0, replyIndex).filter(call => call.method === 'sendChatAction')).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(peer.calls.slice(replyIndex + 1).filter(call => call.method === 'sendChatAction')).toEqual([])

    // A turn that ends in an error stops the indicator too.
    let fail!: (error: Error) => void
    model.answer = () => new Promise<string>((_, reject) => { fail = reject })
    const before = typings().length
    peer.dm('会失败的问题')
    await until(() => inputs.length === 2 && typings().length === before + 1)
    await vi.advanceTimersByTimeAsync(4_500)
    await until(() => typings().length === before + 2)
    fail(new Error('model unavailable'))
    await idle()
    const stopped = typings().length
    await vi.advanceTimersByTimeAsync(20_000)
    expect(typings()).toHaveLength(stopped)
    expect(peer.sent).toHaveLength(1)

    // A turn that runs out of its time limit stops the indicator as well.
    model.timedOutAfterMs = 10_000
    peer.dm('会超时的问题')
    await until(() => inputs.length === 3 && typings().length === stopped + 1)
    await vi.advanceTimersByTimeAsync(10_000)
    await idle()
    const timedOut = typings().length
    await vi.advanceTimersByTimeAsync(20_000)
    expect(typings()).toHaveLength(timedOut)
    expect(peer.sent).toHaveLength(1)
  })

  it('retries a failed poll with the growing backoff and a rate-limited poll after the announced seconds', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const { peer } = harness
    const reason = async () => (await harness.summary()).reason
    // The poll that is waiting is refused with 503: back off 1s, then 2s.
    const polls = peer.offsets.length
    peer.refusePolls({ status: 503, description: 'Service Unavailable' })
    await until(async () => (await reason()) === 'Telegram 服务暂不可用（HTTP 503），1s后重连')
    await vi.advanceTimersByTimeAsync(1_000)
    await until(async () => (await reason()) === 'Telegram 服务暂不可用（HTTP 503），2s后重连')
    // A rate-limited poll waits the announced 7 seconds instead of the backoff.
    expect(peer.offsets.length).toBe(polls + 1)
    peer.refusePolls({ status: 429, description: 'Too Many Requests', retryAfter: 7 })
    await vi.advanceTimersByTimeAsync(2_000)
    await until(async () => (await reason()) === 'Telegram 限流，7s后重试')
    peer.refusePolls()
    await vi.advanceTimersByTimeAsync(6_999)
    expect(await reason()).toBe('Telegram 限流，7s后重试')
    await vi.advanceTimersByTimeAsync(1)
    await harness.waitForStatus('connected')
  })

  it('reconnects with a growing delay while the network is down and then sends the reply buffered meanwhile', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const { peer, inputs, model, idle } = harness
    let respond!: (answer: string) => void
    model.answer = () => new Promise<string>(resolve => { respond = resolve })
    peer.dm('断线期间的问题')
    await until(() => inputs.length === 1)
    await peer.offline()
    await harness.waitForStatus('connecting')
    for (const [delay, next] of [[1, 2], [2, 4], [4, 8], [8, 16]]) {
      const reason = (await harness.summary()).reason!
      expect(reason).toMatch(/^Telegram 连接断开（[A-Z_]+），\d+s后重连$/u)
      expect(reason.endsWith(`，${delay}s后重连`)).toBe(true)
      await vi.advanceTimersByTimeAsync(delay * 1000 - 1)
      expect((await harness.summary()).reason).toBe(reason)
      await vi.advanceTimersByTimeAsync(1)
      await until(async () => (await harness.summary()).reason?.endsWith(`，${next}s后重连`) === true)
    }
    // The reply produced while offline waits in the outbox and goes out once the connection is back.
    respond('断线期间的回复')
    await idle()
    expect(peer.sent).toEqual([])
    await peer.online()
    await vi.advanceTimersByTimeAsync(16_000)
    await harness.waitForStatus('connected')
    await until(() => peer.sent.length === 1)
    expect(peer.sent[0]!.text).toBe('断线期间的回复')
    model.answer = async () => '恢复后的回复'
    peer.dm('恢复后的问题')
    await until(() => peer.sent.length === 2)
    await idle()
    expect(peer.sent[1]!.text).toBe('恢复后的回复')
  })
  it('ST-1 (attachments): downloads a captioned photo and a PDF into the conversation with each caption as the text, and stores them once', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const { peer, inputs, model, idle, channels, callTool } = harness
    peer.files.set('AgACAg-large', { path: 'photos/file_1.jpg', data: JPEG })
    peer.files.set('BQACAg', { path: 'documents/file_2.pdf', data: PDF })
    // The second turn sees the photo of the first message in its context and may open it.
    let viewed!: { load: number; view: { status: number; text: string } }
    let context!: string
    model.answer = async (input, spec) => {
      if (input !== '操作演示') return `答：${input}`
      context = spec.prompt
      const id = /\/api\/channel-media\/[^"\s]+/u.exec(context)![0]
      const load = await callTool(spec, 'load', 'load_tools', { groups: ['history'] })
      const view = await callBotToolView(callTool, spec, id)
      viewed = { load: load.status, view }
      return `答：${input}`
    }
    peer.files.set('CgACAg-clip', { path: 'videos/file_3.mp4', data: MP4 })
    const photo = peer.dm(undefined, member, {
      photo: [{ file_id: 'AgACAg-small', width: 10, height: 8 }, { file_id: 'AgACAg-large', width: 40, height: 32, file_size: JPEG.length }],
      caption: '登录页的截图',
    })
    peer.dm(undefined, member, { document: { file_id: 'BQACAg', file_name: '需求说明.pdf', mime_type: 'application/pdf', file_size: PDF.length }, caption: '需求文档' })
    peer.dm(undefined, member, { video: { file_id: 'CgACAg-clip', file_name: '操作演示.mp4', mime_type: 'video/mp4', width: 64, height: 48, duration: 1, file_size: MP4.length }, caption: '操作演示' })
    await until(() => peer.sent.length >= 3)
    await idle()

    // The largest photo size, the document and the video are fetched once; each caption is the message text the Bot answers.
    expect(peer.downloads).toEqual(['photos/file_1.jpg', 'documents/file_2.pdf', 'videos/file_3.mp4'])
    expect(inputs).toEqual(['登录页的截图', '需求文档', '操作演示'])
    expect(peer.sent.map(part => part.text)).toEqual(['答：登录页的截图', '答：需求文档', '答：操作演示'])
    const channel = (await channels.listExternalChannels()).find(item => item.external?.chatId === String(member.id))!
    const stored = (await channels.listMessages({ channelId: channel.id })).messages.filter(message => message.authorKind === 'user')
    const shot = stored[0]!.attachments![0]!
    const manual = stored[1]!.attachments![0]!
    expect(stored.map(message => [message.text, message.attachments?.map(file => [file.name, file.mime, file.bytes])])).toEqual([
      ['登录页的截图', [[`photo-${photo.message}.jpg`, 'image/jpeg', JPEG.length]]],
      ['需求文档', [['需求说明.pdf', 'application/pdf', PDF.length]]],
      ['操作演示', [['操作演示.mp4', 'video/mp4', MP4.length]]],
    ])
    expect(shot).toMatchObject({ width: 40, height: 32 })
    expect(await channels.resolveAttachment(channel.id, stored[0]!.id, shot.sha256)).toMatchObject({ path: expect.stringMatching(/[a-f0-9]{64}$/u), mime: 'image/jpeg' })

    // The Bot reads the attachment description in its context and opens the received image with evidence_view.
    expect(context).toContain(`"attachments":[{`)
    expect(context).toContain(`"name":"photo-${photo.message}.jpg","mime":"image/jpeg","width":40,"height":32`)
    expect(viewed.load).toBe(200)
    expect(viewed.view.status).toBe(200)
    expect(JSON.parse(viewed.view.text)[0].text).toContain('"imageStatus":"text-only"')

    // Telegram offers the same update again: neither the ledger nor the attachment directory grows.
    const directory = join(channels.dir, 'images', channel.id)
    const files = async (): Promise<string[]> => (await readdir(directory)).sort()
    const before = await files()
    expect(before).toEqual([stored[2]!.attachments![0]!.sha256, manual.sha256, shot.sha256].sort())
    const calls = peer.calls.length
    peer.push({ update_id: photo.update, message: { message_id: photo.message, from: member, chat: { id: member.id, type: 'private' },
      photo: [{ file_id: 'AgACAg-small', width: 10, height: 8 }, { file_id: 'AgACAg-large', width: 40, height: 32 }], caption: '登录页的截图' } })
    const next = peer.dm('之后的消息')
    await until(() => inputs.length === 4)
    await idle()
    expect(inputs).toEqual(['登录页的截图', '需求文档', '操作演示', '之后的消息'])
    expect(await files()).toEqual(before)
    expect((await channels.listMessages({ channelId: channel.id })).messages.filter(message => message.text === '登录页的截图')).toHaveLength(1)
    expect(peer.calls.slice(calls).filter(call => call.method === 'getFile')).toEqual([])
  })

  it('ST-2 (attachments): delivers the text of a message whose file is too large or cannot be downloaded, and names that file as not received', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const { peer, inputs, idle, channels } = harness
    const note = (name: string) => `附件 ${name} 过大或下载失败，未能接收`
    // Above the channel video limit: never requested.
    peer.dm(undefined, member, { document: { file_id: 'CgACAg-huge', file_name: '录像.mp4', file_size: 60 * 1024 * 1024 }, caption: '会议录像' })
    // Within the limit, but Telegram offers no path, as for a file above its 20 MB download limit.
    peer.files.set('CgACAg-nopath', {})
    peer.dm(undefined, member, { document: { file_id: 'CgACAg-nopath', file_name: 'demo.apk' }, caption: '安装包' })
    // Within the limit, but the download fails.
    peer.files.set('CgACAg-lost', { path: 'documents/file_9.zip' })
    peer.dm(undefined, member, { document: { file_id: 'CgACAg-lost', file_name: '源码.zip' }, caption: '源码包' })
    await until(() => peer.sent.length >= 3)
    await idle()

    // The Bot is woken with the text, which ends in one line per missing file; nothing of the files is stored.
    expect(inputs).toEqual([`会议录像\n${note('录像.mp4')}`, `安装包\n${note('demo.apk')}`, `源码包\n${note('源码.zip')}`])
    expect(peer.sent.map(part => part.text)).toEqual(inputs.map(input => `答：${input}`))
    expect(peer.downloads).toEqual(['documents/file_9.zip'])
    const channel = (await channels.listExternalChannels()).find(item => item.external?.chatId === String(member.id))!
    const messages = (await channels.listMessages({ channelId: channel.id })).messages.filter(message => message.authorKind === 'user')
    expect(messages.map(message => message.text)).toEqual([`会议录像\n${note('录像.mp4')}`, `安装包\n${note('demo.apk')}`, `源码包\n${note('源码.zip')}`])
    expect(messages.every(message => message.attachments === undefined)).toBe(true)
    expect(await readdir(join(channels.dir, 'images', channel.id)).catch(() => [])).toEqual([])
  })

  it('ST-3 (attachments): replies with files, sending the text, then the photo, then the document, and resumes behind the acknowledged ones', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const { peer, inputs, model, idle, callTool, workspaceRoot } = harness
    const markdown = '# 说明\n\n这是一份说明文档。\n'
    await writeFile(join(workspaceRoot, 'shot.png'), PNG)
    await writeFile(join(workspaceRoot, 'clip.mp4'), MP4)
    await writeFile(join(workspaceRoot, 'notes.md'), markdown)
    let tools: readonly string[] = []
    let calls!: { denied: Response; attached: Response }
    model.answer = async (input, spec) => {
      tools = [...(spec.tools?.builtinTools ?? []), ...(spec.tools?.customTools?.map(t => t.name) ?? [])]
      // A refused path fails the call for the model to correct; the workspace files are accepted.
      calls = {
        denied: await callTool(spec, 'files-0', 'message', { text: 'Denied file', attachments: ['.ssh/id_ed25519'] }),
        attached: await callTool(spec, 'files', 'message', { text: `截图和说明见附件。\n${input}`, attachments: ['shot.png', 'clip.mp4', 'notes.md'] }),
      }
      return ''
    }
    // The connection is lost while the document is uploaded.
    peer.drops.push({ method: 'sendDocument', nth: 1 })
    peer.dm('把截图发我')
    await until(() => peer.uploads.length === 1)
    await harness.waitForStatus('connecting')
    await idle()
    const readOutbox = async () => (JSON.parse(await readFile(harness.connectorsStatePath, 'utf8')) as { outbox: { text: string; attachments?: string[]; sentAttachments?: number; status: string }[] }).outbox
    expect(peer.sent.map(part => part.text)).toEqual(['截图和说明见附件。\n把截图发我'])
    expect(peer.uploads.map(upload => [upload.method, upload.name])).toEqual([['sendPhoto', 'shot.png'], ['sendVideo', 'clip.mp4']])
    expect(tools).toContain('message')
    expect(tools).not.toContain('reply_files')
    expect(calls.denied.status).toBe(400)
    expect(calls.attached.status).toBe(200)
    expect(JSON.parse(await calls.attached.text())).toMatchObject({ attachments: [
      { name: 'shot.png', bytes: PNG.length }, { name: 'clip.mp4', bytes: MP4.length }, { name: 'notes.md', bytes: Buffer.byteLength(markdown) },
    ] })
    // The text, the photo and the video are acknowledged and checkpointed; only the document is still due.
    await until(async () => (await readOutbox())[0]?.sentAttachments === 2)
    expect(await readOutbox()).toEqual([expect.objectContaining({ text: '', sentAttachments: 2, status: 'pending' })])
    const pending = (await readOutbox())[0]!
    expect(pending.attachments).toHaveLength(3)

    await peer.online()
    await vi.advanceTimersByTimeAsync(1_000)
    await harness.waitForStatus('connected')
    await until(() => peer.uploads.length === 3)
    await idle()
    expect(peer.sent.map(part => part.text)).toEqual(['截图和说明见附件。\n把截图发我'])
    expect(peer.uploads.map(upload => [upload.method, upload.chatId, upload.field, upload.name, upload.mime])).toEqual([
      ['sendPhoto', '1001', 'photo', 'shot.png', 'image/png'],
      ['sendVideo', '1001', 'video', 'clip.mp4', 'video/mp4'],
      ['sendDocument', '1001', 'document', 'notes.md', 'text/markdown'],
    ])
    const contents: Record<string, Buffer> = { 'shot.png': PNG, 'clip.mp4': MP4, 'notes.md': Buffer.from(markdown) }
    expect(peer.uploads.map(upload => upload.data.equals(contents[upload.name]!))).toEqual([true, true, true])
    await until(async () => (await readOutbox())[0]?.status === 'sent')
    expect((await readOutbox())[0]).toEqual(expect.objectContaining({ text: '', sentAttachments: 3, status: 'sent' }))

    // The ledger reply carries both files, and the Bot was woken with the plain request.
    expect(inputs).toEqual(['把截图发我'])
    const channel = (await harness.channels.listExternalChannels()).find(item => item.external?.chatId === String(member.id))!
    const reply = (await harness.channels.listMessages({ channelId: channel.id })).messages.find(message => message.authorKind === 'bot' && message.text.startsWith('截图和说明见附件'))!
    expect(reply.attachments?.map(file => [file.name, file.mime, file.bytes])).toEqual([
      ['shot.png', 'image/png', PNG.length], ['clip.mp4', 'video/mp4', MP4.length], ['notes.md', 'text/markdown', Buffer.byteLength(markdown)],
    ])
    // Each attachment went out by its kind, and the interrupted document once more after the reconnect.
    expect(peer.calls.filter(call => ['sendMessage', 'sendPhoto', 'sendVideo', 'sendDocument'].includes(call.method)).map(call => call.method))
      .toEqual(['sendMessage', 'sendPhoto', 'sendVideo', 'sendDocument', 'sendDocument'])
  })

  it('shows a received image in the very turn it arrives and lets the Bot open it', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const { peer, model, idle, callTool } = harness
    peer.files.set('AgACAg-photo', { path: 'photos/file_9.jpg', data: JPEG })
    const turns: { prompt: string; load: number; view: { status: number; text: string } }[] = []
    model.answer = async (input, spec) => {
      // The Bot takes the attachment id from the current input of this turn.
      const current = spec.prompt.split('\nCurrent message: ')[1]!
      const id = /\/api\/channel-media\/[^"\s]+/u.exec(current)![0]
      const load = await callTool(spec, 'load', 'load_tools', { groups: ['history'] })
      turns.push({ prompt: spec.prompt, load: load.status, view: await callBotToolView(callTool, spec, id) })
      return `答：${input}`
    }
    peer.dm(undefined, member, { photo: [{ file_id: 'AgACAg-photo', width: 40, height: 32, file_size: JPEG.length }], caption: '看这张图' })
    await until(() => turns.length === 1)
    await idle()

    // The input of the turn carries the description of the photo that arrived with it, under its evidence id.
    expect(turns[0]!.prompt.split('\nCurrent message: ')[1]).toMatch(/^\[wake:user\] 看这张图\nAttachments: \[\{"name":"photo-\d+\.jpg","mime":"image\/jpeg","width":40,"height":32,"bytes":\d+,"sha256":"[a-f0-9]{64}","id":"\/api\/channel-media\/[^"]+"\}\]$/u)
    expect(turns[0]!.load).toBe(200)
    expect(turns[0]!.view.status).toBe(200)
    expect(JSON.parse(turns[0]!.view.text)[0].text).toContain('"imageStatus":"text-only"')
  })

  it('names a video and a document Telegram sent without a file name after their type, so the workshop accepts them', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const { peer, inputs, idle, channels } = harness
    peer.files.set('DgACAg-mp4', { path: 'videos/file_4.mp4', data: MP4 })
    peer.files.set('BQACAg-pdf', { path: 'documents/file_5.pdf', data: PDF })
    peer.files.set('BQACAg-plain', { path: 'documents/file_6.pdf', data: PDF })
    const video = peer.dm(undefined, member, { video: { file_id: 'DgACAg-mp4', mime_type: 'video/mp4', width: 64, height: 48, duration: 1, file_size: MP4.length }, caption: '没有文件名的视频' })
    const pdf = peer.dm(undefined, member, { document: { file_id: 'BQACAg-pdf', mime_type: 'application/pdf', file_size: PDF.length }, caption: '没有文件名的文档' })
    const plain = peer.dm(undefined, member, { document: { file_id: 'BQACAg-plain' }, caption: '连类型也没有的文档' })
    await until(() => peer.sent.length >= 3)
    await idle()

    // The declared type, else the stored path, supplies the extension the content check needs.
    expect(inputs).toEqual(['没有文件名的视频', '没有文件名的文档', '连类型也没有的文档'])
    const channel = (await channels.listExternalChannels()).find(item => item.external?.chatId === String(member.id))!
    const inbound = (await channels.listMessages({ channelId: channel.id })).messages.filter(message => message.authorKind === 'user')
    expect(inbound.map(message => [message.text, message.attachments?.map(file => [file.name, file.mime])])).toEqual([
      ['没有文件名的视频', [[`video-${video.message}.mp4`, 'video/mp4']]],
      ['没有文件名的文档', [[`document-${pdf.message}.pdf`, 'application/pdf']]],
      ['连类型也没有的文档', [[`document-${plain.message}.pdf`, 'application/pdf']]],
    ])
    expect(inbound.every(message => !message.text.includes('未能接收'))).toBe(true)
  })

  it('delivers a reply without the attachment file that is gone, and keeps sending the replies after it', async ({ onTestFinished }) => {
    const harness = await fixture(onTestFinished)
    const { peer, model, idle, callTool, workspaceRoot } = harness
    await writeFile(join(workspaceRoot, 'shot.png'), PNG)
    model.answer = async (_input, spec) => {
      expect((await callTool(spec, 'files', 'message', { text: '截图见附件。', attachments: ['shot.png'] })).status).toBe(200)
      return ''
    }
    peer.drops.push({ method: 'sendPhoto', nth: 1 })
    peer.dm('把截图发我')
    await until(() => peer.sent.length === 1)
    await harness.waitForStatus('connecting')
    await idle()
    const readOutbox = async () => (JSON.parse(await readFile(harness.connectorsStatePath, 'utf8')) as { outbox: { attachments?: string[]; sentAttachments?: number; status: string }[] }).outbox
    await until(async () => (await readOutbox())[0]?.attachments?.length === 1)
    // The stored file disappears from the workshop while the connection is down.
    const channel = (await harness.channels.listExternalChannels()).find(item => item.external?.chatId === String(member.id))!
    await rm(join(harness.channels.dir, 'images', channel.id, (await readOutbox())[0]!.attachments![0]!))

    await peer.online()
    await vi.advanceTimersByTimeAsync(1_000)
    await harness.waitForStatus('connected')
    await until(async () => (await readOutbox())[0]?.status === 'sent')
    expect(peer.uploads).toEqual([])
    expect(harness.logs.join('\n')).toMatch(/is delivered without attachment [a-f0-9]{12}, which is no longer stored/u)
    // The queue keeps moving: the next reply goes out at once.
    model.answer = async input => `答：${input}`
    peer.dm('之后的问题')
    await until(() => peer.sent.length === 2)
    await idle()
    expect(peer.sent.map(part => part.text)).toEqual(['截图见附件。', '答：之后的问题'])
    expect((await readOutbox()).map(entry => entry.status)).toEqual(['sent', 'sent'])
  })
})
