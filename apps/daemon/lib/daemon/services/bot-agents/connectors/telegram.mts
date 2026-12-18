/** Telegram Bot API long polling, https://core.telegram.org/bots/api */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { dirname, extname, join } from 'node:path'
import { MAX_CHANNEL_ATTACHMENT_BYTES, MAX_CHANNEL_VIDEO_BYTES, type TicketCardPayload } from '@wrenyard/protocol/channel'
import { TICKET_IMAGE_TYPES } from '@wrenyard/protocol/common'
import {
  unreceivedAttachmentNote,
  ExternalRequestRefused,
  type ConnectorFactory, type ExternalButton, type ExternalCallbackQuery, type ExternalChatType, type ExternalConnector, type ExternalConnectorHandlers, type ExternalConnectorStatusSnapshot,
  type ExternalIncomingAttachment, type ExternalIncomingMessage, type ExternalOutgoingAttachment, type ExternalOutgoingMessage,
} from './types.mts'
import { telegramTicketCard } from '../ticket-cards.mts'

const TELEGRAM_API_BASE_URL = 'https://api.telegram.org'
/** `sendMessage` accepts up to 4096 UTF-16 code units, which are also the units of JS string indexes. */
const TELEGRAM_TEXT_MAX = 4096
/** Seconds a `getUpdates` request is held when nothing is pending. */
const TELEGRAM_POLL_TIMEOUT_S = 30
/** Idle limit of one request; a long poll may sit out the poll timeout plus a margin. */
const TELEGRAM_REQUEST_TIMEOUT_MS = 15_000
const TELEGRAM_POLL_LIMIT_MS = (TELEGRAM_POLL_TIMEOUT_S + 15) * 1000
/** Idle limit of one file download, which may carry up to 20 MB. */
const TELEGRAM_DOWNLOAD_TIMEOUT_MS = 60_000
/** The Bot API lets a Bot download files of at most 20 MB. */
const TELEGRAM_DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024
const TELEGRAM_RECONNECT_MIN_MS = 1_000
const TELEGRAM_RECONNECT_MAX_MS = 60_000
/** Longest wait honoured from a `retry_after`, so one answer cannot park the connector for good. */
const TELEGRAM_RETRY_AFTER_MAX_S = 3_600
const TELEGRAM_UNSUPPORTED_MESSAGE_REPLY = '暂时只能处理文字'
const TOKEN_INVALID_REASON = 'Bot Token 无效，已停止重试，请在设置页更新'
const POLLING_CONFLICT_REASON = '该 Bot 正被其他程序轮询或设置了 Webhook，已停止重试'
const UNSUPPORTED_MESSAGE_LABEL = '[暂不支持的消息]'
/** Media the connector downloads for the workshop; each is read as a photo, a document or a video. */
const DOWNLOADABLE: readonly (readonly [field: string, kind: MediaKind])[] = [
  ['photo', 'photo'], ['document', 'document'], ['video', 'video'],
]
const MEDIA_LABELS: readonly (readonly [field: string, label: string])[] = [
  ['photo', '[图片]'], ['sticker', '[贴图]'], ['document', '[文件]'], ['video', '[视频]'], ['video_note', '[视频]'],
  ['animation', '[动画]'], ['voice', '[语音]'], ['audio', '[语音]'], ['contact', '[联系人]'], ['location', '[位置]'],
  ['venue', '[位置]'], ['poll', '[投票]'], ['dice', '[骰子]'],
]

interface TelegramUser {
  id: number
  is_bot?: boolean
  first_name?: string
  last_name?: string
  username?: string
}

interface TelegramMessage {
  message_id: number
  from?: TelegramUser
  chat?: { id: number; type: string; title?: string }
  text?: string
  caption?: string
  entities?: { type: string; offset: number; length: number; user?: TelegramUser }[]
  reply_to_message?: TelegramMessage
  [field: string]: unknown
}

interface TelegramFile {
  file_id: string
  file_size?: number
  file_path?: string
}

interface TelegramUpdate {
  update_id: number
  message?: TelegramMessage
  callback_query?: TelegramCallbackQuery
}

interface TelegramCallbackQuery {
  id: string
  from?: TelegramUser
  message?: TelegramMessage
  data?: string
}

type MediaKind = 'photo' | 'document' | 'video'

/**
 * What one message asks the connector to fetch: the file to download, the name to store it under when the
 * member gave one, and the size limit of its kind. `name` is absent when Telegram supplies no file name.
 */
