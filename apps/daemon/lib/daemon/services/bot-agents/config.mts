/**
 * Bot definitions.
 *
 * One bot is one directory named by its id, in one of two roots:
 *
 * - `<workspace>/bots/<id>/` for a bot that syncs with the workspace;
 * - `<config root>/bots/<id>/` for a device-only bot.
 *
 * Each directory holds `bot.json` (the user-only switches), `IDENTITY.md` (the
 * name, icon, description and persona the bot itself may edit), an optional
 * `AGENTS.md` (extra instructions for every bot session) and a `memory/`
 * directory indexed by `MEMORY.md`.
 *
 * What a bot does on this device are its routines, one file each in
 * `<config root>/bots/<id>/routines/` (see routine-files.mts). They are never
 * synced. A device directory without `bot.json` is not a bot; for a workspace
 * bot it holds only `routines/`.
 *
 * Loading never throws: an unreadable or invalid part disables only that bot
 * and keeps the error visible.
 */

import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  BOT_ID_PATTERN,
  BOT_PERMISSIONS,
  MANUAL_BOT_ID_PATTERN,
  type AgentPermissionUpdateParams,
  type AgentUpdateParams,
  type BotAvatarColor,
  type BotAvatarConfig,
  type BotAvatarShape,
  type BotPermission,
  type BotProjectScope,
} from '@wrenyard/protocol/agent'
import { isPortablePathSegment } from '@wrenyard/paths'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, mkdir, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { parseTicketTriggers, type TicketTrigger } from './ticket-triggers.mts'
import { readRegularText } from '../../../core/workspace/file-io.mts'
import { botDirectoryExists } from './bot-files.mts'
import { readRoutines, type RoutineDefinition } from './routine-files.mts'

/** The bot definition files that carry instructions, in preferred order. */
const IDENTITY_FILE = 'IDENTITY.md'
/** The pre-uppercase identity file name; read while it still exists. */
const LEGACY_IDENTITY_FILE = 'identity.md'
/** The optional bot instruction file injected into every bot session. */
const AGENTS_FILE = 'AGENTS.md'
/** The memory index of a bot directory, reusing the workspace index rules. */
const MEMORY_INDEX_FILE = 'MEMORY.md'

const RETIRED_PERMISSIONS = new Set(['ticket', 'docs', 'workspace', 'memory', 'routine', 'bash', 'todo'])
const AVATAR_SHAPES: ReadonlySet<string> = new Set(BOT_AVATAR_SHAPES)
const AVATAR_COLORS: ReadonlySet<string> = new Set(BOT_AVATAR_COLORS)

/** Where a bot definition lives. */
export type AgentBotLocation = 'workspace' | 'device'

/**
 * Retired top-level keys that older bot files may still carry. They are
 * dropped before validation so those files keep loading; the values have no
 * effect any more.
 */
const LEGACY_IGNORED_KEYS: readonly string[] = [['deny', 'Models'].join('')]

/** The two roots a bot may be loaded from. */
export interface BotAgentRoots {
  /** `<workspace>/bots`. */
  workspace: string
  /** `<config root>/bots`. */
  device: string
}

/** Prefix for same-filesystem staging directories during atomic bot deletion. */
const DELETING_DIR_PREFIX = '.deleting-'

/** The only top-level keys `bot.json` may declare. */
const CONFIG_KEYS = new Set(['primary', 'enabled', 'pinned', 'notifications', 'tools', 'triggers', 'projects'])

/** A path-safe directory name for a manual or project bot. */
const ID_PATTERN = new RegExp(BOT_ID_PATTERN)
/** A path-safe directory name for a manual bot. */
const MANUAL_ID_PATTERN = new RegExp(MANUAL_BOT_ID_PATTERN)
const MAX_BOT_ID_LENGTH = 32

/** YAML front matter: `---` fenced metadata, then the body. */
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/u

export type BotProjects = '*' | ReadonlySet<string>

/** `bot.json` as validated: only the user's own switches. */
export interface BotAgentConfig {
  /** Marks the single primary bot; the first in id order wins. */
  primary: boolean
  /** False puts the bot out of service without deleting its directory. */
  enabled: boolean
  /** False suppresses proactive app push, Bark and external alerts for this bot; defaults to true. */
  notifications: boolean
  /** Keeps the bot pinned in the entry list. */
  pinned: boolean
  /** Configurable permissions that are on. */
  tools: BotPermission[]
  /** Explicit project access; omitted scopes are resolved for each turn and tool call. */
  projects?: BotProjectScope
  triggers?: TicketTrigger[]
}

/** `IDENTITY.md` as validated: what the bot may change about itself. */
export interface BotAgentIdentity {
  /** Display name; required. */
  name: string
  /** Optional icon of at most two grapheme clusters. */
  icon?: string
  /** Optional themed geometric avatar configuration. */
  avatar?: BotAvatarConfig
  /** Optional one-line description used by the bot roster. */
  description?: string
  /** The role text, replacing the old instructions field. */
  body: string
}

