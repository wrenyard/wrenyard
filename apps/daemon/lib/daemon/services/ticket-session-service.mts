import { PlannerSessions } from './planner-session.mts'
import { reviewIntentHash } from '../../core/ticket/intent-tree.mts'
import { canPlanTicket, isEndedTicketSessionStatus, ticketSessionActiveStartedAt, ticketSessionPriorElapsedMs, type SessionPlanSummary } from '@wrenyard/protocol/common'
import type { TicketSessionSummary } from '@wrenyard/protocol/workspace'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { resolveWrenyardStateRoot, workspaceHash } from '@wrenyard/paths'
import { resolveRoleLaunchChain, resolveRoleModel } from '../../config/endpoint.mts'
import { resolveEnvName } from '../../config/env-name.mts'
import { isLocalPlanner } from '../../core/ticket/visibility.mts'
import { DEFAULT_PI_SESSION_TIMEOUT_MS, type WrenyardServiceConfig } from '../../config/types.mts'
import { projectEnv } from '../../core/project/env.mts'
import { ensureWorkerTemp, workerTempEnv } from '../../core/project/worker-temp.mts'
import type { ProjectManager } from '../../core/project/manager.mts'
import { formatWorkerContext, readWorkerContext, workerDeliveryPolicy, workerMediaDir } from '../../core/router/worker-context.mts'
import { commitMessagePrompt } from '../../core/project/commit-hygiene.mts'
import { autoRebaseWorktree, worktreeRebaseAbortEvent, worktreeRebaseEvent, type WorktreeRebaseOutcome } from '../../core/project/worktree-driver.mts'
import { runGit } from '../../core/vcs/git.mts'
import { workerEventsCopy, workerFiles, RouterStateStore } from '../../core/router/state-store.mts'
import { rebaseNotice, worktreeLiveState } from '../../core/router/worker-runner.mts'
import { assertTicketStarted, heldWorktree, normalizeKey, TicketBoard } from '../../core/ticket/store.mts'
import { ticketThreadBrief } from '../../core/ticket/thread-brief.mts'
import { persistAsync, persistFile, readJsonIfPresent } from '../../core/ticket/persistence.mts'
import { resolveWorkspaceSpecPath } from '../../core/workspace/doc-paths.mts'
import { assertSessionTarget, logicalSessionId, routerSessionAttempt, ticketSessionRounds, TicketError, type ExternalSessionRole, type TicketSessionContinuation, type TicketSessionOrigin, type TicketSessionRef, type TicketSessionStatus, type TicketView } from '../../core/ticket/types.mts'
import type { TicketSessionEventOptions, TicketSessionEventPage } from '../../protocol/methods/ticket-session.mts'
import { TranscriptProjection, type TranscriptEntry } from './ticket-transcript-projection.mts'
import {
  AgentExecutorError,
  firstCanonicalEventTimestampAfter,
  hasCanonicalEvents,
  ifSessionFile,
  LiveTurns,
  ownerAlive,
  readCanonicalEvents,
  readLegacyEventLogPage,
  replaceSessionFile,
  sessionFileExists,
  type AgentEvent,
  type AgentExecutor,
  type AgentRunHandle,
  type AgentRunOutcome,
  type AgentRunSpec,
} from '../execution/index.mts'
import { workspaceSkills } from '../../core/workspace/skills.mts'
import { failedReview, normalizeReviewFocus, parseReviewerReport, readReviewerOutcome, reviewerPrompt, reviewerSystemPrompt, reviewerTimeoutError,
  type ReviewFocus, type ReviewerOutcome } from './ticket-reviewer.mts'
import { endedSessionElapsedMs, SessionToolCalls } from './ticket-session-summary.mts'

export function sessionRole(ref: Pick<TicketSessionRef, 'kind'>): ExternalSessionRole | 'planner' {
  if (ref.kind === 'reviewer' || ref.kind === 'planner') return ref.kind
  return ref.kind === 'manual' ? 'manual' : 'worker'
}

type Recovery = { generation: string; env: string; session: string }
type StopReceipt = { cancel_reason?: string; session_handle?: string; pi_session_id?: string; run_id?: string }

export function resumableStop(runId: string, session: string, result?: StopReceipt, registration?: { state: string; session: { id?: string } }) {
  if (registration?.state === 'starting' || registration?.state === 'running') return false
  if (!result) return registration?.state === 'interrupted' && registration.session.id === session
  const recordedHandle = result.session_handle ?? result.pi_session_id
  return result.run_id === runId && recordedHandle === session && ['shutdown', 'pause'].includes(result.cancel_reason ?? '')
}

function generation(ticket: TicketView) {
  return JSON.stringify([ticket.project, ticket.meta?.attempts, ticket.meta?.todo_id, heldWorktree(ticket), ticket.meta?.branch, reviewIntentHash(ticket)])
}

const MAX_SESSION_RECOVERIES = 8

/** A session the daemon stopped, as opposed to one a person interrupted. */
export function restartPending(ref: TicketSessionRef): boolean {
  return ref.status === 'interrupted' && ref.interrupt_reason === 'daemon_restart' &&
    (ref.kind === 'worker' || ref.kind === 'reviewer' || ref.kind === 'manual' && ref.origin?.by === 'ticket-bot')
}

export function sessionInterruptReason(reason?: string): TicketSessionRef['interrupt_reason'] {
  if (reason === 'shutdown' || reason === 'pause') return 'daemon_restart'
}

export interface TicketSessionStart {
  readonly recovery?: Recovery
  readonly message: string
  readonly role?: ExternalSessionRole
  readonly origin?: TicketSessionOrigin
  /** A reviewer must name what it checks. */
  readonly focus?: ReviewFocus
  /** Reuse this session ID, so a review the daemon replays after a restart never duplicates. */
  readonly sessionId?: string
  /** Snapshot selected for automatic recovery. Recheck it under the board lock. */
  readonly restart?: { ref: TicketSessionRef; envName: string }
  /** A reviewer inspects this directory: by default the held worktree, else the project checkout, else the workspace. */
  readonly cwd?: string
  /** A reviewer reads this fact pack file. */
  readonly factPackPath?: string
  /** A reviewer reads this fact pack; it is stored beside the session log as `facts.json`. */
  readonly factPack?: unknown
  /** A reviewer run stops when this signal aborts, for example while the ticket Bot pauses. */
  readonly signal?: AbortSignal
  /** Whether a reviewer's reports return to the ticket channel. A caller that takes the report itself, such as Story sync, passes false. */
  readonly deliverReport?: boolean
}

/** Canonical event log sources for a session transcript, plus optional opaque legacy fallback references forwarded to `canonical-log.mts`. */
interface TranscriptSource {
  readonly paths: string[]
  readonly sessionRootDir?: string
  readonly legacyDir?: string
  readonly resultFiles: string[]
  readonly livePath?: string
  readonly live?: string
}

function session(ticket: TicketView, id: string): TicketSessionRef {
  // A continuation ID names the session it continues.
  const sessionId = logicalSessionId(id)
  const ref = ticket.sessions?.find(entry => logicalSessionId(entry.sessionId) === sessionId)
  if (!ref) throw new TicketError('session_not_found', `${ticket.key} has no session ${id}.`)
  return ref
}

const ROUTER_SESSION = /^router-([0-9a-f]{8})-([1-9]\d*)$/

/** A run of a Router Worker session and the files the executor keeps for it. */
interface WorkerRun { readonly runId: string; readonly eventsLog: string; readonly resultFile: string }

interface IndexedCanonicalEvent {
  readonly offset: number
  readonly event: AgentEvent
  readonly provisional?: boolean
}

function appendUniquePath(target: string[], candidate: unknown): void {
  if (typeof candidate === 'string' && candidate && !target.includes(candidate)) target.push(candidate)
}

function isDeltaEvent(event: AgentEvent): boolean {
  return event.type === 'text.delta' || event.type === 'thinking.delta'
}

/**
 * Load canonical events immediately before `beforeCursor` back to the start of the
 * enclosing turn/run so paginated projection has the same assistant-text and error
 * deduplication state as scanning from offset 0.
 */
async function readCanonicalTurnPrefix(
  logOptions: { paths: string[]; sessionRootDir?: string; legacyPiDir?: string; resultFiles?: string[]; livePath?: string },
  beforeCursor: number,
): Promise<IndexedCanonicalEvent[]> {
  if (beforeCursor <= 0) return []
  const prefix: IndexedCanonicalEvent[] = []
  let scan = beforeCursor
  for (;;) {
    const batch = await readCanonicalEvents({ ...logOptions, direction: 'backward', cursor: scan, limit: 256 })
    if (batch.events.length === 0) break
    let stopIndex = -1
    for (let i = batch.events.length - 1; i >= 0; i--) {
      const type = batch.events[i]!.type
      if (type === 'turn.started' || type === 'run.started') {
        stopIndex = i
        break
      }
    }
    const startIdx = stopIndex >= 0 ? stopIndex : 0
    const slice: IndexedCanonicalEvent[] = []
    for (let i = startIdx; i < batch.events.length; i++) {
      slice.push({ offset: batch.offsets[i]!, event: batch.events[i]! })
    }
    prefix.unshift(...slice)
    if (stopIndex >= 0 || batch.atStart) break
    scan = batch.startCursor
  }
  return prefix
}

/**
 * Project canonical `AgentEvent` records into the Web UI's Transcript event
 * wire format while preserving unique byte offsets per emitted entry.
 */
