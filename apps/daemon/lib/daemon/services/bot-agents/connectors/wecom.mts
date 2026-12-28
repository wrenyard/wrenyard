/** WeCom smart bot WebSocket protocol, https://developer.work.weixin.qq.com/document/path/101463 */
import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import {
  CONNECTOR_TEST_TIMEOUT_MS,
  type ConnectorFactory, type ConnectorTestOutcome, type ExternalConnector, type ExternalConnectorHandlers, type ExternalConnectorStatusSnapshot,
  type ExternalIncomingMessage, type ExternalOutgoingMessage,
} from './types.mts'
import { collectSecretStrings, sanitizeConnectorText } from './config.mts'
import { richCardText } from '../ticket-cards.mts'

const WECOM_WS_URL = 'wss://openws.work.weixin.qq.com'
const ACK_TIMEOUT_MS = 10_000
const WECOM_HEARTBEAT_MS = 30_000
const WECOM_RECONNECT_MAX_MS = 60_000
const WECOM_MARKDOWN_MAX_BYTES = 20_480
const WECOM_CHAT_PER_MINUTE = 30
const WECOM_CHAT_PER_HOUR = 1_000
const WECOM_UNSUPPORTED_MESSAGE_REPLY = '暂时只能处理文字'
// System busy and rate limits are transient subscription failures.
const RETRYABLE_SUBSCRIPTION_ERRORS = new Set([-1, 45009, 45011])

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function field(value: unknown, key: string): string {
  const item = record(value)[key]
  return typeof item === 'string' ? item : ''
}

function incomingMessage(body: Record<string, unknown>, reqId: string, connection: string): ExternalIncomingMessage | undefined {
  // Assistant and channel callbacks do not represent ordinary chat messages.
  if ('compat_info' in body || (body.chattype !== 'single' && body.chattype !== 'group')) return
  const senderId = field(body.from, 'userid')
  const chatType = body.chattype === 'group' ? 'group' : 'dm'
  const chatId = chatType === 'group' ? field(body, 'chatid') : senderId
  const messageId = field(body, 'msgid')
  const type = field(body, 'msgtype')
  if (!senderId || !chatId || !messageId || !type || !reqId) return

  let text = ''
  if (type === 'text' || type === 'voice') text = field(body[type], 'content')
  if (type === 'mixed') {
    const items = record(body.mixed).msg_item
    if (Array.isArray(items)) {
      text = items.map(record).filter(item => item.msgtype === 'text').map(item => field(item.text, 'content')).join('\n')
    }
  }
  // WeCom only forwards group messages addressed to this bot.
  if (chatType === 'group') text = text.trim().replace(/^@\S+\s*/u, '')
  if (type === 'text' && !text.trim()) return
  const message = { messageId, chatType, chatId, senderId, replyContext: { reqId, connection } } as const
  if (text.trim()) return { ...message, text }
  const label = type === 'image' ? '[图片]' : type === 'file' ? '[文件]' : type === 'video' ? '[视频]' : '[暂不支持的消息]'
  return { ...message, text: label, fixedReply: WECOM_UNSUPPORTED_MESSAGE_REPLY }
}

/** Keep paragraph separators, falling back to a newline or a complete UTF-8 character. */
function splitWeComMarkdown(text: string): string[] {
  const bytes = Buffer.from(text)
  const parts: string[] = []
  let start = 0
  while (bytes.length - start > WECOM_MARKDOWN_MAX_BYTES) {
    let end = start + WECOM_MARKDOWN_MAX_BYTES
    while ((bytes[end] & 0xc0) === 0x80) end--
    const window = bytes.subarray(start, end)
    const paragraph = window.lastIndexOf('\n\n')
    const line = window.lastIndexOf('\n')
    if (paragraph >= 0) end = start + paragraph + 2
    else if (line >= 0) end = start + line + 1
    parts.push(bytes.toString('utf8', start, end))
    start = end
  }
  if (start < bytes.length) parts.push(bytes.toString('utf8', start))
  return parts
}

/** WeCom carries no rich cards: their plain-text lines follow the reply, before any attachment notice. */
function weComReplyText(message: Pick<ExternalOutgoingMessage, 'text' | 'cards' | 'attachments'>): string {
  return [
    message.text,
    ...(message.cards ?? []).map(card => richCardText(card)),
    ...(message.attachments?.length ? [`附件请在工坊查看：${message.attachments.map(file => file.name).join('、')}`] : []),
  ].filter(Boolean).join('\n')
}