/**
 * Per-part change metadata. The kernel polls both roots every five seconds and
 * compares these values: a `bot.json` edit, an `IDENTITY.md` or `AGENTS.md`
 * edit or a memory addition/removal all change the aggregate `signature`.
 */
export interface BotAgentChangeSet {
  config: string
  identity: string
  agents: string
  memory: string
  routines: string
}

/**
 * One definition as loaded. `config` and `identity` are present only when the
 * corresponding part validated; otherwise `error` explains why and the bot is
 * disabled. `signature` changes when `bot.json`, `IDENTITY.md`, `AGENTS.md`,
 * `MEMORY.md` or the set of memory files changes, so a caller can poll the
 * roots cheaply.
 */
export interface BotAgentEntry {
  id: string
  location: AgentBotLocation
  /** The bot definition directory. */
  directory: string
  configPath: string
  identityPath: string
  memoryDir: string
  /** True only for the effective primary bot. */
  primary: boolean
  /** Non-fatal findings that must stay visible, such as a primary conflict. */
  warnings: string[]
  change: BotAgentChangeSet
  configText: string
  identityText: string
  /** Text of the optional `AGENTS.md`; empty when the bot has none. */
  agentsText: string
  config?: BotAgentConfig
  identity?: BotAgentIdentity
  /** `<config root>/bots/<id>/routines`: this device's routine files of the bot. */
  routinesDir: string
  /**
   * The bot's routines on this device; undefined while its routines directory
   * does not exist yet (the scheduler then exports the routines it holds).
   */
  routines?: RoutineDefinition[]
  error?: string
  signature: string
}

/** One file of a bot's memory directory. */
export interface AgentMemoryFile {
  name: string
  size: number
  updatedAt: string
}

/** One load of both roots. `warnings` carries the skipped directory names. */
export interface BotAgentScan {
  bots: BotAgentEntry[]
  warnings: string[]
}

/** One file's change signature. */
interface FileSignature {
  mtimeMs: number
  ctimeMs: number
  size: number
  ino: number
}

const EMPTY_SIGNATURE: FileSignature = { mtimeMs: 0, ctimeMs: 0, size: 0, ino: 0 }

function signatureOf(info: Stats): FileSignature {
  return { mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size, ino: info.ino }
}

function signatureText(signature: FileSignature): string {
  return `${signature.mtimeMs}:${signature.ctimeMs}:${signature.size}:${signature.ino}`
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** True when `id` is a legal bot directory name. */
export function isBotId(id: string): boolean {
  return ID_PATTERN.test(id)
}

/**
 * Strict directory containment: `path` is `root` itself or below it, with no
 * `..` escape and no absolute replacement.
 */
export function isContained(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * Resolve `path` and refuse it unless its real target stays inside `root`.
 * A symlink that points outside the root therefore fails every read and write.
 */
export async function assertRealInside(root: string, path: string): Promise<void> {
  const realRoot = await realpath(root)
  const realPath = await realpath(path)
  if (!isContained(realRoot, realPath)) {
    throw new Error(`path escapes its bot directory: ${path}`)
  }
}

/** A regular file that is not a symlink and stays inside `root`. */
export async function readDefinitionFile(root: string, path: string, label: string): Promise<string> {
  await assertRealInside(root, path)
  const text = await readRegularText(path, { singleLink: true })
  if (text === null) throw new Error(`${label} is missing`)
  return text
}

function normalizeTools(value: unknown): Record<BotPermission, boolean | Record<string, unknown>> {
  const tools: Record<BotPermission, boolean | Record<string, unknown>> = { agent: false, message: true }
  if (value === undefined) return tools
  if (!isPlainObject(value)) throw new Error('tools must be an object')
  for (const [key, setting] of Object.entries(value)) {
    if (RETIRED_PERMISSIONS.has(key)) continue
    if (key === 'session' && Object.hasOwn(value, 'agent')) continue
    const name = key === 'session' ? 'agent' : BOT_PERMISSIONS.find(name => name === key)
    if (name === undefined) throw new Error(`unknown tool: ${key}`)
    if (typeof setting !== 'boolean' && !isPlainObject(setting)) {
      // Older project bots ignored this setting without validating its value.
      if (key === 'session') continue
      throw new Error(`tool ${key} must be true, false or an options object`)
    }
    tools[name] = setting
  }
  return tools
}

/** Read one `tools` map into the list of enabled permissions. */
export function validateTools(value: unknown): BotPermission[] {
  const tools = normalizeTools(value)
  return BOT_PERMISSIONS.filter(name => tools[name] !== false)
}

export function resolveBotProjectScope(config: BotAgentConfig, projectRoot?: string): BotProjectScope {
  return config.projects ?? (projectRoot === undefined ? '*' : [projectRoot])
}

/** Resolve the grants that exist; a default root scope is itself a registered channel root, an explicit array is verified. */
export function botProjects(scope: BotProjectScope, registered: ReadonlySet<string>, verify: boolean): BotProjects {
  if (scope === '*') return '*'
  return new Set(scope.filter(id => !verify || registered.has(id)))
}

function validateProjectScope(value: unknown): BotProjectScope | undefined {
  if (value === undefined) return undefined
  if (value === '*') return '*'
  if (!Array.isArray(value) || value.some(project => typeof project !== 'string' ||
    !project.split('/').every(segment => segment !== '.' && segment !== '..' && /^[A-Za-z0-9._-]+$/u.test(segment)))) {
    throw new Error('projects must be "*" or an array of project IDs')
  }
  return [...value]
}

/** Validate one `bot.json` body. Unknown fields fail validation. */
export function validateConfig(text: string): BotAgentConfig {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`invalid JSON: ${errorText(error)}`)
  }
  if (!isPlainObject(parsed)) throw new Error('bot.json must be a JSON object')
  for (const key of LEGACY_IGNORED_KEYS) delete parsed[key]
  for (const key of Object.keys(parsed)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`unknown field: ${key}`)
  }
  const primary = parsed.primary
  if (primary !== undefined && typeof primary !== 'boolean') throw new Error('primary must be a boolean')
  const enabled = parsed.enabled
  if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error('enabled must be a boolean')
  const notifications = parsed.notifications
  if (notifications !== undefined && typeof notifications !== 'boolean') throw new Error('notifications must be a boolean')
  const pinned = parsed.pinned
  if (pinned !== undefined && typeof pinned !== 'boolean') throw new Error('pinned must be a boolean')
  const projects = validateProjectScope(parsed.projects)
  return {
    primary: primary ?? false,
    enabled: enabled ?? true,
    notifications: notifications ?? true,
    pinned: pinned ?? false,
    tools: validateTools(parsed.tools),
    ...(projects === undefined ? {} : { projects }),
    ...(parsed.triggers === undefined ? {} : { triggers: parseTicketTriggers(parsed.triggers) }),
  }
}