interface PendingMedia {
  kind: MediaKind
  fileId: string
  messageId: number
  limit: number
  name?: string
  mime?: string
  size?: number
}

const MEDIA_LIMITS: Record<MediaKind, number> = { photo: MAX_CHANNEL_ATTACHMENT_BYTES, document: MAX_CHANNEL_ATTACHMENT_BYTES, video: MAX_CHANNEL_VIDEO_BYTES }
/** The file extension of each attachment type the workshop reads; the content is still checked on arrival. */
const TYPE_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'application/pdf': 'pdf', 'text/markdown': 'md', 'text/plain': 'txt',
  'application/json': 'json', 'text/csv': 'csv', 'text/html': 'html', 'application/zip': 'zip',
}

/** The name of a file Telegram sent without one: its kind and message, ending in the extension its declared type or stored path carries. */
function fallbackName(media: PendingMedia, filePath?: string): string {
  const type = media.mime?.toLowerCase()
  const stored = filePath ? /^\.[a-z0-9]{1,10}$/iu.exec(extname(filePath))?.[0].slice(1) : undefined
  const extension = (type && TYPE_EXTENSIONS[type]) || stored
  return `${media.kind}-${media.messageId}${extension ? `.${extension}` : ''}`
}

/** A name the channel attachment store accepts: no separators or control characters, no leading dot, at most 100 characters. */
function attachmentName(name: unknown, fallback: string): string {
  const cleaned = typeof name === 'string'
    ? Array.from(name.split(/[/\\]/u).at(-1)!.replace(/^\.+|[. ]+$/gu, '').replace(/[:<>"|?*\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, '_').trim()).slice(0, 100).join('')
    : ''
  return cleaned || fallback
}

/** The photo, document or video of one message; the largest photo size is the one Telegram lists last. */
function pendingMedia(message: TelegramMessage): PendingMedia | undefined {
  const kind = DOWNLOADABLE.find(([field]) => message[field] !== undefined)?.[1]
  if (!kind) return undefined
  const limit = MEDIA_LIMITS[kind]
  if (kind === 'photo') {
    const photo = Array.isArray(message.photo) ? message.photo.at(-1) as TelegramFile | undefined : undefined
    if (typeof photo?.file_id !== 'string') return undefined
    return { kind, fileId: photo.file_id, messageId: message.message_id, name: `photo-${message.message_id}.jpg`, limit,
      ...(typeof photo.file_size === 'number' ? { size: photo.file_size } : {}) }
  }
  const file = message[kind] as (Partial<TelegramFile> & { file_name?: string; mime_type?: string }) | undefined
  if (typeof file?.file_id !== 'string') return undefined
  const name = attachmentName(file.file_name, '')
  return { kind, fileId: file.file_id, messageId: message.message_id, limit,
    ...(name ? { name } : {}), ...(typeof file.mime_type === 'string' && file.mime_type ? { mime: file.mime_type } : {}),
    ...(typeof file.file_size === 'number' ? { size: file.file_size } : {}) }
}

/** A refused Bot API call. Method and status are safe to report; the body may echo the request, so it is dropped here. */
class TelegramApiError extends ExternalRequestRefused {
  constructor(readonly method: string, status: number, readonly retryAfterSeconds?: number) {
    super(status)
    this.message = `${method} returned HTTP ${status}`
  }
}

/** The daemon rejected an update. The offset stays, so Telegram offers that update again. */
class UpdateProcessingError extends Error {
  constructor() {
    super('Telegram update processing failed')
  }
}

/** No answer arrived in time; named like a DOM timeout so it is told apart from a network fault. */
class TelegramTimeoutError extends Error {
  override readonly name = 'TimeoutError'
}

/** What the connector does after a failed step: stop until its configuration changes, or wait and try again. */
type Recovery = { kind: 'stopped'; reason: string } | { kind: 'retry'; delayMs: number; reason: string }

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The system error code behind a failed request, when Node reported one. */
function networkCode(error: unknown): string {
  const detail = error as { code?: unknown; cause?: { code?: unknown } } | null
  const code = detail?.code ?? detail?.cause?.code
  return typeof code === 'string' ? code : ''
}

/** What the log says about a failure: never the request URL, never the response body. */
function failureDetail(error: unknown): string {
  if (error instanceof TelegramApiError) return error.message
  if (error instanceof UpdateProcessingError) return 'the update was not accepted'
  if (error instanceof TelegramTimeoutError) return 'no answer in time'
  const code = networkCode(error)
  return code || errorText(error)
}

function clampRetryAfter(seconds: number | undefined): number {
  return Math.min(Math.max(Math.ceil(seconds ?? 1), 1), TELEGRAM_RETRY_AFTER_MAX_S)
}

/**
 * Decide what follows one failure of the connection loop. Only an unauthorized token, a polling
 * conflict or another client error stops the connector for good; network faults, timeouts, 5xx and
 * rate limits wait and retry. Reasons never carry the response body, which may echo the request.
 */
function telegramRecovery(error: unknown, retryDelayMs: number): Recovery {
  const seconds = retryDelayMs / 1000
  if (error instanceof TelegramApiError) {
    if (error.status === 401) return { kind: 'stopped', reason: TOKEN_INVALID_REASON }
    if (error.status === 409) return { kind: 'stopped', reason: POLLING_CONFLICT_REASON }
    if (error.status === 429) {
      const wait = clampRetryAfter(error.retryAfterSeconds)
      return { kind: 'retry', delayMs: wait * 1000, reason: `Telegram 限流，${wait}s后重试` }
    }
    if (error.status >= 500) {
      return { kind: 'retry', delayMs: retryDelayMs, reason: `Telegram 服务暂不可用（HTTP ${error.status}），${seconds}s后重连` }
    }
    return { kind: 'stopped', reason: `Telegram 拒绝请求（HTTP ${error.status}），已停止重试，请检查 Bot 配置` }
  }
  if (error instanceof UpdateProcessingError) return { kind: 'retry', delayMs: retryDelayMs, reason: `Telegram 消息处理失败，${seconds}s后重试` }
  if (error instanceof Error && error.name === 'TimeoutError') {
    return { kind: 'retry', delayMs: retryDelayMs, reason: `Telegram 请求超时，${seconds}s后重连` }
  }
  const code = networkCode(error)
  return { kind: 'retry', delayMs: retryDelayMs, reason: `Telegram 连接断开${code ? `（${code}）` : ''}，${seconds}s后重连` }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Match `@username` at a username boundary, case-insensitively, as Telegram does. */
function mentionPattern(prefix: string, botUsername: string): RegExp | undefined {
  return botUsername ? new RegExp(`${prefix}@${escapeRegExp(botUsername)}(?![A-Za-z0-9_])`, 'iu') : undefined
}

/** Group messages reach the Bot only when they name it: a mention, a reply to its message, or `/command@Bot`. */
function addressesBot(message: TelegramMessage, botUsername: string, botId: number | undefined): boolean {
  const text = typeof message.text === 'string' ? message.text : typeof message.caption === 'string' ? message.caption : ''
  const mention = mentionPattern('', botUsername)
  const named = mention?.test(text) || (message.entities ?? []).some(entity => {
    if (entity.type === 'mention') return text.slice(entity.offset, entity.offset + entity.length).toLowerCase() === `@${botUsername}`
    return entity.type === 'text_mention' && entity.user?.username?.toLowerCase() === botUsername
  })
  if (named) return true
  const replied = message.reply_to_message?.from
  return replied !== undefined && ((botId !== undefined && replied.id === botId) || replied.username?.toLowerCase() === botUsername)
}

/** Drop the leading mention, or the Bot name of a slash command, so the Bot reads the message body only. */
function stripMention(text: string, botUsername: string): string {
  const name = escapeRegExp(botUsername)
  return (botUsername ? text
    .replace(new RegExp(`^(\\/[^\\s@]+?)@${name}(?![A-Za-z0-9_])`, 'iu'), '$1')
    .replace(new RegExp(`^@${name}(?![A-Za-z0-9_])`, 'iu'), '') : text)
    .replace(/^[\s,，:：]+/u, '')
    .trim()
}

/** Map one Telegram message to the connector contract; messages the Bot does not read map to nothing. */
function incomingMessage(
  message: TelegramMessage | undefined,
  botUsername: string,
  botId: number | undefined,
): ExternalIncomingMessage | undefined {
  // Messages of other bots are skipped, so two bots can never wake each other.
  if (!message || typeof message.message_id !== 'number' || !message.from || message.from.is_bot || !message.chat) return undefined
  const chatType: ExternalChatType | undefined = message.chat.type === 'private' ? 'dm'
    : message.chat.type === 'group' || message.chat.type === 'supergroup' ? 'group' : undefined
  if (!chatType) return undefined
  if (chatType === 'group' && !addressesBot(message, botUsername, botId)) return undefined
  const senderName = [message.from.first_name, message.from.last_name].filter(Boolean).join(' ') || message.from.username
  const base = {
    messageId: `${message.chat.id}:${message.message_id}`,
    chatType,
    chatId: String(message.chat.id),
    ...(chatType === 'group' && message.chat.title ? { chatTitle: message.chat.title } : {}),
    senderId: String(message.from.id),
    ...(senderName ? { senderName } : {}),
  }
  if (typeof message.text === 'string') {
    const text = (chatType === 'group' ? stripMention(message.text, botUsername) : message.text).trim()
    return text ? { ...base, text } : undefined
  }
  const caption = typeof message.caption === 'string' ? (chatType === 'group' ? stripMention(message.caption, botUsername) : message.caption).trim() : ''
  // A photo, document or video is downloaded for the workshop and its caption is the body; the Bot reads it like text.
  const media = pendingMedia(message)
  if (media) return { ...base, text: caption || `${MEDIA_LABELS.find(([field]) => field === media.kind)![1]}${media.kind === 'document' && media.name ? ` ${media.name}` : ''}` }
  // Other media cannot be read: the fixed answer goes back without waking the Bot.
  const label = MEDIA_LABELS.find(([field]) => message[field] !== undefined)?.[1] ?? UNSUPPORTED_MESSAGE_LABEL
  return { ...base, text: caption ? `${label}\n${caption}` : label, fixedReply: TELEGRAM_UNSUPPORTED_MESSAGE_REPLY }
}

/** Map one Telegram callback query to the connector contract; a press without a readable message maps to nothing. */
function incomingCallback(query: TelegramCallbackQuery | undefined): ExternalCallbackQuery | undefined {
  const message = query?.message
  if (!query || typeof query.id !== 'string' || !query.from || !message || typeof message.message_id !== 'number' || !message.chat ||
      typeof query.data !== 'string') return undefined
  const chatType: ExternalChatType | undefined = message.chat.type === 'private' ? 'dm'
    : message.chat.type === 'group' || message.chat.type === 'supergroup' ? 'group' : undefined
  if (!chatType) return undefined
  const senderName = [query.from.first_name, query.from.last_name].filter(Boolean).join(' ') || query.from.username
  return {
    callbackId: query.id,
    chatType,
    chatId: String(message.chat.id),
    messageId: `${message.chat.id}:${message.message_id}`,
    senderId: String(query.from.id),
    ...(senderName ? { senderName } : {}),
    data: query.data,
  }
}

/**
 * Split a reply into parts of at most 4096 code units: after a paragraph, else after a line, else
 * at the limit, never inside a surrogate pair. Splitting the unsent remainder yields the same parts again.
 */
function splitTelegramText(text: string): string[] {
  const parts: string[] = []
  let start = 0
  while (text.length - start > TELEGRAM_TEXT_MAX) {
    let end = start + TELEGRAM_TEXT_MAX
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end -= 1
    const window = text.slice(start, end)
    const paragraph = window.lastIndexOf('\n\n')
    const line = window.lastIndexOf('\n')
    if (paragraph >= 0) end = start + paragraph + 2
    else if (line >= 0) end = start + line + 1
    parts.push(text.slice(start, end))
    start = end
  }
  if (start < text.length) parts.push(text.slice(start))
  return parts.filter(part => part.trim() !== '')
}

/** Telegram wants a numeric chat id as a number; anything else (a `@channelname`) stays a string. */
function chatTarget(chatId: string): number | string {
  return /^-?\d+$/u.test(chatId) ? Number(chatId) : chatId
}

/** The numeric Telegram message id behind `<chat.id>:<message_id>`. */
function numericMessageId(messageId: string | undefined): number | undefined {
  const id = messageId?.split(':')[1]
  return id !== undefined && /^\d+$/u.test(id) ? Number(id) : undefined
}

/** One button per row, each carrying what the Bot API sends back when it is pressed. */
function inlineKeyboard(buttons: readonly ExternalButton[]): { inline_keyboard: { text: string; callback_data: string }[][] } {
  return { inline_keyboard: buttons.map(button => [{ text: button.label, callback_data: button.data }]) }
}

/** The Bot API method and its file field for one reply attachment: photos, videos and everything else as documents. */
function uploadMethod(mime: string): { method: string; field: string } {
  if (photoTypes.has(mime)) return { method: 'sendPhoto', field: 'photo' }
  if (mime.startsWith('video/')) return { method: 'sendVideo', field: 'video' }
  return { method: 'sendDocument', field: 'document' }
}
const photoTypes = new Set<string>(TICKET_IMAGE_TYPES)

/** A `multipart/form-data` body of text fields and one file, as the Bot API expects for uploads. */
function multipart(fields: Record<string, string>, file: { field: string; name: string; mime: string; data: Buffer }): { body: Buffer; contentType: string } {
  const boundary = `----wrenyard${randomUUID()}`
  const parts: Buffer[] = []
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`))
  }
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.name.replace(/["\\\r\n]/gu, '_')}"\r\nContent-Type: ${file.mime}\r\n\r\n`),
    file.data, Buffer.from(`\r\n--${boundary}--\r\n`))
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` }
}

class TelegramConnector implements ExternalConnector {
  private handlers?: ExternalConnectorHandlers
  private current: ExternalConnectorStatusSnapshot = { status: 'disconnected' }
  private readonly offsetPath: string
  private running = false
  private controller = new AbortController()
  private loop: Promise<void> = Promise.resolve()
  private retry?: NodeJS.Timeout
  /** The next update to ask for; undefined lets Telegram start at its earliest unconfirmed update. */
  private offset?: number
  private botId?: number
  private botUsername = ''
  private retryDelayMs = TELEGRAM_RECONNECT_MIN_MS

  constructor(
    connectorId: string,
    private readonly token: string,
    private readonly baseUrl: string,
    private readonly context: Parameters<ConnectorFactory>[1],
  ) {
    this.offsetPath = join(context.stateDir, 'telegram', `${connectorId}.json`)
  }

  status(): ExternalConnectorStatusSnapshot {
    return this.current
  }

  private setStatus(snapshot: ExternalConnectorStatusSnapshot): void {
    this.current = snapshot
    this.handlers?.onStatusChange(snapshot)
  }

  async start(handlers: ExternalConnectorHandlers): Promise<void> {
    if (this.handlers) return
    this.handlers = handlers
    if (!this.token) {
      this.setStatus({ status: 'error', reason: '请配置 Telegram Bot Token' })
      return
    }
    if (!URL.canParse(this.baseUrl) || !/^https?:$/u.test(new URL(this.baseUrl).protocol)) {
      this.setStatus({ status: 'error', reason: 'Telegram API 地址无效，请填写 http(s) 地址' })
      return
    }
    this.running = true
    this.controller = new AbortController()
    this.setStatus({ status: 'connecting' })
    this.loop = this.run(this.controller.signal)
  }

  async stop(): Promise<void> {
    this.running = false
    clearTimeout(this.retry)
    this.controller.abort()
    await this.loop
    this.handlers = undefined
    this.current = { status: 'disconnected', reason: '连接已停止' }
  }

  /** Verify the Bot, then poll until stopped; each failure decides whether to retry with backoff or to stop. */
  private async run(signal: AbortSignal): Promise<void> {
    try {
      await mkdir(dirname(this.offsetPath), { recursive: true })
      this.offset = await this.readOffset()
    } catch (error) {
      // Without a stored offset Telegram replays its unconfirmed updates; the manager deduplicates them.
      this.context.log('warn', `Telegram offset file unreadable: ${errorText(error)}`)
    }
    while (this.running) {
      try {
        this.setStatus({ status: 'connecting' })
        const me = await this.call<TelegramUser>('getMe', {}, signal)
        if (!this.running) return
        this.botId = typeof me?.id === 'number' ? me.id : undefined
        this.botUsername = typeof me?.username === 'string' ? me.username.toLowerCase() : ''
        this.setStatus({ status: 'connected', ...(this.botUsername ? { account: `@${this.botUsername}` } : {}) })
        this.context.log('info', `Telegram connected${this.botUsername ? ` as @${this.botUsername}` : ''}`)
        await this.poll(signal)
        return
      } catch (error) {
        if (!this.running) return
        const recovery = telegramRecovery(error, this.retryDelayMs)
        this.context.log(recovery.kind === 'stopped' ? 'error' : 'warn',
          `Telegram ${recovery.kind === 'stopped' ? 'stopped' : 'retrying'} (${failureDetail(error)})`)
        if (recovery.kind === 'stopped') {
          this.setStatus({ status: 'error', reason: recovery.reason })
          return
        }
        this.retryDelayMs = Math.min(this.retryDelayMs * 2, TELEGRAM_RECONNECT_MAX_MS)
        this.setStatus({ status: 'connecting', reason: recovery.reason })
        await this.pause(recovery.delayMs, signal)
      }
    }
  }

  /** Long-poll updates; the stored offset advances only once the daemon has accepted each update. */
  private async poll(signal: AbortSignal): Promise<void> {
    while (this.running) {
      const updates = await this.call<TelegramUpdate[]>('getUpdates', {
        ...(this.offset !== undefined ? { offset: this.offset } : {}),
        timeout: TELEGRAM_POLL_TIMEOUT_S,
        allowed_updates: ['message', 'callback_query'],
      }, signal)
      // A completed long poll proves the connection, so the next failure starts the backoff over.
      this.retryDelayMs = TELEGRAM_RECONNECT_MIN_MS
      for (const update of Array.isArray(updates) ? updates : []) {
        if (!this.running) return
        // An update behind the next expected one was accepted in this run; Telegram offers it again only
        // when the offset file stayed behind, and its files need no second download.
        if (!update || !Number.isSafeInteger(update.update_id) || (this.offset !== undefined && update.update_id < this.offset)) continue
        const message = incomingMessage(update.message, this.botUsername, this.botId)
        if (message) {
          try {
            await this.handlers?.onMessage(await this.receiveMedia(update.message!, message))
          } catch (error) {
            this.context.log('warn', `Telegram update ${update.update_id} was not accepted: ${errorText(error)}`)
            throw new UpdateProcessingError()
          }
        }
        const callback = incomingCallback(update.callback_query)
        if (callback) {
          try {
            await this.handlers?.onCallback?.(callback)
          } catch (error) {
            this.context.log('warn', `Telegram update ${update.update_id} was not accepted: ${errorText(error)}`)
            throw new UpdateProcessingError()
          }
        }
        this.offset = update.update_id + 1
        await this.saveOffset(this.offset)
      }
    }
  }

  /** Resolve after the delay or at once when the connector stops. */
  private pause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const done = (): void => {
        clearTimeout(this.retry)
        signal.removeEventListener('abort', done)
        resolve()
      }
      this.retry = setTimeout(done, ms)
      if (signal.aborted) done()
      else signal.addEventListener('abort', done, { once: true })
    })
  }

  private async readOffset(): Promise<number | undefined> {
    const parsed = JSON.parse(await readFile(this.offsetPath, 'utf8')) as { offset?: unknown } | null
    return typeof parsed?.offset === 'number' && Number.isSafeInteger(parsed.offset) && parsed.offset >= 0 ? parsed.offset : undefined
  }

  private async saveOffset(offset: number): Promise<void> {
    const temporary = `${this.offsetPath}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, `${JSON.stringify({ version: 1, offset })}\n`, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.offsetPath)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      // The in-memory offset still advances; after a restart Telegram replays from the stored one and the manager deduplicates.
      this.context.log('warn', `Telegram offset could not be saved: ${errorText(error)}`)
    }
  }

  private call<T>(method: string, body: object, signal: AbortSignal): Promise<T> {
    return this.post(method, Buffer.from(JSON.stringify(body)), 'application/json', signal)
  }

  /**
   * POST to one Bot API method. The token is in the request path, so neither the URL nor the response
   * body is ever reported: a refusal keeps its HTTP status and `retry_after` only.
   */
  private post<T>(method: string, payload: Buffer, contentType: string, signal: AbortSignal): Promise<T> {
    const request = (this.baseUrl.startsWith('https:') ? httpsRequest : httpRequest)(`${this.baseUrl}/bot${this.token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': contentType, 'content-length': String(payload.length) },
      timeout: method === 'getUpdates' ? TELEGRAM_POLL_LIMIT_MS : TELEGRAM_REQUEST_TIMEOUT_MS,
    })
    return new Promise<T>((resolve, reject) => {
      const abort = (): void => { request.destroy(signal.reason) }
      request.on('error', reject)
      request.on('timeout', () => request.destroy(new TelegramTimeoutError('Telegram request timed out')))
      request.on('response', response => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('error', reject)
        response.on('end', () => {
          signal.removeEventListener('abort', abort)
          let parsed: { ok?: unknown; result?: T; parameters?: { retry_after?: unknown } } | undefined
          try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* A non-JSON answer is reported by its status alone. */ }
          const status = response.statusCode ?? 0
          if (status < 200 || status >= 300 || parsed?.ok !== true) {
            const retryAfter = parsed?.parameters?.retry_after
            reject(new TelegramApiError(method, status, typeof retryAfter === 'number' && Number.isFinite(retryAfter) ? retryAfter : undefined))
            return
          }
          resolve(parsed!.result as T)
        })
      })
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
      request.end(payload)
    })
  }

  sendProactive(chatId: string, text: string): Promise<void> {
    return this.send({ deliveryId: randomUUID(), chatType: 'dm', chatId, text })
  }

  /** Send text, then one message per ticket card, then attachments; every acknowledged step is checkpointed. */
  async send(message: ExternalOutgoingMessage, onProgress?: (remaining: string, sentAttachments: number, sentCards?: number) => Promise<void>): Promise<void> {
    const signal = this.controller.signal
    // In a group the first part answers the message that started the turn.
    const replyTo = message.chatType === 'group' ? numericMessageId(message.replyToMessageId) : undefined
    const parts = splitTelegramText(message.text)
    const cards = message.cards ?? []
    const attachments = message.attachments ?? []
    for (const [index, part] of parts.entries()) {
      await this.withRetry(() => this.sendPart(message.chatId, part, index === 0 ? replyTo : undefined, signal), signal)
      // The text is complete before the first card or attachment, so redelivery never repeats a part.
      if (index < parts.length - 1 || cards.length > 0 || attachments.length > 0) await onProgress?.(parts.slice(index + 1).join(''), 0, 0)
    }
    for (const [index, card] of cards.entries()) {
      await this.sendTicketCard(message.chatId, card, signal)
      await onProgress?.('', 0, index + 1)
    }
    for (const [index, file] of attachments.entries()) {
      await this.withRetry(() => this.sendAttachment(message.chatId, file, signal), signal)
      await onProgress?.('', index + 1, cards.length)
    }
  }

  /** Run one send; a 429 waits the announced seconds and runs it again, so no part is lost. */
  private async withRetry<T>(send: () => Promise<T>, signal: AbortSignal): Promise<T> {
    for (;;) {
      try {
        return await send()
      } catch (error) {
        if (!(error instanceof TelegramApiError) || error.status !== 429 || !this.running) throw error
        const wait = clampRetryAfter(error.retryAfterSeconds)
        this.context.log('info', `Telegram rate limit: resending in ${wait}s`)
        await this.pause(wait * 1000, signal)
        if (!this.running) throw new Error('Telegram 连接已停止')
      }
    }
  }

  private sendPart(chatId: string, text: string, replyTo: number | undefined, signal: AbortSignal): Promise<void> {
    return this.call('sendMessage', {
      chat_id: chatTarget(chatId),
      text,
      // Plain text: a parse mode that fails to parse would drop the whole part.
      ...(replyTo !== undefined ? { reply_parameters: { message_id: replyTo } } : {}),
    }, signal)
  }

  /** HTML is preferred; a 400 means Telegram rejected its markup, so retry this same card as plain text. */
  private async sendTicketCard(chatId: string, card: TicketCardPayload, signal: AbortSignal): Promise<void> {
    const { html, plain } = telegramTicketCard(card, TELEGRAM_TEXT_MAX)
    try {
      await this.withRetry(() => this.call('sendMessage', {
        chat_id: chatTarget(chatId), text: html, parse_mode: 'HTML',
      }, signal), signal)
    } catch (error) {
      if (!(error instanceof TelegramApiError) || error.status !== 400) throw error
      await this.withRetry(() => this.sendPart(chatId, plain, undefined, signal), signal)
    }
  }

  /** Upload one reply attachment as a photo, a video or a document. */
  private async sendAttachment(chatId: string, file: ExternalOutgoingAttachment, signal: AbortSignal): Promise<void> {
    const { method, field } = uploadMethod(file.mime)
    const { body, contentType } = multipart({ chat_id: String(chatTarget(chatId)) }, { field, ...file, data: await readFile(file.path) })
    await this.post(method, body, contentType, signal)
  }

  /**
   * Download the photo, document or video of one message. A file Telegram offers no path for, one above
   * its limit and any failure of the fetch end in a note on the text, so the message itself still arrives.
   */
  private async receiveMedia(source: TelegramMessage, message: ExternalIncomingMessage): Promise<ExternalIncomingMessage> {
    const media = pendingMedia(source)
    if (!media) return message
    let data: Buffer | undefined
    let filePath: string | undefined
    if (media.size !== undefined && media.size > media.limit) {
      this.context.log('info', `Telegram ${media.kind} above the attachment limit (${media.size} bytes) was not downloaded`)
    } else {
      try {
        const file = await this.call<TelegramFile>('getFile', { file_id: media.fileId }, this.controller.signal)
        // A file above the Bot API download limit comes back without a path.
        filePath = typeof file?.file_path === 'string' && file.file_path ? file.file_path : undefined
        if (filePath) data = await this.fetchFile(filePath, Math.min(media.limit, TELEGRAM_DOWNLOAD_MAX_BYTES))
        if (!data) this.context.log('info', `Telegram ${media.kind} has no downloadable file`)
      } catch (error) {
        if (!this.running) throw error
        this.context.log('warn', `Telegram ${media.kind} could not be downloaded (${failureDetail(error)})`)
      }
    }
    const name = media.name ?? fallbackName(media, filePath)
    const attachments: ExternalIncomingAttachment[] = data ? [{ name, data }] : []
    return {
      ...message,
      text: [message.text, ...(data ? [] : [unreceivedAttachmentNote(name)])].join('\n'),
      ...(attachments.length > 0 && { attachments }),
    }
  }

  /** GET one file; nothing once the answer grows past `maxBytes`. */
  private fetchFile(filePath: string, maxBytes: number): Promise<Buffer | undefined> {
    const signal = this.controller.signal
    const request = (this.baseUrl.startsWith('https:') ? httpsRequest : httpRequest)(`${this.baseUrl}/file/bot${this.token}/${filePath}`, {
      method: 'GET', timeout: TELEGRAM_DOWNLOAD_TIMEOUT_MS,
    })
    return new Promise((resolve, reject) => {
      let settled = false
      // Every outcome settles once and lets go of the abort listener; a late error of a dropped request is ignored.
      const finish = (run: () => void): void => { if (!settled) { settled = true; signal.removeEventListener('abort', abort); run() } }
      const abort = (): void => { request.destroy(signal.reason) }
      const fail = (error: unknown): void => finish(() => reject(error))
      const chunks: Buffer[] = []
      let received = 0
      request.on('error', fail)
      request.on('timeout', () => request.destroy(new TelegramTimeoutError('Telegram download timed out')))
      request.on('response', response => {
        if (response.statusCode !== 200) {
          // The body may echo the request path; only the status is kept.
          response.resume()
          fail(new TelegramApiError('getFile', response.statusCode ?? 0))
          return
        }
        response.on('data', (chunk: Buffer) => {
          received += chunk.length
          if (received > maxBytes) {
            request.destroy()
            finish(() => resolve(undefined))
          } else chunks.push(chunk)
        })
        response.on('error', fail)
        response.on('end', () => finish(() => resolve(Buffer.concat(chunks))))
      })
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
      request.end()
    })
  }

  async typing(_chatType: ExternalChatType, chatId: string): Promise<void> {
    await this.call('sendChatAction', { chat_id: chatTarget(chatId), action: 'typing' }, this.controller.signal)
  }

  /** A plain-text message with one button per row; `<chat id>:<message id>` of it comes back. */
  async sendButtons(chatId: string, text: string, buttons: readonly ExternalButton[]): Promise<string> {
    const signal = this.controller.signal
    const message = await this.withRetry(() => this.call<TelegramMessage>('sendMessage', {
      chat_id: chatTarget(chatId),
      text,
      reply_markup: inlineKeyboard(buttons),
    }, signal), signal)
    if (typeof message?.message_id !== 'number') throw new Error('Telegram sent no message')
    return `${chatId}:${message.message_id}`
  }

  /** Answer one button press; the answer ends the loading state of the pressed button. */
  async answerCallback(callbackId: string, text: string, alert: boolean): Promise<void> {
    await this.call('answerCallbackQuery', { callback_query_id: callbackId, text, show_alert: alert }, this.controller.signal)
  }

  /** Replace the text of a sent message and its buttons. A keyboard left out would stay, so none is sent as an empty one. */
  async editMessage(chatId: string, messageId: string, text: string, buttons?: readonly ExternalButton[]): Promise<void> {
    const signal = this.controller.signal
    const platformId = numericMessageId(messageId)
    if (platformId === undefined) throw new Error('Telegram message id is invalid')
    await this.withRetry(() => this.call('editMessageText', {
      chat_id: chatTarget(chatId),
      message_id: platformId,
      text,
      reply_markup: buttons ? inlineKeyboard(buttons) : { inline_keyboard: [] },
    }, signal), signal)
  }
}

export function createTelegramConnectorFactory(): ConnectorFactory {
  return ({ id, credentials }, context) => new TelegramConnector(
    id,
    typeof credentials.token === 'string' ? credentials.token.trim() : '',
    typeof credentials.apiBaseUrl === 'string' && credentials.apiBaseUrl.trim()
      ? credentials.apiBaseUrl.trim().replace(/\/+$/u, '')
      : TELEGRAM_API_BASE_URL,
    context,
  )
}