function projectCanonicalEvents(items: readonly IndexedCanonicalEvent[], liveOpen: boolean): TranscriptEntry[] {
  const out: TranscriptEntry[] = []
  const blocks = new Map<number, { type: 'thinking' | 'text'; value: string }>()
  let segmentOffset: number | undefined
  let segmentTs: number | undefined
  let segmentProvisional = false
  let lastAssistantText = ''
  let lastErrorEmitted = false

  const flushAssistant = (extra?: Record<string, unknown>, forceProvisional = false): boolean => {
    if (blocks.size === 0) {
      segmentOffset = undefined
      segmentTs = undefined
      segmentProvisional = false
      return false
    }
    const content: Record<string, unknown>[] = []
    let combinedText = ''
    for (const [, slot] of [...blocks.entries()].sort(([a], [b]) => a - b)) {
      if (slot.type === 'thinking') {
        content.push({ type: 'thinking', thinking: slot.value })
      } else {
        content.push({ type: 'text', text: slot.value })
        combinedText += slot.value
      }
    }
    if (combinedText.trim()) lastAssistantText = combinedText.trim()
    const provisional = forceProvisional || segmentProvisional
    out.push({
      offset: segmentOffset!,
      event: {
        type: provisional ? 'message_update' : 'message_end',
        ...(provisional ? { provisional: true } : {}),
        message: {
          role: 'assistant',
          content,
          ...(segmentTs !== undefined ? { timestamp: segmentTs } : {}),
          ...extra,
        },
      },
    })
    blocks.clear()
    segmentOffset = undefined
    segmentTs = undefined
    segmentProvisional = false
    return true
  }

  for (const { offset, event, provisional } of items) {
    switch (event.type) {
      case 'run.started': {
        flushAssistant()
        lastErrorEmitted = false
        out.push({ offset, event: { type: 'agent_start', timestamp: event.ts, ...(provisional ? { provisional: true } : {}) } })
        break
      }
      case 'turn.started': {
        flushAssistant()
        lastErrorEmitted = false
        if (event.prompt) {
          out.push({
            offset,
            event: {
              type: 'message_end',
              ...(provisional ? { provisional: true } : {}),
              message: { role: 'user', content: [{ type: 'text', text: event.prompt }], timestamp: event.ts },
            },
          })
        } else {
          out.push({ offset, event: { type: 'turn_start', timestamp: event.ts, ...(provisional ? { provisional: true } : {}) } })
        }
        break
      }
      case 'thinking.delta': {
        segmentOffset ??= offset
        segmentTs ??= event.ts
        if (provisional) segmentProvisional = true
        const index = event.contentIndex ?? 0
        const prev = blocks.get(index)
        const value = event.final && typeof event.thinking === 'string'
          ? event.thinking
          : (prev?.type === 'thinking' ? prev.value : '') + event.delta
        blocks.set(index, { type: 'thinking', value })
        break
      }
      case 'text.delta': {
        segmentOffset ??= offset
        segmentTs ??= event.ts
        if (provisional) segmentProvisional = true
        const index = event.contentIndex ?? 0
        const prev = blocks.get(index)
        const value = event.final && typeof event.text === 'string'
          ? event.text
          : (prev?.type === 'text' ? prev.value : '') + event.delta
        blocks.set(index, { type: 'text', value })
        break
      }
      case 'tool.started': {
        flushAssistant()
        out.push({
          offset,
          event: {
            type: 'tool_execution_start',
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            ...(event.args ? { args: event.args } : {}),
            timestamp: event.ts,
            ...(provisional ? { provisional: true } : {}),
          },
        })
        break
      }
      case 'tool.updated': {
        out.push({
          offset,
          event: {
            type: 'tool_execution_update',
            toolCallId: event.toolCallId,
            ...(event.toolName ? { toolName: event.toolName } : {}),
            ...(event.args ? { args: event.args } : {}),
            ...(event.status ? { status: event.status } : {}),
            ...(event.partialOutput !== undefined ? { partialResult: { content: [{ type: 'text', text: event.partialOutput }] } } : {}),
            timestamp: event.ts,
            provisional: true,
          },
        })
        break
      }
      case 'tool.finished': {
        flushAssistant()
        const content = event.content
          ? [...event.content]
          : event.output !== undefined
            ? [{ type: 'text', text: event.output }]
            : []
        out.push({
          offset,
          event: {
            type: 'tool_execution_end',
            toolCallId: event.toolCallId,
            ...(event.toolName ? { toolName: event.toolName } : {}),
            ...(event.args ? { args: event.args } : {}),
            ...(event.isError !== undefined ? { isError: event.isError } : {}),
            ...(event.details ? { details: event.details } : {}),
            result: {
              content,
              ...(event.isError !== undefined ? { isError: event.isError } : {}),
              ...(event.details ? { details: event.details } : {}),
            },
            timestamp: event.ts,
            ...(provisional ? { provisional: true } : {}),
          },
        })
        break
      }
      case 'plan.updated': {
        out.push({
          offset,
          event: {
            type: 'plan_update',
            steps: event.steps,
            timestamp: event.ts,
            ...(provisional ? { provisional: true } : {}),
          },
        })
        break
      }
      case 'turn.finished': {
        const extra: Record<string, unknown> = {
          ...(event.stopReason ? { stopReason: event.stopReason } : {}),
          ...(event.error ? { errorMessage: event.error } : {}),
        }
        if (event.error) lastErrorEmitted = true
        const flushed = flushAssistant(Object.keys(extra).length ? extra : undefined)
        if (!flushed && (event.error || event.stopReason === 'aborted' || (event.finalText && event.finalText.trim() !== lastAssistantText))) {
          if (event.finalText?.trim()) lastAssistantText = event.finalText.trim()
          out.push({
            offset,
            event: {
              type: 'message_end',
              ...(provisional ? { provisional: true } : {}),
              message: {
                role: 'assistant',
                content: event.finalText ? [{ type: 'text', text: event.finalText }] : [],
                timestamp: event.ts,
                ...extra,
              },
            },
          })
        } else if (out.at(-1)?.offset !== offset) {
          out.push({ offset, event: { type: 'turn_end', timestamp: event.ts, ...(provisional ? { provisional: true } : {}) } })
        }
        break
      }
      case 'run.ended': {
        flushAssistant()
        const aborted = event.status === 'cancelled' || event.status === 'interrupted'
        if (!aborted && event.error && !lastErrorEmitted) {
          out.push({
            offset,
            event: { type: 'error', errorMessage: event.error, timestamp: event.ts, ...(provisional ? { provisional: true } : {}) },
          })
        } else {
          out.push({
            offset,
            event: {
              type: 'agent_end',
              aborted,
              timestamp: event.ts,
              ...(provisional ? { provisional: true } : {}),
            },
          })
        }
        break
      }
    }
  }

  if (blocks.size > 0) flushAssistant(undefined, liveOpen)
  return out
}

function applyTranscriptProjection(entries: readonly TranscriptEntry[]): { entries: TranscriptEntry[]; omitted?: number } {
  const projection = new TranscriptProjection(false)
  for (const entry of entries) projection.add(entry.offset, entry.event)
  return projection.page()
}

function eventPage(entries: TranscriptEntry[], nextCursor: number, startCursor: number, atStart = startCursor === 0, hasMore?: boolean): TicketSessionEventPage {
  const page: TicketSessionEventPage = {
    events: entries.map(entry => entry.event),
    offsets: entries.map(entry => entry.offset),
    nextCursor,
    startCursor,
    atStart,
  }
  return hasMore ? { ...page, hasMore } : page
}

/** A recorded time that names one, as the ISO string it was written as. */
function asTime(value: unknown): string | undefined {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined
}

async function readWorkerRunOutcome(resultFile: string): Promise<{ status?: TicketSessionStatus; finishedAt?: string } | undefined> {
  const result = await readJsonIfPresent(resultFile) as {
    finished_at?: unknown
    exit_code?: unknown
    error?: unknown
    timed_out?: unknown
    cancelled?: unknown
  } | undefined
  if (!result) return undefined
  const finishedAt = asTime(result.finished_at)
  const hasOutcome = Boolean(finishedAt || result.cancelled || result.timed_out || result.error || typeof result.exit_code === 'number')
  const status: TicketSessionStatus | undefined = !hasOutcome ? undefined
    : result.cancelled ? 'interrupted'
      : (typeof result.exit_code === 'number' && result.exit_code !== 0) || result.error || result.timed_out ? 'failed' : 'completed'
  return { ...(status && { status }), ...(finishedAt && { finishedAt }) }
}

// Router evidence predates working sessions. Only the current dispatch can own
// the legacy unnumbered log. New attempts keep their original stream forever.
async function legacyWorkerLogs(ticket: TicketView, sessionId: string, todoId: string, attempt: number): Promise<string[]> {
  if (ticket.meta?.todo_id !== todoId) return []
  const events = workerEventsCopy(ticket.key, todoId)
  const resultFile = workerFiles(ticket.key, todoId).result_file
  const result = await ifSessionFile(async () => JSON.parse(await readFile(resultFile, 'utf8')))
  if (result?.run_id === sessionId) return result.fallback_used ? [`${events}.primary`, events] : [events]
  return !result && ticket.meta.attempts === attempt ? [events] : []
}

/**
 * Every external Pi session of a ticket: coding Workers, read-only reviewers and
 * working sessions, each created, resumed, listed, read and interrupted through
 * the same methods and the same on-disk session directory.
 */
export class TicketSessionService {
  private readonly root: string
  readonly planners: PlannerSessions
  private readonly preparing = new Map<string, { controller: AbortController; task: Promise<TicketSessionRef> }>()
  private readonly launching = new Map<string, Promise<AgentRunHandle>>()
  private readonly admitting = new Set<string>()
  private readonly settling = new Map<string, Promise<void>>()
  /** The report each running reviewer session settles with, for a caller that is already waiting for it. */
  private readonly outcomes = new Map<string, Promise<ReviewerOutcome>>()
  /** The run of each reviewer session launched by this process, so the round that asked for it can tell its report from an earlier one. */
  private readonly currentRuns = new Map<string, string>()
  /** Coding sessions a tick is checking for recovery, claimed before their first await. */
  private readonly recovering = new Set<string>()
  /** Called after a reviewer run files its report, so the ticket channel can bring it back without waiting for the next reconcile. */
  onReviewReport?: (key: string, sessionId: string) => void
  /** A queued review keeps its question, candidate and report identity in the ticket channel. */
  resumeQueuedReview?: (key: string, ref: TicketSessionRef, envName: string) => Promise<boolean>
  onSessionSettled?: (key: string, ref: TicketSessionRef) => void
  /** Live turn state observed from canonical `AgentEvent` broadcasts. */
  private readonly live = new LiveTurns()
  private readonly toolCalls: SessionToolCalls

  constructor(private readonly workspace: string, private readonly projects: ProjectManager,
    private readonly runtime: AgentExecutor, private readonly readConfig: () => Pick<WrenyardServiceConfig, 'models' | 'router' | 'envName'>) {
    const stateRoot = resolveWrenyardStateRoot()
    const workspaceId = workspaceHash(workspace)
    this.root = join(stateRoot, 'ticket-sessions', workspaceId)
    this.toolCalls = new SessionToolCalls(stateRoot, workspaceId)
    this.planners = new PlannerSessions(workspace, projects, runtime, (key, id) => this.files(key, id), readConfig)
    this.runtime.subscribe(event => this.live.observe(event))
  }

  /** Live-run card snapshot for an observed run, driven solely by canonical `AgentEvent`s. */
  liveRunCard(runId: string) { return this.live.liveRunCard(runId) }

  /** All tracked live-run card snapshots associated with a ticket. */
  liveRunsForTicket(key: string) { return this.live.liveRunsForTicket(key) }

  private ref(ticket: TicketView, sessionId: string): TicketSessionRef { return session(ticket, sessionId) }

  /**
   * The runs of a Router Worker session, oldest first: its first run and each continuation that left a result or is
   * still registered. A resumed run joins the chain as soon as it starts, whatever it has written so far.
   */
  private async workerRuns(key: string, ref: TicketSessionRef): Promise<WorkerRun[]> {
    const sessionId = logicalSessionId(ref.sessionId)
    const match = (ref.kind === 'router-worker' || ref.kind === 'story-bot') ? ROUTER_SESSION.exec(sessionId) : null
    if (!match) return []
    const [, todoId, number] = match
    const run = (resume?: number): WorkerRun => ({
      runId: resume ? `${sessionId}-r${resume}` : sessionId,
      eventsLog: workerEventsCopy(key, todoId, Number(number), resume), resultFile: workerFiles(key, todoId, Number(number), resume).result_file,
    })
    const runs = [run()]
    for (let resume = 1; ; resume++) {
      const next = run(resume)
      if (!await sessionFileExists(next.resultFile) && !await this.runtime.runRecord(this.workspace, next.runId)) break
      runs.push(next)
    }
    return runs
  }