async function writeConfigFile(configPath: string, text: string): Promise<void> {
  const temporary = `${configPath}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, text, { encoding: 'utf-8', flag: 'wx', mode: 0o600 })
    await rename(temporary, configPath)
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function readBotConfig(entry: BotAgentEntry): Promise<BotAgentConfig> {
  if (!await botDirectoryExists(entry.directory)) throw new Error('Bot unavailable.')
  return validateConfig(await readDefinitionFile(entry.directory, entry.configPath, 'bot.json'))
}

/** Atomically update mutable `bot.json` switches while preserving other fields. */
export async function writeBotConfig(entry: BotAgentEntry, update: { pinned?: boolean }): Promise<void> {
  const { directory, configPath } = entry
  const current = await readDefinitionFile(directory, configPath, 'bot.json')
  validateConfig(current)
  const raw = JSON.parse(current) as Record<string, unknown>
  if (update.pinned !== undefined) raw.pinned = update.pinned
  const text = `${JSON.stringify(raw, null, 2)}\n`
  const temporary = `${configPath}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, text, { encoding: 'utf-8', flag: 'wx', mode: 0o600 })
    await rename(temporary, configPath)
  } finally {
    await rm(temporary, { force: true })
  }
}

/** Normalize legacy grants on save while preserving other fields and tool options. */
export async function writeBotPermission(entry: BotAgentEntry, update: AgentPermissionUpdateParams): Promise<void> {
  const { directory, configPath } = entry
  const current = await readDefinitionFile(directory, configPath, 'bot.json')
  validateConfig(current)
  const raw = JSON.parse(current)
  const tools = normalizeTools(raw.tools)
  if ('projects' in update) raw.projects = validateProjectScope(update.projects)
  else if (!update.enabled || !tools[update.permission]) tools[update.permission] = update.enabled
  const text = `${JSON.stringify({ ...raw, tools }, null, 2)}\n`
  await writeConfigFile(configPath, text)
}

/** Count user-perceived characters, so an icon is one or two graphemes. */
function graphemeCount(value: string): number {
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  let count = 0
  for (const _ of segmenter.segment(value)) count += 1
  return count
}

/** Validate one `avatar` object: strict shape/color enums with no unknown keys. */
export function parseAvatar(value: unknown): BotAvatarConfig {
  if (!isPlainObject(value)) {
    throw new Error(`${IDENTITY_FILE} avatar must be an object with shape and color`)
  }
  for (const key of Object.keys(value)) {
    if (key !== 'shape' && key !== 'color') {
      throw new Error(`${IDENTITY_FILE} avatar has unknown field: ${key}`)
    }
  }
  const { shape, color } = value
  if (typeof shape !== 'string' || !AVATAR_SHAPES.has(shape)) {
    throw new Error(`${IDENTITY_FILE} avatar.shape must be one of: ${BOT_AVATAR_SHAPES.join(', ')}`)
  }
  if (typeof color !== 'string' || !AVATAR_COLORS.has(color)) {
    throw new Error(`${IDENTITY_FILE} avatar.color must be one of: ${BOT_AVATAR_COLORS.join(', ')}`)
  }
  return { shape: shape as BotAvatarShape, color: color as BotAvatarColor }
}

