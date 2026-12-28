import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { lstat, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { resolveWrenyardConfigRoot } from '@wrenyard/paths'

// This directory contains active worktree ownership records. Keep its on-disk location.
export const WORKTREE_METADATA_DIR = '.foreman'

const DIRECTORY_RULES = new Map([
  ['pet', 'legacy desktop companion state'],
  ['gdbg', 'legacy debugger state'],
  ['gdbg-state', 'legacy debugger state'],
  ['gdbg-states', 'legacy debugger state'],
  ['gdbg-tasks', 'legacy debugger tasks'],
  ['deliveries', 'legacy delivery state'],
  ['workflow-blobs', 'legacy workflow data'],
  ['icon-previews', 'legacy icon previews'],
  ['runtime/circuits', 'legacy runtime circuits'],
  ['runtime/gdbg', 'legacy debugger runtime'],
  ['runtime/opencode-codebuddy', 'legacy direct execution runtime'],
  ['runtime/locks', 'legacy runtime locks'],
  ['state', 'legacy graph and component snapshots'],
  ['components', 'legacy execution components'],
  ['dispatch-condition', 'legacy task dispatch conditions'],
  ['clients/codebuddy', 'legacy direct execution sessions'],
  ['clients/codex', 'legacy direct execution sessions'],
  ['clients/grok', 'legacy direct execution sessions'],
  ['clients/pi', 'legacy direct execution sessions'],
  ['workspace-todos', 'legacy workspace todos'],
  ['providers', 'legacy provider migration state'],
])
const FILE_RULES = new Map([
  ['foreman.db', 'empty legacy database'],
  ['daemon-run.nohup.log', 'legacy daemon log'],
  ['runtime/claude-app.json', 'legacy runtime configuration'],
  ['schedules.json', 'legacy session schedules'],
])
const RETAINED_STATE = new Set([
  'daemon.lock', 'active-slot.json', 'slots', 'router', 'runs', 'worktrees', 'worker-tmp', 'evidence', 'ticket-chats',
  'ticket-sessions', 'session', 'sessions', 'channels', 'bot-agents', 'logs', 'routines.json', 'routines-history',
  'legacy-cleanup-v1.done',
])
const MIXED_STATE = new Set(['runtime', 'clients', 'artifacts', 'todos'])
const WORKSPACE_HASH = /^[0-9a-f]{12}$/u
// The retired task writer reserved this exact per-run directory format.
const TASK_ARTIFACT_DIR = /^task_[0-9a-f]{8}$/u
const LEGACY_CONFIG_FIELDS = ['tasks', 'providerMigration', 'routing', 'gateway', 'daily_session'] as const

function stateRule(parts: string[]): { kind: 'directory' | 'file'; reason: string } | undefined {
  const name = parts.join('/')
  const directory = DIRECTORY_RULES.get(name)
  if (directory) return { kind: 'directory', reason: directory }
  const file = FILE_RULES.get(name)
  if (file) return { kind: 'file', reason: file }
  if (parts.length === 2 && parts[0] === 'artifacts' && TASK_ARTIFACT_DIR.test(parts[1])) {
    return { kind: 'directory', reason: 'legacy task run artifacts' }
  }
  if (parts.length === 3 && parts[0] === 'todos' && WORKSPACE_HASH.test(parts[1]) && parts[2] === 'daemon') {
    return { kind: 'directory', reason: 'legacy public todo dispatch state' }
  }
}

/** Attribute the contents of allowlisted state paths to the historical usage bucket. */
export function isLegacyStateUsage(parts: string[]): boolean {
  return parts.slice(0, 3).some((_, index) => stateRule(parts.slice(0, index + 1)) !== undefined)
}

export interface LegacyEntry {
  path: string
  root: string
  action: 'remove' | 'archive-config' | 'report'
  reason: string
  stats?: Stats
  rootStats?: Stats
}

async function statIfPresent(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function list(root: string, parts: string[] = []): Promise<string[]> {
  const path = join(root, ...parts)
  return (await statIfPresent(path))?.isDirectory() ? (await readdir(path)).sort() : []
}

function retainedState(parts: string[]): boolean {
  if (parts[0] === 'todos' && parts.length === 3) return /^[a-f0-9]{8}\.json$/u.test(parts[2])
  return parts.length === 1 && (RETAINED_STATE.has(parts[0]) || /^wrenyard\.db(?:-|$)|^web-push-.*\.json$/u.test(parts[0]))
}

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

async function tryRealpath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return path
  }
}

