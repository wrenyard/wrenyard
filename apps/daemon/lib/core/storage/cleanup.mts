import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, realpath, rm } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { resolveWrenyardRouterDir, resolveWrenyardStateRoot, resolveWrenyardTodosDir, workspaceHash } from '@wrenyard/paths'
import { LEGACY_BOT_SLOTS } from '@wrenyard/protocol'
import { BOT_ID_PATTERN } from '@wrenyard/protocol/agent'
import { canPlanTicket, currentTicketStatus, TICKET_TYPES, type TicketType } from '@wrenyard/protocol/common'
import { STORAGE_CLEANUP_CATEGORIES } from '@wrenyard/protocol/storage'
import { KEY_PATTERN } from '../ticket/persistence.mts'
import { ticketAttachmentRetentionDays } from '../ticket/attachments.mts'
import { DAEMON_LOG_ARCHIVE_RE, writeDaemonLog } from '../../daemon/daemon-log.mts'
import { loadWorktreeRootConfig } from '../../config/reader.mts'
import { managedWorktreeRoots, matchesWorktreePath, type ManagedWorktreeRoot } from '../../config/worktree-roots.mts'
import { getDb, runIncrementalVacuum } from '../../db/connection.mts'
import type { WrenyardDatabase } from '../../db/types.mts'
import { applyLegacyEntry, collectLegacyEntries, WORKTREE_METADATA_DIR, type LegacyEntry } from './legacy-state.mts'
import { ProjectManager, wrenyardWorkspaceFromEnv } from '../project/manager.mts'
import type {
  CleanupPreviewResult,
  CleanupRunResult,
  StorageCleanupCategoryId,
  StorageCleanupCategorySummary,
  StorageCleanupOutcome,
  StorageCleanupPathEvidence,
  StorageCleanupPolicy,
  StorageCleanupRunRecord,
} from '../../protocol/methods/storage.mts'

/**
 * Conservative managed-artifact cleanup for the Wrenyard state root.
 *
 * Filesystem cleanup removes only entries whose ownership and
 * inactivity are proven from durable evidence: an owned
 * `.wrenyard-artifact.json` closed-log or debug marker whose writer/owner is
 * gone, a rotated or inactive top-level log, or a terminal `.wrenyard-run.json` run home whose recorded child
 * processes are gone. Acceptance evidence requires a completed ticket and
 * todo with no router slot lease. Ticket attachments require the ticket record
 * of the served workspace and an age past the window of the ticket type;
 * archived binaries expire by age. Worktree removal belongs to ticket delivery.
 * Normal retention applies first. The lower floor applies only when the category
 * exceeds its byte target. Nothing younger than the floor is ever removed.
 * `previewManagedCleanup` never writes; `runManagedCleanup` records a durable
 * audit row before any deletion and revalidates every path before removal.
 * The scanner never follows a symlink and refuses any path
 * whose ancestry is not confined by the real state root.
 */

const MIB = 1024 * 1024
const DAY_MS = 86_400_000
const CLEANUP_INTERVAL_MS = 6 * 60 * 60_000
const PI_RUN_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u

const ACTIVE_LOG_FILES = new Set(['daemon.log', 'daemon.stdout.log', 'daemon.stderr.log', 'cloudflared.log'])
const SLOT_LOG_RE = /^daemon[.-](red|green|blue)(?:[.-](?:stdout|stderr))?\.log$/u

/** Client families recognized by managed cleanup of historical run homes. */
const RUN_HOME_FAMILIES = ['opencode', 'codebuddy', 'pi', 'grok', 'kimi'] as const

/** Marker written inside an owned per-run client home. */
const RUN_MARKER_FILE = '.wrenyard-run.json'
/** Marker written inside a managed closed-log or debug artifact directory. */
const ARTIFACT_MARKER_FILE = '.wrenyard-artifact.json'
/** State-root debug directories are recognized only by this prefix plus a marker. */
const DEBUG_DIRECTORY_PREFIX = 'gdbg-'
/** Closed logs live under the managed per-directory `logs/closed/<id>` layout. */
const CLOSED_LOG_DIRECTORY = 'closed'

const WORKTREE_ID_RE = /^[A-Za-z0-9_-]{8}$/u
/** Ticket attachments live in `<state>/attachments/<wsHash>/<KEY>/`; `_archive` holds other binaries moved out of a workspace for seven days. */
const ATTACHMENTS_DIRECTORY = 'attachments'
const ATTACHMENT_ARCHIVE_DIR = '_archive'
const ATTACHMENT_ARCHIVE_RETENTION_DAYS = 7
const ATTACHMENT_NAMESPACE_RE = /^[0-9a-f]{12}$/u


/**
 * Per-category retention/capacity policy. `removes: true` marks a category the
 * service may actually delete from, and only for entries whose ownership and
 * inactivity are proven. `clients` run homes are reclaimed as soon as they are
 * terminal and their recorded processes are gone (retention 0), with no
 * artificial waiting period.
 */
const CLEANUP_CATEGORY_POLICIES = {
  logs: { retentionDays: 7, minimumRetentionDays: 1, targetBytes: 256 * MIB, removes: true },
  evidence: { retentionDays: 7, minimumRetentionDays: 7, targetBytes: 512 * MIB, removes: true },
  // Each candidate carries the window of its ticket type: execution tickets 7 days, Stories and Epics 30 days; archived binaries 7 days.
  attachments: { retentionDays: 7, minimumRetentionDays: 7, targetBytes: 512 * MIB, removes: true },
  worktrees: { retentionDays: 7, minimumRetentionDays: 7, targetBytes: 5 * 1024 * MIB, removes: false },
  debug: { retentionDays: 7, minimumRetentionDays: 1, targetBytes: 1024 * MIB, removes: true },
  clients: { retentionDays: 0, minimumRetentionDays: 0, targetBytes: 1024 * MIB, removes: true },
  // The target is advisory. Database compaction uses the full telemetry window.
  database: { retentionDays: 31, minimumRetentionDays: 31, targetBytes: 300 * MIB, removes: true },
  artifacts: { retentionDays: 0, minimumRetentionDays: 0, targetBytes: 0, removes: false },
  'ticket-chats': { retentionDays: 7, minimumRetentionDays: 7, targetBytes: 512 * MIB, removes: true },
  'ticket-sessions': { retentionDays: 7, minimumRetentionDays: 7, targetBytes: 512 * MIB, removes: true },
  'bot-agents': { retentionDays: 7, minimumRetentionDays: 7, targetBytes: 512 * MIB, removes: true },
  sessions: { retentionDays: 7, minimumRetentionDays: 7, targetBytes: 512 * MIB, removes: false },
  legacy: { retentionDays: 0, minimumRetentionDays: 0, targetBytes: 0, removes: true },
} satisfies Record<StorageCleanupCategoryId, Omit<StorageCleanupPolicy['categories'][number], 'id'>>

export const MANAGED_CLEANUP_POLICY: StorageCleanupPolicy = {
  categories: STORAGE_CLEANUP_CATEGORIES.map(id => ({ id, ...CLEANUP_CATEGORY_POLICIES[id] })),
}

/** Small valid-JSON marker that replaces a compacted event payload. */
const RETENTION_EVENT_MARKER = JSON.stringify({ schema_version: 'wrenyard.event.v1', retention: 'compacted' })
/** Event rows selected per keyset batch during a retention pass. */
const DB_EVENT_BATCH_ROWS = 25
/** Execution rows selected per keyset batch during a retention pass. */
/** Soft byte budget for one retention batch, when row sizes are measurable. */
const DB_BATCH_BYTE_BUDGET = 4 * MIB
/** Freelist pages reclaimed per incremental_vacuum chunk. */
const DB_VACUUM_PAGE_CHUNK = 64

export interface ManagedCleanupOptions {
  /** Injected clock; defaults to `new Date()`. */
  now?: Date
  /** Override the state root; defaults to the resolved Wrenyard state root. */
  stateRoot?: string
  /** Authoritative config path of the serving daemon. */
  configPath?: string
  /** Injected database; defaults to the process database when initialized. */
  db?: WrenyardDatabase
  /** Injected project manager; defaults to one built from the workspace root or env. */
  projectManager?: ProjectManager
  /** Workspace root for the default project manager; defaults to the workspace env. */
  workspaceRoot?: string
  /** Restrict the operation to these categories. Legacy cleanup requires explicit selection. */
  categories?: StorageCleanupCategoryId[]
  /** Audit attribution for an executed run; defaults to `rpc`. */
  trigger?: string
  /** Cancellation of the caller that requested a cleanup run. */
  signal?: AbortSignal
  /**
   * Override of the database retention window in days. Only a positive finite
   * integer is honoured; 0, negative and non-finite values fall back to the
   * policy default (31).
   */
  retentionDays?: number
}

/**
 * Internal subtype of a candidate within its category. It distinguishes an
 * owned run home from other (future) client state, and a proven closed log or
 * marker-owned debug directory from unrecognized siblings, so the removal path
 * can pick the right proof and never treats a lookalike entry as owned.
 */
type CleanupSubtype = 'run-home' | 'closed-log' | 'log-file' | 'debug-dir' | 'ticket-attachments' | 'archive-entry'

interface RawCandidate {
  id: string
  category: StorageCleanupCategoryId
  path: string
  ownership: string
  logicalBytes: number
  allocatedBytes: number
  /** Estimated reclaimable payload bytes for in-place database compaction. */
  estimatedEligibleBytes?: number
  isDir: boolean
  safe: boolean
  safeReason: string
  ageDays?: number
  subtype?: CleanupSubtype
  record?: SessionRecord
  legacy?: LegacyEntry
  stats?: Stats
  /** This candidate's own retention window in days, when it differs from its category's. */
  retentionDays?: number
}

interface FinalCandidate extends RawCandidate {
  eligible: boolean
  reason: string
  selectedThreshold?: number
}

interface Measure {
  newestMtimeMs?: number
  hasSymlink?: boolean
  hasOtherDevice?: boolean
  logicalBytes: number
  allocatedBytes: number
}

// ─── Process liveness + ownership markers ───────────────────────────

/** Probe result for a process or group. `unknown` is never proof of absence. */
type Liveness = 'dead' | 'alive' | 'unknown'

function isProcessId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/**
 * Probe a PID, or its process group when `group` is set, for liveness. Only
 * `ESRCH` proves the target is gone; `EPERM` and every other error mean the
 * process may still exist, so they protect it. Process groups are not probed
 * on Windows, where there is no reliable tree identity.
 */
function probeLiveness(pid: number | undefined, group = false): Liveness {
  if (!isProcessId(pid)) return 'unknown'
  if (group && process.platform === 'win32') return 'unknown'
  try {
    process.kill(group ? -pid : pid, 0)
    return 'alive'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'unknown'
  }
}

function describeLiveness(liveness: Liveness): string {
  return liveness === 'alive' ? 'still live' : 'not provably gone'
}

/** `.wrenyard-run.json` as written by the owned run-home lifecycle (version 1). */
interface RunMarker {
  version: 1
  client_family: 'opencode' | 'codebuddy' | 'pi' | 'kimi'
  run_id: string
  state: 'active' | 'done' | 'failed'
  created_at: string
  finished_at?: string
  owner_pid?: number
  launch_phase?: 'prepared' | 'spawning' | 'running'
  child_pid?: number
  child_pgid?: number
}

const RUN_LAUNCH_PHASES: readonly string[] = ['prepared', 'spawning', 'running']

/**
 * Validate an already-parsed run-home marker. Markers written before process
 * provenance existed lack `owner_pid`/`launch_phase` and remain valid, so a
 * missing identity is unproven rather than proof that no process ran.
 */
function parseRunMarker(value: unknown): RunMarker | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const marker = value as Record<string, unknown>
  if (marker.version !== 1) return undefined
  if (marker.client_family !== 'opencode' && marker.client_family !== 'codebuddy' && marker.client_family !== 'pi' && marker.client_family !== 'kimi') return undefined
  if (typeof marker.run_id !== 'string' || marker.run_id === '') return undefined
  if (marker.state !== 'active' && marker.state !== 'done' && marker.state !== 'failed') return undefined
  if (typeof marker.created_at !== 'string' || !Number.isFinite(Date.parse(marker.created_at))) return undefined
  if (marker.finished_at !== undefined && (typeof marker.finished_at !== 'string' || !Number.isFinite(Date.parse(marker.finished_at)))) {
    return undefined
  }
  for (const key of ['owner_pid', 'child_pid', 'child_pgid'] as const) {
    if (marker[key] !== undefined && !isProcessId(marker[key])) return undefined
  }
  if (marker.launch_phase !== undefined && !RUN_LAUNCH_PHASES.includes(marker.launch_phase as string)) return undefined
  return marker as unknown as RunMarker
}

/**
 * Why a run home cannot yet be reclaimed, or `undefined` when it can. A
 * terminal marker is reclaimed as soon as its recorded child processes are
 * gone; `prepared` means no child was spawned, `spawning` is an ambiguous
 * crash window, and a missing owner identity is never treated as proof of
 * death.
 */
