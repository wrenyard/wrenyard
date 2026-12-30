import { join } from 'node:path'
import { ticketSessionRunElapsedMs, type SessionPlanSummary } from '@wrenyard/protocol/common'
import { workerEventsCopy, workerFiles } from '../../core/router/state-store.mts'
import { readJsonIfPresent } from '../../core/ticket/persistence.mts'
import { logicalSessionId, routerSessionAttempt, type TicketSessionRef } from '../../core/ticket/types.mts'
import {
  canonicalLogFingerprint,
  countCanonicalToolCalls,
  readCanonicalSessionStats,
  runFileName,
  type RunRecord,
} from '../execution/index.mts'

export interface SessionSummaryStats {
  readonly toolCalls: number
  readonly elapsedMs?: number
  readonly plan?: SessionPlanSummary
}

export function endedSessionElapsedMs(session: TicketSessionRef, canonicalElapsedMs?: number): number | undefined {
  if (session.status === 'running' || session.status === 'queued') return undefined
  const continuations = session.continuations
  if (continuations?.length) {
    let total = 0
    let measured = false
    const initial = ticketSessionRunElapsedMs(session.createdAt, session.initialUpdatedAt)
    if (initial !== undefined) {
      total += initial
      measured = true
    }
    for (let i = 0; i < continuations.length; i++) {
      const run = continuations[i]!
      const end = i === continuations.length - 1 ? (run.updatedAt ?? session.updatedAt) : run.updatedAt
      const runMs = ticketSessionRunElapsedMs(run.createdAt, end)
      if (runMs !== undefined) {
        total += runMs
        measured = true
      }
    }
    if (measured) return total
  }
  const elapsedMs = Date.parse(session.updatedAt) - Date.parse(session.createdAt)
  if (Number.isFinite(elapsedMs)) return Math.max(0, elapsedMs)
  return canonicalElapsedMs !== undefined && Number.isFinite(canonicalElapsedMs)
    ? Math.max(0, canonicalElapsedMs)
    : undefined
}

/** Count tool calls in a canonical `events.jsonl` log through `canonical-log.mts`. */
export async function toolCallsInEventsLog(path: string): Promise<number> {
  return (await countCanonicalToolCalls({ path })) ?? 0
}

interface WorkerResult {
  attempts?: { events_log?: string | null }[]
  events_log?: string | null
  session_handle?: string | null
  driver?: string
}

interface CachedStats {
  fingerprint: string
  at: number
  stats: Promise<SessionSummaryStats | undefined>
}

interface SessionLogSources {
  readonly paths: string[]
  readonly resultFiles: string[]
  readonly sessionRootDir?: string
  readonly legacyDir?: string
}

function appendUnique(target: string[], candidate: string | null | undefined): void {
  if (typeof candidate === 'string' && candidate && !target.includes(candidate)) target.push(candidate)
}

export class SessionToolCalls {
  private readonly cache = new Map<string, CachedStats>()

  constructor(private readonly stateRoot: string, private readonly workspaceId: string) {}

  /**
   * Resolve canonical `events.jsonl` paths and result-file pointers across a
   * Router Worker's resume chain; any read-only legacy fallback stays private
   * inside `canonical-log.mts`.
   */
  private async workerSources(key: string, sessionId: string): Promise<SessionLogSources> {
    const worker = routerSessionAttempt(sessionId)
    if (!worker) return { paths: [], resultFiles: [] }
    const { todoId, attempt } = worker
    const paths: string[] = []
    const resultFiles: string[] = []
    let legacyDir: string | undefined

    for (let resume = 0; ; resume++) {
      const resultFile = workerFiles(key, todoId, attempt, resume).result_file
      const result = await readJsonIfPresent(resultFile) as WorkerResult | undefined
      const runId = resume ? `${sessionId}-r${resume}` : sessionId
      const run = await readJsonIfPresent(join(this.stateRoot, 'runs', this.workspaceId, `${runFileName(runId)}.json`)) as RunRecord | undefined
      if (!result && !run) {
        if (resume === 0) appendUnique(paths, workerEventsCopy(key, todoId, attempt, 0))
        break
      }
      if (result) appendUnique(resultFiles, resultFile)
      appendUnique(paths, result?.events_log)
      for (const item of result?.attempts ?? []) appendUnique(paths, item.events_log)
      appendUnique(paths, run?.events_log)
      appendUnique(paths, workerEventsCopy(key, todoId, attempt, resume))
      if (!legacyDir && run?.session.dir) legacyDir = run.session.dir
    }

    return { paths, resultFiles, ...(legacyDir ? { legacyDir } : {}) }
  }

  private async resolveSources(
    key: string,
    session: TicketSessionRef,
    sessionRootDir?: string,
    eventsLog?: string,
  ): Promise<SessionLogSources> {
    const paths: string[] = []
    const resultFiles: string[] = []
    let legacyDir: string | undefined

    if (session.kind === 'router-worker' || session.kind === 'story-bot') {
      const worker = await this.workerSources(key, logicalSessionId(session.sessionId))
      for (const candidate of worker.paths) appendUnique(paths, candidate)
      for (const candidate of worker.resultFiles) appendUnique(resultFiles, candidate)
      if (worker.legacyDir) legacyDir = worker.legacyDir
    }
    appendUnique(paths, eventsLog)

    return {
      paths,
      resultFiles,
      ...(sessionRootDir ? { sessionRootDir } : {}),
      ...(legacyDir ? { legacyDir } : {}),
    }
  }

  /**
   * Compute tool-call count and canonical elapsed duration exclusively via
   * `canonical-log.mts`, with metadata caching and 5s throttling for running sessions.
   */
  async summarize(
    key: string,
    session: TicketSessionRef,
    sessionRootDir?: string,
    eventsLog?: string,
  ): Promise<SessionSummaryStats | undefined> {
    const sources = await this.resolveSources(key, session, sessionRootDir, eventsLog)
    const options = {
      paths: sources.paths,
      ...(sources.sessionRootDir ? { sessionRootDir: sources.sessionRootDir } : {}),
      ...(sources.legacyDir ? { legacyPiDir: sources.legacyDir } : {}),
      ...(sources.resultFiles.length ? { resultFiles: sources.resultFiles } : {}),
    }
    const fingerprint = await canonicalLogFingerprint(options)
    if (!fingerprint) return undefined

    const cacheKey = JSON.stringify([key, logicalSessionId(session.sessionId), sources.paths, sources.sessionRootDir ?? '', sources.legacyDir ?? '', sources.resultFiles])
    const previous = this.cache.get(cacheKey)
    const now = Date.now()
    if (previous) {
      if (previous.fingerprint === fingerprint) return previous.stats
      if (session.status === 'running' && now - previous.at < 5_000) return previous.stats
    }

    const stats = readCanonicalSessionStats(options).then((result): SessionSummaryStats | undefined => (
      result.source === 'empty'
        ? undefined
        : {
            toolCalls: result.toolCalls,
            ...(result.elapsedMs !== undefined ? { elapsedMs: result.elapsedMs } : {}),
            ...(result.plan ? { plan: result.plan } : {}),
          }
    ))
    this.cache.set(cacheKey, { fingerprint, at: now, stats })
    try {
      return await stats
    } catch (error) {
      if (this.cache.get(cacheKey)?.stats === stats) this.cache.delete(cacheKey)
      throw error
    }
  }

  /** Tool-call count of a session via `canonical-log.mts`. */
  async count(key: string, session: TicketSessionRef, sessionRootDir?: string, eventsLog?: string): Promise<number | undefined> {
    return (await this.summarize(key, session, sessionRootDir, eventsLog))?.toolCalls
  }
}