/** Validate one `IDENTITY.md`: required name, optional icon/avatar/description, body role. */
export function parseIdentity(text: string): BotAgentIdentity {
  const match = FRONTMATTER.exec(text)
  if (match === null) throw new Error(`${IDENTITY_FILE} has no YAML front matter`)
  let data: unknown
  try {
    data = parseYaml(match[1]!)
  } catch (error) {
    throw new Error(`${IDENTITY_FILE} has invalid YAML: ${errorText(error)}`)
  }
  if (!isPlainObject(data)) throw new Error(`${IDENTITY_FILE} front matter must be a mapping`)
  const name = data.name
  if (typeof name !== 'string' || name.trim() === '' || /[\r\n\0]/u.test(name)) {
    throw new Error(`${IDENTITY_FILE} needs a one-line name`)
  }
  let icon: string | undefined
  if (data.icon !== undefined) {
    if (typeof data.icon !== 'string' || data.icon.trim() === '') {
      throw new Error(`${IDENTITY_FILE} icon must be a nonempty string`)
    }
    if (graphemeCount(data.icon.trim()) > 2) {
      throw new Error(`${IDENTITY_FILE} icon must be at most two grapheme clusters`)
    }
    icon = data.icon.trim()
  }
  const avatar = data.avatar === undefined ? undefined : parseAvatar(data.avatar)
  let description: string | undefined
  if (data.description !== undefined) {
    if (typeof data.description !== 'string' || data.description.trim() === '' || /[\r\n\0]/u.test(data.description)) {
      throw new Error(`${IDENTITY_FILE} description must be one nonempty line`)
    }
    description = data.description.trim()
  }
  return {
    name: name.trim(),
    ...(icon === undefined ? {} : { icon }),
    ...(avatar === undefined ? {} : { avatar }),
    ...(description === undefined ? {} : { description }),
    body: match[2]!.trim(),
  }
}

/** Render one identity with the same field set and body layout the loader reads. */
export function formatIdentity(identity: BotAgentIdentity): string {
  const data: Record<string, unknown> = { name: identity.name }
  if (identity.icon !== undefined) data.icon = identity.icon
  if (identity.avatar !== undefined) {
    data.avatar = isPlainObject(identity.avatar)
      ? { shape: identity.avatar.shape, color: identity.avatar.color }
      : identity.avatar
  }
  if (identity.description !== undefined) data.description = identity.description
  return `---\n${stringifyYaml(data).trimEnd()}\n---\n\n${identity.body.trim()}\n`
}

/**
 * Verify that `<root>/<id>` is a real, non-symlink bot directory inside a real,
 * non-symlink `<root>` whose realpath stays strictly inside `<root>` (and
 * inside `workspaceRoot` when provided).
 */
export async function assertSafeBotDirectory(root: string, id: string, workspaceRoot?: string): Promise<string> {
  if (!ID_PATTERN.test(id) || !isPortablePathSegment(id)) {
    throw new Error(`unsafe bot id: ${id}`)
  }
  const directory = join(root, id)
  if (!isContained(root, directory) || directory === root) {
    throw new Error(`bot directory escapes root: ${directory}`)
  }
  if (!await botDirectoryExists(directory)) {
    throw new Error(`bot directory is missing: ${directory}`)
  }
  if (workspaceRoot !== undefined) {
    await assertRealInside(workspaceRoot, root)
  }
  const realRoot = await realpath(root)
  const realDir = await realpath(directory)
  if (!isContained(realRoot, realDir) || realDir === realRoot) {
    throw new Error(`bot directory realpath escapes root: ${directory}`)
  }
  return directory
}

/**
 * Atomically update `IDENTITY.md` (name / avatar / description, preserving body
 * and all existing frontmatter fields) and/or `bot.json` (pinned / notifications).
 * Refuses errored entries and symlink escapes before reading or writing any file.
 * All inputs and resulting file payloads are validated before any file is written;
 * if writing the second file fails, the first file is rolled back.
 */
