
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundledSuiteRoot, wrenyardPackageRoot } from '@wrenyard/daemon/layout/suite-root'
import { connectIpcWrenyardClient } from '@wrenyard/daemon/control/ipc-client'
import { resolveWrenyardIpcPath } from '@wrenyard/control'
import { ProtocolError } from '@wrenyard/protocol/common'
import { protocolVersionMismatchMessage, WRENYARD_PROTOCOL_VERSION } from '@wrenyard/control/transport'
import { loadWrenyardServiceConfig, loadWrenyardConfigData, resolveDefaultWrenyardConfigPath, resolveWrenyardConfigPath as configResolveWrenyardConfigPath, type WrenyardServiceConfig } from '@wrenyard/daemon/config'

/** Daemon package root (owns ticket scheduling, execution and the product IPC server). */
export const wrenyardDir = wrenyardPackageRoot
/** CLI package root, derived from this module's location (src/ one level up). */
export const cliDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const suiteDir = bundledSuiteRoot
export const configPath = resolveDefaultWrenyardConfigPath()
export const whichCmd = process.platform === 'win32' ? 'where' : 'which'

export type JsonRecord = Record<string, unknown>

export const POWERSHELL_COMMAND_LINE_ENV = 'WRENYARD_POWERSHELL_COMMAND_LINE'

export type IpcWrenyardClient = Awaited<ReturnType<typeof connectIpcWrenyardClient>>

export interface StatusCheck {
  ok: boolean
  error?: string
  status?: number | string
  url?: string
  path?: string
  payload?: unknown
}

export interface WrenyardStatus {
  ok: boolean
  uptimeMs?: number
  config: {
    ok: boolean
    path: string
  }
  daemon: {
    running: boolean
    status?: string
    pid?: number
    startedAt?: string
    mode?: 'source' | 'installed'
  }
  admission?: import('@wrenyard/protocol/daemon').DaemonStatusResult['admission']
  web?: import('@wrenyard/protocol/daemon').DaemonStatusResult['web']
  selfUpdate?: import('@wrenyard/protocol/daemon').DaemonStatusResult['selfUpdate']
  workspaceSync?: import('@wrenyard/protocol/daemon').DaemonStatusResult['workspaceSync']
  ipc: StatusCheck
  // Daemon lifecycle projection. Present only when daemon.status is reachable;
  // omitted on lookup failure so we never fabricate an accepting admission or
  // zero active counts.
  shutting_down?: boolean
  idle?: boolean
  active_execution_count?: number
}

export function applyServiceCliOverrides(config: WrenyardServiceConfig, values: Record<string, unknown>): void {
  if (typeof values['work-dir'] === 'string') config.workspaceRoot = resolve(values['work-dir'])
}

export function loadServiceConfigForCli(configPathValue: unknown, values: Record<string, unknown> = {}): {
  config: WrenyardServiceConfig
  resolvedConfigPath: string
} {
  const resolvedConfigPath = resolveConfigPath(configPathValue)
  const config = loadWrenyardServiceConfig(resolvedConfigPath)
  applyServiceCliOverrides(config, values)
  return { config, resolvedConfigPath }
}

export function resolveWorkDir(): string {
  const workspaceRoot = process.env.WRENYARD_WORKSPACE?.trim()
  if (workspaceRoot) return resolve(workspaceRoot)

  let current = resolve(wrenyardDir)
  while (true) {
    if (existsSync(join(current, 'gol-project'))) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }

  return wrenyardDir
}

export function resolveRepoDir(workDir: string): string {
  const golProjectDir = join(workDir, 'gol-project')
  if (existsSync(golProjectDir)) return golProjectDir
  return workDir
}

export async function isIpcReachable(ipcPath: string): Promise<boolean> {
  let client: IpcWrenyardClient | undefined
  try {
    client = await connectIpcWrenyardClient({ path: ipcPath, timeoutMs: 300 })
    await client.health.ping()
    return true
  } catch {
    return false
  } finally {
    client?.close()
  }
}

export async function waitForIpcReachable(ipcPath: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isIpcReachable(ipcPath)) return
    await sleep(100)
  }
  throw new Error(`IPC is not reachable at ${ipcPath}`)
}