function runHomeBlockReason(marker: RunMarker): string | undefined {
  if (marker.state === 'done' || marker.state === 'failed') {
    if (marker.finished_at === undefined) return 'terminal run home has no finish time; protected'
    if (marker.child_pid !== undefined) {
      const child = probeLiveness(marker.child_pid)
      if (child !== 'dead') return `recorded child process is ${describeLiveness(child)}; protected`
    }
    if (marker.child_pgid !== undefined) {
      const group = probeLiveness(marker.child_pgid, true)
      if (group !== 'dead') return `recorded child process group is ${describeLiveness(group)}; protected`
    }
    return undefined
  }

  if (marker.launch_phase === 'prepared') {
    if (marker.owner_pid === undefined) return 'active run home has no owner identity; protected'
    const owner = probeLiveness(marker.owner_pid)
    if (owner !== 'dead') return `owning process is ${describeLiveness(owner)}; protected`
    return undefined
  }
  if (marker.launch_phase === 'running') {
    if (process.platform === 'win32') {
      return 'running run home cannot be recovered on this platform without reliable process-tree proof; protected'
    }
    if (marker.owner_pid === undefined || marker.child_pid === undefined) {
      return 'running run home has incomplete process provenance; protected'
    }
    const owner = probeLiveness(marker.owner_pid)
    if (owner !== 'dead') return `owning process is ${describeLiveness(owner)}; protected`
    const child = probeLiveness(marker.child_pid)
    if (child !== 'dead') return `child process is ${describeLiveness(child)}; protected`
    if (marker.child_pgid !== undefined) {
      const group = probeLiveness(marker.child_pgid, true)
      if (group !== 'dead') return `child process group is ${describeLiveness(group)}; protected`
    }
    return undefined
  }
  return 'active run home is in an unrecoverable launch phase; protected'
}

/**
 * `.wrenyard-artifact.json` as written for a managed closed log directory
 * (`logs/closed/<id>`) or a managed debug directory (`gdbg-*`). The marker, not
 * the entry name, is what establishes ownership.
 */
interface ArtifactMarker {
  version: 1
  kind: 'log' | 'debug'
  state: 'done' | 'failed'
  producer: 'wrenyard'
  created_at: string
  finished_at: string
  owner_pid?: number
  closed?: boolean
}

function parseArtifactMarker(value: unknown, kind: 'log' | 'debug'): ArtifactMarker | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const marker = value as Record<string, unknown>
  if (marker.version !== 1) return undefined
  if (marker.kind !== kind) return undefined
  if (marker.producer !== 'wrenyard') return undefined
  if (marker.state !== 'done' && marker.state !== 'failed') return undefined
  if (typeof marker.created_at !== 'string' || !Number.isFinite(Date.parse(marker.created_at))) return undefined
  if (typeof marker.finished_at !== 'string' || !Number.isFinite(Date.parse(marker.finished_at))) return undefined
  if (marker.owner_pid !== undefined && !isProcessId(marker.owner_pid)) return undefined
  if (marker.closed !== undefined && typeof marker.closed !== 'boolean') return undefined
  return marker as unknown as ArtifactMarker
}

type MarkerRead =
  | { status: 'ok'; value: unknown }
  | { status: 'absent' }
  | { status: 'invalid' }

/** Read an ownership marker only through validated, symlink-free ancestry. */
async function readMarker(stateRoot: string, markerPath: string): Promise<MarkerRead> {
  const inspection = await inspectPath(stateRoot, markerPath)
  if (inspection.missing) return { status: 'absent' }
  if (inspection.error !== undefined || inspection.stats === undefined || !inspection.stats.isFile()) {
    return { status: 'invalid' }
  }
  try {
    const text = await readFile(markerPath, 'utf8')
    const current = await inspectPath(stateRoot, markerPath)
    if (current.error || !sameIdentity(inspection.stats, current.stats) || current.stats.ctimeMs !== inspection.stats.ctimeMs) {
      return { status: 'invalid' }
    }
    return { status: 'ok', value: JSON.parse(text) as unknown }
  } catch {
    return { status: 'invalid' }
  }
}

// ─── Filesystem helpers ─────────────────────────────────────────────

interface PathInspection {
  stats?: Stats
  missing?: boolean
  error?: string
  /** Set when the refusal is specifically a symlink on the inspected path. */
  symlink?: boolean
}

function isMissingError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT'
}

/** Validate every path component from the canonical root without following links. */
async function inspectPath(stateRoot: string, absolute: string, device?: number): Promise<PathInspection> {
  if (!isAbsolute(absolute)) return { error: 'path is not absolute' }
  const rel = relative(stateRoot, resolve(absolute))
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return { error: 'path is not a strict descendant of the state root' }
  }

  const components = rel.split(sep)
  let current = stateRoot
  try {
    if (!(await lstat(current)).isDirectory()) return { error: 'root is not a directory' }
  } catch (error) {
    return isMissingError(error) ? { missing: true } : { error: 'root inspection failed' }
  }
  for (let index = 0; index < components.length; index += 1) {
    current = join(current, components[index] as string)
    let stats: Stats
    try {
      stats = await lstat(current)
    } catch (error) {
      return isMissingError(error) ? { missing: true } : { error: 'path inspection failed' }
    }
    const leaf = index === components.length - 1
    if (stats.isSymbolicLink()) {
      return leaf
        ? { stats, error: 'candidate is a symlink', symlink: true }
        : { error: 'path ancestry contains a symlink', symlink: true }
    }
    if (device !== undefined && stats.dev !== device) return { error: 'path crosses a filesystem boundary' }
    if (!leaf && !stats.isDirectory()) return { error: 'path ancestry contains a non-directory' }
    if (leaf) return { stats }
  }
  return { error: 'path inspection failed' }
}

interface DirectoryListing {
  names: string[]
  /** Symlink refusal for the directory itself; the caller records it protected. */
  symlinkReason?: string
}

/**
 * List a managed directory only through validated, symlink-free ancestry. A
 * symlink on the directory's own path is returned to the caller so that single
 * entry is reported protected and the rest of the run continues; every other
 * inspection failure still throws, so metadata and genuine filesystem errors
 * keep failing closed instead of silently shrinking the inventory.
 */
async function listDirectory(stateRoot: string, path: string): Promise<DirectoryListing> {
  const inspection = await inspectPath(stateRoot, path)
  if (inspection.missing) return { names: [] }
  if (inspection.error !== undefined) {
    if (inspection.symlink === true) return { names: [], symlinkReason: inspection.error }
    throw new Error(inspection.error)
  }
  if (inspection.stats === undefined || !inspection.stats.isDirectory()) {
    throw new Error('directory inspection failed')
  }
  return { names: await readdir(path) }
}

const MEASURE_PATH_CONCURRENCY = 16

/** Recursively measure a validated path without following symlinks. */
async function measurePath(path: string, device: number): Promise<Measure> {
  const result: Measure = { logicalBytes: 0, allocatedBytes: 0 }
  const stack: string[] = [path]
  const inFlight = new Set<Promise<void>>()
  let firstError: { error: unknown } | undefined

  const measureEntry = async (current: string): Promise<void> => {
    if (cleanupStopRequested) throw new Error('cleanup interrupted by daemon shutdown')
    const stats = await lstat(current)
    if (stats.dev !== device) {
      result.hasOtherDevice = true
      return
    }
    result.newestMtimeMs = Math.max(result.newestMtimeMs ?? -Infinity, stats.mtimeMs)
    result.logicalBytes += stats.size
    result.allocatedBytes += stats.blocks * 512
    if (stats.isSymbolicLink()) result.hasSymlink = true
    else if (stats.isDirectory()) {
      const names = await readdir(current)
      if (!sameIdentity(stats, await lstat(current))) throw new Error('directory changed during inventory')
      for (const name of names) stack.push(join(current, name))
    }
  }

  while (firstError === undefined) {
    while (inFlight.size < MEASURE_PATH_CONCURRENCY && stack.length > 0) {
      const current = stack.pop() as string
      const task = measureEntry(current).then(
        () => {
          inFlight.delete(task)
        },
        (error: unknown) => {
          inFlight.delete(task)
          if (firstError === undefined) firstError = { error }
        },
      )
      inFlight.add(task)
    }
    if (inFlight.size === 0) break
    await Promise.race(inFlight)
  }

  if (inFlight.size > 0) await Promise.allSettled([...inFlight])
  if (firstError !== undefined) throw firstError.error
  return result
}

async function inspectAndMeasure(stateRoot: string, path: string): Promise<{ stats?: Stats; measure?: Measure; reason?: string }> {
  const inspection = await inspectPath(stateRoot, path)
  if (inspection.missing) return { reason: 'path is missing' }
  if (inspection.error !== undefined) {
    return {
      ...(inspection.stats === undefined ? {} : { stats: inspection.stats }),
      ...(inspection.stats?.isSymbolicLink()
        ? { measure: { logicalBytes: inspection.stats.size, allocatedBytes: inspection.stats.blocks * 512 } }
        : {}),
      reason: inspection.error,
    }
  }
  if (inspection.stats === undefined) return { reason: 'path inspection failed' }
  try {
    const measure = await measurePath(path, inspection.stats.dev)
    return { stats: inspection.stats, measure, ...(measure.hasOtherDevice && { reason: 'path crosses a filesystem boundary; protected' }) }
  } catch {
    return { stats: inspection.stats, reason: 'path contents could not be inspected; protected' }
  }
}

function sameIdentity(before: Stats | undefined, after: Stats | undefined): after is Stats {
  return !!before && !!after && before.dev === after.dev && before.ino === after.ino
    && before.uid === after.uid && before.birthtimeMs === after.birthtimeMs
}

function ageDaysFromIso(value: string | null | undefined, now: Date): number | undefined {
  if (!value) return undefined
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed)) return undefined
  return (now.getTime() - parsed) / 86_400_000
}

function describeAge(days: number | undefined): string {
  return days === undefined ? 'unknown age' : `age ${days.toFixed(1)}d`
}

// ─── Database helpers ───────────────────────────────────────────────

function tryGetDb(injected: WrenyardDatabase | undefined): WrenyardDatabase | undefined {
  if (injected !== undefined) return injected
  try {
    return getDb()
  } catch {
    return undefined
  }
}

/**
 * The shared retention window, used identically by preview and run so an
 * automatic scheduled pass and a manual RPC pass agree. Only a positive finite
 * integer override is honoured; anything else falls back to the policy default.
 */
function resolveRetentionDays(options: ManagedCleanupOptions): number {
  const policy = MANAGED_CLEANUP_POLICY.categories.find((category) => category.id === 'database')
  const fallback = policy?.retentionDays ?? 31
  const requested = options.retentionDays
  if (requested === undefined) return fallback
  return Number.isFinite(requested) && Number.isInteger(requested) && requested > 0 ? requested : fallback
}

interface DbPageStats {
  pageCount: number
  freelistCount: number
  pageSize: number
}

/** Cheap PRAGMA reads describing the database file footprint. */
async function readDbPageStats(db: WrenyardDatabase): Promise<DbPageStats | undefined> {
  try {
    const row = await db.get<DbPageStats>(`SELECT page_count AS pageCount, freelist_count AS freelistCount, page_size AS pageSize
      FROM pragma_page_count, pragma_freelist_count, pragma_page_size`)
    if (!row) return undefined
    const { pageCount, freelistCount, pageSize } = row
    if (!Number.isFinite(pageCount) || !Number.isFinite(freelistCount) || !Number.isFinite(pageSize)) return undefined
    return { pageCount, freelistCount, pageSize }
  } catch {
    return undefined
  }
}

/** `?, ?, ?` placeholder list for a fixed, small window of bound ids. */
function bindPlaceholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ')
}

/** True when a cleanup path must stop and must not issue another statement. */
function cleanupStopped(db: WrenyardDatabase): boolean {
  return cleanupStopRequested || !cleanupDbUsable(db)
}

interface RetentionInventory {
  interrupted: boolean
  eligibleEvents: number
  estimatedEligibleBytes: number
}

/**
 * Bounded, read-only inventory of retention-eligible rows.
 *
 * Every statement is bounded by a fixed raw-row window instead of a
 * full-table aggregate: the inner selection carries no eligibility predicate
 * and reads only the key — `SELECT id FROM events WHERE id > ? ORDER BY id
 * LIMIT n` using the INTEGER primary key. Eligibility, counts and byte
 * estimates are computed only inside that
 * window's keys. Windows advance through raw rows even when nothing in them
 * matches, and the loop yields to the event loop between windows, honouring
 * the cooperative stop token and the database fence before and after every
 * yield. Only lengths and metadata are read; no payload is materialised in JS.
 *
 * Eligibility and the cutoff match the retention pass exactly, so preview and
 * run agree: a NULL event payload carries no payload and is not eligible.
 * Returns `undefined` when the inventory could not be read at all.
 */
async function scanRetentionInventory(db: WrenyardDatabase, cutoffIso: string): Promise<RetentionInventory | undefined> {
  const inventory: RetentionInventory = {
    interrupted: false,
    eligibleEvents: 0,
    estimatedEligibleBytes: 0,
  }
  try {
    let eventCursor = 0
    for (;;) {
      if (cleanupStopped(db)) {
        inventory.interrupted = true
        return inventory
      }
      const window = await db.query<{ id: number }>(`SELECT id FROM events WHERE id > ? ORDER BY id LIMIT ?`, eventCursor, DB_EVENT_BATCH_ROWS)
      if (cleanupStopped(db)) {
        inventory.interrupted = true
        return inventory
      }
      if (window.length === 0) break
      const ids = window.map((row) => row.id)
      const row = await db.get<{ n: number; bytes: number }>(
        `SELECT COUNT(*) AS n, COALESCE(SUM(MAX(0, OCTET_LENGTH(data) - ?)), 0) AS bytes FROM events
           WHERE id IN (${bindPlaceholders(ids.length)}) AND created_at < ?
             AND execution_id IS NULL AND task_id IS NULL AND type IN ('message','tool_call','tool_result')
             AND data IS NOT NULL AND data != ?`,
        Buffer.byteLength(RETENTION_EVENT_MARKER), ...ids, cutoffIso, RETENTION_EVENT_MARKER,
      )
      inventory.eligibleEvents += row?.n ?? 0
      inventory.estimatedEligibleBytes += row?.bytes ?? 0
      eventCursor = ids[ids.length - 1] as number
    }

    return inventory
  } catch {
    return undefined
  }
}

