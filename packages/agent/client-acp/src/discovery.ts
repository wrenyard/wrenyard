/**
 * Discovery of ACP agents installed on this machine.
 *
 * Wrenyard ships a registry of the common official ACP clients and lets the
 * user add more through `acp.clients` in `config.json`. An entry is
 * "available" when its command resolves on `PATH` (with the platform's
 * executable suffix on Windows) and the agent completes an ACP `initialize`
 * handshake. Only available entries reach the model catalog.
 */
import { accessSync, constants as fsConstants } from 'node:fs'
import { delimiter, isAbsolute, join, posix, win32 } from 'node:path'

export interface AcpClientDefinition {
  /** Stable id used in `<client>:<model>`: lowercase letters, digits, `-` and `_`. */
  readonly id: string
  /** Executable to launch, resolved through `PATH` when not absolute. */
  readonly command: string
  /** Arguments that put the executable into ACP mode. */
  readonly args: readonly string[]
  readonly displayName: string
  /** `builtin` entries ship with Wrenyard; `custom` entries come from `acp.clients`. */
  readonly source: 'builtin' | 'custom'
}

export interface CustomAcpClientConfig {
  readonly command?: unknown
  readonly args?: unknown
  readonly displayName?: unknown
}

const CLIENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/

export const BUILTIN_ACP_CLIENTS: readonly AcpClientDefinition[] = [
  { id: 'agy', command: 'agy', args: ['acp', '--dangerously-skip-permissions'], displayName: 'Antigravity', source: 'builtin' },
  { id: 'claude', command: 'claude-code-acp', args: [], displayName: 'Claude Code', source: 'builtin' },
  { id: 'codex', command: 'codex-acp', args: [], displayName: 'Codex', source: 'builtin' },
  { id: 'opencode', command: 'opencode', args: ['acp'], displayName: 'OpenCode', source: 'builtin' },
]

/** Executable suffixes Node's `spawn` may need on Windows, in lookup order. */
export const WINDOWS_EXECUTABLE_SUFFIXES: readonly string[] = ['.exe', '.cmd', '.bat', '']

export interface ExecutableLookup {
  readonly platform: NodeJS.Platform
  readonly env: NodeJS.ProcessEnv
  readonly exists?: (path: string) => boolean
}

function defaultExists(path: string): boolean {
  try {
    accessSync(path, fsConstants.F_OK)
    return true
  } catch {
    return false
  }
}

function pathKey(env: NodeJS.ProcessEnv): string | undefined {
  return Object.keys(env).find(key => key.toLowerCase() === 'path')
}

function executable(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find(item => item.toLowerCase() === name.toLowerCase())
  return key ? env[key] : undefined
}

/**
 * Resolve an executable name against `PATH`.
 *
 * On Windows a bare name matches `name.exe`, `name.cmd`, `name.bat` and the
 * bare file, in that order. PATHEXT is honoured so user-local extensions such
 * as `.ps1` resolve when the environment lists them. Returns the absolute path
 * of the first hit, or `undefined`.
 */
export function resolveOnPath(command: string, lookup: ExecutableLookup): string | undefined {
  const { platform, env } = lookup
  const exists = lookup.exists ?? defaultExists
  const path = platform === 'win32' ? win32 : posix
  if (path.isAbsolute(command) || command.startsWith('.') || command.includes('/') || command.includes('\\')) {
    return exists(command) ? command : undefined
  }
  const pathValue = executable(env, 'PATH')
  if (!pathValue) return undefined
  const directories = pathValue.split(path.delimiter).map(dir => dir.replace(/^"(.*)"$/, '$1').trim()).filter(Boolean)
  const suffixes = platform === 'win32' ? windowsSuffixes(env) : ['']
  for (const directory of directories) {
    for (const suffix of suffixes) {
      const candidate = path.join(directory, `${command}${suffix}`)
      if (exists(candidate)) return candidate
    }
  }
  return undefined
}

function windowsSuffixes(env: NodeJS.ProcessEnv): string[] {
  const pathext = executable(env, 'PATHEXT')?.split(';').map(item => item.trim().toLowerCase()).filter(Boolean) ?? []
  const preferred = WINDOWS_EXECUTABLE_SUFFIXES.filter(suffix => suffix === '' || !pathext.length || pathext.includes(suffix))
  const extra = pathext.filter(suffix => !preferred.includes(suffix))
  return [...preferred, ...extra]
}