async function overlapsConfig(root: string, path: string, configPath?: string): Promise<boolean> {
  const configRoot = await tryRealpath(resolveWrenyardConfigRoot())
  if (isWithin(path, configRoot) || (root === configRoot && path === join(root, 'providers'))) return true
  return configPath !== undefined && isWithin(path, await tryRealpath(configPath))
}

async function collectState(root: string, includeProtected: boolean, configPath?: string): Promise<LegacyEntry[]> {
  const entries: LegacyEntry[] = []
  const rootStats = await statIfPresent(root)
  if (!rootStats?.isDirectory()) return entries
  async function visit(parts: string[]) {
    const path = join(root, ...parts)
    const stats = await statIfPresent(path)
    if (!stats) return
    const rule = stateRule(parts)
    const inspectChildren = (parts.length === 1 && MIXED_STATE.has(parts[0]))
      || (parts.length === 2 && parts[0] === 'todos' && WORKSPACE_HASH.test(parts[1]))
    if (inspectChildren && stats.isDirectory()) {
      for (const name of await list(root, parts)) await visit([...parts, name])
    } else if (rule || includeProtected) {
      let reason = retainedState(parts) ? 'active Wrenyard state; protected' : 'outside the legacy allowlist; protected'
      if (stats.isSymbolicLink()) reason = 'path is a symlink; protected'
      else if (rule) reason = stateRefusal(stats, parts, rule.kind) ?? (await overlapsConfig(root, path, configPath)
        ? 'path contains user configuration; protected' : rule.reason)
      entries.push({ path, root, stats, rootStats, action: rule && reason === rule.reason ? 'remove' : 'report', reason })
    } else if (inspectChildren && stats.isSymbolicLink()) {
      entries.push({ path, root, action: 'report', reason: 'path is a symlink; protected' })
    }
  }
  for (const name of await list(root)) await visit([name])
  return entries
}

function stateRefusal(stats: Stats, parts: string[], kind: 'directory' | 'file'): string | undefined {
  if (kind === 'directory' ? !stats.isDirectory() : !stats.isFile()) return `expected a regular ${kind}; protected`
  if (parts[0] === 'foreman.db' && stats.size !== 0) return 'legacy database is nonempty; protected'
}

async function readLegacyConfig(path: string): Promise<{ original: Buffer; data: Record<string, unknown>; fields: string[] }> {
  const original = await readFile(path)
  const text = original.toString('utf8').trim()
  const data: unknown = text ? JSON.parse(text) : {}
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error('expected a JSON object')
  return { original, data: data as Record<string, unknown>, fields: LEGACY_CONFIG_FIELDS.filter(key => Object.hasOwn(data, key)) }
}

async function collectConfig(configPath: string | undefined): Promise<LegacyEntry[]> {
  const requested = resolveWrenyardConfigRoot()
  const info = await statIfPresent(requested)
  if (!info) return []
  if (info.isSymbolicLink()) return [{ path: requested, root: dirname(requested), action: 'report', reason: 'config root is a symlink; protected' }]
  const root = await realpath(requested)
  const active = resolve(configPath ?? join(requested, 'config.json'))
  const defaultPath = join(requested, 'config.json')
  const entries: LegacyEntry[] = []
  async function visit(parts: string[]) {
    const path = join(root, ...parts)
    const stats = await statIfPresent(path)
    if (!stats) return
    if (parts.length === 1 && parts[0] === 'providers' && stats.isDirectory()) {
      for (const name of await list(root, parts)) await visit([...parts, name])
      return
    }
    const entry: LegacyEntry = { path, root, stats, rootStats: info, action: 'report', reason: 'user configuration, backup or unknown entry; protected' }
    if (stats.isSymbolicLink()) entry.reason = 'path is a symlink; protected'
    else if (path === join(root, 'config.json') && stats.isFile() && active === defaultPath) {
      try {
        const { fields } = await readLegacyConfig(path)
        entry.reason = fields.length ? `back up config, then remove fields: ${fields.join(', ')}` : 'config has no legacy fields; protected'
        if (fields.length) entry.action = 'archive-config'
      } catch {
        entry.reason = 'config could not be read as a JSON object; protected'
      }
    }
    entries.push(entry)
  }
  for (const name of await list(root)) await visit([name])
  if (active !== defaultPath && !entries.some(entry => entry.path === active)) {
    entries.push({ path: active, root, action: 'report', reason: 'custom config path outside the allowlist; protected' })
  }
  return entries
}

export async function collectLegacyEntries(stateRoot: string, configPath?: string, startup = false): Promise<LegacyEntry[]> {
  const entries = await collectState(stateRoot, !startup, configPath)
  if (!startup) entries.push(...await collectConfig(configPath))
  return entries
}