/** Replies and proactive pushes share both rolling limits for a conversation. */
export function createWeComSendThrottle(now: () => number) {
  interface Waiter { resolve: () => void; reject: (error: Error) => void }
  const sent = new Map<string, number[]>()
  const waiting = new Map<string, Waiter[]>()
  const wakeups = new Map<string, NodeJS.Timeout>()

  function pump(chat: string, queue: Waiter[]): void {
    const time = now()
    const stamps = (sent.get(chat) ?? []).filter(at => at + 3_600_000 > time)
    sent.set(chat, stamps)
    while (queue.length) {
      const minute = stamps.at(-WECOM_CHAT_PER_MINUTE)
      const hour = stamps.at(-WECOM_CHAT_PER_HOUR)
      const due = Math.max(minute === undefined ? time : minute + 60_000, hour === undefined ? time : hour + 3_600_000)
      if (due > time) {
        wakeups.set(chat, setTimeout(() => pump(chat, queue), due - time))
        return
      }
      stamps.push(time)
      queue.shift()!.resolve()
    }
    wakeups.delete(chat)
    waiting.delete(chat)
  }

  return {
    acquire(chat: string): Promise<void> {
      return new Promise((resolve, reject) => {
        const queue = waiting.get(chat) ?? []
        queue.push({ resolve, reject })
        waiting.set(chat, queue)
        if (queue.length === 1) pump(chat, queue)
      })
    },
    abort(error: Error): void {
      for (const timer of wakeups.values()) clearTimeout(timer)
      for (const queue of waiting.values()) for (const waiter of queue) waiter.reject(error)
      wakeups.clear()
      waiting.clear()
    },
  }
}

interface Pending {
  timer: NodeJS.Timeout
  finish: (code: number | undefined) => void
}

class WeComConnector implements ExternalConnector {
  private handlers?: ExternalConnectorHandlers
  private current: ExternalConnectorStatusSnapshot = { status: 'disconnected' }
  private socket?: WebSocket
  private connection = ''
  private subscribedAt?: number
  private retryDelay = 1_000
  private reconnect?: NodeJS.Timeout
  private heartbeat?: NodeJS.Timeout
  private readonly pings = new Set<string>()
  private readonly pending = new Map<string, Pending>()
  private readonly throttle: ReturnType<typeof createWeComSendThrottle>

  constructor(
    private readonly botId: string,
    private readonly secret: string,
    private readonly url: string,
    private readonly context: Parameters<ConnectorFactory>[1],
  ) {
    this.throttle = createWeComSendThrottle(context.now)
  }

  status(): ExternalConnectorStatusSnapshot { return this.current }

  private setStatus(snapshot: ExternalConnectorStatusSnapshot): void {
    this.current = snapshot
    this.handlers?.onStatusChange(snapshot)
  }

  async start(handlers: ExternalConnectorHandlers): Promise<void> {
    if (this.handlers) return
    this.handlers = handlers
    if (!this.botId || !this.secret) {
      this.setStatus({ status: 'error', reason: '请配置企业微信机器人 BotID 和长连接 Secret' })
      return
    }
    this.connect()
  }

  async stop(): Promise<void> {
    clearTimeout(this.reconnect)
    this.disconnect({ status: 'disconnected', reason: '连接已停止' })
    this.handlers = undefined
  }

  private connect(): void {
    this.setStatus({ status: 'connecting' })
    const socket = new WebSocket(this.url, { perMessageDeflate: false, handshakeTimeout: ACK_TIMEOUT_MS })
    this.socket = socket
    this.connection = randomUUID()
    socket.on('open', () => {
      if (socket !== this.socket) return
      this.request('aibot_subscribe', this.connection, { bot_id: this.botId, secret: this.secret }, code => {
        if (socket !== this.socket) return
        if (code === undefined || RETRYABLE_SUBSCRIPTION_ERRORS.has(code)) {
          this.disconnect()
        } else if (code !== 0) {
          this.disconnect({ status: 'error', reason: `企业微信拒绝订阅（errcode ${code}），已停止重试，请检查 BotID 和 Secret` })
        } else {
          this.subscribedAt = this.context.now()
          this.heartbeat = setInterval(() => this.ping(socket), WECOM_HEARTBEAT_MS)
          this.setStatus({ status: 'connected' })
        }
      })
    })
    socket.on('message', (data, binary) => {
      if (socket === this.socket && !binary) this.onFrame(data.toString())
    })
    // ws follows errors with close. Never include raw frames, close reasons or server errmsg in diagnostics.
    socket.on('error', () => {})
    socket.on('close', () => { if (socket === this.socket) this.disconnect() })
  }