  /** Read legacy event copies in order, including any `.primary` stream saved before a model switch. */
  private async workerLogs(ticket: TicketView, runs: WorkerRun[]): Promise<string[]> {
    const [first, ...continuations] = runs
    if (!first) return []
    const [, todoId, number] = ROUTER_SESSION.exec(first.runId)!
    const logs = await sessionFileExists(first.eventsLog) ? [`${first.eventsLog}.primary`, first.eventsLog]
      : await legacyWorkerLogs(ticket, first.runId, todoId, Number(number))
    for (const run of continuations) logs.push(`${run.eventsLog}.primary`, run.eventsLog)
    return logs
  }

  /**
   * Resolve canonical `events.jsonl` sources for a session, with optional opaque
   * legacy fallback metadata forwarded strictly into `canonical-log.mts`.
   */
  private async transcriptSource(ticket: TicketView, ref: TicketSessionRef): Promise<TranscriptSource> {
    const files = this.files(ticket.key, ref.sessionId)
    if (ref.kind !== 'router-worker' && ref.kind !== 'story-bot') {
      return {
        paths: [files.events],
        sessionRootDir: files.dir,
        resultFiles: [files.result],
        livePath: files.events,
        live: this.runtime.has(files.runId) ? files.runId : undefined,
      }
    }
    const runs = await this.workerRuns(ticket.key, ref)
    const paths = [...await this.workerLogs(ticket, runs), files.events]
    const resultFiles: string[] = []
    let legacyDir: string | undefined
    for (const run of runs) {
      const result = await readJsonIfPresent(run.resultFile) as {
        events_log?: string | null
        attempts?: { events_log?: string | null }[]
      } | undefined
      if (result) appendUniquePath(resultFiles, run.resultFile)
      appendUniquePath(paths, result?.events_log)
      for (const attempt of result?.attempts ?? []) {
        appendUniquePath(paths, attempt.events_log)
      }
      const record = await this.runtime.runRecord(this.workspace, run.runId)
      appendUniquePath(paths, record?.events_log)
      if (!legacyDir && record?.session.dir) legacyDir = record.session.dir
    }
    const activeWorker = runs.findLast(run => this.runtime.has(run.runId))
    const live = activeWorker?.runId ?? (this.runtime.has(files.runId) ? files.runId : undefined)
    const livePath = activeWorker
      ? activeWorker.eventsLog
      : ref.status === 'running' && !await sessionFileExists(files.dir)
        ? paths.findLast(path => path !== files.events) ?? files.events
        : files.events
    return { paths, sessionRootDir: files.dir, ...(legacyDir ? { legacyDir } : {}), resultFiles, livePath, live }
  }

  private files(key: string, sessionId: string) {
    // Imported session IDs are opaque strings, never filesystem components.
    const id = createHash('sha256').update(JSON.stringify([this.root, key, sessionId])).digest('hex')
    const dir = join(this.root, key, id)
    return { dir, recovery: join(dir, 'recovery.json'), runId: `ticket-${id}`, events: join(dir, 'events.jsonl'), result: join(dir, 'result.json'),
      facts: join(dir, 'facts.json'), report: join(dir, 'report.json'), delivered: join(dir, 'delivered.json'), channel: join(dir, 'channel.json') }
  }

  /** The unified session timeout shared by every Worker, Reviewer and manual ticket session. */
  get timeoutMs(): number { return this.readConfig().router?.workerTimeoutMs ?? DEFAULT_PI_SESSION_TIMEOUT_MS }

  /** The absolute files behind the recorded spec paths, read from wherever each document lives now. */
  private async specFiles(ticket: TicketView): Promise<string[]> {
    return Promise.all(ticket.spec_paths.map(async path => resolve(this.workspace, (await resolveWorkspaceSpecPath(this.workspace, path)).path)))
  }

  private context(ticket: TicketView, docs: string[], worktreePath?: string) {
    const brief = ticketThreadBrief(ticket)
    const lines = [workerDeliveryPolicy, 'Channel communication belongs to the channel Owner Bot.', `Ticket ${ticket.key}: ${ticket.title}`, ticket.description,
      ...(brief ? [brief] : []), 'Spec paths:', ...docs]
    if (ticket.story_tasks) {
      const open = ticket.story_tasks.filter(child => child.status !== 'done')
      lines.push(`Open Story tasks: ${JSON.stringify(open)}`)
    }
    let cwd = this.workspace
    if (ticket.project !== null) {
      if (!worktreePath) throw new TicketError('missing_worktree', `Bind an exclusive worktree to ${ticket.key} before starting a session.`)
      cwd = worktreePath
      lines.push(`Project path: ${this.projects.resolveBasePath(ticket.project)}`, `Spec tests: ${JSON.stringify(ticket.spec_tests)}`)
    }
    return { cwd, systemPrompt: lines.join('\n') }
  }

  /** A reviewer reads the candidate where it lives: the held worktree, else the project checkout. */
  async reviewerCwd(ticket: TicketView): Promise<string> {
    const tree = ticket.project !== null ? heldWorktree(ticket) : null
    if (ticket.project !== null && tree) return this.projects.resolveWorktreePath(tree, ticket.project)
    return this.reviewerBaseCwd(ticket)
  }

  private reviewerBaseCwd(ticket: TicketView): string {
    return (ticket.project !== null ? this.projects.findProject(ticket.project)?.path : undefined) ?? this.workspace
  }

  // A locally launched run owns its final board write even after its process exits.
  private ownsSessionRun(runId: string): boolean {
    return this.admitting.has(runId) || this.launching.has(runId) || this.settling.has(runId) || this.runtime.has(runId)
  }

  // Read disk and check process identity before taking the board lock.
  private async stoppedSession(key: string, ref: TicketSessionRef) {
    if (ref.kind === 'planner' || ref.status !== 'running') return
    const files = this.files(key, ref.sessionId)
    if (this.ownsSessionRun(files.runId) || !existsSync(files.dir)) return
    let run = await this.runtime.runRecord(this.workspace, files.runId)
    if (run?.state === 'starting' || run?.state === 'running') {
      if (await ownerAlive(run)) return
      await this.runtime.recoverOrphans()
      run = await this.runtime.runRecord(this.workspace, files.runId)
      if (run?.state === 'starting' || run?.state === 'running') return
    }
    const resultPath = run?.result_file ?? files.result
    const result = existsSync(resultPath) ? JSON.parse(readFileSync(resultPath, 'utf8')) : undefined
    const status: TicketSessionStatus = !result || result.cancelled ? 'interrupted'
      : result.exit_code !== 0 || result.error || result.timed_out ? 'failed' : 'completed'
    return { sessionId: ref.sessionId, status, model: result?.model, piSessionId: result?.session_handle ?? result?.pi_session_id ?? run?.session.id,
      interrupt_reason: status !== 'interrupted' ? undefined : sessionInterruptReason(result ? result.cancel_reason : run?.state === 'interrupted' ? 'shutdown' : undefined) }
  }

  private async sessionUpdates(ticket: Pick<TicketView, 'key' | 'sessions'>) {
    const updates = []
    for (const ref of ticket.sessions ?? []) {
      const update = await this.stoppedSession(ticket.key, ref)
      if (update) updates.push({ ref, update })
    }
    return updates
  }

  private settleSessions(board: TicketBoard, ticket: TicketView, updates: Awaited<ReturnType<TicketSessionService['sessionUpdates']>>) {
    for (const { ref, update } of updates) {
      const current = ticket.sessions?.find(item => item.sessionId === ref.sessionId)
      const { runId } = this.files(ticket.key, ref.sessionId)
      if (current?.status !== 'running' || current.updatedAt !== ref.updatedAt || this.ownsSessionRun(runId)) continue
      ticket = board.updateSession(ticket.key, update, 'session')
    }
    return ticket
  }

  private snapshot(key: string) {
    return TicketBoard.read(this.workspace, board => {
      const ticket = board.view(key)
      assertSessionTarget(ticket)
      return { key: ticket.key, refs: ticket.sessions ?? [] }
    })
  }

  async list(key: string): Promise<TicketSessionRef[]> {
    const snapshot = await this.snapshot(key)
    const updates = await this.sessionUpdates({ key: snapshot.key, sessions: snapshot.refs })
    if (!updates.length) return snapshot.refs
    return TicketBoard.mutateAsync(this.workspace, board => {
      const current = board.view(key)
      assertSessionTarget(current)
      return this.settleSessions(board, current, updates).sessions ?? []
    }, undefined, undefined, undefined, true)
  }

  /** Latest in-memory step summary for a running session, checked across active run IDs without disk I/O. */
  private liveSessionPlan(key: string, ref: TicketSessionRef): SessionPlanSummary | undefined {
    if (ref.status !== 'running') return undefined
    const candidates: string[] = []
    if (ref.continuations) {
      for (let i = ref.continuations.length - 1; i >= 0; i--) candidates.push(ref.continuations[i]!.runId)
    }
    candidates.push(logicalSessionId(ref.sessionId), this.files(key, ref.sessionId).runId)
    for (const runId of candidates) {
      const plan = this.live.latestPlan(runId)
      if (plan) return plan
    }
    return undefined
  }

  /** Cached step summary for a ticket session, reusing `SessionToolCalls` cache with zero extra disk scans. */
  async sessionPlan(ticket: Pick<TicketView, 'key' | 'sessions'>, sessionId: string): Promise<SessionPlanSummary | undefined> {
    const id = logicalSessionId(sessionId)
    const ref = ticket.sessions?.find(entry => logicalSessionId(entry.sessionId) === id)
    if (!ref) return undefined
    const livePlan = this.liveSessionPlan(ticket.key, ref)
    if (livePlan) return livePlan
    const { dir, events } = this.files(ticket.key, ref.sessionId)
    const stats = await this.toolCalls.summarize(ticket.key, ref, dir, events).catch(() => undefined)
    return stats?.plan
  }

  /** Read canonical session statistics outside the board snapshot and keep the board's session order. */
  async listSummary(inputKey: string): Promise<TicketSessionSummary[]> {
    const { key, refs } = await this.snapshot(inputKey)
    const rounds = new Map(ticketSessionRounds(refs).map(({ session, round }) => [session, round]))
    return Promise.all(refs.map(async ref => {
      const { dir, events } = this.files(key, ref.sessionId)
      const livePlan = this.liveSessionPlan(key, ref)
      const [stats, hydrated] = await Promise.all([
        this.toolCalls.summarize(key, ref, dir, events).catch(() => undefined),
        this.hydrateRouterSession(key, ref, false).catch(() => ref),
      ])
      const plan = livePlan ?? stats?.plan
      const activeStartedAt = ticketSessionActiveStartedAt(hydrated)
      const priorElapsedMs = activeStartedAt ? ticketSessionPriorElapsedMs(hydrated) : undefined
      if (stats === undefined) {
        return {
          ...ref,
          ...(priorElapsedMs !== undefined && { priorElapsedMs }),
          ...(activeStartedAt && { activeStartedAt }),
          ...(plan && { plan }),
        }
      }
      const round = rounds.get(ref)
      const elapsedMs = endedSessionElapsedMs(hydrated, stats.elapsedMs)
      return {
        ...ref,
        ...(round && { round }),
        toolCalls: stats.toolCalls,
        ...(elapsedMs !== undefined && { elapsedMs }),
        ...(priorElapsedMs !== undefined && { priorElapsedMs }),
        ...(activeStartedAt && { activeStartedAt }),
        ...(plan && { plan }),
      }
    }))
  }