/** Validate and normalize `acp.clients` entries; invalid entries are skipped. */
export function normalizeCustomClients(config: unknown): AcpClientDefinition[] {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return []
  const out: AcpClientDefinition[] = []
  for (const [rawId, value] of Object.entries(config as Record<string, CustomAcpClientConfig>)) {
    const id = rawId.trim().toLowerCase()
    if (!CLIENT_ID.test(id) || !value || typeof value !== 'object') continue
    const command = typeof value.command === 'string' ? value.command.trim() : ''
    if (!command) continue
    const args = Array.isArray(value.args) ? value.args.filter((item): item is string => typeof item === 'string') : []
    const displayName = typeof value.displayName === 'string' && value.displayName.trim() ? value.displayName.trim() : id
    out.push({ id, command, args, displayName, source: 'custom' })
  }
  return out
}

/**
 * The registry used for a discovery pass: builtins plus custom entries. A
 * custom entry with a builtin's id replaces that builtin.
 */
export function mergeClientDefinitions(custom: unknown): AcpClientDefinition[] {
  const customClients = normalizeCustomClients(custom)
  const customIds = new Set(customClients.map(client => client.id))
  return [...BUILTIN_ACP_CLIENTS.filter(client => !customIds.has(client.id)), ...customClients]
}

export interface AcpModel {
  readonly id: string
  readonly displayName: string
  readonly reasoningEfforts?: readonly string[]
}

export interface AcpDeclaredModelInput {
  readonly id: string
  readonly displayName?: string
  readonly reasoningEfforts?: readonly string[]
}

export type ProbeHandshakeResult =
  | readonly (string | AcpDeclaredModelInput)[]
  | {
    readonly models: readonly (string | AcpDeclaredModelInput)[]
    readonly thoughtLevels?: readonly string[]
  }

export interface AcpClientProbe {
  readonly id: string
  readonly displayName: string
  readonly command: string
  readonly args: readonly string[]
  readonly source: 'builtin' | 'custom'
  /** False when the executable could not be found on `PATH`; true when installed (even if the handshake failed). */
  readonly installed?: boolean
  readonly available: boolean
  /** Set when the executable is missing or the handshake failed. */
  readonly error?: string
  /** Models the agent explicitly declared in `session/new` `configOptions` of category `model` (never `default`). */
  readonly models: readonly AcpModel[]
  /** Thought / reasoning effort levels declared in `session/new` `configOptions` of category `thought_level`, if any. */
  readonly thoughtLevels?: readonly string[]
}

export interface ProbeHandshake {
  /** Runs `initialize` (+ `session/new` to read model and thought-level options) against the launched agent. */
  (client: AcpClientDefinition, executable: string): Promise<ProbeHandshakeResult>
}

export interface ProbeOptions {
  readonly lookup?: ExecutableLookup
  readonly handshake?: ProbeHandshake
}

/** Canonical `<client>:<model>` catalog id for an ACP client model. */
export function acpModelId(client: string, model: string): string {
  return `${client.trim().toLowerCase()}:${model.trim()}`
}

const VALID_THOUGHT_LEVELS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max'])

function normalizeThoughtLevel(value: string): string | undefined {
  const lower = value.trim().toLowerCase()
  if (lower === 'off') return 'none'
  return VALID_THOUGHT_LEVELS.has(lower) ? lower : undefined
}

/** Model ids the agent explicitly declared, as `{ id, displayName }`, from ACP `configOptions` (excluding vague `default`). */
export function declaredModels(configOptions: unknown): { id: string; displayName: string }[] {
  if (!Array.isArray(configOptions)) return []
  const out: { id: string; displayName: string }[] = []
  const seen = new Set<string>()
  for (const option of configOptions) {
    const data = option as { category?: unknown; type?: unknown; id?: unknown; name?: unknown; options?: unknown }
    if (!data || typeof data !== 'object') continue
    const isModelSelector = (data.category === 'model' || data.id === 'model') && data.type === 'select'
    if (!isModelSelector || !Array.isArray(data.options)) continue
    for (const choice of data.options) {
      const rawValue = (choice as { value?: unknown; name?: unknown })?.value
      const name = (choice as { name?: unknown })?.name
      if (typeof rawValue !== 'string') continue
      const value = rawValue.trim()
      if (!value || value.toLowerCase() === 'default' || seen.has(value)) continue
      seen.add(value)
      out.push({ id: value, displayName: typeof name === 'string' && name.trim() ? name.trim() : value })
    }
  }
  return out
}