/**
 * Read-only inventory for the `database` category. Awaits the bounded
 * windowed scan above, so no statement issued by preview or run visits more
 * than a small fixed raw-row window; full row payloads are never
 * materialised.
 */
async function assessDatabase(
  stateRoot: string,
  db: WrenyardDatabase | undefined,
  retentionDays: number,
  now: Date,
): Promise<RawCandidate> {
  const path = join(stateRoot, 'wrenyard.db')
  const ownership = 'database/wrenyard.db'
  if (db === undefined) {
    return protectedCandidate('wrenyard.db', 'database', path, ownership, 'database is unavailable; protected', { logicalBytes: 0, allocatedBytes: 0 })
  }
  const stats = await readDbPageStats(db)
  if (stats === undefined) {
    return protectedCandidate('wrenyard.db', 'database', path, ownership, 'database page stats could not be read; protected', { logicalBytes: 0, allocatedBytes: 0 })
  }
  const allocatedBytes = stats.pageCount * stats.pageSize
  const measure: Measure = { logicalBytes: allocatedBytes, allocatedBytes }
  const cutoffIso = new Date(now.getTime() - retentionDays * 86_400_000).toISOString()
  const inventory = await scanRetentionInventory(db, cutoffIso)
  if (inventory === undefined) {
    return protectedCandidate('wrenyard.db', 'database', path, ownership, 'eligible row inventory could not be read; protected', measure)
  }
  if (inventory.interrupted) {
    return protectedCandidate('wrenyard.db', 'database', path, ownership, 'eligible row inventory was interrupted by daemon shutdown; protected', measure)
  }
  const { eligibleEvents, estimatedEligibleBytes } = inventory
  // ageDays is the retention window itself: the candidate is eligible exactly
  // when rows older than the window exist. finalize treats the database
  // category as eligible only when ageDays >= retentionDays, so reporting the
  // window as the age makes "has eligible rows" the decision.
  const hasEligible = eligibleEvents > 0
  return {
    id: 'wrenyard.db',
    category: 'database',
    path,
    ownership,
    logicalBytes: allocatedBytes,
    allocatedBytes,
    estimatedEligibleBytes,
    isDir: false,
    safe: true,
    safeReason: `${eligibleEvents} event payloads older than ${retentionDays}d (≈${estimatedEligibleBytes} B)`,
    ageDays: hasEligible ? retentionDays : 0,
  }
}

// ─── Category assessment ────────────────────────────────────────────

function protectedCandidate(
  id: string,
  category: StorageCleanupCategoryId,
  path: string,
  ownership: string,
  safeReason: string,
  measure: Measure,
  extra: { isDir?: boolean; subtype?: CleanupSubtype } = {},
): RawCandidate {
  return {
    id,
    category,
    path,
    ownership,
    logicalBytes: measure.logicalBytes,
    allocatedBytes: measure.allocatedBytes,
    isDir: extra.isDir ?? false,
    safe: false,
    safeReason,
    ...(extra.subtype === undefined ? {} : { subtype: extra.subtype }),
  }
}

// Evidence has no workspace hash. A second workspace claiming the same todo id
// makes ownership ambiguous even when the current workspace has completed it.
async function otherWorkspaceMayOwn(stateRoot: string, namespace: string, ...parts: string[]): Promise<boolean> {
  try {
    const parent = dirname(namespace)
    const listing = await listDirectory(stateRoot, parent)
    if (listing.symlinkReason) return true
    for (const name of listing.names) {
      const directory = join(parent, name)
      if (directory !== namespace && /^[0-9a-f]{12}$/.test(name)
        && !(await inspectPath(stateRoot, join(directory, ...parts))).missing) return true
    }
    return false
  } catch {
    return true
  }
}

async function evidenceBlockReason(stateRoot: string, workspace: string | undefined, key: string, todoId: string): Promise<string | undefined> {
  if (!workspace) return 'workspace unavailable; protected'
  const env = { WRENYARD_STATE_HOME: stateRoot }
  const file = `${todoId}.json`
  const todos = resolveWrenyardTodosDir(workspace, env)
  const router = resolveWrenyardRouterDir(workspace, env)
  if (await otherWorkspaceMayOwn(stateRoot, todos, file) || await otherWorkspaceMayOwn(stateRoot, router, 'slots', file)) {
    return 'another workspace may own the evidence; protected'
  }
  const ticket = await markerObject(workspace, join(workspace, 'tickets', `${key}.json`))
  if (ticket?.key !== key || ticket.status !== 'done') return 'ticket completion is unproven; protected'
  const todo = await markerObject(stateRoot, join(todos, file))
  if (todo?.id !== todoId || todo.ticket_key !== key || todo.status !== 'done') return 'todo completion is unproven; protected'
  if (!(await inspectPath(stateRoot, join(router, 'slots', file))).missing) return 'router slot is leased or unreadable; protected'
  return undefined
}

async function assessEvidence(stateRoot: string, workspace: string | undefined, key: string, todoId: string, now: Date): Promise<RawCandidate> {
  const id = `${key}/${todoId}`
  const path = join(stateRoot, 'evidence', key, todoId)
  const { measure, stats, reason } = await inspectAndMeasure(stateRoot, path)
  const candidate = protectedCandidate(id, 'evidence', path, `evidence/${id}`, reason ?? 'not a managed evidence directory; protected',
    measure ?? { logicalBytes: 0, allocatedBytes: 0 }, { isDir: stats?.isDirectory() })
  if (reason || !candidate.isDir || measure?.newestMtimeMs === undefined || !/^[0-9a-f]{8}$/.test(todoId)) return candidate
  const block = await evidenceBlockReason(stateRoot, workspace, key, todoId)
  if (block) return { ...candidate, safeReason: block }
  return { ...candidate, stats, safe: true, safeReason: 'completed ticket and todo with no slot lease', ageDays: (now.getTime() - measure.newestMtimeMs) / DAY_MS }
}

async function collectThumbnails(stateRoot: string, now: Date): Promise<RawCandidate[]> {
  const dir = join(stateRoot, 'thumbs')
  const listing = await listDirectory(stateRoot, dir)
  if (listing.symlinkReason) return [await assessSymlinkedPath(stateRoot, 'evidence', dir, listing.symlinkReason)]
  const candidates: RawCandidate[] = []
  for (const name of listing.names) {
    if (!/^[a-f0-9]{64}-(320|1080)\.webp$/.test(name)) continue
    const path = join(dir, name)
    const { stats, error } = await inspectPath(stateRoot, path)
    if (error || !stats?.isFile()) continue
    const id = `thumbs/${name}`
    candidates.push({ id, category: 'evidence', path, ownership: id, stats, isDir: false, safe: true,
      safeReason: 'regenerable media thumbnail', ageDays: (now.getTime() - stats.mtimeMs) / DAY_MS,
      logicalBytes: stats.size, allocatedBytes: stats.blocks * 512 })
  }
  return candidates
}

async function collectEvidence(stateRoot: string, workspace: string | undefined, now: Date): Promise<RawCandidate[]> {
  const dir = join(stateRoot, 'evidence')
  const tickets = await listDirectory(stateRoot, dir)
  if (tickets.symlinkReason) return [await assessSymlinkedPath(stateRoot, 'evidence', dir, tickets.symlinkReason)]
  const candidates: RawCandidate[] = []
  for (const key of tickets.names.filter(name => KEY_PATTERN.test(name))) {
    const ticketDir = join(dir, key)
    const inspection = await inspectPath(stateRoot, ticketDir)
    if (inspection.error) candidates.push(await assessSymlinkedPath(stateRoot, 'evidence', ticketDir, inspection.error))
    if (inspection.error || !inspection.stats?.isDirectory()) continue
    for (const todoId of await readdir(ticketDir)) {
      candidates.push(await assessEvidence(stateRoot, workspace, key, todoId, now))
    }
  }
  return candidates
}

// ─── Ticket attachments ──────────────────────────────────────────────

type AttachmentPolicy = { block: string } | { retentionDays: number }

/**
 * The one judgement preview, run and the deletion boundary share. Only the
 * namespace of the served workspace is ever removed. A ticket directory needs
 * a readable ticket record whose type sets the window (execution tickets are
 * protected while executing or in review); an archived binary expires by age.
 * `id` is the path below the namespace: `<KEY>` or `_archive/<entry>`.
 */
async function attachmentPolicy(workspace: string | undefined, namespace: string, id: string[]): Promise<AttachmentPolicy> {
  if (!workspace) return { block: 'workspace unavailable; protected' }
  if (namespace !== workspaceHash(workspace)) return { block: 'attachments belong to another workspace; protected' }
  if (id[0] === ATTACHMENT_ARCHIVE_DIR) {
    return id.length === 2 ? { retentionDays: ATTACHMENT_ARCHIVE_RETENTION_DAYS } : { block: 'archive entry is invalid; protected' }
  }
  const ticket = await markerObject(workspace, join(workspace, 'tickets', `${id[0]}.json`))
  const type = ticket?.key === id[0] && typeof ticket.type === 'string' && (TICKET_TYPES as readonly string[]).includes(ticket.type)
    ? ticket.type as TicketType
    : undefined
  if (!ticket || !type || id.length !== 1) return { block: 'ticket record is unreadable or invalid; protected' }
  if (!canPlanTicket(type) && typeof ticket.status === 'string' && currentTicketStatus(ticket.status) === 'in_progress') {
    return { block: 'ticket is in progress; protected' }
  }
  return { retentionDays: ticketAttachmentRetentionDays(type) }
}

/** `attachments/<wsHash>/<KEY>/`: age is the newest file mtime, the window follows the ticket type. */
async function assessTicketAttachments(stateRoot: string, workspace: string | undefined, namespace: string, key: string, now: Date): Promise<RawCandidate> {
  const path = join(stateRoot, ATTACHMENTS_DIRECTORY, namespace, key)
  const inspected = await inspectAndMeasure(stateRoot, path)
  const measure = inspected.measure ?? { logicalBytes: 0, allocatedBytes: 0 }
  const policy = await attachmentPolicy(workspace, namespace, [key])
  const block = inspected.reason ?? ('block' in policy ? policy.block : undefined) ?? (inspected.stats?.isDirectory() ? undefined : 'attachment entry is not a directory')
  const candidate = protectedCandidate(`${namespace}/${key}`, 'attachments', path, relative(stateRoot, path),
    block ?? 'attachments of a ticket outside execution and review', measure, { isDir: inspected.stats?.isDirectory(), subtype: 'ticket-attachments' })
  if (block || !candidate.isDir || measure.newestMtimeMs === undefined || !('retentionDays' in policy)) return candidate
  return { ...candidate, stats: inspected.stats, safe: true, ageDays: (now.getTime() - measure.newestMtimeMs) / DAY_MS, retentionDays: policy.retentionDays }
}

/** One top-level entry below `attachments/<wsHash>/_archive/`: age is its newest mtime, the window is seven days. */
async function assessArchivedEntry(stateRoot: string, workspace: string | undefined, namespace: string, name: string, now: Date): Promise<RawCandidate> {
  const path = join(stateRoot, ATTACHMENTS_DIRECTORY, namespace, ATTACHMENT_ARCHIVE_DIR, name)
  const inspected = await inspectAndMeasure(stateRoot, path)
  const measure = inspected.measure ?? { logicalBytes: 0, allocatedBytes: 0 }
  const policy = await attachmentPolicy(workspace, namespace, [ATTACHMENT_ARCHIVE_DIR, name])
  const block = inspected.reason ?? ('block' in policy ? policy.block : undefined)
  const candidate = protectedCandidate(`${namespace}/${ATTACHMENT_ARCHIVE_DIR}/${name}`, 'attachments', path, relative(stateRoot, path),
    block ?? 'archived binary past its staging period', measure, { isDir: inspected.stats?.isDirectory(), subtype: 'archive-entry' })
  if (block || measure.newestMtimeMs === undefined || !('retentionDays' in policy)) return candidate
  return { ...candidate, stats: inspected.stats, safe: true, ageDays: (now.getTime() - measure.newestMtimeMs) / DAY_MS, retentionDays: policy.retentionDays }
}