  /**
   * Enrich a Router Worker session in memory with per-run outcomes from disk when
   * reading legacy records that predate per-round frozen fields or continuation lists.
   */
  private async hydrateRouterSession(key: string, ref: TicketSessionRef, discoverHistorical: boolean): Promise<TicketSessionRef> {
    if (ref.kind !== 'router-worker') return ref
    const existing = ref.continuations ?? []
    const needsDiscovery = discoverHistorical && !ref.origin
    const needsTiming = existing.length > 0 && (
      !ref.initialUpdatedAt || !ref.initialStatus ||
      existing.some((run, index) => index < existing.length - 1 && (!run.updatedAt || !run.status)) ||
      (isEndedTicketSessionStatus(ref.status) && !existing.at(-1)?.updatedAt)
    )
    const needsResumeCheck = !discoverHistorical && existing.length === 0 && (ref.status === 'running' || !ref.origin)
    if (!needsDiscovery && !needsTiming && !needsResumeCheck) return ref

    const runs = await this.workerRuns(key, ref)
    if (runs.length <= 1 && existing.length === 0) return ref

    const runById = new Map(runs.map(run => [run.runId, run]))
    const registered = new Set([ref.sessionId, ...existing.map(run => run.runId)])
    const discovered: TicketSessionContinuation[] = []
    if (needsDiscovery || (needsResumeCheck && runs.length > 1)) {
      for (let index = 1; index < runs.length; index++) {
        const { runId, resultFile } = runs[index]!
        if (registered.has(runId)) continue
        const createdAt = await this.workerRunStartedAt(runs, index)
        if (!createdAt) continue
        const outcome = await readWorkerRunOutcome(resultFile)
        discovered.push({
          runId,
          createdAt,
          ...(outcome?.finishedAt && { updatedAt: outcome.finishedAt }),
          ...(outcome?.status && { status: outcome.status }),
        })
      }
    }

    const combined = [...existing, ...discovered]
    if (combined.length === 0) return ref

    combined.sort((a, b) => {
      const diff = Date.parse(a.createdAt) - Date.parse(b.createdAt)
      return Number.isFinite(diff) ? diff : 0
    })

    let initialStatus = ref.initialStatus
    let initialUpdatedAt = ref.initialUpdatedAt
    if ((!initialStatus || !initialUpdatedAt) && runs[0]) {
      const initialOutcome = await readWorkerRunOutcome(runs[0].resultFile)
      if (initialOutcome) {
        initialStatus ??= initialOutcome.status
        initialUpdatedAt ??= initialOutcome.finishedAt
      }
    }

    const hydratedContinuations = await Promise.all(combined.map(async (run, index) => {
      const needsOutcome = !run.updatedAt || !run.status
      const workerRun = needsOutcome ? runById.get(run.runId) : undefined
      if (!workerRun) return run
      const outcome = await readWorkerRunOutcome(workerRun.resultFile)
      if (!outcome) return run
      const isLatest = index === combined.length - 1
      return {
        ...run,
        ...(run.updatedAt ? {} : outcome.finishedAt && { updatedAt: outcome.finishedAt }),
        ...(run.status ? {} : (!isLatest || isEndedTicketSessionStatus(ref.status)) && outcome.status && { status: outcome.status }),
      }
    }))

    return {
      ...ref,
      ...(initialStatus && { initialStatus }),
      ...(initialUpdatedAt && { initialUpdatedAt }),
      continuations: hydratedContinuations,
    }
  }

  /** Older attempts kept one ref for the whole transcript and recorded continuation IDs only in its run files. */
  async listForDiscussion(ticket: TicketView): Promise<TicketSessionRef[]> {
    const refs: TicketSessionRef[] = []
    // Discussion reads use the same committed snapshot and leave session settlement to the writer.
    for (const ref of ticket.sessions ?? []) {
      refs.push(await this.hydrateRouterSession(ticket.key, ref, true))
    }
    return refs
  }

  /**
   * When a run of a Router Worker session started: as its result says, else its registry record, else the first
   * canonical event timestamp recorded once earlier runs were over. A run that left none of these stays undated.
   */
  private async workerRunStartedAt(runs: WorkerRun[], index: number): Promise<string | undefined> {
    const run = runs[index]
    const result = await readJsonIfPresent(run.resultFile) as {
      started_at?: unknown
      events_log?: string | null
      attempts?: { events_log?: string | null }[]
    } | undefined
    const record = await this.runtime.runRecord(this.workspace, run.runId)
    const recorded = asTime(result?.started_at) ?? asTime(record?.started_at)
    if (recorded) return recorded
    let since: number | undefined
    for (const earlier of runs.slice(0, index)) {
      const over = await this.workerRunOverAt(earlier)
      if (over !== undefined) since = Math.max(since ?? over, over)
    }
    const paths: string[] = []
    appendUniquePath(paths, result?.events_log)
    for (const attempt of result?.attempts ?? []) appendUniquePath(paths, attempt.events_log)
    appendUniquePath(paths, record?.events_log)
    appendUniquePath(paths, run.eventsLog)
    const timestamp = await firstCanonicalEventTimestampAfter({
      paths,
      resultFiles: [run.resultFile],
      ...(record?.session.dir ? { legacyPiDir: record.session.dir } : {}),
    }, since)
    return timestamp !== undefined ? new Date(timestamp).toISOString() : undefined
  }

  /** When a run was over, as its result says; else when it began, as its result or its registry record says. */
  private async workerRunOverAt(run: WorkerRun): Promise<number | undefined> {
    const result = await readJsonIfPresent(run.resultFile) as { finished_at?: unknown; started_at?: unknown } | undefined
    const recorded = asTime(result?.finished_at) ?? asTime(result?.started_at) ?? asTime((await this.runtime.runRecord(this.workspace, run.runId))?.started_at)
    return recorded ? Date.parse(recorded) : undefined
  }

  /** Create an external Pi session of the given role and start its first run. */
  start(key: string, input: TicketSessionStart): Promise<TicketSessionRef> {
    return this.runtime.trackSettlement(this.launch(key, input))
  }

  /** Continue an existing session on its Pi session ID. A read-only reviewer starts its next read-only run in the same session. */
  send(key: string, sessionId: string, message: string, origin?: TicketSessionOrigin): Promise<TicketSessionRef> {
    return this.runtime.trackSettlement(this.launch(key, { message, origin }, sessionId))
  }

  /** Make an admitted review visible while its durable request is waiting to launch. */
  async queueReview(key: string, input: TicketSessionStart & { sessionId: string }, persistRequest: () => Promise<void>): Promise<void> {
    const updates = await this.sessionUpdates(await TicketBoard.readLatest(this.workspace, board => board.view(key)))
    await TicketBoard.mutateAsync(this.workspace, async board => {
      const { sessionId, origin } = input
      const settled = this.settleSessions(board, board.view(key), updates)
      const { previous, review } = this.admit(settled, sessionId, input)
      const model = resolveRoleModel(this.readConfig(), 'reviewer').model
      await persistRequest()
      if (!review) return
      const record = { sessionId, model, status: 'queued', origin, focus: review.focus } as const
      if (previous) board.updateSession(key, record, 'session')
      else board.addSession(key, { ...record, kind: 'reviewer' }, 'session')
    }, undefined, undefined, undefined, true)
  }

  /** The guards every session passes before a record is written or a model is resolved. */
  private admit(ticket: TicketView, id: string, input: TicketSessionStart, existingId?: string) {
    assertSessionTarget(ticket)
    const previous = ticket.sessions?.find(entry => logicalSessionId(entry.sessionId) === logicalSessionId(id))
    // A continuation must name a recorded session; a planned reviewer ID may start its first run here.
    if (existingId !== undefined && previous === undefined) throw new TicketError('session_not_found', `${ticket.key} has no session ${id}.`)
    if (input.recovery && (previous?.status !== 'interrupted' || previous.piSessionId !== input.recovery.session ||
      input.recovery.generation !== generation(ticket))) throw new TicketError('conflict', 'The interrupted session has been superseded.')
    const role = previous?.kind ?? input.role ?? 'manual'
    if (role === 'planner') throw new TicketError('forbidden_actor', 'Planner sessions are managed by Story sync.')
    const reviewer = role === 'reviewer'
    if (reviewer && ticket.meta?.close_cleanup_requested) {
      throw new TicketError('cleanup_pending', 'Wait for worktree cleanup before starting a review.')
    }
    const worker = role === 'worker' || role === 'router-worker' || role === 'story-bot'
    if (ticket.type === 'story' && previous?.kind === 'story-bot' && !reviewer) throw new TicketError('router_managed', 'The router resumes Story orchestration.')
    if (!reviewer) {
      if ((worker || heldWorktree(ticket)) && (ticket.status === 'done' || ticket.status === 'cancelled')) {
        throw new TicketError('invalid_transition', 'Reopen the ticket before starting a working session.')
      }
      // Every non-reviewer session holds the write tools of one worktree. A second writer would race the first one's
      // files and git index, so each worktree admits one writer at a time whatever the ticket type.
      const writers = (ticket.sessions ?? []).filter(ref => ref.sessionId !== id && ref.kind !== 'reviewer' && ref.kind !== 'planner' && ref.status === 'running')
      if (writers.some(ref => ref.kind === 'router-worker')) {
        throw new TicketError('session_running', 'The Router’s main Worker is running in this worktree. Wait for it to finish, or continue it with agent_session op "resume" without a sessionId to stay within the Router round budget and gates.')
      }
      if (writers.length) throw new TicketError('session_running', 'A session is already working in this worktree. Wait for it to finish or interrupt it first.')
    }
    if (worker && canPlanTicket(ticket.type)) throw new TicketError('delivery_gate_unmet', 'Story and Epic do not run workers.')
    // A read-only reviewer depends on no ticket status: it reads a backlog Story or a ticket in review where it lives.
    if (!reviewer) assertTicketStarted(ticket)
    if (worker && (ticket.meta?.escalation || ticket.meta?.last_failure || ticket.meta?.worker_request && ticket.status === 'in_progress')) {
      throw new TicketError('router_managed', 'The Router owns the current Worker round or gate failure.')
    }
    const files = this.files(ticket.key, id)
    const queuedTurns = previous?.origin?.by === 'ticket-bot' ? previous.origin.turns : []
    const queuedForAnotherTurn = previous?.status === 'queued' && (input.origin?.by !== 'ticket-bot' || !input.origin.turns.every(turn => queuedTurns.includes(turn)))
    if (queuedForAnotherTurn || previous?.status === 'running' || this.admitting.has(files.runId) || this.launching.has(files.runId) || this.runtime.has(files.runId)) {
      throw new TicketError('session_running', 'Wait for this session to finish or interrupt it first.')
    }
    if (previous && !previous.piSessionId && !reviewer) throw new TicketError('session_not_resumable', 'This session has no Pi session ID.')
    if (role === 'worker' && !ticket.project) {
      throw new TicketError('missing_worktree', `Bind a project worktree to ${ticket.key} before launching a worker.`)
    }
    const message = input.message.trim()
    if (!message) throw new TicketError('invalid_argument', 'Supply a session prompt.')
    let review: { focus: ReviewFocus } | undefined
    if (reviewer) {
      const focus = normalizeReviewFocus(input.focus ?? previous?.focus)
      if (!focus) throw new TicketError('invalid_argument', 'A reviewer session requires a review focus: code, alignment, evidence, security or privacy.')
      review = { focus }
    } else if (input.focus !== undefined) throw new TicketError('invalid_argument', 'Only a reviewer session has a review focus.')
    return { ticket, previous, role, reviewer, worker, files, message, review }
  }

