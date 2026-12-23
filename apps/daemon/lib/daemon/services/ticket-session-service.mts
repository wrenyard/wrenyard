import { PlannerSessions } from './planner-session.mts'
import { reviewIntentHash } from '../../core/ticket/intent-tree.mts'
import { canPlanTicket } from '@wrenyard/protocol/common'
import type { TicketSessionSummary } from '@wrenyard/protocol/workspace'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises'
import { ifSessionFile, replaceSessionFile, sessionFileExists, sessionFileLines } from '../execution/session-io.mts'
import { join, resolve } from 'node:path'
import { resolveWrenyardStateRoot, workspaceHash } from '@wrenyard/paths'
import { findModelSlot, resolveRoleModel } from '../../config/endpoint.mts'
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
import { writeManagedBashExtension } from '../../core/resources/managed-bash/extension.mts'
import { assertTicketStarted, heldWorktree, normalizeKey, TicketBoard } from '../../core/ticket/store.mts'
import { ticketThreadBrief } from '../../core/ticket/thread-brief.mts'
import { persistAsync, persistFile, readJsonIfPresent } from '../../core/ticket/persistence.mts'
import { resolveWorkspaceSpecPath } from '../../core/workspace/doc-paths.mts'
import { assertSessionTarget, logicalSessionId, routerSessionAttempt, ticketSessionRounds, TicketError, type ExternalSessionRole, type TicketSessionOrigin, type TicketSessionRef, type TicketSessionStatus, type TicketView } from '../../core/ticket/types.mts'
import type { TicketSessionEventOptions, TicketSessionEventPage } from '../../protocol/methods/ticket-session.mts'
import { TranscriptProjection, type TranscriptEntry } from './ticket-transcript-projection.mts'
import { PiRuntimeError, type PiLaunchSpec, type PiRuntimeHandle, type PiRuntimeService } from '../execution/pi-runtime-service.mts'
import { assistantText, piSessionMessages } from '../execution/pi-answer.mts'
import { LiveTurns, messageKey, messageTimestamp, type StoredTail } from '../execution/live-turn.mts'
import { parsePiEntry, piEntryEvent, piSessionFiles, readResult, workerRunSessionFiles } from '../execution/pi-session-transcript.mts'
import { DEFAULT_REVIEWER_MAX_TOOL_CALLS } from '../execution/reviewer-budget.mts'
import { ownerAlive } from '../execution/run-registry.mts'
import { workspaceSkills } from '../../core/workspace/skills.mts'
import { failedReview, isReviewFocus, parseReviewerReport, readReviewerOutcome, reviewerPrompt, reviewerSystemPrompt, reviewerTimeoutError,
  type ReviewFocus, type ReviewerOutcome } from '../execution/ticket-reviewer.mts'
import { endedSessionElapsedMs, SessionToolCalls } from './ticket-session-summary.mts'

export function sessionRole(ref: Pick<TicketSessionRef, 'kind'>): ExternalSessionRole | 'planner' {
  if (ref.kind === 'reviewer' || ref.kind === 'planner') return ref.kind
  return ref.kind === 'manual' ? 'manual' : 'worker'
}

type Recovery = { generation: string; env: string; session: string }
type StopReceipt = { cancel_reason?: string; pi_session_id?: string; run_id?: string }