async function collectAttachments(stateRoot: string, workspace: string | undefined, now: Date): Promise<RawCandidate[]> {
  const candidates: RawCandidate[] = []
  const root = join(stateRoot, ATTACHMENTS_DIRECTORY)
  const scopes = await listDirectory(stateRoot, root)
  if (scopes.symlinkReason) return [await assessSymlinkedPath(stateRoot, 'attachments', root, scopes.symlinkReason)]
  for (const namespace of scopes.names) {
    if (namespace.startsWith('.')) continue
    if (!ATTACHMENT_NAMESPACE_RE.test(namespace)) {
      candidates.push(await assessUnrecognized('attachments', stateRoot, namespace))
      continue
    }
    const scope = join(root, namespace)
    const entries = await listDirectory(stateRoot, scope)
    if (entries.symlinkReason) {
      candidates.push(await assessSymlinkedPath(stateRoot, 'attachments', scope, entries.symlinkReason))
      continue
    }
    for (const entry of entries.names) {
      if (entry.startsWith('.')) continue
      if (entry === ATTACHMENT_ARCHIVE_DIR) {
        const archive = join(scope, ATTACHMENT_ARCHIVE_DIR)
        const archived = await listDirectory(stateRoot, archive)
        if (archived.symlinkReason) {
          candidates.push(await assessSymlinkedPath(stateRoot, 'attachments', archive, archived.symlinkReason))
          continue
        }
        for (const name of archived.names) {
          if (!name.startsWith('.')) candidates.push(await assessArchivedEntry(stateRoot, workspace, namespace, name, now))
        }
      } else if (KEY_PATTERN.test(entry)) {
        candidates.push(await assessTicketAttachments(stateRoot, workspace, namespace, entry, now))
      } else {
        candidates.push(await assessUnrecognized('attachments', stateRoot, `${namespace}/${entry}`))
      }
    }
  }
  return candidates
}

// Ticket records, bot runs, native bot sessions and reviewer runs have separate layouts.
// The bot's durable conversation ledger is outside the session retention policy.
const SESSION_RECORD_CATEGORIES = ['ticket-chats', 'ticket-sessions', 'bot-agents'] as const
type SessionRecordCategory = typeof SESSION_RECORD_CATEGORIES[number]

interface SessionRecord {
  path: string
  kind: 'chat-file' | 'chat-dir' | 'ticket-session' | 'bot-run' | 'reviewer' | 'bot-pi' | 'legacy-bot-pi'
  key?: string
  botId?: string
}

async function markerObject(root: string, path: string): Promise<Record<string, unknown> | undefined> {
  const marker = await readMarker(root, path)
  if (marker.status !== 'ok' || !marker.value || typeof marker.value !== 'object' || Array.isArray(marker.value)) return undefined
  return marker.value as Record<string, unknown>
}

function protectsSessionRecord(ticket: Record<string, unknown> | undefined): boolean {
  if (!ticket || (ticket.status !== 'done' && ticket.status !== 'cancelled' && ticket.status !== 'todo' && ticket.status !== 'backlog')) return true
  const meta = ticket.meta as { pending_cleanup?: unknown } | undefined
  return !!meta?.pending_cleanup ||
    (Array.isArray(ticket.sessions) && ticket.sessions.some(ref => ref?.status === 'running'))
}

async function ticketSessionBlock(stateRoot: string, workspace: string, key: string, channelDir?: string): Promise<string | undefined> {
  const ticket = await markerObject(workspace, join(workspace, 'tickets', `${key}.json`))
  if (ticket?.key !== key || protectsSessionRecord(ticket)) return 'ticket is active, pending, or unverified; protected'
  if (channelDir && ticket.status !== 'done' && ticket.status !== 'cancelled') {
    for (const file of ['bot.json', 'triggers.jsonl']) {
      if (!(await inspectPath(stateRoot, join(channelDir, file))).missing) return 'durable ticket channel; protected'
    }
  }
  const todoId = (ticket.meta as { todo_id?: unknown } | undefined)?.todo_id
  if (typeof todoId === 'string' && /^[0-9a-f]{8}$/.test(todoId)) {
    const router = resolveWrenyardRouterDir(workspace, { WRENYARD_STATE_HOME: stateRoot })
    if (!(await inspectPath(stateRoot, join(router, 'slots', `${todoId}.json`))).missing) return 'router slot is leased or unreadable; protected'
  }
  return undefined
}

async function legacyBotRunBlock(stateRoot: string, workspace: string): Promise<string | undefined> {
  // Old Pi results have no ticket attribution. Protect them while they could
  // belong to a running, review or blocked ticket in this workspace.
  try {
    const listing = await listDirectory(workspace, join(workspace, 'tickets'))
    if (listing.symlinkReason) return 'legacy bot run ownership is unverified; protected'
    for (const name of listing.names) {
      const key = name.slice(0, -5)
      if (name.endsWith('.json') && KEY_PATTERN.test(key) && await ticketSessionBlock(stateRoot, workspace, key)) {
        return 'legacy bot run may belong to a protected ticket; protected'
      }
    }
  } catch {
    return 'legacy bot run ownership is unverified; protected'
  }
  return undefined
}

async function botPiSessionBlock(stateRoot: string, workspace: string, record: SessionRecord): Promise<string | undefined> {
  const namespace = createHash('sha256').update(workspace).digest('hex')
  const state = await markerObject(stateRoot, join(stateRoot, 'bot-agents', namespace, 'kernel.json'))
  if (state?.version !== 1 || !state.bots || typeof state.bots !== 'object') return 'bot wake state is unverified; protected'
  const bot = (state.bots as Record<string, { queue: { id: string; inflight?: unknown }[] }>)[record.botId!]
  if (bot && (!Array.isArray(bot.queue) || bot.queue.some(wake => !wake || (record.kind === 'legacy-bot-pi'
    ? !!wake.inflight : typeof wake.id !== 'string' || encodeURIComponent(wake.id) === basename(record.path))))) {
    return 'an unfinished bot wake may use the session; protected'
  }
  return undefined
}

async function sessionRecordBlock(
  stateRoot: string, workspace: string, record: SessionRecord, cutoff: number,
  checkLegacy = () => legacyBotRunBlock(stateRoot, workspace),
): Promise<string | undefined> {
  const { stats, error } = await inspectPath(stateRoot, record.path)
  const file = record.kind === 'chat-file' || record.kind === 'legacy-bot-pi' && basename(record.path) !== '.wrenyard'
  if (error || !stats || !(file ? stats.isFile() : stats.isDirectory())) {
    return 'session record path is missing or unsafe; protected'
  }
  if (stats.mtimeMs >= cutoff) return 'session record changed within the retention window; protected'
  if (record.botId !== undefined) return botPiSessionBlock(stateRoot, workspace, record)
  if (record.key) {
    const channelDir = record.kind === 'chat-dir' ? record.path : record.kind === 'chat-file' ? record.path.slice(0, -6) : undefined
    const block = await ticketSessionBlock(stateRoot, workspace, record.key, channelDir)
    if (block) return block
    if (record.kind === 'chat-dir') {
      const thread = await inspectPath(stateRoot, `${record.path}.jsonl`)
      if (!thread.missing && (thread.error || !thread.stats?.isFile() || thread.stats.mtimeMs >= cutoff)) {
        return 'ticket chat changed recently or is unreadable; protected'
      }
    }
  }
  if (record.kind !== 'bot-run' && record.kind !== 'reviewer') return undefined
  const result = await markerObject(stateRoot, join(record.path, 'result.json'))
  const finishedAt = typeof result?.finished_at === 'string' ? Date.parse(result.finished_at) : NaN
  // Every Bot runs on the Bot slot; a result written before the slots merged names the Bot it served.
  const roles: readonly string[] = record.kind === 'reviewer' ? ['reviewer'] : ['bots', ...LEGACY_BOT_SLOTS]
  if (result?.run_id !== basename(record.path) || typeof result.role !== 'string' || !roles.includes(result.role) || !Number.isFinite(finishedAt) || finishedAt >= cutoff) {
    return 'bot run has no expired terminal result; protected'
  }
  if (record.kind === 'reviewer') return undefined
  if (result.ticket_keys === undefined) return checkLegacy()
  if (!Array.isArray(result.ticket_keys) || result.ticket_keys.some(key => typeof key !== 'string' || !KEY_PATTERN.test(key))) {
    return 'bot run ticket ownership is invalid; protected'
  }
  for (const key of result.ticket_keys) {
    const block = await ticketSessionBlock(stateRoot, workspace, key)
    if (block) return block
  }
  return undefined
}

async function collectSessionRecords(stateRoot: string, workspace: string | undefined, category: SessionRecordCategory, now: Date): Promise<RawCandidate[]> {
  if (!workspace) return []
  const candidates: RawCandidate[] = []
  const cutoff = now.getTime() - CLEANUP_CATEGORY_POLICIES[category].retentionDays * DAY_MS
  const namespace = category === 'bot-agents' ? createHash('sha256').update(workspace).digest('hex') : workspaceHash(workspace)
  const root = join(stateRoot, category, namespace)
  let legacy: Promise<string | undefined> | undefined
  const checkLegacy = () => (legacy ??= legacyBotRunBlock(stateRoot, workspace))
  const names = async (path: string): Promise<string[]> => {
    const listing = await listDirectory(stateRoot, path)
    if (listing.symlinkReason) candidates.push(await assessSymlinkedPath(stateRoot, category, path, listing.symlinkReason))
    return listing.names
  }
  const assess = async (record: SessionRecord) => {
    const { path } = record
    const id = relative(root, path)
    const ownership = relative(stateRoot, path)
    const inspected = await inspectAndMeasure(stateRoot, path)
    const measure = inspected.measure ?? { logicalBytes: 0, allocatedBytes: 0 }
    const newest = measure.newestMtimeMs
    const block = inspected.reason ?? (newest === undefined || newest >= cutoff
      ? 'session record is within the retention window; protected'
      : await sessionRecordBlock(stateRoot, workspace, record, cutoff, checkLegacy))
    const candidate = protectedCandidate(id, category, path, ownership, block ?? 'expired session record', measure, { isDir: inspected.stats?.isDirectory() })
    candidates.push(block || newest === undefined ? candidate : { ...candidate, stats: inspected.stats, safe: true, ageDays: (now.getTime() - newest) / DAY_MS, record })
  }

  if (category === 'bot-agents') {
    const rootEntries = await names(root)
    if (rootEntries.includes('runs')) {
      const runs = join(root, 'runs')
      for (const id of (await names(runs)).filter(name => PI_RUN_ID_RE.test(name))) await assess({ path: join(runs, id), kind: 'bot-run' })
    }
    if (rootEntries.includes('pi')) {
      const pi = join(root, 'pi')
      const botIdPattern = new RegExp(BOT_ID_PATTERN)
      for (const botId of (await names(pi)).filter(id => botIdPattern.test(id))) {
        const bot = join(pi, botId)
        for (const conversation of await names(bot)) {
          const dir = join(bot, conversation)
          for (const thread of await names(dir)) {
            const session = join(dir, thread)
            for (const entry of await names(session)) {
              if (entry.endsWith('.jsonl') || entry === '.wrenyard') await assess({ path: join(session, entry), kind: 'legacy-bot-pi', botId })
              else await assess({ path: join(session, entry), kind: 'bot-pi', botId })
            }
          }
        }
      }
    }
    if (rootEntries.includes('reviewer')) {
      const reviewer = join(root, 'reviewer')
      for (const key of (await names(reviewer)).filter(name => KEY_PATTERN.test(name))) {
        const dir = join(reviewer, key)
        for (const id of (await names(dir)).filter(name => PI_RUN_ID_RE.test(name))) await assess({ path: join(dir, id), kind: 'reviewer', key })
      }
    }
    return candidates
  }

  for (const name of await names(root)) {
    const path = join(root, name)
    if (category === 'ticket-chats') {
      const key = name.endsWith('.jsonl') ? name.slice(0, -6) : name
      if (KEY_PATTERN.test(key)) await assess({ path, key, kind: name === key ? 'chat-dir' : 'chat-file' })
    } else if (KEY_PATTERN.test(name)) {
      for (const id of (await names(path)).filter(id => /^[0-9a-f]{64}$/u.test(id))) {
        await assess({ path: join(path, id), key: name, kind: 'ticket-session' })
      }
    }
  }
  return candidates
}

async function assessArtifact(stateRoot: string, id: string): Promise<RawCandidate> {
  const path = join(stateRoot, 'artifacts', id)
  const { measure, stats, reason } = await inspectAndMeasure(stateRoot, path)
  return protectedCandidate(id, 'artifacts', path, `artifacts/${id}`, reason ?? 'artifact inventory only',
    measure ?? { logicalBytes: 0, allocatedBytes: 0 }, { isDir: stats?.isDirectory() })
}

async function isActiveLog(stateRoot: string, name: string): Promise<boolean> {
  if (ACTIVE_LOG_FILES.has(name)) return true
  const slot = SLOT_LOG_RE.exec(name)?.[1]
  if (!slot) return false
  // Protect every slot if the deployment marker is missing or unreadable.
  let marker = await readMarker(stateRoot, join(stateRoot, 'slots', 'active-slot.json'))
  if (marker.status === 'absent') marker = await readMarker(stateRoot, join(stateRoot, 'active-slot.json'))
  const active = marker.status === 'ok' ? (marker.value as { slot?: unknown } | null)?.slot : undefined
  return active === slot || (active !== 'red' && active !== 'green' && active !== 'blue')
}