  private async launch(key: string, input: TicketSessionStart, existingId?: string): Promise<TicketSessionRef> {
    const id = existingId ? logicalSessionId(existingId) : input.sessionId ?? randomUUID()
    const { runId } = this.files(normalizeKey(key), logicalSessionId(id))
    if (this.preparing.has(runId)) {
      throw new TicketError('session_running', 'Wait for this session to finish or interrupt it first.')
    }
    const controller = new AbortController()
    const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal
    const task = this.prepareAndLaunch(key, id, { ...input, signal }, existingId)
    this.preparing.set(runId, { controller, task })
    try {
      return await task
    } finally {
      this.preparing.delete(runId)
    }
  }

  private async prepareAndLaunch(key: string, id: string, input: TicketSessionStart, existingId?: string): Promise<TicketSessionRef> {
    const updates = await this.sessionUpdates(await TicketBoard.readLatest(this.workspace, board => board.view(key)))
    const admit = (board: TicketBoard) => {
      const ticket = this.settleSessions(board, board.view(key), updates)
      const admission = this.admit(ticket, id, input, existingId)
      // The channel can replay its durable reviewer request before the first local Router tick.
      const previous = admission.previous
      if (input.restart && (!previous || !restartPending(previous) || previous.updatedAt !== input.restart.ref.updatedAt ||
          previous.restart_count !== input.restart.ref.restart_count)) throw new TicketError('interrupted', 'The interrupted session has changed.')
      let restartCount: number | undefined
      // Replaying a durable request must not revive a session a person interrupted; only an automatic continuation may.
      if (input.sessionId !== undefined && previous?.status === 'interrupted' && !restartPending(previous) && !input.recovery) {
        throw new TicketError('session_not_resumable', 'The session was interrupted outside a daemon restart.')
      }
      if (previous?.status === 'interrupted' && (restartPending(previous) || input.recovery)) {
        if (!board.assignedTo(ticket, input.restart?.envName ?? input.recovery?.env ?? resolveEnvName(this.readConfig())) || ticket.status === 'done' || ticket.status === 'cancelled') {
          throw new TicketError('interrupted', 'The ticket is no longer active on this device.')
        }
        restartCount = (previous.restart_count ?? 0) + 1
        if (restartCount > MAX_SESSION_RECOVERIES) throw new TicketError('session_not_resumable', 'The session reached its automatic recovery limit.')
      }
      return { ...admission, restartCount }
    }
    const preparedAdmission = await TicketBoard.readLatest(this.workspace, admit)
    const { ticket: prepared, previous: saved, role: requestedRole } = preparedAdmission
    if (input.recovery) {
      const { files } = preparedAdmission
      try {
        const repaired = await this.runtime.prepareResume({
          workspace: this.workspace,
          runId: files.runId,
          cwd: this.workspace,
          sessionHandle: input.recovery.session,
          storageDir: files.dir,
          resultFile: files.result,
          eventsLog: files.events,
        })
        if (!repaired || repaired.sessionHandle !== input.recovery.session) {
          throw new TicketError('session_not_resumable', 'The interrupted conversation could not be verified.')
        }
      } catch (error) {
        await persistFile(files.recovery, { recovery_required: true })
        throw error
      }
    }
    const project = prepared.project
    const tree = heldWorktree(prepared)
    // Queued reviewers already have a checkout. Resolve other worktrees before taking the write lock.
    const worktreePath = project !== null && tree && (!preparedAdmission.reviewer || input.cwd === undefined)
      ? await this.projects.resolveWorktreePath(tree, project) : undefined
    const workerContext = preparedAdmission.worker ? await readWorkerContext(this.workspace, project) : undefined
    const declaredEnv = !preparedAdmission.reviewer && worktreePath ? await projectEnv(this.workspace, project, worktreePath) : undefined
    const tempDir = preparedAdmission.worker && tree && worktreePath ? await ensureWorkerTemp(tree) : undefined
    const skills = workerContext?.skills ?? await workspaceSkills(this.workspace, project)
    const docs = await this.specFiles(prepared)
    input.signal?.throwIfAborted()
    let admission: string | undefined
    const lock = (preparedAdmission.worker || preparedAdmission.reviewer) && project && worktreePath
      ? await new RouterStateStore(this.workspace).acquireDeliveryLock(project, input.signal) : undefined
    const { spec, ref, resumeId, role, review, setup } = await (async () => {
      const check = (ticket: TicketView) => {
        input.signal?.throwIfAborted()
        if (ticket.project !== project || heldWorktree(ticket) !== tree) {
          throw new TicketError('worktree_mismatch', 'The ticket worktree binding changed while preparing the session.')
        }
        if (reviewIntentHash(ticket) !== reviewIntentHash(prepared) || ticket.meta?.attempts !== prepared.meta?.attempts ||
            ticket.meta?.todo_id !== prepared.meta?.todo_id || ticket.meta?.branch !== prepared.meta?.branch || ticket.status !== prepared.status) {
          throw new TicketError('conflict', 'Ticket context changed while preparing the session. Start it again.')
        }
      }
      const validate = () => TicketBoard.readLatest(this.workspace, board => check(admit(board).ticket))
      let rebase: WorktreeRebaseOutcome | undefined
      if (preparedAdmission.worker && lock && worktreePath && prepared.delivery_target) {
        await validate()
        const branch = (await runGit(worktreePath, ['branch', '--show-current'], { signal: input.signal })).stdout.trim()
        const expected = prepared.meta?.branch
        if (branch.startsWith('wrenyard/') || !branch && expected?.startsWith('wrenyard/')) {
          rebase = await autoRebaseWorktree(worktreePath, prepared.delivery_target.branch, validate, lock.holdProcess, expected ?? undefined)
        }
      }
      const state = preparedAdmission.worker && !preparedAdmission.previous && worktreePath ? await worktreeLiveState(worktreePath, prepared,
        { id: '', attempt: prepared.meta?.attempts ?? 0, worker_round: prepared.meta?.worker_rounds ?? 0, worker: {} }, rebase) : undefined
      return TicketBoard.mutateAsync(this.workspace, async board => {
        const { ticket, previous, reviewer, worker, files, message, role, review, restartCount } = admit(board)
        check(ticket)
        if (ticket.spec_paths.length !== prepared.spec_paths.length
          || ticket.spec_paths.some((path, index) => path !== prepared.spec_paths[index]) || (worker && !workerContext)
          || ticket.delivery_target?.branch !== prepared.delivery_target?.branch || previous?.sessionId !== saved?.sessionId || role !== requestedRole) {
          throw new TicketError('conflict', 'Ticket context changed while preparing the session. Start it again.')
        }
        const metadata: Record<string, unknown> = {}
        const modelRole = reviewer ? 'reviewer' : worker ? 'worker' : 'default'
        const modelChain = resolveRoleLaunchChain(this.readConfig(), modelRole)
        let spec: AgentRunSpec
        // `admit` pairs a review with the reviewer role.
        if (review) {
          const focus = review.focus
          let factPackPath = input.factPackPath
          if (input.factPack !== undefined) {
            metadata['facts.json'] = input.factPack
            factPackPath = files.facts
          }
          const cwd = input.cwd ?? worktreePath ?? this.reviewerBaseCwd(ticket)
          const question = factPackPath ? message : [`Ticket ${ticket.key}: ${ticket.title}`, ticket.description,
            'Spec paths:', ...docs, '', message].join('\n')
          spec = {
            modelChain,
            cwd,
            systemPrompt: reviewerSystemPrompt(),
            prompt: reviewerPrompt(focus, question, factPackPath),
            tools: {
              builtinTools: ['read', 'grep', 'find', 'ls'],
              skills,
              disableDefaultExtensions: true,
              disableMcp: true,
              disableContextFiles: true,
              disableSkills: true,
              isolateToolEnv: true,
            },
            session: { storageDir: files.dir, persist: true },
            timeoutMs: this.timeoutMs,
            concurrency: {
              pool: 'interactive',
              priority: ticket.priority,
              processWork: 'reviewer',
              budgetClass: 'reviewer',
              requireBudget: true,
            },
            retention: 'ephemeral',
            streamLive: true,
            env: { WRENYARD_SCOPE: 'ticket', WRENYARD_TICKET_KEY: ticket.key },
            meta: {
              runId: files.runId,
              workspace: this.workspace,
              owner: { kind: 'reviewer', ref: ticket.key },
              priority: ticket.priority,
              eventsLog: files.events,
              resultFilePath: files.result,
              labels: { ticketKey: ticket.key },
            },
          }
        } else {
          const context = this.context(ticket, docs, worktreePath)
          const evidence = await workerMediaDir(ticket.key, ticket.meta?.todo_id ?? null)
          const workerInfo = workerContext ? formatWorkerContext(this.workspace, ticket, evidence, board.attachmentSources(ticket.key), workerContext, tempDir) : undefined
          const systemPrompt = [context.systemPrompt, workerInfo?.systemPrompt ?? commitMessagePrompt(ticket.key, ticket.meta?.todo_id),
            workerInfo?.taskContext].filter(Boolean).join('\n\n')
          const managedShell: NonNullable<AgentRunSpec['tools']>['managedShell'] = worker && this.runtime.managesBash
            ? { owner: { ticketKey: ticket.key, ...(ticket.meta?.todo_id && { todoId: ticket.meta.todo_id }) } }
            : undefined
          if (rebase?.aborted) board.comment(ticket.key, worktreeRebaseAbortEvent(rebase), 'router')
          if (rebase && rebase.status !== 'current') board.comment(ticket.key, worktreeRebaseEvent(rebase), 'router')
          const notice = previous && rebase ? rebaseNotice(rebase) : undefined
          const isWorkerSession = role !== 'manual'
          spec = {
            modelChain,
            cwd: context.cwd,
            systemPrompt,
            prompt: worker ? [notice, state, message].filter(Boolean).join('\n') : message,
            tools: {
              ...(managedShell ? { builtinTools: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'], managedShell } : {}),
              skills,
              disableDefaultExtensions: true,
              disableMcp: true,
              isolateToolEnv: true,
            },
            session: { storageDir: files.dir },
            timeoutMs: this.timeoutMs,
            concurrency: {
              pool: 'compute',
              priority: ticket.priority,
              ...(isWorkerSession ? { processWork: 'worker' as const } : {}),
              budgetClass: 'worker',
            },
            retention: 'ephemeral',
            streamLive: true,
            ...(isWorkerSession && worker && worktreePath ? { cleanupWorktreePath: worktreePath } : {}),
            env: {
              ...declaredEnv,
              ...(tempDir && workerTempEnv(tempDir)),
              WRENYARD_SCOPE: 'ticket',
              WRENYARD_TICKET_KEY: ticket.key,
              WRENYARD_EVIDENCE_DIR: evidence,
              ...workerInfo?.env,
              WRENYARD_AGENT_ACTOR: `worker:${ticket.key.toUpperCase()}`,
            },
            meta: {
              runId: files.runId,
              workspace: this.workspace,
              ...(isWorkerSession ? { owner: { kind: 'session', ref: ticket.key } } : {}),
              priority: ticket.priority,
              eventsLog: files.events,
              resultFilePath: files.result,
              labels: { ticketKey: ticket.key },
            },
          }
        }
        // The worktree and role guards above come first: a session that cannot start never resolves a model.
        if (reviewer && input.deliverReport !== false) {
          // Marks the session as one whose reports belong to the ticket channel; a caller that reads the report itself leaves no mark.
          metadata['channel.json'] = { deliver: true }
        }
        if (input.recovery && !board.assignedTo(prepared, input.recovery.env)) throw new TicketError('conflict', 'The ticket was reassigned.')
        const model = modelChain[0]!.model
        const origin = input.origin ?? (role === 'manual' ? { by: 'user' as const } : undefined)
        const status = reviewer && origin?.by === 'ticket-bot' ? 'queued' : 'running'
        const record = { sessionId: id, model, status, origin, focus: review?.focus, restart_count: restartCount } as const
        if (role === 'worker') metadata['recovery.json'] = { generation: generation(ticket) }
        const updated = previous ? board.updateSession(key, record, 'session') : board.addSession(key, { ...record, kind: role }, 'session')
        const setup = async () => {
          await mkdir(files.dir, { recursive: true })
          for (const [name, value] of Object.entries(metadata)) await replaceSessionFile(join(files.dir, name), `${JSON.stringify(value, null, 2)}\n`)
        }
        const ref = session(updated, id)
        // Reconciliation must not settle the new record while its writer is releasing the board lock.
        admission = files.runId
        this.admitting.add(admission)
        return { spec, ref, resumeId: previous?.piSessionId, role, review, setup }
      }, undefined, undefined, undefined, true)
    })().finally(() => lock?.release()).catch(error => {
      if (admission) this.admitting.delete(admission)
      throw error
    })
    // The run releases the admission itself once its launch is registered: settling must not read an earlier result of this
    // session as the outcome of the run being prepared.
    try { return this.run(prepared.key, id, role, spec, ref, resumeId, review, setup, input.signal, input.recovery) }
    finally { if (admission) this.admitting.delete(admission) }
  }

  /** Launch one run of a session and settle its board record and, for a reviewer, its report. */
  private async run(key: string, id: string, role: TicketSessionRef['kind'], spec: AgentRunSpec, ref: TicketSessionRef, resumeId: string | undefined,
    review: { focus: ReviewFocus } | undefined, setup: () => Promise<void>, signal?: AbortSignal, recovery?: Recovery): Promise<TicketSessionRef> {
    const reviewer = review !== undefined
    const files = this.files(key, id)
    // Each reviewer run owns its report: a later round of the same session never passes the earlier report off as its own.
    const run = reviewer ? randomUUID() : ''
    let settle!: (outcome: ReviewerOutcome) => void
    const outcome = reviewer ? new Promise<ReviewerOutcome>(resolve => { settle = resolve }) : undefined
    if (outcome) { this.outcomes.set(id, outcome); this.currentRuns.set(id, run) }
    const launchSpec: AgentRunSpec = {
      ...spec,
      ...(resumeId ? { sessionHandle: resumeId } : {}),
      session: {
        ...spec.session,
        storageDir: files.dir,
        ...(resumeId ? { handle: resumeId } : {}),
      },
    }
    const launching = (async () => {
      await setup()
      signal?.throwIfAborted()
      // Prepare any interrupted session transparently (Pi repairs tail; ACP resumes natively).
      if ((reviewer || ref.restart_count) && resumeId) {
        try {
          await this.runtime.prepareResume({
            workspace: this.workspace,
            runId: files.runId,
            cwd: spec.cwd,
            sessionHandle: resumeId,
            storageDir: files.dir,
            resultFile: files.result,
            eventsLog: files.events,
          })
        } catch (error) { console.warn('Could not repair the ticket session tail', error) }
      }
      signal?.throwIfAborted()
      return this.runtime.run(launchSpec, {
        ...(recovery && { beforeSpawn: () => TicketBoard.readLatest(this.workspace, board => {
          const current = board.view(key)
          if (!board.assignedTo(current, recovery.env) || generation(current) !== recovery.generation || current.status !== 'in_progress' ||
            session(current, id).status !== 'running') throw new TicketError('conflict', 'The interrupted session is no longer current.')
        }) }),
        ...(signal && { signal }),
      })
    })()
    this.launching.set(files.runId, launching)
    // The launch owns the admission from here: no read mistakes an earlier result of this session for the run being prepared.
    this.admitting.delete(files.runId)
    // A caller that aborts its signal, such as a pausing ticket Bot, stops the run; a later round resumes the session.
    const cancel = () => { void this.runtime.interrupt(files.runId).catch(console.warn) }
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    const finish = async (result: AgentRunOutcome | undefined, error?: unknown) => {
      signal?.removeEventListener('abort', cancel)
      // A run the caller aborted before spawn is interrupted like one the daemon stopped, not a failed review.
      const interrupted = signal?.aborted || error instanceof AgentExecutorError && (error.code === 'run_interrupted' || error.code === 'runtime_closed')
      // Any cancelled run stopped before the agent finished by itself: it never passes as completed.
      const status: TicketSessionStatus = !result ? interrupted ? 'interrupted' : 'failed'
        : result.cancelled ? 'interrupted'
          : result.timedOut || result.error || result.exitCode !== 0 ? 'failed' : 'completed'
      // A reviewer the daemon stopped, before or after spawn, is re-run later: the round settles as interrupted and files nothing.
      const interrupt_reason = status === 'interrupted' ? sessionInterruptReason(result ? result.cancelReason : 'shutdown') : undefined
      const stopped = !!interrupt_reason
      const unfinished = 'Reviewer did not complete its run.'
      const answer = reviewer ? (result?.finalText ?? '') : ''
      const filed: ReviewerOutcome | undefined = !review ? undefined : stopped
        ? { ...failedReview(review.focus, unfinished, run), interrupted: true }
        : result && status === 'completed' ? { report: parseReviewerReport(review.focus, answer), run }
          : failedReview(review.focus, !result ? error instanceof Error ? error.message : unfinished
            : result.timedOut ? reviewerTimeoutError(spec.timeoutMs ?? this.timeoutMs).message
              : result.error || unfinished, run)
      if (filed && !filed.interrupted) await this.fileReport(files, filed)
      try {
        const updated = await TicketBoard.mutateAsync(this.workspace, board => board.updateSession(key, {
          sessionId: id, piSessionId: result?.sessionHandle, model: result?.model, status, interrupt_reason,
        }, 'session'), undefined, undefined, undefined, true)
        if (!review && !stopped) this.onSessionSettled?.(key, session(updated, id))
      } finally {
        if (review) settle(filed ?? failedReview(review.focus, unfinished, run))
      }
      if (role === 'worker' && !stopped) await rm(files.recovery, { force: true })
      if (filed && !filed.interrupted) this.onReviewReport?.(key, id)
    }
    try {
      const handle = await launching
      if (ref.status === 'queued') {
        ref = await TicketBoard.mutateAsync(this.workspace, board =>
          session(board.updateSession(key, { sessionId: id, status: 'running', model: handle.model }, 'session'), id), undefined, undefined, undefined, true)
      }
      const settlement = handle.result.then(result => finish(result), error => finish(undefined, error)).catch(error => {
        console.error('Could not finalize ticket session', error)
      }).finally(() => {
        if (this.settling.get(files.runId) === settlement) this.settling.delete(files.runId)
        if (this.outcomes.get(id) === outcome) this.outcomes.delete(id)
      })
      this.settling.set(files.runId, settlement)
      this.runtime.trackSettlement(settlement)
      return ref
    } catch (error) {
      try { await finish(undefined, error) } finally { this.outcomes.delete(id) }
      if (!signal?.aborted) throw error
      return ref
    } finally { this.launching.delete(files.runId) }
  }

  private async fileReport(files: ReturnType<TicketSessionService['files']>, outcome: ReviewerOutcome): Promise<void> {
    await mkdir(files.dir, { recursive: true })
    await persistAsync(files.dir, { 'report.json': { ...outcome.report, ...(outcome.error && { error: outcome.error }), run: outcome.run } })
  }

  /** The run a reviewer session launched in this process, for the round that asked for it. */
  reviewRun(sessionId: string): string | undefined { return this.currentRuns.get(sessionId) }

  /** True while a reviewer run of this session is in flight in this process. */
  isReviewRunning(sessionId: string): boolean { return this.outcomes.has(sessionId) }

  /** The report of a reviewer session: awaited while it runs, read back after it settled, absent before it has one. */
  reviewReport(key: string, sessionId: string): Promise<ReviewerOutcome> | undefined {
    const live = this.outcomes.get(sessionId)
    if (live) return live
    const outcome = this.readReport(key, sessionId)
    return outcome && Promise.resolve(outcome)
  }

  private readReport(key: string, sessionId: string): ReviewerOutcome | undefined {
    const path = this.files(key, sessionId).report
    if (!existsSync(path)) return
    return readReviewerOutcome(JSON.parse(readFileSync(path, 'utf8')))
  }

  /** File a concerns report for a review whose Pi run could not launch, so the ticket Bot hears of it instead of waiting forever. */
  async failReview(key: string, sessionId: string, focus: ReviewFocus, message: string): Promise<ReviewerOutcome> {
    const files = this.files(key, sessionId)
    const outcome = failedReview(focus, message, randomUUID())
    await this.fileReport(files, outcome)
    await TicketBoard.mutateAsync(this.workspace, board => {
      if (board.findView(key)?.sessions?.some(ref => ref.sessionId === sessionId && (ref.status === 'queued' || restartPending(ref)))) {
        board.updateSession(key, { sessionId, status: 'failed' }, 'session')
      }
    })
    return outcome
  }

  /** Filed reports that have not reached the ticket channel, whatever started the run: a queued review or a continued session. */
  async undeliveredReviews(key: string): Promise<{ sessionId: string; outcome: Promise<ReviewerOutcome> }[]> {
    // A ticket that is gone, or a subtask that runs with its Story, has no session of its own to read.
    const refs = await TicketBoard.read(this.workspace, board => {
      const ticket = board.findView(key)
      return ticket && !ticket.story_key ? (ticket.sessions ?? []).filter(ref => ref.kind === 'reviewer') : []
    })
    const reports: { sessionId: string; outcome: Promise<ReviewerOutcome> }[] = []
    for (const { sessionId } of refs) {
      const files = this.files(key, sessionId)
      if (await readJsonIfPresent(files.channel) === undefined) continue
      // A receipt follows its report. Read it first, so that a report filed meanwhile still counts as undelivered.
      const delivered = await readJsonIfPresent(files.delivered) as { run?: string } | undefined
      const outcome = readReviewerOutcome(await readJsonIfPresent(files.report))
      if (outcome && delivered?.run !== outcome.run) reports.push({ sessionId, outcome: Promise.resolve(outcome) })
    }
    return reports
  }

  async markReviewDelivered(key: string, sessionId: string, run: string): Promise<void> {
    const files = this.files(key, sessionId)
    await mkdir(files.dir, { recursive: true })
    await persistAsync(files.dir, { 'delivered.json': { run } })
  }

  /** Independent sessions can run in the project checkout even without a bound worktree. */
  async stopClosedSessions(ticket: TicketView): Promise<void> {
    await Promise.all((ticket.sessions ?? []).map(async ref => {
      if (ref.kind === 'planner') return
      const { runId } = this.files(ticket.key, ref.sessionId)
      const pending = this.preparing.get(runId)
      if (!pending && !this.ownsSessionRun(runId)) return
      if (pending) {
        pending.controller.abort()
        await Promise.allSettled([pending.task])
      }
      await this.runtime.cancel(runId, 'user')
      await this.settling.get(runId)
    }))
  }

  /** Stop every session this process runs as a daemon stop does, and wait until each settled its record. */
  async drain(graceMs?: number): Promise<void> {
    const runs = new Set([...this.launching.keys(), ...this.settling.keys()])
    await Promise.all([...runs].map(async runId => {
      if (graceMs !== undefined && this.runtime.pause(runId, graceMs)) return
      await this.runtime.interrupt(runId)
      await this.settling.get(runId)
    }))
  }

  /** Close an interrupted session that cannot continue by itself, so a ticket Bot waiting for its result hears of it. */
  private async abandon(key: string, ref: TicketSessionRef, detail: string) {
    const failed = await TicketBoard.mutateAsync(this.workspace, async board => {
      const ticket = board.findView(key)
      const current = ticket?.sessions?.find(item => item.sessionId === ref.sessionId)
      if (!ticket || ticket.status === 'done' || ticket.status === 'cancelled' || current?.status !== 'interrupted' ||
          current.updatedAt !== ref.updatedAt) return
      if (current.kind === 'reviewer' && current.focus) await this.fileReport(this.files(key, ref.sessionId), failedReview(current.focus, detail, randomUUID()))
      return session(board.updateSession(key, { sessionId: ref.sessionId, status: 'failed' }, 'session'), ref.sessionId)
    }, undefined, undefined, undefined, true)
    if (!failed) return
    if (failed.kind === 'reviewer') this.onReviewReport?.(key, ref.sessionId)
    else this.onSessionSettled?.(key, failed)
  }

  /** Continue a coding session the daemon stopped on the Pi session it was in, within the recovery bound. */
  private async recoverWorker(ticket: TicketView, ref: TicketSessionRef, env: string) {
    if (ref.kind !== 'worker' || ref.status !== 'interrupted' || ticket.status === 'done' || ticket.status === 'cancelled') return
    const files = this.files(ticket.key, ref.sessionId)
    // Claim the session before the first await: a concurrent tick must not resume it a second time.
    if (this.ownsSessionRun(files.runId) || this.preparing.has(files.runId) || this.recovering.has(files.runId)) return
    this.recovering.add(files.runId)
    try {
      const run = await this.runtime.runRecord(this.workspace, files.runId)
      // A live registration belongs to a daemon that is still stopping: its owner settles the run.
      if (run?.state === 'starting' || run?.state === 'running') return
      const saved = await readJsonIfPresent(files.recovery) as { generation?: string } | undefined
      const result = await readJsonIfPresent(files.result) as StopReceipt | undefined
      const { piSessionId } = ref
      // Only a stop the daemon made resumes; one a person asked for stays as it is.
      if (!piSessionId || !resumableStop(files.runId, piSessionId, result, run)) return
      // A daemon stop that cannot continue within its bound closes, so a ticket Bot waiting for the session hears of it.
      if (ticket.status !== 'in_progress' || !saved?.generation || saved.generation !== generation(ticket) ||
          (ref.restart_count ?? 0) >= MAX_SESSION_RECOVERIES) {
        return await this.abandon(ticket.key, ref, 'The interrupted session can no longer be continued on this device.')
      }
      const recovery = { generation: saved.generation, session: piSessionId, env }
      // Waiting for Pi must not hold up settlement of other sessions or the Router tick.
      void this.runtime.trackSettlement(this.launch(ticket.key, { message: 'Continue.', recovery }, ref.sessionId)).catch(error => {
        // Another owner, or a session that changed meanwhile, is left to that owner: only a session nothing will continue closes.
        const detail = error instanceof Error ? error.message : String(error)
        if (!(error instanceof TicketError && ['session_running', 'conflict', 'interrupted'].includes(error.code))) return this.abandon(ticket.key, ref, detail)
      })
    } finally {
      this.recovering.delete(files.runId)
    }
  }

  /** Continue an interrupted reviewer or Bot session through the round the ticket Bot queued for it, or its own session. */
  private async recover(key: string, ref: TicketSessionRef, envName: string): Promise<void> {
    const { sessionId } = ref
    const files = this.files(key, sessionId)
    if (this.preparing.has(files.runId) || this.ownsSessionRun(files.runId)) return
    if (ref.kind === 'reviewer' && await this.resumeQueuedReview?.(key, ref, envName)) return
    try {
      if (!ref.piSessionId) throw new TicketError('session_not_resumable', 'The interrupted session has no Pi session ID.')
      await this.start(key, { sessionId, restart: { ref, envName }, deliverReport: existsSync(files.channel),
        message: 'Continue the interrupted request in this session from where you stopped. Check the work already completed before proceeding.' })
    } catch (error) {
      // Another writer can temporarily own the worktree. A later tick can admit this run once it leaves.
      if (error instanceof TicketError && error.code === 'session_running') return
      await this.abandon(key, ref, error instanceof Error ? error.message : String(error))
    }
  }

  private async settleRunning(envName?: string): Promise<void> {
    const localEnv = envName ?? resolveEnvName(this.readConfig())
    const pendingPlanner = (ref: TicketSessionRef) => isLocalPlanner(ref, localEnv) &&
      (ref.status === 'running' || ref.status === 'queued')
    const tickets = await TicketBoard.readLatest(this.workspace, board => board.list().filter(ticket =>
      ticket.sessions?.some(ref => ref.kind === 'planner' ? pendingPlanner(ref) : ref.status === 'running' || envName !== undefined && restartPending(ref)) &&
      (envName === undefined || board.assignedTo(ticket, envName))))
    for (const ticket of tickets) {
      for (const ref of ticket.sessions ?? []) {
        if (pendingPlanner(ref)) this.planners.schedule(ticket.key, ref.sessionId)
      }
      const updates = await this.sessionUpdates(ticket)
      if (updates.length) await TicketBoard.mutateAsync(this.workspace, board => {
        const current = board.findView(ticket.key)
        if (current && (envName === undefined || board.assignedTo(current, envName))) this.settleSessions(board, current, updates)
      }, undefined, undefined, undefined, true)
      if (envName === undefined) continue
      const current = await TicketBoard.readLatest(this.workspace, board => board.findView(ticket.key))
      if (!current) continue
      for (const ref of current.sessions ?? []) {
        if (ref.kind === 'worker') await this.recoverWorker(current, ref, envName)
        else if (restartPending(ref)) await this.recover(current.key, ref, envName)
      }
    }
  }

  /** Settle every session a previous daemon left `running`, so the board shows what really happened after a restart. */
  reconcileAll(): Promise<void> { return this.settleRunning() }

  /** Only the local Router tick may restart external sessions after settling their durable results. */
  reconcileLocal(envName: string): Promise<void> { return this.settleRunning(envName) }

  /**
   * One page of the canonical event stream of a session, read exclusively via
   * `canonical-log.mts` and stitched with any unpersisted live events from `LiveTurns`.
   */
  async events(key: string, sessionId: string, cursor?: number, limit?: number,
    direction: TicketSessionEventOptions['direction'] = 'forward', view: TicketSessionEventOptions['view'] = 'raw') {
    const ticket = await TicketBoard.read(this.workspace, board => board.view(key))
    assertSessionTarget(ticket)
    const ref = this.ref(ticket, sessionId)
    const source = await this.transcriptSource(ticket, ref)
    const transcript = view === 'transcript'
    const pageSize = limit ?? (transcript ? 120 : 100)
    const logOptions = {
      paths: source.paths,
      ...(source.sessionRootDir ? { sessionRootDir: source.sessionRootDir } : {}),
      ...(source.legacyDir ? { legacyPiDir: source.legacyDir } : {}),
      ...(source.resultFiles.length ? { resultFiles: source.resultFiles } : {}),
      livePath: source.livePath,
    }
    const live = direction === 'backward' && cursor !== undefined ? undefined : source.live

    // Historical legacy `events.jsonl` files that exist on disk with zero canonical `AgentEvent` records
    // fall back read-only through `canonical-log.mts` so historical transcripts and Web UI inspection keep working.
    const hasExistingCanonicalPath = (await Promise.all(source.paths.map(path => sessionFileExists(path)))).some(Boolean)
    if (hasExistingCanonicalPath && !(await hasCanonicalEvents(logOptions))) {
      return this.readLegacyEventLog(logOptions, cursor, pageSize, direction, transcript, live)
    }

    if (!transcript) {
      const page = await readCanonicalEvents({ ...logOptions, cursor, limit: pageSize, direction })
      const rawEntries: TranscriptEntry[] = page.events.map((event, index) => ({
        offset: page.offsets[index]!,
        event: event as unknown as Record<string, unknown>,
      }))
      if (live && ((direction === 'forward' && !page.hasMore) || (direction === 'backward' && cursor === undefined))) {
        let lastStored = page.events.at(-1)
        if (!lastStored && (cursor ?? 0) > 0) {
          const prev = await readCanonicalEvents({ ...logOptions, direction: 'backward', cursor, limit: 1 })
          lastStored = prev.events.at(-1)
        }
        const unpersisted = this.live.unpersistedEvents(live, lastStored)
        unpersisted.forEach((event, index) => {
          rawEntries.push({
            offset: page.nextCursor + index,
            event: { ...(event as unknown as Record<string, unknown>), provisional: true },
          })
        })
      }
      const trimmed = direction === 'backward' ? rawEntries.slice(-pageSize) : rawEntries.slice(0, pageSize)
      const startCursor = trimmed[0]?.offset ?? page.startCursor
      return eventPage(trimmed, page.nextCursor, page.atStart ? 0 : startCursor, page.atStart, page.hasMore)
    }

    const batchSize = Math.max(pageSize * 4, 256)
    if (direction === 'forward') {
      const start = cursor ?? 0
      const collected: IndexedCanonicalEvent[] = []
      let prefix: IndexedCanonicalEvent[] | undefined
      let scanCursor = start
      let atStart = start === 0
      let hasMoreFromDisk = false
      let firstBatch = true

      const ensureForwardPrefix = async () => {
        if (prefix !== undefined || start <= 0 || collected.length === 0) return
        const firstType = collected[0]!.event.type
        prefix = firstType === 'run.started' || firstType === 'turn.started'
          ? []
          : await readCanonicalTurnPrefix(logOptions, start)
      }

      const projectForward = (liveOpen: boolean) => {
        const items = prefix?.length ? [...prefix, ...collected] : collected
        const raw = projectCanonicalEvents(items, liveOpen)
        return start > 0 ? raw.filter(entry => entry.offset >= start) : raw
      }

      for (;;) {
        const batch = await readCanonicalEvents({ ...logOptions, direction: 'forward', cursor: scanCursor, limit: batchSize })
        if (firstBatch) {
          atStart = batch.atStart
          firstBatch = false
        }
        for (let i = 0; i < batch.events.length; i++) {
          collected.push({ offset: batch.offsets[i]!, event: batch.events[i]! })
        }
        await ensureForwardPrefix()
        scanCursor = batch.nextCursor
        hasMoreFromDisk = batch.hasMore
        if (!hasMoreFromDisk) break
        const projected = applyTranscriptProjection(projectForward(false))
        const lastRaw = collected.at(-1)?.event
        if (projected.entries.length >= pageSize && (!lastRaw || !isDeltaEvent(lastRaw))) break
        if (projected.omitted !== undefined) break
      }

      if (!hasMoreFromDisk && live) {
        let lastStored = collected.at(-1)?.event
        if (!lastStored && start > 0) {
          const prev = await readCanonicalEvents({ ...logOptions, direction: 'backward', cursor: start, limit: 1 })
          lastStored = prev.events.at(-1)
        }
        const unpersisted = this.live.unpersistedEvents(live, lastStored)
        unpersisted.forEach((event, index) => {
          collected.push({ offset: scanCursor + index, event, provisional: true })
        })
        await ensureForwardPrefix()
      }

      const projected = applyTranscriptProjection(projectForward(Boolean(live && !hasMoreFromDisk)))
      let entries = projected.entries
      let nextCursor = scanCursor
      let hasMore = hasMoreFromDisk
      if (entries.length > pageSize) {
        nextCursor = Math.min(nextCursor, entries[pageSize]!.offset)
        entries = entries.slice(0, pageSize)
        hasMore = true
      }
      const firstProvisional = entries.find(entry => entry.event.provisional === true)
      if (firstProvisional) nextCursor = Math.min(nextCursor, firstProvisional.offset)
      else if (projected.omitted !== undefined) {
        nextCursor = Math.min(nextCursor, projected.omitted)
        hasMore = true
      }
      const startCursor = entries[0]?.offset ?? start
      return eventPage(entries, nextCursor, startCursor, atStart, hasMore)
    }

    // Backward transcript pagination: collect batches backward until we have a full page aligned on a non-delta boundary.
    const collected: IndexedCanonicalEvent[] = []
    let scanCursor = cursor
    let diskEndCursor = cursor ?? 0
    let reachedStart = false
    let firstBatch = true

    for (;;) {
      const batch = await readCanonicalEvents({ ...logOptions, direction: 'backward', cursor: scanCursor, limit: batchSize })
      if (firstBatch) {
        diskEndCursor = batch.nextCursor
        firstBatch = false
      }
      if (batch.events.length > 0) {
        const prefixed: IndexedCanonicalEvent[] = batch.events.map((event, index) => ({
          offset: batch.offsets[index]!,
          event,
        }))
        collected.unshift(...prefixed)
      }
      reachedStart = batch.atStart
      scanCursor = batch.startCursor
      if (reachedStart || batch.events.length === 0) break
      const projected = applyTranscriptProjection(projectCanonicalEvents(collected, Boolean(live)))
      const firstRaw = collected[0]?.event
      if ((projected.entries.length >= pageSize || projected.omitted !== undefined) && (!firstRaw || !isDeltaEvent(firstRaw))) break
    }

    if (live) {
      const lastStored = collected.at(-1)?.event
      const unpersisted = this.live.unpersistedEvents(live, lastStored)
      unpersisted.forEach((event, index) => {
        collected.push({ offset: diskEndCursor + index, event, provisional: true })
      })
    }

    const prefix = !reachedStart && collected.length > 0 &&
      collected[0]!.event.type !== 'run.started' && collected[0]!.event.type !== 'turn.started' &&
      scanCursor !== undefined
      ? await readCanonicalTurnPrefix(logOptions, scanCursor)
      : []
    const suffix: IndexedCanonicalEvent[] = []
    if (cursor !== undefined && collected.length > 0 && isDeltaEvent(collected.at(-1)!.event)) {
      const next = await readCanonicalEvents({ ...logOptions, direction: 'forward', cursor, limit: 1 })
      if (next.events[0]?.type === 'turn.finished') {
        suffix.push({ offset: next.offsets[0]!, event: next.events[0]! })
      }
    }
    const minOffset = collected[0]?.offset ?? 0
    const allProjected = projectCanonicalEvents([...prefix, ...collected, ...suffix], Boolean(live))
      .filter(entry => entry.offset >= minOffset && (cursor === undefined || entry.offset < cursor))
    const projection = new TranscriptProjection(true, cursor === undefined)
    let truncated = false
    for (let i = allProjected.length - 1; i >= 0; i--) {
      const entry = allProjected[i]!
      projection.add(entry.offset, entry.event)
      if (projection.overBudget || projection.length >= pageSize) {
        if (i > 0) truncated = true
        break
      }
    }
    const { entries, omitted } = projection.page()
    const atStart = reachedStart && !truncated && omitted === undefined
    const startCursor = atStart ? 0 : Math.min(diskEndCursor, entries[0]?.offset ?? 0)
    return eventPage(entries, diskEndCursor, startCursor, atStart)
  }

  /** Read-only pagination over historical legacy `events.jsonl` records delegated through `canonical-log.mts`. */
  private async readLegacyEventLog(
    logOptions: { paths: string[]; livePath?: string },
    cursor: number | undefined,
    pageSize: number,
    direction: 'forward' | 'backward',
    transcript: boolean,
    live: string | undefined,
  ): Promise<TicketSessionEventPage> {
    if (!transcript) {
      const page = await readLegacyEventLogPage({ ...logOptions, cursor, limit: pageSize, direction })
      const entries: TranscriptEntry[] = page.records.map((event, index) => ({ offset: page.offsets[index]!, event }))
      if (live && ((direction === 'forward' && !page.hasMore) || (direction === 'backward' && cursor === undefined))) {
        this.live.tail(live).forEach((event, index) => {
          entries.push({ offset: page.nextCursor + index, event })
        })
      }
      const trimmed = direction === 'backward' ? entries.slice(-pageSize) : entries.slice(0, pageSize)
      const startCursor = page.atStart ? 0 : (trimmed[0]?.offset ?? page.startCursor)
      return eventPage(trimmed, page.nextCursor, startCursor, page.atStart, page.hasMore)
    }

    const batchSize = Math.max(pageSize * 4, 256)
    if (direction === 'forward') {
      const start = cursor ?? 0
      const projection = new TranscriptProjection(false)
      let scanCursor = start
      let atStart = start === 0
      let hasMore = false
      let drained = true
      let firstBatch = true
      for (;;) {
        const batch = await readLegacyEventLogPage({ ...logOptions, direction: 'forward', cursor: scanCursor, limit: batchSize })
        if (firstBatch) { atStart = batch.atStart; firstBatch = false }
        for (let i = 0; i < batch.records.length; i++) {
          const offset = batch.offsets[i]!
          projection.add(offset, batch.records[i]!)
          if (!projection.hasProvisional && (projection.overBudget || projection.length >= pageSize)) {
            hasMore = true
            drained = false
            scanCursor = i + 1 < batch.offsets.length ? batch.offsets[i + 1]! : batch.nextCursor
            break
          }
        }
        if (!drained) break
        scanCursor = batch.nextCursor
        if (!batch.hasMore) break
      }
      if (drained && live) {
        this.live.tail(live).forEach((event, index) => {
          projection.add(scanCursor + index, event)
        })
      }
      const { entries, omitted } = projection.page()
      const firstProvisional = entries.find(entry => entry.event.provisional === true)?.offset
      const nextCursor = Math.min(scanCursor, firstProvisional ?? omitted ?? scanCursor)
      const startCursor = entries[0]?.offset ?? start
      return eventPage(entries, nextCursor, startCursor, atStart, hasMore || omitted !== undefined)
    }

    const projection = new TranscriptProjection(true, cursor === undefined)
    let scanCursor = cursor
    let diskEndCursor = cursor ?? 0
    let reachedStart = false
    let firstBatch = true
    let alignment = 0
    let stoppedAt: number | undefined

    if (live) {
      const init = await readLegacyEventLogPage({ ...logOptions, direction: 'backward', cursor, limit: 1 })
      diskEndCursor = init.nextCursor
      const tail = this.live.tail(live)
      for (let i = tail.length - 1; i >= 0; i--) {
        projection.add(diskEndCursor + i, tail[i]!)
      }
    }

    for (;;) {
      const batch = await readLegacyEventLogPage({ ...logOptions, direction: 'backward', cursor: scanCursor, limit: batchSize })
      if (firstBatch) { diskEndCursor = batch.nextCursor; firstBatch = false }
      for (let i = batch.records.length - 1; i >= 0; i--) {
        const offset = batch.offsets[i]!
        const event = batch.records[i]!
        projection.add(offset, event)
        if (projection.overBudget || (projection.length >= pageSize && (projection.atBoundary || alignment++ >= 64))) {
          stoppedAt = offset
          break
        }
      }
      if (stoppedAt !== undefined) break
      reachedStart = batch.atStart
      scanCursor = batch.startCursor
      if (reachedStart || batch.records.length === 0) break
    }

    const { entries, omitted } = projection.page()
    const atStart = reachedStart && stoppedAt === undefined && omitted === undefined
    const startCursor = atStart ? 0 : Math.min(diskEndCursor, omitted === undefined ? (stoppedAt ?? entries[0]?.offset ?? 0) : (entries[0]?.offset ?? 0))
    return eventPage(entries, diskEndCursor, startCursor, atStart)
  }

  async interrupt(key: string, sessionId: string): Promise<TicketSessionRef> {
    const ticket = await TicketBoard.readLatest(this.workspace, board => board.view(key))
    assertSessionTarget(ticket)
    const ref = this.ref(ticket, sessionId)
    const files = this.files(ticket.key, ref.sessionId)
    if (ref.kind === 'planner') return this.planners.interrupt(ticket.key, ref)
    // A Router Worker runs under its first run ID or under a continuation of it; another session runs under its own.
    const own = await this.launching.get(files.runId) ?? this.runtime.get(files.runId)
    const handle = own ?? (await this.workerRuns(ticket.key, ref)).map(run => this.runtime.get(run.runId)).find((handle): handle is AgentRunHandle => !!handle)
    if (!handle) throw new TicketError('session_not_running', 'This session has no active run.')
    if (ref.kind === 'worker') await persistFile(files.recovery, { cancelled: true })
    await this.runtime.cancel(handle.runId, 'user')
    const result = await handle.result
    if (own) await this.settling.get(files.runId)
    if (!own && result.cancelled) {
      return TicketBoard.mutateAsync(this.workspace, board => session(board.updateSession(key, {
        sessionId: ref.sessionId, model: result.model, piSessionId: result.sessionHandle, status: 'interrupted',
      }, 'session'), ref.sessionId))
    }
    const latest = await TicketBoard.readLatest(this.workspace, board => board.view(key))
    const current = session(latest, ref.sessionId)
    const update = await this.stoppedSession(ticket.key, current)
    return update ? TicketBoard.mutateAsync(this.workspace, board =>
      session(this.settleSessions(board, board.view(key), [{ ref: current, update }]), ref.sessionId)) : current
  }
}