function sameIdentity(before: Stats | undefined, after: Stats | undefined): after is Stats {
  return !!before && !!after && before.dev === after.dev && before.ino === after.ino
    && before.uid === after.uid && before.birthtimeMs === after.birthtimeMs
}

async function inspectLegacyEntry(entry: LegacyEntry, parts: string[]): Promise<Stats | undefined> {
  let path = entry.root
  const root = await statIfPresent(path)
  if (!sameIdentity(entry.rootStats, root) || !root.isDirectory() || await tryRealpath(path) !== path) return
  let stats = root
  for (const part of parts) {
    if (!stats.isDirectory()) return
    path = join(path, part)
    const child = await statIfPresent(path)
    if (!child || child.isSymbolicLink() || child.dev !== root.dev) return
    stats = child
  }
  if (sameIdentity(entry.stats, stats)) return stats
}

export async function applyLegacyEntry(
  entry: LegacyEntry, now: Date, configPath?: string, canRemove?: () => Promise<boolean>,
): Promise<string | undefined> {
  const { path, root } = entry
  const rel = relative(root, path)
  const parts = rel.split(sep)
  if (!rel || parts[0] === '..' || isAbsolute(rel) || entry.action === 'report') return
  const stats = await inspectLegacyEntry(entry, parts)
  if (!stats) return
  const unchanged = async () => {
    const current = await inspectLegacyEntry(entry, parts)
    return current?.ctimeMs === stats.ctimeMs && (!canRemove || await canRemove())
  }
  if (entry.action === 'archive-config' && rel === 'config.json' && stats.isFile()) {
    const { original, data, fields } = await readLegacyConfig(path)
    if (!fields.length || !await unchanged()) return
    const stamp = now.toISOString().replace(/[:.]/gu, '-')
    const backup = `${basename(path)}.bak-${stamp}-${randomUUID()}-legacy`
    await writeFile(join(root, backup), original, { flag: 'wx', mode: 0o600, flush: true })
    for (const field of fields) delete data[field]
    const temporary = join(root, `.config.${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
      if (!await unchanged()) return
      await rename(temporary, path)
    } finally {
      await rm(temporary, { force: true })
    }
    return `removed ${fields.length} legacy config fields after backup to ${backup}`
  }
  const rule = stateRule(parts)
  if (entry.action !== 'remove' || !rule || stateRefusal(stats, parts, rule.kind) || await overlapsConfig(root, path, configPath)) return
  if (stats.isDirectory() && await hasUnsafeChild(path, stats.dev)) return
  if (!await unchanged()) return
  await rm(path, { recursive: stats.isDirectory() })
  return `removed ${rule.reason}`
}

async function hasUnsafeChild(path: string, device: number): Promise<boolean> {
  for (const name of await readdir(path)) {
    const child = join(path, name)
    const stats = await lstat(child)
    if (stats.isSymbolicLink() || stats.dev !== device || (stats.isDirectory() && await hasUnsafeChild(child, device))) return true
  }
  return false
}

export function isLegacyDatabaseConfined(stateRoot: string, dbPath: string): boolean {
  const device = lstatSync(stateRoot).dev
  return ['', '-wal', '-shm', '-journal'].every(suffix => {
    try {
      const stats = lstatSync(dbPath + suffix)
      return stats.isFile() && stats.dev === device && stats.nlink === 1
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      throw error
    }
  })
}

/** Prepare the one-time filesystem pass while the daemon holds its startup lock. */
export async function beginLegacyStateCleanup(stateRoot: string, configPath?: string) {
  const root = await realpath(stateRoot)
  const rootStats = await lstat(root)
  const marker = join(root, 'legacy-cleanup-v1.done')
  const existing = await statIfPresent(marker)
  if (existing?.isFile()) return
  if (existing) throw new Error('legacy cleanup marker is not a regular file')
  let removed = 0
  let protectedCount = 0
  let failed = 0
  const now = new Date()
  for (const entry of await collectLegacyEntries(root, configPath, true)) {
    try {
      if (entry.action === 'remove' && await applyLegacyEntry(entry, now, configPath)) removed++
      else protectedCount++
    } catch {
      failed++
    }
  }
  return {
    removed, protected: protectedCount, failed,
    async complete() {
      if (await realpath(stateRoot) !== root || !sameIdentity(rootStats, await lstat(root))) throw new Error('state root changed during legacy cleanup')
      await writeFile(marker, `${now.toISOString()}\n`, { flag: 'wx', mode: 0o600, flush: true })
    },
  }
}
