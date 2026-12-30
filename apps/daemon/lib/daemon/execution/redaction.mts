export const SENSITIVE_KEYS: string[] = [
  'token',
  'secret',
  'password',
  'passwd',
  'api_key',
  'apikey',
  'authorization',
  'auth',
  'credential',
  'private_key',
  'access_key',
  'cookie',
  'passphrase',
  'session_key',
  'signing_key',
  'encryption_key',
  'master_key',
  'database_url',
  'redis_url',
  'mongodb_uri',
  'connection_string',
  'conn_str',
]

const TOOL_RESULT_OUTPUT_TAIL_MAX_LEN = 500
const REDACTED = '[REDACTED]'
const REDACTED_JSON_LITERAL = '"[REDACTED]"'
const TRUNCATION_MARKER = '…'
const ASYNC_LINE_REDACTION_THRESHOLD = 64 * 1024
const ASYNC_KV_YIELD_INTERVAL = 4096
const ASYNC_SCAN_YIELD_CHARS = 65_536
const ASYNC_JOIN_BATCH_PARTS = 2048
const ASYNC_JOIN_BATCH_CHARS = 65_536
const ASYNC_REDUCE_BATCH_PARTS = 512
const ASYNC_REDUCE_BATCH_CHARS = 262_144
const MAX_NESTED_JSON_REDACTION_DEPTH = 8

interface AsyncScanBudget {
  ops: number
}

const TOKEN_USAGE_KEYS = new Set<string>([
  'inputtokens',
  'outputtokens',
  'totaltokens',
  'reasoningoutputtokens',
  'cachedinputtokens',
  'cachereadinputtokens',
  'cachecreationinputtokens',
  // Structural provenance for normalized token usage. This is not a bearer
  // token or credential; preserving it is required for the versioned TPS
  // contract. Credential-shaped keys such as access_token remain redacted.
  'tokenscope',
  // Source timestamp (first_token_at_ms) in the TPS sample. This is a
  // numeric timestamp describing when the first token was produced, not a
  // credential. It must survive redaction; credential keys such as
  // access_token / auth_token remain redacted.
  'firsttokenatms',
])

const NORMALIZED_SENSITIVE_KEYS: readonly string[] = SENSITIVE_KEYS.map(normalizeKey)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function isSensitiveKey(key: string): boolean {
  if (key.length < 4) return false
  const lowerKey = key.toLowerCase()
  const normalizedKey = normalizeKey(key)
  if (TOKEN_USAGE_KEYS.has(normalizedKey)) return false
  for (let i = 0; i < SENSITIVE_KEYS.length; i++) {
    if (lowerKey.includes(SENSITIVE_KEYS[i]!) || normalizedKey.includes(NORMALIZED_SENSITIVE_KEYS[i]!)) {
      return true
    }
  }
  return false
}

async function isSensitiveKeyAsync(
  text: string,
  start: number,
  end: number,
  budget: AsyncScanBudget,
  diagnosticValueStart?: number,
): Promise<boolean> {
  const keyLen = end - start
  if (keyLen < 3) return false
  if (keyLen <= 4096) {
    budget.ops += keyLen
    if (budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
    const key = text.slice(start, end)
    return diagnosticValueStart === undefined
      ? isSensitiveKey(key)
      : isSensitiveDiagnosticKey(key, text, diagnosticValueStart)
  }

  let rawTail = ''
  let normTail = ''
  let totalNormChars = 0
  let fullNormIfShort = ''
  let matchedSensitive = false

  for (let pos = start; pos < end; pos += ASYNC_SCAN_YIELD_CHARS) {
    const chunkEnd = Math.min(end, pos + ASYNC_SCAN_YIELD_CHARS)
    const chunkLower = text.slice(pos, chunkEnd).toLowerCase()
    const rawWindow = rawTail + chunkLower
    const chunkNorm = chunkLower.replace(/[^a-z0-9]/g, '')
    totalNormChars += chunkNorm.length
    if (totalNormChars <= 32) {
      fullNormIfShort += chunkNorm
    }
    const normWindow = normTail + chunkNorm

    if (!matchedSensitive) {
      for (let i = 0; i < SENSITIVE_KEYS.length; i++) {
        if (rawWindow.includes(SENSITIVE_KEYS[i]!) || normWindow.includes(NORMALIZED_SENSITIVE_KEYS[i]!)) {
          matchedSensitive = true
          break
        }
      }
    }

    if (matchedSensitive && totalNormChars > 32) {
      return true
    }

    rawTail = rawWindow.slice(-32)
    normTail = normWindow.slice(-32)
    budget.ops = 0
    await yieldToEventLoop()
  }

  if (totalNormChars <= 32 && TOKEN_USAGE_KEYS.has(fullNormIfShort)) {
    return false
  }
  return matchedSensitive
}

function findJsonContainerBounds(value: string): { start: number; end: number } | undefined {
  let start = 0
  let end = value.length - 1
  while (start <= end && isWhitespace(value, start)) start++
  while (end >= start && isWhitespace(value, end)) end--
  if (start >= end) return undefined
  const first = value.charCodeAt(start)
  const last = value.charCodeAt(end)
  if ((first === 123 && last === 125) || (first === 91 && last === 93)) {
    return { start, end: end + 1 }
  }
  return undefined
}

async function findJsonContainerBoundsAsync(
  value: string,
  budget: AsyncScanBudget,
): Promise<{ start: number; end: number } | undefined> {
  let start = 0
  let end = value.length - 1
  while (start <= end && isWhitespace(value, start)) {
    start++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  while (end >= start && isWhitespace(value, end)) {
    end--
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  if (start >= end) return undefined
  const first = value.charCodeAt(start)
  const last = value.charCodeAt(end)
  if ((first === 123 && last === 125) || (first === 91 && last === 93)) {
    return { start, end: end + 1 }
  }
  return undefined
}

function looksLikeJsonContainer(value: string): boolean {
  return findJsonContainerBounds(value) !== undefined
}

export function redactString(s: string, maxLen?: number): string {
  if (maxLen === undefined || !Number.isFinite(maxLen)) return s

  const limit = Math.max(0, Math.floor(maxLen))
  if (s.length <= limit) return s
  if (limit === 0) return ''
  if (limit <= TRUNCATION_MARKER.length) {
    return TRUNCATION_MARKER.slice(0, limit)
  }

  return `${s.slice(0, limit - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`
}

export function redactJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactJson(item))
  }

  if (typeof value === 'string') {
    return redactJsonString(value)
  }

  if (!isRecord(value)) {
    return value
  }

  const redacted: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    redacted[key] = isSensitiveKey(key) ? REDACTED : redactJson(item)
  }

  return redacted
}

export function redactValue(value: unknown): unknown {
  return redactJson(value)
}

export function redactJsonString(value: string): string {
  if (!looksLikeJsonContainer(value)) return value

  try {
    const parsed = JSON.parse(value) as unknown
    const original = JSON.stringify(parsed)
    const redacted = JSON.stringify(redactValue(parsed))
    if (redacted === undefined) return value
    return redacted === original ? value : redacted
  } catch {
    return value
  }
}

function isWhitespace(text: string, index: number): boolean {
  const code = text.charCodeAt(index)
  if (code === 32 || (code >= 9 && code <= 13)) return true
  if (code < 128) return false
  return /\s/.test(text[index]!)
}

function isWordChar(code: number): boolean {
  return (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57)
    || code === 95
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isAlnum(code: number): boolean {
  return (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57)
}

function isUriSchemeChar(code: number): boolean {
  return isAlnum(code)
    || code === 43 // +
    || code === 45 // -
    || code === 46 // .
}

// Hard authority terminators always end URI userinfo scanning (including `[`
// and `]` so IPv6 host literals terminate the authority scan cleanly).
function isUriAuthorityHardDelimiter(text: string, index: number): boolean {
  const code = text.charCodeAt(index)
  return code === 47 // /
    || code === 63 // ?
    || code === 35 // #
    || code === 34 // "
    || code === 60 // <
    || code === 62 // >
    || code === 91 // [
    || code === 93 // ]
    || code === 123 // {
    || code === 125 // }
    || isWhitespace(text, index)
}

// Punctuation that may appear in URI userinfo (usernames before `:` or
// passwords after `:`) when `@` follows before a hard delimiter, while still
// terminating bare URL hosts when appropriate (e.g.
// `https://example.com,<user>@<host>` or a bare URL followed by `,` and
// trailing `user:pass` credentials).
function isUriAuthoritySoftDelimiter(code: number): boolean {
  return code === 39 // '
    || code === 40 // (
    || code === 41 // )
    || code === 44 // ,
    || code === 59 // ;
}

function isUpperAlnum(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 48 && code <= 57)
}

function isB64Char(code: number): boolean {
  return isWordChar(code) || code === 45
}

function isXoxChar(code: number): boolean {
  return isAlnum(code) || code === 45
}

function isBearerTokenChar(code: number): boolean {
  return isAlnum(code)
    || code === 46 // .
    || code === 95 // _
    || code === 126 // ~
    || code === 43 // +
    || code === 47 // /
    || code === 61 // =
    || code === 45 // -
}

function isHorizontalWhitespace(code: number): boolean {
  return code === 32 || code === 9
}

function isHttpTokenChar(code: number): boolean {
  return isAlnum(code)
    || code === 33 // !
    || code === 35 // #
    || code === 36 // $
    || code === 37 // %
    || code === 38 // &
    || code === 39 // '
    || code === 42 // *
    || code === 43 // +
    || code === 45 // -
    || code === 46 // .
    || code === 94 // ^
    || code === 95 // _
    || code === 96 // `
    || code === 124 // |
    || code === 126 // ~
}

type QuoteCode = 0 | 34 | 39 | 96

interface AuthQuoteContext {
  enclosingQuote: QuoteCode
  hasOpenSingleQuote: boolean
  hasOpenBacktick: boolean
}

function isOpeningQuoteContext(text: string, index: number, quoteCode: 39 | 96): boolean {
  if (index === 0) return true
  const prev = text.charCodeAt(index - 1)
  if (prev === quoteCode) return false
  return isWhitespace(text, index - 1)
    || prev === 61 // =
    || prev === 58 // :
    || prev === 44 // ,
    || prev === 59 // ;
    || prev === 40 // (
    || prev === 91 // [
    || prev === 123 // {
    || prev === 60 // <
    || prev === 34 // "
    || prev === 39 // '
    || prev === 96 // `
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0
  for (let p = index - 1; p >= 0 && text.charCodeAt(p) === 92; p--) {
    backslashes++
  }
  return (backslashes & 1) === 1
}

