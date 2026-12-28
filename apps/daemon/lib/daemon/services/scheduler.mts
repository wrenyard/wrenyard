import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type {
  RoutineCreateParams,
  RoutineHistoryResult,
  RoutineListResult,
  RoutineRecord,
  RoutineRunRecord,
  RoutineRunTrigger,
  RoutineUpdateParams,
} from '../../protocol/methods/routine.mts'
import {
  ROUTINE_ID_PATTERN,
  removeRoutine,
  validateRoutine,
  writeRoutine,
  type RoutineDefinition,
} from './bot-agents/routine-files.mts'
import {
  INTERRUPTED_RUN_ERROR,
  MAX_ROUTINE_HISTORY,
  listRoutineHistoryIds,
  readRoutineHistory,
  removeRoutineHistory,
  sanitizeRoutineDiagnostic,
  sortRoutineHistoryDesc,
  trimRoutineHistory,
  writeRoutineHistory,
} from './bot-agents/routine-history.mts'
import { nextRunAfter, parseSchedule, scheduleKeys, updatedSchedule } from './bot-agents/routine-schedule.mts'

/** How often due routines are checked. */
const TICK_MS = 5_000
/** At most this many active or paused routines may exist per bot. */
const MAX_PER_BOT = 50
const MAX_PROMPT_LENGTH = 4_000

/** Diagnostic sink; wired to the daemon log by the caller. */
export type SchedulerLog = (level: 'info' | 'warn' | 'error', message: string, meta?: unknown) => void

/** Metadata attached when a routine triggers a bot wake. */
export interface RoutineWakeMeta {
  runId: string
  trigger: RoutineRunTrigger
}

/** Terminal outcome reported back by the bot kernel once a routine turn settles. */
export type RoutineRunOutcome =
  | { status: 'succeeded'; summary?: string; finishedAt?: string }
  | { status: 'failed'; error: string; finishedAt?: string }

/**
 * A due routine wakes its owning bot agent through this callback instead of
 * sending into a session. A rejection (for example an unknown or disabled bot)
 * settles the run as `failed` and records redacted `lastError`; a resolved call
 * leaves the run in `running` until the kernel settles it via `completeRun`.
 */
export type RoutineWake = (routine: RoutineRecord, meta: RoutineWakeMeta) => void | Promise<void>

export interface CreateSchedulerOptions {
  /** JSON state file holding `{ version: 1, routines: [...] }`. */
  statePath: string
  /**
   * Directory holding per-routine JSONL run history files
   * (`<stateRoot>/routines-history/<wsHash>`). Defaults to a workspace-hashed
   * sibling directory next to `statePath`.
   */
  historyDir?: string
  /** Wakes the owning bot agent when a routine fires. */
  wake: RoutineWake
  /**
   * Workspace root this scheduler instance serves. Every routine is associated
   * with the workspace that owned it; a scheduler never lists or fires a
   * routine belonging to any other workspace, so a hot switch cannot make one
   * workspace's routine fire into another workspace's bots.
   */
  workspaceRoot: string
  log?: SchedulerLog
  /**
   * Admission gate checked at tick entry and again immediately before every
   * wake. The daemon returns false while a hot switch or shutdown is staging,
   * so a suppressed scheduler cannot start a wake after isIdle was observed.
   */
  canRun?: () => boolean
  /**
   * Optional per-bot busy gate. When it returns true for a due routine, the
   * tick skips that routine without touching its nextRunAt or runCount, so it
   * fires on a later tick once the routine has no wake being processed or
   * queued. Open rounds waiting on watched sessions do not count as busy.
   * Manual `run(id)` also honors this gate.
   */
  busy?: (routine: RoutineRecord) => boolean
  /**
   * The directory of one bot's routine files on this device. Routine files are
   * the definitions: create, update and remove write them, and {@link
   * Scheduler.sync} adopts them. Without it routines live only in the store.
   */
  routinesDir?: (botId: string) => string
}