  private disconnect(terminal?: ExternalConnectorStatusSnapshot): void {
    const socket = this.socket
    this.socket = undefined
    clearInterval(this.heartbeat)
    this.pings.clear()
    this.throttle.abort(new Error('WeCom disconnected'))
    for (const id of this.pending.keys()) this.settle(id, undefined)
    socket?.terminate()
    if (terminal) {
      this.setStatus(terminal)
      return
    }
    if (this.subscribedAt !== undefined && this.context.now() - this.subscribedAt >= 60_000) this.retryDelay = 1_000
    this.subscribedAt = undefined
    const delay = this.retryDelay
    this.retryDelay = Math.min(delay * 2, WECOM_RECONNECT_MAX_MS)
    this.setStatus({ status: 'connecting', reason: `企业微信连接断开，${delay / 1000}s后重连` })
    this.reconnect = setTimeout(() => this.connect(), delay)
  }

  private ping(socket: WebSocket): void {
    if (socket !== this.socket) return
    if (this.pings.size >= 2) {
      this.disconnect()
      return
    }
    const reqId = randomUUID()
    this.pings.add(reqId)
    socket.send(JSON.stringify({ cmd: 'ping', headers: { req_id: reqId } }))
  }

  private onFrame(raw: string): void {
    let frame: Record<string, unknown>
    try { frame = record(JSON.parse(raw)) } catch { return }
    const reqId = field(frame.headers, 'req_id')
    if (!frame.cmd && typeof frame.errcode === 'number') {
      if (this.pings.has(reqId) && frame.errcode === 0) this.pings.clear()
      else this.settle(reqId, frame.errcode)
      return
    }
    const body = record(frame.body)
    if (frame.cmd === 'aibot_event_callback' && field(body.event, 'eventtype') === 'disconnected_event') {
      this.disconnect({ status: 'disconnected', reason: '已在其他位置连接，本机已停止重连' })
      return
    }
    if (this.current.status !== 'connected' || frame.cmd !== 'aibot_msg_callback') return
    const message = incomingMessage(body, reqId, this.connection)
    if (message) void this.handlers?.onMessage(message).catch(() => this.context.log('warn', 'WeCom callback processing failed'))
  }

  private request(cmd: string, reqId: string, body: object, finish: Pending['finish']): void {
    const socket = this.socket
    if (!socket || socket.readyState !== WebSocket.OPEN || this.pending.has(reqId)) {
      finish(undefined)
      return
    }
    const timer = setTimeout(() => this.settle(reqId, undefined), ACK_TIMEOUT_MS)
    this.pending.set(reqId, { timer, finish })
    socket.send(JSON.stringify({ cmd, headers: { req_id: reqId }, body }), error => {
      if (error && socket === this.socket) this.settle(reqId, undefined)
    })
  }

  private settle(reqId: string, code: number | undefined): void {
    const pending = this.pending.get(reqId)
    if (!pending) return
    this.pending.delete(reqId)
    clearTimeout(pending.timer)
    pending.finish(code)
  }

  sendProactive(chatId: string, text: string): Promise<void> {
    return this.send({ deliveryId: randomUUID(), chatType: 'dm', chatId, text })
  }

  async send(message: ExternalOutgoingMessage, onProgress?: (remaining: string, sentAttachments: number, sentCards?: number) => Promise<void>): Promise<void> {
    const socket = this.socket
    const context = message.replyContext
    const reqId = context?.connection === this.connection ? field(context, 'reqId') : ''
    // Cards become text lines; files stay in the workshop ledger, which the last line points to.
    const withheld = message.attachments?.length ?? 0
    const cards = message.cards ?? []
    const text = weComReplyText(message)
    let offset = 0
    const parts = splitWeComMarkdown(text)
    for (const [index, content] of parts.entries()) {
      await this.throttle.acquire(`${message.chatType}:${message.chatId}`)
      if (socket !== this.socket || this.current.status !== 'connected') throw new Error('WeCom disconnected')
      const body = { msgtype: 'markdown', markdown: { content } }
      // A previous connection's callback token is no longer valid. Push to the original conversation instead.
      const code = await new Promise<number | undefined>(resolve => {
        if (reqId) this.request('aibot_respond_msg', reqId, body, resolve)
        else this.request('aibot_send_msg', `aibot_send_msg:${randomUUID()}`, {
          ...body, chatid: message.chatId, chat_type: message.chatType === 'group' ? 2 : 1,
        }, resolve)
      })
      if (code !== 0) throw new Error(code === undefined ? 'WeCom delivery unconfirmed' : `WeCom delivery failed (errcode ${code})`)
      offset += content.length
      // The remainder already includes all unsent card lines and file notices. Never append them twice.
      if (index < parts.length - 1 || withheld || cards.length) await onProgress?.(text.slice(offset), withheld, cards.length)
    }
  }
}

/**
 * Read-only WeCom connectivity probe: validates credential format, performs a single
 * `aibot_subscribe` auth handshake over WebSocket and immediately closes the connection.
 */