async function assessLog(stateRoot: string, id: string, now: Date): Promise<RawCandidate | undefined> {
  const name = id.toLowerCase()
  if (id.startsWith('.') || !name.endsWith('.log')) return undefined
  const path = join(stateRoot, 'logs', id)
  const ownership = `logs/${id}`
  const inspected = await inspectAndMeasure(stateRoot, path)
  if (inspected.stats === undefined && inspected.reason === 'path is missing') return undefined
  const measure = inspected.measure ?? { logicalBytes: 0, allocatedBytes: 0 }
  if (inspected.reason !== undefined) {
    return protectedCandidate(id, 'logs', path, ownership, `${inspected.reason}; protected`, measure)
  }
  const { stats } = inspected
  if (!stats?.isFile() || stats.nlink !== 1) {
    return protectedCandidate(id, 'logs', path, ownership, 'not a standalone log file; protected', measure)
  }
  if (await isActiveLog(stateRoot, name)) {
    return protectedCandidate(id, 'logs', path, ownership, 'active writer log; protected regardless of age', measure)
  }
  const archive = DAEMON_LOG_ARCHIVE_RE.test(id)
  return {
    id, category: 'logs', path, ownership, stats, ...measure, isDir: false, subtype: 'log-file', safe: true,
    safeReason: archive ? 'rotated daemon log' : 'historical log',
    ageDays: (now.getTime() - stats.mtimeMs) / DAY_MS,
    // Only known archives may use the shorter retention floor under capacity pressure.
    ...(!archive && { retentionDays: CLEANUP_CATEGORY_POLICIES.logs.retentionDays }),
  }
}

/**
 * A closed log directory under `logs/closed/<id>`. Only a terminal marker
 * whose writer is proven gone — or that carries explicit `closed: true`
 * hand-off evidence — is eligible; a bare name or an old mtime proves nothing.
 */
async function assessClosedLog(stateRoot: string, closedId: string, now: Date): Promise<RawCandidate> {
  const path = join(stateRoot, 'logs', CLOSED_LOG_DIRECTORY, closedId)
  const markerPath = join(path, ARTIFACT_MARKER_FILE)
  const id = `${CLOSED_LOG_DIRECTORY}/${closedId}`
  const ownership = `logs/${CLOSED_LOG_DIRECTORY}/${closedId}`
  const extra = { isDir: true, subtype: 'closed-log' as const }
  const inspected = await inspectAndMeasure(stateRoot, path)
  const measure = inspected.measure ?? { logicalBytes: 0, allocatedBytes: 0 }
  if (inspected.reason !== undefined) {
    return protectedCandidate(id, 'logs', path, ownership, `${inspected.reason}; protected`, measure, extra)
  }
  if (inspected.stats === undefined || !inspected.stats.isDirectory()) {
    return protectedCandidate(id, 'logs', path, ownership, 'closed log is not a directory; protected', measure, extra)
  }
  const markerRead = await readMarker(stateRoot, markerPath)
  if (markerRead.status !== 'ok') {
    return protectedCandidate(
      id,
      'logs',
      path,
      ownership,
      markerRead.status === 'absent'
        ? 'closed log has no ownership marker; protected'
        : 'closed log marker is unreadable or not a regular file; protected',
      measure,
      extra,
    )
  }
  const marker = parseArtifactMarker(markerRead.value, 'log')
  if (marker === undefined) {
    return protectedCandidate(id, 'logs', path, ownership, 'closed log marker is incomplete or invalid; protected', measure, extra)
  }
  if (marker.closed !== true) {
    if (marker.owner_pid === undefined) {
      return protectedCandidate(id, 'logs', path, ownership, 'log writer closure is not proven; protected', measure, extra)
    }
    const writer = probeLiveness(marker.owner_pid)
    if (writer !== 'dead') {
      return protectedCandidate(id, 'logs', path, ownership, `log writer process is ${describeLiveness(writer)}; protected`, measure, extra)
    }
  }
  const ageDays = ageDaysFromIso(marker.finished_at, now)
  if (ageDays === undefined) {
    return protectedCandidate(id, 'logs', path, ownership, 'closed log has no valid finish time; protected', measure, extra)
  }
  return {
    id,
    category: 'logs',
    path,
    ownership,
    logicalBytes: measure.logicalBytes,
    allocatedBytes: measure.allocatedBytes,
    isDir: true,
    subtype: 'closed-log',
    stats: inspected.stats,
    safe: true,
    safeReason: 'closed log directory with proven writer closure',
    ageDays,
  }
}

/**
 * A state-root `gdbg-*` directory. The name alone proves nothing: eligibility
 * needs a valid `.wrenyard-artifact.json` (version 1, kind `debug`,
 * producer `wrenyard`, terminal state, finish time) whose owner process is
 * proven gone. Missing or
 * incomplete markers stay visible but protected, never adopted or fabricated.
 */
async function assessDebug(
  stateRoot: string,
  name: string,
  now: Date,
): Promise<RawCandidate> {
  const path = join(stateRoot, name)
  const markerPath = join(path, ARTIFACT_MARKER_FILE)
  const ownership = `debug/${name}`
  const extra = { isDir: true, subtype: 'debug-dir' as const }
  const inspected = await inspectAndMeasure(stateRoot, path)
  const measure = inspected.measure ?? { logicalBytes: 0, allocatedBytes: 0 }
  if (inspected.reason !== undefined) {
    return protectedCandidate(name, 'debug', path, ownership, `${inspected.reason}; protected`, measure, extra)
  }
  if (inspected.stats === undefined || !inspected.stats.isDirectory()) {
    return protectedCandidate(name, 'debug', path, ownership, 'debug path is not a directory; protected', measure, extra)
  }
  const markerRead = await readMarker(stateRoot, markerPath)
  if (markerRead.status !== 'ok') {
    return protectedCandidate(
      name,
      'debug',
      path,
      ownership,
      markerRead.status === 'absent'
        ? 'debug directory has no ownership marker; protected'
        : 'debug marker is unreadable or not a regular file; protected',
      measure,
      extra,
    )
  }
  const marker = parseArtifactMarker(markerRead.value, 'debug')
  if (marker === undefined) {
    return protectedCandidate(name, 'debug', path, ownership, 'debug marker is incomplete or invalid; protected', measure, extra)
  }
  const ownerLiveness = marker.owner_pid === undefined ? 'unknown' : probeLiveness(marker.owner_pid)
  if (ownerLiveness !== 'dead') {
    return protectedCandidate(name, 'debug', path, ownership, `owning process is ${describeLiveness(ownerLiveness)}; protected`, measure, extra)
  }
  const ageDays = ageDaysFromIso(marker.finished_at, now)
  if (ageDays === undefined) {
    return protectedCandidate(name, 'debug', path, ownership, 'debug artifact has no valid finish time; protected', measure, extra)
  }
  return {
    id: name,
    category: 'debug',
    path,
    ownership,
    logicalBytes: measure.logicalBytes,
    allocatedBytes: measure.allocatedBytes,
    isDir: true,
    subtype: 'debug-dir',
    stats: inspected.stats,
    safe: true,
    safeReason: 'debug directory whose owning process is gone',
    ageDays,
  }
}

function clientRunHomePaths(stateRoot: string, family: string, runId: string): { id: string; path: string; markerPath: string } {
  const path = join(stateRoot, 'clients', family, 'runs', runId)
  return { id: `${family}/runs/${runId}`, path, markerPath: join(path, RUN_MARKER_FILE) }
}

/**
 * An owned per-run client home under `clients/<family>/runs/<id>`. Only a home
 * whose marker exactly matches its own family and run id can be reclaimed: a
 * terminal home is reclaimed as soon as its recorded child processes are gone,
 * and an active home only when its recorded owner, child and process group are
 * all proven absent.
 */
async function assessClientRunHome(
  stateRoot: string,
  family: string,
  runId: string,
  now: Date,
): Promise<RawCandidate> {
  const { id, path, markerPath } = clientRunHomePaths(stateRoot, family, runId)
  const ownership = `clients/${family}/runs/${runId}`
  const extra = { isDir: true, subtype: 'run-home' as const }
  const inspected = await inspectAndMeasure(stateRoot, path)
  const measure = inspected.measure ?? { logicalBytes: 0, allocatedBytes: 0 }
  if (inspected.reason !== undefined) {
    return protectedCandidate(id, 'clients', path, ownership, `${inspected.reason}; protected`, measure, extra)
  }
  if (inspected.stats === undefined || !inspected.stats.isDirectory()) {
    return protectedCandidate(id, 'clients', path, ownership, 'run home is not a directory; protected', measure, extra)
  }
  const markerRead = await readMarker(stateRoot, markerPath)
  if (markerRead.status !== 'ok') {
    return protectedCandidate(
      id,
      'clients',
      path,
      ownership,
      markerRead.status === 'absent'
        ? 'run home has no ownership marker; protected'
        : 'run home marker is unreadable or not a regular file; protected',
      measure,
      extra,
    )
  }
  const marker = parseRunMarker(markerRead.value)
  if (marker === undefined) {
    return protectedCandidate(id, 'clients', path, ownership, 'run home marker is incomplete or invalid; protected', measure, extra)
  }
  if (marker.client_family !== family || marker.run_id !== runId) {
    return protectedCandidate(id, 'clients', path, ownership, 'run home marker identity does not match its path; protected', measure, extra)
  }
  const block = runHomeBlockReason(marker)
  if (block !== undefined) {
    return protectedCandidate(id, 'clients', path, ownership, block, measure, extra)
  }
  const ageBasis = marker.state === 'active' ? marker.created_at : marker.finished_at
  const ageDays = ageDaysFromIso(ageBasis, now)
  if (ageDays === undefined) {
    return protectedCandidate(id, 'clients', path, ownership, 'run home has no valid age evidence; protected', measure, extra)
  }
  const state = marker.state === 'active' ? 'active' : `terminal ${marker.state}`
  return {
    id,
    category: 'clients',
    path,
    ownership,
    logicalBytes: measure.logicalBytes,
    allocatedBytes: measure.allocatedBytes,
    isDir: true,
    subtype: 'run-home',
    stats: inspected.stats,
    safe: true,
    safeReason: `${state} owned run home (${marker.client_family} run ${marker.run_id}) with no live process`,
    ageDays,
  }
}

/** Any other entry directly under `clients/` is out of scope and protected. */
async function assessClientEntry(stateRoot: string, name: string): Promise<RawCandidate> {
  const path = join(stateRoot, 'clients', name)
  const inspected = await inspectAndMeasure(stateRoot, path)
  return protectedCandidate(
    name,
    'clients',
    path,
    `clients/${name}`,
    inspected.reason === undefined
      ? 'client entry is not a managed owned run home; protected'
      : `${inspected.reason}; protected`,
    inspected.measure ?? { logicalBytes: 0, allocatedBytes: 0 },
    { isDir: inspected.stats?.isDirectory() ?? false },
  )
}

interface WorktreeMetadata {
  id?: unknown
  path?: unknown
}

async function readWorktreeMetadata(metadataPath: string): Promise<WorktreeMetadata | undefined> {
  try {
    const text = await readFile(metadataPath, 'utf8')
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    return parsed as WorktreeMetadata
  } catch {
    return undefined
  }
}

async function assessWorktree(
  stateRoot: string,
  metadataFileName: string,
  roots: readonly ManagedWorktreeRoot[],
): Promise<RawCandidate> {
  const id = metadataFileName.slice(0, -'.json'.length)
  const metadataPath = join(stateRoot, 'worktrees', WORKTREE_METADATA_DIR, metadataFileName)
  const expectedPath = join(stateRoot, 'worktrees', id)
  const ownership = `worktrees/${id}`
  const metadataInspection = await inspectPath(stateRoot, metadataPath)
  if (
    metadataInspection.missing ||
    metadataInspection.error !== undefined ||
    metadataInspection.stats === undefined ||
    !metadataInspection.stats.isFile()
  ) {
    return protectedCandidate(id, 'worktrees', expectedPath, ownership, 'worktree metadata is not a regular file under validated ancestry; protected', { logicalBytes: 0, allocatedBytes: 0 })
  }
  const metadata = await readWorktreeMetadata(metadataPath)

  if (metadata === undefined || metadata.id !== id) {
    return protectedCandidate(id, 'worktrees', expectedPath, ownership, 'worktree metadata is unreadable or mismatched; protected', { logicalBytes: 0, allocatedBytes: 0 })
  }
  if (!WORKTREE_ID_RE.test(id)) {
    return protectedCandidate(id, 'worktrees', expectedPath, ownership, 'invalid managed worktree id; protected', { logicalBytes: 0, allocatedBytes: 0 })
  }
  const recorded = metadata.path
  const root = typeof recorded === 'string' ? roots.find(root => matchesWorktreePath(root, id, recorded)) : undefined
  if (!root) {
    return protectedCandidate(id, 'worktrees', expectedPath, ownership, 'metadata path is not the managed worktree root; protected', { logicalBytes: 0, allocatedBytes: 0 })
  }
  const path = join(root.real, id)
  const inspected = await inspectAndMeasure(dirname(root.real), path)
  return protectedCandidate(id, 'worktrees', path, ownership,
    inspected.reason ?? 'worktree removal is managed by ticket delivery; protected',
    inspected.measure ?? { logicalBytes: 0, allocatedBytes: 0 }, { isDir: inspected.stats?.isDirectory() })
}

async function assessUnrecognized(
  category: 'artifacts' | 'logs' | 'clients' | 'attachments',
  stateRoot: string,
  id: string,
): Promise<RawCandidate> {
  const path = join(stateRoot, category, id)
  const inspected = await inspectAndMeasure(stateRoot, path)
  return protectedCandidate(
    id,
    category,
    path,
    `${category}/${id}`,
    inspected.reason === undefined ? 'unrecognized entry; protected' : `${inspected.reason}; protected`,
    inspected.measure ?? { logicalBytes: 0, allocatedBytes: 0 },
    { isDir: inspected.stats?.isDirectory() ?? false },
  )
}

