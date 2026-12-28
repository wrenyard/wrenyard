import { writeDaemonLog } from '../daemon-log.mts'

export const BARK_TIMEOUT_MS = 5_000

export type BarkLevel = 'active' | 'timeSensitive' | 'passive' | 'critical'

export type BarkErrorCode = 'invalid_url' | 'timeout' | 'http_error' | 'network_error' | 'unconfirmed'

export interface BarkNotificationInput {
  url: string | undefined
  title: string
  body: string
  group?: string
  level?: BarkLevel
}

export type BarkLog = (level: 'warn', message: string, meta: Record<string, unknown>) => void

export interface BarkSendOptions {
  timeoutMs?: number
  fetchImpl?: typeof fetch
  log?: BarkLog
  /** Require Bark JSON response `{ code: 200 }` (used by test delivery). */
  verifyDelivery?: boolean
}

export type BarkDeliveryResult =
  | { ok: true; status: number }
  | { ok: false; code: BarkErrorCode; reason: string; status?: number }

export class BarkDeliveryError extends Error {
  constructor(
    readonly code: BarkErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'BarkDeliveryError'
  }
}

const TIMEOUT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
])

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1'
}

/** Validate a Bark endpoint URL without ever echoing the raw URL or device key in error messages. */
export function parseBarkUrl(address: string | undefined): URL {
  const trimmed = address?.trim()
  const url = trimmed ? URL.parse(trimmed) : null
  if (!url || url.username || url.password) {
    throw new Error('Bark 推送地址格式无效，请填写不含认证信息的完整地址')
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
    throw new Error('Bark 推送地址必须使用 HTTPS（仅本机回环地址允许 HTTP）')
  }
  return url
}

/** Return scheme and host only so device keys in pathname/query never leak into logs. */
export function redactBarkUrl(address: string | URL | undefined): string {
  const url = address instanceof URL
    ? address
    : typeof address === 'string' && address.trim()
      ? URL.parse(address.trim())
      : null
  if (!url) return '[INVALID_BARK_URL]'
  return `${url.protocol}//${url.host}/[REDACTED]`
}

function safeErrorCode(error: unknown): string | undefined {
  const candidate = (error as NodeJS.ErrnoException | undefined)?.code
    ?? ((error as { cause?: NodeJS.ErrnoException } | undefined)?.cause?.code)
  return typeof candidate === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/u.test(candidate) ? candidate : undefined
}

function isTimeoutError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return true
  const code = safeErrorCode(error)
  return code !== undefined && TIMEOUT_ERROR_CODES.has(code)
}

function safeWarn(log: BarkLog, message: string, meta: Record<string, unknown>): void {
  try {
    log('warn', message, meta)
  } catch {
    // Logging failures must never interrupt callers.
  }
}

/**
 * Pure async Bark sender shared by Bot alerts, outcome alerts, test delivery, and future pipelines.
 * Never throws; delivery failures are downgraded to sanitized `warn` logs.
 */
export async function sendBarkNotification(
  input: BarkNotificationInput,
  options?: BarkSendOptions,
): Promise<BarkDeliveryResult> {
  const log = options?.log ?? writeDaemonLog
  let parsedUrl: URL
  try {
    parsedUrl = parseBarkUrl(input.url)
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Bark 推送地址格式无效'
    safeWarn(log, 'Bark notification skipped', { code: 'invalid_url', reason })
    return { ok: false, code: 'invalid_url', reason }
  }

  const group = input.group?.trim()
  const payload: Record<string, string> = {
    title: input.title,
    body: input.body,
    ...(group ? { group } : {}),
    ...(input.level ? { level: input.level } : {}),
  }

  const timeoutMs = options?.timeoutMs ?? BARK_TIMEOUT_MS
  const signal = AbortSignal.timeout(timeoutMs)
  const fetchFn = options?.fetchImpl ?? globalThis.fetch

  try {
    const response = await fetchFn(parsedUrl, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })

    if (!response.ok) {
      const reason = `Bark 服务返回 HTTP ${response.status}`
      safeWarn(log, 'Bark notification failed', { host: parsedUrl.host, code: 'http_error', status: response.status })
      return { ok: false, code: 'http_error', status: response.status, reason }
    }

    if (options?.verifyDelivery) {
      const body = await response.json().catch(() => null)
      const barkCode = body && typeof body === 'object' && 'code' in body
        && typeof (body as { code?: unknown }).code === 'number'
        && Number.isFinite((body as { code: number }).code)
        ? (body as { code: number }).code
        : undefined
      if (barkCode !== 200) {
        const reason = barkCode !== undefined
          ? `Bark 服务未确认送达（状态码 ${barkCode}）`
          : 'Bark 服务未返回确认结果，请检查推送地址'
        safeWarn(log, 'Bark notification unconfirmed', {
          host: parsedUrl.host,
          code: 'unconfirmed',
          status: response.status,
          ...(barkCode !== undefined ? { barkCode } : {}),
        })
        return { ok: false, code: 'unconfirmed', status: response.status, reason }
      }
    }

    return { ok: true, status: response.status }
  } catch (error) {
    if (isTimeoutError(error, signal)) {
      const seconds = Math.max(1, Math.round(timeoutMs / 1000))
      const reason = `Bark 推送请求超时（${seconds} 秒），请检查网络连接或服务地址`
      safeWarn(log, 'Bark notification failed', { host: parsedUrl.host, code: 'timeout' })
      return { ok: false, code: 'timeout', reason }
    }
    const errorCode = safeErrorCode(error)
    const reason = errorCode
      ? `Bark 推送网络请求失败（${errorCode}）`
      : 'Bark 推送网络请求失败，请检查地址与网络连接'
    safeWarn(log, 'Bark notification failed', {
      host: parsedUrl.host,
      code: 'network_error',
      ...(errorCode ? { errorCode } : {}),
    })
    return { ok: false, code: 'network_error', reason }
  }
}

export async function testBark(
  address: string,
  options?: Omit<BarkSendOptions, 'verifyDelivery'>,
): Promise<void> {
  const result = await sendBarkNotification(
    { url: address, title: 'Wrenyard 测试通知', body: 'Bark 推送已连通。', group: 'Wrenyard' },
    { ...options, verifyDelivery: true },
  )
  if (!result.ok) {
    throw new BarkDeliveryError(result.code, result.reason, result.status)
  }
}
