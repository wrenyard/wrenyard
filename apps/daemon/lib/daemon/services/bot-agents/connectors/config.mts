/**
 * Device-local connector configuration (`connectors.json`).
 *
 * Lives beside `config.json` with mode `0600` and never syncs with the
 * workspace. Credentials stay local to this file and the live adapter instance;
 * they are scrubbed from every diagnostic string before logging or status
 * reporting.
 */

import { BOT_ID_PATTERN } from '@wrenyard/protocol/agent'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { redactDiagnosticText } from '../../../execution/index.mts'
import type { ConnectorEntryConfig, ConnectorMember, LoadedConnectorEntry } from './types.mts'

const CONNECTOR_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/iu
const BOT_ID_RE = new RegExp(BOT_ID_PATTERN)
const ENTRY_KEYS = new Set(['id', 'platform', 'botId', 'members', 'credentials', 'enabled'])
/** Legacy keys are accepted on load and omitted on save. */
const RETIRED_KEYS = new Set(['access', 'visibleProjects'])
const FILE_KEYS = new Set(['version', 'connectors'])

export interface LoadConnectorsOptions {
  allowMock: boolean
}

export interface ConnectorsConfigLoad {
  signature: string
  entries: LoadedConnectorEntry[]
  errors: string[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Collect every non-trivial secret string inside a credentials object for scrubbing. */
export function collectSecretStrings(value: unknown, result: string[] = []): string[] {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length >= 3) result.push(trimmed)
    return result
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSecretStrings(item, result)
    return result
  }
  if (isPlainObject(value)) {
    for (const item of Object.values(value)) collectSecretStrings(item, result)
  }
  return result
}

/**
 * Produce a safe write-only hint for a configured credential value:
 * - trimmed length >= 12 characters: `••••` + last 4 characters
 * - shorter or non-string values: `已配置`
 */
export function maskCredentialHint(value: unknown): string {
  if (typeof value !== 'string') return '已配置'
  const chars = Array.from(value.trim())
  if (chars.length >= 12) return `••••${chars.slice(-4).join('')}`
  return '已配置'
}

/** Scrub credentials and known secret tokens from any diagnostic or status text. */
export function sanitizeConnectorText(text: string, secrets: readonly string[]): string {
  let cleaned = redactDiagnosticText(text)
  const variants = new Set<string>()
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 3) continue
    variants.add(secret)
    try {
      const encoded = encodeURIComponent(secret)
      if (encoded !== secret && encoded.length >= 3) variants.add(encoded)
    } catch {
      // Unpaired UTF-16 surrogates cause encodeURIComponent to throw URIError.
      // Keep the raw secret above and also scrub its UTF-8 well-formed / URL-encoded equivalents.
      const wellFormed = Buffer.from(secret, 'utf8').toString('utf8')
      if (wellFormed.length >= 3) {
        variants.add(wellFormed)
        try {
          const encodedWellFormed = encodeURIComponent(wellFormed)
          if (encodedWellFormed !== wellFormed && encodedWellFormed.length >= 3) {
            variants.add(encodedWellFormed)
          }
        } catch {
          // Ignore any encoding failure; the raw secret is still scrubbed.
        }
      }
    }
  }
  const ordered = [...variants].sort((left, right) => right.length - left.length)
  for (const secret of ordered) {
    cleaned = cleaned.split(secret).join('[REDACTED]')
  }
  return cleaned
}

function transportSignatureOf(entry: Pick<ConnectorEntryConfig, 'platform' | 'botId' | 'enabled' | 'credentials'>): string {
  return createHash('sha256')
    .update(JSON.stringify([entry.platform, entry.botId, entry.enabled, entry.credentials]))
    .digest('hex')
}

function parseMembers(raw: unknown): ConnectorMember[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('members must be an array')
  const members: ConnectorMember[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!isPlainObject(item)) throw new Error('each member must be an object with id and displayName')
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const displayName = typeof item.displayName === 'string' ? item.displayName.trim() : ''
    if (!id || /[\r\n\0]/.test(id)) throw new Error('member id must be a non-empty single-line string')
    if (!displayName || /[\r\n\0]/.test(displayName)) throw new Error(`member ${id} needs a non-empty single-line displayName`)
    if (seen.has(id)) throw new Error(`duplicate member id: ${id}`)
    seen.add(id)
    members.push({ id, displayName })
  }
  return members
}