/**
 * Inventory-only candidate for a managed directory that cannot be listed
 * because its own path, or an ancestor inside the state tree, is a symlink. The
 * entry stays visible with the inspection reason and is never descended into,
 * so a symlinked ancestor protects everything beneath it instead of aborting
 * the run.
 */
async function assessSymlinkedPath(
  stateRoot: string,
  category: StorageCleanupCategoryId,
  path: string,
  reason: string,
): Promise<RawCandidate> {
  const id = relative(stateRoot, path)
  const inspected = await inspectAndMeasure(stateRoot, path)
  return protectedCandidate(
    id,
    category,
    path,
    id,
    `${reason}; protected`,
    inspected.measure ?? { logicalBytes: 0, allocatedBytes: 0 },
    { isDir: inspected.stats?.isDirectory() ?? false },
  )
}

// ─── Enumeration ────────────────────────────────────────────────────

async function collectRawCandidates(
  stateRoot: string,
  configuredRoot: string,
  db: WrenyardDatabase | undefined,
  pm: ProjectManager | undefined,
  now: Date,
  selected: ReadonlySet<StorageCleanupCategoryId>,
  retentionDays: number,
  configPath?: string,
): Promise<RawCandidate[]> {
  const raw: RawCandidate[] = []

  if (selected.has('legacy')) {
    for (const entry of await collectLegacyEntries(stateRoot, configPath)) {
      const { measure, reason } = await inspectAndMeasure(entry.root, entry.path)
      const block = reason ?? (measure?.hasSymlink && entry.action === 'remove' ? 'path contains a symlink; protected' : undefined)
      raw.push({
        id: entry.path, category: 'legacy', path: entry.path, ownership: entry.action,
        logicalBytes: measure?.logicalBytes ?? 0, allocatedBytes: measure?.allocatedBytes ?? 0,
        ...(entry.action === 'archive-config' && { estimatedEligibleBytes: 0 }),
        isDir: false, safe: entry.action !== 'report' && block === undefined, safeReason: block ?? entry.reason,
        legacy: entry,
      })
    }
  }

  if (selected.has('database')) {
    raw.push(await assessDatabase(stateRoot, db, retentionDays, now))
  }

  for (const category of SESSION_RECORD_CATEGORIES) {
    if (selected.has(category)) raw.push(...await collectSessionRecords(stateRoot, pm?.workspaceRoot, category, now))
  }
  if (selected.has('sessions')) {
    for (const name of ['session', 'sessions']) {
      const path = join(stateRoot, name)
      const inspected = await inspectAndMeasure(stateRoot, path)
      if (inspected.reason === 'path is missing') continue
      raw.push(protectedCandidate(name, 'sessions', path, name, inspected.reason ?? 'long-lived session storage; protected',
        inspected.measure ?? { logicalBytes: 0, allocatedBytes: 0 }))
    }
  }

  if (selected.has('evidence')) {
    raw.push(...await collectThumbnails(stateRoot, now))
    raw.push(...await collectEvidence(stateRoot, pm?.workspaceRoot, now))
  }

  if (selected.has('attachments')) {
    raw.push(...await collectAttachments(stateRoot, pm?.workspaceRoot, now))
  }

  if (selected.has('artifacts')) {
    const artifactsDirectory = join(stateRoot, 'artifacts')
    const artifactListing = await listDirectory(stateRoot, artifactsDirectory)
    if (artifactListing.symlinkReason !== undefined) {
      raw.push(await assessSymlinkedPath(stateRoot, 'artifacts', artifactsDirectory, artifactListing.symlinkReason))
    } else {
      for (const name of artifactListing.names) {
        if (name.startsWith('.')) continue
        raw.push(await assessArtifact(stateRoot, name))
      }
    }
  }

  if (selected.has('logs')) {
    const logsDirectory = join(stateRoot, 'logs')
    const logListing = await listDirectory(stateRoot, logsDirectory)
    if (logListing.symlinkReason !== undefined) {
      raw.push(await assessSymlinkedPath(stateRoot, 'logs', logsDirectory, logListing.symlinkReason))
    } else {
      for (const name of logListing.names) {
        if (name.startsWith('.')) continue
        if (name === CLOSED_LOG_DIRECTORY) {
          const closedDirectory = join(stateRoot, 'logs', CLOSED_LOG_DIRECTORY)
          const closedListing = await listDirectory(stateRoot, closedDirectory)
          if (closedListing.symlinkReason !== undefined) {
            raw.push(await assessSymlinkedPath(stateRoot, 'logs', closedDirectory, closedListing.symlinkReason))
            continue
          }
          for (const closedId of closedListing.names) {
            if (closedId.startsWith('.')) continue
            raw.push(await assessClosedLog(stateRoot, closedId, now))
          }
          continue
        }
        const candidate = await assessLog(stateRoot, name, now)
        if (candidate !== undefined) raw.push(candidate)
        else raw.push(await assessUnrecognized('logs', stateRoot, name))
      }
    }
  }

  if (selected.has('clients')) {
    for (const family of RUN_HOME_FAMILIES) {
      const runsDirectory = join(stateRoot, 'clients', family, 'runs')
      const runListing = await listDirectory(stateRoot, runsDirectory)
      if (runListing.symlinkReason !== undefined) {
        raw.push(await assessSymlinkedPath(stateRoot, 'clients', runsDirectory, runListing.symlinkReason))
        continue
      }
      for (const runId of runListing.names) {
        if (runId.startsWith('.')) continue
        raw.push(await assessClientRunHome(stateRoot, family, runId, now))
      }
    }
    const clientsDirectory = join(stateRoot, 'clients')
    const clientListing = await listDirectory(stateRoot, clientsDirectory)
    if (clientListing.symlinkReason !== undefined) {
      raw.push(await assessSymlinkedPath(stateRoot, 'clients', clientsDirectory, clientListing.symlinkReason))
    } else {
      for (const name of clientListing.names) {
        if (name.startsWith('.') || (RUN_HOME_FAMILIES as readonly string[]).includes(name)) continue
        raw.push(await assessClientEntry(stateRoot, name))
      }
    }
  }

  if (selected.has('debug')) {
    let rootNames: string[] = []
    try {
      rootNames = await readdir(stateRoot)
    } catch {
      rootNames = []
    }
    for (const name of rootNames) {
      if (!name.startsWith(DEBUG_DIRECTORY_PREFIX)) continue
      raw.push(await assessDebug(stateRoot, name, now))
    }
  }

  if (selected.has('worktrees')) {
    const metadataDirectory = join(stateRoot, 'worktrees', WORKTREE_METADATA_DIR)
    const metadataListing = await listDirectory(stateRoot, metadataDirectory)
    if (metadataListing.symlinkReason !== undefined) {
      raw.push(await assessSymlinkedPath(stateRoot, 'worktrees', metadataDirectory, metadataListing.symlinkReason))
    } else {
      // The default root is always managed; the custom ones come from the serving daemon's config.
      const roots = managedWorktreeRoots(configuredRoot, loadWorktreeRootConfig(configPath))
      for (const name of metadataListing.names) {
        if (!name.endsWith('.json')) continue
        raw.push(await assessWorktree(stateRoot, name, roots))
      }
    }
  }

  return raw
}

// ─── Finalize (thresholds + summaries) ──────────────────────────────

interface Finalized {
  candidates: FinalCandidate[]
  categories: StorageCleanupCategorySummary[]
  candidatesById: Map<string, FinalCandidate>
}

function finalize(raw: RawCandidate[], policy: StorageCleanupPolicy, dbRetentionDays?: number): Finalized {
  const totals = new Map<StorageCleanupCategoryId, number>()
  for (const candidate of raw) {
    totals.set(candidate.category, (totals.get(candidate.category) ?? 0) + candidate.logicalBytes)
  }

  const candidates: FinalCandidate[] = raw.map((candidate) => ({
    ...candidate,
    eligible: false,
    reason: candidate.safeReason,
  }))
  const overCapacityById = new Map<StorageCleanupCategoryId, boolean>()

  for (const categoryPolicy of policy.categories) {
    const categoryCandidates = candidates.filter((candidate) => candidate.category === categoryPolicy.id)
    const totalBytes = totals.get(categoryPolicy.id) ?? 0
    if (categoryPolicy.id === 'legacy') {
      for (const candidate of categoryCandidates) candidate.eligible = candidate.safe
      continue
    }
    overCapacityById.set(categoryPolicy.id, totalBytes > categoryPolicy.targetBytes)
    if (!categoryPolicy.removes) continue

    // The database category compares its candidate age against the resolved
    // (possibly overridden) retention window so preview and run agree.
    const effectiveRetention = categoryPolicy.id === 'database' && dbRetentionDays !== undefined
      ? dbRetentionDays
      : categoryPolicy.retentionDays
    // A candidate with a window of its own (attachments by ticket type) is held to it as threshold and as floor alike.
    const windowOf = (candidate: FinalCandidate, fallback: number): number => candidate.retentionDays ?? fallback
    const safeCandidates = categoryCandidates.filter((candidate) => candidate.safe && candidate.ageDays !== undefined)
    const retentionCandidates = safeCandidates.filter((candidate) => candidate.ageDays! >= windowOf(candidate, effectiveRetention))
    let remainingBytes = totalBytes

    for (const candidate of retentionCandidates) {
      candidate.eligible = true
      candidate.selectedThreshold = windowOf(candidate, effectiveRetention)
      candidate.reason = `${candidate.safeReason}; ${describeAge(candidate.ageDays)} meets the retention threshold of ${candidate.selectedThreshold}d`
      remainingBytes -= candidate.logicalBytes
    }

    // The database category never fills down under capacity pressure: rows
    // inside the retention window are never removed just because the DB file
    // is large.
    if (categoryPolicy.id !== 'database' && remainingBytes > categoryPolicy.targetBytes) {
      const capacityCandidates = safeCandidates
        .filter((candidate) => !candidate.eligible && candidate.ageDays! >= windowOf(candidate, categoryPolicy.minimumRetentionDays))
        .sort((a, b) => (b.ageDays! - a.ageDays!) || a.id.localeCompare(b.id))
      for (const candidate of capacityCandidates) {
        if (remainingBytes <= categoryPolicy.targetBytes) break
        candidate.eligible = true
        candidate.selectedThreshold = categoryPolicy.minimumRetentionDays
        candidate.reason = `${candidate.safeReason}; ${describeAge(candidate.ageDays)} meets the over-capacity minimum of ${categoryPolicy.minimumRetentionDays}d`
        remainingBytes -= candidate.logicalBytes
      }
    }

    for (const candidate of categoryCandidates) {
      if (candidate.eligible || !candidate.safe) continue
      if (candidate.ageDays === undefined) {
        candidate.reason = 'no age evidence; protected'
      } else if (candidate.ageDays < windowOf(candidate, categoryPolicy.minimumRetentionDays)) {
        const floor = windowOf(candidate, categoryPolicy.minimumRetentionDays)
        candidate.reason = `${candidate.safeReason}; ${describeAge(candidate.ageDays)} is below the minimum diagnostic retention of ${floor}d; protected`
      } else {
        candidate.reason = `${candidate.safeReason}; ${describeAge(candidate.ageDays)} was not selected for capacity; protected`
      }
    }
  }

  const categories: StorageCleanupCategorySummary[] = []
  for (const categoryPolicy of policy.categories) {
    const list = candidates.filter((candidate) => candidate.category === categoryPolicy.id)
    let totalBytes = 0
    let eligibleBytes = 0
    let protectedBytes = 0
    let eligibleCount = 0
    let protectedCount = 0
    for (const candidate of list) {
      totalBytes += candidate.logicalBytes
      if (candidate.eligible) {
        eligibleBytes += candidate.estimatedEligibleBytes ?? candidate.logicalBytes
        protectedBytes += Math.max(0, candidate.logicalBytes - (candidate.estimatedEligibleBytes ?? candidate.logicalBytes))
        eligibleCount += 1
      } else {
        protectedBytes += candidate.logicalBytes
        protectedCount += 1
      }
    }
    categories.push({
      id: categoryPolicy.id,
      totalBytes,
      eligibleBytes,
      protectedBytes,
      candidateCount: list.length,
      eligibleCount,
      protectedCount,
      targetBytes: categoryPolicy.targetBytes,
      overCapacity: overCapacityById.get(categoryPolicy.id) ?? false,
    })
  }

  const candidatesById = new Map<string, FinalCandidate>()
  for (const candidate of candidates) {
    candidatesById.set(`${candidate.category}:${candidate.id}`, candidate)
  }

  return { candidates, categories, candidatesById }
}

function toEvidence(candidate: FinalCandidate): StorageCleanupPathEvidence {
  return {
    id: candidate.id,
    category: candidate.category,
    path: candidate.path,
    ownership: candidate.ownership,
    logicalBytes: candidate.logicalBytes,
    allocatedBytes: candidate.allocatedBytes,
    eligible: candidate.eligible,
    reason: candidate.reason,
  }
}

// ─── Public API ─────────────────────────────────────────────────────

function resolveConfiguredStateRoot(options: ManagedCleanupOptions): string {
  return resolve(options.stateRoot ?? resolveWrenyardStateRoot())
}

async function canonicalizeStateRoot(configuredRoot: string): Promise<{ path: string; stats: Stats }> {
  const stateRoot = await realpath(configuredRoot)
  const stats = await lstat(stateRoot)
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error('configured state root is not a directory')
  }
  return { path: stateRoot, stats }
}