export async function updateBotProfile(
  entry: BotAgentEntry,
  patch: Omit<AgentUpdateParams, 'id'>,
  options?: { root?: string; workspaceRoot?: string },
): Promise<void> {
  if (entry.error !== undefined) throw new Error(entry.error)
  const root = options?.root ?? dirname(entry.directory)
  const safeDir = await assertSafeBotDirectory(root, entry.id, options?.workspaceRoot)
  if (entry.directory !== safeDir) {
    throw new Error(`bot directory mismatch: ${entry.directory}`)
  }

  const hasIdentityPatch = patch.name !== undefined || patch.avatar !== undefined || patch.description !== undefined
  const hasConfigPatch = patch.pinned !== undefined || patch.notifications !== undefined
  if (!hasIdentityPatch && !hasConfigPatch) return

  let previousIdentityText: string | undefined
  let nextIdentityText: string | undefined
  if (hasIdentityPatch) {
    const fileName = await resolveIdentityFile(entry.directory)
    const filePath = join(entry.directory, fileName)
    previousIdentityText = await readDefinitionFile(entry.directory, filePath, fileName)
    const match = FRONTMATTER.exec(previousIdentityText)
    if (match === null) throw new Error(`${IDENTITY_FILE} has no YAML front matter`)
    let parsed: unknown
    try {
      parsed = parseYaml(match[1]!)
    } catch (error) {
      throw new Error(`${IDENTITY_FILE} has invalid YAML: ${errorText(error)}`)
    }
    if (!isPlainObject(parsed)) throw new Error(`${IDENTITY_FILE} front matter must be a mapping`)
    const data: Record<string, unknown> = { ...parsed }
    if (patch.name !== undefined) {
      if (typeof patch.name !== 'string' || patch.name.trim() === '' || /[\r\n\0]/u.test(patch.name)) {
        throw new Error(`${IDENTITY_FILE} needs a one-line name`)
      }
      data.name = patch.name.trim()
    }
    if (patch.avatar !== undefined) {
      data.avatar = parseAvatar(patch.avatar)
    }
    if (patch.description !== undefined) {
      if (patch.description === null || patch.description.trim() === '') {
        delete data.description
      } else {
        if (/[\r\n\0]/u.test(patch.description)) {
          throw new Error(`${IDENTITY_FILE} description must be one nonempty line`)
        }
        data.description = patch.description.trim()
      }
    }
    const body = match[2]!.trim()
    nextIdentityText = body === ''
      ? `---\n${stringifyYaml(data).trimEnd()}\n---\n`
      : `---\n${stringifyYaml(data).trimEnd()}\n---\n\n${body}\n`
    parseIdentity(nextIdentityText)
  }

  let nextConfigText: string | undefined
  if (hasConfigPatch) {
    const currentConfig = await readDefinitionFile(entry.directory, entry.configPath, 'bot.json')
    validateConfig(currentConfig)
    const raw = JSON.parse(currentConfig) as Record<string, unknown>
    if (patch.pinned !== undefined) {
      if (typeof patch.pinned !== 'boolean') throw new Error('pinned must be a boolean')
      raw.pinned = patch.pinned
    }
    if (patch.notifications !== undefined) {
      if (typeof patch.notifications !== 'boolean') throw new Error('notifications must be a boolean')
      raw.notifications = patch.notifications
    }
    nextConfigText = `${JSON.stringify(raw, null, 2)}\n`
    validateConfig(nextConfigText)
  }

  if (nextIdentityText !== undefined) {
    await writeIdentityFile(entry.directory, nextIdentityText)
  }
  if (nextConfigText !== undefined) {
    try {
      await writeConfigFile(entry.configPath, nextConfigText)
    } catch (error) {
      if (previousIdentityText !== undefined) {
        await writeIdentityFile(entry.directory, previousIdentityText).catch(() => {})
      }
      throw error
    }
  }
}

/**
 * Atomically detach one bot definition directory (`<root>/<id>`) by verifying
 * path safety and renaming it on the same filesystem to a temporary `.deleting-*`
 * sibling inside `<root>`. Returns the detached staging directory path.
 */
export async function stageBotDirectoryDeletion(root: string, id: string, workspaceRoot?: string): Promise<string> {
  const directory = await assertSafeBotDirectory(root, id, workspaceRoot)
  const staged = join(root, `${DELETING_DIR_PREFIX}${id}-${randomUUID()}`)
  await rename(directory, staged)
  return staged
}

/**
 * Safely and atomically delete one bot definition directory (`<root>/<id>`):
 * verifies path safety, renames the directory out of `<root>/<id>` on the same
 * filesystem so an interrupted recursive delete can never leave a half-deleted
 * bot directory, then recursively removes the detached directory.
 */
export async function deleteBotDirectory(root: string, id: string, workspaceRoot?: string): Promise<void> {
  const staged = await stageBotDirectoryDeletion(root, id, workspaceRoot)
  await rm(staged, { recursive: true, force: true })
}

/**
 * Safely remove `<deviceRoot>/<id>/routines` (and the now-empty `<deviceRoot>/<id>`
 * directory for a workspace bot that has no `bot.json` there).
 */