function parseEntry(raw: unknown, index: number, seenIds: Set<string>, options: LoadConnectorsOptions): LoadedConnectorEntry {
  if (!isPlainObject(raw)) {
    return {
      id: `invalid-${index}`,
      platform: 'unknown',
      botId: '',
      members: [],
      credentials: {},
      enabled: false,
      error: `connector[${index}] must be a JSON object`,
      transportSignature: `invalid:${index}`,
    }
  }
  const credentials = isPlainObject(raw.credentials) ? raw.credentials : {}
  const secrets = collectSecretStrings(credentials)
  const rawId = typeof raw.id === 'string' ? raw.id.trim() : ''
  const rawPlatform = typeof raw.platform === 'string' ? raw.platform.trim() : ''
  const rawBotId = typeof raw.botId === 'string' ? raw.botId.trim() : ''
  const id = rawId || `invalid-${index}`
  const platform = rawPlatform || 'unknown'
  const botId = rawBotId
  const errors: string[] = []

  for (const key of Object.keys(raw)) {
    if (RETIRED_KEYS.has(key)) continue
    if (!ENTRY_KEYS.has(key)) errors.push(`unknown field: ${key}`)
  }
  if (!rawId || !CONNECTOR_ID_RE.test(rawId)) {
    errors.push('id must match ^[a-z0-9][a-z0-9_-]{0,63}$')
  } else if (seenIds.has(rawId)) {
    errors.push(`duplicate connector id: ${rawId}`)
  } else {
    seenIds.add(rawId)
  }
  if (!rawPlatform || /[\r\n\0]/.test(rawPlatform)) {
    errors.push('platform must be a non-empty single-line string')
  } else if (rawPlatform === 'mock' && !options.allowMock) {
    errors.push('mock platform is only available in test or isolated environments')
  }
  if (!rawBotId || !BOT_ID_RE.test(rawBotId)) errors.push('botId must be a valid bot id')
  let members: ConnectorMember[] = []
  try { members = parseMembers(raw.members) } catch (error) { errors.push(errorText(error)) }
  if (raw.credentials !== undefined && !isPlainObject(raw.credentials)) {
    errors.push('credentials must be an object')
  }
  let enabled = true
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') errors.push('enabled must be a boolean')
    else enabled = raw.enabled
  }

  return {
    id,
    platform,
    botId,
    members,
    credentials,
    enabled: errors.length === 0 && enabled,
    // Current connectors inherit Bot capabilities. Never add board cards to explicitly restricted legacy connections.
    ticketReplies: raw.access === undefined || raw.access === 'full_access',
    ...(errors.length === 0 ? {} : { error: sanitizeConnectorText(errors.join('; '), secrets) }),
    transportSignature: transportSignatureOf({ platform, botId, enabled: errors.length === 0 && enabled, credentials }),
  }
}

/**
 * Validate the text of `connectors.json`. Never throws on invalid JSON or
 * malformed entries: errors are returned for visibility and valid entries keep
 * loading. The settings writer runs the file it is about to write through the
 * same function, so saving and loading always agree.
 */
export function parseConnectorsConfig(raw: string, options: LoadConnectorsOptions): ConnectorsConfigLoad {
  const signature = createHash('sha256').update(raw).digest('hex')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // The parser's own message can quote the offending source line, which may hold a credential.
    return { signature, entries: [], errors: ['connectors.json has invalid JSON'] }
  }
  if (!isPlainObject(parsed)) {
    return { signature, entries: [], errors: ['connectors.json must be a JSON object'] }
  }
  const fileErrors: string[] = []
  for (const key of Object.keys(parsed)) {
    if (!FILE_KEYS.has(key)) fileErrors.push(`connectors.json has unknown field: ${key}`)
  }
  if (parsed.version !== undefined && parsed.version !== 1) {
    fileErrors.push(`unsupported connectors.json version: ${String(parsed.version)}`)
  }
  if (!Array.isArray(parsed.connectors)) {
    fileErrors.push('connectors.json requires a connectors array')
    return { signature, entries: [], errors: fileErrors }
  }
  const seenIds = new Set<string>()
  const entries = parsed.connectors.map((item, index) => parseEntry(item, index, seenIds, options))
  for (const entry of entries) {
    if (entry.error) fileErrors.push(`connector ${entry.id}: ${entry.error}`)
  }
  return { signature, entries, errors: fileErrors }
}

/**
 * Load and validate `connectors.json`. A missing file is empty; otherwise the
 * result is `parseConnectorsConfig` applied to the file's text.
 */
export async function loadConnectorsConfig(
  path: string,
  options: LoadConnectorsOptions,
): Promise<ConnectorsConfigLoad> {
  let info
  try {
    info = await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { signature: 'missing', entries: [], errors: [] }
    }
    return { signature: `error:${errorText(error)}`, entries: [], errors: [redactDiagnosticText(errorText(error))] }
  }
  if (!info.isFile()) {
    return {
      signature: 'invalid:not-file',
      entries: [],
      errors: ['connectors.json must be a regular file, not a symlink or directory'],
    }
  }
  if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
    await chmod(path, 0o600).catch(() => {})
  }
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    return { signature: `error:${errorText(error)}`, entries: [], errors: [redactDiagnosticText(errorText(error))] }
  }
  return parseConnectorsConfig(raw, options)
}

/** Atomically write `connectors.json` with mode `0600`. */
export async function writeConnectorsConfig(
  path: string,
  connectors: readonly Partial<ConnectorEntryConfig>[],
): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const text = `${JSON.stringify({ version: 1, connectors }, null, 2)}\n`
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
    if (process.platform !== 'win32') await chmod(path, 0o600).catch(() => {})
  } finally {
    await rm(temporary, { force: true })
  }
}
