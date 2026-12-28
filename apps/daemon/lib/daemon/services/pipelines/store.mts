import { randomUUID } from 'node:crypto'
import { createWriteStream, type WriteStream } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isPortablePathSegment } from '@wrenyard/paths'
import type {
  PipelineLogsParams,
  PipelineLogsResult,
  PipelineReviewVerdict,
  PipelineRunsParams,
  PipelineRunsResult,
  PipelineRunStatus,
  PipelineRunSummary,
} from '@wrenyard/protocol/pipeline'

export const PIPELINE_MAX_LOG_BYTES = 20 * 1024 * 1024
export const PIPELINE_LOG_TRUNCATION_MARKER = '\n[wrenyard] Log output exceeded 20 MB limit; subsequent output truncated.\n'
export const PIPELINE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_LOG_PAGE_LIMIT = 64 * 1024
export const MAX_LOG_PAGE_LIMIT = 1_048_576
export const DEFAULT_RUNS_PAGE_LIMIT = 50
export const MAX_RUNS_PAGE_LIMIT = 200

const TERMINAL_RUN_STATUSES = new Set<PipelineRunStatus>([
  'succeeded',
  'failed',
  'blocked',
  'cancelled',
  'skipped',
])

export function isTerminalRunStatus(status: PipelineRunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(status)
}

export interface PersistedPipelineEntry {
  project: string
  pipelineId: string
  lastSha?: string
  enabledOverride?: boolean
  updatedAt: string
}

export interface PipelineStateFile {
  version: 1
  pipelines: Record<string, PersistedPipelineEntry>
  runs: PipelineRunSummary[]
}

export interface DetachedRunResult {
  runId: string
  pid?: number
  exitCode: number | null
  signal: string | null
  finishedAt: string
  error?: string
}

export interface PipelineLogWriteOutcome {
  acceptedText: string
  offset: number
  bytesWritten: number
  truncatedNow: boolean
}

export type PipelineStoreLog = (level: 'info' | 'warn' | 'error', message: string, meta?: unknown) => void

function pipelineEntryKey(project: string, pipelineId: string): string {
  return `${project}::${pipelineId}`
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && (error as NodeJS.ErrnoException).code === code
}

function assertSafeRunId(runId: string): void {
  if (!isPortablePathSegment(runId)) {
    throw new Error(`Invalid pipeline runId: ${JSON.stringify(runId)}`)
  }
}