async function isEscapedAtAsync(
  text: string,
  index: number,
  budget: AsyncScanBudget,
): Promise<boolean> {
  let backslashes = 0
  for (let p = index - 1; p >= 0 && text.charCodeAt(p) === 92; p--) {
    backslashes++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  return (backslashes & 1) === 1
}

function isClosingQuoteBoundaryAfter(
  text: string,
  index: number,
  quoteCode: 34 | 39 | 96,
  allowComma: boolean,
  allowOtherTokenQuote = false,
): boolean {
  if (index + 1 >= text.length) return true
  const next = text.charCodeAt(index + 1)
  if (next === 44) {
    return allowComma
  }
  if (next === quoteCode) return false
  if (!allowComma && isHorizontalWhitespace(next)) {
    let ws = index + 2
    while (ws < text.length && isHorizontalWhitespace(text.charCodeAt(ws))) ws++
    if (ws < text.length && text.charCodeAt(ws) === 44) {
      return false
    }
  }
  if (next === 34) return true
  if (next === 39 || next === 96) {
    if (quoteCode === 34) {
      return isClosingQuoteBoundaryAfter(text, index + 1, next, allowComma, false)
    }
    if (!allowOtherTokenQuote) return false
    return isClosingQuoteBoundaryAfter(text, index + 1, next, false, false)
  }
  return next === 59
    || next === 41
    || next === 93
    || next === 125
    || isWhitespace(text, index + 1)
}

async function isClosingQuoteBoundaryAfterAsync(
  text: string,
  index: number,
  quoteCode: 34 | 39 | 96,
  allowComma: boolean,
  allowOtherTokenQuote: boolean,
  budget: AsyncScanBudget,
): Promise<boolean> {
  if (index + 1 >= text.length) return true
  const next = text.charCodeAt(index + 1)
  if (next === 44) {
    return allowComma
  }
  if (next === quoteCode) return false
  if (!allowComma && isHorizontalWhitespace(next)) {
    let ws = index + 2
    while (ws < text.length && isHorizontalWhitespace(text.charCodeAt(ws))) {
      ws++
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }
    if (ws < text.length && text.charCodeAt(ws) === 44) {
      return false
    }
  }
  if (next === 34) return true
  if (next === 39 || next === 96) {
    if (quoteCode === 34) {
      return isClosingQuoteBoundaryAfterAsync(text, index + 1, next, allowComma, false, budget)
    }
    if (!allowOtherTokenQuote) return false
    return isClosingQuoteBoundaryAfterAsync(text, index + 1, next, false, false, budget)
  }
  return next === 59
    || next === 41
    || next === 93
    || next === 125
    || isWhitespace(text, index + 1)
}

function isClosingQuoteBoundary(
  text: string,
  index: number,
  quoteCode: 34 | 39 | 96,
  allowComma: boolean,
  allowOtherTokenQuote = false,
): boolean {
  if (isEscapedAt(text, index)) return false
  return isClosingQuoteBoundaryAfter(
    text,
    index,
    quoteCode,
    allowComma,
    allowOtherTokenQuote,
  )
}

async function isClosingQuoteBoundaryAsync(
  text: string,
  index: number,
  quoteCode: 34 | 39 | 96,
  allowComma: boolean,
  allowOtherTokenQuote: boolean,
  budget: AsyncScanBudget,
): Promise<boolean> {
  if (await isEscapedAtAsync(text, index, budget)) return false
  return isClosingQuoteBoundaryAfterAsync(
    text,
    index,
    quoteCode,
    allowComma,
    allowOtherTokenQuote,
    budget,
  )
}

function isAuthParamUnquotedStop(
  text: string,
  index: number,
  ctx: AuthQuoteContext,
): boolean {
  const code = text.charCodeAt(index)
  if (code === 34 || code === 44 || isWhitespace(text, index)) {
    return true
  }
  if (code === 39) {
    // Allow internal single quotes such as RFC 8187 `username*=UTF-8''alice`
    // while stopping when `'` closes an enclosing single-quoted string.
    if (ctx.enclosingQuote === 39) {
      return isClosingQuoteBoundary(text, index, 39, true, ctx.hasOpenBacktick)
    }
    if (ctx.hasOpenSingleQuote) {
      return isClosingQuoteBoundary(text, index, 39, false, ctx.hasOpenBacktick)
    }
    return false
  }
  if (code === 96) {
    // Backticks are valid HTTP tchars in unquoted param values; only stop when
    // closing an outer backtick wrapper.
    if (ctx.enclosingQuote === 96) {
      return isClosingQuoteBoundary(text, index, 96, true, ctx.hasOpenSingleQuote)
    }
    if (ctx.hasOpenBacktick) {
      return isClosingQuoteBoundary(text, index, 96, false, ctx.hasOpenSingleQuote)
    }
    return false
  }
  if (code === 59) {
    // Allow internal semicolons such as AWS4 `SignedHeaders=host;range;x-amz-date`
    // while stopping when `;` terminates the header value (e.g. `Signature=abc; next=1`).
    if (index + 1 >= text.length) return true
    const next = text.charCodeAt(index + 1)
    return next === 34
      || next === 39
      || next === 96
      || next === 44
      || next === 59
      || isWhitespace(text, index + 1)
  }
  return false
}

async function isAuthParamUnquotedStopAsync(
  text: string,
  index: number,
  ctx: AuthQuoteContext,
  budget: AsyncScanBudget,
): Promise<boolean> {
  const code = text.charCodeAt(index)
  if (code === 34 || code === 44 || isWhitespace(text, index)) {
    return true
  }
  if (code === 39) {
    if (ctx.enclosingQuote === 39) {
      return isClosingQuoteBoundaryAsync(text, index, 39, true, ctx.hasOpenBacktick, budget)
    }
    if (ctx.hasOpenSingleQuote) {
      return isClosingQuoteBoundaryAsync(text, index, 39, false, ctx.hasOpenBacktick, budget)
    }
    return false
  }
  if (code === 96) {
    if (ctx.enclosingQuote === 96) {
      return isClosingQuoteBoundaryAsync(text, index, 96, true, ctx.hasOpenSingleQuote, budget)
    }
    if (ctx.hasOpenBacktick) {
      return isClosingQuoteBoundaryAsync(text, index, 96, false, ctx.hasOpenSingleQuote, budget)
    }
    return false
  }
  if (code === 59) {
    if (index + 1 >= text.length) return true
    const next = text.charCodeAt(index + 1)
    return next === 34
      || next === 39
      || next === 96
      || next === 44
      || next === 59
      || isWhitespace(text, index + 1)
  }
  return false
}

function isAuthParamQuotedCloseBoundary(
  text: string,
  end: number,
  ctx: AuthQuoteContext,
): boolean {
  if (end >= text.length) return true
  const code = text.charCodeAt(end)
  if (code === 39
    && ctx.enclosingQuote === 39
    && isClosingQuoteBoundary(text, end, 39, true, ctx.hasOpenBacktick)) {
    return true
  }
  if (isAuthParamUnquotedStop(text, end, ctx)) return true
  return (code === 41 || code === 93 || code === 125)
    && (end + 1 >= text.length || isWhitespace(text, end + 1))
}

async function isAuthParamQuotedCloseBoundaryAsync(
  text: string,
  end: number,
  ctx: AuthQuoteContext,
  budget: AsyncScanBudget,
): Promise<boolean> {
  if (end >= text.length) return true
  const code = text.charCodeAt(end)
  if (code === 39
    && ctx.enclosingQuote === 39
    && await isClosingQuoteBoundaryAsync(text, end, 39, true, ctx.hasOpenBacktick, budget)) {
    return true
  }
  if (await isAuthParamUnquotedStopAsync(text, end, ctx, budget)) return true
  return (code === 41 || code === 93 || code === 125)
    && (end + 1 >= text.length || isWhitespace(text, end + 1))
}

function isAuthValueDelimiter(
  text: string,
  index: number,
  ctx: AuthQuoteContext,
): boolean {
  const code = text.charCodeAt(index)
  if (code === 34 || code === 44 || code === 59 || isWhitespace(text, index)) {
    return true
  }
  if (code === 39) {
    if (ctx.enclosingQuote === 39 || ctx.hasOpenSingleQuote) {
      return isClosingQuoteBoundary(text, index, 39, true, ctx.hasOpenBacktick)
    }
    return false
  }
  if (code === 96) {
    if (ctx.enclosingQuote === 96 || ctx.hasOpenBacktick) {
      return isClosingQuoteBoundary(text, index, 96, true, ctx.hasOpenSingleQuote)
    }
    return false
  }
  return false
}

async function isAuthValueDelimiterAsync(
  text: string,
  index: number,
  ctx: AuthQuoteContext,
  budget: AsyncScanBudget,
): Promise<boolean> {
  const code = text.charCodeAt(index)
  if (code === 34 || code === 44 || code === 59 || isWhitespace(text, index)) {
    return true
  }
  if (code === 39) {
    if (ctx.enclosingQuote === 39 || ctx.hasOpenSingleQuote) {
      return isClosingQuoteBoundaryAsync(text, index, 39, true, ctx.hasOpenBacktick, budget)
    }
    return false
  }
  if (code === 96) {
    if (ctx.enclosingQuote === 96 || ctx.hasOpenBacktick) {
      return isClosingQuoteBoundaryAsync(text, index, 96, true, ctx.hasOpenSingleQuote, budget)
    }
    return false
  }
  return false
}

function findClosingBoundaryQuote(
  text: string,
  quoteCode: 39 | 96,
  start: number,
  quoteBounds: QuoteBounds,
  allowOtherTokenQuote: boolean,
): number {
  const limitBound = quoteCode === 39
    ? quoteBounds.noSingleBoundaryAfter
    : quoteBounds.noBacktickBoundaryAfter
  if (start >= limitBound) return -1
  const quoteChar = quoteCode === 39 ? "'" : '`'
  const len = text.length
  let searchFrom = start
  while (searchFrom < len) {
    const idx = text.indexOf(quoteChar, searchFrom)
    if (idx === -1) {
      if (quoteCode === 39) {
        quoteBounds.noSingleBoundaryAfter = start
      } else {
        quoteBounds.noBacktickBoundaryAfter = start
      }
      return -1
    }
    for (let i = searchFrom; i < idx; i++) {
      const c = text.charCodeAt(i)
      if (c === 10 || c === 13) return -1
    }
    if (isClosingQuoteBoundary(text, idx, quoteCode, true, allowOtherTokenQuote)) {
      return idx
    }
    if (!isEscapedAt(text, idx) && isOpeningQuoteContext(text, idx, quoteCode)) {
      return -1
    }
    searchFrom = idx + 1
  }
  return -1
}

async function findClosingBoundaryQuoteAsync(
  text: string,
  quoteCode: 39 | 96,
  start: number,
  quoteBounds: QuoteBounds,
  allowOtherTokenQuote: boolean,
  budget: AsyncScanBudget,
): Promise<number> {
  const limitBound = quoteCode === 39
    ? quoteBounds.noSingleBoundaryAfter
    : quoteBounds.noBacktickBoundaryAfter
  if (start >= limitBound) return -1
  const quoteChar = quoteCode === 39 ? "'" : '`'
  const len = text.length
  let searchFrom = start
  while (searchFrom < len) {
    const idx = text.indexOf(quoteChar, searchFrom)
    if (idx === -1) {
      budget.ops += len - searchFrom
      if (budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
      if (quoteCode === 39) {
        quoteBounds.noSingleBoundaryAfter = start
      } else {
        quoteBounds.noBacktickBoundaryAfter = start
      }
      return -1
    }
    for (let i = searchFrom; i < idx; i++) {
      const c = text.charCodeAt(i)
      if (c === 10 || c === 13) return -1
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }
    budget.ops += 16
    if (budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
    if (await isClosingQuoteBoundaryAsync(
      text,
      idx,
      quoteCode,
      true,
      allowOtherTokenQuote,
      budget,
    )) {
      return idx
    }
    if (!(await isEscapedAtAsync(text, idx, budget)) && isOpeningQuoteContext(text, idx, quoteCode)) {
      return -1
    }
    searchFrom = idx + 1
  }
  return -1
}

function hasHorizontalWhitespaceInRange(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (isHorizontalWhitespace(text.charCodeAt(i))) return true
  }
  return false
}

async function hasHorizontalWhitespaceInRangeAsync(
  text: string,
  start: number,
  end: number,
  budget: AsyncScanBudget,
): Promise<boolean> {
  for (let i = start; i < end; i++) {
    if (isHorizontalWhitespace(text.charCodeAt(i))) return true
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  return false
}

function isKeyChar(code: number): boolean {
  return isWordChar(code) || code === 46 || code === 45
}

function isUnquotedValueDelimiter(text: string, index: number): boolean {
  const code = text.charCodeAt(index)
  return code === 44 || code === 59 || code === 123 || code === 125 || isWhitespace(text, index)
}

function startsWithAsciiCaseInsensitive(text: string, index: number, lowerTarget: string): boolean {
  const targetLen = lowerTarget.length
  if (index + targetLen > text.length) return false
  for (let i = 0; i < targetLen; i++) {
    let code = text.charCodeAt(index + i)
    if (code >= 65 && code <= 90) code += 32
    if (code !== lowerTarget.charCodeAt(i)) return false
  }
  return true
}

function startsWithExact(text: string, index: number, target: string): boolean {
  const targetLen = target.length
  if (index + targetLen > text.length) return false
  for (let i = 0; i < targetLen; i++) {
    if (text.charCodeAt(index + i) !== target.charCodeAt(i)) return false
  }
  return true
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function joinChunksAsync(
  chunks: string[],
  budget: AsyncScanBudget,
): Promise<string> {
  if (chunks.length === 0) return ''
  if (chunks.length === 1) return chunks[0]!

  let current = chunks
  while (current.length > 1) {
    if (current.length <= ASYNC_REDUCE_BATCH_PARTS) {
      let totalChars = 0
      for (let i = 0; i < current.length; i++) {
        totalChars += current[i]!.length
      }
      if (totalChars <= ASYNC_REDUCE_BATCH_CHARS) {
        budget.ops += totalChars
        return current.join('')
      }
    }

    const next: string[] = []
    let batch: string[] = []
    let batchChars = 0
    for (let i = 0; i < current.length; i++) {
      const chunk = current[i]!
      if (batch.length > 0
        && (batch.length >= ASYNC_REDUCE_BATCH_PARTS
          || batchChars + chunk.length > ASYNC_REDUCE_BATCH_CHARS)) {
        next.push(batch.join(''))
        batch = []
        batchChars = 0
        budget.ops = 0
        await yieldToEventLoop()
      }
      batch.push(chunk)
      batchChars += chunk.length
    }
    if (batch.length > 0) {
      next.push(batch.join(''))
      budget.ops = 0
      await yieldToEventLoop()
    }

    if (next.length === current.length) {
      const paired: string[] = []
      for (let i = 0; i < current.length; i += 2) {
        if (i + 1 < current.length) {
          paired.push(current[i]! + current[i + 1]!)
          budget.ops = 0
          await yieldToEventLoop()
        } else {
          paired.push(current[i]!)
        }
      }
      current = paired
    } else {
      current = next
    }
  }
  return current[0]!
}

class AsyncStringBuilder {
  private batch: string[] = []
  private batchChars = 0
  private chunks: string[] = []

  async push(segment: string, budget: AsyncScanBudget): Promise<void> {
    if (segment.length === 0) return
    if (this.batch.length > 0
      && (this.batch.length >= ASYNC_JOIN_BATCH_PARTS
        || this.batchChars + segment.length > ASYNC_JOIN_BATCH_CHARS)) {
      this.chunks.push(this.batch.join(''))
      this.batch.length = 0
      this.batchChars = 0
      budget.ops = 0
      await yieldToEventLoop()
    }
    if (segment.length >= ASYNC_JOIN_BATCH_CHARS) {
      this.chunks.push(segment)
      return
    }
    this.batch.push(segment)
    this.batchChars += segment.length
  }

  async finish(budget: AsyncScanBudget): Promise<string> {
    if (this.batch.length > 0) {
      this.chunks.push(this.batch.join(''))
      this.batch.length = 0
      this.batchChars = 0
    }
    return joinChunksAsync(this.chunks, budget)
  }
}

interface AuthMatch {
  replaceFrom: number
  replaceTo: number
}

interface QuoteBounds {
  noDoubleAfter: number
  noSingleAfter: number
  noSingleBoundaryAfter: number
  noBacktickBoundaryAfter: number
}

interface AuthParamScan {
  end: number
  closed: boolean
}

function findClosingEscapedQuote(
  text: string,
  quoteChar: '"' | "'",
  start: number,
): AuthParamScan {
  const idx = text.indexOf(quoteChar, start)
  if (idx === -1) return { end: -1, closed: false }
  let backslashes = 0
  for (let p = idx - 1; p >= start && text.charCodeAt(p) === 92; p--) {
    backslashes++
  }
  if ((backslashes & 1) === 1) {
    return { end: idx + 1, closed: true }
  }
  // An unescaped quote closes the enclosing string; stop before it.
  return { end: idx, closed: false }
}

async function findClosingEscapedQuoteAsync(
  text: string,
  quoteChar: '"' | "'",
  start: number,
  budget: AsyncScanBudget,
): Promise<AuthParamScan> {
  const idx = text.indexOf(quoteChar, start)
  if (idx === -1) {
    budget.ops += text.length - start
    if (budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
    return { end: -1, closed: false }
  }
  const span = idx - start + 1
  let backslashes = 0
  for (let p = idx - 1; p >= start && text.charCodeAt(p) === 92; p--) {
    backslashes++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  budget.ops += Math.max(16, span)
  if (budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
    budget.ops = 0
    await yieldToEventLoop()
  }
  if ((backslashes & 1) === 1) {
    return { end: idx + 1, closed: true }
  }
  return { end: idx, closed: false }
}

function isAuthParamSemicolonStop(text: string, index: number): boolean {
  if (index + 1 >= text.length) return true
  const next = text.charCodeAt(index + 1)
  return next === 34
    || next === 39
    || next === 96
    || next === 44
    || next === 59
    || isWhitespace(text, index + 1)
}

function findSingleQuotedParamClose(
  text: string,
  start: number,
  quoteBounds: QuoteBounds,
): number {
  if (start >= quoteBounds.noSingleAfter) return -1
  const len = text.length
  let backslashes = 0
  for (let p = start; p < len; p++) {
    const code = text.charCodeAt(p)
    if (code === 92) {
      backslashes++
      continue
    }
    if (code === 39) {
      if ((backslashes & 1) === 0) {
        return p
      }
      backslashes = 0
      continue
    }
    backslashes = 0
    if (code === 44 || code === 34 || code === 10 || code === 13) {
      return -1
    }
    if (code === 59 && isAuthParamSemicolonStop(text, p)) {
      return -1
    }
  }
  quoteBounds.noSingleAfter = start
  return -1
}

async function findSingleQuotedParamCloseAsync(
  text: string,
  start: number,
  quoteBounds: QuoteBounds,
  budget: AsyncScanBudget,
): Promise<number> {
  if (start >= quoteBounds.noSingleAfter) return -1
  const len = text.length
  let backslashes = 0
  for (let p = start; p < len; p++) {
    const code = text.charCodeAt(p)
    if (code === 92) {
      backslashes++
    } else if (code === 39) {
      if ((backslashes & 1) === 0) {
        return p
      }
      backslashes = 0
    } else {
      backslashes = 0
      if (code === 44 || code === 34 || code === 10 || code === 13) {
        return -1
      }
      if (code === 59 && isAuthParamSemicolonStop(text, p)) {
        return -1
      }
    }
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  quoteBounds.noSingleAfter = start
  return -1
}

function findClosingEscapedSingleQuoteForParam(
  text: string,
  start: number,
  quoteBounds: QuoteBounds,
): AuthParamScan {
  if (start >= quoteBounds.noSingleAfter) return { end: -1, closed: false }
  const len = text.length
  let backslashes = 0
  for (let p = start; p < len; p++) {
    const code = text.charCodeAt(p)
    if (code === 92) {
      backslashes++
      continue
    }
    if (code === 39) {
      if ((backslashes & 1) === 1) {
        return { end: p + 1, closed: true }
      }
      return { end: p, closed: false }
    }
    backslashes = 0
    if (code === 44 || code === 34 || code === 10 || code === 13) {
      return { end: -1, closed: false }
    }
    if (code === 59 && isAuthParamSemicolonStop(text, p)) {
      return { end: -1, closed: false }
    }
  }
  quoteBounds.noSingleAfter = start
  return { end: -1, closed: false }
}

async function findClosingEscapedSingleQuoteForParamAsync(
  text: string,
  start: number,
  quoteBounds: QuoteBounds,
  budget: AsyncScanBudget,
): Promise<AuthParamScan> {
  if (start >= quoteBounds.noSingleAfter) return { end: -1, closed: false }
  const len = text.length
  let backslashes = 0
  for (let p = start; p < len; p++) {
    const code = text.charCodeAt(p)
    if (code === 92) {
      backslashes++
    } else if (code === 39) {
      if ((backslashes & 1) === 1) {
        return { end: p + 1, closed: true }
      }
      return { end: p, closed: false }
    } else {
      backslashes = 0
      if (code === 44 || code === 34 || code === 10 || code === 13) {
        return { end: -1, closed: false }
      }
      if (code === 59 && isAuthParamSemicolonStop(text, p)) {
        return { end: -1, closed: false }
      }
    }
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  quoteBounds.noSingleAfter = start
  return { end: -1, closed: false }
}

function hasCommaAfterHorizontalWhitespace(text: string, start: number): boolean {
  const len = text.length
  let p = start
  while (p < len && isHorizontalWhitespace(text.charCodeAt(p))) p++
  return p < len && text.charCodeAt(p) === 44
}

async function hasCommaAfterHorizontalWhitespaceAsync(
  text: string,
  start: number,
  budget: AsyncScanBudget,
): Promise<boolean> {
  const len = text.length
  let p = start
  while (p < len && isHorizontalWhitespace(text.charCodeAt(p))) {
    p++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  return p < len && text.charCodeAt(p) === 44
}

function hasClosingQuoteAfterHorizontalWhitespace(
  text: string,
  start: number,
  quoteCode: 34 | 39 | 96,
  allowOtherTokenQuote = false,
): boolean {
  const len = text.length
  let p = start
  while (p < len && isHorizontalWhitespace(text.charCodeAt(p))) p++
  return p < len
    && text.charCodeAt(p) === quoteCode
    && isClosingQuoteBoundary(text, p, quoteCode, true, allowOtherTokenQuote)
}

async function hasClosingQuoteAfterHorizontalWhitespaceAsync(
  text: string,
  start: number,
  quoteCode: 34 | 39 | 96,
  allowOtherTokenQuote: boolean,
  budget: AsyncScanBudget,
): Promise<boolean> {
  const len = text.length
  let p = start
  while (p < len && isHorizontalWhitespace(text.charCodeAt(p))) {
    p++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  return p < len
    && text.charCodeAt(p) === quoteCode
    && await isClosingQuoteBoundaryAsync(text, p, quoteCode, true, allowOtherTokenQuote, budget)
}

function scanAuthParam(
  text: string,
  pos: number,
  quoteBounds: QuoteBounds,
  ctx: AuthQuoteContext,
): AuthParamScan | undefined {
  const len = text.length
  if (pos >= len || !isHttpTokenChar(text.charCodeAt(pos))) return undefined
  let p = pos + 1
  while (p < len && isHttpTokenChar(text.charCodeAt(p))) p++
  while (p < len && isHorizontalWhitespace(text.charCodeAt(p))) p++
  if (p >= len || text.charCodeAt(p) !== 61) return undefined
  p++
  while (p < len && isHorizontalWhitespace(text.charCodeAt(p))) p++
  if (p >= len) return undefined

  const valCode = text.charCodeAt(p)
  if (valCode === 92 && p + 1 < len) {
    const nextCode = text.charCodeAt(p + 1)
    if (nextCode === 34 || nextCode === 39) {
      const isDouble = nextCode === 34
      let scan: AuthParamScan = { end: -1, closed: false }
      if (isDouble) {
        if (p + 2 < quoteBounds.noDoubleAfter) {
          scan = findClosingEscapedQuote(text, '"', p + 2)
          if (scan.end === -1) {
            quoteBounds.noDoubleAfter = p + 2
          }
        }
      } else {
        scan = findClosingEscapedSingleQuoteForParam(text, p + 2, quoteBounds)
      }
      if (scan.end !== -1
        && (isDouble || (scan.closed && isAuthParamQuotedCloseBoundary(text, scan.end, ctx)))) {
        return scan
      }
      let end = p + 2
      while (end < len && !isAuthParamUnquotedStop(text, end, ctx)) end++
      return { end, closed: !isDouble }
    }
  }

  if (valCode === 34) {
    let closeIdx = -1
    if (p + 1 < quoteBounds.noDoubleAfter) {
      closeIdx = findClosingQuote(text, '"', p + 1)
      if (closeIdx === -1) {
        quoteBounds.noDoubleAfter = p + 1
      }
    }
    if (closeIdx !== -1) {
      return { end: closeIdx + 1, closed: true }
    }
    let end = p + 1
    while (end < len && !isAuthParamUnquotedStop(text, end, ctx)) end++
    return { end, closed: false }
  }

  if (valCode === 39) {
    if (isAuthParamUnquotedStop(text, p, ctx)) {
      if (ctx.enclosingQuote === 39 && hasCommaAfterHorizontalWhitespace(text, p + 1)) {
        return { end: p, closed: true }
      }
      return undefined
    }
    const closeIdx = findSingleQuotedParamClose(text, p + 1, quoteBounds)
    if (closeIdx !== -1) {
      const canCloseEnclosingSingleQuote = ctx.enclosingQuote === 39
        || (ctx.enclosingQuote === 0 && ctx.hasOpenSingleQuote)
      if (canCloseEnclosingSingleQuote
        && isClosingQuoteBoundary(
          text,
          closeIdx,
          39,
          ctx.enclosingQuote === 39,
          ctx.hasOpenBacktick,
        )
        && !hasClosingQuoteAfterHorizontalWhitespace(text, closeIdx + 1, 39, ctx.hasOpenBacktick)) {
        return { end: closeIdx, closed: true }
      }
      if (isAuthParamQuotedCloseBoundary(text, closeIdx + 1, ctx)) {
        return { end: closeIdx + 1, closed: true }
      }
    }
    let end = p + 1
    while (end < len && !isAuthParamUnquotedStop(text, end, ctx)) end++
    return { end, closed: true }
  }

  if (valCode === 61 || isAuthParamUnquotedStop(text, p, ctx)) {
    if (valCode === 96
      && ctx.enclosingQuote === 96
      && hasCommaAfterHorizontalWhitespace(text, p + 1)) {
      return { end: p, closed: true }
    }
    return undefined
  }
  let end = p
  while (end < len && !isAuthParamUnquotedStop(text, end, ctx)) end++
  return { end, closed: true }
}

async function scanAuthParamAsync(
  text: string,
  pos: number,
  quoteBounds: QuoteBounds,
  ctx: AuthQuoteContext,
  budget: AsyncScanBudget,
): Promise<AuthParamScan | undefined> {
  const len = text.length
  if (pos >= len || !isHttpTokenChar(text.charCodeAt(pos))) return undefined
  let p = pos + 1
  while (p < len && isHttpTokenChar(text.charCodeAt(p))) {
    p++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  while (p < len && isHorizontalWhitespace(text.charCodeAt(p))) {
    p++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  if (p >= len || text.charCodeAt(p) !== 61) return undefined
  p++
  while (p < len && isHorizontalWhitespace(text.charCodeAt(p))) {
    p++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  if (p >= len) return undefined

  const valCode = text.charCodeAt(p)
  if (valCode === 92 && p + 1 < len) {
    const nextCode = text.charCodeAt(p + 1)
    if (nextCode === 34 || nextCode === 39) {
      const isDouble = nextCode === 34
      let scan: AuthParamScan = { end: -1, closed: false }
      if (isDouble) {
        if (p + 2 < quoteBounds.noDoubleAfter) {
          scan = await findClosingEscapedQuoteAsync(text, '"', p + 2, budget)
          if (scan.end === -1) {
            quoteBounds.noDoubleAfter = p + 2
          }
        }
      } else {
        scan = await findClosingEscapedSingleQuoteForParamAsync(text, p + 2, quoteBounds, budget)
      }
      if (scan.end !== -1
        && (isDouble || (scan.closed && await isAuthParamQuotedCloseBoundaryAsync(text, scan.end, ctx, budget)))) {
        return scan
      }
      let end = p + 2
      while (end < len && !(await isAuthParamUnquotedStopAsync(text, end, ctx, budget))) {
        end++
        if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
          budget.ops = 0
          await yieldToEventLoop()
        }
      }
      return { end, closed: !isDouble }
    }
  }

  if (valCode === 34) {
    let closeIdx = -1
    if (p + 1 < quoteBounds.noDoubleAfter) {
      closeIdx = await findClosingQuoteAsync(text, '"', p + 1, budget)
      if (closeIdx === -1) {
        quoteBounds.noDoubleAfter = p + 1
      }
    }
    if (closeIdx !== -1) {
      return { end: closeIdx + 1, closed: true }
    }
    let end = p + 1
    while (end < len && !(await isAuthParamUnquotedStopAsync(text, end, ctx, budget))) {
      end++
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }
    return { end, closed: false }
  }

  if (valCode === 39) {
    if (await isAuthParamUnquotedStopAsync(text, p, ctx, budget)) {
      if (ctx.enclosingQuote === 39
        && await hasCommaAfterHorizontalWhitespaceAsync(text, p + 1, budget)) {
        return { end: p, closed: true }
      }
      return undefined
    }
    const closeIdx = await findSingleQuotedParamCloseAsync(text, p + 1, quoteBounds, budget)
    if (closeIdx !== -1) {
      const canCloseEnclosingSingleQuote = ctx.enclosingQuote === 39
        || (ctx.enclosingQuote === 0 && ctx.hasOpenSingleQuote)
      if (canCloseEnclosingSingleQuote
        && await isClosingQuoteBoundaryAsync(
          text,
          closeIdx,
          39,
          ctx.enclosingQuote === 39,
          ctx.hasOpenBacktick,
          budget,
        )
        && !(await hasClosingQuoteAfterHorizontalWhitespaceAsync(
          text,
          closeIdx + 1,
          39,
          ctx.hasOpenBacktick,
          budget,
        ))) {
        return { end: closeIdx, closed: true }
      }
      if (await isAuthParamQuotedCloseBoundaryAsync(text, closeIdx + 1, ctx, budget)) {
        return { end: closeIdx + 1, closed: true }
      }
    }
    let end = p + 1
    while (end < len && !(await isAuthParamUnquotedStopAsync(text, end, ctx, budget))) {
      end++
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }
    return { end, closed: true }
  }

  if (valCode === 61 || await isAuthParamUnquotedStopAsync(text, p, ctx, budget)) {
    if (valCode === 96
      && ctx.enclosingQuote === 96
      && await hasCommaAfterHorizontalWhitespaceAsync(text, p + 1, budget)) {
      return { end: p, closed: true }
    }
    return undefined
  }
  let end = p
  while (end < len && !(await isAuthParamUnquotedStopAsync(text, end, ctx, budget))) {
    end++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  return { end, closed: true }
}

function scanTrailingAuthParams(
  text: string,
  startEnd: number,
  quoteBounds: QuoteBounds,
  ctx: AuthQuoteContext,
): number {
  const len = text.length
  let end = startEnd
  let committedEnd = startEnd
  let speculative = false
  const speculativeQuote: 0 | 39 | 96 = ctx.enclosingQuote === 39 || ctx.enclosingQuote === 96
    ? ctx.enclosingQuote
    : 0
  const allowOtherSpeculativeQuote = speculativeQuote === 39
    ? ctx.hasOpenBacktick
    : speculativeQuote === 96
      ? ctx.hasOpenSingleQuote
      : false
  while (end < len) {
    let next = end
    if (speculativeQuote !== 0 && text.charCodeAt(next) === speculativeQuote) {
      if (isClosingQuoteBoundary(text, next, speculativeQuote, true, allowOtherSpeculativeQuote)) {
        committedEnd = next
      }
      speculative = true
      next++
    }
    while (next < len && isHorizontalWhitespace(text.charCodeAt(next))) next++
    if (next >= len || text.charCodeAt(next) !== 44) break
    next++
    while (next < len && isHorizontalWhitespace(text.charCodeAt(next))) next++
    const param = scanAuthParam(text, next, quoteBounds, ctx)
    if (!param) break
    end = param.end
    if (!speculative) {
      committedEnd = end
    } else if (speculativeQuote !== 0) {
      let closePos = end
      while (closePos < len && isHorizontalWhitespace(text.charCodeAt(closePos))) closePos++
      if (closePos < len
        && text.charCodeAt(closePos) === speculativeQuote
        && isClosingQuoteBoundary(
          text,
          closePos,
          speculativeQuote,
          true,
          allowOtherSpeculativeQuote,
        )) {
        committedEnd = end
        speculative = false
      }
    }
    if (!param.closed) break
  }
  return committedEnd
}

async function scanTrailingAuthParamsAsync(
  text: string,
  startEnd: number,
  quoteBounds: QuoteBounds,
  ctx: AuthQuoteContext,
  budget: AsyncScanBudget,
): Promise<number> {
  const len = text.length
  let end = startEnd
  let committedEnd = startEnd
  let speculative = false
  const speculativeQuote: 0 | 39 | 96 = ctx.enclosingQuote === 39 || ctx.enclosingQuote === 96
    ? ctx.enclosingQuote
    : 0
  const allowOtherSpeculativeQuote = speculativeQuote === 39
    ? ctx.hasOpenBacktick
    : speculativeQuote === 96
      ? ctx.hasOpenSingleQuote
      : false
  while (end < len) {
    let next = end
    if (speculativeQuote !== 0 && text.charCodeAt(next) === speculativeQuote) {
      if (await isClosingQuoteBoundaryAsync(
        text,
        next,
        speculativeQuote,
        true,
        allowOtherSpeculativeQuote,
        budget,
      )) {
        committedEnd = next
      }
      speculative = true
      next++
    }
    while (next < len && isHorizontalWhitespace(text.charCodeAt(next))) {
      next++
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }
    if (next >= len || text.charCodeAt(next) !== 44) break
    next++
    while (next < len && isHorizontalWhitespace(text.charCodeAt(next))) {
      next++
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }
    const param = await scanAuthParamAsync(text, next, quoteBounds, ctx, budget)
    if (!param) break
    end = param.end
    if (!speculative) {
      committedEnd = end
    } else if (speculativeQuote !== 0) {
      let closePos = end
      while (closePos < len && isHorizontalWhitespace(text.charCodeAt(closePos))) {
        closePos++
        if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
          budget.ops = 0
          await yieldToEventLoop()
        }
      }
      if (closePos < len
        && text.charCodeAt(closePos) === speculativeQuote
        && await isClosingQuoteBoundaryAsync(
          text,
          closePos,
          speculativeQuote,
          true,
          allowOtherSpeculativeQuote,
          budget,
        )) {
        committedEnd = end
        speculative = false
      }
    }
    if (!param.closed) break
  }
  return committedEnd
}

function scanAuthHeaderValue(
  text: string,
  start: number,
  quoteBounds: QuoteBounds,
  ctx: AuthQuoteContext,
  schemeStopQuote: QuoteCode,
): number {
  const len = text.length
  let p = start
  if (p >= len || !isHttpTokenChar(text.charCodeAt(p))) return -1
  const startsWithStopQuote = schemeStopQuote !== 0 && text.charCodeAt(start) === schemeStopQuote
  const allowOtherSchemeQuote = schemeStopQuote === 39
    ? ctx.hasOpenBacktick
    : schemeStopQuote === 96
      ? ctx.hasOpenSingleQuote
      : false
  let schemeStopQuoteCount = 0
  let requiresClosingSchemeStopQuote = false
  while (p < len) {
    const c = text.charCodeAt(p)
    if (!isHttpTokenChar(c)) break
    if (schemeStopQuote !== 0
      && c === schemeStopQuote
      && isClosingQuoteBoundary(text, p, schemeStopQuote, true, allowOtherSchemeQuote)) {
      const closesInnerSchemeQuote = startsWithStopQuote
        && (schemeStopQuoteCount & 1) === 1
        && text.charCodeAt(p - 1) !== schemeStopQuote
      if (!closesInnerSchemeQuote) {
        requiresClosingSchemeStopQuote = true
      }
    }
    if (schemeStopQuote !== 0 && c === schemeStopQuote) {
      schemeStopQuoteCount++
    }
    p++
  }
  if (p === start) return -1
  const afterScheme = p
  while (p < len && isHorizontalWhitespace(text.charCodeAt(p))) p++
  if (p === afterScheme || p >= len) return -1

  const valStart = p
  const valCode = text.charCodeAt(valStart)
  let resultEnd = -1
  if (valCode === 34 && valStart + 1 < len) {
    const nextCode = text.charCodeAt(valStart + 1)
    if (!isWhitespace(text, valStart + 1) && nextCode !== 125 && nextCode !== 44 && nextCode !== 41) {
      if (valStart + 1 < quoteBounds.noDoubleAfter) {
        const closeIdx = findClosingQuote(text, '"', valStart + 1)
        if (closeIdx !== -1) {
          let afterClose = closeIdx + 1
          while (afterClose < len && isHorizontalWhitespace(text.charCodeAt(afterClose))) afterClose++
          if (afterClose >= len || text.charCodeAt(afterClose) !== 61) {
            resultEnd = closeIdx + 1
          }
        } else {
          quoteBounds.noDoubleAfter = valStart + 1
        }
      }
    }
  }

  if (resultEnd === -1) {
    const firstParam = scanAuthParam(text, valStart, quoteBounds, ctx)
    let paramEnd = -1
    if (firstParam) {
      paramEnd = firstParam.closed
        ? scanTrailingAuthParams(text, firstParam.end, quoteBounds, ctx)
        : firstParam.end
    }

    if (valCode === 39 && valStart + 1 < len) {
      const nextCode = text.charCodeAt(valStart + 1)
      if (!isWhitespace(text, valStart + 1) && nextCode !== 125 && nextCode !== 44 && nextCode !== 41) {
        const closeIdx = findSingleQuotedParamClose(text, valStart + 1, quoteBounds)
        if (closeIdx !== -1 && isAuthParamQuotedCloseBoundary(text, closeIdx + 1, ctx)) {
          let afterClose = closeIdx + 1
          while (afterClose < len && isHorizontalWhitespace(text.charCodeAt(afterClose))) afterClose++
          if (afterClose >= len || text.charCodeAt(afterClose) !== 61) {
            const preservesEnclosingQuote = (
                (ctx.enclosingQuote === 39
                  && isClosingQuoteBoundary(text, closeIdx, 39, true, ctx.hasOpenBacktick))
                || (ctx.enclosingQuote === 0
                  && ctx.hasOpenSingleQuote
                  && isClosingQuoteBoundary(text, closeIdx, 39, false, ctx.hasOpenBacktick))
              )
              && !hasClosingQuoteAfterHorizontalWhitespace(text, closeIdx + 1, 39, ctx.hasOpenBacktick)
            const quotedEnd = preservesEnclosingQuote ? closeIdx : closeIdx + 1
            if (quotedEnd > paramEnd) {
              resultEnd = paramEnd !== -1
                ? scanTrailingAuthParams(text, quotedEnd, quoteBounds, ctx)
                : quotedEnd
            }
          }
        }
      }
    }

    if (resultEnd === -1) {
      if (paramEnd !== -1) {
        resultEnd = paramEnd
      } else {
        while (p < len && !isAuthValueDelimiter(text, p, ctx)) p++
        if (p === valStart) return -1
        resultEnd = p
      }
    }
  }

  if (requiresClosingSchemeStopQuote && schemeStopQuote !== 0) {
    let closePos = resultEnd
    while (closePos < len && isHorizontalWhitespace(text.charCodeAt(closePos))) closePos++
    if (!(closePos < len
      && text.charCodeAt(closePos) === schemeStopQuote
      && isClosingQuoteBoundary(text, closePos, schemeStopQuote, true, allowOtherSchemeQuote))) {
      return -1
    }
  }

  return resultEnd
}

async function scanAuthHeaderValueAsync(
  text: string,
  start: number,
  quoteBounds: QuoteBounds,
  ctx: AuthQuoteContext,
  schemeStopQuote: QuoteCode,
  budget: AsyncScanBudget,
): Promise<number> {
  const len = text.length
  let p = start
  if (p >= len || !isHttpTokenChar(text.charCodeAt(p))) return -1
  const startsWithStopQuote = schemeStopQuote !== 0 && text.charCodeAt(start) === schemeStopQuote
  const allowOtherSchemeQuote = schemeStopQuote === 39
    ? ctx.hasOpenBacktick
    : schemeStopQuote === 96
      ? ctx.hasOpenSingleQuote
      : false
  let schemeStopQuoteCount = 0
  let requiresClosingSchemeStopQuote = false
  while (p < len) {
    const c = text.charCodeAt(p)
    if (!isHttpTokenChar(c)) break
    if (schemeStopQuote !== 0
      && c === schemeStopQuote
      && await isClosingQuoteBoundaryAsync(
        text,
        p,
        schemeStopQuote,
        true,
        allowOtherSchemeQuote,
        budget,
      )) {
      const closesInnerSchemeQuote = startsWithStopQuote
        && (schemeStopQuoteCount & 1) === 1
        && text.charCodeAt(p - 1) !== schemeStopQuote
      if (!closesInnerSchemeQuote) {
        requiresClosingSchemeStopQuote = true
      }
    }
    if (schemeStopQuote !== 0 && c === schemeStopQuote) {
      schemeStopQuoteCount++
    }
    p++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  if (p === start) return -1
  const afterScheme = p
  while (p < len && isHorizontalWhitespace(text.charCodeAt(p))) {
    p++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  if (p === afterScheme || p >= len) return -1

  const valStart = p
  const valCode = text.charCodeAt(valStart)
  let resultEnd = -1
  if (valCode === 34 && valStart + 1 < len) {
    const nextCode = text.charCodeAt(valStart + 1)
    if (!isWhitespace(text, valStart + 1) && nextCode !== 125 && nextCode !== 44 && nextCode !== 41) {
      if (valStart + 1 < quoteBounds.noDoubleAfter) {
        const closeIdx = await findClosingQuoteAsync(text, '"', valStart + 1, budget)
        if (closeIdx !== -1) {
          let afterClose = closeIdx + 1
          while (afterClose < len && isHorizontalWhitespace(text.charCodeAt(afterClose))) {
            afterClose++
            if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
              budget.ops = 0
              await yieldToEventLoop()
            }
          }
          if (afterClose >= len || text.charCodeAt(afterClose) !== 61) {
            resultEnd = closeIdx + 1
          }
        } else {
          quoteBounds.noDoubleAfter = valStart + 1
        }
      }
    }
  }

  if (resultEnd === -1) {
    const firstParam = await scanAuthParamAsync(text, valStart, quoteBounds, ctx, budget)
    let paramEnd = -1
    if (firstParam) {
      paramEnd = firstParam.closed
        ? await scanTrailingAuthParamsAsync(text, firstParam.end, quoteBounds, ctx, budget)
        : firstParam.end
    }

    if (valCode === 39 && valStart + 1 < len) {
      const nextCode = text.charCodeAt(valStart + 1)
      if (!isWhitespace(text, valStart + 1) && nextCode !== 125 && nextCode !== 44 && nextCode !== 41) {
        const closeIdx = await findSingleQuotedParamCloseAsync(text, valStart + 1, quoteBounds, budget)
        if (closeIdx !== -1 && await isAuthParamQuotedCloseBoundaryAsync(text, closeIdx + 1, ctx, budget)) {
          let afterClose = closeIdx + 1
          while (afterClose < len && isHorizontalWhitespace(text.charCodeAt(afterClose))) {
            afterClose++
            if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
              budget.ops = 0
              await yieldToEventLoop()
            }
          }
          if (afterClose >= len || text.charCodeAt(afterClose) !== 61) {
            const preservesEnclosingQuote = (
                (ctx.enclosingQuote === 39
                  && await isClosingQuoteBoundaryAsync(
                    text,
                    closeIdx,
                    39,
                    true,
                    ctx.hasOpenBacktick,
                    budget,
                  ))
                || (ctx.enclosingQuote === 0
                  && ctx.hasOpenSingleQuote
                  && await isClosingQuoteBoundaryAsync(
                    text,
                    closeIdx,
                    39,
                    false,
                    ctx.hasOpenBacktick,
                    budget,
                  ))
              )
              && !(await hasClosingQuoteAfterHorizontalWhitespaceAsync(
                text,
                closeIdx + 1,
                39,
                ctx.hasOpenBacktick,
                budget,
              ))
            const quotedEnd = preservesEnclosingQuote ? closeIdx : closeIdx + 1
            if (quotedEnd > paramEnd) {
              resultEnd = paramEnd !== -1
                ? await scanTrailingAuthParamsAsync(text, quotedEnd, quoteBounds, ctx, budget)
                : quotedEnd
            }
          }
        }
      }
    }

    if (resultEnd === -1) {
      if (paramEnd !== -1) {
        resultEnd = paramEnd
      } else {
        while (p < len && !(await isAuthValueDelimiterAsync(text, p, ctx, budget))) {
          p++
          if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
            budget.ops = 0
            await yieldToEventLoop()
          }
        }
        if (p === valStart) return -1
        resultEnd = p
      }
    }
  }

  if (requiresClosingSchemeStopQuote && schemeStopQuote !== 0) {
    let closePos = resultEnd
    while (closePos < len && isHorizontalWhitespace(text.charCodeAt(closePos))) {
      closePos++
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }
    if (!(closePos < len
      && text.charCodeAt(closePos) === schemeStopQuote
      && await isClosingQuoteBoundaryAsync(
        text,
        closePos,
        schemeStopQuote,
        true,
        allowOtherSchemeQuote,
        budget,
      ))) {
      return -1
    }
  }

  return resultEnd
}

function matchAuthorizationAt(
  text: string,
  pos: number,
  quoteBounds: QuoteBounds,
  hasOpenSingleQuote: boolean,
  hasOpenBacktick: boolean,
): AuthMatch | undefined {
  const len = text.length
  let keyLen = 0
  if (startsWithAsciiCaseInsensitive(text, pos, 'authorization')) {
    keyLen = 13
  } else if (startsWithAsciiCaseInsensitive(text, pos, 'proxy-authorization')) {
    keyLen = 19
  } else {
    return undefined
  }
  const keyEnd = pos + keyLen
  if (keyEnd < len && isWordChar(text.charCodeAt(keyEnd))) return undefined

  let p = keyEnd
  while (p < len && isHorizontalWhitespace(text.charCodeAt(p))) p++
  if (p >= len) return undefined
  const sepCode = text.charCodeAt(p)
  if (sepCode !== 58 && sepCode !== 61) return undefined
  p++
  while (p < len && isHorizontalWhitespace(text.charCodeAt(p))) p++
  const sepEnd = p
  if (sepEnd >= len) return undefined

  let headerQuote: QuoteCode = 0
  if (pos > 0) {
    const prev = text.charCodeAt(pos - 1)
    if (prev === 34 || prev === 39 || prev === 96) {
      headerQuote = prev
    }
  }

  const firstCode = text.charCodeAt(sepEnd)
  let wrappedTo = -1
  const canBeWrapped = firstCode === 34
    || (firstCode === 39 && headerQuote !== 39 && !hasOpenSingleQuote)
    || (firstCode === 96 && headerQuote !== 96 && !hasOpenBacktick)
  if (canBeWrapped) {
    const innerCtx: AuthQuoteContext = {
      enclosingQuote: firstCode,
      hasOpenSingleQuote: hasOpenSingleQuote || firstCode === 39,
      hasOpenBacktick: hasOpenBacktick || firstCode === 96,
    }
    const wrappedEnd = scanAuthHeaderValue(text, sepEnd + 1, quoteBounds, innerCtx, firstCode)
    let wrappedClose = wrappedEnd
    if (wrappedClose !== -1) {
      while (wrappedClose < len && isHorizontalWhitespace(text.charCodeAt(wrappedClose))) {
        wrappedClose++
      }
    }
    const allowOtherWrappedQuote = firstCode === 39
      ? hasOpenBacktick
      : firstCode === 96
        ? hasOpenSingleQuote
        : false
    if (wrappedClose !== -1
      && wrappedClose < len
      && text.charCodeAt(wrappedClose) === firstCode
      && isClosingQuoteBoundary(text, wrappedClose, firstCode, true, allowOtherWrappedQuote)) {
      wrappedTo = wrappedClose + 1
    } else if (firstCode === 39 || firstCode === 96) {
      const closeIdx = findClosingBoundaryQuote(
        text,
        firstCode,
        sepEnd + 1,
        quoteBounds,
        allowOtherWrappedQuote,
      )
      if (closeIdx !== -1 && hasHorizontalWhitespaceInRange(text, sepEnd + 1, closeIdx)) {
        wrappedTo = closeIdx + 1
      }
    }
  }

  if (firstCode === 34) {
    return wrappedTo !== -1 ? { replaceFrom: sepEnd, replaceTo: wrappedTo } : undefined
  }

  const outerCtx: AuthQuoteContext = {
    enclosingQuote: headerQuote,
    hasOpenSingleQuote,
    hasOpenBacktick,
  }
  const outerEnd = scanAuthHeaderValue(text, sepEnd, quoteBounds, outerCtx, headerQuote)
  const end = Math.max(wrappedTo, outerEnd)
  if (end === -1) return undefined

  return { replaceFrom: sepEnd, replaceTo: end }
}

async function matchAuthorizationAtAsync(
  text: string,
  pos: number,
  quoteBounds: QuoteBounds,
  hasOpenSingleQuote: boolean,
  hasOpenBacktick: boolean,
  budget: AsyncScanBudget,
): Promise<AuthMatch | undefined> {
  const len = text.length
  let keyLen = 0
  if (startsWithAsciiCaseInsensitive(text, pos, 'authorization')) {
    keyLen = 13
  } else if (startsWithAsciiCaseInsensitive(text, pos, 'proxy-authorization')) {
    keyLen = 19
  } else {
    return undefined
  }
  const keyEnd = pos + keyLen
  if (keyEnd < len && isWordChar(text.charCodeAt(keyEnd))) return undefined

  let p = keyEnd
  while (p < len && isHorizontalWhitespace(text.charCodeAt(p))) {
    p++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  if (p >= len) return undefined
  const sepCode = text.charCodeAt(p)
  if (sepCode !== 58 && sepCode !== 61) return undefined
  p++
  while (p < len && isHorizontalWhitespace(text.charCodeAt(p))) {
    p++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  const sepEnd = p
  if (sepEnd >= len) return undefined

  let headerQuote: QuoteCode = 0
  if (pos > 0) {
    const prev = text.charCodeAt(pos - 1)
    if (prev === 34 || prev === 39 || prev === 96) {
      headerQuote = prev
    }
  }

  const firstCode = text.charCodeAt(sepEnd)
  let wrappedTo = -1
  const canBeWrapped = firstCode === 34
    || (firstCode === 39 && headerQuote !== 39 && !hasOpenSingleQuote)
    || (firstCode === 96 && headerQuote !== 96 && !hasOpenBacktick)
  if (canBeWrapped) {
    const innerCtx: AuthQuoteContext = {
      enclosingQuote: firstCode,
      hasOpenSingleQuote: hasOpenSingleQuote || firstCode === 39,
      hasOpenBacktick: hasOpenBacktick || firstCode === 96,
    }
    const wrappedEnd = await scanAuthHeaderValueAsync(
      text,
      sepEnd + 1,
      quoteBounds,
      innerCtx,
      firstCode,
      budget,
    )
    let wrappedClose = wrappedEnd
    if (wrappedClose !== -1) {
      while (wrappedClose < len && isHorizontalWhitespace(text.charCodeAt(wrappedClose))) {
        wrappedClose++
        if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
          budget.ops = 0
          await yieldToEventLoop()
        }
      }
    }
    const allowOtherWrappedQuote = firstCode === 39
      ? hasOpenBacktick
      : firstCode === 96
        ? hasOpenSingleQuote
        : false
    if (wrappedClose !== -1
      && wrappedClose < len
      && text.charCodeAt(wrappedClose) === firstCode
      && await isClosingQuoteBoundaryAsync(
        text,
        wrappedClose,
        firstCode,
        true,
        allowOtherWrappedQuote,
        budget,
      )) {
      wrappedTo = wrappedClose + 1
    } else if (firstCode === 39 || firstCode === 96) {
      const closeIdx = await findClosingBoundaryQuoteAsync(
        text,
        firstCode,
        sepEnd + 1,
        quoteBounds,
        allowOtherWrappedQuote,
        budget,
      )
      if (closeIdx !== -1 && await hasHorizontalWhitespaceInRangeAsync(text, sepEnd + 1, closeIdx, budget)) {
        wrappedTo = closeIdx + 1
      }
    }
  }

  if (firstCode === 34) {
    return wrappedTo !== -1 ? { replaceFrom: sepEnd, replaceTo: wrappedTo } : undefined
  }

  const outerCtx: AuthQuoteContext = {
    enclosingQuote: headerQuote,
    hasOpenSingleQuote,
    hasOpenBacktick,
  }
  const outerEnd = await scanAuthHeaderValueAsync(text, sepEnd, quoteBounds, outerCtx, headerQuote, budget)
  const end = Math.max(wrappedTo, outerEnd)
  if (end === -1) return undefined

  return { replaceFrom: sepEnd, replaceTo: end }
}

function matchBearerBasicAt(text: string, pos: number): AuthMatch | undefined {
  const len = text.length
  let schemeLen = 0
  if (startsWithAsciiCaseInsensitive(text, pos, 'bearer')) {
    schemeLen = 6
  } else if (startsWithAsciiCaseInsensitive(text, pos, 'basic')) {
    schemeLen = 5
  } else {
    return undefined
  }
  const schemeEnd = pos + schemeLen
  let p = schemeEnd
  while (p < len && isWhitespace(text, p)) p++
  if (p === schemeEnd || p >= len) return undefined

  const valStart = p
  while (p < len && isBearerTokenChar(text.charCodeAt(p))) p++
  if (p - valStart < 20) return undefined

  return { replaceFrom: schemeEnd, replaceTo: p }
}

async function matchBearerBasicAtAsync(
  text: string,
  pos: number,
  budget: AsyncScanBudget,
): Promise<AuthMatch | undefined> {
  const len = text.length
  let schemeLen = 0
  if (startsWithAsciiCaseInsensitive(text, pos, 'bearer')) {
    schemeLen = 6
  } else if (startsWithAsciiCaseInsensitive(text, pos, 'basic')) {
    schemeLen = 5
  } else {
    return undefined
  }
  const schemeEnd = pos + schemeLen
  let p = schemeEnd
  while (p < len && isWhitespace(text, p)) {
    p++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  if (p === schemeEnd || p >= len) return undefined

  const valStart = p
  while (p < len && isBearerTokenChar(text.charCodeAt(p))) {
    p++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  if (p - valStart < 20) return undefined

  return { replaceFrom: schemeEnd, replaceTo: p }
}

function redactDiagnosticAuthorization(text: string): string {
  const len = text.length
  const quoteBounds: QuoteBounds = {
    noDoubleAfter: Infinity,
    noSingleAfter: Infinity,
    noSingleBoundaryAfter: Infinity,
    noBacktickBoundaryAfter: Infinity,
  }
  let parts: string[] | undefined
  let last = 0
  let pos = 0
  let inOpenSingleQuote = false
  let inOpenBacktick = false

  while (pos < len) {
    const code = text.charCodeAt(pos)
    if ((code === 65 || code === 97 || code === 80 || code === 112)
      && (pos === 0 || !isWordChar(text.charCodeAt(pos - 1)))) {
      const match = matchAuthorizationAt(
        text,
        pos,
        quoteBounds,
        inOpenSingleQuote,
        inOpenBacktick,
      )
      if (match) {
        parts ??= []
        parts.push(text.slice(last, match.replaceFrom), REDACTED)
        last = match.replaceTo
        pos = match.replaceTo
        continue
      }
    }
    if ((code === 39 || code === 96) && !isEscapedAt(text, pos)) {
      if (code === 39) {
        if (inOpenSingleQuote) {
          if (isClosingQuoteBoundaryAfter(text, pos, 39, true, inOpenBacktick)) {
            inOpenSingleQuote = false
          }
        } else if (isOpeningQuoteContext(text, pos, 39)) {
          inOpenSingleQuote = true
        }
      } else if (inOpenBacktick) {
        if (isClosingQuoteBoundaryAfter(text, pos, 96, true, inOpenSingleQuote)) {
          inOpenBacktick = false
        }
      } else if (isOpeningQuoteContext(text, pos, 96)) {
        inOpenBacktick = true
      }
    }
    pos++
  }

  if (!parts) return text
  parts.push(text.slice(last))
  return parts.join('')
}

async function redactDiagnosticAuthorizationAsync(
  text: string,
  budget: AsyncScanBudget,
): Promise<string> {
  const len = text.length
  const quoteBounds: QuoteBounds = {
    noDoubleAfter: Infinity,
    noSingleAfter: Infinity,
    noSingleBoundaryAfter: Infinity,
    noBacktickBoundaryAfter: Infinity,
  }
  let builder: AsyncStringBuilder | undefined
  let last = 0
  let pos = 0
  let inOpenSingleQuote = false
  let inOpenBacktick = false

  while (pos < len) {
    const code = text.charCodeAt(pos)
    if ((code === 65 || code === 97 || code === 80 || code === 112)
      && (pos === 0 || !isWordChar(text.charCodeAt(pos - 1)))) {
      const match = await matchAuthorizationAtAsync(
        text,
        pos,
        quoteBounds,
        inOpenSingleQuote,
        inOpenBacktick,
        budget,
      )
      if (match) {
        builder ??= new AsyncStringBuilder()
        if (match.replaceFrom > last) {
          await builder.push(text.slice(last, match.replaceFrom), budget)
        }
        await builder.push(REDACTED, budget)
        last = match.replaceTo
        pos = match.replaceTo
        continue
      }
    }
    if ((code === 39 || code === 96) && !(await isEscapedAtAsync(text, pos, budget))) {
      if (code === 39) {
        if (inOpenSingleQuote) {
          if (await isClosingQuoteBoundaryAfterAsync(text, pos, 39, true, inOpenBacktick, budget)) {
            inOpenSingleQuote = false
          }
        } else if (isOpeningQuoteContext(text, pos, 39)) {
          inOpenSingleQuote = true
        }
      } else if (inOpenBacktick) {
        if (await isClosingQuoteBoundaryAfterAsync(text, pos, 96, true, inOpenSingleQuote, budget)) {
          inOpenBacktick = false
        }
      } else if (isOpeningQuoteContext(text, pos, 96)) {
        inOpenBacktick = true
      }
    }
    pos++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }

  if (!builder) return text
  if (last < len) {
    await builder.push(text.slice(last), budget)
  }
  return builder.finish(budget)
}

function findClosingDoubleQuoteOnLine(text: string, start: number): number {
  const len = text.length
  let backslashes = 0
  for (let p = start; p < len; p++) {
    const code = text.charCodeAt(p)
    if (code === 10 || code === 13) return -1
    if (code === 92) {
      backslashes++
    } else if (code === 34) {
      if ((backslashes & 1) === 0) return p
      backslashes = 0
    } else {
      backslashes = 0
    }
  }
  return -1
}

async function findClosingDoubleQuoteOnLineAsync(
  text: string,
  start: number,
  budget: AsyncScanBudget,
): Promise<number> {
  const len = text.length
  let backslashes = 0
  for (let p = start; p < len; p++) {
    const code = text.charCodeAt(p)
    if (code === 10 || code === 13) return -1
    if (code === 92) {
      backslashes++
    } else if (code === 34) {
      if ((backslashes & 1) === 0) return p
      backslashes = 0
    } else {
      backslashes = 0
    }
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  return -1
}

function matchCookieHeaderValueAt(
  text: string,
  keyStart: number,
  colonPos: number,
  openQuote: QuoteCode,
  quoteBounds: QuoteBounds,
): AuthMatch | undefined {
  const len = text.length
  let p = colonPos + 1
  while (p < len && isHorizontalWhitespace(text.charCodeAt(p))) p++
  const sepEnd = p
  if (sepEnd >= len) return undefined
  const firstCode = text.charCodeAt(sepEnd)
  if (firstCode === 10 || firstCode === 13) return undefined

  let headerQuote: QuoteCode = 0
  let headerQuoteEscaped = false
  if (keyStart > 0) {
    const prev = text.charCodeAt(keyStart - 1)
    if (prev === 34 || prev === 39 || prev === 96) {
      headerQuote = prev
      headerQuoteEscaped = isEscapedAt(text, keyStart - 1)
    }
  }

  const enclosingQuote: QuoteCode = headerQuote !== 0 ? headerQuote : openQuote
  const outerQuote: QuoteCode = headerQuote !== 0 && openQuote !== 0 && openQuote !== headerQuote
    ? openQuote
    : 0

  if (enclosingQuote !== 0) {
    if (firstCode === enclosingQuote && !headerQuoteEscaped) {
      return undefined
    }
    const allowOtherTokenQuote = outerQuote === 39 || outerQuote === 96
    let end = sepEnd
    let backslashes = 0
    while (end < len) {
      const c = text.charCodeAt(end)
      if (c === 10 || c === 13) break
      if (c === 92) {
        backslashes++
        end++
        continue
      }
      const escaped = (backslashes & 1) === 1
      backslashes = 0
      if (c === enclosingQuote) {
        if (headerQuoteEscaped) {
          if (escaped) {
            end--
            break
          }
        } else if (enclosingQuote === 34) {
          if (!escaped) break
        } else if (!escaped && isClosingQuoteBoundaryAfter(text, end, enclosingQuote, true, allowOtherTokenQuote)) {
          break
        }
      }
      if (outerQuote !== 0 && c === outerQuote) {
        if (outerQuote === 34) {
          if (!escaped) break
        } else if (!escaped && isClosingQuoteBoundaryAfter(text, end, outerQuote, true, false)) {
          break
        }
      }
      end++
    }
    if (end <= sepEnd) return undefined
    if (end - sepEnd === REDACTED.length && startsWithExact(text, sepEnd, REDACTED)) {
      return undefined
    }
    return { replaceFrom: sepEnd, replaceTo: end }
  }

  if (firstCode === 34 || firstCode === 39 || firstCode === 96) {
    const closeIdx = firstCode === 34
      ? findClosingDoubleQuoteOnLine(text, sepEnd + 1)
      : findClosingBoundaryQuote(text, firstCode, sepEnd + 1, quoteBounds, false)
    if (closeIdx !== -1) {
      let afterClose = closeIdx + 1
      while (afterClose < len && isHorizontalWhitespace(text.charCodeAt(afterClose))) {
        afterClose++
      }
      if (afterClose >= len || text.charCodeAt(afterClose) !== 59) {
        return { replaceFrom: sepEnd, replaceTo: closeIdx + 1 }
      }
    }
  }

  if (startsWithExact(text, sepEnd, REDACTED)) {
    const afterRedacted = sepEnd + REDACTED.length
    if (afterRedacted >= len) return undefined
    const nextCode = text.charCodeAt(afterRedacted)
    if (nextCode === 10
      || nextCode === 13
      || nextCode === 44
      || nextCode === 41
      || nextCode === 93
      || nextCode === 125) {
      return undefined
    }
    if (isHorizontalWhitespace(nextCode)) {
      let afterWs = afterRedacted + 1
      while (afterWs < len && isHorizontalWhitespace(text.charCodeAt(afterWs))) afterWs++
      if (afterWs >= len || text.charCodeAt(afterWs) !== 59) {
        return undefined
      }
    }
  }

  let end = sepEnd
  while (end < len) {
    const c = text.charCodeAt(end)
    if (c === 10 || c === 13) break
    end++
  }
  return { replaceFrom: sepEnd, replaceTo: end }
}

async function matchCookieHeaderValueAtAsync(
  text: string,
  keyStart: number,
  colonPos: number,
  openQuote: QuoteCode,
  quoteBounds: QuoteBounds,
  budget: AsyncScanBudget,
): Promise<AuthMatch | undefined> {
  const len = text.length
  let p = colonPos + 1
  while (p < len && isHorizontalWhitespace(text.charCodeAt(p))) {
    p++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  const sepEnd = p
  if (sepEnd >= len) return undefined
  const firstCode = text.charCodeAt(sepEnd)
  if (firstCode === 10 || firstCode === 13) return undefined

  let headerQuote: QuoteCode = 0
  let headerQuoteEscaped = false
  if (keyStart > 0) {
    const prev = text.charCodeAt(keyStart - 1)
    if (prev === 34 || prev === 39 || prev === 96) {
      headerQuote = prev
      headerQuoteEscaped = await isEscapedAtAsync(text, keyStart - 1, budget)
    }
  }

  const enclosingQuote: QuoteCode = headerQuote !== 0 ? headerQuote : openQuote
  const outerQuote: QuoteCode = headerQuote !== 0 && openQuote !== 0 && openQuote !== headerQuote
    ? openQuote
    : 0

  if (enclosingQuote !== 0) {
    if (firstCode === enclosingQuote && !headerQuoteEscaped) {
      return undefined
    }
    const allowOtherTokenQuote = outerQuote === 39 || outerQuote === 96
    let end = sepEnd
    let backslashes = 0
    while (end < len) {
      const c = text.charCodeAt(end)
      if (c === 10 || c === 13) break
      if (c === 92) {
        backslashes++
        end++
        if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
          budget.ops = 0
          await yieldToEventLoop()
        }
        continue
      }
      const escaped = (backslashes & 1) === 1
      backslashes = 0
      if (c === enclosingQuote) {
        if (headerQuoteEscaped) {
          if (escaped) {
            end--
            break
          }
        } else if (enclosingQuote === 34) {
          if (!escaped) break
        } else if (!escaped
          && await isClosingQuoteBoundaryAfterAsync(
            text,
            end,
            enclosingQuote,
            true,
            allowOtherTokenQuote,
            budget,
          )) {
          break
        }
      }
      if (outerQuote !== 0 && c === outerQuote) {
        if (outerQuote === 34) {
          if (!escaped) break
        } else if (!escaped
          && await isClosingQuoteBoundaryAfterAsync(text, end, outerQuote, true, false, budget)) {
          break
        }
      }
      end++
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }
    if (end <= sepEnd) return undefined
    if (end - sepEnd === REDACTED.length && startsWithExact(text, sepEnd, REDACTED)) {
      return undefined
    }
    return { replaceFrom: sepEnd, replaceTo: end }
  }

  if (firstCode === 34 || firstCode === 39 || firstCode === 96) {
    const closeIdx = firstCode === 34
      ? await findClosingDoubleQuoteOnLineAsync(text, sepEnd + 1, budget)
      : await findClosingBoundaryQuoteAsync(text, firstCode, sepEnd + 1, quoteBounds, false, budget)
    if (closeIdx !== -1) {
      let afterClose = closeIdx + 1
      while (afterClose < len && isHorizontalWhitespace(text.charCodeAt(afterClose))) {
        afterClose++
        if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
          budget.ops = 0
          await yieldToEventLoop()
        }
      }
      if (afterClose >= len || text.charCodeAt(afterClose) !== 59) {
        return { replaceFrom: sepEnd, replaceTo: closeIdx + 1 }
      }
    }
  }

  if (startsWithExact(text, sepEnd, REDACTED)) {
    const afterRedacted = sepEnd + REDACTED.length
    if (afterRedacted >= len) return undefined
    const nextCode = text.charCodeAt(afterRedacted)
    if (nextCode === 10
      || nextCode === 13
      || nextCode === 44
      || nextCode === 41
      || nextCode === 93
      || nextCode === 125) {
      return undefined
    }
    if (isHorizontalWhitespace(nextCode)) {
      let afterWs = afterRedacted + 1
      while (afterWs < len && isHorizontalWhitespace(text.charCodeAt(afterWs))) {
        afterWs++
        if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
          budget.ops = 0
          await yieldToEventLoop()
        }
      }
      if (afterWs >= len || text.charCodeAt(afterWs) !== 59) {
        return undefined
      }
    }
  }

  let end = sepEnd
  while (end < len) {
    const c = text.charCodeAt(end)
    if (c === 10 || c === 13) break
    end++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  return { replaceFrom: sepEnd, replaceTo: end }
}

function findCookieHeaderStartBeforeColon(
  text: string,
  colonPos: number,
  cursor: number,
): number {
  let keyEnd = colonPos
  while (keyEnd > cursor && isHorizontalWhitespace(text.charCodeAt(keyEnd - 1))) {
    keyEnd--
  }
  const cookieStart = keyEnd - 6
  if (cookieStart < cursor || !startsWithAsciiCaseInsensitive(text, cookieStart, 'cookie')) {
    return -1
  }
  let keyStart = cookieStart
  if (cookieStart >= cursor + 4
    && startsWithAsciiCaseInsensitive(text, cookieStart - 4, 'set-')) {
    keyStart = cookieStart - 4
  }
  if (keyStart > 0) {
    const prevCode = text.charCodeAt(keyStart - 1)
    if (isWordChar(prevCode) || prevCode === 45 || prevCode === 46) {
      return -1
    }
  }
  return keyStart
}

function redactDiagnosticCookieHeaders(text: string): string {
  let colonPos = text.indexOf(':', 0)
  if (colonPos === -1) return text

  const quoteBounds: QuoteBounds = {
    noDoubleAfter: Infinity,
    noSingleAfter: Infinity,
    noSingleBoundaryAfter: Infinity,
    noBacktickBoundaryAfter: Infinity,
  }
  let parts: string[] | undefined
  let last = 0
  let cursor = 0
  let quoteScanPos = 0
  let openQuote: QuoteCode = 0
  let quoteBackslashes = 0

  while (colonPos !== -1) {
    const keyStart = findCookieHeaderStartBeforeColon(text, colonPos, cursor)
    if (keyStart === -1) {
      cursor = colonPos + 1
      colonPos = text.indexOf(':', cursor)
      continue
    }

    while (quoteScanPos < keyStart) {
      const c = text.charCodeAt(quoteScanPos)
      if (c === 92) {
        quoteBackslashes++
      } else {
        const escaped = (quoteBackslashes & 1) === 1
        quoteBackslashes = 0
        if (c === 10 || c === 13) {
          openQuote = 0
        } else if (!escaped) {
          if (c === 34) {
            if (openQuote === 34) openQuote = 0
            else if (openQuote === 0) openQuote = 34
          } else if (c === 39 || c === 96) {
            if (openQuote === c) {
              if (isClosingQuoteBoundaryAfter(text, quoteScanPos, c, true, false)) {
                openQuote = 0
              }
            } else if (openQuote === 0 && isOpeningQuoteContext(text, quoteScanPos, c)) {
              openQuote = c
            }
          }
        }
      }
      quoteScanPos++
    }

    const match = matchCookieHeaderValueAt(text, keyStart, colonPos, openQuote, quoteBounds)
    if (match) {
      parts ??= []
      parts.push(text.slice(last, match.replaceFrom), REDACTED)
      last = match.replaceTo
      cursor = match.replaceTo
      quoteScanPos = match.replaceTo
      quoteBackslashes = 0
    } else {
      cursor = colonPos + 1
    }
    colonPos = text.indexOf(':', cursor)
  }

  if (!parts) return text
  parts.push(text.slice(last))
  return parts.join('')
}

async function redactDiagnosticCookieHeadersAsync(
  text: string,
  budget: AsyncScanBudget,
): Promise<string> {
  let colonPos = text.indexOf(':', 0)
  if (colonPos === -1) return text

  const len = text.length
  const quoteBounds: QuoteBounds = {
    noDoubleAfter: Infinity,
    noSingleAfter: Infinity,
    noSingleBoundaryAfter: Infinity,
    noBacktickBoundaryAfter: Infinity,
  }
  let builder: AsyncStringBuilder | undefined
  let last = 0
  let cursor = 0
  let quoteScanPos = 0
  let openQuote: QuoteCode = 0
  let quoteBackslashes = 0
  let stepsSinceYield = 0

  while (colonPos !== -1) {
    const keyStart = findCookieHeaderStartBeforeColon(text, colonPos, cursor)
    if (keyStart === -1) {
      cursor = colonPos + 1
      stepsSinceYield++
      if (stepsSinceYield >= ASYNC_KV_YIELD_INTERVAL) {
        stepsSinceYield = 0
        budget.ops = 0
        await yieldToEventLoop()
      }
      colonPos = text.indexOf(':', cursor)
      continue
    }

    while (quoteScanPos < keyStart) {
      const c = text.charCodeAt(quoteScanPos)
      if (c === 92) {
        quoteBackslashes++
      } else {
        const escaped = (quoteBackslashes & 1) === 1
        quoteBackslashes = 0
        if (c === 10 || c === 13) {
          openQuote = 0
        } else if (!escaped) {
          if (c === 34) {
            if (openQuote === 34) openQuote = 0
            else if (openQuote === 0) openQuote = 34
          } else if (c === 39 || c === 96) {
            if (openQuote === c) {
              if (await isClosingQuoteBoundaryAfterAsync(text, quoteScanPos, c, true, false, budget)) {
                openQuote = 0
              }
            } else if (openQuote === 0 && isOpeningQuoteContext(text, quoteScanPos, c)) {
              openQuote = c
            }
          }
        }
      }
      quoteScanPos++
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }

    const match = await matchCookieHeaderValueAtAsync(
      text,
      keyStart,
      colonPos,
      openQuote,
      quoteBounds,
      budget,
    )
    if (match) {
      builder ??= new AsyncStringBuilder()
      if (match.replaceFrom > last) {
        await builder.push(text.slice(last, match.replaceFrom), budget)
      }
      await builder.push(REDACTED, budget)
      last = match.replaceTo
      cursor = match.replaceTo
      quoteScanPos = match.replaceTo
      quoteBackslashes = 0
    } else {
      cursor = colonPos + 1
    }

    stepsSinceYield++
    if (stepsSinceYield >= ASYNC_KV_YIELD_INTERVAL) {
      stepsSinceYield = 0
      budget.ops = 0
      await yieldToEventLoop()
    }
    colonPos = text.indexOf(':', cursor)
  }

  if (!builder) return text
  if (last < len) {
    await builder.push(text.slice(last), budget)
  }
  return builder.finish(budget)
}

function findValidUriSchemeStartBefore(text: string, sepPos: number): number {
  // URI scheme grammar: [A-Za-z][A-Za-z0-9+.-]{1,31} (total length 2..32).
  let i = sepPos - 1
  const minPos = Math.max(0, sepPos - 33)
  while (i >= minPos && isUriSchemeChar(text.charCodeAt(i))) {
    i--
  }
  const schemeStart = i + 1
  const schemeLen = sepPos - schemeStart
  if (schemeLen < 2 || schemeLen > 32) return -1
  return isAsciiAlpha(text.charCodeAt(schemeStart)) ? schemeStart : -1
}

function isValidUriPort(text: string, start: number, end: number): boolean {
  const portLen = end - start
  if (portLen < 1 || portLen > 5) return false
  let port = 0
  for (let i = start; i < end; i++) {
    const code = text.charCodeAt(i)
    if (code < 48 || code > 57) return false
    port = port * 10 + (code - 48)
  }
  return port >= 1 && port <= 65535
}

function isValidUriHostLabelSequence(text: string, start: number, end: number): boolean {
  if (end <= start) return false
  let prevDot = false
  for (let i = start; i < end; i++) {
    const code = text.charCodeAt(i)
    if (code === 46) {
      if (i === start || i === end - 1 || prevDot || text.charCodeAt(i - 1) === 45) return false
      prevDot = true
    } else if (code === 45) {
      if (i === start || i === end - 1 || prevDot) return false
      prevDot = false
    } else if (isAlnum(code)) {
      prevDot = false
    } else {
      return false
    }
  }
  return true
}

function isValidUriHostOrHostPort(text: string, start: number, end: number): boolean {
  if (end <= start) return false
  let colonPos = -1
  for (let i = start; i < end; i++) {
    if (text.charCodeAt(i) === 58) {
      if (colonPos !== -1) return false
      colonPos = i
    }
  }
  if (colonPos === -1) {
    return isValidUriHostLabelSequence(text, start, end)
  }
  return isValidUriHostLabelSequence(text, start, colonPos)
    && isValidUriPort(text, colonPos + 1, end)
}

function isValidUriHostPort(
  text: string,
  start: number,
  colonPos: number,
  end: number,
): boolean {
  return colonPos > start
    && isValidUriHostLabelSequence(text, start, colonPos)
    && isValidUriPort(text, colonPos + 1, end)
}

function isLikelyBareUriHost(text: string, start: number, end: number): boolean {
  if (!isValidUriHostLabelSequence(text, start, end)) return false
  const len = end - start
  if (len === 9 && startsWithAsciiCaseInsensitive(text, start, 'localhost')) {
    return true
  }
  for (let i = start; i < end; i++) {
    if (text.charCodeAt(i) === 46) return true
  }
  return false
}

// Returns true when a soft delimiter before any `:` or `@` terminates a bare
// URI host (e.g. a bare URL followed by `,` and trailing `user:pass`
// credentials, or `'https://example.com',<user>@<host>`) rather than
// appearing inside a username before `:password@host`.
function isBareHostTerminatedBySoftDelimiter(
  text: string,
  schemeStart: number,
  authorityStart: number,
  softPos: number,
): boolean {
  if (!isLikelyBareUriHost(text, authorityStart, softPos)) {
    return false
  }
  const code = text.charCodeAt(softPos)
  if (code === 44 || code === 59) {
    // Keep list boundaries after bare web links. For other schemes a dotted
    // prefix may be a username; the scanner still requires `:` before `@`.
    const scheme = text.slice(schemeStart, authorityStart - 3).toLowerCase()
    return scheme === 'http' || scheme === 'https'
  }
  const nextCode = softPos + 1 < text.length ? text.charCodeAt(softPos + 1) : -1
  if (code === 39) {
    return nextCode === 44
      || nextCode === 59
      || nextCode === 41
      || (schemeStart > 0 && text.charCodeAt(schemeStart - 1) === 39 && nextCode !== 58)
  }
  if (code === 41) {
    return nextCode === 44
      || nextCode === 59
      || nextCode === 39
      || (schemeStart > 0 && text.charCodeAt(schemeStart - 1) === 40 && nextCode !== 58)
  }
  return false
}

// Returns true when text after a soft boundary (', ), ,, ;) starts with a
// standalone trailing email item such as `<user>@<host>` or
// `email=<user>@<host>` (and is not followed by a URI continuation).
function isTrailingEmailAfterSoftBoundary(
  text: string,
  boundaryPos: number,
): { isEmail: boolean; scannedChars: number } {
  const len = text.length
  let start = boundaryPos + 1
  const boundaryCode = text.charCodeAt(boundaryPos)
  if ((boundaryCode === 41 || boundaryCode === 39) && start < len) {
    const nextCode = text.charCodeAt(start)
    if (nextCode === 44 || nextCode === 59) {
      start++
    }
  }

  let i = start
  let eqPos = -1
  let atPos = -1
  while (i < len && !isUriAuthorityHardDelimiter(text, i)) {
    const code = text.charCodeAt(i)
    if (code === 44 || code === 59 || code === 41 || code === 39) {
      break
    }
    if (code === 64) {
      if (atPos !== -1) return { isEmail: false, scannedChars: i - boundaryPos }
      atPos = i
    } else if (code === 61) {
      if (atPos !== -1 || eqPos !== -1) return { isEmail: false, scannedChars: i - boundaryPos }
      eqPos = i
    } else if (atPos === -1) {
      if (!isAlnum(code) && code !== 46 && code !== 95 && code !== 45 && code !== 43) {
        return { isEmail: false, scannedChars: i - boundaryPos }
      }
    } else if (!isAlnum(code) && code !== 46 && code !== 45) {
      return { isEmail: false, scannedChars: i - boundaryPos }
    }
    i++
  }

  const itemEnd = i
  const scannedChars = itemEnd - boundaryPos
  if (atPos === -1) return { isEmail: false, scannedChars }

  let localStart = start
  if (eqPos !== -1) {
    if (eqPos <= start || !isAsciiAlpha(text.charCodeAt(start))) {
      return { isEmail: false, scannedChars }
    }
    localStart = eqPos + 1
  }

  if (atPos <= localStart
    || text.charCodeAt(localStart) === 46
    || text.charCodeAt(atPos - 1) === 46) {
    return { isEmail: false, scannedChars }
  }

  const domainStart = atPos + 1
  if (domainStart >= itemEnd || !isValidUriHostLabelSequence(text, domainStart, itemEnd)) {
    return { isEmail: false, scannedChars }
  }
  const lastDot = text.lastIndexOf('.', itemEnd - 1)
  if (lastDot < domainStart || itemEnd - lastDot - 1 < 2) {
    return { isEmail: false, scannedChars }
  }
  for (let t = lastDot + 1; t < itemEnd; t++) {
    if (!isAsciiAlpha(text.charCodeAt(t))) {
      return { isEmail: false, scannedChars }
    }
  }

  if (itemEnd < len) {
    const endCode = text.charCodeAt(itemEnd)
    if (endCode === 47
      || endCode === 35
      || endCode === 91
      || (endCode === 63 && itemEnd + 1 < len && !isWhitespace(text, itemEnd + 1))) {
      return { isEmail: false, scannedChars }
    }
  }

  return { isEmail: true, scannedChars }
}

function redactDiagnosticUrlUserinfo(text: string): string {
  let cursor = 0
  let sepPos = text.indexOf('://', 0)
  if (sepPos === -1) return text

  const len = text.length
  let parts: string[] | undefined
  let last = 0

  while (sepPos !== -1) {
    const authorityStart = sepPos + 3
    const schemeStart = findValidUriSchemeStartBefore(text, sepPos)
    if (schemeStart !== -1) {
      let p = authorityStart
      let firstColonPos = -1
      let lastAt = -1
      let hostValidSinceLastAt = false
      let hostPortChecked = false
      let hasSoftBeforeColon = false
      let parenDepth = 0

      while (p < len && !isUriAuthorityHardDelimiter(text, p)) {
        const code = text.charCodeAt(p)
        if (code === 64) {
          if (hasSoftBeforeColon && firstColonPos === -1) break
          lastAt = p
          hostValidSinceLastAt = true
          parenDepth = 0
        } else if (code === 58) {
          if (firstColonPos === -1 && lastAt === -1) {
            firstColonPos = p
          }
        } else if (isUriAuthoritySoftDelimiter(code)) {
          if (firstColonPos === -1) {
            if (lastAt !== -1) break
            if (code === 40) {
              parenDepth++
              hasSoftBeforeColon = true
            } else if (code === 41 && parenDepth > 0) {
              parenDepth--
              hasSoftBeforeColon = true
            } else if (!hasSoftBeforeColon) {
              if (isBareHostTerminatedBySoftDelimiter(text, schemeStart, authorityStart, p)) {
                break
              }
              hasSoftBeforeColon = true
            }
          } else if (code === 40) {
            if (lastAt !== -1) {
              parenDepth++
              hostValidSinceLastAt = false
            }
          } else if (code === 41 && lastAt !== -1 && parenDepth > 0) {
            parenDepth--
          } else if (lastAt !== -1) {
            if (hostValidSinceLastAt) {
              const shouldStop = isValidUriHostOrHostPort(text, lastAt + 1, p)
                && isTrailingEmailAfterSoftBoundary(text, p).isEmail
              hostValidSinceLastAt = false
              if (shouldStop) break
            }
          } else if (!hostPortChecked && !hasSoftBeforeColon) {
            if (isValidUriHostPort(text, authorityStart, firstColonPos, p)) {
              hostPortChecked = true
              if (isTrailingEmailAfterSoftBoundary(text, p).isEmail) break
            }
          }
        }
        p++
      }

      if (lastAt > authorityStart) {
        parts ??= []
        parts.push(text.slice(last, authorityStart), REDACTED)
        last = lastAt
        cursor = lastAt + 1
      } else {
        cursor = authorityStart
      }
    } else {
      cursor = authorityStart
    }
    sepPos = text.indexOf('://', cursor)
  }

  if (!parts) return text
  parts.push(text.slice(last))
  return parts.join('')
}

async function redactDiagnosticUrlUserinfoAsync(
  text: string,
  budget: AsyncScanBudget,
): Promise<string> {
  let cursor = 0
  let sepPos = text.indexOf('://', 0)
  if (sepPos === -1) return text

  const len = text.length
  let builder: AsyncStringBuilder | undefined
  let last = 0
  let stepsSinceYield = 0

  while (sepPos !== -1) {
    budget.ops += sepPos - cursor + 16
    if (budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }

    const authorityStart = sepPos + 3
    const schemeStart = findValidUriSchemeStartBefore(text, sepPos)
    if (schemeStart !== -1) {
      let p = authorityStart
      let firstColonPos = -1
      let lastAt = -1
      let hostValidSinceLastAt = false
      let hostPortChecked = false
      let hasSoftBeforeColon = false
      let parenDepth = 0

      while (p < len && !isUriAuthorityHardDelimiter(text, p)) {
        const code = text.charCodeAt(p)
        if (code === 64) {
          if (hasSoftBeforeColon && firstColonPos === -1) break
          lastAt = p
          hostValidSinceLastAt = true
          parenDepth = 0
        } else if (code === 58) {
          if (firstColonPos === -1 && lastAt === -1) {
            firstColonPos = p
          }
        } else if (isUriAuthoritySoftDelimiter(code)) {
          if (firstColonPos === -1) {
            if (lastAt !== -1) break
            if (code === 40) {
              parenDepth++
              hasSoftBeforeColon = true
            } else if (code === 41 && parenDepth > 0) {
              parenDepth--
              hasSoftBeforeColon = true
            } else if (!hasSoftBeforeColon) {
              budget.ops += p - authorityStart
              if (isBareHostTerminatedBySoftDelimiter(text, schemeStart, authorityStart, p)) {
                break
              }
              hasSoftBeforeColon = true
            }
          } else if (code === 40) {
            if (lastAt !== -1) {
              parenDepth++
              hostValidSinceLastAt = false
            }
          } else if (code === 41 && lastAt !== -1 && parenDepth > 0) {
            parenDepth--
          } else if (lastAt !== -1) {
            if (hostValidSinceLastAt) {
              budget.ops += p - lastAt
              let shouldStop = false
              if (isValidUriHostOrHostPort(text, lastAt + 1, p)) {
                const emailCheck = isTrailingEmailAfterSoftBoundary(text, p)
                budget.ops += emailCheck.scannedChars
                shouldStop = emailCheck.isEmail
              }
              hostValidSinceLastAt = false
              if (shouldStop) break
            }
          } else if (!hostPortChecked && !hasSoftBeforeColon) {
            budget.ops += p - authorityStart
            if (isValidUriHostPort(text, authorityStart, firstColonPos, p)) {
              hostPortChecked = true
              const emailCheck = isTrailingEmailAfterSoftBoundary(text, p)
              budget.ops += emailCheck.scannedChars
              if (emailCheck.isEmail) break
            }
          }
        }
        p++
        if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
          budget.ops = 0
          await yieldToEventLoop()
        }
      }

      if (lastAt > authorityStart) {
        builder ??= new AsyncStringBuilder()
        if (authorityStart > last) {
          await builder.push(text.slice(last, authorityStart), budget)
        }
        await builder.push(REDACTED, budget)
        last = lastAt
        cursor = lastAt + 1
      } else {
        cursor = authorityStart
      }
    } else {
      cursor = authorityStart
    }

    stepsSinceYield++
    if (stepsSinceYield >= ASYNC_KV_YIELD_INTERVAL) {
      stepsSinceYield = 0
      budget.ops = 0
      await yieldToEventLoop()
    }
    sepPos = text.indexOf('://', cursor)
  }

  if (!builder) return text
  if (last < len) {
    await builder.push(text.slice(last), budget)
  }
  return builder.finish(budget)
}

function redactDiagnosticBearerBasic(text: string): string {
  const len = text.length
  let parts: string[] | undefined
  let last = 0
  let pos = 0

  while (pos < len) {
    const code = text.charCodeAt(pos)
    if ((code === 66 || code === 98) && (pos === 0 || !isWordChar(text.charCodeAt(pos - 1)))) {
      const match = matchBearerBasicAt(text, pos)
      if (match) {
        parts ??= []
        parts.push(text.slice(last, match.replaceFrom), ' ', REDACTED)
        last = match.replaceTo
        pos = match.replaceTo
        continue
      }
    }
    pos++
  }

  if (!parts) return text
  parts.push(text.slice(last))
  return parts.join('')
}

async function redactDiagnosticBearerBasicAsync(
  text: string,
  budget: AsyncScanBudget,
): Promise<string> {
  const len = text.length
  let builder: AsyncStringBuilder | undefined
  let last = 0
  let pos = 0

  while (pos < len) {
    const code = text.charCodeAt(pos)
    if ((code === 66 || code === 98) && (pos === 0 || !isWordChar(text.charCodeAt(pos - 1)))) {
      const match = await matchBearerBasicAtAsync(text, pos, budget)
      if (match) {
        builder ??= new AsyncStringBuilder()
        if (match.replaceFrom > last) {
          await builder.push(text.slice(last, match.replaceFrom), budget)
        }
        await builder.push(' ', budget)
        await builder.push(REDACTED, budget)
        last = match.replaceTo
        pos = match.replaceTo
        continue
      }
    }
    pos++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }

  if (!builder) return text
  if (last < len) {
    await builder.push(text.slice(last), budget)
  }
  return builder.finish(budget)
}

interface B64Run {
  start: number
  end: number
  lastWord: number
}

interface XoxRun {
  start: number
  end: number
  lastBoundaryEnd: number
}

/**
 * Linear-time matcher for conservatively recognized credential token prefixes
 * (including JWTs). Maintains a tiny forward-only cache of maximal base64url
 * and Slack-token character runs so overlapping prefixes such as repeated
 * `eyJ...` or `sk-...` segments never cause quadratic suffix rescanning.
 */
class TokenPrefixScanner {
  private readonly text: string
  private readonly len: number
  private b64Runs: B64Run[] = []
  private xoxRun: XoxRun | undefined

  constructor(text: string) {
    this.text = text
    this.len = text.length
  }

  private getB64Run(idx: number, currentPos: number): B64Run {
    for (let i = 0; i < this.b64Runs.length; i++) {
      const run = this.b64Runs[i]!
      if (idx >= run.start && idx < run.end) {
        return {
          start: run.start,
          end: run.end,
          lastWord: run.lastWord >= idx ? run.lastWord : -1,
        }
      }
    }
    const text = this.text
    const len = this.len
    if (idx >= len || !isB64Char(text.charCodeAt(idx))) {
      return { start: idx, end: idx, lastWord: -1 }
    }
    let p = idx
    let lastWord = -1
    while (p < len) {
      const c = text.charCodeAt(p)
      if (isWordChar(c)) {
        lastWord = p
        p++
      } else if (c === 45) {
        p++
      } else {
        break
      }
    }
    const created: B64Run = { start: idx, end: p, lastWord }
    if (this.b64Runs.length >= 4) {
      this.b64Runs = this.b64Runs.filter((run) => run.end > currentPos)
      if (this.b64Runs.length >= 4) {
        this.b64Runs.shift()
      }
    }
    this.b64Runs.push(created)
    return created
  }

  private getXoxRun(idx: number): XoxRun {
    const cached = this.xoxRun
    if (cached && idx >= cached.start && idx < cached.end) {
      return cached
    }
    const text = this.text
    const len = this.len
    if (idx >= len || !isXoxChar(text.charCodeAt(idx))) {
      return { start: idx, end: idx, lastBoundaryEnd: -1 }
    }
    let p = idx
    let lastBoundaryEnd = -1
    while (p < len && isXoxChar(text.charCodeAt(p))) {
      if (p > idx && (text.charCodeAt(p - 1) === 45) !== (text.charCodeAt(p) === 45)) {
        lastBoundaryEnd = p
      }
      p++
    }
    if (p > idx) {
      const prevWord = isWordChar(text.charCodeAt(p - 1))
      const nextWord = p < len && isWordChar(text.charCodeAt(p))
      if (prevWord !== nextWord) {
        lastBoundaryEnd = p
      }
    }
    const created: XoxRun = { start: idx, end: p, lastBoundaryEnd }
    this.xoxRun = created
    return created
  }

  matchAt(pos: number): number {
    const text = this.text
    const len = this.len
    const first = text.charCodeAt(pos)

    if (first === 115) {
      // sk-(?:live|test)-[A-Za-z0-9]{8,}\b | sk-[A-Za-z0-9][A-Za-z0-9_-]{15,}\b
      if (!startsWithExact(text, pos, 'sk-')) return -1
      if (startsWithExact(text, pos + 3, 'live-') || startsWithExact(text, pos + 3, 'test-')) {
        const bodyStart = pos + 8
        let p = bodyStart
        while (p < len && isAlnum(text.charCodeAt(p))) p++
        if (p - bodyStart >= 8 && (p === len || !isWordChar(text.charCodeAt(p)))) {
          return p
        }
      }
      if (pos + 3 < len && isAlnum(text.charCodeAt(pos + 3))) {
        const run = this.getB64Run(pos + 3, pos)
        const end = run.lastWord + 1
        if (end - (pos + 3) >= 16) return end
      }
      return -1
    }

    if (first === 103) {
      // (?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b
      if (pos + 4 <= len && text.charCodeAt(pos + 1) === 104 && text.charCodeAt(pos + 3) === 95) {
        const third = text.charCodeAt(pos + 2)
        if (third === 112 || third === 111 || third === 117 || third === 115 || third === 114) {
          const bodyStart = pos + 4
          let p = bodyStart
          while (p < len && isAlnum(text.charCodeAt(p))) p++
          if (p - bodyStart >= 20 && (p === len || !isWordChar(text.charCodeAt(p)))) {
            return p
          }
          return -1
        }
      }
      // github_pat_[A-Za-z0-9_]{20,}\b
      if (startsWithExact(text, pos, 'github_pat_')) {
        const bodyStart = pos + 11
        let p = bodyStart
        while (p < len && isWordChar(text.charCodeAt(p))) p++
        if (p - bodyStart >= 20) return p
        return -1
      }
      // glpat-[A-Za-z0-9_-]{16,}\b
      if (startsWithExact(text, pos, 'glpat-')) {
        const bodyStart = pos + 6
        const run = this.getB64Run(bodyStart, pos)
        const end = run.lastWord + 1
        if (end - bodyStart >= 16) return end
      }
      return -1
    }

    if (first === 120) {
      // xox[baprs]-[A-Za-z0-9-]{10,}\b
      if (pos + 5 <= len
        && text.charCodeAt(pos + 1) === 111
        && text.charCodeAt(pos + 2) === 120
        && text.charCodeAt(pos + 4) === 45) {
        const kind = text.charCodeAt(pos + 3)
        if (kind === 98 || kind === 97 || kind === 112 || kind === 114 || kind === 115) {
          const bodyStart = pos + 5
          const run = this.getXoxRun(bodyStart)
          if (run.lastBoundaryEnd - bodyStart >= 10) return run.lastBoundaryEnd
        }
      }
      return -1
    }

    if (first === 65) {
      // AKIA[0-9A-Z]{16}\b
      if (startsWithExact(text, pos, 'AKIA')) {
        const end = pos + 20
        if (end <= len) {
          let ok = true
          for (let p = pos + 4; p < end; p++) {
            if (!isUpperAlnum(text.charCodeAt(p))) {
              ok = false
              break
            }
          }
          if (ok && (end === len || !isWordChar(text.charCodeAt(end)))) {
            return end
          }
        }
        return -1
      }
      // AIza[0-9A-Za-z_-]{35}\b
      if (startsWithExact(text, pos, 'AIza')) {
        const end = pos + 39
        if (end <= len) {
          let ok = true
          for (let p = pos + 4; p < end; p++) {
            if (!isB64Char(text.charCodeAt(p))) {
              ok = false
              break
            }
          }
          if (ok) {
            const prevWord = isWordChar(text.charCodeAt(end - 1))
            const nextWord = end < len && isWordChar(text.charCodeAt(end))
            if (prevWord !== nextWord) return end
          }
        }
      }
      return -1
    }

    if (first === 121) {
      // ya29\.[0-9A-Za-z_-]{20,}\b
      if (startsWithExact(text, pos, 'ya29.')) {
        const bodyStart = pos + 5
        const run = this.getB64Run(bodyStart, pos)
        const end = run.lastWord + 1
        if (end - bodyStart >= 20) return end
      }
      return -1
    }

    if (first === 110) {
      // npm_[A-Za-z0-9]{20,}\b
      if (startsWithExact(text, pos, 'npm_')) {
        const bodyStart = pos + 4
        let p = bodyStart
        while (p < len && isAlnum(text.charCodeAt(p))) p++
        if (p - bodyStart >= 20 && (p === len || !isWordChar(text.charCodeAt(p)))) {
          return p
        }
      }
      return -1
    }

    if (first === 101) {
      // eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b
      if (startsWithExact(text, pos, 'eyJ')) {
        const r1 = this.getB64Run(pos, pos)
        if (r1.end - (pos + 3) < 10 || r1.end >= len || text.charCodeAt(r1.end) !== 46) {
          return -1
        }
        const r2Start = r1.end + 1
        const r2 = this.getB64Run(r2Start, pos)
        if (r2.end - r2Start < 10 || r2.end >= len || text.charCodeAt(r2.end) !== 46) {
          return -1
        }
        const r3Start = r2.end + 1
        const r3 = this.getB64Run(r3Start, pos)
        const end = r3.lastWord + 1
        if (end - r3Start >= 5) return end
      }
      return -1
    }

    return -1
  }
  private async getB64RunAsync(
    idx: number,
    currentPos: number,
    budget: AsyncScanBudget,
  ): Promise<B64Run> {
    for (let i = 0; i < this.b64Runs.length; i++) {
      const run = this.b64Runs[i]!
      if (idx >= run.start && idx < run.end) {
        return {
          start: run.start,
          end: run.end,
          lastWord: run.lastWord >= idx ? run.lastWord : -1,
        }
      }
    }
    const text = this.text
    const len = this.len
    if (idx >= len || !isB64Char(text.charCodeAt(idx))) {
      return { start: idx, end: idx, lastWord: -1 }
    }
    let p = idx
    let lastWord = -1
    while (p < len) {
      const c = text.charCodeAt(p)
      if (isWordChar(c)) {
        lastWord = p
        p++
      } else if (c === 45) {
        p++
      } else {
        break
      }
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }
    const created: B64Run = { start: idx, end: p, lastWord }
    if (this.b64Runs.length >= 4) {
      this.b64Runs = this.b64Runs.filter((run) => run.end > currentPos)
      if (this.b64Runs.length >= 4) {
        this.b64Runs.shift()
      }
    }
    this.b64Runs.push(created)
    return created
  }

  private async getXoxRunAsync(idx: number, budget: AsyncScanBudget): Promise<XoxRun> {
    const cached = this.xoxRun
    if (cached && idx >= cached.start && idx < cached.end) {
      return cached
    }
    const text = this.text
    const len = this.len
    if (idx >= len || !isXoxChar(text.charCodeAt(idx))) {
      return { start: idx, end: idx, lastBoundaryEnd: -1 }
    }
    let p = idx
    let lastBoundaryEnd = -1
    while (p < len && isXoxChar(text.charCodeAt(p))) {
      if (p > idx && (text.charCodeAt(p - 1) === 45) !== (text.charCodeAt(p) === 45)) {
        lastBoundaryEnd = p
      }
      p++
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }
    if (p > idx) {
      const prevWord = isWordChar(text.charCodeAt(p - 1))
      const nextWord = p < len && isWordChar(text.charCodeAt(p))
      if (prevWord !== nextWord) {
        lastBoundaryEnd = p
      }
    }
    const created: XoxRun = { start: idx, end: p, lastBoundaryEnd }
    this.xoxRun = created
    return created
  }

  async matchAtAsync(pos: number, budget: AsyncScanBudget): Promise<number> {
    const text = this.text
    const len = this.len
    const first = text.charCodeAt(pos)

    if (first === 115) {
      // sk-(?:live|test)-[A-Za-z0-9]{8,}\b | sk-[A-Za-z0-9][A-Za-z0-9_-]{15,}\b
      if (!startsWithExact(text, pos, 'sk-')) return -1
      if (startsWithExact(text, pos + 3, 'live-') || startsWithExact(text, pos + 3, 'test-')) {
        const bodyStart = pos + 8
        let p = bodyStart
        while (p < len && isAlnum(text.charCodeAt(p))) {
          p++
          if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
            budget.ops = 0
            await yieldToEventLoop()
          }
        }
        if (p - bodyStart >= 8 && (p === len || !isWordChar(text.charCodeAt(p)))) {
          return p
        }
      }
      if (pos + 3 < len && isAlnum(text.charCodeAt(pos + 3))) {
        const run = await this.getB64RunAsync(pos + 3, pos, budget)
        const end = run.lastWord + 1
        if (end - (pos + 3) >= 16) return end
      }
      return -1
    }

    if (first === 103) {
      // (?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b
      if (pos + 4 <= len && text.charCodeAt(pos + 1) === 104 && text.charCodeAt(pos + 3) === 95) {
        const third = text.charCodeAt(pos + 2)
        if (third === 112 || third === 111 || third === 117 || third === 115 || third === 114) {
          const bodyStart = pos + 4
          let p = bodyStart
          while (p < len && isAlnum(text.charCodeAt(p))) {
            p++
            if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
              budget.ops = 0
              await yieldToEventLoop()
            }
          }
          if (p - bodyStart >= 20 && (p === len || !isWordChar(text.charCodeAt(p)))) {
            return p
          }
          return -1
        }
      }
      // github_pat_[A-Za-z0-9_]{20,}\b
      if (startsWithExact(text, pos, 'github_pat_')) {
        const bodyStart = pos + 11
        let p = bodyStart
        while (p < len && isWordChar(text.charCodeAt(p))) {
          p++
          if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
            budget.ops = 0
            await yieldToEventLoop()
          }
        }
        if (p - bodyStart >= 20) return p
        return -1
      }
      // glpat-[A-Za-z0-9_-]{16,}\b
      if (startsWithExact(text, pos, 'glpat-')) {
        const bodyStart = pos + 6
        const run = await this.getB64RunAsync(bodyStart, pos, budget)
        const end = run.lastWord + 1
        if (end - bodyStart >= 16) return end
      }
      return -1
    }

    if (first === 120) {
      // xox[baprs]-[A-Za-z0-9-]{10,}\b
      if (pos + 5 <= len
        && text.charCodeAt(pos + 1) === 111
        && text.charCodeAt(pos + 2) === 120
        && text.charCodeAt(pos + 4) === 45) {
        const kind = text.charCodeAt(pos + 3)
        if (kind === 98 || kind === 97 || kind === 112 || kind === 114 || kind === 115) {
          const bodyStart = pos + 5
          const run = await this.getXoxRunAsync(bodyStart, budget)
          if (run.lastBoundaryEnd - bodyStart >= 10) return run.lastBoundaryEnd
        }
      }
      return -1
    }

    if (first === 65) {
      return this.matchAt(pos)
    }

    if (first === 121) {
      // ya29\.[0-9A-Za-z_-]{20,}\b
      if (startsWithExact(text, pos, 'ya29.')) {
        const bodyStart = pos + 5
        const run = await this.getB64RunAsync(bodyStart, pos, budget)
        const end = run.lastWord + 1
        if (end - bodyStart >= 20) return end
      }
      return -1
    }

    if (first === 110) {
      // npm_[A-Za-z0-9]{20,}\b
      if (startsWithExact(text, pos, 'npm_')) {
        const bodyStart = pos + 4
        let p = bodyStart
        while (p < len && isAlnum(text.charCodeAt(p))) {
          p++
          if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
            budget.ops = 0
            await yieldToEventLoop()
          }
        }
        if (p - bodyStart >= 20 && (p === len || !isWordChar(text.charCodeAt(p)))) {
          return p
        }
      }
      return -1
    }

    if (first === 101) {
      // eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b
      if (startsWithExact(text, pos, 'eyJ')) {
        const r1 = await this.getB64RunAsync(pos, pos, budget)
        if (r1.end - (pos + 3) < 10 || r1.end >= len || text.charCodeAt(r1.end) !== 46) {
          return -1
        }
        const r2Start = r1.end + 1
        const r2 = await this.getB64RunAsync(r2Start, pos, budget)
        if (r2.end - r2Start < 10 || r2.end >= len || text.charCodeAt(r2.end) !== 46) {
          return -1
        }
        const r3Start = r2.end + 1
        const r3 = await this.getB64RunAsync(r3Start, pos, budget)
        const end = r3.lastWord + 1
        if (end - r3Start >= 5) return end
      }
      return -1
    }

    return -1
  }
}

function isTokenPrefixStartChar(code: number): boolean {
  return code === 115 // s
    || code === 103 // g
    || code === 120 // x
    || code === 65 // A
    || code === 121 // y
    || code === 110 // n
    || code === 101 // e
}

function redactDiagnosticTokenPrefixes(text: string): string {
  const len = text.length
  const scanner = new TokenPrefixScanner(text)
  let parts: string[] | undefined
  let last = 0
  let pos = 0

  while (pos < len) {
    const code = text.charCodeAt(pos)
    if (isTokenPrefixStartChar(code) && (pos === 0 || !isWordChar(text.charCodeAt(pos - 1)))) {
      const end = scanner.matchAt(pos)
      if (end !== -1) {
        parts ??= []
        parts.push(text.slice(last, pos), REDACTED)
        last = end
        pos = end
        continue
      }
    }
    pos++
  }

  if (!parts) return text
  parts.push(text.slice(last))
  return parts.join('')
}

async function redactDiagnosticTokenPrefixesAsync(
  text: string,
  budget: AsyncScanBudget,
): Promise<string> {
  const len = text.length
  const scanner = new TokenPrefixScanner(text)
  let builder: AsyncStringBuilder | undefined
  let last = 0
  let pos = 0

  while (pos < len) {
    const code = text.charCodeAt(pos)
    if (isTokenPrefixStartChar(code) && (pos === 0 || !isWordChar(text.charCodeAt(pos - 1)))) {
      const end = await scanner.matchAtAsync(pos, budget)
      if (end !== -1) {
        builder ??= new AsyncStringBuilder()
        if (pos > last) {
          await builder.push(text.slice(last, pos), budget)
        }
        await builder.push(REDACTED, budget)
        last = end
        pos = end
        continue
      }
    }
    pos++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }

  if (!builder) return text
  if (last < len) {
    await builder.push(text.slice(last), budget)
  }
  return builder.finish(budget)
}

function isJsonWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13
}

function hexDigitValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48
  if (code >= 65 && code <= 70) return code - 55
  if (code >= 97 && code <= 102) return code - 87
  return -1
}

function isWhitespaceCode(code: number): boolean {
  if (code === 32 || (code >= 9 && code <= 13)) return true
  if (code < 128) return false
  return /\s/.test(String.fromCharCode(code))
}

interface JsonStringScan {
  end: number
  hasEscape: boolean
  couldBeJsonContainer: boolean
}

async function skipJsonWhitespaceAsync(
  text: string,
  pos: number,
  limit: number,
  budget: AsyncScanBudget,
): Promise<number> {
  let p = pos
  while (p < limit && isJsonWhitespaceCode(text.charCodeAt(p))) {
    p++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  return p
}

async function scanJsonStringAsync(
  text: string,
  pos: number,
  limit: number,
  budget: AsyncScanBudget,
): Promise<JsonStringScan | undefined> {
  if (pos >= limit || text.charCodeAt(pos) !== 34) return undefined
  let p = pos + 1
  let hasEscape = false
  let firstNonWs = -1
  let lastNonWs = -1

  while (p < limit) {
    const code = text.charCodeAt(p)
    if (code === 34) {
      const couldBeJsonContainer = (firstNonWs === 123 && lastNonWs === 125)
        || (firstNonWs === 91 && lastNonWs === 93)
      return { end: p + 1, hasEscape, couldBeJsonContainer }
    }
    if (code < 0x20) return undefined
    if (code === 92) {
      hasEscape = true
      p++
      if (p >= limit) return undefined
      const esc = text.charCodeAt(p)
      let decoded = -1
      if (esc === 34 || esc === 92 || esc === 47) {
        decoded = esc
        p++
      } else if (esc === 98) {
        decoded = 8
        p++
      } else if (esc === 102) {
        decoded = 12
        p++
      } else if (esc === 110) {
        decoded = 10
        p++
      } else if (esc === 114) {
        decoded = 13
        p++
      } else if (esc === 116) {
        decoded = 9
        p++
      } else if (esc === 117) {
        if (p + 4 >= limit) return undefined
        const h1 = hexDigitValue(text.charCodeAt(p + 1))
        const h2 = hexDigitValue(text.charCodeAt(p + 2))
        const h3 = hexDigitValue(text.charCodeAt(p + 3))
        const h4 = hexDigitValue(text.charCodeAt(p + 4))
        if (h1 < 0 || h2 < 0 || h3 < 0 || h4 < 0) return undefined
        decoded = (h1 << 12) | (h2 << 8) | (h3 << 4) | h4
        p += 5
      } else {
        return undefined
      }
      if (!isWhitespaceCode(decoded)) {
        if (firstNonWs === -1) firstNonWs = decoded
        lastNonWs = decoded
      }
    } else {
      if (!isWhitespaceCode(code)) {
        if (firstNonWs === -1) firstNonWs = code
        lastNonWs = code
      }
      p++
    }
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  return undefined
}

async function unescapeJsonStringAsync(
  text: string,
  contentStart: number,
  contentEnd: number,
  hasEscape: boolean,
  budget: AsyncScanBudget,
): Promise<string> {
  if (!hasEscape) return text.slice(contentStart, contentEnd)
  const contentLen = contentEnd - contentStart
  if (contentLen <= 4096) {
    budget.ops += Math.max(16, contentLen)
    if (budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
    return JSON.parse(text.slice(contentStart - 1, contentEnd + 1)) as string
  }

  const builder = new AsyncStringBuilder()
  let segStart = contentStart
  let p = contentStart
  while (p < contentEnd) {
    if (text.charCodeAt(p) === 92) {
      if (p > segStart) await builder.push(text.slice(segStart, p), budget)
      const esc = text.charCodeAt(p + 1)
      if (esc === 34) { await builder.push('"', budget); p += 2 }
      else if (esc === 92) { await builder.push('\\', budget); p += 2 }
      else if (esc === 47) { await builder.push('/', budget); p += 2 }
      else if (esc === 98) { await builder.push('\b', budget); p += 2 }
      else if (esc === 102) { await builder.push('\f', budget); p += 2 }
      else if (esc === 110) { await builder.push('\n', budget); p += 2 }
      else if (esc === 114) { await builder.push('\r', budget); p += 2 }
      else if (esc === 116) { await builder.push('\t', budget); p += 2 }
      else {
        const h1 = hexDigitValue(text.charCodeAt(p + 2))
        const h2 = hexDigitValue(text.charCodeAt(p + 3))
        const h3 = hexDigitValue(text.charCodeAt(p + 4))
        const h4 = hexDigitValue(text.charCodeAt(p + 5))
        await builder.push(String.fromCharCode((h1 << 12) | (h2 << 8) | (h3 << 4) | h4), budget)
        p += 6
      }
      segStart = p
    } else {
      p++
    }
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  if (segStart < contentEnd) await builder.push(text.slice(segStart, contentEnd), budget)
  return builder.finish(budget)
}

async function escapeJsonStringAsync(
  value: string,
  budget: AsyncScanBudget,
): Promise<string> {
  if (value.length <= 4096) {
    budget.ops += Math.max(16, value.length)
    if (budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
    return JSON.stringify(value)
  }

  const builder = new AsyncStringBuilder()
  await builder.push('"', budget)
  let segStart = 0
  const len = value.length
  for (let p = 0; p < len; p++) {
    const code = value.charCodeAt(p)
    let escaped: string | undefined
    if (code === 34) escaped = '\\"'
    else if (code === 92) escaped = '\\\\'
    else if (code === 8) escaped = '\\b'
    else if (code === 12) escaped = '\\f'
    else if (code === 10) escaped = '\\n'
    else if (code === 13) escaped = '\\r'
    else if (code === 9) escaped = '\\t'
    else if (code < 0x20) escaped = `\\u${code.toString(16).padStart(4, '0')}`
    else if (code >= 0xd800 && code <= 0xdfff) {
      const isHigh = code <= 0xdbff
      const nextCode = p + 1 < len ? value.charCodeAt(p + 1) : 0
      if (isHigh && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        p++
      } else {
        escaped = `\\u${code.toString(16).padStart(4, '0')}`
      }
    }
    if (escaped !== undefined) {
      if (p > segStart) await builder.push(value.slice(segStart, p), budget)
      await builder.push(escaped, budget)
      segStart = p + 1
    }
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  if (segStart < len) await builder.push(value.slice(segStart), budget)
  await builder.push('"', budget)
  return builder.finish(budget)
}

async function scanJsonNumberAsync(
  text: string,
  pos: number,
  limit: number,
  budget: AsyncScanBudget,
): Promise<number> {
  let p = pos
  if (p < limit && text.charCodeAt(p) === 45) p++
  if (p >= limit) return -1
  const firstDigit = text.charCodeAt(p)
  if (firstDigit === 48) {
    p++
  } else if (firstDigit >= 49 && firstDigit <= 57) {
    p++
    while (p < limit) {
      const c = text.charCodeAt(p)
      if (c < 48 || c > 57) break
      p++
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }
  } else {
    return -1
  }
  if (p < limit && text.charCodeAt(p) === 46) {
    p++
    const fracStart = p
    while (p < limit) {
      const c = text.charCodeAt(p)
      if (c < 48 || c > 57) break
      p++
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }
    if (p === fracStart) return -1
  }
  if (p < limit) {
    const e = text.charCodeAt(p)
    if (e === 101 || e === 69) {
      p++
      if (p < limit && (text.charCodeAt(p) === 43 || text.charCodeAt(p) === 45)) p++
      const expStart = p
      while (p < limit) {
        const c = text.charCodeAt(p)
        if (c < 48 || c > 57) break
        p++
        if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
          budget.ops = 0
          await yieldToEventLoop()
        }
      }
      if (p === expStart) return -1
    }
  }
  return p
}

interface TextReplacement {
  from: number
  to: number
  text: string
}

/**
 * Cooperatively validate and redact a JSON container string (`{...}` or `[...]`)
 * without synchronous `JSON.parse` / `JSON.stringify` of multi-megabyte lines.
 * Returns the rewritten string if at least one sensitive key or nested JSON
 * string was redacted, or `undefined` if the input is invalid JSON or unchanged.
 */
async function redactJsonContainerRangeAsync(
  text: string,
  start: number,
  end: number,
  preservePrefixFrom: number,
  budget: AsyncScanBudget,
  depth: number,
): Promise<string | undefined> {
  const stack: Array<'object' | 'array'> = []
  const replacements: TextReplacement[] = []
  let p = start
  let mode: 'value' | 'afterValue' = 'value'
  let pendingSensitiveValue = false
  let suppressDepth = 0
  let redactStart = -1
  let redactStackDepth = -1

  const readObjectPropertyKey = async (): Promise<{ sensitive: boolean } | undefined> => {
    p = await skipJsonWhitespaceAsync(text, p, end, budget)
    const keyStart = p
    const keyScan = await scanJsonStringAsync(text, keyStart, end, budget)
    if (!keyScan) return undefined
    p = keyScan.end

    let sensitive = false
    if (suppressDepth === 0) {
      if (!keyScan.hasEscape && !keyScan.couldBeJsonContainer) {
        sensitive = await isSensitiveKeyAsync(text, keyStart + 1, keyScan.end - 1, budget)
      } else {
        const decodedKey = await unescapeJsonStringAsync(
          text,
          keyStart + 1,
          keyScan.end - 1,
          keyScan.hasEscape,
          budget,
        )
        sensitive = await isSensitiveKeyAsync(decodedKey, 0, decodedKey.length, budget)

        let replacedKey = false
        if (keyScan.couldBeJsonContainer) {
          if (depth >= MAX_NESTED_JSON_REDACTION_DEPTH) {
            replacements.push({ from: keyStart, to: keyScan.end, text: REDACTED_JSON_LITERAL })
            replacedKey = true
          } else {
            const innerBounds = await findJsonContainerBoundsAsync(decodedKey, budget)
            if (innerBounds) {
              const innerRedacted = await redactJsonContainerRangeAsync(
                decodedKey,
                innerBounds.start,
                innerBounds.end,
                innerBounds.start,
                budget,
                depth + 1,
              )
              if (innerRedacted !== undefined) {
                const reEscapedKey = await escapeJsonStringAsync(innerRedacted, budget)
                replacements.push({ from: keyStart, to: keyScan.end, text: reEscapedKey })
                replacedKey = true
              }
            }
          }
        }
        if (!replacedKey) {
          const redactedKey = await redactDiagnosticPlainTextAsync(decodedKey, budget)
          if (redactedKey !== decodedKey) {
            const reEscapedKey = await escapeJsonStringAsync(redactedKey, budget)
            replacements.push({ from: keyStart, to: keyScan.end, text: reEscapedKey })
          }
        }
      }
    }

    p = await skipJsonWhitespaceAsync(text, p, end, budget)
    if (p >= end || text.charCodeAt(p) !== 58) return undefined
    p++
    return { sensitive }
  }

  while (true) {
    if ((budget.ops += 16) >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }

    if (mode === 'value') {
      p = await skipJsonWhitespaceAsync(text, p, end, budget)
      if (p >= end) return undefined
      const valStart = p
      if (pendingSensitiveValue) {
        pendingSensitiveValue = false
        suppressDepth = 1
        redactStart = valStart
        redactStackDepth = stack.length
      }

      const code = text.charCodeAt(p)
      if (code === 123) {
        p++
        p = await skipJsonWhitespaceAsync(text, p, end, budget)
        if (p < end && text.charCodeAt(p) === 125) {
          p++
          mode = 'afterValue'
        } else {
          stack.push('object')
          const prop = await readObjectPropertyKey()
          if (!prop) return undefined
          if (suppressDepth === 0 && prop.sensitive) {
            pendingSensitiveValue = true
          }
          mode = 'value'
        }
      } else if (code === 91) {
        p++
        p = await skipJsonWhitespaceAsync(text, p, end, budget)
        if (p < end && text.charCodeAt(p) === 93) {
          p++
          mode = 'afterValue'
        } else {
          stack.push('array')
          mode = 'value'
        }
      } else if (code === 34) {
        const strScan = await scanJsonStringAsync(text, p, end, budget)
        if (!strScan) return undefined
        p = strScan.end
        if (suppressDepth === 0) {
          let decoded: string | undefined
          let replaced = false
          if (strScan.couldBeJsonContainer) {
            if (depth >= MAX_NESTED_JSON_REDACTION_DEPTH) {
              replacements.push({ from: valStart, to: strScan.end, text: REDACTED_JSON_LITERAL })
              replaced = true
            } else {
              decoded = await unescapeJsonStringAsync(
                text,
                valStart + 1,
                strScan.end - 1,
                strScan.hasEscape,
                budget,
              )
              const innerBounds = await findJsonContainerBoundsAsync(decoded, budget)
              if (innerBounds) {
                const innerRedacted = await redactJsonContainerRangeAsync(
                  decoded,
                  innerBounds.start,
                  innerBounds.end,
                  innerBounds.start,
                  budget,
                  depth + 1,
                )
                if (innerRedacted !== undefined) {
                  const reEscaped = await escapeJsonStringAsync(innerRedacted, budget)
                  replacements.push({ from: valStart, to: strScan.end, text: reEscaped })
                  replaced = true
                }
              }
            }
          }
          if (!replaced && strScan.hasEscape) {
            decoded ??= await unescapeJsonStringAsync(
              text,
              valStart + 1,
              strScan.end - 1,
              true,
              budget,
            )
            const redactedDecoded = await redactDiagnosticPlainTextAsync(decoded, budget)
            if (redactedDecoded !== decoded) {
              const reEscaped = await escapeJsonStringAsync(redactedDecoded, budget)
              replacements.push({ from: valStart, to: strScan.end, text: reEscaped })
            }
          }
        }
        mode = 'afterValue'
      } else if (code === 116) {
        if (p + 4 > end || !startsWithExact(text, p, 'true')) return undefined
        p += 4
        mode = 'afterValue'
      } else if (code === 102) {
        if (p + 5 > end || !startsWithExact(text, p, 'false')) return undefined
        p += 5
        mode = 'afterValue'
      } else if (code === 110) {
        if (p + 4 > end || !startsWithExact(text, p, 'null')) return undefined
        p += 4
        mode = 'afterValue'
      } else if (code === 45 || (code >= 48 && code <= 57)) {
        const nextPos = await scanJsonNumberAsync(text, p, end, budget)
        if (nextPos === -1) return undefined
        p = nextPos
        mode = 'afterValue'
      } else {
        return undefined
      }
      continue
    }

    // mode === 'afterValue'
    if (suppressDepth > 0 && stack.length === redactStackDepth) {
      if (p - redactStart !== REDACTED_JSON_LITERAL.length
        || !startsWithExact(text, redactStart, REDACTED_JSON_LITERAL)) {
        replacements.push({ from: redactStart, to: p, text: REDACTED_JSON_LITERAL })
      }
      suppressDepth = 0
      redactStart = -1
      redactStackDepth = -1
    }

    p = await skipJsonWhitespaceAsync(text, p, end, budget)
    if (stack.length === 0) {
      break
    }

    const top = stack[stack.length - 1]!
    if (p >= end) return undefined
    const delim = text.charCodeAt(p)
    if (top === 'array') {
      if (delim === 44) {
        p++
        mode = 'value'
      } else if (delim === 93) {
        p++
        stack.pop()
      } else {
        return undefined
      }
    } else {
      if (delim === 44) {
        p++
        const prop = await readObjectPropertyKey()
        if (!prop) return undefined
        if (suppressDepth === 0 && prop.sensitive) {
          pendingSensitiveValue = true
        }
        mode = 'value'
      } else if (delim === 125) {
        p++
        stack.pop()
      } else {
        return undefined
      }
    }
  }

  if (p !== end || replacements.length === 0) return undefined

  const builder = new AsyncStringBuilder()
  let last = preservePrefixFrom
  let stitched = 0
  for (let i = 0; i < replacements.length; i++) {
    const rep = replacements[i]!
    if (rep.from > last) {
      await builder.push(text.slice(last, rep.from), budget)
    }
    await builder.push(rep.text, budget)
    last = rep.to
    if (++stitched >= ASYNC_KV_YIELD_INTERVAL) {
      stitched = 0
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  if (last < end) {
    await builder.push(text.slice(last, end), budget)
  }
  return builder.finish(budget)
}

async function redactDiagnosticJsonLineAsync(
  line: string,
  budget: AsyncScanBudget,
): Promise<string> {
  const bounds = await findJsonContainerBoundsAsync(line, budget)
  if (!bounds) return line
  const redacted = await redactJsonContainerRangeAsync(
    line,
    bounds.start,
    bounds.end,
    0,
    budget,
    0,
  )
  return redacted ?? line
}

/**
 * Redact credentials from free-form diagnostic text (child stderr, error
 * messages, retained log tails). Unlike `redactJsonString`, which is a no-op
 * unless the whole string is a single JSON container, this scrubs:
 *   1. JSON / JSONL lines by sensitive key (reusing the existing sensitive-key
 *      rule, including its token-usage exclusions);
 *   2. `Authorization` / `Proxy-Authorization` headers with any auth scheme
 *      (and bare `Bearer|Basic` tokens), plus `Cookie` / `Set-Cookie` headers;
 *   3. URI authority userinfo credentials (`<scheme>://<userinfo>@<host>`);
 *   4. plain `key=value` / `key: value` pairs, including quoted values;
 *   5. conservatively recognized credential token prefixes.
 * Callers must run this before any truncation. It does not promise to detect
 * arbitrary or unlabeled secrets.
 */
export function redactDiagnosticText(text: string): string {
  if (!text) return text
  return text.split('\n').map(redactDiagnosticLine).join('\n')
}

function redactDiagnosticPlainText(text: string): string {
  let result = redactDiagnosticAuthorization(text)
  result = redactDiagnosticCookieHeaders(result)
  result = redactDiagnosticBearerBasic(result)
  result = redactDiagnosticUrlUserinfo(result)
  result = redactDiagnosticKeyValues(result)
  result = redactDiagnosticTokenPrefixes(result)
  return result
}

async function redactDiagnosticPlainTextAsync(
  text: string,
  budget: AsyncScanBudget,
): Promise<string> {
  if (!text) return text
  if (text.length <= ASYNC_LINE_REDACTION_THRESHOLD) {
    budget.ops += Math.max(16, text.length)
    if (budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
    return redactDiagnosticPlainText(text)
  }

  let result = await redactDiagnosticAuthorizationAsync(text, budget)
  await yieldToEventLoop()
  budget.ops = 0

  result = await redactDiagnosticCookieHeadersAsync(result, budget)
  await yieldToEventLoop()
  budget.ops = 0

  result = await redactDiagnosticBearerBasicAsync(result, budget)
  await yieldToEventLoop()
  budget.ops = 0

  result = await redactDiagnosticUrlUserinfoAsync(result, budget)
  await yieldToEventLoop()
  budget.ops = 0

  result = await redactDiagnosticKeyValuesAsync(result, budget)
  await yieldToEventLoop()
  budget.ops = 0

  return redactDiagnosticTokenPrefixesAsync(result, budget)
}

function redactDiagnosticJsonStringValue(value: string, depth: number): string {
  if (looksLikeJsonContainer(value)) {
    if (depth >= MAX_NESTED_JSON_REDACTION_DEPTH) {
      return REDACTED
    }
    const nested = redactDiagnosticJsonContainerString(value, depth + 1)
    if (nested !== value) return nested
  }
  return redactDiagnosticPlainText(value)
}

function redactDiagnosticJsonValue(value: unknown, depth: number): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactDiagnosticJsonValue(item, depth))
  }

  if (typeof value === 'string') {
    return redactDiagnosticJsonStringValue(value, depth)
  }

  if (!isRecord(value)) {
    return value
  }

  const redacted = Object.create(null) as Record<string, unknown>
  for (const [key, item] of Object.entries(value)) {
    const redactedKey = redactDiagnosticJsonStringValue(key, depth)
    redacted[redactedKey] = isSensitiveKey(key) ? REDACTED : redactDiagnosticJsonValue(item, depth)
  }
  return redacted
}

function redactDiagnosticJsonContainerString(value: string, depth: number): string {
  if (!looksLikeJsonContainer(value)) return value

  try {
    const parsed = JSON.parse(value) as unknown
    const original = JSON.stringify(parsed)
    const redacted = JSON.stringify(redactDiagnosticJsonValue(parsed, depth))
    if (redacted === undefined) return value
    return redacted === original ? value : redacted
  } catch {
    return value
  }
}

function redactDiagnosticJsonLine(line: string): string {
  if (!looksLikeJsonContainer(line)) return line
  const trimmed = line.trim()
  const redacted = redactDiagnosticJsonContainerString(trimmed, 0)
  if (redacted === trimmed) return line
  return `${line.slice(0, line.indexOf(trimmed))}${redacted}`
}

function redactDiagnosticLine(line: string): string {
  const result = redactDiagnosticJsonLine(line)
  return redactDiagnosticPlainText(result)
}

/**
 * Redact a single diagnostic line cooperatively without blocking the event loop
 * when the line is very long (up to the 20 MiB pipeline log cap). Short lines
 * take the synchronous fast path directly.
 */
export async function redactDiagnosticLineAsync(line: string): Promise<string> {
  if (!line || line.length <= ASYNC_LINE_REDACTION_THRESHOLD) {
    return redactDiagnosticLine(line)
  }

  const budget: AsyncScanBudget = { ops: 0 }
  const result = await redactDiagnosticJsonLineAsync(line, budget)
  await yieldToEventLoop()
  budget.ops = 0

  return redactDiagnosticPlainTextAsync(result, budget)
}

function findClosingQuote(text: string, quoteChar: '"' | "'", start: number): number {
  const len = text.length
  let searchFrom = start
  while (searchFrom < len) {
    const idx = text.indexOf(quoteChar, searchFrom)
    if (idx === -1) return -1
    let backslashes = 0
    for (let p = idx - 1; p >= start && text.charCodeAt(p) === 92; p--) {
      backslashes++
    }
    if ((backslashes & 1) === 0) return idx
    searchFrom = idx + 1
  }
  return -1
}

async function findClosingQuoteAsync(
  text: string,
  quoteChar: '"' | "'",
  start: number,
  budget: AsyncScanBudget,
): Promise<number> {
  const len = text.length
  let searchFrom = start
  while (searchFrom < len) {
    const idx = text.indexOf(quoteChar, searchFrom)
    if (idx === -1) {
      budget.ops += len - searchFrom
      if (budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
      return -1
    }
    const span = idx - searchFrom + 1
    let backslashes = 0
    for (let p = idx - 1; p >= start && text.charCodeAt(p) === 92; p--) {
      backslashes++
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }
    if ((backslashes & 1) === 0) {
      budget.ops += span
      if (budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
      return idx
    }
    searchFrom = idx + 1
    budget.ops += Math.max(16, span)
    if (budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  return -1
}

interface KeyValueStep {
  nextCursor: number
  replaceFrom?: number
  replaceTo?: number
}

function isSensitiveDiagnosticKey(key: string, text: string, valStart: number): boolean {
  // Match the short password alias exactly, not as a substring of other keys.
  if (/^pwd$/i.test(key)) return true
  // Scan unquoted connection fields individually instead of masking the first
  // public field as the wrapper's value. Quoted and opaque values stay masked.
  if (/^(?:connection_string|conn_str)$/i.test(key)
    && (startsWithAsciiCaseInsensitive(text, valStart, 'server=')
      || startsWithAsciiCaseInsensitive(text, valStart, 'uid='))) return false
  return isSensitiveKey(key)
}

function inspectKeyValueAtSeparator(
  text: string,
  sepPos: number,
  cursor: number,
  quoteBounds: { noDoubleAfter: number; noSingleAfter: number },
): KeyValueStep {
  const len = text.length
  let keyEnd = sepPos
  while (keyEnd > cursor && isWhitespace(text, keyEnd - 1)) {
    keyEnd--
  }
  if (keyEnd <= cursor) {
    return { nextCursor: sepPos + 1 }
  }

  let bareKey: string | undefined
  const lastKeyCode = text.charCodeAt(keyEnd - 1)
  if (lastKeyCode === 34 || lastKeyCode === 39) {
    let i = keyEnd - 2
    while (i >= cursor && isKeyChar(text.charCodeAt(i))) {
      i--
    }
    if (i < keyEnd - 2 && i >= cursor && text.charCodeAt(i) === lastKeyCode) {
      bareKey = text.slice(i + 1, keyEnd - 1)
    }
  } else if (isKeyChar(lastKeyCode)) {
    let i = keyEnd - 1
    while (i > cursor && isKeyChar(text.charCodeAt(i - 1))) {
      i--
    }
    bareKey = text.slice(i, keyEnd)
  }

  if (bareKey === undefined) {
    return { nextCursor: sepPos + 1 }
  }

  let valStart = sepPos + 1
  while (valStart < len && isWhitespace(text, valStart)) {
    valStart++
  }

  // A sensitive key with no value token (dangling `key=` / `key:`) is
  // advanced past exactly like a non-sensitive skip: substituting
  // [REDACTED] here would consume the bare label, so value bytes arriving in
  // a later chunk could no longer associate with it.
  if (valStart >= len || !isSensitiveDiagnosticKey(bareKey, text, valStart)) {
    return { nextCursor: valStart }
  }

  if (startsWithExact(text, valStart, REDACTED)) {
    let afterRedacted = valStart + REDACTED.length
    while (afterRedacted < len
      && (text.charCodeAt(afterRedacted) === 34
        || text.charCodeAt(afterRedacted) === 39
        || text.charCodeAt(afterRedacted) === 96)) {
      afterRedacted++
    }
    if (afterRedacted === len
      || isUnquotedValueDelimiter(text, afterRedacted)
      || text.charCodeAt(afterRedacted) === 41
      || text.charCodeAt(afterRedacted) === 93
      || (text.charCodeAt(afterRedacted) === 92
        && afterRedacted + 1 < len
        && (text.charCodeAt(afterRedacted + 1) === 110
          || text.charCodeAt(afterRedacted + 1) === 114))) {
      return { nextCursor: afterRedacted }
    }
  }

  const valCode = text.charCodeAt(valStart)
  let valEnd = valStart
  if (valCode === 34 || valCode === 39) {
    const isDouble = valCode === 34
    const limitBound = isDouble ? quoteBounds.noDoubleAfter : quoteBounds.noSingleAfter
    let closeIdx = -1
    if (valStart + 1 < limitBound) {
      closeIdx = findClosingQuote(text, isDouble ? '"' : "'", valStart + 1)
      if (closeIdx === -1) {
        if (isDouble) {
          quoteBounds.noDoubleAfter = valStart + 1
        } else {
          quoteBounds.noSingleAfter = valStart + 1
        }
      }
    }
    if (closeIdx !== -1) {
      valEnd = closeIdx + 1
    } else {
      while (valEnd < len && !isUnquotedValueDelimiter(text, valEnd)) {
        valEnd++
      }
    }
  } else if (!isUnquotedValueDelimiter(text, valStart)) {
    while (valEnd < len && !isUnquotedValueDelimiter(text, valEnd)) {
      valEnd++
    }
  } else {
    return { nextCursor: valStart }
  }

  return {
    nextCursor: valEnd,
    replaceFrom: valStart,
    replaceTo: valEnd,
  }
}

/**
 * Redact every sensitive `key=value` / `key: value` pair, quoted or not, in
 * strictly linear time by anchoring on `:` / `=` separators rather than an
 * unanchored key regex. A non-sensitive key only advances past its own name
 * and separator, so a sensitive pair nested inside another value
 * (`error: api_key=…`) is still inspected instead of being swallowed.
 */
function redactDiagnosticKeyValues(text: string): string {
  let cursor = 0
  let nextColon = text.indexOf(':', 0)
  let nextEq = text.indexOf('=', 0)
  if (nextColon === -1 && nextEq === -1) return text

  const quoteBounds = { noDoubleAfter: Infinity, noSingleAfter: Infinity }
  const parts: string[] = []
  let last = 0

  while (nextColon !== -1 || nextEq !== -1) {
    if (nextColon !== -1 && nextColon < cursor) nextColon = text.indexOf(':', cursor)
    if (nextEq !== -1 && nextEq < cursor) nextEq = text.indexOf('=', cursor)
    if (nextColon === -1 && nextEq === -1) break
    const sepPos = nextColon === -1
      ? nextEq
      : nextEq === -1
        ? nextColon
        : nextColon < nextEq
          ? nextColon
          : nextEq

    const step = inspectKeyValueAtSeparator(text, sepPos, cursor, quoteBounds)
    if (step.replaceFrom !== undefined && step.replaceTo !== undefined) {
      parts.push(text.slice(last, step.replaceFrom), REDACTED)
      last = step.replaceTo
    }
    cursor = step.nextCursor
  }

  if (last === 0) return text
  parts.push(text.slice(last))
  return parts.join('')
}

async function inspectKeyValueAtSeparatorAsync(
  text: string,
  sepPos: number,
  cursor: number,
  quoteBounds: { noDoubleAfter: number; noSingleAfter: number },
  budget: AsyncScanBudget,
): Promise<KeyValueStep> {
  const len = text.length
  let keyEnd = sepPos
  while (keyEnd > cursor && isWhitespace(text, keyEnd - 1)) {
    keyEnd--
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }
  if (keyEnd <= cursor) {
    return { nextCursor: sepPos + 1 }
  }

  let keyStart = -1
  let keyStop = -1
  const lastKeyCode = text.charCodeAt(keyEnd - 1)
  if (lastKeyCode === 34 || lastKeyCode === 39) {
    let i = keyEnd - 2
    while (i >= cursor && isKeyChar(text.charCodeAt(i))) {
      i--
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }
    if (i < keyEnd - 2 && i >= cursor && text.charCodeAt(i) === lastKeyCode) {
      keyStart = i + 1
      keyStop = keyEnd - 1
    }
  } else if (isKeyChar(lastKeyCode)) {
    let i = keyEnd - 1
    while (i > cursor && isKeyChar(text.charCodeAt(i - 1))) {
      i--
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }
    keyStart = i
    keyStop = keyEnd
  }

  if (keyStart === -1) {
    return { nextCursor: sepPos + 1 }
  }

  let valStart = sepPos + 1
  while (valStart < len && isWhitespace(text, valStart)) {
    valStart++
    if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
      budget.ops = 0
      await yieldToEventLoop()
    }
  }

  const sensitive = valStart < len
    ? await isSensitiveKeyAsync(text, keyStart, keyStop, budget, valStart)
    : false

  if (!sensitive || valStart >= len) {
    return { nextCursor: valStart }
  }

  if (startsWithExact(text, valStart, REDACTED)) {
    let afterRedacted = valStart + REDACTED.length
    while (afterRedacted < len
      && (text.charCodeAt(afterRedacted) === 34
        || text.charCodeAt(afterRedacted) === 39
        || text.charCodeAt(afterRedacted) === 96)) {
      afterRedacted++
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }
    if (afterRedacted === len
      || isUnquotedValueDelimiter(text, afterRedacted)
      || text.charCodeAt(afterRedacted) === 41
      || text.charCodeAt(afterRedacted) === 93
      || (text.charCodeAt(afterRedacted) === 92
        && afterRedacted + 1 < len
        && (text.charCodeAt(afterRedacted + 1) === 110
          || text.charCodeAt(afterRedacted + 1) === 114))) {
      return { nextCursor: afterRedacted }
    }
  }

  const valCode = text.charCodeAt(valStart)
  let valEnd = valStart
  if (valCode === 34 || valCode === 39) {
    const isDouble = valCode === 34
    const limitBound = isDouble ? quoteBounds.noDoubleAfter : quoteBounds.noSingleAfter
    let closeIdx = -1
    if (valStart + 1 < limitBound) {
      closeIdx = await findClosingQuoteAsync(text, isDouble ? '"' : "'", valStart + 1, budget)
      if (closeIdx === -1) {
        if (isDouble) {
          quoteBounds.noDoubleAfter = valStart + 1
        } else {
          quoteBounds.noSingleAfter = valStart + 1
        }
      }
    }
    if (closeIdx !== -1) {
      valEnd = closeIdx + 1
    } else {
      while (valEnd < len && !isUnquotedValueDelimiter(text, valEnd)) {
        valEnd++
        if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
          budget.ops = 0
          await yieldToEventLoop()
        }
      }
    }
  } else if (!isUnquotedValueDelimiter(text, valStart)) {
    while (valEnd < len && !isUnquotedValueDelimiter(text, valEnd)) {
      valEnd++
      if (++budget.ops >= ASYNC_SCAN_YIELD_CHARS) {
        budget.ops = 0
        await yieldToEventLoop()
      }
    }
  } else {
    return { nextCursor: valStart }
  }

  return {
    nextCursor: valEnd,
    replaceFrom: valStart,
    replaceTo: valEnd,
  }
}

async function redactDiagnosticKeyValuesAsync(
  text: string,
  budget: AsyncScanBudget,
): Promise<string> {
  let cursor = 0
  let nextColon = text.indexOf(':', 0)
  let nextEq = text.indexOf('=', 0)
  if (nextColon === -1 && nextEq === -1) return text

  const quoteBounds = { noDoubleAfter: Infinity, noSingleAfter: Infinity }
  let builder: AsyncStringBuilder | undefined
  let last = 0
  let stepsSinceYield = 0

  while (nextColon !== -1 || nextEq !== -1) {
    if (nextColon !== -1 && nextColon < cursor) nextColon = text.indexOf(':', cursor)
    if (nextEq !== -1 && nextEq < cursor) nextEq = text.indexOf('=', cursor)
    if (nextColon === -1 && nextEq === -1) break
    const sepPos = nextColon === -1
      ? nextEq
      : nextEq === -1
        ? nextColon
        : nextColon < nextEq
          ? nextColon
          : nextEq

    const step = await inspectKeyValueAtSeparatorAsync(text, sepPos, cursor, quoteBounds, budget)
    if (step.replaceFrom !== undefined && step.replaceTo !== undefined) {
      builder ??= new AsyncStringBuilder()
      if (step.replaceFrom > last) {
        await builder.push(text.slice(last, step.replaceFrom), budget)
      }
      await builder.push(REDACTED, budget)
      last = step.replaceTo
    }
    cursor = step.nextCursor
    stepsSinceYield++
    if (stepsSinceYield >= ASYNC_KV_YIELD_INTERVAL) {
      stepsSinceYield = 0
      budget.ops = 0
      await yieldToEventLoop()
    }
  }

  if (!builder) return text
  if (last < text.length) {
    await builder.push(text.slice(last), budget)
  }
  return builder.finish(budget)
}

export function redactForLog(record: unknown): unknown {
  if (Array.isArray(record)) {
    return redactJson(record)
  }

  if (!isRecord(record)) {
    return record
  }

  const redacted: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    redacted[key] = isSensitiveKey(key) ? REDACTED : redactJson(value)
  }

  return redacted
}

export function redactEvent(type: string, data: unknown): unknown {
  const redacted = redactJson(data)

  if (type !== 'tool_result' || !isRecord(redacted)) {
    return redacted
  }

  const outputTail = redacted.output_tail
  if (typeof outputTail !== 'string') {
    return redacted
  }

  return {
    ...redacted,
    output_tail: redactString(outputTail, TOOL_RESULT_OUTPUT_TAIL_MAX_LEN),
  }
}