export interface Scheduler {
  /**
   * Load persisted routines and prepare the workspace association without
   * firing any routine or arming the poll timer, so a hot switch can stage
   * this before it publishes.
   */
  prepare(): Promise<void>
  /** Fire any due routines once, then poll every 5s. Prepare must precede it. */
  start(): Promise<void>
  /** Stop polling and make later ticks no-ops. */
  stop(): void
  /** True while a tick is firing due routines; the daemon treats it as in-flight work. */
  readonly ticking: boolean
  /** Await every queued write; rejects when the latest write failed. */
  flush(): Promise<void>
  list(botId?: string): RoutineListResult
  create(input: RoutineCreateParams): RoutineRecord
  update(id: string, patch: RoutineUpdateParams): RoutineRecord
  run(id: string): RoutineRecord
  remove(id: string): void
  /** Remove every routine belonging to `botId` on this device (scheduler state and files) and flush. */
  removeForBot(botId: string): Promise<void>
  /** Read recent run history of one routine, newest first (at most 100). */
  history(id: string, limit?: number): RoutineHistoryResult
  /** Settle an in-flight routine run after the bot agent turn finishes. */
  completeRun(routineId: string, runId: string, outcome: RoutineRunOutcome): void
  /**
   * Adopt one bot's routine files: create, change or drop its stored routines
   * so they match, keeping run state for the same ids. `undefined` means the
   * bot has no routines directory yet; its stored routines are then written out
   * as files once, so nothing is lost on the move to files.
   */
  sync(botId: string, definitions: readonly RoutineDefinition[] | undefined): void
  /** One bot's recorded last-run timestamps, by routine id. */
  lastRunAt(botId: string): ReadonlyMap<string, string>
}

interface SchedulerStateFile {
  version: 1
  routines: unknown[]
  /**
   * Original workspace root per routine id. A store written before workspace
   * switching existed has no map; every record in it is associated with the
   * workspace active at its first load and persisted there, so a later switch
   * can never re-home a legacy routine. Entries for removed routines are
   * dropped on the next write.
   */
  workspaces?: Record<string, string>
}

function copyRecord(record: RoutineRecord): RoutineRecord {
  return structuredClone(record)
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/** A structurally valid persisted record, or undefined for anything malformed. */
function readRecord(value: unknown): RoutineRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (
    typeof record.id !== 'string'
    || typeof record.botId !== 'string'
    || typeof record.prompt !== 'string'
    || typeof record.createdAt !== 'string'
    || typeof record.runCount !== 'number'
    || (record.state !== 'active' && record.state !== 'paused' && record.state !== 'finished' && record.state !== 'failed')
    || (record.name !== undefined && typeof record.name !== 'string')
  ) {
    return undefined
  }
  let schedule
  try {
    schedule = parseSchedule(record)
  } catch {
    return undefined
  }
  return {
    id: record.id,
    botId: record.botId,
    prompt: record.prompt,
    ...schedule,
    // A routine an older store ended (finished or failed) comes back paused.
    state: record.state === 'active' ? 'active' : 'paused',
    createdAt: record.createdAt,
    ...(typeof record.name === 'string' ? { name: record.name } : {}),
    ...(typeof record.nextRunAt === 'string' ? { nextRunAt: record.nextRunAt } : {}),
    ...(typeof record.lastRunAt === 'string' ? { lastRunAt: record.lastRunAt } : {}),
    ...(typeof record.lastError === 'string' ? { lastError: record.lastError } : {}),
    runCount: record.runCount,
  }
}

function elapsedMs(startedAt: string, finishedAt: string): number {
  const start = Date.parse(startedAt)
  const end = Date.parse(finishedAt)
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0
}

function defaultHistoryDir(statePath: string, workspaceRoot: string): string {
  const wsHash = createHash('sha256').update(workspaceRoot, 'utf8').digest('hex')
  return join(dirname(statePath), 'routines-history', wsHash)
}

/**
 * Daemon-owned routine service. Routines belong to bots: the store keeps them
 * in memory, persists every mutation through one serialized write chain, and a
 * 5 second timer wakes each due routine's owning bot agent.
 */