export async function testWeComConnector(
  credentials: Record<string, unknown>,
  options: {
    url?: string
    timeoutMs?: number
    signal?: AbortSignal
    sanitize?: (text: string, secrets: readonly string[]) => string
  } = {},
): Promise<ConnectorTestOutcome> {
  const secrets = collectSecretStrings(credentials)
  const sanitize = options.sanitize ?? sanitizeConnectorText
  const botId = field(credentials, 'botId').trim()
  const secret = field(credentials, 'secret').trim()
  if (!botId || !secret) {
    return { ok: false, message: '请配置企业微信机器人 BotID 和长连接 Secret' }
  }
  if (/[\s\p{Cc}]/u.test(botId) || /[\s\p{Cc}]/u.test(secret)) {
    return { ok: false, message: '企业微信 BotID 或 Secret 格式无效，不能包含空白或控制字符' }
  }
  if (options.signal?.aborted) {
    return { ok: false, message: '企业微信连通性测试已取消' }
  }

  const effectiveTimeoutMs = Math.max(1, Math.min(options.timeoutMs ?? CONNECTOR_TEST_TIMEOUT_MS, CONNECTOR_TEST_TIMEOUT_MS))
  const url = options.url ?? WECOM_WS_URL

  return new Promise<ConnectorTestOutcome>(resolve => {
    let settled = false
    const reqId = `probe-${randomUUID()}`
    let socket: WebSocket
    try {
      socket = new WebSocket(url, { perMessageDeflate: false, handshakeTimeout: effectiveTimeoutMs })
    } catch {
      resolve({ ok: false, message: '无法连接企业微信长连接服务' })
      return
    }

    const closeSocket = (terminate: boolean): void => {
      if (terminate || socket.readyState !== WebSocket.OPEN) {
        socket.terminate()
        return
      }
      socket.close(1000)
      const force = setTimeout(() => { socket.terminate() }, 200)
      force.unref()
      socket.once('close', () => clearTimeout(force))
    }

    const finish = (outcome: ConnectorTestOutcome, terminate: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      try {
        closeSocket(terminate)
      } catch {
        // Best-effort socket cleanup.
      }
      try {
        const message = outcome.message ? sanitize(outcome.message, secrets).trim() : ''
        const account = outcome.account ? sanitize(outcome.account, secrets).trim() : ''
        resolve({
          ok: outcome.ok,
          ...(account ? { account } : {}),
          ...(message ? { message } : {}),
        })
      } catch {
        resolve(outcome.ok
          ? { ok: true, message: '企业微信鉴权握手成功' }
          : { ok: false, message: '企业微信连通性测试失败' })
      }
    }

    const onAbort = (): void => {
      finish({ ok: false, message: '企业微信连通性测试已取消' }, true)
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      finish({ ok: false, message: '企业微信连接超时（10 秒内未响应）' }, true)
    }, effectiveTimeoutMs)
    timer.unref()

    socket.on('open', () => {
      if (settled) {
        try { closeSocket(true) } catch { /* Best-effort socket cleanup. */ }
        return
      }
      try {
        socket.send(JSON.stringify({
          cmd: 'aibot_subscribe',
          headers: { req_id: reqId },
          body: { bot_id: botId, secret },
        }), error => {
          if (error) finish({ ok: false, message: '企业微信鉴权请求发送失败' }, true)
        })
      } catch {
        finish({ ok: false, message: '企业微信鉴权请求发送失败' }, true)
      }
    })

    socket.on('message', (data, binary) => {
      if (settled || binary) return
      let frame: Record<string, unknown>
      try { frame = record(JSON.parse(data.toString())) } catch { return }
      if (frame.cmd || typeof frame.errcode !== 'number') return
      if (field(frame.headers, 'req_id') !== reqId) return
      if (frame.errcode === 0) {
        finish({ ok: true, message: '企业微信鉴权握手成功' }, false)
      } else {
        finish({ ok: false, message: `企业微信拒绝订阅（errcode ${frame.errcode}），请检查 BotID 和 Secret` }, false)
      }
    })

    socket.on('error', error => {
      const code = typeof (error as NodeJS.ErrnoException)?.code === 'string' ? (error as NodeJS.ErrnoException).code : ''
      finish({ ok: false, message: `无法连接企业微信长连接服务${code ? `（${code}）` : ''}` }, true)
    })

    socket.on('close', () => {
      finish({ ok: false, message: '企业微信在鉴权完成前关闭了连接' }, true)
    })
  })
}

/** Only tests supply a loopback URL. The device configuration cannot redirect credentials. */
export function createWeComConnectorFactory({ url = WECOM_WS_URL }: { url?: string } = {}): ConnectorFactory {
  const factory: ConnectorFactory = ({ credentials }, context) => new WeComConnector(
    field(credentials, 'botId').trim(), field(credentials, 'secret').trim(), url, context,
  )
  factory.test = (credentials, context) => testWeComConnector(credentials, { ...context, url })
  return factory
}