export async function waitForIpcUnreachable(ipcPath: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!await isIpcReachable(ipcPath)) return
    await sleep(100)
  }
}

export interface ServicePayload {
  text: string
  value: unknown
  hasJson: boolean
}

export function resolveConfiguredIpcPath(configPathValue: unknown): string {
  const config = loadWrenyardServiceConfig(resolveConfigPath(configPathValue))
  return resolveWrenyardIpcPath(process.env, { config })
}

/**
 * The daemon handshake rejects a version mismatch with the canonical mismatch
 * message as an ordinary Error, so the only stable marker is its text. Derive
 * the fixed prefix from the canonical builder so a formatting change can never
 * silently downgrade an actionable mismatch into the generic unreachable hint.
 */
const PROTOCOL_MISMATCH_PREFIX = (() => {
  const marker = protocolVersionMismatchMessage(WRENYARD_PROTOCOL_VERSION, '')
  const daemonAt = marker.lastIndexOf('daemon ')
  return marker.slice(0, daemonAt + 'daemon '.length)
})()

function isProtocolMismatch(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(PROTOCOL_MISMATCH_PREFIX)
}

export async function connectConfiguredWrenyardClient(configPathValue: unknown): Promise<IpcWrenyardClient> {
  const ipcPath = resolveConfiguredIpcPath(configPathValue)
  try {
    return await connectIpcWrenyardClient({ path: ipcPath, timeoutMs: 2_000 })
  } catch (error) {
    // A protocol version mismatch is actionable on its own and must reach the
    // operator verbatim; never replace it with the "daemon not running" hint.
    if (isProtocolMismatch(error)) throw error
    const details = error instanceof Error && error.message ? ` ${error.message}` : ''
    throw new Error(`Wrenyard daemon IPC is not reachable at ${ipcPath}.${details} Wrenyard daemon 未运行。请在终端运行 \`wrenyard daemon run\`。`)
  }
}

export function writeServicePayload(payload: ServicePayload): void {
  if (payload.hasJson) {
    console.log(JSON.stringify(payload.value, null, 2))
    return
  }
  writeText(payload.text)
}

export function servicePayload(value: unknown): ServicePayload {
  return {
    text: '',
    value,
    hasJson: true,
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

export function parseJsonInput(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch (error) {
    throw new Error(`Invalid <json-input>: ${errorMessage(error)}`)
  }
}

export function writeText(text: string): void {
  if (!text) return
  process.stdout.write(text)
  if (!text.endsWith('\n')) process.stdout.write('\n')
}

export function field(row: JsonRecord, names: string[]): string {
  for (const name of names) {
    const value = row[name]
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
  }
  return ''
}

export function padCell(value: string, width: number): string {
  return value.slice(0, width).padEnd(width)
}

export function commaList(value: string): string[] {
  return value.split(',').map((item) => item.trim()).filter(Boolean)
}

// ── runtime helpers ──

export function isHelpRequest(args: string[]): boolean {
  return args.length === 1 && (args[0] === '--help' || args[0] === '-h')
}

export function workspaceRootForRuntime(): string {
  const workspace = process.env.WRENYARD_WORKSPACE?.trim()
  return workspace ? resolve(workspace) : resolveWorkDir()
}

/** Validate that the config file loads; the daemon owns the config schema. */
export function loadConfig(configPathValue?: unknown): void {
  loadWrenyardConfigData(resolveConfigPath(configPathValue))
}

export function resolveConfigPath(value: unknown): string {
  return configResolveWrenyardConfigPath(value)
}

export function errorMessage(error: unknown): string {
  if (error instanceof ProtocolError) {
    const paths = protocolValidationPaths(error.data)
    return paths.length > 0 ? `${error.message}: ${paths.join('; ')}` : error.message
  }
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Extract structured AJV validation paths from a ProtocolError's data.details
 * array. Only arrays of non-empty strings are admitted so generic errors never
 * dump arbitrary objects or secrets into CLI stderr.
 */
function protocolValidationPaths(data: unknown): string[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return []
  const details = (data as { details?: unknown }).details
  if (!Array.isArray(details)) return []
  const paths: string[] = []
  for (const entry of details) {
    if (typeof entry === 'string' && entry.trim()) paths.push(entry.trim())
  }
  return paths
}
