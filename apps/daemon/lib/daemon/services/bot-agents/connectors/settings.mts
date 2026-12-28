/**
 * The write side of `connectors.json` for the settings page.
 *
 * A change reads the file as it is, replaces exactly one entry and keeps every
 * other entry as written. The file it is about to write then goes through the
 * config loader's own validation, so a connector that could not load is never
 * saved. The caller reloads the connector manager, which is the only way a
 * change reaches the live adapters.
 */

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type {
  ConnectorDeleteParams, ConnectorSaveParams, ConnectorSetEnabledParams, ConnectorTestParams,
} from '@wrenyard/protocol/agent'
import { collectSecretStrings, parseConnectorsConfig, writeConnectorsConfig, type LoadConnectorsOptions } from './config.mts'
import type { ConnectorEntryConfig } from './types.mts'

export type ConnectorSettingsErrorCode = 'connector_invalid' | 'connector_not_found' | 'connectors_unreadable'

/** A refused settings change. The message is safe to show: it never carries a credential value. */
export class ConnectorSettingsError extends Error {
  constructor(readonly code: ConnectorSettingsErrorCode, message: string) {
    super(message)
    this.name = 'ConnectorSettingsError'
  }
}

export type ConnectorChange =
  | { kind: 'save'; params: ConnectorSaveParams }
  | { kind: 'setEnabled'; params: ConnectorSetEnabledParams }
  | { kind: 'remove'; params: ConnectorDeleteParams }

export interface ConnectorSettingsOptions extends LoadConnectorsOptions {
  /** The platforms that have an adapter; the simulated one only in isolated environments. */
  platforms: readonly string[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function entryId(item: unknown): string {
  return isPlainObject(item) && typeof item.id === 'string' ? item.id.trim() : ''
}

function indexOfId(entries: readonly unknown[], id: string): number {
  return entries.findIndex(item => entryId(item) === id)
}

function notFound(id: string): ConnectorSettingsError {
  return new ConnectorSettingsError('connector_not_found', `连接不存在：${id}`)
}

/** The entries of `connectors.json` as written; a missing or empty file has none. */
async function readConnectorEntries(path: string): Promise<unknown[]> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new ConnectorSettingsError('connectors_unreadable', '无法读取 connectors.json，请检查它的文件权限')
  }
  if (text.trim() === '') return []
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ConnectorSettingsError('connectors_unreadable', 'connectors.json 不是有效的 JSON，请先修正它再保存')
  }
  if (!isPlainObject(parsed) || (parsed.connectors !== undefined && !Array.isArray(parsed.connectors))) {
    throw new ConnectorSettingsError('connectors_unreadable', 'connectors.json 的格式不正确，请先修正它再保存')
  }
  if (parsed.version !== undefined && parsed.version !== 1) {
    throw new ConnectorSettingsError('connectors_unreadable', 'connectors.json 的版本不受支持，请先修正它再保存')
  }
  return Array.isArray(parsed.connectors) ? parsed.connectors : []
}

/** A new connector id: the platform and eight hex characters, unused so far. */
function newConnectorId(platform: string, entries: readonly unknown[]): string {
  for (;;) {
    const id = `${platform}-${randomUUID().slice(0, 8)}`
    if (!entries.some(item => entryId(item) === id)) return id
  }
}

/** The credential fields that carry a value; a blank field means "keep the stored one". */
function providedCredentials(credentials: Record<string, string> | undefined): Record<string, string> {
  const provided: Record<string, string> = {}
  for (const [key, value] of Object.entries(credentials ?? {})) {
    if (value.trim() !== '') provided[key] = value.trim()
  }
  return provided
}

/**
 * Replace, add or remove exactly one entry. A saved entry is written from its
 * fields, so the retired keys of an earlier model are gone after its first
 * save; the credentials merge with the stored ones so an omitted or blank
 * field keeps its value, and so does an omitted enable flag.
 */