function resolveProjectManager(options: ManagedCleanupOptions, stateRoot: string): ProjectManager | undefined {
  if (options.projectManager !== undefined) return options.projectManager
  const workspaceRoot = options.workspaceRoot ?? wrenyardWorkspaceFromEnv()
  if (workspaceRoot === null || workspaceRoot === undefined) return undefined
  try {
    return new ProjectManager({ workspaceRoot, stateRoot })
  } catch {
    return undefined
  }
}

/** Categories selected by the caller, always a subset of the recognized ids. */
function selectedCategories(options: ManagedCleanupOptions): Set<StorageCleanupCategoryId> {
  const recognized = new Set<StorageCleanupCategoryId>(MANAGED_CLEANUP_POLICY.categories.map((category) => category.id))
  const requested = options.categories
  if (requested === undefined || requested.length === 0) {
    recognized.delete('legacy')
    return recognized
  }
  return new Set(requested.filter((id): id is StorageCleanupCategoryId => recognized.has(id)))
}

/** The reported policy, restricted to the selected categories. */
function filteredPolicy(selected: ReadonlySet<StorageCleanupCategoryId>): StorageCleanupPolicy {
  return { categories: MANAGED_CLEANUP_POLICY.categories.filter((category) => selected.has(category.id)) }
}

/**
 * Read-only inventory of managed artifacts, logs, client state and worktrees.
 * Always scans fresh; never mutates the filesystem or the database.
 */
export async function previewManagedCleanup(options: ManagedCleanupOptions = {}): Promise<CleanupPreviewResult> {
  const now = options.now ?? new Date()
  const db = tryGetDb(options.db)
  const configuredRoot = resolveConfiguredStateRoot(options)
  const { path: stateRoot } = await canonicalizeStateRoot(configuredRoot)
  const pm = resolveProjectManager(options, stateRoot)
  const selected = selectedCategories(options)
  const policy = filteredPolicy(selected)
  const retentionDays = resolveRetentionDays(options)
  const raw = await collectRawCandidates(stateRoot, configuredRoot, db, pm, now, selected, retentionDays, options.configPath)
  const finalized = finalize(raw, policy, retentionDays)

  let totalLogicalBytes = 0
  let totalAllocatedBytes = 0
  for (const candidate of finalized.candidates) {
    totalLogicalBytes += candidate.logicalBytes
    totalAllocatedBytes += candidate.allocatedBytes
  }

  return {
    generatedAt: now.toISOString(),
    stateRoot,
    policy,
    candidates: finalized.candidates.map(toEvidence),
    categories: finalized.categories,
    totalLogicalBytes,
    totalAllocatedBytes,
  }
}

/**
 * Cooperative shutdown state for managed cleanup.
 *
 * `cleanupStopping` is the admission cutoff: once daemon close begins, no new
 * run is admitted. `cleanupStopRequested` is the cooperative stop token an
 * in-flight run checks before filesystem removals and between DB batches.
 * The drain deadline fences later SQL from suspended cleanup, including audit
 * finalization.
 */
let cleanupStopping = false
let cleanupStopRequested = false
let suspendedCleanupFence = false

function cleanupDbUsable(db: WrenyardDatabase): boolean {
  return !suspendedCleanupFence && db.open
}

function delayWithUnref(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms)
    timer.unref?.()
  })
}

let activeRun: Promise<CleanupRunResult> | undefined

export function isManagedCleanupRunning(): boolean {
  return activeRun !== undefined
}

/**
 * Execute an eligible-only cleanup. Runs are serialized inside the process so
 * two concurrent requests cannot race the same paths. Every removal is
 * preceded by a fresh per-path revalidation; a candidate that is no longer
 * provably safe is protected rather than removed.
 */
export function runManagedCleanup(options: ManagedCleanupOptions = {}): Promise<CleanupRunResult> {
  // Admission cutoff: a close in progress must never queue new cleanup work.
  if (cleanupStopping) {
    return Promise.reject(new Error('cleanup is stopping; no new cleanup run is admitted'))
  }
  const db = tryGetDb(options.db)
  const previous = activeRun
  const next = (async (): Promise<CleanupRunResult> => {
    if (previous !== undefined) {
      await previous.catch(() => undefined)
    }
    return runManagedCleanupInner(options, db)
  })()
  activeRun = next
  return next.finally(() => {
    if (activeRun === next) activeRun = undefined
  })
}

/**
 * Each interval fire runs every category in its own audited run and first tells
 * `onRound` that a storage cleanup round began, so periodic work that shares
 * this cadence can follow it.
 */
export function scheduleManagedCleanup(
  workspaceRoot: () => string | undefined,
  onError: (category: StorageCleanupCategoryId, error: unknown) => void,
  onRound?: () => void,
  configPath?: string,
): NodeJS.Timeout {
  let pending = false
  const timer = setInterval(() => {
    if (pending || cleanupStopping) return
    const workspace = workspaceRoot()
    if (workspace === undefined) return
    pending = true
    onRound?.()
    // Each category gets its own audited run. The managed queue serializes
    // them in policy order, including when a category fails.
    void Promise.allSettled(STORAGE_CLEANUP_CATEGORIES.filter(category => category !== 'legacy').map(category =>
      runManagedCleanup({ categories: [category], workspaceRoot: workspace, configPath, trigger: 'scheduled' })
        .catch(error => onError(category, error)),
    )).finally(() => { pending = false })
  }, CLEANUP_INTERVAL_MS)
  timer.unref?.()
  return timer
}

/**
 * Begin cleanup shutdown: refuse admission of any new run and ask the in-flight
 * serialized run to interrupt itself before the next removal or at a DB yield
 * boundary. Idempotent, and safe to call when nothing is running.
 */
export function stopManagedCleanup(): void {
  cleanupStopping = true
  cleanupStopRequested = true
}

/**
 * Bounded drain of the serialized cleanup chain, awaited by daemon close before
 * the database is released. Returns true when the chain drained and false when
 * the deadline expired first.
 *
 * The timer only bounds the wait; cancellation is cooperative, driven by the
 * stop token checked at every DB batch and vacuum yield boundary, so this is
 * not a race-only pseudo-cancellation. When the deadline wins, the fence is
 * armed so a suspended run can never resume SQL against a released or closed
 * database.
 */
export async function drainManagedCleanup(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  for (;;) {
    const pending = activeRun
    if (pending === undefined) return true
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await Promise.race([pending.catch(() => undefined), delayWithUnref(remaining)])
    // The slot advances when a run settles, or holds a newly chained run.
    if (activeRun === pending && Date.now() >= deadline) break
  }
  suspendedCleanupFence = true
  return false
}

/**
 * Clear cleanup shutdown state so a daemon started later in the same process can
 * schedule and admit cleanup again. Close leaves cleanup stopping until this
 * runs.
 */
export function resetManagedCleanupShutdown(): void {
  cleanupStopping = false
  cleanupStopRequested = false
  suspendedCleanupFence = false
}

interface CleanupAuditOutcome {
  path: string
  category: StorageCleanupCategoryId
  status: string
  reason: string
  logicalBytes: number
  allocatedBytes: number
  startedAt: string
  finishedAt: string | null
}

interface CleanupAuditPayload {
  id?: number
  trigger: string
  startedAt: string
  finishedAt: string | null
  removedLogicalBytes: number
  removedAllocatedBytes: number
  outcomes: CleanupAuditOutcome[]
}

async function runManagedCleanupInner(options: ManagedCleanupOptions, db: WrenyardDatabase | undefined): Promise<CleanupRunResult> {
  // A run already queued behind another one is interrupted before it touches
  // the database rather than starting work during shutdown.
  if (cleanupStopRequested) throw new Error('cleanup was interrupted by shutdown before any removal')
  options.signal?.throwIfAborted()
  if (db === undefined) throw new Error('cleanup audit database is unavailable; no paths were removed')
  const stopped = () => options.signal?.aborted === true || cleanupStopped(db)
  const interruptedReason = () => options.signal?.aborted ? 'cleanup cancelled by caller; run is partial' : CLEANUP_INTERRUPTED
  const now = options.now ?? new Date()
  const configuredRoot = resolveConfiguredStateRoot(options)
  const root = await canonicalizeStateRoot(configuredRoot)
  const stateRoot = root.path
  const rootUnchanged = async () => {
    try {
      return await realpath(configuredRoot) === stateRoot && sameIdentity(root.stats, await lstat(stateRoot))
    } catch (error) {
      if (isMissingError(error)) return false
      throw error
    }
  }
  const pm = resolveProjectManager(options, stateRoot)
  const selected = selectedCategories(options)
  const policy = filteredPolicy(selected)
  const trigger = options.trigger ?? 'rpc'
  const startedAt = now.toISOString()

  const retentionDays = resolveRetentionDays(options)
  const raw = await collectRawCandidates(stateRoot, configuredRoot, db, pm, now, selected, retentionDays, options.configPath)
  if (!cleanupDbUsable(db)) throw new Error('cleanup audit database was suspended; no paths were removed')
  const finalized = finalize(raw, policy, retentionDays)
  const auditPayload: CleanupAuditPayload = {
    trigger,
    startedAt,
    finishedAt: null,
    removedLogicalBytes: 0,
    removedAllocatedBytes: 0,
    outcomes: finalized.candidates.map((candidate) => ({
      path: candidate.path,
      category: candidate.category,
      status: candidate.eligible ? 'pending' : 'protected',
      reason: candidate.eligible ? 'removal planned; awaiting revalidation' : candidate.reason,
      logicalBytes: candidate.logicalBytes,
      allocatedBytes: candidate.allocatedBytes,
      startedAt,
      finishedAt: null,
    })),
  }
  const record = await insertRunRecord(db, startedAt, trigger, auditPayload)
  auditPayload.id = record.id

  const outcomes: StorageCleanupOutcome[] = []
  let removedLogicalBytes = 0
  let removedAllocatedBytes = 0
  let currentFinishedAt = startedAt

  for (let index = 0; index < finalized.candidates.length; index += 1) {
    const candidate = finalized.candidates[index] as FinalCandidate
    const auditOutcome = auditPayload.outcomes[index] as CleanupAuditOutcome
    let outcome: StorageCleanupOutcome

    const attempted = candidate.eligible && !stopped()
    if (attempted) {
      auditOutcome.startedAt = new Date().toISOString()
      const removal = await removeEligible(stateRoot, root.stats.dev, rootUnchanged, db, pm, candidate, now, stopped, interruptedReason, options.configPath)
      outcome = removal.outcome
    } else {
      outcome = {
        id: candidate.id,
        category: candidate.category,
        path: candidate.path,
        status: candidate.eligible ? 'skipped' : 'protected',
        reason: candidate.eligible ? interruptedReason() : candidate.reason,
        logicalBytes: 0,
        allocatedBytes: 0,
      }
    }

    outcomes.push(outcome)
    if (outcome.status === 'removed') {
      removedLogicalBytes += outcome.logicalBytes
      removedAllocatedBytes += outcome.allocatedBytes
    }
    currentFinishedAt = new Date().toISOString()
    auditOutcome.path = outcome.path
    auditOutcome.status = outcome.status
    auditOutcome.reason = outcome.reason
    auditOutcome.logicalBytes = outcome.logicalBytes
    auditOutcome.allocatedBytes = outcome.allocatedBytes
    auditOutcome.finishedAt = currentFinishedAt
    auditPayload.removedLogicalBytes = removedLogicalBytes
    auditPayload.removedAllocatedBytes = removedAllocatedBytes
    // Keep completed outcomes visible while the next path is still in flight.
    if (attempted && cleanupDbUsable(db)) await updateRunRecord(db, record.id, auditPayload, currentFinishedAt)
  }

  currentFinishedAt = new Date().toISOString()
  auditPayload.finishedAt = currentFinishedAt
  // The database is still live for a cooperative interrupt, so the audit is
  // finalized here. Once the drain deadline has armed the fence, no statement
  // is issued at all.
  if (cleanupDbUsable(db)) await updateRunRecord(db, record.id, auditPayload, currentFinishedAt)
  const finishedRecord = { ...record, finishedAt: currentFinishedAt }

  try {
    await pm?.sweepWorkerTemps()
  } catch (error) {
    writeDaemonLog('warn', 'worker temporary directory cleanup failed during storage cleanup', error)
  }

  return {
    runId: `${startedAt}#${trigger}`,
    generatedAt: currentFinishedAt,
    stateRoot,
    trigger,
    policy: policy,
    outcomes,
    categories: finalized.categories,
    removedLogicalBytes,
    removedAllocatedBytes,
    record: finishedRecord,
  }
}

const CLEANUP_INTERRUPTED = 'cleanup interrupted by daemon shutdown; run is partial'

interface RemovalResult {
  outcome: StorageCleanupOutcome
}