/** Atomically write JSON via sibling temp file + rename (100% async). */
export async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true })
  const tmpPath = join(dir, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`)
  const payload = `${JSON.stringify(value, null, 2)}\n`
  try {
    await writeFile(tmpPath, payload, 'utf8')
    await rename(tmpPath, filePath)
  } catch (error) {
    await unlink(tmpPath).catch(() => {})
    throw error
  }
}

/**
 * Async WriteStream wrapper that persists child stdout/stderr directly to disk
 * and enforces the 20 MB cap with a single truncation marker.
 */
export class PipelineLogWriter {
  readonly path: string
  readonly maxBytes: number
  readonly truncationMarker: string
  private stream: WriteStream | undefined
  private writtenBytes = 0
  private _truncated = false
  private closed = false
  private streamError: unknown
  private readyPromise: Promise<void>

  constructor(
    logPath: string,
    options?: {
      maxBytes?: number
      truncationMarker?: string
      append?: boolean
      onError?: (error: unknown) => void
    },
  ) {
    this.path = logPath
    this.maxBytes = options?.maxBytes ?? PIPELINE_MAX_LOG_BYTES
    this.truncationMarker = options?.truncationMarker ?? PIPELINE_LOG_TRUNCATION_MARKER
    const append = options?.append ?? false
    const onError = options?.onError
    this.readyPromise = this.init(append, onError)
  }

  private async init(append: boolean, onError?: (error: unknown) => void): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    if (append) {
      try {
        const info = await stat(this.path)
        this.writtenBytes = info.size
        if (this.writtenBytes > this.maxBytes) {
          this._truncated = true
        }
      } catch (error) {
        if (!isErrno(error, 'ENOENT')) throw error
      }
    }
    const stream = createWriteStream(this.path, { flags: append ? 'a' : 'w' })
    stream.on('error', (error) => {
      this.streamError = error
      onError?.(error)
    })
    this.stream = stream
  }

  async ready(): Promise<void> {
    await this.readyPromise
  }

  get bytesWritten(): number {
    return this.writtenBytes
  }

  get truncated(): boolean {
    return this._truncated
  }

  /**
   * Append a chunk synchronously into the buffered async WriteStream.
   * Must be called after `await ready()`. Drops output once the byte cap is reached.
   */
  write(chunk: Buffer | string): PipelineLogWriteOutcome {
    const startOffset = this.writtenBytes
    if (this.closed || this._truncated || !this.stream) {
      return { acceptedText: '', offset: startOffset, bytesWritten: 0, truncatedNow: false }
    }
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    if (buf.length === 0) {
      return { acceptedText: '', offset: startOffset, bytesWritten: 0, truncatedNow: false }
    }

    if (this.writtenBytes + buf.length <= this.maxBytes) {
      this.stream.write(buf)
      this.writtenBytes += buf.length
      return {
        acceptedText: buf.toString('utf8'),
        offset: startOffset,
        bytesWritten: buf.length,
        truncatedNow: false,
      }
    }

    const remaining = Math.max(0, this.maxBytes - this.writtenBytes)
    const slice = remaining > 0 ? buf.subarray(0, remaining) : Buffer.alloc(0)
    const markerBuf = Buffer.from(this.truncationMarker, 'utf8')
    if (slice.length > 0) {
      this.stream.write(slice)
    }
    this.stream.write(markerBuf)
    const totalAdded = slice.length + markerBuf.length
    this.writtenBytes += totalAdded
    this._truncated = true
    return {
      acceptedText: `${slice.toString('utf8')}${this.truncationMarker}`,
      offset: startOffset,
      bytesWritten: totalAdded,
      truncatedNow: true,
    }
  }

  /** Flush and close the underlying WriteStream cleanly. */
  async close(): Promise<void> {
    if (this.closed) return
    await this.readyPromise.catch(() => {})
    this.closed = true
    const stream = this.stream
    if (!stream || stream.writableFinished || stream.destroyed) return
    await new Promise<void>((resolve) => {
      const done = () => {
        stream.off('finish', done)
        stream.off('close', done)
        stream.off('error', done)
        resolve()
      }
      stream.once('finish', done)
      stream.once('close', done)
      stream.once('error', done)
      stream.end()
    })
  }

  get error(): unknown {
    return this.streamError
  }
}

async function readRangeAsync(
  handle: Awaited<ReturnType<typeof open>>,
  position: number,
  length: number,
): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0)
  const buf = Buffer.allocUnsafe(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await handle.read(buf, filled, length - filled, position + filled)
    if (bytesRead === 0) break
    filled += bytesRead
  }
  return filled === length ? buf : buf.subarray(0, filled)
}

/**
 * Read a byte-paginated slice (or trailing lines) of a persisted pipeline log file
 * asynchronously without loading the entire file into memory.
 */
export async function readPipelineLogPage(
  logPath: string,
  options: {
    runId: string
    offset?: number
    limit?: number
    tailLines?: number
    maxLogBytes?: number
    isTerminal: boolean
    review?: PipelineReviewVerdict
  },
): Promise<PipelineLogsResult> {
  const maxLogBytes = options.maxLogBytes ?? PIPELINE_MAX_LOG_BYTES
  const limit = Math.min(
    Math.max(1, Math.floor(options.limit ?? DEFAULT_LOG_PAGE_LIMIT)),
    MAX_LOG_PAGE_LIMIT,
  )

  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(logPath, 'r')
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      return {
        runId: options.runId,
        content: '',
        offset: 0,
        nextOffset: 0,
        truncated: false,
        eof: options.isTerminal,
        ...(options.review ? { review: options.review } : {}),
      }
    }
    throw error
  }

  try {
    const info = await handle.stat()
    const fileSize = info.size
    const truncated = fileSize > maxLogBytes

    if (options.tailLines !== undefined && options.offset === undefined) {
      const tailWindow = Math.min(fileSize, limit)
      const windowStart = fileSize - tailWindow
      const raw = await readRangeAsync(handle, windowStart, tailWindow)
      const text = raw.toString('utf8')
      const lines = text.split('\n')
      // A trailing newline produces an empty final element; preserve it when counting lines.
      const hasTrailingNewline = text.endsWith('\n')
      const effectiveLines = hasTrailingNewline ? lines.slice(0, -1) : lines
      const kept = effectiveLines.slice(-Math.max(1, Math.floor(options.tailLines)))
      const content = kept.length > 0 ? kept.join('\n') + (hasTrailingNewline ? '\n' : '') : ''
      const contentBytes = Buffer.byteLength(content, 'utf8')
      const startOffset = Math.max(0, fileSize - contentBytes)
      return {
        runId: options.runId,
        content,
        offset: startOffset,
        nextOffset: fileSize,
        truncated,
        eof: options.isTerminal,
        ...(options.review ? { review: options.review } : {}),
      }
    }

    const requestedOffset = Math.max(0, Math.floor(options.offset ?? 0))
    const safeOffset = Math.min(requestedOffset, fileSize)
    const toRead = Math.min(limit, fileSize - safeOffset)
    const slice = await readRangeAsync(handle, safeOffset, toRead)
    const nextOffset = safeOffset + slice.length
    return {
      runId: options.runId,
      content: slice.toString('utf8'),
      offset: safeOffset,
      nextOffset,
      truncated,
      eof: nextOffset >= fileSize && options.isTerminal,
      ...(options.review ? { review: options.review } : {}),
    }
  } finally {
    await handle.close()
  }
}

export async function readDetachedRunResult(resultPath: string): Promise<DetachedRunResult | undefined> {
  let raw: string
  try {
    raw = await readFile(resultPath, 'utf8')
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined
    throw error
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    if (typeof parsed.runId !== 'string' || typeof parsed.finishedAt !== 'string') return undefined
    const exitCode = typeof parsed.exitCode === 'number' && Number.isInteger(parsed.exitCode)
      ? parsed.exitCode
      : parsed.exitCode === null
        ? null
        : null
    const signal = typeof parsed.signal === 'string' ? parsed.signal : null
    const pid = typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0
      ? parsed.pid
      : undefined
    const error = typeof parsed.error === 'string' ? parsed.error : undefined
    return {
      runId: parsed.runId,
      ...(pid !== undefined ? { pid } : {}),
      exitCode,
      signal,
      finishedAt: parsed.finishedAt,
      ...(error !== undefined ? { error } : {}),
    }
  } catch {
    return undefined
  }
}

function parseRunTimestamp(run: PipelineRunSummary): number {
  const ts = Date.parse(run.finishedAt ?? run.createdAt)
  return Number.isFinite(ts) ? ts : 0
}

function isValidPersistedRun(value: unknown): value is PipelineRunSummary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.runId === 'string'
    && isPortablePathSegment(record.runId)
    && typeof record.project === 'string'
    && typeof record.pipelineId === 'string'
    && typeof record.pipelineName === 'string'
    && typeof record.env === 'string'
    && typeof record.status === 'string'
    && typeof record.triggerType === 'string'
    && typeof record.triggerSource === 'string'
    && typeof record.triggerReason === 'string'
    && typeof record.detached === 'boolean'
    && typeof record.createdAt === 'string'
}

/**
 * Fully async persistent state and log store for one workspace's local automation pipelines.
 * State is persisted atomically (`tmp + rename`) to `<stateDir>/state.json` and run logs
 * live under `<stateDir>/runs/<runId>.log`.
 */
export class PipelineStateStore {
  readonly stateDir: string
  readonly statePath: string
  readonly runsDir: string
  readonly maxLogBytes: number
  readonly retentionMs: number
  private readonly log: PipelineStoreLog

  private readonly pipelines = new Map<string, PersistedPipelineEntry>()
  private readonly runsById = new Map<string, PipelineRunSummary>()
  private readonly latestRunByPipeline = new Map<string, string>()
  private runOrder: string[] = []
  private persistChain: Promise<void> = Promise.resolve()
  private persistQueued = false
  private dirty = false

  constructor(
    stateDir: string,
    options?: {
      maxLogBytes?: number
      retentionMs?: number
      log?: PipelineStoreLog
    },
  ) {
    this.stateDir = stateDir
    this.statePath = join(stateDir, 'state.json')
    this.runsDir = join(stateDir, 'runs')
    this.maxLogBytes = options?.maxLogBytes ?? PIPELINE_MAX_LOG_BYTES
    this.retentionMs = options?.retentionMs ?? PIPELINE_RETENTION_MS
    this.log = options?.log ?? (() => {})
  }

  logPath(runId: string): string {
    assertSafeRunId(runId)
    return join(this.runsDir, `${runId}.log`)
  }

  resultPath(runId: string): string {
    assertSafeRunId(runId)
    return join(this.runsDir, `${runId}.result.json`)
  }

  reviewPath(runId: string): string {
    assertSafeRunId(runId)
    return join(this.runsDir, `${runId}.review.json`)
  }

  reviewPiResultPath(runId: string): string {
    assertSafeRunId(runId)
    return join(this.runsDir, `${runId}.review-pi.json`)
  }

  /** Load persisted state asynchronously from `<stateDir>/state.json`. */
  async load(): Promise<void> {
    this.pipelines.clear()
    this.runsById.clear()
    this.latestRunByPipeline.clear()
    this.runOrder = []

    let raw: string
    try {
      raw = await readFile(this.statePath, 'utf8')
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return
      throw error
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      this.log('warn', 'pipeline state.json is corrupted; starting with empty state', {
        path: this.statePath,
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const file = parsed as Record<string, unknown>

    if (file.pipelines && typeof file.pipelines === 'object' && !Array.isArray(file.pipelines)) {
      for (const value of Object.values(file.pipelines as Record<string, unknown>)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue
        const entry = value as Record<string, unknown>
        if (typeof entry.project !== 'string' || typeof entry.pipelineId !== 'string') continue
        const key = pipelineEntryKey(entry.project, entry.pipelineId)
        this.pipelines.set(key, {
          project: entry.project,
          pipelineId: entry.pipelineId,
          ...(typeof entry.lastSha === 'string' ? { lastSha: entry.lastSha } : {}),
          ...(typeof entry.enabledOverride === 'boolean' ? { enabledOverride: entry.enabledOverride } : {}),
          updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : new Date().toISOString(),
        })
      }
    }

    if (Array.isArray(file.runs)) {
      const loaded: PipelineRunSummary[] = []
      for (const item of file.runs) {
        if (!isValidPersistedRun(item)) continue
        loaded.push(structuredClone(item))
      }
      loaded.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      for (const run of loaded) {
        if (this.runsById.has(run.runId)) continue
        this.runsById.set(run.runId, run)
        this.runOrder.push(run.runId)
        const pKey = pipelineEntryKey(run.project, run.pipelineId)
        if (!this.latestRunByPipeline.has(pKey)) {
          this.latestRunByPipeline.set(pKey, run.runId)
        }
      }
    }
  }

  getPipelineEntry(project: string, pipelineId: string): PersistedPipelineEntry | undefined {
    const entry = this.pipelines.get(pipelineEntryKey(project, pipelineId))
    return entry ? { ...entry } : undefined
  }

  setLastSha(project: string, pipelineId: string, lastSha: string, nowIso: string): void {
    const key = pipelineEntryKey(project, pipelineId)
    const existing = this.pipelines.get(key)
    this.pipelines.set(key, {
      project,
      pipelineId,
      ...(existing?.enabledOverride !== undefined ? { enabledOverride: existing.enabledOverride } : {}),
      lastSha,
      updatedAt: nowIso,
    })
    this.dirty = true
  }

  setEnabledOverride(project: string, pipelineId: string, enabled: boolean, nowIso: string): void {
    const key = pipelineEntryKey(project, pipelineId)
    const existing = this.pipelines.get(key)
    this.pipelines.set(key, {
      project,
      pipelineId,
      ...(existing?.lastSha !== undefined ? { lastSha: existing.lastSha } : {}),
      enabledOverride: enabled,
      updatedAt: nowIso,
    })
    this.dirty = true
  }

  upsertRun(run: PipelineRunSummary): void {
    assertSafeRunId(run.runId)
    const copy = structuredClone(run)
    const existed = this.runsById.has(copy.runId)
    this.runsById.set(copy.runId, copy)
    if (!existed) {
      this.runOrder.unshift(copy.runId)
      // Maintain newest-first order by createdAt if backfilled out of order.
      if (this.runOrder.length > 1) {
        this.runOrder.sort((a, b) => {
          const runA = this.runsById.get(a)
          const runB = this.runsById.get(b)
          return Date.parse(runB?.createdAt ?? '') - Date.parse(runA?.createdAt ?? '')
        })
      }
    }
    const pKey = pipelineEntryKey(copy.project, copy.pipelineId)
    const currentLatestId = this.latestRunByPipeline.get(pKey)
    if (!currentLatestId || currentLatestId === copy.runId) {
      this.latestRunByPipeline.set(pKey, copy.runId)
    } else {
      const currentLatest = this.runsById.get(currentLatestId)
      if (!currentLatest || Date.parse(copy.createdAt) >= Date.parse(currentLatest.createdAt)) {
        this.latestRunByPipeline.set(pKey, copy.runId)
      }
    }
    this.dirty = true
  }

  getRun(runId: string): PipelineRunSummary | undefined {
    const run = this.runsById.get(runId)
    return run ? structuredClone(run) : undefined
  }

  getLatestRun(project: string, pipelineId: string): PipelineRunSummary | undefined {
    const runId = this.latestRunByPipeline.get(pipelineEntryKey(project, pipelineId))
    if (!runId) return undefined
    const run = this.runsById.get(runId)
    return run ? structuredClone(run) : undefined
  }

  private rebuildLatestRunIndex(): void {
    this.latestRunByPipeline.clear()
    for (const runId of this.runOrder) {
      const run = this.runsById.get(runId)
      if (!run) continue
      const pKey = pipelineEntryKey(run.project, run.pipelineId)
      if (!this.latestRunByPipeline.has(pKey)) {
        this.latestRunByPipeline.set(pKey, runId)
      }
    }
  }

  listUnsettledRuns(options?: { detached?: boolean }): PipelineRunSummary[] {
    const unsettled: PipelineRunSummary[] = []
    for (const runId of this.runOrder) {
      const run = this.runsById.get(runId)
      if (!run || isTerminalRunStatus(run.status)) continue
      if (options?.detached !== undefined && run.detached !== options.detached) continue
      unsettled.push(structuredClone(run))
    }
    return unsettled
  }

  listUnsettledDetachedRuns(): PipelineRunSummary[] {
    return this.listUnsettledRuns({ detached: true })
  }

  listUnsettledAttachedRuns(): PipelineRunSummary[] {
    return this.listUnsettledRuns({ detached: false })
  }

  listRuns(params: PipelineRunsParams = {}): PipelineRunsResult {
    const limit = Math.min(
      Math.max(1, Math.floor(params.limit ?? DEFAULT_RUNS_PAGE_LIMIT)),
      MAX_RUNS_PAGE_LIMIT,
    )
    const beforeMs = params.before !== undefined ? Date.parse(params.before) : undefined
    const matched: PipelineRunSummary[] = []

    for (const runId of this.runOrder) {
      const run = this.runsById.get(runId)
      if (!run) continue
      if (params.project !== undefined && run.project !== params.project) continue
      if (params.pipelineId !== undefined && run.pipelineId !== params.pipelineId) continue
      if (params.status !== undefined && run.status !== params.status) continue
      if (params.before !== undefined) {
        if (run.runId === params.before) continue
        if (Number.isFinite(beforeMs) && Date.parse(run.createdAt) >= beforeMs!) continue
      }
      matched.push(structuredClone(run))
      if (matched.length > limit) break
    }

    const hasMore = matched.length > limit
    return {
      runs: hasMore ? matched.slice(0, limit) : matched,
      hasMore,
    }
  }

  /** Persist structured review verdict alongside run logs via atomic write. */
  async writeReviewVerdict(runId: string, verdict: PipelineReviewVerdict): Promise<void> {
    await atomicWriteJson(this.reviewPath(runId), verdict)
  }

  async readReviewVerdict(runId: string): Promise<PipelineReviewVerdict | undefined> {
    let raw: string
    try {
      raw = await readFile(this.reviewPath(runId), 'utf8')
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    }
    try {
      const parsed = JSON.parse(raw) as PipelineReviewVerdict
      if (parsed && typeof parsed === 'object' && typeof parsed.status === 'string') {
        return parsed
      }
    } catch {
      // Ignore malformed file.
    }
    return undefined
  }

  async readLogs(params: PipelineLogsParams): Promise<PipelineLogsResult> {
    assertSafeRunId(params.runId)
    const run = this.runsById.get(params.runId)
    const review = run?.review ?? await this.readReviewVerdict(params.runId)
    const logFilePath = run?.logPath ?? this.logPath(params.runId)
    return readPipelineLogPage(logFilePath, {
      runId: params.runId,
      offset: params.offset,
      limit: params.limit,
      tailLines: params.tailLines,
      maxLogBytes: this.maxLogBytes,
      isTerminal: run ? isTerminalRunStatus(run.status) : true,
      review,
    })
  }

  /** Schedule a coalesced atomic write of `state.json`. */
  schedulePersist(): Promise<void> {
    if (!this.dirty) return this.persistChain
    if (this.persistQueued) return this.persistChain
    this.persistQueued = true
    this.persistChain = this.persistChain
      .catch(() => {})
      .then(async () => {
        this.persistQueued = false
        if (!this.dirty) return
        this.dirty = false
        const snapshot = this.snapshotFile()
        await atomicWriteJson(this.statePath, snapshot)
      })
    return this.persistChain
  }

  /** Flush all queued state writes. */
  async flush(): Promise<void> {
    if (this.dirty) {
      await this.schedulePersist()
    } else {
      await this.persistChain
    }
  }

  /**
   * Remove terminal run records older than `retentionMs` (default 7 days) along
   * with their `.log` / `.result.json` / `.review.json` files and any expired orphan files.
   */
  async cleanupExpired(
    nowMs: number,
    retentionMs: number = this.retentionMs,
  ): Promise<{ removedRunIds: string[]; removedFiles: string[] }> {
    const cutoffMs = nowMs - retentionMs
    const removedRunIds: string[] = []
    const removedFiles: string[] = []
    const retainedRunIds = new Set<string>()

    const nextOrder: string[] = []
    for (const runId of this.runOrder) {
      const run = this.runsById.get(runId)
      if (!run) continue
      const ts = parseRunTimestamp(run)
      if (isTerminalRunStatus(run.status) && ts > 0 && ts < cutoffMs) {
        this.runsById.delete(runId)
        removedRunIds.push(runId)
      } else {
        nextOrder.push(runId)
        retainedRunIds.add(runId)
      }
    }

    if (removedRunIds.length > 0) {
      this.runOrder = nextOrder
      this.rebuildLatestRunIndex()
      this.dirty = true
      await this.schedulePersist()
    }

    for (const runId of removedRunIds) {
      const candidates = [
        this.logPath(runId),
        this.resultPath(runId),
        this.reviewPath(runId),
        this.reviewPiResultPath(runId),
      ]
      for (const filePath of candidates) {
        try {
          await unlink(filePath)
          removedFiles.push(filePath)
        } catch (error) {
          if (!isErrno(error, 'ENOENT')) {
            this.log('warn', 'failed to delete expired pipeline artifact', {
              path: filePath,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
      }
    }

    // Sweep any orphaned run files older than retentionMs inside runsDir.
    let entries: string[]
    try {
      entries = await readdir(this.runsDir)
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return { removedRunIds, removedFiles }
      throw error
    }

    for (const name of entries) {
      const match = /^(.+?)(?:\.log|\.result\.json|\.review\.json|\.review-pi\.json|\.tmp)$/u.exec(name)
      if (!match) continue
      const ownerRunId = match[1]!.replace(/^\./, '')
      if (retainedRunIds.has(ownerRunId)) continue
      const filePath = join(this.runsDir, name)
      try {
        const info = await stat(filePath)
        if (info.isFile() && info.mtimeMs < cutoffMs) {
          await unlink(filePath)
          removedFiles.push(filePath)
        }
      } catch (error) {
        if (!isErrno(error, 'ENOENT')) {
          this.log('warn', 'failed to sweep expired orphan pipeline file', {
            path: filePath,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }

    return { removedRunIds, removedFiles }
  }

  private snapshotFile(): PipelineStateFile {
    const pipelines: Record<string, PersistedPipelineEntry> = {}
    for (const [key, entry] of this.pipelines.entries()) {
      pipelines[key] = { ...entry }
    }
    const runs: PipelineRunSummary[] = []
    for (const runId of this.runOrder) {
      const run = this.runsById.get(runId)
      if (run) runs.push(structuredClone(run))
    }
    return { version: 1, pipelines, runs }
  }
}