export function resumableStop(runId: string, session: string, result?: StopReceipt, registration?: { state: string; session: { id?: string } }) {
  if (registration?.state === 'starting' || registration?.state === 'running') return false
  if (!result) return registration?.state === 'interrupted' && registration.session.id === session
  return result.run_id === runId && result.pi_session_id === session && ['shutdown', 'pause'].includes(result.cancel_reason ?? '')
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

interface PiRunOutcome {
  readonly exitCode: number
  readonly timedOut: boolean
  readonly cancelled: boolean
  readonly cancelReason?: string
  readonly error?: string
  readonly piSessionId?: string
  readonly model: string
}

function session(ticket: TicketView, id: string): TicketSessionRef {
  // A continuation ID names the session it continues.
  const sessionId = logicalSessionId(id)
  const ref = ticket.sessions?.find(entry => logicalSessionId(entry.sessionId) === sessionId)
  if (!ref) throw new TicketError('session_not_found', `${ticket.key} has no session ${id}.`)
  return ref
}

const ROUTER_SESSION = /^router-([0-9a-f]{8})-([1-9]\d*)$/

/** A run of a Router Worker session and the files the runtime keeps for it: its result, and the event copy runs kept before transcripts read the session pi stores. */
interface WorkerRun { readonly runId: string; readonly eventsLog: string; readonly resultFile: string }

/** The files a session transcript reads, and the run of this process whose live turn follows them. */
interface TranscriptSource { readonly kind: 'native' | 'legacy'; readonly paths: string[]; readonly live?: string }

function objectField(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** A recorded time that names one, as the ISO string it was written as. */
function asTime(value: unknown): string | undefined {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined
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

function parseLine(line: string): Record<string, unknown> | undefined {
  // Raw worker stdout can also contain non-protocol diagnostics.
  let record: unknown
  try { record = JSON.parse(line) } catch { return }
  if (record && typeof record === 'object' && !Array.isArray(record)) return record as Record<string, unknown>
}

/** The event one line of a transcript file reads as; undefined leaves the line out of the transcript. */
type Decode = (line: string) => Record<string, unknown> | undefined

/** Where the complete lines of a file end: a line still being written stays behind the cursor until its newline arrives. */
async function completeLength(path: string, size: number): Promise<number> {
  for await (const line of backwardLines(path, size)) return line.terminated ? size : line.offset
  return size
}

/** Deduplicate the live turn against the same file prefix the page will read. */
async function storedTail(path: string, size: number): Promise<StoredTail | undefined> {
  let stored: StoredTail | undefined
  let resultsOnly = true
  for await (const line of backwardLines(path, size)) {
    if (!line.terminated) continue
    const entry = parsePiEntry(line.data.toString('utf8'))
    if (entry?.type !== 'message') continue
    // The stamp of a stored message tells where the stored ones end; one without a stamp tells nothing.
    const message = objectField(entry.message)
    if (!message) break
    const timestamp = messageTimestamp(message)
    if (timestamp === undefined) break
    // Parallel results need not be written in timestamp order. Compare their IDs back to the declaring reply.
    if (stored && stored.timestamp !== timestamp && !resultsOnly) break
    stored ??= { timestamp, keys: new Set() }
    stored.timestamp = timestamp
    stored.keys.add(messageKey(message))
    if (message.role !== 'toolResult') resultsOnly = false
  }
  return stored
}

function eventPage(entries: TranscriptEntry[], nextCursor: number, startCursor: number): TicketSessionEventPage {
  return { events: entries.map(entry => entry.event), offsets: entries.map(entry => entry.offset), nextCursor, startCursor, atStart: startCursor === 0 }
}

/** Resume at a byte boundary. A partial live record stays behind the cursor. */
async function* forwardLines(paths: string[], cursor: number, livePath?: string, liveSize?: number) {
  let base = 0
  for (const path of paths) {
    // Stat and read the same inode: a fallback can rename a live worker log.
    const file = await ifSessionFile(() => open(path, 'r'))
    if (!file) continue
    try {
      const size = path === livePath && liveSize !== undefined ? liveSize : (await file.stat()).size
      for await (const { data, offset, end, terminated } of sessionFileLines(file, Math.max(0, cursor - base), size)) {
        if (!terminated && path === livePath) return
        yield { line: data.toString('utf8'), offset: base + offset, end: base + end }
      }
      base += size
    } finally { await file.close() }
  }
}

/**
 * One page forward from a byte cursor. A page that reaches the end of the stream carries the live turn of the
 * running session behind it, at offsets of its own past the last complete line of the files.
 */
async function readPage(paths: string[], cursor: number, limit: number, transcript: boolean, livePath: string | undefined,
  decode: Decode, tail: Record<string, unknown>[], liveSize?: number): Promise<TicketSessionEventPage> {
  const projection = transcript ? new TranscriptProjection(false) : undefined
  const raw: TranscriptEntry[] = []
  let nextCursor = cursor
  let hasMore = false
  let drained = true
  for await (const { line, offset, end } of forwardLines(paths, cursor, livePath, liveSize)) {
    nextCursor = end
    const event = decode(line)
    if (!event) continue
    if (!projection) {
      raw.push({ offset, event })
      if (raw.length === limit) { drained = false; break }
    } else {
      projection.add(offset, event)
      if (!projection.hasProvisional && (projection.overBudget || projection.length >= limit)) {
        hasMore = true
        drained = false
        break
      }
    }
  }
  // The live turn follows the last complete line read, so a page ending before it leaves the turn to the next one.
  if (drained) tail.forEach((event, index) => {
    const offset = nextCursor + index
    if (projection) projection.add(offset, event)
    else raw.push({ offset, event })
  })
  const { entries, omitted } = projection?.page() ?? { entries: raw }
  // Synthetic tail offsets are not file positions, even when projection removed the first snapshot.
  if (projection) nextCursor = Math.min(nextCursor, entries.find(entry => entry.event.provisional === true)?.offset ?? omitted ?? nextCursor)
  const page = eventPage(entries, nextCursor, entries[0]?.offset ?? cursor)
  return hasMore ? { ...page, hasMore } : page
}

/** Read each block once and assemble a line only when both boundaries are known. */
async function* backwardLines(path: string, end: number) {
  const file = await ifSessionFile(() => open(path, 'r'))
  if (!file) return
  try {
    const chunks: Buffer[] = []
    let terminated = false
    let right = end
    for (let position = end; position > 0;) {
      const length = Math.min(position, 64 * 1024)
      position -= length
      const buffer = Buffer.allocUnsafe(length)
      let filled = 0
      while (filled < length) {
        const { bytesRead } = await file.read(buffer, filled, length - filled, position + filled)
        if (!bytesRead) throw new Error('Ticket session log changed while reading')
        filled += bytesRead
      }
      let high = length
      while (high > 0) {
        const newline = buffer.lastIndexOf(0x0a, high - 1)
        if (newline < 0) {
          chunks.push(buffer.subarray(0, high))
          break
        }
        const offset = position + newline + 1
        if (offset < right) {
          chunks.push(buffer.subarray(newline + 1, high))
          yield { offset, terminated, data: Buffer.concat(chunks.reverse()) }
          chunks.length = 0
        }
        right = offset
        terminated = true
        high = newline
      }
    }
    if (right > 0) yield { offset: 0, terminated, data: Buffer.concat(chunks.reverse()) }
  } finally { await file.close() }
}

/** One page backward from a byte cursor, or from the end of the stream, which carries the live turn of the session. */
async function readBackward(paths: string[], end: number | undefined, limit: number, transcript: boolean, livePath: string | undefined,
  decode: Decode, tail: Record<string, unknown>[] = [], liveSize?: number): Promise<TicketSessionEventPage> {
  let total = 0
  const files: { path: string; size: number; base: number }[] = []
  for (const path of paths) {
    const size = path === livePath && liveSize !== undefined ? liveSize : (await ifSessionFile(() => stat(path)))?.size ?? 0
    files.push({ path, size, base: total })
    total += size
  }
  const projection = transcript ? new TranscriptProjection(true, end === undefined) : undefined
  const raw: TranscriptEntry[] = []
  const last = files.at(-1)
  // A line pi is still writing stays behind the cursor, and so does the live turn behind it.
  const complete = last && last.path === livePath && last.size ? last.base + await completeLength(last.path, last.size) : total
  let right = Math.min(end ?? complete, complete)
  let alignment = 0
  // The page is full once this returns; a cursor names the line the next older page resumes before.
  const visit = (offset: number, event: Record<string, unknown> | undefined): TicketSessionEventPage | undefined => {
    if (!projection) {
      if (!event) return undefined
      raw.push({ offset, event })
      return raw.length === limit ? eventPage(raw.reverse(), right, offset) : undefined
    }
    if (event) projection.add(offset, event)
    if (projection.overBudget || (projection.length >= limit && ((event && projection.atBoundary) || alignment++ >= 64))) {
      const { entries, omitted } = projection.page()
      return eventPage(entries, right, Math.min(complete, omitted === undefined ? offset : entries[0].offset))
    }
    return undefined
  }
  // The live turn follows every stored line, newest last like the lines themselves.
  for (let index = tail.length - 1; index >= 0; index--) {
    const page = visit(complete + index, tail[index])
    if (page) return page
  }
  for (const { path, base, size } of files.reverse()) {
    const boundary = Math.min(size, right - base)
    if (boundary <= 0) continue
    for await (const line of backwardLines(path, boundary)) {
      const offset = base + line.offset
      if (!line.terminated && (path === livePath || boundary < size)) {
        right = offset
        continue
      }
      const page = visit(offset, decode(line.data.toString('utf8')))
      if (page) return page
    }
  }
  return eventPage(projection?.page().entries ?? raw.reverse(), right, 0)
}

/**
 * Every external Pi session of a ticket: coding Workers, read-only reviewers and
 * working sessions, each created, resumed, listed, read and interrupted through
 * the same methods and the same on-disk session directory.
 */
export class TicketSessionService {
  private readonly root: string
  readonly planners: PlannerSessions
  private readonly preparing = new Set<string>()
  private readonly launching = new Map<string, Promise<PiRuntimeHandle>>()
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
  /** The turn each running pi is in the middle of, which a transcript reads behind the messages pi stored. */
  private readonly live = new LiveTurns()
  private readonly toolCalls: SessionToolCalls

  constructor(private readonly workspace: string, private readonly projects: ProjectManager,
    private readonly runtime: PiRuntimeService, private readonly readConfig: () => Pick<WrenyardServiceConfig, 'models' | 'router' | 'envName'>) {
    const stateRoot = resolveWrenyardStateRoot()
    const workspaceId = workspaceHash(workspace)
    this.root = join(stateRoot, 'ticket-sessions', workspaceId)
    this.toolCalls = new SessionToolCalls(stateRoot, workspaceId)
    this.planners = new PlannerSessions(workspace, projects, runtime, (key, id) => this.files(key, id), () => resolveEnvName(readConfig()))
    this.runtime.subscribe(event => this.live.observe(event))
  }

  private ref(ticket: TicketView, sessionId: string): TicketSessionRef { return session(ticket, sessionId) }

  /**
   * The runs of a Router Worker session, oldest first: its first run and each continuation that left a result or is
   * still registered. A resumed run joins the chain as soon as it starts, whatever it has written so far.
   */
  private async workerRuns(ticket: TicketView, ref: TicketSessionRef): Promise<WorkerRun[]> {
    const sessionId = logicalSessionId(ref.sessionId)
    const match = (ref.kind === 'router-worker' || ref.kind === 'story-bot') ? ROUTER_SESSION.exec(sessionId) : null
    if (!match) return []
    const [, todoId, number] = match
    const run = (resume?: number): WorkerRun => ({
      runId: resume ? `${sessionId}-r${resume}` : sessionId,
      eventsLog: workerEventsCopy(ticket.key, todoId, Number(number), resume), resultFile: workerFiles(ticket.key, todoId, Number(number), resume).result_file,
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

  /** The worktree a Router Worker of this ticket ran in, as far as its todo record survived. */
  private workerWorktree(todoId: string): string | undefined {
    try { return new RouterStateStore(this.workspace).readTodo(todoId).worktree_path ?? undefined } catch { return undefined }
  }

  /**
   * The session files pi wrote for one run of a Router Worker, found through its result, the run registry or the
   * session id of an older run. A run this process is executing is on its way to a file, which pi creates with the
   * first message; a run pi stored no session for has none.
   */
  private async runSessionFiles(run: WorkerRun): Promise<string[] | undefined> {
    return workerRunSessionFiles(run, await this.runtime.runRecord(this.workspace, run.runId), this.workerWorktree(routerSessionAttempt(run.runId)!.todoId),
      this.runtime.has(run.runId))
  }

  /**
   * Where the transcript of a session reads from: the session files pi wrote for each of its runs, or, for a session
   * pi stored for none of them, the event copies the runtime kept. The two never mix: a transcript has one address space.
   */
  private async transcriptSource(ticket: TicketView, ref: TicketSessionRef): Promise<TranscriptSource> {
    const files = this.files(ticket.key, ref.sessionId)
    if (ref.kind !== 'router-worker' && ref.kind !== 'story-bot') {
      // Every run of an external session stores into the session's own directory.
      const paths = await piSessionFiles(files.piDir)
      return paths.length || this.runtime.has(files.runId) ? { kind: 'native', paths, live: files.runId } : { kind: 'legacy', paths: [files.events] }
    }
    const runs = await this.workerRuns(ticket, ref)
    const paths: string[] = []
    for (const run of runs) {
      const stored = await this.runSessionFiles(run)
      // The addresses of a transcript come from one kind of file: a session pi stored for no run reads its copies alone.
      if (!stored) return { kind: 'legacy', paths: [...await this.workerLogs(ticket, runs), files.events] }
      for (const path of stored) if (path !== paths.at(-1)) paths.push(path)
    }
    // A follow-up a person sends to the session runs under the session's own directory, after the runs of the Router.
    paths.push(...await piSessionFiles(files.piDir))
    const live = runs.findLast(run => this.runtime.has(run.runId))?.runId ?? (this.runtime.has(files.runId) ? files.runId : undefined)
    return { kind: 'native', paths, live }
  }

  private files(key: string, sessionId: string) {
    // Imported session IDs are opaque strings, never filesystem components.
    const id = createHash('sha256').update(JSON.stringify([this.root, key, sessionId])).digest('hex')
    const dir = join(this.root, key, id)
    return { dir, recovery: join(dir, 'recovery.json'), runId: `ticket-${id}`, piDir: join(dir, 'pi'), events: join(dir, 'events.jsonl'), result: join(dir, 'result.json'),
      facts: join(dir, 'facts.json'), report: join(dir, 'report.json'), delivered: join(dir, 'delivered.json'), channel: join(dir, 'channel.json') }
  }

  /** The session timeout every coding Worker and reviewer session shares. */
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
    return { sessionId: ref.sessionId, status, model: result?.model, piSessionId: result?.pi_session_id ?? run?.session.id,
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

  /** Read native records outside the board snapshot and keep the board's session order. */
  async listSummary(inputKey: string): Promise<TicketSessionSummary[]> {
    const { key, refs } = await this.snapshot(inputKey)
    const rounds = new Map(ticketSessionRounds(refs).map(({ session, round }) => [session, round]))
    return Promise.all(refs.map(async ref => {
      const { piDir } = this.files(key, ref.sessionId)
      const toolCalls = await this.toolCalls.count(key, ref, piDir).catch(() => undefined)
      if (toolCalls === undefined) return ref
      const round = rounds.get(ref)
      const elapsedMs = endedSessionElapsedMs(ref)
      return { ...ref, ...(round && { round }), toolCalls, ...(elapsedMs !== undefined && { elapsedMs }) }
    }))
  }

  /** Older attempts kept one ref for the whole transcript and recorded continuation IDs only in its run files. */
  async listForDiscussion(ticket: TicketView): Promise<TicketSessionRef[]> {
    const refs: TicketSessionRef[] = []
    // Discussion reads use the same committed snapshot and leave session settlement to the writer.
    for (const ref of ticket.sessions ?? []) {
      if (ref.kind !== 'router-worker' || ref.origin) { refs.push(ref); continue }
      const registered = new Set([ref.sessionId, ...ref.continuations?.map(run => run.runId) ?? []])
      const runs = await this.workerRuns(ticket, ref)
      const historical = []
      for (let index = 1; index < runs.length; index++) {
        const { runId } = runs[index]
        if (registered.has(runId)) continue
        const createdAt = await this.workerRunStartedAt(runs, index)
        if (createdAt) historical.push({ runId, createdAt })
      }
      refs.push(historical.length ? { ...ref, continuations: [...ref.continuations ?? [], ...historical] } : ref)
    }
    return refs
  }

  /**
   * When a run of a Router Worker session started: as its result says, else its registry record, else the first
   * message pi stored for it once the runs before it were over. A run that left none of these stays undated.
   */
  private async workerRunStartedAt(runs: WorkerRun[], index: number): Promise<string | undefined> {
    const run = runs[index]
    const recorded = asTime((await readResult(run.resultFile))?.started_at) ?? asTime((await this.runtime.runRecord(this.workspace, run.runId))?.started_at)
    if (recorded) return recorded
    const files = await this.runSessionFiles(run)
    if (!files) return undefined
    // The earlier runs of the chain share the session file: the messages of this run begin after the last of them
    // was over, or at the least after it began where its end is not on record.
    let since: number | undefined
    for (const earlier of runs.slice(0, index)) {
      const over = await this.workerRunOverAt(earlier)
      if (over !== undefined) since = Math.max(since ?? over, over)
    }
    for (const path of files) {
      for await (const message of piSessionMessages(path)) {
        if (message.timestamp !== undefined && (since === undefined || message.timestamp > since)) return new Date(message.timestamp).toISOString()
      }
    }
    return undefined
  }

  /** When a run was over, as its result says; else when it began, as its result or its registry record says. */
  private async workerRunOverAt(run: WorkerRun): Promise<number | undefined> {
    const result = await readResult(run.resultFile)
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
      const model = findModelSlot(this.readConfig(), 'reviewer')?.primary.model ?? previous?.model
      await persistRequest()
      // A missing model is reported by the dispatcher as a launch failure.
      if (!model || !review) return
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
    const worker = role === 'worker' || role === 'router-worker' || role === 'story-bot'
    if (ticket.type === 'story' && previous?.kind === 'story-bot' && !reviewer) throw new TicketError('router_managed', 'The router resumes Story orchestration.')
    if (!reviewer) {
      // Every non-reviewer session holds the write tools of one worktree. A second writer would race the first one's
      // files and git index, so each worktree admits one writer at a time whatever the ticket type.
      const writers = (ticket.sessions ?? []).filter(ref => ref.sessionId !== id && ref.kind !== 'reviewer' && ref.kind !== 'planner' && ref.status === 'running')
      if (writers.some(ref => ref.kind === 'router-worker')) {
        throw new TicketError('session_running', 'The Router’s main Worker is running in this worktree. Wait for it to finish, or continue it with pi_session op "resume" without a sessionId to stay within the Router round budget and gates.')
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
      const focus = input.focus ?? previous?.focus
      if (!isReviewFocus(focus)) throw new TicketError('invalid_argument', 'A reviewer session requires a review focus: code, alignment or evidence.')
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
    this.preparing.add(runId)
    try {
      return await this.prepareAndLaunch(key, id, input, existingId)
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
      const session = { dir: files.piDir, id: input.recovery.session }
      try {
        const repaired = await this.runtime.repairSession(this.workspace, files.runId, this.workspace, session)
        if (repaired?.sessionId !== session.id) throw new TicketError('session_not_resumable', 'The interrupted conversation could not be verified.')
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
    const hasPiDir = !saved || await sessionFileExists(this.files(prepared.key, id).piDir)
    input.signal?.throwIfAborted()
    let admission: string | undefined
    const lock = preparedAdmission.worker && project && worktreePath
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
      if (lock && worktreePath && prepared.delivery_target) {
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
        let spec: PiLaunchSpec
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
          const reviewerMaxToolCalls = this.readConfig().router?.reviewerMaxToolCalls ?? DEFAULT_REVIEWER_MAX_TOOL_CALLS
          spec = { runId: files.runId, priority: ticket.priority, workspace: this.workspace, owner: { kind: 'reviewer', ref: ticket.key }, role: 'reviewer', readOnly: true, cwd,
            timeoutMs: this.timeoutMs, systemPrompt: reviewerSystemPrompt(reviewerMaxToolCalls), prompt: reviewerPrompt(focus, question, factPackPath),
            instructions: skills,
            env: { WRENYARD_SCOPE: 'ticket', WRENYARD_TICKET_KEY: ticket.key }, resultFilePath: files.result }
        } else {
          const context = this.context(ticket, docs, worktreePath)
          const evidence = await workerMediaDir(ticket.key, ticket.meta?.todo_id ?? null)
          const workerInfo = workerContext ? formatWorkerContext(this.workspace, ticket, evidence, board.attachmentSources(ticket.key), workerContext, tempDir) : undefined
          const systemPrompt = [context.systemPrompt, workerInfo?.systemPrompt ?? commitMessagePrompt(ticket.key, ticket.meta?.todo_id),
            workerInfo?.taskContext].filter(Boolean).join('\n\n')
          // A coding session runs its shell through the managed bash gateway whenever the Router Worker does.
          let managedBash: PiLaunchSpec['managedBash']
          if (worker && this.runtime.managesBash) {
            const extension = join(files.dir, 'managed-bash.mjs')
            managedBash = { extension, owner: { ticketKey: ticket.key, ...(ticket.meta?.todo_id && { todoId: ticket.meta.todo_id }) } }
          }
          if (rebase?.aborted) board.comment(ticket.key, worktreeRebaseAbortEvent(rebase), 'router')
          if (rebase && rebase.status !== 'current') board.comment(ticket.key, worktreeRebaseEvent(rebase), 'router')
          const notice = previous && rebase ? rebaseNotice(rebase) : undefined
          spec = { runId: files.runId, priority: ticket.priority, workspace: this.workspace, cwd: context.cwd, worktreePath: worker && worktreePath ? worktreePath : undefined, systemPrompt,
            prompt: worker ? [notice, state, message].filter(Boolean).join('\n') : message,
            ...(role === 'manual' ? {} : { owner: { kind: 'session' as const, ref: ticket.key }, role: 'worker' as const, lease: 'pi-worker' as const, timeoutMs: this.timeoutMs }),
            ...(managedBash && { managedBash }),
            instructions: skills,
            env: { ...declaredEnv, ...(tempDir && workerTempEnv(tempDir)), WRENYARD_SCOPE: 'ticket', WRENYARD_TICKET_KEY: ticket.key, WRENYARD_EVIDENCE_DIR: evidence, ...workerInfo?.env, WRENYARD_AGENT_ACTOR: `worker:${ticket.key.toUpperCase()}`,
              ...(hasPiDir && { PI_CODING_AGENT_SESSION_DIR: files.piDir }) },
            resultFilePath: files.result }
        }
        // The worktree and role guards above come first: a session that cannot start never resolves a model.
        if (reviewer && input.deliverReport !== false) {
          // Marks the session as one whose reports belong to the ticket channel; a caller that reads the report itself leaves no mark.
          metadata['channel.json'] = { deliver: true }
        }
        if (input.recovery && !board.assignedTo(prepared, input.recovery.env)) throw new TicketError('conflict', 'The ticket was reassigned.')
        const model = resolveRoleModel(this.readConfig(), modelRole).model
        const origin = input.origin ?? (role === 'manual' ? { by: 'user' as const } : undefined)
        const status = reviewer && origin?.by === 'ticket-bot' ? 'queued' : 'running'
        const record = { sessionId: id, model, status, origin, focus: review?.focus, restart_count: restartCount } as const
        if (role === 'worker') metadata['recovery.json'] = { generation: generation(ticket) }
        const updated = previous ? board.updateSession(key, record, 'session') : board.addSession(key, { ...record, kind: role }, 'session')
        const setup = async () => {
          await mkdir(reviewer || !previous ? files.piDir : files.dir, { recursive: true })
          for (const [name, value] of Object.entries(metadata)) await replaceSessionFile(join(files.dir, name), `${JSON.stringify(value, null, 2)}\n`)
          if (spec.managedBash) writeManagedBashExtension(spec.managedBash.extension)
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
  private async run(key: string, id: string, role: TicketSessionRef['kind'], spec: PiLaunchSpec, ref: TicketSessionRef, resumeId: string | undefined,
    review: { focus: ReviewFocus } | undefined, setup: () => Promise<void>, signal?: AbortSignal, recovery?: Recovery): Promise<TicketSessionRef> {
    const reviewer = review !== undefined
    const files = this.files(key, id)
    // Each reviewer run owns its report: a later round of the same session never passes the earlier report off as its own.
    const run = reviewer ? randomUUID() : ''
    let answer = ''
    let settle!: (outcome: ReviewerOutcome) => void
    const outcome = reviewer ? new Promise<ReviewerOutcome>(resolve => { settle = resolve }) : undefined
    if (outcome) { this.outcomes.set(id, outcome); this.currentRuns.set(id, run) }
    // A reviewer keeps its Pi session in the session directory so a later round resumes it read-only.
    const launchSpec: PiLaunchSpec = { ...spec, ...(resumeId && { resumeSessionId: resumeId }),
      ...(reviewer || resumeId ? { sessionDirectory: files.piDir } : {}) }
    const launching = (async () => {
      await setup()
      signal?.throwIfAborted()
      // Repair unanswered tool calls before continuing the same Pi transcript.
      if ((reviewer || ref.restart_count) && resumeId) {
        try { await this.runtime.repairSession(this.workspace, files.runId, spec.cwd, { dir: files.piDir, id: resumeId }) }
        catch (error) { console.warn('Could not repair the ticket session tail', error) }
      }
      signal?.throwIfAborted()
      return this.runtime.launch(launchSpec, {
        ...(recovery && { beforeSpawn: () => TicketBoard.readLatest(this.workspace, board => {
          const current = board.view(key)
          if (!board.assignedTo(current, recovery.env) || generation(current) !== recovery.generation || current.status !== 'in_progress' ||
            session(current, id).status !== 'running') throw new TicketError('conflict', 'The interrupted session is no longer current.')
        }) }),
        ...(signal && { signal }),
        ...(reviewer && { onEvent(event) {
          if (event.type !== 'record' || (event.record.type !== 'message_update' && event.record.type !== 'message_end')) return
          const text = assistantText(event.record.message)
          if (text?.trim()) answer = text
        } }),
      })
    })()
    this.launching.set(files.runId, launching)
    // The launch owns the admission from here: no read mistakes an earlier result of this session for the run being prepared.
    this.admitting.delete(files.runId)
    // A caller that aborts its signal, such as a pausing ticket Bot, stops the run; a later round resumes the session.
    const cancel = () => { void this.runtime.interrupt(files.runId).catch(console.warn) }
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    const finish = async (result: PiRunOutcome | undefined, error?: unknown) => {
      signal?.removeEventListener('abort', cancel)
      // A run the caller aborted before Pi spawned is interrupted like one the daemon stopped, not a failed review.
      const interrupted = signal?.aborted || error instanceof PiRuntimeError && (error.code === 'pi_run_interrupted' || error.code === 'pi_runtime_closed')
      // Any cancelled run stopped before Pi finished by itself, the tool budget included: it never passes as completed.
      const status: TicketSessionStatus = !result ? interrupted ? 'interrupted' : 'failed'
        : result.cancelled ? 'interrupted'
          : result.timedOut || result.error || result.exitCode !== 0 ? 'failed' : 'completed'
      // A reviewer the daemon stopped, before or after Pi spawned, is re-run later: the round settles as interrupted and files nothing.
      const interrupt_reason = status === 'interrupted' ? sessionInterruptReason(result ? result.cancelReason : 'shutdown') : undefined
      const stopped = !!interrupt_reason
      const unfinished = 'Reviewer did not complete its run.'
      const filed: ReviewerOutcome | undefined = !review ? undefined : stopped
        ? { ...failedReview(review.focus, unfinished, run), interrupted: true }
        : result && status === 'completed' ? { report: parseReviewerReport(review.focus, answer), run }
          : failedReview(review.focus, !result ? error instanceof Error ? error.message : unfinished
            : result.timedOut ? reviewerTimeoutError(spec.timeoutMs ?? this.timeoutMs).message
              : result.error || unfinished, run)
      if (filed && !filed.interrupted) await this.fileReport(files, filed)
      try {
        const updated = await TicketBoard.mutateAsync(this.workspace, board => board.updateSession(key, {
          sessionId: id, piSessionId: result?.piSessionId, model: result?.model, status, interrupt_reason,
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
      const settlement = handle.wait().then(result => finish(result), error => finish(undefined, error)).catch(error => {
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
      (ref.status === 'running' || ref.status === 'queued' || ref.planner?.pendingSummary)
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
   * One page of the record of a session. Its history is what pi stored itself: a user prompt, a reply with its
   * thinking and tool calls, each tool result. The turn a run of this process is in the middle of follows it.
   */
  async events(key: string, sessionId: string, cursor?: number, limit?: number,
    direction: TicketSessionEventOptions['direction'] = 'forward', view: TicketSessionEventOptions['view'] = 'raw') {
    const ticket = await TicketBoard.read(this.workspace, board => board.view(key))
    assertSessionTarget(ticket)
    const ref = this.ref(ticket, sessionId)
    const source = await this.transcriptSource(ticket, ref)
    const files = this.files(ticket.key, ref.sessionId)
    const native = source.kind === 'native'
    const transcript = view === 'transcript'
    const pageSize = limit ?? (transcript ? 120 : 100)
    const paths = source.paths
    // The last file of the chain is the one still being written. Before the session directory exists, the newest
    // continued log is the one still being written.
    const livePath = native ? paths.at(-1)
      : ref.status === 'running' && !await sessionFileExists(files.dir) ? paths.findLast(path => path !== files.events) ?? files.events : files.events
    const decode: Decode = native ? line => {
      const entry = parsePiEntry(line)
      return entry && (transcript ? piEntryEvent(entry) : entry)
    } : parseLine
    // The turn a run of this process is in the middle of follows the last message pi stored in the chain.
    const live = direction === 'backward' && cursor !== undefined ? undefined : source.live
    const liveSize = live && livePath ? (await ifSessionFile(() => stat(livePath)))?.size ?? 0 : undefined
    const stored = livePath && liveSize ? await storedTail(livePath, liveSize) : undefined
    const tail = live ? this.live.tail(live, stored) : []
    return direction === 'backward' ? readBackward(paths, cursor, pageSize, transcript, livePath, decode, tail, liveSize)
      : readPage(paths, cursor ?? 0, pageSize, transcript, livePath, decode, tail, liveSize)
  }

  async interrupt(key: string, sessionId: string): Promise<TicketSessionRef> {
    const ticket = await TicketBoard.readLatest(this.workspace, board => board.view(key))
    assertSessionTarget(ticket)
    const ref = this.ref(ticket, sessionId)
    const files = this.files(ticket.key, ref.sessionId)
    if (ref.kind === 'planner') return this.planners.interrupt(ticket.key, ref)
    // A Router Worker runs under its first run ID or under a continuation of it; another session runs under its own.
    const own = await this.launching.get(files.runId) ?? this.runtime.get(files.runId)
    const handle = own ?? (await this.workerRuns(ticket, ref)).map(run => this.runtime.get(run.runId)).find((handle): handle is PiRuntimeHandle => !!handle)
    if (!handle) throw new TicketError('session_not_running', 'This session has no active Pi run.')
    if (ref.kind === 'worker') await persistFile(files.recovery, { cancelled: true })
    await this.runtime.cancel(handle.runId, 'user')
    const result = await handle.wait()
    if (own) await this.settling.get(files.runId)
    if (!own && result.cancelled) {
      return TicketBoard.mutateAsync(this.workspace, board => session(board.updateSession(key, {
        sessionId: ref.sessionId, model: result.model, piSessionId: result.piSessionId, status: 'interrupted',
      }, 'session'), ref.sessionId))
    }
    const latest = await TicketBoard.readLatest(this.workspace, board => board.view(key))
    const current = session(latest, ref.sessionId)
    const update = await this.stoppedSession(ticket.key, current)
    return update ? TicketBoard.mutateAsync(this.workspace, board =>
      session(this.settleSessions(board, board.view(key), [{ ref: current, update }]), ref.sessionId)) : current
  }
}