async function removeEligible(
  stateRoot: string,
  rootDevice: number,
  rootUnchanged: () => Promise<boolean>,
  db: WrenyardDatabase | undefined,
  pm: ProjectManager | undefined,
  candidate: FinalCandidate,
  now: Date,
  stopped: () => boolean,
  interruptedReason: () => string,
  configPath?: string,
): Promise<RemovalResult> {
  const base = { id: candidate.id, category: candidate.category, path: candidate.path }
  const failed = (reason: string): RemovalResult => ({
    outcome: { ...base, status: 'failed', reason, logicalBytes: 0, allocatedBytes: 0 },
  })
  const protectedOutcome = (reason: string): RemovalResult => ({
    outcome: { ...base, status: 'protected', reason, logicalBytes: 0, allocatedBytes: 0 },
  })

  const interrupted = (): RemovalResult => ({
    outcome: { ...base, status: 'skipped', reason: interruptedReason(), logicalBytes: 0, allocatedBytes: 0 },
  })
  const removePath = async (stats: Stats | undefined, measure: Measure, reason: string): Promise<RemovalResult> => {
    if (stopped()) return interrupted()
    if (!sameIdentity(candidate.stats, stats) || !await rootUnchanged()) {
      return protectedOutcome('state root or candidate identity changed; protected')
    }
    const current = await inspectPath(stateRoot, candidate.path, rootDevice)
    if (current.error || !sameIdentity(stats, current.stats) || stats.ctimeMs !== current.stats.ctimeMs
      || !(candidate.isDir ? current.stats.isDirectory() : current.stats.isFile())) {
      return protectedOutcome('candidate changed or is no longer confined; protected')
    }
    if (stopped()) return interrupted()
    await rm(candidate.path, { recursive: candidate.isDir })
    return removedOutcome(base, measure, reason)
  }

  try {
    if (!await rootUnchanged()) return protectedOutcome('state root changed; protected')
    if (stopped()) return interrupted()
    switch (candidate.category) {
      case 'legacy': {
        if (!candidate.legacy) return protectedOutcome('legacy entry ownership is unproven; protected')
        const reason = await applyLegacyEntry(candidate.legacy, now, configPath, async () => await rootUnchanged() && !stopped())
        if (stopped() && !reason) return interrupted()
        if (!reason) return protectedOutcome('legacy entry changed or could not be proven safe; protected')
        // A config rewrite reports the action but does not count the backup as reclaimed space.
        const measure = candidate.legacy.action === 'archive-config' ? { logicalBytes: 0, allocatedBytes: 0 } : candidate
        return removedOutcome(base, measure, reason)
      }
      case 'ticket-chats':
      case 'ticket-sessions':
      case 'bot-agents': {
        if (!pm || !candidate.record || candidate.selectedThreshold === undefined) return protectedOutcome('session record ownership is unproven; protected')
        const { measure, reason, stats } = await inspectAndMeasure(stateRoot, candidate.path)
        if (stopped()) return interrupted()
        if (reason || measure?.newestMtimeMs === undefined) return protectedOutcome(reason ?? 'unreadable session record; protected')
        const cutoff = now.getTime() - candidate.selectedThreshold * DAY_MS
        if (measure.newestMtimeMs >= cutoff) return protectedOutcome('session record changed within the retention window; protected')
        const block = await sessionRecordBlock(stateRoot, pm.workspaceRoot, candidate.record, cutoff)
        if (block) return protectedOutcome(block)
        return await removePath(stats, measure, 'removed expired session record')
      }
      case 'evidence': {
        const [key, todoId] = candidate.id.split('/')
        if (!key || !todoId) return protectedOutcome('invalid evidence identity; protected')
        const { measure, reason, stats } = await inspectAndMeasure(stateRoot, candidate.path)
        if (stopped()) return interrupted()
        if (reason || measure?.newestMtimeMs === undefined) return protectedOutcome(reason ?? 'unreadable evidence; protected')
        if (candidate.selectedThreshold === undefined || now.getTime() - measure.newestMtimeMs < candidate.selectedThreshold * DAY_MS) {
          return protectedOutcome('evidence changed within the retention window; protected')
        }
        if (key === 'thumbs') return await removePath(stats, measure, 'removed expired media thumbnail')
        const block = await evidenceBlockReason(stateRoot, pm?.workspaceRoot, key, todoId)
        if (block) return protectedOutcome(block)
        return await removePath(stats, measure, 'removed expired acceptance evidence')
      }
      case 'attachments': {
        const [namespace, ...id] = candidate.id.split('/')
        // `<KEY>` for a ticket directory, `_archive/<entry>` for an archived binary.
        const managed = candidate.subtype === 'archive-entry' ? id.length === 2 && id[0] === ATTACHMENT_ARCHIVE_DIR
          : candidate.subtype === 'ticket-attachments' && id.length === 1
        if (!pm || !namespace || !managed) return protectedOutcome('attachment entry is not a managed attachment directory; protected')
        const { measure, reason, stats } = await inspectAndMeasure(stateRoot, candidate.path)
        if (stopped()) return interrupted()
        if (reason || measure?.newestMtimeMs === undefined) return protectedOutcome(reason ?? 'unreadable attachments; protected')
        // The preview judgement again at the deletion boundary: namespace, ticket record, ticket type and window.
        const policy = await attachmentPolicy(pm.workspaceRoot, namespace, id)
        if ('block' in policy) return protectedOutcome(policy.block)
        if (now.getTime() - measure.newestMtimeMs < policy.retentionDays * DAY_MS) {
          return protectedOutcome('attachments changed within the retention window; protected')
        }
        return await removePath(stats, measure, candidate.subtype === 'archive-entry' ? 'removed expired archived binary' : 'removed expired ticket attachments')
      }
      case 'logs': {
        const prefix = `${CLOSED_LOG_DIRECTORY}/`
        const refreshed = candidate.subtype === 'log-file'
          ? await assessLog(stateRoot, candidate.id, now)
          : candidate.subtype === 'closed-log' && candidate.id.startsWith(prefix) && candidate.id.length > prefix.length
            ? await assessClosedLog(stateRoot, candidate.id.slice(prefix.length), now)
            : undefined
        if (stopped()) return interrupted()
        if (!refreshed || refreshed.path !== candidate.path) return protectedOutcome('log identity is invalid; protected')
        if (!refreshed.safe || candidate.selectedThreshold === undefined || refreshed.ageDays === undefined || refreshed.ageDays < candidate.selectedThreshold) {
          return protectedOutcome(`revalidation failed: ${refreshed.safeReason}`)
        }
        return await removePath(refreshed.stats, refreshed, `removed ${refreshed.safeReason}`)
      }
      case 'clients': {
        if (candidate.subtype !== 'run-home') {
          return protectedOutcome('client entry is not an owned run home; protected')
        }
        const parts = candidate.id.split('/')
        const family = parts[0]
        const runId = parts[2]
        if (
          parts.length !== 3 || parts[1] !== 'runs' ||
          family === undefined || runId === undefined ||
          !(RUN_HOME_FAMILIES as readonly string[]).includes(family)
        ) {
          return protectedOutcome('run home identity is invalid; protected')
        }
        const refreshed = await assessClientRunHome(stateRoot, family, runId, now)
        if (stopped()) return interrupted()
        if (!refreshed.safe || candidate.selectedThreshold === undefined || refreshed.ageDays === undefined || refreshed.ageDays < candidate.selectedThreshold) {
          return protectedOutcome(`revalidation failed: ${refreshed.safeReason}`)
        }
        return await removePath(refreshed.stats, refreshed, 'removed terminal owned client run home')
      }
      case 'debug': {
        if (candidate.subtype !== 'debug-dir') {
          return protectedOutcome('debug entry is not an owned debug directory; protected')
        }
        const refreshed = await assessDebug(stateRoot, candidate.id, now)
        if (stopped()) return interrupted()
        if (!refreshed.safe || candidate.selectedThreshold === undefined || refreshed.ageDays === undefined || refreshed.ageDays < candidate.selectedThreshold) {
          return protectedOutcome(`revalidation failed: ${refreshed.safeReason}`)
        }
        return await removePath(refreshed.stats, refreshed, 'removed owned debug directory')
      }
      case 'database': {
        if (db === undefined) return protectedOutcome('database is unavailable; protected')
        const retention = candidate.selectedThreshold ?? resolveRetentionDays({})
        return removeDatabaseCandidate(db, base, retention, now, stopped, interruptedReason)
      }
      default:
        return protectedOutcome('category does not permit removal')
    }
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error))
  }
}

/**
 * Bounded, resumable database retention pass. The database worker selects
 * and compacts payloads in place in bounded batches, then reclaims free pages
 * in separate requests.
 *
 * Events: rows older than the cutoff whose type is exactly 'message',
 * 'tool_call' or 'tool_result' get `data` rewritten to a small valid-JSON
 * retention marker; id, execution_id, task_id, seq, type, timestamp, status,
 * exit_code, is_error and created_at stay untouched so sequence allocation
 * and telemetry dedupe remain stable. No other type is touched.
 *
 * The pass is idempotent (already-compacted rows no longer match) and bounded:
 * every statement first selects a fixed window of raw rows by key — the
 * INTEGER `id` primary key for events, so
 * LIMIT bounds the raw rows visited rather than the rows matched, eligibility
 * is resolved only inside that window, and updates run in a small transaction
 * capped by a byte budget. The event cursor stops at the last row actually
 * compacted, so an eligible row left unprocessed by the budget is re-selected
 * instead of skipped.
 *
 * Caller cancellation and shutdown interrupt compaction and reclamation
 * between requests. A completed batch stays committed, and the drain fence
 * prevents a suspended cleanup from issuing further SQL.
 */
async function removeDatabaseCandidate(
  db: WrenyardDatabase,
  base: { id: string; category: StorageCleanupCategoryId; path: string },
  retentionDays: number,
  now: Date,
  stopped: () => boolean,
  interruptedReason: () => string,
): Promise<RemovalResult> {
  const interrupted = (): RemovalResult => ({
    outcome: {
      ...base,
      status: 'skipped',
      reason: interruptedReason(),
      logicalBytes: 0,
      allocatedBytes: 0,
    },
  })
  if (stopped()) return interrupted()
  const before = await readDbPageStats(db)
  const cutoffIso = new Date(now.getTime() - retentionDays * 86_400_000).toISOString()
  let compactedEvents = 0

  let lastEventId = 0
  while (!stopped()) {
    const batch = await db.compactEvents({
      afterId: lastEventId, cutoff: cutoffIso, marker: RETENTION_EVENT_MARKER,
      rowLimit: DB_EVENT_BATCH_ROWS, byteLimit: DB_BATCH_BYTE_BUDGET,
    })
    if (batch === undefined) break
    lastEventId = batch.cursor
    compactedEvents += batch.compacted
  }

  // Reclaim free pages in yielded chunks; incremental_vacuum is safe under WAL
  // and a no-op when the database is not in INCREMENTAL mode.
  try {
    await runIncrementalVacuum(db, DB_VACUUM_PAGE_CHUNK, stopped)
  } catch {
    // Reclamation failure leaves compaction intact; report what was measured.
  }
  const after = cleanupDbUsable(db) ? await readDbPageStats(db) : undefined
  const removedAllocatedBytes = before !== undefined && after !== undefined
    ? Math.max(0, (before.pageCount - after.pageCount) * after.pageSize)
    : 0
  const freedFreelistBytes = before !== undefined && after !== undefined
    ? Math.max(0, (after.freelistCount - before.freelistCount) * after.pageSize)
    : 0

  if (compactedEvents === 0) {
    if (stopped()) return interrupted()
    return {
      outcome: { ...base, status: 'protected', reason: 'no rows older than the retention window required compaction', logicalBytes: 0, allocatedBytes: 0 },
    }
  }
  const summary = `compacted ${compactedEvents} event payloads older than ${retentionDays}d`
  return removedOutcome(
    base,
    { logicalBytes: removedAllocatedBytes + freedFreelistBytes, allocatedBytes: removedAllocatedBytes },
    stopped() ? `${summary} (${interruptedReason()})` : summary,
  )
}

function removedOutcome(
  base: { id: string; category: StorageCleanupCategoryId; path: string },
  measure: Measure,
  reason: string,
): RemovalResult {
  return {
    outcome: {
      ...base,
      status: 'removed',
      reason,
      logicalBytes: measure.logicalBytes,
      allocatedBytes: measure.allocatedBytes,
    },
  }
}

async function insertRunRecord(
  db: WrenyardDatabase,
  startedAt: string,
  trigger: string,
  payload: CleanupAuditPayload,
): Promise<StorageCleanupRunRecord> {
  let id: number
  try {
    const result = await db.run(
      `INSERT INTO storage_cleanup_run (started_at, finished_at, trigger, record_json) VALUES (?, ?, ?, ?)`,
      startedAt, startedAt, trigger, JSON.stringify(payload),
    )
    id = Number(result.lastInsertRowid)
  } catch {
    throw new Error('cleanup audit insert failed; no paths were removed')
  }

  const record = { id, startedAt, finishedAt: startedAt, trigger }
  payload.id = id
  await updateRunRecord(db, id, payload, startedAt)
  try {
    if (!cleanupDbUsable(db)) throw new Error('cleanup database was suspended')
    await db.run(`DELETE FROM storage_cleanup_run WHERE id NOT IN (
      SELECT id FROM storage_cleanup_run ORDER BY id DESC LIMIT 100
    )`)
  } catch {
    throw new Error('cleanup audit retention update failed; no paths were removed')
  }
  return record
}

async function updateRunRecord(
  db: WrenyardDatabase,
  id: number,
  payload: CleanupAuditPayload,
  finishedAt: string,
): Promise<void> {
  try {
    if (!cleanupDbUsable(db)) throw new Error('cleanup database was suspended')
    const result = await db.run(`UPDATE storage_cleanup_run SET finished_at = ?, record_json = ? WHERE id = ?`, finishedAt, JSON.stringify(payload), id)
    if (result.changes !== 1) throw new Error('cleanup audit row was not updated')
  } catch {
    throw new Error(`cleanup audit update failed for run ${id}; no further paths will be removed`)
  }
}