export async function removeBotRoutinesDirectory(deviceRoot: string, id: string): Promise<void> {
  if (!ID_PATTERN.test(id) || !isPortablePathSegment(id)) return
  const rootInfo = await lstat(deviceRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return
  const botDir = join(deviceRoot, id)
  if (!isContained(deviceRoot, botDir) || botDir === deviceRoot) return
  const botDirInfo = await lstat(botDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!botDirInfo || botDirInfo.isSymbolicLink() || !botDirInfo.isDirectory()) return
  const realRoot = await realpath(deviceRoot)
  const realBotDir = await realpath(botDir)
  if (!isContained(realRoot, realBotDir) || realBotDir === realRoot) return

  const routinesDir = join(botDir, 'routines')
  const routinesInfo = await lstat(routinesDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (routinesInfo) {
    if (routinesInfo.isSymbolicLink() || !routinesInfo.isDirectory()) {
      throw new Error(`routines directory is a symlink or not a directory: ${routinesDir}`)
    }
    const realRoutines = await realpath(routinesDir)
    if (!isContained(realBotDir, realRoutines) || realRoutines === realBotDir) {
      throw new Error(`routines directory escapes bot directory: ${routinesDir}`)
    }
    await rm(routinesDir, { recursive: true, force: false })
  }

  // For a workspace bot, `<deviceRoot>/<id>` only existed to hold `routines/`.
  if (!(await exists(join(botDir, 'bot.json')))) {
    const remaining = await readdir(botDir).catch(() => ['keep'])
    if (remaining.length === 0) await rmdir(botDir).catch(() => {})
  }
}

/** Read the memory directory listing. A missing directory is empty. */
export async function listMemoryFiles(directory: string): Promise<AgentMemoryFile[]> {
  const memoryDir = join(directory, 'memory')
  let info: Stats
  try {
    info = await lstat(memoryDir)
  } catch {
    return []
  }
  if (!info.isDirectory()) throw new Error('memory is a symlink or not a directory')
  await assertRealInside(directory, memoryDir)
  const files: AgentMemoryFile[] = []
  for (const name of (await readdir(memoryDir)).sort()) {
    if (!name.endsWith('.md')) continue
    const path = join(memoryDir, name)
    const file = await lstat(path)
    if (!file.isFile()) continue
    files.push({ name, size: file.size, updatedAt: new Date(file.mtimeMs).toISOString() })
  }
  return files
}

/**
 * The change signature of one optional definition file; a missing file has a
 * stable `missing` value.
 */
async function fileSignature(path: string): Promise<string> {
  try {
    return signatureText(signatureOf(await lstat(path)))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw error
  }
}

/**
 * The names of the memory files, as change-detection material. The index in
 * `<directory>/MEMORY.md` is included, so a bot whose memory index changed is
 * reloaded even when no memory file did.
 */
async function memorySignature(directory: string): Promise<string> {
  try {
    const files = await listMemoryFiles(directory)
    const index = await fileSignature(join(directory, MEMORY_INDEX_FILE))
    return [...files.map(file => `${file.name}:${file.size}:${file.updatedAt}`), `index:${index}`].join(',')
  } catch (error) {
    return `error:${errorText(error)}`
  }
}

/**
 * Resolve the identity file of one bot directory: `IDENTITY.md` when it exists,
 * else the legacy `identity.md`.
 */
export async function resolveIdentityFile(directory: string): Promise<string> {
  for (const name of [IDENTITY_FILE, LEGACY_IDENTITY_FILE]) {
    const path = join(directory, name)
    const info = await lstat(path).catch(() => undefined)
    if (info?.isFile() === true) return name
  }
  return IDENTITY_FILE
}

/**
 * Write the identity of one bot directory as `IDENTITY.md`. A directory that
 * still stores the file as `identity.md` is migrated first: a rename is what
 * changes the stored spelling on a case-insensitive filesystem, and it moves the
 * file on a case-sensitive one. The content itself is replaced atomically.
 */
export async function writeIdentityFile(directory: string, text: string): Promise<void> {
  const legacy = (await readdir(directory).catch(() => [] as string[]))
    .find(name => name !== IDENTITY_FILE && name.toLowerCase() === IDENTITY_FILE.toLowerCase())
  if (legacy !== undefined) await rename(join(directory, legacy), join(directory, IDENTITY_FILE))
  const path = join(directory, IDENTITY_FILE)
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, text, { encoding: 'utf-8', flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

/** Read one bot definition directory. Every failure becomes `error`. */
async function readDefinition(
  root: string,
  id: string,
  location: AgentBotLocation,
  previous: BotAgentEntry | undefined,
  deviceRoot: string,
): Promise<BotAgentEntry> {
  const directory = join(root, id)
  const configPath = join(directory, 'bot.json')
  const identityPath = join(directory, IDENTITY_FILE)
  const memoryDir = join(directory, 'memory')
  const base = {
    id,
    location,
    directory,
    configPath,
    identityPath,
    memoryDir,
    routinesDir: join(deviceRoot, id, 'routines'),
    primary: false,
    warnings: [] as string[],
    change: { config: 'missing', identity: 'missing', agents: 'missing', memory: '', routines: 'missing' } satisfies BotAgentChangeSet,
  }
  try {
    if (!await botDirectoryExists(directory)) throw new Error('Bot directory is missing')
    await assertRealInside(root, directory)
  } catch (error) {
    const entry: BotAgentEntry = {
      ...base,
      configText: '',
      identityText: '',
      agentsText: '',
      error: errorText(error),
      signature: `missing:${id}`,
    }
    return entry
  }

  let configSignature = 'missing'
  let identitySignature = 'missing'
  let agentsSignature = 'missing'
  let config: BotAgentConfig | undefined
  let identity: BotAgentIdentity | undefined
  let configText = ''
  let identityText = ''
  let agentsText = ''
  const errors: string[] = []

  try {
    const info = await lstat(configPath)
    configSignature = signatureText(signatureOf(info))
    configText = await readDefinitionFile(directory, configPath, 'bot.json')
    config = validateConfig(configText)
  } catch (error) {
    errors.push(`bot.json: ${errorText(error)}`)
  }

  // A legacy lowercase file keeps the bot loadable during the migration; a
  // freshly written definition uses the uppercase name. A definition with
  // neither file is invalid and must say so, or it would look idle while it
  // can never run a turn.
  let identitySeen = false
  for (const name of [IDENTITY_FILE, LEGACY_IDENTITY_FILE]) {
    const path = join(directory, name)
    try {
      const info = await lstat(path)
      identitySeen = true
      if (!info.isFile()) throw new Error(`${name} is a symlink or not a regular file`)
      identitySignature = signatureText(signatureOf(info))
      identityText = await readDefinitionFile(directory, path, name)
      identity = parseIdentity(identityText)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      errors.push(`${name}: ${errorText(error)}`)
    }
    break
  }
  if (!identitySeen) {
    errors.push(`${IDENTITY_FILE}: missing (expected ${IDENTITY_FILE}, or legacy ${LEGACY_IDENTITY_FILE})`)
  }

  // Instructions are optional: an unreadable AGENTS.md never disables the bot.
  const agentsPath = join(directory, AGENTS_FILE)
  try {
    const info = await lstat(agentsPath)
    if (info.isFile()) {
      agentsSignature = signatureText(signatureOf(info))
      agentsText = await readDefinitionFile(directory, agentsPath, AGENTS_FILE)
    }
  } catch {
    agentsText = ''
  }

  // Routines are optional and never disable the bot: an invalid file is a warning.
  const read = await readRoutines(base.routinesDir)
  const routinesSignature = read === undefined ? 'missing' : read.signature

  const change: BotAgentChangeSet = {
    config: configSignature,
    identity: identitySignature,
    agents: agentsSignature,
    memory: await memorySignature(directory),
    routines: routinesSignature,
  }
  const signature = createHash('sha1')
    .update(`${change.config}|${change.identity}|${change.agents}|${change.memory}|${change.routines}`)
    .digest('hex')
  if (previous !== undefined && previous.signature === signature) return previous

  return {
    ...base,
    warnings: read?.errors ?? [],
    change,
    configText,
    identityText,
    agentsText,
    ...(config === undefined ? {} : { config }),
    ...(identity === undefined ? {} : { identity }),
    ...(read === undefined ? {} : { routines: read.routines }),
    ...(errors.length === 0 ? {} : { error: errors.join('; ') }),
    signature,
  }
}

export async function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, () => false)
}

interface ScannedDirectory {
  id: string
  directory: string
  location: AgentBotLocation
}

/** List the legal bot directories of one root; illegal names are warnings. */
async function scanRoot(
  root: string,
  location: AgentBotLocation,
  warnings: string[],
): Promise<ScannedDirectory[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  const found: ScannedDirectory[] = []
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith(DELETING_DIR_PREFIX)) continue
    if (!ID_PATTERN.test(entry.name)) {
      warnings.push(`ignored bot directory "${entry.name}": id must match ${ID_PATTERN.source}`)
      continue
    }
    found.push({ id: entry.name, directory: join(root, entry.name), location })
  }
  return found
}