export function planConnectorChange(
  entries: readonly unknown[],
  change: ConnectorChange,
): { id: string; connectors: unknown[] } {
  const connectors = [...entries]
  if (change.kind === 'remove') {
    const index = indexOfId(connectors, change.params.id)
    if (index < 0) throw notFound(change.params.id)
    connectors.splice(index, 1)
    return { id: change.params.id, connectors }
  }
  if (change.kind === 'setEnabled') {
    const { id, enabled } = change.params
    const index = indexOfId(connectors, id)
    if (index < 0) throw notFound(id)
    connectors[index] = { ...(connectors[index] as Record<string, unknown>), enabled }
    return { id, connectors }
  }
  const params = change.params
  const index = params.id === undefined ? -1 : indexOfId(connectors, params.id)
  if (params.id !== undefined && index < 0) throw notFound(params.id)
  const previous = index < 0 ? {} : connectors[index] as Record<string, unknown>
  const next: Record<string, unknown> = {
    id: params.id ?? newConnectorId(params.platform, connectors),
    platform: params.platform,
    botId: params.botId,
    members: params.members.map(member => ({ id: member.id.trim(), displayName: member.displayName.trim() })),
    enabled: params.enabled ?? (typeof previous.enabled === 'boolean' ? previous.enabled : true),
    credentials: {
      ...(isPlainObject(previous.credentials) ? previous.credentials : {}),
      ...providedCredentials(params.credentials),
    },
  }
  if (index < 0) connectors.push(next)
  else connectors[index] = next
  return { id: next.id as string, connectors }
}

/**
 * Write one change to `connectors.json` and return the id of the connector it
 * concerns. A saved connector is written only when the config loader accepts
 * it; a disabled or removed one is written as it is, so a rejected entry can
 * still be switched off and removed.
 */
export async function writeConnectorChange(
  path: string,
  change: ConnectorChange,
  options: ConnectorSettingsOptions,
): Promise<string> {
  if (change.kind === 'save' && !options.platforms.includes(change.params.platform)) {
    throw new ConnectorSettingsError('connector_invalid', `不支持的外部平台：${change.params.platform}`)
  }
  const plan = planConnectorChange(await readConnectorEntries(path), change)
  if (change.kind === 'save') {
    // The same text `writeConnectorsConfig` writes, checked with the rules that load it.
    const text = `${JSON.stringify({ version: 1, connectors: plan.connectors }, null, 2)}\n`
    const entry = parseConnectorsConfig(text, options).entries.find(item => item.id === plan.id)
    if (!entry || entry.error) throw new ConnectorSettingsError('connector_invalid', entry?.error ?? '连接配置无效')
  }
  await writeConnectorsConfig(path, plan.connectors as Partial<ConnectorEntryConfig>[])
  return plan.id
}

export interface ResolvedConnectorTestCredentials {
  credentials: Record<string, unknown>
  /** Every secret string from stored credentials and provided overrides, for error scrubbing. */
  secrets: string[]
}

/**
 * Resolve credentials for a read-only `connector.test` probe without touching `connectors.json`.
 * When `id` is supplied, stored credentials for that connector are loaded and merged with any
 * non-blank overrides supplied in `params.credentials`.
 */
export async function resolveConnectorTestCredentials(
  path: string,
  params: ConnectorTestParams,
  options: Pick<ConnectorSettingsOptions, 'platforms'>,
): Promise<ResolvedConnectorTestCredentials> {
  if (!options.platforms.includes(params.platform)) {
    throw new ConnectorSettingsError('connector_invalid', `不支持的外部平台：${params.platform}`)
  }
  let stored: Record<string, unknown> = {}
  if (params.id !== undefined) {
    const entries = await readConnectorEntries(path)
    const index = indexOfId(entries, params.id)
    if (index < 0) throw notFound(params.id)
    const existing = entries[index] as Record<string, unknown>
    const existingPlatform = typeof existing.platform === 'string' ? existing.platform.trim() : ''
    if (existingPlatform && existingPlatform !== params.platform) {
      throw new ConnectorSettingsError('connector_invalid', `连接平台与已保存配置不一致：${params.platform}`)
    }
    stored = isPlainObject(existing.credentials) ? existing.credentials : {}
  }
  const merged: Record<string, unknown> = {
    ...stored,
    ...providedCredentials(params.credentials),
  }
  return {
    credentials: merged,
    secrets: [
      ...collectSecretStrings(stored),
      ...collectSecretStrings(params.credentials),
      ...collectSecretStrings(merged),
    ],
  }
}

/**
 * Remove every connector entry bound to `botId` from `connectors.json` so its
 * credentials are erased with the binding. Returns whether the file changed and
 * the removed connector ids.
 */
export async function removeConnectorsForBot(
  path: string,
  botId: string,
): Promise<{ changed: boolean; ids: string[] }> {
  const entries = await readConnectorEntries(path)
  const ids: string[] = []
  const remaining: unknown[] = []
  for (const item of entries) {
    const boundBotId = isPlainObject(item) && typeof item.botId === 'string' ? item.botId.trim() : ''
    if (boundBotId === botId) {
      const id = entryId(item)
      if (id) ids.push(id)
    } else {
      remaining.push(item)
    }
  }
  if (remaining.length === entries.length) return { changed: false, ids: [] }
  await writeConnectorsConfig(path, remaining as Partial<ConnectorEntryConfig>[])
  return { changed: true, ids }
}