export function createScheduler(options: CreateSchedulerOptions): Scheduler {
  const { statePath, historyDir, wake, log, workspaceRoot, canRun, busy, routinesDir } = options
  const resolvedHistoryDir = historyDir ?? defaultHistoryDir(statePath, workspaceRoot)
  /** The latest routine files per bot, applied again after the store loads. */
  const definitions = new Map<string, readonly RoutineDefinition[] | undefined>()
  let routines: RoutineRecord[] = []
  // Keep historical event records on disk across scheduled routine updates.
  const ignoredRecords: Record<string, unknown>[] = []
  /** Original workspace root per routine id (see SchedulerStateFile.workspaces). */
  const routineWorkspaces = new Map<string, string>()
  /** Per-routine run history cache (chronological order, max 100 entries). */
  const historyByRoutine = new Map<string, RoutineRunRecord[]>()
  /** Routine ids queued for immediate manual execution via `run(id)`. */
  const manualTriggerIds = new Set<string>()
  /** Set when load() had to associate at least one record with this workspace. */
  let associationDirty = false
  let timer: ReturnType<typeof setInterval> | undefined
  let stopped = false
  let ticking = false
  let pendingTick = false
  /** Set once the state file was loaded and its association prepared. */
  let prepared = false
  let persistChain: Promise<void> = Promise.resolve()
  let fileChain: Promise<void> = Promise.resolve()
  let historyChain: Promise<void> = Promise.resolve()

  /** The workspace that owns one stored record; an unassociated record belongs here. */
  function recordWorkspace(record: RoutineRecord): string {
    return routineWorkspaces.get(record.id) ?? workspaceRoot
  }

  /** Atomically write the state file: temp file plus rename, temp removed on failure. */
  async function writeState(records: RoutineRecord[], associations: Map<string, string>): Promise<void> {
    await mkdir(dirname(statePath), { recursive: true })
    const tempPath = `${statePath}.${process.pid}.${randomUUID()}.tmp`
    const persisted = [...records, ...ignoredRecords]
    const known = new Set(persisted.map(record => record.id))
    const workspaces: Record<string, string> = {}
    for (const [id, root] of associations) {
      if (known.has(id)) workspaces[id] = root
    }
    const payload = JSON.stringify({ version: 1, routines: persisted, workspaces } satisfies SchedulerStateFile)
    try {
      await writeFile(tempPath, payload, 'utf-8')
      await rename(tempPath, statePath)
    } catch (error) {
      await unlink(tempPath).catch(() => {})
      throw error
    }
  }

  /**
   * Serialize every mutation's write so two persists never interleave. A normal
   * mutation's failed write is logged, never thrown; flush() observes the same
   * chain's rejection for the workspace-switch path.
   */
  function persist(): void {
    const snapshot = routines.map(copyRecord)
    const associations = new Map(routineWorkspaces)
    persistChain = persistChain
      .then(() => writeState(snapshot, associations), () => writeState(snapshot, associations))
    void persistChain.catch((error: unknown) => {
      log?.('warn', 'scheduler failed to persist routines', error)
    })
  }

  /** Serialize JSONL history writes so concurrent updates never interleave. */
  function persistHistory(routineId: string): Promise<void> {
    if (!ROUTINE_ID_PATTERN.test(routineId)) return Promise.resolve()
    const snapshot = (historyByRoutine.get(routineId) ?? []).map(run => ({ ...run }))
    const write = historyChain.then(
      () => writeRoutineHistory(resolvedHistoryDir, routineId, snapshot),
      () => writeRoutineHistory(resolvedHistoryDir, routineId, snapshot),
    )
    historyChain = write
    void write.catch((error: unknown) => {
      log?.('warn', `scheduler failed to persist routine history ${routineId}`, error)
    })
    return write
  }

  /** Clear cached history and remove the corresponding JSONL file from disk. */
  function deleteHistory(routineId: string): void {
    historyByRoutine.delete(routineId)
    if (!ROUTINE_ID_PATTERN.test(routineId)) return
    historyChain = historyChain.then(
      () => removeRoutineHistory(resolvedHistoryDir, routineId),
      () => removeRoutineHistory(resolvedHistoryDir, routineId),
    )
    void historyChain.catch((error: unknown) => {
      log?.('warn', `scheduler failed to remove routine history ${routineId}`, error)
    })
  }

  /** Record a busy-skip event, coalescing adjacent `skipped` records to avoid flooding. */
  function recordSkippedRun(record: RoutineRecord, trigger: RoutineRunTrigger, at: Date): void {
    const nowIso = at.toISOString()
    const existing = historyByRoutine.get(record.id) ?? []
    const last = existing.at(-1)
    if (last && last.status === 'skipped') {
      const skippedCount = (last.skippedCount ?? 1) + 1
      last.skippedCount = skippedCount
      last.finishedAt = nowIso
      last.summary = `任务仍在运行中，已连续跳过 ${skippedCount} 次`
      historyByRoutine.set(record.id, existing)
      persistHistory(record.id)
      return
    }
    const skippedRecord: RoutineRunRecord = {
      runId: randomUUID(),
      routineId: record.id,
      botId: record.botId,
      trigger,
      status: 'skipped',
      startedAt: nowIso,
      finishedAt: nowIso,
      summary: '任务仍在运行中，已跳过本次触发',
      skippedCount: 1,
    }
    historyByRoutine.set(record.id, trimRoutineHistory([...existing, skippedRecord], MAX_ROUTINE_HISTORY))
    persistHistory(record.id)
  }

  /** Append and durably persist a `running` record before invoking `wake()`. */
  async function startRunRecord(
    record: RoutineRecord,
    trigger: RoutineRunTrigger,
    startedAt: string,
  ): Promise<{ runRecord: RoutineRunRecord; persistError?: unknown }> {
    const runRecord: RoutineRunRecord = {
      runId: randomUUID(),
      routineId: record.id,
      botId: record.botId,
      trigger,
      status: 'running',
      startedAt,
    }
    const existing = historyByRoutine.get(record.id) ?? []
    historyByRoutine.set(record.id, trimRoutineHistory([...existing, runRecord], MAX_ROUTINE_HISTORY))
    try {
      await persistHistory(record.id)
      return { runRecord }
    } catch (error) {
      return { runRecord, persistError: error }
    }
  }

  /** Transition an in-flight run to `failed` with redacted error text. */
  function failRunRecord(routineId: string, runId: string, rawError: string, finishedAt: string): string {
    const error = sanitizeRoutineDiagnostic(rawError, 500) || '例行任务执行失败'
    const runs = historyByRoutine.get(routineId)
    const run = runs?.find(candidate => candidate.runId === runId)
    if (run && run.status === 'running') {
      run.status = 'failed'
      run.finishedAt = finishedAt
      run.durationMs = elapsedMs(run.startedAt, finishedAt)
      run.error = error
      delete run.summary
      persistHistory(routineId)
    }
    return error
  }

  /** Await every queued write; rejects when the latest write failed. */
  async function flush(): Promise<void> {
    const results = await Promise.allSettled([persistChain, fileChain, historyChain])
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason
    }
  }

  /** Load the state file; a missing file is empty, unreadable or invalid logs. */
  async function load(): Promise<RoutineRecord[]> {
    let raw: string
    try {
      raw = await readFile(statePath, 'utf-8')
    } catch (error) {
      if (isMissingFile(error)) return []
      log?.('warn', `scheduler could not read ${statePath}; starting with an empty routine list`, error)
      return []
    }
    try {
      const parsed = JSON.parse(raw) as unknown
      const list = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as { routines?: unknown }).routines
        : undefined
      if (!Array.isArray(list)) throw new Error('invalid routine store')
      // Read the persisted original-workspace association. A store written
      // before workspace switching existed has none; each of its records is
      // associated with THIS workspace — the one active at its first load after
      // the upgrade — and the association is persisted so a later switch can no
      // longer re-home a legacy routine.
      const storedWorkspaces = new Map<string, string>()
      const rawWorkspaces = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as { workspaces?: unknown }).workspaces
        : undefined
      if (rawWorkspaces && typeof rawWorkspaces === 'object' && !Array.isArray(rawWorkspaces)) {
        for (const [id, root] of Object.entries(rawWorkspaces as Record<string, unknown>)) {
          if (typeof root === 'string' && root !== '') storedWorkspaces.set(id, root)
        }
      }
      const records: RoutineRecord[] = []
      for (const entry of list) {
        if (entry?.on === 'todo') {
          ignoredRecords.push(entry)
          continue
        }
        const record = readRecord(entry)
        if (!record) continue
        records.push(record)
        const assigned = storedWorkspaces.get(record.id) ?? workspaceRoot
        if (storedWorkspaces.get(record.id) !== assigned) associationDirty = true
        storedWorkspaces.set(record.id, assigned)
      }
      routineWorkspaces.clear()
      for (const [id, root] of storedWorkspaces) routineWorkspaces.set(id, root)
      return records
    } catch (error) {
      log?.('warn', `scheduler found invalid content in ${statePath}; starting with an empty routine list`, error)
      return []
    }
  }

  /**
   * Resolve one stored record by id, rejecting an unknown id or a record owned
   * by another workspace. A scheduler never mutates a routine that does not
   * belong to the workspace it serves.
   */
  function findRecord(id: string): RoutineRecord {
    const record = routines.find(candidate => candidate.id === id)
    if (!record || recordWorkspace(record) !== workspaceRoot) {
      throw new Error(`unknown routine: ${id}`)
    }
    return record
  }

  /** A fresh unique 8 lowercase hex characters id. */
  function nextId(): string {
    let id = randomBytes(4).toString('hex')
    while (routines.some(record => record.id === id)) id = randomBytes(4).toString('hex')
    return id
  }

  /** One polling pass: fire every active record whose nextRunAt has passed. */
  async function tick(): Promise<void> {
    // Admission gate at tick entry: while a hot switch or shutdown is staging,
    // the daemon suppresses the whole pass so no wake can start after isIdle.
    if (stopped || ticking || canRun?.() === false) return
    ticking = true
    try {
      const now = Date.now()
      // Snapshot the ids that are due now. Each live record is re-read before
      // its wake, because an earlier awaited wake in this same tick may have
      // left the store paused, resumed or deleted. A record owned by another
      // workspace is never due here: its wake must not fire into this
      // workspace's bots.
      const dueIds = routines
        .filter(record =>
          recordWorkspace(record) === workspaceRoot
          && record.state === 'active'
          && record.nextRunAt !== undefined
          && Date.parse(record.nextRunAt) <= now)
        .map(record => record.id)
      if (dueIds.length === 0) return
      let changed = false
      for (const id of dueIds) {
        if (stopped) break
        // Re-read the live record: skip it when it was paused, deleted,
        // rescheduled into the future or otherwise left the active state while
        // another wake in this tick was awaited.
        const record = routines.find(candidate => candidate.id === id)
        if (!record || record.state !== 'active' || record.nextRunAt === undefined
          || Date.parse(record.nextRunAt) > now) {
          continue
        }
        // Busy gate: skip while this same routine already has a wake being
        // processed or queued. An open round waiting on watched sessions is
        // not busy, so unrelated routines are not blocked. The record keeps
        // its past nextRunAt and its runCount, so it stays due and fires on a
        // later tick once the routine is free.
        if (busy?.(record)) {
          const skipTrigger: RoutineRunTrigger = manualTriggerIds.has(record.id) ? 'manual' : 'schedule'
          recordSkippedRun(record, skipTrigger, new Date())
          continue
        }
        const dueAt = record.nextRunAt
        // Admission gate re-checked immediately before the wake: a scheduler
        // suppressed by an in-progress switch or shutdown must not start a
        // wake after the daemon was observed idle.
        if (canRun?.() === false) break
        const trigger: RoutineRunTrigger = manualTriggerIds.has(record.id) ? 'manual' : 'schedule'
        manualTriggerIds.delete(record.id)
        const fireAt = new Date()
        const { runRecord, persistError } = await startRunRecord(record, trigger, fireAt.toISOString())
        if (stopped) return
        let wakeError: unknown = persistError
        if (persistError === undefined) {
          // Re-check live record and admission gate after the running record is durably persisted.
          const live = routines.find(candidate => candidate.id === id)
          if (!live) continue
          if (canRun?.() === false) {
            failRunRecord(live.id, runRecord.runId, INTERRUPTED_RUN_ERROR, new Date().toISOString())
            break
          }
          if (live.state !== 'active') {
            failRunRecord(live.id, runRecord.runId, '例行任务已暂停，未唤醒机器人', new Date().toISOString())
            continue
          }
          try {
            await wake(copyRecord(live), { runId: runRecord.runId, trigger })
          } catch (error) {
            wakeError = error
          }
          // A stop request during the awaited wake aborts the rest of this tick
          // without persisting anything: a shutdown rejection must not be stored.
          if (stopped) return
        }
        // Re-read the live record: it may have been paused or deleted while the
        // persistence or wake above was awaited. A deleted record writes nothing.
        const after = routines.find(candidate => candidate.id === id)
        if (!after) continue
        changed = true
        if (after.nextRunAt === dueAt) {
          try {
            after.nextRunAt = nextRunAfter(after, fireAt).toISOString()
          } catch (error) {
            // A leap-day cron can leave the 366-day horizon after this run.
            delete after.nextRunAt
            log?.('warn', `scheduler could not reschedule routine ${after.id}`, error)
          }
        }
        if (wakeError !== undefined) {
          // Persistence failure, enqueue failure, or unavailable bot: immediately converge run to failed.
          const rawMessage = wakeError instanceof Error ? wakeError.message : String(wakeError)
          const redactedError = failRunRecord(after.id, runRecord.runId, rawMessage, new Date().toISOString())
          after.lastError = redactedError
          const action = persistError !== undefined ? 'persist routine history' : `wake bot ${after.botId}`
          log?.('warn', `scheduler failed to ${action} for routine ${after.id}`, wakeError)
          continue
        }
        // Wake was enqueued: keep the run in `running` and wait for the kernel
        // to settle it via `completeRun` before updating runCount/lastRunAt.
        log?.('info', `scheduler enqueued routine ${after.id} (run ${runRecord.runId}) for bot ${after.botId}`)
      }
      if (changed) persist()
    } finally {
      ticking = false
      if (pendingTick && !stopped) {
        pendingTick = false
        void tick()
      }
    }
  }

  /** Write one record's definition file; a failure is logged, never thrown. */
  function saveFile(record: RoutineRecord): void {
    if (routinesDir === undefined) return
    const snapshot = copyRecord(record)
    fileChain = fileChain.then(async () => {
      await writeRoutine(routinesDir(snapshot.botId), snapshot)
    }).catch(error => log?.('warn', `scheduler could not write routine file ${record.id}`, error))
  }

  /** File reloads and RPC updates adopt the same definition while retaining run history. */
  function applyDefinition(record: RoutineRecord, definition: RoutineDefinition, now: Date): void {
    const changed = scheduleKeys.some(key => !isDeepStrictEqual(record[key], definition[key]))
    const resumed = record.state === 'paused' && definition.state === 'active'
    if (changed || (definition.state === 'active' && (record.nextRunAt === undefined
      || (resumed && Date.parse(record.nextRunAt) <= now.getTime())))) {
      record.nextRunAt = nextRunAfter(definition, now).toISOString()
    }
    if (changed) {
      for (const key of scheduleKeys) delete record[key]
    }
    if (definition.name === undefined) delete record.name
    Object.assign(record, definition)
  }

  /** Make one bot's stored routines match its files. */
  function applyDefinitions(botId: string, files: readonly RoutineDefinition[] | undefined): void {
    const owned = routines.filter(record => record.botId === botId && recordWorkspace(record) === workspaceRoot)
    if (files === undefined) {
      for (const record of owned) saveFile(record)
      return
    }
    const now = new Date()
    const wanted = new Map(files.map(file => [file.id, file]))
    let changed = false
    for (const record of owned) {
      if (wanted.has(record.id)) continue
      routines = routines.filter(candidate => candidate !== record)
      routineWorkspaces.delete(record.id)
      manualTriggerIds.delete(record.id)
      deleteHistory(record.id)
      changed = true
    }
    for (const file of files) {
      const record = routines.find(candidate => candidate.id === file.id)
      if (record !== undefined && record.botId !== botId) {
        log?.('warn', `routine ${file.id} of bot ${botId} clashes with a routine of bot ${record.botId}; skipped`)
        continue
      }
      if (record === undefined) {
        routines.push({
          ...file,
          botId,
          createdAt: now.toISOString(),
          ...(file.state === 'active' ? { nextRunAt: nextRunAfter(file, now).toISOString() } : {}),
          runCount: 0,
        })
        routineWorkspaces.set(file.id, workspaceRoot)
        changed = true
        continue
      }
      const before = JSON.stringify(record)
      applyDefinition(record, file, now)
      if (JSON.stringify(record) !== before) changed = true
    }
    if (changed) persist()
  }

  /**
   * Load the state file and prepare the workspace association without firing
   * anything or arming the poll timer, so a hot switch can stage this before it
   * publishes. A prepare after stop() is a no-op.
   */
  async function prepareStore(): Promise<void> {
    if (stopped || prepared) return
    routines = await load()
    prepared = true
    for (const [botId, files] of definitions) applyDefinitions(botId, files)
    // Keep the short restart gap between daemon slots, but skip older missed runs.
    const now = new Date()
    const nowIso = now.toISOString()
    let skipped = false
    for (const record of routines) {
      if (recordWorkspace(record) === workspaceRoot && record.state === 'active' && record.nextRunAt
        && Date.parse(record.nextRunAt) < now.getTime() - 120_000) {
        record.nextRunAt = nextRunAfter(record, now).toISOString()
        skipped = true
      }
    }
    // Load persisted per-routine run history and converge any lingering
    // `running` records from a prior daemon process into `failed`.
    let interrupted = false
    const historyIds = new Set<string>()
    for (const record of routines) {
      if (recordWorkspace(record) === workspaceRoot && ROUTINE_ID_PATTERN.test(record.id)) {
        historyIds.add(record.id)
      }
    }
    try {
      for (const id of await listRoutineHistoryIds(resolvedHistoryDir)) {
        historyIds.add(id)
      }
    } catch (error) {
      log?.('warn', `scheduler could not list routine history directory ${resolvedHistoryDir}`, error)
    }
    for (const id of historyIds) {
      if (stopped) return
      let runs: RoutineRunRecord[]
      try {
        runs = await readRoutineHistory(resolvedHistoryDir, id)
      } catch (error) {
        log?.('warn', `scheduler could not read routine history ${id}`, error)
        continue
      }
      if (runs.length === 0) continue
      let converged = false
      for (const run of runs) {
        if (run.status === 'running') {
          run.status = 'failed'
          run.finishedAt = nowIso
          run.durationMs = elapsedMs(run.startedAt, nowIso)
          run.error = INTERRUPTED_RUN_ERROR
          delete run.summary
          converged = true
        }
      }
      historyByRoutine.set(id, runs)
      if (converged) {
        persistHistory(id)
        const record = routines.find(candidate => candidate.id === id && recordWorkspace(candidate) === workspaceRoot)
        if (record) {
          record.lastError = INTERRUPTED_RUN_ERROR
          interrupted = true
        }
      }
    }
    if (associationDirty || skipped || interrupted) {
      associationDirty = false
      persist()
    }
  }

  /** Fire due routines once, then poll every 5s. A run after stop() is a no-op. */
  async function beginTicking(): Promise<void> {
    if (stopped) return
    await tick()
    if (stopped) return
    timer = setInterval(() => { void tick() }, TICK_MS)
    timer.unref()
  }

  return {
    get ticking(): boolean { return ticking },
    prepare: prepareStore,
    // A start after stop() does nothing: no store load, no initial tick and no
    // interval, so a late start cannot revive a stopped scheduler.
    async start(): Promise<void> {
      await prepareStore()
      await beginTicking()
    },
    flush,
    stop(): void {
      stopped = true
      if (timer) {
        clearInterval(timer)
        timer = undefined
      }
    },
    list(botId?: string): RoutineListResult {
      // Only this workspace's routines are ever listed; another workspace's
      // routines stay owned by that workspace and its bots.
      const filtered = routines.filter(record =>
        recordWorkspace(record) === workspaceRoot
        && (botId === undefined || record.botId === botId))
      const sorted = [...filtered].sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      return { routines: sorted.map(copyRecord) }
    },
    create(input: RoutineCreateParams): RoutineRecord {
      const prompt = input.prompt.trim()
      if (prompt.length === 0) throw new Error('prompt must not be empty')
      if (prompt.length > MAX_PROMPT_LENGTH) throw new Error(`prompt must be at most ${MAX_PROMPT_LENGTH} characters`)
      const valid = validateRoutine({ ...input, id: nextId(), state: 'active', prompt })
      const activeCount = routines.filter(record => record.botId === input.botId).length
      if (activeCount >= MAX_PER_BOT) throw new Error(`routine limit reached (${MAX_PER_BOT} per bot)`)
      const now = new Date()
      const record: RoutineRecord = {
        ...valid,
        botId: input.botId,
        createdAt: now.toISOString(),
        nextRunAt: nextRunAfter(valid, now).toISOString(),
        runCount: 0,
      }
      routines.push(record)
      // The record belongs to this scheduler's workspace for its whole life.
      routineWorkspaces.set(record.id, workspaceRoot)
      persist()
      saveFile(record)
      return copyRecord(record)
    },
    update(id: string, patch: RoutineUpdateParams): RoutineRecord {
      const record = findRecord(id)
      const definition = validateRoutine({
        id: record.id,
        ...(patch.name ?? record.name ? { name: patch.name ?? record.name } : {}),
        ...updatedSchedule(record, patch),
        state: patch.state ?? record.state,
        prompt: patch.prompt ?? record.prompt,
      })
      applyDefinition(record, definition, new Date())
      if (record.state === 'paused') manualTriggerIds.delete(record.id)
      persist()
      saveFile(record)
      return copyRecord(record)
    },
    run(id: string): RoutineRecord {
      const record = findRecord(id)
      manualTriggerIds.add(record.id)
      record.state = 'active'
      delete record.lastError
      record.nextRunAt = new Date().toISOString()
      persist()
      // Fire the due record right away; tick enforces the stopped, ticking,
      // canRun and busy gates itself.
      if (ticking) pendingTick = true
      else void tick()
      return copyRecord(record)
    },
    remove(id: string): void {
      const record = findRecord(id)
      routines = routines.filter(candidate => candidate.id !== record.id)
      routineWorkspaces.delete(record.id)
      manualTriggerIds.delete(record.id)
      deleteHistory(record.id)
      persist()
      if (routinesDir !== undefined) {
        fileChain = fileChain.then(() => removeRoutine(routinesDir(record.botId), record.id))
          .catch(error => log?.('warn', `scheduler could not remove routine file ${record.id}`, error))
      }
    },
    async removeForBot(botId: string): Promise<void> {
      definitions.delete(botId)
      const owned = routines.filter(record => record.botId === botId && recordWorkspace(record) === workspaceRoot)
      if (owned.length > 0) {
        const drop = new Set(owned.map(record => record.id))
        routines = routines.filter(candidate => !drop.has(candidate.id))
        for (const id of drop) {
          routineWorkspaces.delete(id)
          manualTriggerIds.delete(id)
          deleteHistory(id)
        }
        persist()
        if (routinesDir !== undefined) {
          const dir = routinesDir(botId)
          for (const record of owned) {
            fileChain = fileChain.then(() => removeRoutine(dir, record.id))
              .catch(error => log?.('warn', `scheduler could not remove routine file ${record.id}`, error))
          }
        }
      }
      await flush()
    },
    history(id: string, limit?: number): RoutineHistoryResult {
      const record = findRecord(id)
      const runs = historyByRoutine.get(record.id) ?? []
      return { runs: sortRoutineHistoryDesc(runs, limit) }
    },
    completeRun(routineId: string, runId: string, outcome: RoutineRunOutcome): void {
      if (stopped || !ROUTINE_ID_PATTERN.test(routineId)) return
      const record = routines.find(candidate => candidate.id === routineId && recordWorkspace(candidate) === workspaceRoot)
      if (!record) return
      const runs = historyByRoutine.get(routineId)
      const run = runs?.find(candidate => candidate.runId === runId)
      if (!run || run.status !== 'running') return
      const finishedAt = outcome.finishedAt ?? new Date().toISOString()
      const durationMs = elapsedMs(run.startedAt, finishedAt)
      if (outcome.status === 'succeeded') {
        run.status = 'succeeded'
        run.finishedAt = finishedAt
        run.durationMs = durationMs
        const summary = outcome.summary ? sanitizeRoutineDiagnostic(outcome.summary, 200) : ''
        if (summary) run.summary = summary
        else delete run.summary
        delete run.error
        record.runCount += 1
        record.lastRunAt = finishedAt
        delete record.lastError
        persistHistory(routineId)
        persist()
        log?.('info', `scheduler completed routine ${record.id} (run ${runId}) for bot ${record.botId}`)
        return
      }
      const error = sanitizeRoutineDiagnostic(outcome.error, 500) || '例行任务执行失败'
      run.status = 'failed'
      run.finishedAt = finishedAt
      run.durationMs = durationMs
      run.error = error
      delete run.summary
      record.lastError = error
      persistHistory(routineId)
      persist()
      log?.('warn', `scheduler recorded failed routine ${record.id} (run ${runId}) for bot ${record.botId}`)
    },
    sync(botId: string, files: readonly RoutineDefinition[] | undefined): void {
      definitions.set(botId, files)
      if (prepared && !stopped) applyDefinitions(botId, files)
    },
    lastRunAt(botId: string): ReadonlyMap<string, string> {
      const runs = new Map<string, string>()
      for (const record of routines) {
        if (record.botId === botId && record.lastRunAt !== undefined) runs.set(record.id, record.lastRunAt)
      }
      return runs
    },
  }
}