/**
 * Load both roots. A workspace bot wins an id clash; the device duplicate stays
 * visible with a clash error and its switches off. The effective primary is the
 * first valid bot in id order that claims it; nothing is promoted automatically.
 */
export async function loadBotAgents(
  roots: BotAgentRoots,
  previous: readonly BotAgentEntry[] = [],
  isVisible: (entry: BotAgentEntry) => boolean = () => true,
  isPrivateBot: (id: string) => boolean = () => true,
): Promise<BotAgentScan> {
  const warnings: string[] = []
  const workspace = await scanRoot(roots.workspace, 'workspace', warnings)
  const device = await scanRoot(roots.device, 'device', warnings)
  const cached = new Map(previous.map(entry => [`${entry.location}\n${entry.id}`, entry]))

  const loaded: BotAgentEntry[] = []
  const workspaceIds = new Set(workspace.map(item => item.id))
  for (const item of workspace) {
    loaded.push(await readDefinition(
      roots.workspace, item.id, 'workspace', cached.get(`workspace\n${item.id}`), roots.device,
    ))
  }
  for (const item of device) {
    // A device directory without bot.json is not a bot: it carries a workspace
    // bot's routines on this device, or belongs to something else in the root.
    if (!isPrivateBot(item.id) || !(await exists(join(item.directory, 'bot.json')))) continue
    const entry = await readDefinition(roots.device, item.id, 'device', cached.get(`device\n${item.id}`), roots.device)
    if (workspaceIds.has(item.id)) {
      warnings.push(`bot "${item.id}" exists in both roots; the workspace bot is used and the device bot is disabled`)
      loaded.push({
        ...entry,
        ...(entry.config === undefined ? {} : { config: { ...entry.config, enabled: false } }),
        primary: false,
        error: `id "${item.id}" clashes with the workspace bot; the device-only bot is disabled`,
        warnings: [...entry.warnings, 'disabled: id clash with the workspace bot'],
        signature: `${entry.signature}:clash`,
      })
      continue
    }
    loaded.push(entry)
  }

  // The effective primary is the first valid claimant by id, never a survivor
  // of a removed primary. Warnings are recomputed on every poll, so a cached
  // entry cannot accumulate duplicate notes.
  const visible = loaded.filter(isVisible).sort((left, right) => left.id.localeCompare(right.id))
  const claimants = visible.filter(entry =>
    isPrivateBot(entry.id) && entry.config?.primary === true && entry.identity !== undefined && entry.error === undefined)
  const winner = claimants[0]
  for (const entry of visible) {
    entry.primary = winner !== undefined && entry === winner
    entry.warnings = entry.warnings.filter(warning => !warning.startsWith('primary ignored:'))
    if (isPrivateBot(entry.id) && entry.config?.primary === true && entry.primary === false && entry.error === undefined) {
      entry.warnings.push(`primary ignored: bot "${winner!.id}" is the effective primary`)
    }
  }
  return { bots: visible, warnings }
}