/** Reasoning / thought levels the agent declared in ACP `configOptions` of category `thought_level`. */
export function declaredThoughtLevels(configOptions: unknown): string[] {
  if (!Array.isArray(configOptions)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const option of configOptions) {
    const data = option as { category?: unknown; type?: unknown; id?: unknown; options?: unknown }
    if (!data || typeof data !== 'object') continue
    const isThoughtSelector = (
      data.category === 'thought_level'
      || data.id === 'thought_level'
      || data.id === 'thought'
      || data.id === 'thinking'
      || data.id === 'reasoning_effort'
    ) && data.type === 'select'
    if (!isThoughtSelector || !Array.isArray(data.options)) continue
    for (const choice of data.options) {
      const value = (choice as { value?: unknown })?.value
      if (typeof value !== 'string') continue
      const normalized = normalizeThoughtLevel(value)
      if (!normalized || seen.has(normalized)) continue
      seen.add(normalized)
      out.push(normalized)
    }
  }
  return out
}

/** Build the explicit model list for a client whose handshake succeeded (never emits a vague `default` item). */
export function clientModels(
  _client: AcpClientDefinition,
  declared: readonly (string | AcpDeclaredModelInput)[],
  thoughtLevels?: readonly string[],
): AcpModel[] {
  const models: AcpModel[] = []
  const seen = new Set<string>()
  const sharedEfforts = thoughtLevels?.map(normalizeThoughtLevel).filter((level): level is string => level !== undefined)
  for (const entry of declared) {
    const rawId = typeof entry === 'string' ? entry : entry.id
    const id = rawId.trim()
    if (!id || id.toLowerCase() === 'default' || seen.has(id)) continue
    seen.add(id)
    const displayName = typeof entry === 'string'
      ? id
      : (entry.displayName?.trim() || id)
    const entryEfforts = typeof entry === 'string'
      ? undefined
      : entry.reasoningEfforts?.map(normalizeThoughtLevel).filter((level): level is string => level !== undefined)
    const reasoningEfforts = entryEfforts?.length ? [...new Set(entryEfforts)] : (sharedEfforts?.length ? [...new Set(sharedEfforts)] : undefined)
    models.push({ id, displayName, ...(reasoningEfforts && { reasoningEfforts }) })
  }
  return models
}

/**
 * Probe every registered client. Installed clients are handed to
 * `handshake`, which returns the model ids the agent declared; an unavailable
 * or failing client is reported with `available: false` and no models.
 */
export async function discoverAcpClients(custom: unknown, options: ProbeOptions = {}): Promise<AcpClientProbe[]> {
  const lookup = options.lookup ?? { platform: process.platform, env: process.env }
  const handshake = options.handshake ?? (async () => [])
  const probes = await Promise.all(mergeClientDefinitions(custom).map(async client => {
    const executable = resolveOnPath(client.command, lookup)
    if (!executable) {
      return { id: client.id, displayName: client.displayName, command: client.command, args: client.args, source: client.source,
        installed: false, available: false, error: 'not installed', models: [] } satisfies AcpClientProbe
    }
    try {
      const result = await handshake(client, executable)
      const isObjectResult = !Array.isArray(result) && 'models' in result
      const declared = isObjectResult ? result.models : result
      const thoughtLevels = isObjectResult ? result.thoughtLevels : undefined
      const normalizedLevels = thoughtLevels?.map(normalizeThoughtLevel).filter((level): level is string => level !== undefined)
      return { id: client.id, displayName: client.displayName, command: executable, args: client.args, source: client.source,
        installed: true, available: true, models: clientModels(client, declared, normalizedLevels),
        ...(normalizedLevels?.length ? { thoughtLevels: [...new Set(normalizedLevels)] } : {}) } satisfies AcpClientProbe
    } catch (error) {
      return { id: client.id, displayName: client.displayName, command: executable, args: client.args, source: client.source,
        installed: true, available: false, error: error instanceof Error ? error.message : String(error), models: [] } satisfies AcpClientProbe
    }
  }))
  return probes
}

/** The canonical `<client>:<model>` ids of every available client, for the model catalog. */
export function availableModelIds(probes: readonly AcpClientProbe[]): string[] {
  return probes.filter(probe => probe.available).flatMap(probe => probe.models.map(model => acpModelId(probe.id, model.id)))
}