/**
 * Derive a legal manual bot id base slug from a display name, falling back to
 * `bot-<6 lowercase hex>` when the name contains no ASCII alphanumerics.
 */
export function slugifyBotName(
  name: string,
  randomHex: (bytes: number) => string = bytes => randomBytes(bytes).toString('hex'),
): string {
  const slug = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, MAX_BOT_ID_LENGTH)
    .replace(/-+$/gu, '')
  return slug !== '' ? slug : `bot-${randomHex(3)}`
}

/** Append `-<4 lowercase hex>` while keeping the resulting id within 32 chars. */
export function suffixedBotId(base: string, hex4: string): string {
  const maxPrefix = MAX_BOT_ID_LENGTH - hex4.length - 1
  const prefix = base.slice(0, maxPrefix).replace(/-+$/gu, '') || 'bot'
  return `${prefix}-${hex4}`
}

/**
 * Allocate a legal manual bot id from `name`, avoiding existing directories in
 * both roots and any reserved namespace ids.
 */
export async function resolveAvailableBotId(
  roots: BotAgentRoots,
  name: string,
  isReserved: (id: string) => boolean = () => false,
  randomHex: (bytes: number) => string = bytes => randomBytes(bytes).toString('hex'),
): Promise<string> {
  const base = slugifyBotName(name, randomHex)
  const isFree = async (candidate: string): Promise<boolean> => {
    if (!MANUAL_ID_PATTERN.test(candidate) || isReserved(candidate)) return false
    try {
      await assertBotIdAvailable(roots, candidate)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw error
    }
  }
  if (await isFree(base)) return base
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const candidate = suffixedBotId(base, randomHex(2))
    if (await isFree(candidate)) return candidate
  }
  throw new Error('Could not allocate an available bot id')
}

/**
 * Race-safe id availability check over both roots. Any existing directory
 * counts, including an invalid definition; nothing is read or overwritten.
 */
export async function assertBotIdAvailable(roots: BotAgentRoots, id: string): Promise<void> {
  if (!ID_PATTERN.test(id)) throw new Error(`id must match ${BOT_ID_PATTERN}`)
  for (const root of [roots.workspace, roots.device]) {
    const path = join(root, id)
    const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (existing !== undefined) throw Object.assign(new Error(`bot "${id}" already exists`), { code: 'EEXIST' })
  }
}

/**
 * Create one bot directory without overwriting anything. `mkdir` is the
 * exclusive step, and both files use the exclusive `wx` flag; a partial
 * failure never replaces an existing definition.
 */
export async function createBotDirectory(
  directory: string,
  identity: BotAgentIdentity,
  primary = true,
  tools: Partial<Record<BotPermission, boolean>> = {},
): Promise<void> {
  const identityText = formatIdentity(identity)
  // Validate exactly what will be written, before the first file exists.
  parseIdentity(identityText)
  // `mkdir` is the exclusive step: a concurrent creation fails here and its
  // directory is never removed by this caller.
  await mkdir(directory)
  try {
    await writeFile(
      join(directory, 'bot.json'),
      `${JSON.stringify({
        primary,
        tools,
      }, null, 2)}\n`,
      { encoding: 'utf-8', flag: 'wx', mode: 0o600 },
    )
    await writeFile(join(directory, IDENTITY_FILE), identityText, {
      encoding: 'utf-8',
      flag: 'wx',
      mode: 0o600,
    })
    await mkdir(join(directory, 'memory'))
  } catch (error) {
    // Only this call's own partial directory is cleaned up.
    await rm(directory, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}
