import { createHash, randomUUID } from 'node:crypto'
import { publishTicketBoardChanged } from '../../events/event-bus.mts'
import { portableTicketText } from '../../core/ticket/portable-text.mts'
import { journalEntry, ticketThreadFeed } from '../../core/ticket/thread-feed.mts'
import { existsSync, mkdirSync } from 'node:fs'
import { readFile, readdir, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { ToolSpec } from '@wrenyard/ai/transport'
import { resolveWrenyardStateRoot, workspaceHash } from '@wrenyard/paths'
import { projectBotId, rootProjectOf } from '@wrenyard/protocol/channel'
import { canPlanTicket, isAwaitingDecision, verifiedTicketArtifacts } from '@wrenyard/protocol/common'
import { assertCandidate } from '../../core/project/worktree-driver.mts'
import { runGit } from '../../core/vcs/git.mts'
import { ACCEPTANCE_STANDARD } from '../../core/ticket/acceptance-policy.mts'
import { KEY_PATTERN, persistAsync, readJson, readJsonIfPresent } from '../../core/ticket/persistence.mts'
import { declaresAC } from '../../core/ticket/ac.mts'
import { heldWorktree, TicketBoard } from '../../core/ticket/store.mts'
import { channelEscalationPolicy, escalationCategories, localReworkPolicy, reworkBrief, ticketReworkTool } from '../../core/ticket/rework-policy.mts'
import { ticketThreadBrief } from '../../core/ticket/thread-brief.mts'
import { reviewIntentHash } from '../../core/ticket/intent-tree.mts'
import { ciFailureTail } from '../../core/router/ci.mts'
import { formatSkillIndex, instructionTool, readInstruction, workspaceSkills } from '../../core/workspace/skills.mts'
import { resolveWorkspaceSpecPath } from '../../core/workspace/doc-paths.mts'
import { evidenceViewTool } from '../../core/router/evidence-view.mts'
import { currentFactPack, storeFactPack, storedFactPack } from '../../core/router/ticket-fact-sources.mts'
import { ticketFiles } from '../../core/ticket/files.mts'
import { factPackDelta, specSection, type FactPack } from '../../core/router/ticket-fact-pack.mts'
import type { TicketMessageAttachments } from '../../protocol/methods/ticket-attachments.mts'
import { assertSessionTarget, TicketError, type ReworkVerification, type TicketFailure, type TicketReviewSummary, type TicketSessionRef, type TicketView } from '../../core/ticket/types.mts'
import { TICKET_REVIEW_FOCUSES, type BotActivity } from '@wrenyard/protocol/common'
import type { TicketChatListResult } from '@wrenyard/protocol/workspace'
import { isRequestedTicketReview } from '@wrenyard/protocol/channel'
import type { LiveRunCardPayload } from '@wrenyard/protocol/channel'
import type { TicketChatMessage, TicketThreadMessage } from '../../protocol/methods/ticket-session.mts'
import { resolveRoleLaunchChain } from '../../config/endpoint.mts'
import {
  appendSessionRecord,
  ifSessionFile,
  LiveTurns,
  serializeSessionWrite,
  type AgentEvent,
  type AgentExecutor,
} from '../execution/index.mts'
import { restartPending, sessionRole, type TicketSessionService } from './ticket-session-service.mts'
import { normalizeReviewFocus, type ReviewFocus, type ReviewerOutcome, type ReviewerReport } from './ticket-reviewer.mts'
import { isStageInterrupted, runTicketStage, stageInterrupted } from './ticket-stage.mts'
import { assertRealInside } from './bot-agents/config.mts'
import { botTicketField } from './bot-agents/bot-reads.mts'
import { openBotTools } from './bot-agents/tool-bridge.mts'
import { assertTextLimit, HUMAN_REPLY_GUIDANCE } from './bot-agents/human-replies.mts'
import { assertReviewSummaryLength, messageScope, messageTrigger, REVIEW_SUMMARY_FIELDS, ticketChannelMessageTool, type MessageSender, type MessageTrigger } from './bot-agents/message-trigger.mts'
import type { TicketRouterService } from './ticket-router-service.mts'
import { readChannelJournal, TicketChannel, type StalledCandidate, type TicketBotBinding, type TicketBotTurn, type TicketTrigger } from './ticket-channel.mts'
import { isRetryableGateFailure, type VerifiedTicketCandidate as Candidate } from '../../core/router/engine.mts'

/** Whether a `verificationOnly: spec_tests` resume reruns the formal gates on the existing candidate instead of spending a Worker round. */
export function resolveSpecRetryRequest(input: {
  ticket: Pick<TicketView, 'project' | 'meta' | 'history'>
  triggers: readonly TicketTrigger[]
  humanChat: boolean
  verification?: ReworkVerification
}): { useSpecRetry: true; failureId?: string } | { useSpecRetry: false } {
  if (input.verification !== 'spec_tests') return { useSpecRetry: false }
  const root = rootProjectOf(input.ticket.project)
  const ruling = input.triggers.findLast(trigger => trigger.kind === 'ticket.message' && root && trigger.message.author === `#${root}`)
  if (ruling?.kind === 'ticket.message') return { useSpecRetry: true, failureId: ruling.failureId }
  // An integration CI failure is rerun on the candidate itself: the Router rebases it cleanly and reruns the gates.
  const failure = input.triggers.findLast(trigger => trigger.kind === 'gate.failed')
  const integrationFailure = input.ticket.meta?.last_failure?.code === 'integration_ci_failed' ||
    (failure?.kind === 'gate.failed' && failure.failure.code === 'integration_ci_failed')
  if (!integrationFailure) return { useSpecRetry: false }
  const failureId = input.humanChat && input.ticket.meta?.last_failure
    ? input.ticket.history.findLast(entry => entry.field === 'last_failure')?.id
    : failure?.kind === 'gate.failed' ? failure.failureId : undefined
  return failureId ? { useSpecRetry: true, failureId } : { useSpecRetry: false }
}

const deliverTool: ToolSpec = { name: 'ticket_deliver', description: 'Deliver all commits on the clean ticket worktree to the local target branch after every AC is passed or skipped. Spec tests and project delivery checks must pass. Call again to retry.',
  parameters: { type: 'object', properties: { ...REVIEW_SUMMARY_FIELDS, evidence_summary: { type: 'string' } }, additionalProperties: false } }

const WORKER_NOTE_LIMIT = 60
const WORKER_REWORK_NOTICE = '已让执行员继续处理，要求见会话记录。'
/** A coding session outside the Router would move the worktree past the recorded candidate. */
const ROUTER_REWORK_ONLY = 'The Router manages this ticket, so its code changes only through the main Worker. Request rework with agent_session op "resume" without a sessionId (or with the main Worker’s sessionId) so that the Router tracks the updated worktree.'
/** One engine-agnostic scheduling tool for every external agent session of the ticket: the coding Worker and the read-only reviewers. */
const agentSessionOp = { type: 'string', enum: ['list', 'start', 'resume', 'stop', 'interrupt'] }
const agentSessionTool: ToolSpec = { name: 'agent_session', description: 'Run the external agent sessions of this ticket through one interface. list: show every Worker and reviewer session with its status. start: open a read-only reviewer (role reviewer, focus code, alignment, evidence, security, privacy, or a non-empty array of focuses such as ["security", "privacy"]) or, only on a ticket without a Router record, a coding Worker (role worker) with a prompt. On a Router-managed ticket start refuses role worker: request rework with resume and no sessionId. resume: continue the main Worker of the current attempt, or the session with the given sessionId, with a new prompt. stop: stop a running session (alias: interrupt). Reviewer reports return to this ticket channel.', parameters: {
  type: 'object', properties: {
    op: agentSessionOp, role: { type: 'string', enum: ['worker', 'reviewer'] }, sessionId: { type: 'string' },
    prompt: { type: 'string', description: 'Full instructions for the session.' },
    note: { type: 'string', description: `Optional one-sentence discussion note when requesting another round of the main Worker. Use at most ${WORKER_NOTE_LIMIT} characters and say what needs fixing.` },
    focus: { anyOf: [
      { type: 'string', enum: [...TICKET_REVIEW_FOCUSES] },
      { type: 'array', minItems: 1, items: { type: 'string', enum: [...TICKET_REVIEW_FOCUSES] } },
    ], description: 'One review focus or an array of focuses (e.g. ["security", "privacy"]).' }, verificationOnly: { type: 'string', enum: ['media', 'spec_tests'] },
  }, required: ['op'], additionalProperties: false,
} }
const ticketBotTools: ToolSpec[] = [
  { name: 'ticket_inspect', description: 'Read the current ticket, its files, AC judgments and session summaries.',
    parameters: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'spec_read', description: 'Read one of this ticket’s listed specification files.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, section: { type: 'string' }, offset: { type: 'integer', minimum: 0 } }, required: ['path'], additionalProperties: false } },
  { name: 'ticket_attachments_list', description: 'List the attachments, specifications and AC evidence on this ticket.',
    parameters: { type: 'object', properties: {}, additionalProperties: false } },
  { ...evidenceViewTool, description: `${evidenceViewTool.description} For an image or video uploaded to this ticket, use its attachment id.` },
  ticketReworkTool, deliverTool,
  { name: 'ticket_ac_mark', description: 'Judge one declared AC after inspecting its bound attachments. Passing requires evidence.', parameters: {
    type: 'object', properties: { id: { type: 'string' }, status: { type: 'string', enum: ['passed', 'failed'] }, note: { type: 'string' } },
    required: ['id', 'status', 'note'], additionalProperties: false } },
  agentSessionTool, instructionTool,
]

/** Only an execution ticket has a discussion. The project channel Bot owns Stories and Epics. */
function assertDiscussion({ key, type }: Pick<TicketView, 'key' | 'type'>): void {
  if (canPlanTicket(type)) {
    throw new TicketError('invalid_argument', `${key} 是 ${type === 'epic' ? 'Epic' : 'Story'}，非执行单不支持单据讨论串。请直接使用单据工具操作，或在项目频道讨论。`)
  }
}

function closed(ticket: Pick<TicketView, 'status'>) {
  return ticket.status === 'done' || ticket.status === 'cancelled'
}

const SUBJECT_RETRY_MS = 30_000

/** The cooling before each re-wake of a stalled verified candidate. After the third re-wake the Router stops and says so once. */
const REWAKE_COOLING_MS = [10, 20, 40].map(minutes => minutes * 60_000)
const REWAKE_STOPPED_COMMENT = '单据 Bot 多次未能推进已验证候选，已停止自动唤醒，请在单据中留言或检查模型可用性。'
/** A ticket Bot turn that threw is tried again after this long. The wait doubles with each failure in a row, up to its limit. */
const FAILED_TURN_RETRY_MS = 60_000
const FAILED_TURN_RETRY_MAX_MS = 30 * 60_000
const TICKET_FAILURE_TTL_MS = 30_000
const ACTIVITY_BROADCAST_THROTTLE_MS = 250
const MAX_ACTIVITY_SUMMARY_CHARS = 32
const MAX_ACTIVITY_SUMMARY_RAW_CHARS = 160

const SENSITIVE_SUMMARY_PATTERNS = [
  /(?:^|[\s"'`(])\/(?:Users|home|var|etc|tmp|private|opt|root|srv|Volumes|proc|sys|dev|mnt|bin|usr)\b/i,
  /(?:^|[\s"'`(])\/[\w.-]+\/[\w.-]+/,
  /(?:^|[\s"'`(])(?:\.\.?\/|~\/)[\w.-]/,
  /(?:^|[\s"'`(])[\w.-]+\/[\w.-]+\/[\w.-]+/,
  /[A-Za-z]:\\|\\\\[\w.-]+\\/,
  /\b(?:file|state|https?|ssh|ftp):\/\//i,
  /\b(?:bearer|token|password|passwd|secret|api[_-]?key)\b\s*[:=]?|\$\(|&&|\|\||[;|`<>]/i,
  /^\s*[\[{]/,
  /--[a-z0-9-]+=/i,
] as const

const READ_TOOLS = new Set([
  'spec_read', 'instruction', 'read', 'read_file', 'readfile', 'read_text_file', 'fs_read_text_file',
  'filesystem_read', 'view', 'view_file', 'view_file_outline', 'view_code_item', 'cat', 'open_file',
  'get_file', 'read_notebook',
])

const SEARCH_TOOLS = new Set([
  'grep', 'grep_search', 'grep_files', 'ripgrep', 'rg', 'search', 'search_files', 'codebase_search',
  'codesearch', 'text_search', 'content_search', 'search_content', 'find', 'find_by_name', 'glob',
  'glob_files', 'file_search', 'filesearch', 'find_files', 'ls', 'list', 'list_dir', 'listdir',
  'list_files', 'listfiles', 'list_directory', 'lsdir', 'directory_tree',
])

const COMMAND_TOOLS = new Set([
  'bash', 'shell', 'sh', 'exec', 'execute', 'run', 'run_command', 'runcommand', 'run_shell_command',
  'shell_command', 'shellcommand', 'command', 'cmd', 'powershell', 'terminal', 'bash_tool',
  'execute_command', 'executecommand', 'local_shell', 'localshell', 'run_in_terminal',
])

const EDIT_TOOLS = new Set([
  'edit', 'edit_file', 'editfile', 'multiedit', 'multi_edit', 'replace_file_content',
  'multi_replace_file_content', 'str_replace', 'str_replace_editor', 'str_replace_based_edit_tool',
  'apply_patch', 'applypatch', 'apply_diff', 'applydiff', 'patch', 'patch_file',
  'insert_edit_into_file', 'inserteditintofile', 'notebookedit', 'notebook_edit', 'filesystem_edit',
  'write', 'write_file', 'writefile', 'write_text_file', 'write_to_file', 'fs_write',
  'fs_write_text_file', 'filesystem_write', 'create_file', 'save_file',
])

const WEB_TOOLS = new Set(['search_web', 'web_search', 'websearch', 'web_fetch', 'fetch'])

function sanitizeActivitySummary(args: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (!args) return undefined
  const raw = typeof args.summary === 'string' ? args.summary
    : typeof args.toolSummary === 'string' ? args.toolSummary
      : undefined
  if (!raw) return undefined
  const firstLine = raw.split(/\r?\n/).map(line => line.replace(/\s+/g, ' ').trim()).find(Boolean)
  if (!firstLine) return undefined
  if (Array.from(firstLine).length > MAX_ACTIVITY_SUMMARY_RAW_CHARS) return undefined
  if (!/[\p{L}\p{N}]/u.test(firstLine)) return undefined
  if (SENSITIVE_SUMMARY_PATTERNS.some(pattern => pattern.test(firstLine))) return undefined
  const withoutTrailingDots = firstLine.replace(/(?:\.{3}|…)+$/, '').trim()
  if (!withoutTrailingDots) return undefined
  const chars = Array.from(withoutTrailingDots)
  const clipped = chars.length > MAX_ACTIVITY_SUMMARY_CHARS - 1
    ? chars.slice(0, MAX_ACTIVITY_SUMMARY_CHARS - 1).join('').trimEnd()
    : withoutTrailingDots
  return `${clipped}…`
}

/** Map a ticket-bot tool invocation to a concise, user-safe Chinese status phrase. */
export function ticketBotToolActivityDetail(toolName: string, args?: Readonly<Record<string, unknown>>): string {
  const summary = sanitizeActivitySummary(args)
  if (summary) return summary
  const normalized = toolName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  if (
    normalized === 'ticket_attachments_view'
    || normalized === 'ticket_attachments_list'
    || normalized === 'ticket_ac_mark'
    || normalized.includes('evidence')
    || normalized.includes('acceptance')
  ) return '正在核验验收证据…'
  if (normalized === 'ticket_deliver') return '正在交付单据…'
  if (normalized === 'ticket_rework') return '正在安排返工…'
  if (normalized === 'ticket_inspect' || normalized === 'ticket' || normalized.startsWith('ticket_')) return '正在查看单据…'
  if (READ_TOOLS.has(normalized)) return '正在阅读文档…'
  if (SEARCH_TOOLS.has(normalized)) return '正在检索代码…'
  if (COMMAND_TOOLS.has(normalized)) return '正在执行命令…'
  if (EDIT_TOOLS.has(normalized)) return '正在更新文件…'
  if (normalized === 'agent_session') {
    const op = typeof args?.op === 'string' ? args.op : undefined
    if (op === 'list') return '正在查看会话状态…'
    if (op === 'start' && args?.role === 'reviewer') return '正在安排评审会话…'
    if (op === 'resume') return '正在安排执行员处理…'
    return '正在调度会话…'
  }
  if (normalized === 'message') return '正在联络项目频道…'
  if (WEB_TOOLS.has(normalized)) return '正在查询资料…'
  return '正在处理单据…'
}

type ReviewHandoff = { trigger: MessageTrigger; summary: TicketReviewSummary; decisionId: string }
/** A reviewer round the ticket Bot asked for: a new reviewer session, or the next run of an existing one. The candidate ties its report to the review round it belongs to. */
type ReviewRequest = { turn: string; focus: ReviewFocus; question: string; factPack: number; cwd: string; candidate?: Candidate; resume?: string }

function done(result: unknown) {
  return { status: 'done' as const, result: typeof result === 'string' ? result : JSON.stringify(result, botTicketField) }
}

function workerTriggerId(candidate: Candidate) {
  return `worker-${candidate.todoId}-${candidate.attempt}-${candidate.verificationRound}`
}

function sameCandidate(a: StalledCandidate['candidate'], b: Candidate) {
  return a.todoId === b.todoId && a.attempt === b.attempt && a.verificationRound === b.verificationRound && a.commit === b.commit
}

/** A ledger that counts from zero and goes on numbering triggers where the previous one stopped. */
function restartLedger(previous: StalledCandidate | undefined, candidate: StalledCandidate['candidate']): StalledCandidate {
  const { todoId, attempt, verificationRound, commit } = candidate
  return { candidate: { todoId, attempt, verificationRound, commit }, rewakes: 0, seq: previous?.seq ?? 0 }
}

function context(ticket: TicketView) {
  const { key, type, title, description, status, project, priority, labels, spec_paths, spec_tests, spec_summary, acceptance, meta, sessions, story_fields } = ticket
  return { key, type, title, description, latestInstructions: ticketThreadBrief(ticket), status, project, priority, labels, spec_paths, spec_tests, spec_summary, acceptance, story_fields,
    review_summary: meta?.review_summary, ac: ticket.ac ?? [], failure: meta?.last_failure, workerRounds: meta?.worker_rounds ?? 0, sessions: sessions ?? [],
    ...(ticket.story_tasks && { tasks: ticket.story_tasks, story_tasks: ticket.story_tasks }) }
}

export class TicketChatService {
  private readonly root: string
  private botPause = new AbortController()
  private stopping = false
  private readonly active = new Map<string, Promise<void>>()
  private readonly redispatch = new Set<string>()
  private readonly receiving = new Map<string, Promise<void>>()
  /** The ticket Bot at work, by key: typing or failed only. It shows as the last row of the discussion. */
  private readonly activities = new Map<string, BotActivity>()
  private readonly reviews = new Map<string, { key: string; task: Promise<void> }>()
  private readonly lifetimes = new Map<string, AbortController>()
  private readonly delivering = new Map<string, string>()
  private readonly closing = new Map<string, Promise<void>>()
  /** The reviewer sessions a queued review round is running or delivering right now. */
  private readonly reviewSessions = new Set<string>()
  private readonly waiters = new Map<string, { key: string; resolve: (reply: TicketChatMessage) => void; reject: (error: unknown) => void }>()
  private unsubscribeReplies?: () => void
  private readonly unsubscribeAgentEvents: () => void
  /** Canonical `AgentEvent` live-run state observed across Pi and ACP drivers. */
  private readonly liveRuns = new LiveTurns()
  /** Active `ticket-bot` runs observed via canonical `AgentEvent` broadcasts (`runId -> ticketKey`). */
  private readonly observedBotRuns = new Map<string, string>()
  /** Tool call IDs already mapped to an activity phrase per observed `ticket-bot` run. */
  private readonly observedBotTools = new Map<string, Set<string>>()
  /** Per-ticket throttle state for broadcasting live activity detail changes. */
  private readonly activityBroadcasts = new Map<string, { lastSentAt: number; timer?: ReturnType<typeof setTimeout> }>()
  private readonly subjects = new Map<string, { at: number | undefined; value: Promise<string> }>()
  /** The thrown turns of a ticket Bot in a row, and when its next attempt may start. In memory only: a restart tries once at once. */
  private readonly failures = new Map<string, { count: number; retryAt: number }>()
  /** When the ticket Bot of each ticket last became idle. A stall of its candidate is measured from there. */
  private readonly idleSince = new Map<string, number>()

  constructor(private readonly tickets: TicketRouterService, private readonly runtime: AgentExecutor, private readonly sessions?: TicketSessionService,
    private readonly deliverMessage?: (sender: MessageSender, trigger: MessageTrigger, accepted?: () => void | Promise<void>) => Promise<void>) {
    this.root = join(resolveWrenyardStateRoot(), 'ticket-chats', workspaceHash(tickets.workspace))
    this.unsubscribeAgentEvents = this.runtime.subscribe(event => this.observeAgentEvent(event))
    // Every reviewer report returns to this channel as soon as it is filed, whichever call started the run.
    if (sessions) {
      sessions.onReviewReport = key => { void this.dispatchReviews(key) }
      sessions.resumeQueuedReview = async (key, ref, envName) => {
        if (!(await this.reviewJobs(key)).some(job => (job.request.resume ?? job.id) === ref.sessionId)) return false
        await this.dispatchReviews(key, { ref, envName })
        return true
      }
      sessions.onSessionSettled = (key, ref) => { void this.wakeSession(key, ref).catch(console.warn) }
    }
  }

  private openExecution(key: string) {
    return TicketBoard.readLatest(this.tickets.workspace, board => board.list({}, new Set([key]))
      .some(ticket => !canPlanTicket(ticket.type) && !closed(ticket)))
  }

  private botSignal(key: string) {
    let lifetime = this.lifetimes.get(key)
    if (!lifetime) {
      lifetime = new AbortController()
      this.lifetimes.set(key, lifetime)
    }
    return AbortSignal.any([this.botPause.signal, lifetime.signal])
  }

  /** Stop writers before removing the runtime. The sibling discussion journal remains readable. */
  cleanupClosed(key: string): Promise<void> {
    if (!KEY_PATTERN.test(key)) throw new TicketError('invalid_argument', 'Invalid ticket key.')
    const pending = this.closing.get(key)
    if (pending) return pending
    const cleanup = this.retire(key).finally(() => this.closing.delete(key))
    this.closing.set(key, cleanup)
    return cleanup
  }

  private async retire(key: string) {
    this.redispatch.delete(key)
    // Let Pi receive its own ticket_deliver result before stopping at the turn boundary.
    const delivery = this.delivering.get(key)
    if (delivery && this.runtime.pause(delivery, 1_000)) await this.active.get(key)
    this.lifetimes.get(key)?.abort(stageInterrupted())
    for (const [id, waiter] of this.waiters) {
      if (waiter.key !== key) continue
      waiter.reject(new TicketError('invalid_argument', 'The ticket discussion is closed.'))
      this.waiters.delete(id)
    }
    const reviews = [...this.reviews.values()].filter(review => review.key === key)
    await Promise.allSettled([this.active.get(key), this.receiving.get(key), ...reviews.map(review => review.task)])
    this.lifetimes.delete(key)
    this.clearActivity(key)
    this.failures.delete(key)
    this.idleSince.delete(key)
    const channel = this.channel(key)
    // An interrupted turn never reaches the normal acknowledgement at the end of runTurn.
    const binding = await channel.readBinding().catch(() => undefined)
    const id = binding?.turn?.id
    if (id) {
      const run = await this.runtime.runRecord(this.tickets.workspace, id)
      if (run?.owner.kind === 'ticket-bot' && run.owner.ref === key) await this.runtime.acknowledge(this.tickets.workspace, id)
    }
    await this.tickets.engine.channelWrites.run(key, () => rm(channel.dir, { recursive: true, force: true }))
  }

  private ticket(key: string) { return TicketBoard.readLatest(this.tickets.workspace, board => board.view(key, board.visibleProjects())) }

  /** The ticket thread: speech, cards and one capsule per system fact, in time order, with the Bot's work as its last row. */
  async list(inputKey: string, options: { limit?: number; before?: string } = {}): Promise<TicketChatListResult> {
    const ticket = await TicketBoard.read(this.tickets.workspace, board => board.view(inputKey, board.visibleProjects()))
    assertSessionTarget(ticket)
    assertDiscussion(ticket)
    const { key } = ticket
    const subjects = await this.commitSubjects(ticket)
    const journal = await this.history(key)
    const messages = ticketThreadFeed(ticket, {
      journal,
      sessions: await this.sessions?.listForDiscussion(ticket) ?? ticket.sessions,
      subjects,
    })
    const activity = this.activities.get(key)
    const totalCount = messages.length
    const limit = Math.min(options.limit ?? 50, 200)
    const end = options.before ? Math.max(0, messages.findIndex(message => message.id === options.before)) : totalCount
    const start = Math.max(0, end - limit)
    return { messages: messages.slice(start, end), activeRuns: activity ? [activity] : [], hasMore: start > 0, totalCount }
  }

  isTyping(key: string) { return this.activities.get(key)?.status === 'typing' }

  typingSince(key: string) { return this.isTyping(key) ? this.activities.get(key)?.startedAt : undefined }

  /** Live-run card snapshot for one run, driven solely by canonical `AgentEvent` broadcasts. */
  liveRunCard(runId: string): LiveRunCardPayload | undefined { return this.liveRuns.liveRunCard(runId) }

  /** All tracked live-run card snapshots for a ticket, driven solely by canonical `AgentEvent` broadcasts. */
  liveRunsForTicket(key: string): LiveRunCardPayload[] { return this.liveRuns.liveRunsForTicket(key) }

  /** Drive Web "Bot replying" status and ticket `live-run` snapshots from standard `AgentEvent` broadcasts. */
  private observeAgentEvent(event: AgentEvent): void {
    this.liveRuns.observe(event)
    if (event.type === 'run.started') {
      if (event.owner?.kind === 'ticket-bot' && event.owner.ref) {
        const key = event.owner.ref
        this.observedBotRuns.set(event.runId, key)
        this.observedBotTools.set(event.runId, new Set())
        this.clearActivityBroadcast(key)
        this.setActivity(key, 'typing', undefined, true)
        void publishTicketBoardChanged(this.tickets.workspace, key)
      }
      return
    }
    const key = this.observedBotRuns.get(event.runId)
    if (!key) return
    if (event.type === 'run.ended') {
      this.observedBotRuns.delete(event.runId)
      this.observedBotTools.delete(event.runId)
      if (!this.active.has(key)) {
        if (event.status === 'failed' || event.status === 'timed_out') {
          this.setActivity(key, 'failed', event.error)
        } else if (this.isTyping(key)) {
          this.clearActivity(key)
        }
        void publishTicketBoardChanged(this.tickets.workspace, key)
      }
      return
    }
    const current = this.activities.get(key)
    if (current?.status !== 'typing') return
    if (event.type === 'tool.started') {
      this.observedBotTools.get(event.runId)?.add(event.toolCallId)
      this.updateTypingDetail(key, ticketBotToolActivityDetail(event.toolName, event.args), event.ts)
      return
    }
    if (event.type === 'tool.updated') {
      const summary = sanitizeActivitySummary(event.args)
      const tracked = this.observedBotTools.get(event.runId)
      if (summary) {
        tracked?.add(event.toolCallId)
        this.updateTypingDetail(key, summary, event.ts)
      } else if (event.toolName && !tracked?.has(event.toolCallId)) {
        tracked?.add(event.toolCallId)
        this.updateTypingDetail(key, ticketBotToolActivityDetail(event.toolName, event.args), event.ts)
      } else {
        this.activities.set(key, { ...current, updatedAt: new Date(event.ts).toISOString() })
      }
      return
    }
    if (event.type === 'tool.finished') {
      this.observedBotTools.get(event.runId)?.delete(event.toolCallId)
      this.activities.set(key, { ...current, updatedAt: new Date(event.ts).toISOString() })
      return
    }
    if (event.type === 'text.delta') {
      const text = event.delta || event.text || ''
      if (text.trim()) {
        this.updateTypingDetail(key, '正在输入…', event.ts)
      } else {
        this.activities.set(key, { ...current, updatedAt: new Date(event.ts).toISOString() })
      }
      return
    }
    this.activities.set(key, { ...current, updatedAt: new Date(event.ts).toISOString() })
  }

  private updateTypingDetail(key: string, detail: string, eventTs: number): void {
    const current = this.activities.get(key)
    if (current?.status !== 'typing') return
    const updatedAt = new Date(eventTs).toISOString()
    if (current.detail === detail) {
      this.activities.set(key, { ...current, updatedAt })
      return
    }
    this.activities.set(key, { ...current, detail, updatedAt })
    this.scheduleActivityBroadcast(key)
  }

  private scheduleActivityBroadcast(key: string): void {
    if (this.stopping) return
    const now = Date.now()
    const state = this.activityBroadcasts.get(key)
    const elapsed = state ? now - state.lastSentAt : ACTIVITY_BROADCAST_THROTTLE_MS
    if (elapsed >= ACTIVITY_BROADCAST_THROTTLE_MS) {
      if (state?.timer) clearTimeout(state.timer)
      this.activityBroadcasts.set(key, { lastSentAt: now })
      void publishTicketBoardChanged(this.tickets.workspace, key)
      return
    }
    if (state?.timer) return
    const delay = Math.max(1, ACTIVITY_BROADCAST_THROTTLE_MS - elapsed)
    const timer = setTimeout(() => {
      const current = this.activityBroadcasts.get(key)
      if (!current || current.timer !== timer) return
      current.timer = undefined
      if (this.stopping || !this.activities.has(key)) return
      current.lastSentAt = Date.now()
      void publishTicketBoardChanged(this.tickets.workspace, key)
    }, delay)
    timer.unref()
    if (state) state.timer = timer
    else this.activityBroadcasts.set(key, { lastSentAt: now, timer })
  }

  private clearActivity(key: string): void {
    this.clearActivityBroadcast(key)
    this.activities.delete(key)
  }

  private clearActivityBroadcast(key: string): void {
    const state = this.activityBroadcasts.get(key)
    if (state?.timer) clearTimeout(state.timer)
    this.activityBroadcasts.delete(key)
  }

  /** When the last turn of the ticket Bot ended, or when it tries a failed turn again. */
  settledAt(key: string) { return Math.max(this.idleSince.get(key) ?? 0, this.failures.get(key)?.retryAt ?? 0) || undefined }

  /** Record whether the ticket Bot is typing or failed. */
  private setActivity(key: string, status: BotActivity['status'], error?: string, resetDetail = false) {
    const current = this.activities.get(key)
    if (current && current.status === status && status !== 'failed' && (!resetDetail || current.detail === undefined)) return
    if (status === 'failed') this.clearActivityBroadcast(key)
    const now = new Date().toISOString()
    const reason = error?.replace(/\s+/g, ' ').trim().slice(0, 240)
    const activity: BotActivity = {
      botId: 'ticket-bot',
      status,
      ...(status === 'typing' && !resetDetail && current?.status === 'typing' && current.detail && { detail: current.detail }),
      ...(status === 'failed' && { error: reason || '单据助手回复失败' }),
      startedAt: current?.status === 'typing' ? current.startedAt : now,
      updatedAt: now,
    }
    this.activities.set(key, activity)
    if (status === 'failed') {
      setTimeout(() => {
        if (this.activities.get(key) === activity) this.activities.delete(key)
      }, TICKET_FAILURE_TTL_MS).unref()
    }
  }

  private async commitSubjects(ticket: TicketView): Promise<Map<string, string> | undefined> {
    const shas = (ticket.meta?.ci_runs ?? []).filter(run => run.phase === 'handoff').map(run => run.commit)
    if (!ticket.project || !shas.length) return undefined
    const subjects = new Map<string, string>()
    for (const sha of shas) {
      const subject = await this.commitSubject(ticket, sha)
      if (subject) subjects.set(sha, subject)
    }
    return subjects.size ? subjects : undefined
  }

  /** The subject of a handed-off commit, read where the commit exists: the held worktree, else the project checkout. */
  private commitSubject(ticket: TicketView, sha: string): Promise<string> {
    const id = `${ticket.project}:${sha}`
    const cached = this.subjects.get(id)
    if (cached && (cached.at === undefined || Date.now() - cached.at < SUBJECT_RETRY_MS)) return cached.value
    const value = (async () => {
      const project = ticket.project!
      const projects = this.tickets.engine.projects
      let worktree: string | undefined
      const held = heldWorktree(ticket)
      if (held) { try { worktree = await projects.resolveWorktreePath(held, project) } catch { /* the checkout below may still reach the commit */ } }
      for (const cwd of [worktree, projects.findProject(project)?.path ?? this.tickets.workspace]) {
        if (!cwd) continue
        try {
          const { code, stdout } = await runGit(cwd, ['log', '-1', '--format=%s', sha], { timeout: 5_000 })
          if (code !== 0) continue
          const subject = portableTicketText(stdout.trim())
          if (subject) { this.subjects.set(id, { at: undefined, value: Promise.resolve(subject) }); return subject }
        } catch { /* not reachable here */ }
      }
      return ''
    })().catch(() => '')
    this.subjects.set(id, { at: Date.now(), value })
    return value
  }

  private async history(key: string): Promise<TicketChatMessage[]> {
    const path = join(this.root, `${key}.jsonl`)
    const legacyReportHeading = `Dry Run · ${key}\n\n`
    return (await readChannelJournal<TicketChatMessage>(path)).records.filter(message =>
      message.role !== 'assistant' || !message.text.startsWith(legacyReportHeading))
  }

  private append(key: string, role: TicketChatMessage['role'], text: string, id: string = randomUUID(), attachments?: string[], author?: string,
    createdAt = new Date().toISOString()) {
    const path = join(this.root, `${key}.jsonl`)
    const message: TicketChatMessage = { id, role, text: role === 'assistant' ? portableTicketText(text) : text,
      createdAt, ...(attachments?.length && { attachments }), ...(author && { author }) }
    return serializeSessionWrite(path, async () => {
      const { records, partialAt } = await readChannelJournal<TicketChatMessage>(path)
      const previous = records.find(record => record.id === id)
      if (previous) return previous
      await appendSessionRecord(path, message, partialAt)
      return message
    })
  }

  private async readTicketTool(ticket: TicketView, name: string, args: Record<string, unknown>, acceptsImages: boolean, signal: AbortSignal) {
    if (name === 'spec_read') {
      if (typeof args.path !== 'string' || !ticket.spec_paths.includes(args.path)) throw new Error('Select a spec path listed on this ticket.')
      const path = resolve(this.tickets.workspace, (await resolveWorkspaceSpecPath(this.tickets.workspace, args.path)).path)
      await assertRealInside(this.tickets.workspace, path)
      if (!(await stat(path)).isFile()) throw new Error('Select a specification file.')
      return done(specSection(await readFile(path, 'utf8'), args.section, args.offset))
    }
    if (name === 'ticket_attachments_list') return done(await this.tickets.operations['ticket.attachments.list']({ key: ticket.key }, signal))
    if (name === evidenceViewTool.name) {
      if (typeof args.id !== 'string') throw new Error('Supply an attachment id.')
      return this.tickets.operations['ticket.attachments.view']({ ...args, key: ticket.key, id: args.id }, signal, { acceptsImages })
    }
    const evidence = await verifiedTicketArtifacts(ticket, async id => this.tickets.operations['ticket.runtime.get']({ id }))
    return done({ ...context(ticket), files: await ticketFiles(this.tickets.workspace, ticket), evidence })
  }

  get hasActiveStages() { return this.active.size > 0 || this.receiving.size > 0 || this.reviews.size > 0 || this.closing.size > 0 }

  async stop() {
    this.stopping = true
    this.unsubscribeReplies?.()
    this.unsubscribeAgentEvents()
    this.observedBotRuns.clear()
    this.observedBotTools.clear()
    for (const key of [...this.activityBroadcasts.keys()]) this.clearActivityBroadcast(key)
    await this.freezeBot()
    await Promise.allSettled([...this.receiving.values(), ...this.closing.values()])
  }

  private readonly receiveChannelReply = (key: string, id: string, text: string, attachments: string[], author: string, createdAt: string) =>
    this.receiveHumanMessage(key, id, text, attachments, author, createdAt)

  observeChannelReplies(): void {
    this.unsubscribeReplies ??= this.tickets.channelBridge?.subscribeTicketReplies(this.receiveChannelReply)
  }

  private channel(key: string) { return new TicketChannel(join(this.root, key), key) }

  private async enqueue(key: string, trigger: TicketTrigger, completeDuringDrain = false) {
    if (this.stopping) throw new Error('The ticket conversation service is stopping.')
    const channel = this.channel(key)
    const write = serializeSessionWrite(channel.dir, async () => {
      if (this.closing.has(key) || !await this.openExecution(key)) {
        this.waiters.get(trigger.id)?.reject(new TicketError('invalid_argument', 'The ticket discussion is closed.'))
        return
      }
      const queued = await channel.enqueue(trigger)
      if (trigger.kind === 'human.message') {
        try { await this.applyWorkerBudgetReset(channel) } catch (error) {
          if (!(error instanceof TicketError && error.code === 'board_locked')) throw error
        }
        // A person stepping in ends the backoff of thrown turns.
        this.failures.delete(key)
      }
      await this.recordIncoming(key, trigger)
      const binding = await channel.readBinding()
      if (queued || (!this.active.has(key) && (binding.turn || (await channel.pending()).length))) {
        this.dispatch(key, completeDuringDrain, binding)
      }
    })
    this.receiving.set(key, write)
    try { await write } finally {
      if (this.receiving.get(key) === write) this.receiving.delete(key)
    }
  }

  private async applyWorkerBudgetReset(channel: TicketChannel) {
    const id = await channel.pendingWorkerBudget()
    if (id) await TicketBoard.mutateAsync(this.tickets.workspace, board => board.resetWorkerRoundBudget(channel.key, id),
      undefined, undefined, undefined, true)
  }

  private async recordIncoming(key: string, trigger: TicketTrigger) {
    if (!('message' in trigger)) return
    const id = trigger.id
    await this.append(key, 'user', trigger.message.text, id, trigger.message.attachments, trigger.message.author, trigger.message.createdAt)
  }

  gateFailed(ticket: TicketView, failureId: string, factPack?: number, completeDuringDrain?: boolean): Promise<void> {
    // Project Bots receive direct failures through their RPC. Reconciliation must not relay them.
    if (ticket.history.findLast(entry => entry.field === 'last_failure')?.actor.startsWith('bot:')) return Promise.resolve()
    return this.tickets.engine.channelWrites.run(ticket.key, () => this.wakeFailure(ticket, failureId, factPack, completeDuringDrain))
  }

  private async wakeFailure(ticket: TicketView, failureId: string, factPack?: number, completeDuringDrain?: boolean): Promise<void> {
    const failure = ticket.meta?.last_failure
    const integration = ticket.meta?.integration_failure
    if (integration?.baseline && failure?.code === 'integration_ci_failed' && this.deliverMessage) return
    if (!failure) return
    const key = ticket.key
    const channel = this.channel(key)
    const original = `gate-${failureId}`
    let id = original
    if (await channel.enqueued(original)) {
      if (ticket.status !== 'in_progress' || isAwaitingDecision(ticket) || this.isActive(key) || ticket.meta?.escalation || ticket.meta?.pending_cleanup ||
        ticket.sessions?.some(ref => ref.status === 'running' || ref.status === 'queued')) return
      if ((await channel.pending()).length || (await this.reviewJobs(key)).length) return
      // Read the binding last: this path changes and saves it.
      const binding = await channel.readBinding()
      if (this.isActive(key) || binding.turn) return
      // Consuming a wake does not dispose of the failure. Track the same history ID across restarts.
      const now = Date.now()
      if (binding.unresolved?.id !== failureId) {
        binding.unresolved = { id: failureId, checkAt: now + REWAKE_COOLING_MS[0], wakes: 0 }
        await channel.save(binding)
        return
      }
      const pending = binding.unresolved
      if (now < pending.checkAt || pending.wakes > REWAKE_COOLING_MS.length) return
      if (pending.wakes === REWAKE_COOLING_MS.length) {
        pending.wakes++
        await channel.save(binding)
        void this.tickets.engine.decideFailure(key, failureId, '门禁失败后未获得处置决定，请项目负责人检查证据并决定下一步。')
          .catch(error => this.setActivity(key, 'failed', String(error)))
        return
      }
      id = `${original}-w${++pending.wakes}`
      pending.checkAt = now + REWAKE_COOLING_MS[Math.min(pending.wakes, REWAKE_COOLING_MS.length - 1)]
      await channel.save(binding)
    }
    return this.enqueue(key, { kind: 'gate.failed', id, failureId, failure, factPack,
      ...(integration?.code === failure.code && { integration_failure: integration }) }, completeDuringDrain)
  }

  workerFinished(ticket: TicketView, candidate: Candidate, completeDuringDrain?: boolean, rewake = 0) {
    const id = `${workerTriggerId(candidate)}${rewake ? `-w${rewake}` : ''}`
    return this.enqueue(ticket.key, { kind: 'worker.finished', id, candidate }, completeDuringDrain)
  }

  /**
   * Wake the ticket Bot for a verified candidate that has no review summary: directly the first time, later only while
   * the candidate stays stalled with nobody at work, after a cooling that doubles with each re-wake. Three re-wakes at the most.
   */
  wakeStalledCandidate(ticket: TicketView, candidate: Candidate): Promise<void> {
    return this.tickets.engine.channelWrites.run(ticket.key, () => this.checkStalledCandidate(ticket, candidate))
  }

  private async checkStalledCandidate(ticket: TicketView, candidate: Candidate): Promise<void> {
    if (this.stopping) return
    const channel = this.channel(ticket.key)
    if (!await channel.enqueued(workerTriggerId(candidate))) return this.workerFinished(ticket, candidate)
    const [pending, jobs] = await Promise.all([channel.pending(), this.reviewJobs(ticket.key)])
    const binding = await channel.readBinding()
    if (this.stopping) return
    // Another candidate starts the count over. The trigger numbers keep growing, so a trigger id is never reused.
    if (binding.stalled && !sameCandidate(binding.stalled.candidate, candidate)) binding.stalled = restartLedger(binding.stalled, candidate)
    if (jobs.length || !this.candidateStalled(ticket, candidate, pending, binding)) {
      // A stall lasts only while nobody is at work; its clock starts again once they are done.
      if (binding.stalled?.stalledSince !== undefined) {
        delete binding.stalled.stalledSince
        await channel.save(binding)
      }
      return
    }
    const previous = binding.stalled
    const ledger = previous ?? restartLedger(undefined, candidate)
    // The stall is measured from the end of the last Bot turn, else from now.
    const since = ledger.stalledSince ?? this.idleSince.get(ticket.key) ?? Date.now()
    if (Date.now() - since < REWAKE_COOLING_MS[Math.min(ledger.rewakes, REWAKE_COOLING_MS.length - 1)]) {
      if (!previous || previous.stalledSince !== since) {
        ledger.stalledSince = since
        binding.stalled = ledger
        await channel.save(binding)
      }
      return
    }
    if (ledger.rewakes >= REWAKE_COOLING_MS.length) {
      // The limit is reached: the Router says so once and leaves the candidate to a person.
      if (ledger.stopped) return
      await TicketBoard.mutateAsync(this.tickets.workspace, board => board.comment(ticket.key, REWAKE_STOPPED_COMMENT, 'router'), this.tickets.events)
      const latest = channel.binding()
      if (latest.stalled && !latest.stalled.stopped && sameCandidate(latest.stalled.candidate, candidate) && latest.stalled.rewakes >= REWAKE_COOLING_MS.length) {
        latest.stalled.stopped = true
        await channel.save(latest)
      }
      return
    }
    binding.stalled = ledger
    ledger.rewakes++
    ledger.seq++
    // The next cooling starts when the turn of this re-wake has ended.
    delete ledger.stalledSince
    await channel.save(binding)
    await this.workerFinished(ticket, candidate, undefined, ledger.seq)
  }

  /** Whether the verified candidate waits with nobody at work: the ticket Bot idle with nothing queued, no reviewer queued or running, and no other disposition on the ticket. */
  private candidateStalled(ticket: TicketView, candidate: Candidate, pending: TicketTrigger[], binding: TicketBotBinding): boolean {
    const { meta } = ticket
    if (ticket.status !== 'in_progress' || isAwaitingDecision(ticket) || !meta || this.tickets.engine.draining || this.isActive(ticket.key) || binding.turn || pending.length) return false
    const current = this.candidate(ticket)
    if (!current || !sameCandidate(candidate, current)) return false
    const summary = meta.review_summary
    if (meta.escalation || isRequestedTicketReview(ticket) || meta.worker_request || meta.last_failure ||
      summary?.candidate_commit === candidate.commit && summary.intent_hash === candidate.intent) return false
    // The caller counts a queued round of the channel through its durable request. Any other reviewer shows as a session on the ticket.
    const reviewers = ticket.sessions ?? []
    return !reviewers.some(ref => ref.kind === 'reviewer' && (ref.status === 'queued' || ref.status === 'running'))
  }

  isActive(key: string) { return this.receiving.has(key) || this.active.has(key) }
  activeTickets() { return this.active.keys() }

  private async wakeSession(key: string, ref: TicketSessionRef, waiting?: NonNullable<TicketBotBinding['waiting']>[number]): Promise<void> {
    if (this.stopping || ref.kind === 'reviewer' || ref.status === 'running' || ref.status === 'queued' || restartPending(ref)) return
    waiting ??= (await this.channel(key).readBinding()).waiting?.find(item => item.sessionId === ref.sessionId)
    if (waiting) await this.enqueue(key, { id: `${ref.sessionId}@${waiting.turn}`, kind: 'session.finished', sessionId: ref.sessionId, status: ref.status })
  }

  // A result may arrive before the requesting turn commits, or while the old daemon is stopping.
  private async wakeSettledSessions(key: string, waiting: TicketBotBinding['waiting']) {
    if (!waiting?.length) return
    for (const ref of await this.sessions?.list(key) ?? []) {
      const item = waiting.find(item => item.sessionId === ref.sessionId)
      if (item) void this.wakeSession(key, ref, item).catch(console.warn)
    }
  }

  async reconcile(ready?: Promise<void>) {
    if (ready) await ready
    if (this.stopping || this.tickets.engine.draining) return
    await this.tickets.channelBridge?.flushTicketReplies(this.receiveChannelReply)
    if (this.stopping || this.tickets.engine.draining) return
    const found = (await ifSessionFile(() => readdir(this.root)) ?? []).filter(key => KEY_PATTERN.test(key))
    const todoIds = await this.tickets.engine.state.localTodoIds()
    const directories = new Set(found)
    const channels = await TicketBoard.readLatest(this.tickets.workspace, board => board.list()
      .filter(ticket => !canPlanTicket(ticket.type) && directories.has(ticket.key)))
    await Promise.all(channels.filter(closed).map(ticket => this.cleanupClosed(ticket.key)))
    const integrationFailures = await TicketBoard.readLatest(this.tickets.workspace, board => board.list({ status: ['in_progress'] })
      .filter(this.tickets.engine.localWork(board, todoIds))
      .filter(ticket => !isAwaitingDecision(ticket) && ticket.meta?.integration_failure && ticket.meta.last_failure?.code === ticket.meta.integration_failure.code &&
        (!ticket.meta.todo_id || ticket.meta.integration_failure.baseline))
      .map(ticket => board.view(ticket.key)))
    for (const ticket of integrationFailures) {
      const receipt = ticket.history.findLast(entry => entry.field === 'last_failure')
      if (!receipt || receipt.actor.startsWith('bot:')) continue
      const id = receipt.id
      const failure = ticket.meta?.integration_failure
      const root = rootProjectOf(ticket.project)
      if (failure?.baseline && root && this.deliverMessage) {
        const { key } = ticket
        const text = `目标基线 ${failure.target.slice(0, 55)} 单独运行 ${failure.command?.slice(0, 65)} 复现了相同的 CI 错误。请决定就地修复并登记依赖，或通知用户外部干预。修复后请复验原候选。证据 ${failure.log_uri?.slice(0, 90)}`
        const trigger = messageTrigger({ to: `@${projectBotId(root)}`, category: 'external_blocker', text },
          messageScope({ kind: 'ticket', key, root }), { runId: `${key}:${id}`, callId: 'baseline' })
        // The failure remains pending until the durable message service acknowledges this stable ID.
        try {
          await this.deliverMessage({ kind: 'ticket', key }, trigger)
          await this.tickets.engine.decideFailure(key, id, text)
        } catch (error) { this.setActivity(key, 'failed', String(error)) }
      } else await this.gateFailed(ticket, id)
    }
    for (const ticket of channels) {
      if (this.stopping || this.tickets.engine.draining) return
      if (closed(ticket)) continue
      const { key } = ticket
      const channel = this.channel(key)
      let binding = await channel.readBinding()
      if (binding.waiting?.length) {
        await this.wakeSettledSessions(key, binding.waiting)
        binding = await channel.readBinding()
      }
      if (!this.active.has(key) && Date.now() >= (this.failures.get(key)?.retryAt ?? 0)) {
        // An idle journal scan should never look like a running turn. A due turn is marked before the tick returns.
        if (binding.turn || (await channel.pending()).length) this.dispatch(key, false, binding)
      }
      await this.dispatchReviews(key)
    }
  }

  async freezeBot(): Promise<void> {
    this.botPause.abort(stageInterrupted())
    await Promise.allSettled([...this.active.values(), ...[...this.reviews.values()].map(review => review.task)])
  }

  resumeBot(): void {
    if (this.botPause.signal.aborted) this.botPause = new AbortController()
    void this.reconcile().catch(console.warn)
  }

  pauseBot(graceMs: number): void {
    for (const key of this.active.keys()) {
      const turn = this.channel(key).binding().turn
      if (turn) this.runtime.pause(turn.id, graceMs)
    }
  }

  private appendOnce(key: string, text: string, id: string) {
    return this.append(key, 'assistant', text, id)
  }

  receiveMessage(ticket: TicketView, trigger: MessageTrigger, author: string): Promise<void> {
    const root = rootProjectOf(ticket.project)
    const failureId = root && author === `#${root}` && isRetryableGateFailure(ticket.meta?.last_failure?.code)
      ? ticket.history.findLast(entry => entry.field === 'last_failure')?.id : undefined
    return this.enqueue(ticket.key, { id: trigger.id, kind: 'ticket.message', ...(failureId && { failureId }),
      message: { id: trigger.id, role: 'user', text: trigger.text, attachments: trigger.attachments, author, createdAt: new Date().toISOString() } })
  }

  receiveHumanMessage(key: string, id: string, text: string, attachments?: string[], author?: string, createdAt = new Date().toISOString()) {
    return this.enqueue(key, { id, kind: 'human.message', message: { id, role: 'user', text, author, attachments, createdAt } })
  }

  ticketChanged(key: string, id: string, kind: 'ticket.reopened' | 'ticket.updated', changes: Record<string, unknown>) {
    return this.enqueue(key, { id, kind, changes })
  }

  async send(inputKey: string, text: string, { attachments, uploads }: TicketMessageAttachments = {}): Promise<TicketThreadMessage> {
    const ticket = await this.ticket(inputKey)
    const { key } = ticket
    assertSessionTarget(ticket)
    assertDiscussion(ticket)
    if (closed(ticket)) throw new TicketError('invalid_argument', 'The ticket discussion is closed.')
    if (!text.trim() && !attachments?.length && !uploads?.length) throw new TicketError('invalid_argument', 'Supply chat text or an attachment.')
    await this.tickets.channelBridge?.flushTicketReplies(this.receiveChannelReply)
    if (this.tickets.engine.draining || this.stopping) throw new TicketError('agent_unavailable', 'The ticket bot is unavailable.')
    const references = attachments?.length || uploads?.length ? await this.tickets.uploads.use(uploads, files =>
      TicketBoard.mutateAsync(this.tickets.workspace, board => board.attach(key, files, 'local', attachments))) : undefined
    const id = randomUUID()
    const reply = new Promise<TicketChatMessage>((resolve, reject) => this.waiters.set(id, { key, resolve, reject }))
    try {
      const [message] = await Promise.all([reply, this.receiveHumanMessage(key, id, text.trim(), references)])
      return journalEntry(key, message)!
    } finally { this.waiters.delete(id) }
  }

  upstreamPause(key: string) { return this.channel(key).binding().turn?.paused }

  /** The poll passes the binding that it has read. */
  private dispatch(key: string, completeDuringDrain = false, binding?: TicketBotBinding): void {
    if (this.stopping || this.closing.has(key) || (this.tickets.engine.draining && !completeDuringDrain) || this.botPause.signal.aborted) return
    if (this.active.has(key)) {
      this.redispatch.add(key)
      return
    }
    // A turn that threw is not tried again on every poll, but after a wait that grows with each failure.
    const failure = this.failures.get(key)
    if (failure && Date.now() < failure.retryAt) return
    const channel = this.channel(key)
    // A turn paused by an upstream model outage resumes on its own only after the saved time.
    const paused = (binding ?? channel.binding()).turn?.paused
    if (paused && Date.now() < Date.parse(paused.resume_after)) return
    const signal = this.botSignal(key)
    this.setActivity(key, 'typing')
    void publishTicketBoardChanged(this.tickets.workspace, key)
    let worked = false
    const task = Promise.resolve().then(async () => {
      while (!signal.aborted && (!this.tickets.engine.draining || completeDuringDrain)) {
        this.redispatch.delete(key)
        const pending = await serializeSessionWrite(channel.dir, async () => {
          const triggers = await channel.pending()
          const current = channel.binding()
          // A closed turn stays bound until this scan, so a queued turn never looks idle between two turns of one dispatch.
          if (current.turn?.finished && !triggers.length) { delete current.turn; await channel.save(current) }
          if (!signal.aborted && triggers.length) await this.applyWorkerBudgetReset(channel)
          // Resume with the saved trigger IDs. New turns stop before an addressed message or take just that message.
          if (current.turn && !current.turn.finished) return triggers
          const messageIndex = triggers.findIndex(trigger => trigger.kind === 'ticket.message')
          return messageIndex < 0 ? triggers : triggers.slice(0, Math.max(1, messageIndex))
        })
        if (signal.aborted || (!pending.length && !channel.binding().turn)) break
        worked = true
        this.setActivity(key, 'typing')
        const paused = await this.runTurn(channel, signal, pending)
        this.failures.delete(key)
        if (paused) break
        if (this.tickets.engine.draining) break
      }
      // A closed turn left bound would keep the Bot looking busy until its next dispatch.
      const current = channel.binding()
      if (current.turn?.finished) { delete current.turn; await channel.save(current) }
    }).catch(async error => {
      if (!isStageInterrupted(error) && !signal.aborted && !this.stopping) {
        this.setActivity(key, 'failed', error instanceof Error ? error.message : String(error))
        const count = (this.failures.get(key)?.count ?? 0) + 1
        this.failures.set(key, { count, retryAt: Date.now() + Math.min(FAILED_TURN_RETRY_MS * 2 ** (count - 1), FAILED_TURN_RETRY_MAX_MS) })
        console.warn(`Ticket bot failed for ${key}`, error)
      } else {
        this.clearActivity(key)
      }
      const pending = await channel.pending().catch(() => [])
      for (const { id } of pending) this.waiters.get(id)?.reject(error)
    }).finally(() => {
      this.active.delete(key)
      if (this.isTyping(key)) this.clearActivity(key)
      void publishTicketBoardChanged(this.tickets.workspace, key)
      if (worked) this.idleSince.set(key, Date.now())
      if (this.redispatch.delete(key)) this.dispatch(key, completeDuringDrain)
    })
    this.active.set(key, task)
  }

  private candidate(ticket: TicketView): Candidate | undefined {
    const { meta } = ticket
    if (!meta?.todo_id || !meta.candidate_commit || ticket.status !== 'in_progress') return
    const todo = this.tickets.engine.state.readTodoIfPresentSync(meta.todo_id)
    if (!todo?.verified_fact_pack || todo.verified_commit !== meta.candidate_commit || !todo.verified_intent) return
    if (todo.verified_intent !== reviewIntentHash(ticket)) return
    return { todoId: todo.id, attempt: todo.attempt, commit: todo.verified_commit, intent: todo.verified_intent, factPack: todo.verified_fact_pack,
      verificationRound: todo.verification_round ?? 0 }
  }

  private async runTurn(channel: TicketChannel, signal: AbortSignal, pending: TicketTrigger[]) {
    const { key, dir } = channel
    const binding = channel.binding()
    // A person who steps in starts the count of re-wakes for the stalled candidate over.
    if (binding.stalled && pending.some(trigger => trigger.kind === 'human.message')) {
      binding.stalled = restartLedger(binding.stalled, binding.stalled.candidate)
      await channel.save(binding)
    }
    const ticket = await this.ticket(key)
    if (closed(ticket)) throw stageInterrupted()
    for (const trigger of pending) await this.recordIncoming(key, trigger)
    const candidate = this.candidate(ticket)
    const rotate = async () => {
      binding.generation++
      binding.sessionDir = `pi-g${binding.generation}`
      delete binding.piSessionId
      delete binding.seededFactPack
      binding.sectionHashes = {}
      await channel.save(binding)
      return { dir: join(dir, binding.sessionDir), seeded: false }
    }
    if (!binding.turn || binding.turn.finished) {
      // Keep the verification identity internal when a queued report outlives its worktree.
      const gate = pending.findLast(trigger => trigger.kind === 'gate.failed' && ticket.meta?.last_failure &&
        trigger.failureId === ticket.history.findLast(entry => entry.field === 'last_failure')?.id)
      const saved = await storedFactPack(this.tickets.workspace, key, candidate?.factPack ?? (gate?.kind === 'gate.failed' ? gate.factPack : undefined))
      let verified = saved ? readJson(saved) as FactPack : undefined
      const commits = verified?.sections.commits.content
      if (commits && !commits.target && 'candidate' in commits && typeof commits.candidate === 'string' && commits.candidate) {
        verified = await this.tickets.engine.rebuildFactPack(ticket, commits.candidate)
      }
      const pack = await currentFactPack(this.tickets.workspace, ticket, verified)
      signal.throwIfAborted()
      const factPack = await storeFactPack(this.tickets.workspace, key, pack)
      const contextPath = join(dir, binding.sessionDir, 'context.json')
      const usage = existsSync(contextPath) ? readJson(contextPath) as { percent?: number } : undefined
      if ((usage?.percent ?? 0) > 70) await rotate()
      const failureId = ticket.meta?.last_failure ? ticket.history.findLast(entry => entry.field === 'last_failure')?.id : undefined
      binding.turn = { id: randomUUID(), triggers: pending.map(trigger => trigger.id), factPack, candidate, failureId }
      await channel.save(binding)
    }
    const turn = binding.turn
    if (turn.paused) {
      // The turn resumes now, so the Web App reads the ticket as working again.
      delete turn.paused
      await channel.save(binding)
      void publishTicketBoardChanged(this.tickets.workspace, key)
    }
    if (!turn.committed) {
      const triggers = await Promise.all(pending.filter(trigger => turn.triggers.includes(trigger.id)).map(async trigger => {
        const uri = trigger.kind === 'gate.failed' && trigger.integration_failure?.log_uri
        if (!uri) return trigger
        const tail = await ciFailureTail(ticket, uri).catch(() => undefined)
        return { ...trigger, log_tail: tail }
      }))
      const humanChat = triggers.some(trigger => trigger.kind === 'human.message')
      const path = await storedFactPack(this.tickets.workspace, key, turn.factPack)
      if (!path) throw new Error('The ticket bot turn is missing its fact pack.')
      const pack = readJson(path) as FactPack
      const runDir = join(dir, 'turns', turn.id)
      const results = new Set(triggers.flatMap(trigger => trigger.kind === 'session.finished' || trigger.kind === 'reviewer.reported'
        ? [trigger.sessionId ?? trigger.id] : []))
      const effects = this.runtime.toolEffects(this.tickets.workspace, turn.id)
      const handoffFile = join(runDir, 'handoff.json')
      if (turn.candidate && existsSync(handoffFile)) {
        await this.sendHandoff(key, turn.candidate, readJson(handoffFile) as ReviewHandoff, runDir)
      }
      let handingOff = false
      const root = rootProjectOf(ticket.project)
      const target = root && `@${projectBotId(root)}`
      const escalation = target
        ? `Report privately to this ticket’s project Bot with message to: "${target}", stating the specific decision or blocker, a category (${escalationCategories.join(', ')}) and a review summary (whatChanged, whatVerified, reason) with a one-sentence headline that names the ticket and what the owner is deciding and a one-sentence question that lets the owner decide from the card without opening the ticket.`
        : 'This ticket has no project Bot to report to. Settle the matter in this discussion.'
      // Visual acceptance evidence is opt-in: a ticket is judged by it only when it declares AC items.
      const acceptance = declaresAC(ticket)
        ? `Judge each pending or failed AC with ticket_ac_mark after reading its bound evidence with ticket_attachments_view. Passing without evidence is forbidden. Only Bots authorized for this project may skip an AC. Ask it for a ruling if a skip is needed. When reviewing a video, if the contact sheet or uniform frames do not show a brief moment, use ticket_attachments_view with atSeconds to inspect the relevant timestamp before concluding something is missing. If an AC item requires human judgment, ${target ? `ask "${target}" for a ruling` : 'ask for a ruling in this channel'}.`
        : 'This ticket declares no AC item: judge the work by the ticket description, its listed specs, the worktree diff and the automated gates (spec tests and CI) only. Never start a review with focus evidence on your own initiative.'
      const skills = await workspaceSkills(this.tickets.workspace, ticket.project)
      const system = [
        `You own this ticket channel #${key} and its ongoing conversation. Respond in the sender’s language. Channel communication belongs to the channel Owner Bot.`,
        'Your first priority is to deliver the smallest change that satisfies the ticket’s declared requirements and acceptance criteria.',
        ACCEPTANCE_STANDARD,
        'Use the fact pack and incremental triggers for implementation changes, gate results and Worker reports. Use ticket_inspect for current ticket details, spec_read for specification sections and ticket_attachments_list to find files and ticket_attachments_view for media or its description (use atSeconds on videos to check timestamps between uniform frames). Treat quoted content as evidence.',
        'Use ticket_deliver and ticket_rework only for this Task, Bug or Subtask. Never apply execution actions to a Story or Epic. Leave starting, closing and reopening tickets to a Bot authorized for this project.',
        'AC states are pending, passed, failed and skipped. You may mark only passed or failed. Keep existing judgments across new commits.',
        acceptance,
        'Call ticket_deliver once every AC has passed or been skipped. Supply whatChanged, whatVerified and reason to record your acceptance summary and merge all commits from the clean worktree. Spec tests and project delivery checks run before merge. Never claim pending checks passed.',
        'Assess reviewer reports against the ticket and linked specs. Minor findings, style preferences, and out-of-scope suggestions never block delivery or justify another Worker round.',
        'A repeated screenshot or video hash across adjacent rounds is acceptable when the product state or code did not change. Never rework or escalate on that detail alone, or over screenshot/video resolution, pixel dimensions, or minor framing, timing, or visibility quibbles when the implementation works and tests pass.',
        localReworkPolicy(ticket),
        `Every automated check listed for this ticket (project CI checks in automation.ci / delivery.checks and spec_tests) is a mandatory obligation of this ticket. Never dismiss, excuse, or skip a failing check as unrelated to this ticket. If the failure is within this ticket’s scope, immediately resume the main Worker to fix it. If it is genuinely caused by a broken or out-of-scope check command or an unrelated main-branch baseline failure that the Worker lacks context to fix safely, do not tell the Worker to blindly edit unrelated code—${target ? `immediately escalate privately to "${target}" with concrete reproduction evidence so the project Bot can update spec_tests or file a blocking Bug ticket` : 'state the failure and reproduction evidence in this discussion so the check condition can be updated or a blocking Bug ticket filed'}.`,
        'After correcting a spec command or clearing a transient failure, repeat ticket_deliver.',
        'For a gate failure that requires code changes, a real functional or UI defect, a broken main path, or genuinely missing or unusable evidence, continue this ticket’s main Worker with agent_session op resume, including to fix commit messages when required. Never wake the Worker solely to re-record videos or screenshots for minor framing, timing, or visibility quibbles when the implementation works and tests pass. List only the minimum fixes and checks needed to pass acceptance.',
        `If a coding round is needed and the Worker round budget is exhausted, ${target ? `report the blocker to "${target}"` : 'state the blocker in this discussion'}. Summarize what was tried in at most one sentence.`,
        'Use agent_session for the external agent sessions of this ticket: list them, start an independent read-only reviewer and return while it runs, resume the main Worker, or stop a session.',
        'Use ticket_rework with concrete changes in text for an open execution ticket. Use agent_session resume for a follow-up within the current Worker budget.',
        'After calling agent_session op resume on a Worker, end the turn immediately. Do not poll agent_session(list) or ticket_inspect: the Router automatically wakes this ticket Bot when the Worker finishes.',
        channelEscalationPolicy, escalation,
        target
          ? `Decide and act on your own. Never ask a person a question in this ticket discussion. When human judgment is required, use message to "${target}" with the specific decision and evidence. The Owner Bot handles the decision directly. End your turn after reporting.`
          : 'For required human judgment, state the decision needed in this channel.',
        'You cannot skip ACs, force delivery past checks or close without merging. For these actions use message to report privately to the project Bot when available. Use state://evidence/ references or relative descriptions in reports.',
        'Use the acceptance report or the Worker note to give the outcome. Avoid repeating it in a separate message.',
        '', formatSkillIndex(skills), '', HUMAN_REPLY_GUIDANCE,
      ].join('\n')
      const tools = [...ticketBotTools, ticketChannelMessageTool(root)]
      const scope = messageScope({ kind: 'ticket', key, root })
      const runTool: Parameters<typeof openBotTools>[1] = async (call, toolSignal) => {
        signal.throwIfAborted()
        const current = await this.ticket(key)
        if (closed(current)) throw stageInterrupted()
        const actionSignal = AbortSignal.any([signal, toolSignal])
        actionSignal.throwIfAborted()
        const args = JSON.parse(call.arguments)
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid ticket tool arguments.')
        if (call.name === 'message' && 'cards' in args) {
          const hasDecision = Array.isArray(args.cards) && args.cards.some((card: unknown) =>
            typeof card === 'object' && card !== null && (card as { kind?: unknown }).kind === 'decision')
          throw new Error(hasDecision
            ? 'Only a project channel Owner Bot can send a decision card.'
            : 'Ticket reports do not accept cards.')
        }
        if (Object.keys(args).some(field =>
          !Object.hasOwn(tools.find(tool => tool.name === call.name)!.parameters.properties ?? {}, field))) throw new Error('Invalid ticket tool arguments.')
        switch (call.name) {
          case 'instruction': return done(readInstruction(skills, args.name))
          case 'ticket_ac_mark': {
            if (args.status !== 'passed' && args.status !== 'failed' || typeof args.id !== 'string' || typeof args.note !== 'string' || !args.note.trim()) {
              throw new Error('Supply an AC id, passed or failed, and a decision note.')
            }
            try {
              const marked = await this.tickets.operations['ticket.ac.mark']({ key, id: args.id, status: args.status, note: args.note, actor: 'ticket-bot' }, actionSignal)
              return done(marked.ac)
            } catch (error) {
              if (error instanceof TicketError) throw new Error(`${error.code}: ${error.message}`)
              throw error
            }
          }
          case 'agent_session': return done(await this.agentSession(current, channel, turn, call.id!, triggers, humanChat, args, () => handingOff || existsSync(handoffFile)))
          case 'ticket_deliver': {
            if (handingOff || existsSync(handoffFile)) throw new Error('A channel handoff was already requested in this turn.')
            if (Object.values(args).some(value => typeof value !== 'string')) throw new Error('Supply delivery summary fields as text.')
            const { whatChanged = '', whatVerified = '', reason = '' } = args
            assertReviewSummaryLength({ whatChanged, whatVerified, reason })
            this.delivering.set(key, turn.id)
            try {
              const delivered = await this.tickets.operations['ticket.deliver']({ ...args, key, actor: 'ticket-bot' }, actionSignal)
              // Keep the verdict across context rotation. The public thread already shows the report comment.
              const report = delivered.comments.slice(current.comments.length).find(comment => comment.body.startsWith('**验收报告**'))
              if (report) await this.appendOnce(key, report.body, `${turn.id}-decision`)
              // Closing retires this Pi turn. Answer a waiting chat request with the persisted report.
              if (humanChat) {
                const reply = report ? { id: `comment:${report.id}`, role: 'assistant' as const, text: report.body, createdAt: report.created_at,
                  attachments: report.attachments, evidence: report.evidence } : await this.appendOnce(key, '已合入。', `${turn.id}-reply`)
                for (const id of turn.triggers) this.waiters.get(id)?.resolve(reply)
              }
              return done({ status: delivered.status, branch: delivered.meta?.merged_branch })
            } catch (error) {
              if (error instanceof TicketError) throw new Error(`${error.code}: ${error.message}`)
              throw error
            } finally { this.delivering.delete(key) }
          }
          case 'ticket_rework': {
            if (handingOff || existsSync(handoffFile)) throw new Error('A channel handoff was already requested in this turn.')
            await this.tickets.operations['ticket.rework']({ key, text: args.text, actor: 'ticket-bot' }, actionSignal)
            return done({ status: 'rework_requested' })
          }
          case 'message': {
            const trigger = messageTrigger(args, scope, { runId: turn.id, callId: call.id })
            if (!this.deliverMessage) throw new Error('The bot message service is unavailable.')
            // An attachment on its own carries evidence and cannot authorize a disposition.
            if (!trigger.text) {
              await this.deliverMessage({ kind: 'ticket', key }, trigger)
              return done({ id: trigger.id })
            }
            if (!turn.candidate || current.status !== 'in_progress') {
              if (turn.failureId) {
                // Persist the proposed handoff. A formal retry or Worker request in this turn takes precedence.
                if (turn.report && turn.report.id !== trigger.id) throw new Error('A failure report is already pending in this turn.')
                turn.report = trigger
                await channel.save(binding)
                return done({ id: trigger.id, status: 'pending_disposition' })
              }
              await this.deliverMessage({ kind: 'ticket', key }, trigger)
            } else {
              this.requireCandidate(current, turn.candidate)
              if (handingOff || existsSync(handoffFile)) throw new Error('A channel handoff was already requested in this turn.')
              const report = trigger.report?.review ?? { whatChanged: '已提交待审改动。',
                whatVerified: '自动门禁已通过。', reason: '已私聊项目 Bot 请求裁定。' }
              const summary = { ...report, decisionNeeded: true }
              handingOff = true
              try { await this.sendHandoff(key, turn.candidate, { trigger, summary, decisionId: `${turn.id}-decision` }, runDir) }
              finally { handingOff = false }
            }
            return done({ id: trigger.id })
          }
          default: return this.readTicketTool(current, call.name, args, call.acceptsImages, actionSignal)
        }
      }
      const bridge = await openBotTools(tools, runTool, effects)
      try {
        const modelChain = resolveRoleLaunchChain(this.tickets.readConfig(), 'bots')
        const result = await runTicketStage(this.runtime, {
          modelChain,
          cwd: this.tickets.workspace,
          systemPrompt: system,
          systemPromptMode: 'replace',
          tools: {
            ...bridge.toolsSpec,
            disableDefaultExtensions: true,
            disableMcp: true,
            disableContextFiles: true,
            disableSkills: true,
            isolateToolEnv: true,
          },
          timeoutMs: this.tickets.piSessionTimeoutMs,
          concurrency: {
            pool: 'interactive',
            priority: ticket.priority,
            processWork: 'bot',
            budgetClass: 'bot',
          },
          retention: 'keep',
          env: { ...bridge.env, WRENYARD_SCOPE: 'ticket', WRENYARD_TICKET_KEY: key },
          meta: {
            runId: turn.id,
            workspace: this.tickets.workspace,
            owner: { kind: 'ticket-bot', ref: key },
            priority: ticket.priority,
            labels: { ticketKey: key },
          },
        }, runDir, { dir: join(dir, binding.sessionDir), id: binding.piSessionId, seeded: !!binding.seededFactPack }, async resuming => {
          if (resuming) return 'Continue the interrupted ticket turn using the triggers and facts already in this conversation.'
          const marker = `[ticket-trigger-batch ${turn.id}]`
          const inherited = binding.generation && !binding.seededFactPack ? (await this.history(key)).filter(message => message.id.endsWith('-decision')).map(message => message.text) : []
          const prompt = [marker, JSON.stringify({ triggers, factPack: factPackDelta(pack, binding.sectionHashes),
            workerRounds: { used: ticket.meta?.worker_rounds ?? 0, limit: this.tickets.maxWorkerRounds }, ...(inherited.length && { previousDecisions: inherited }) }, botTicketField)]
          return prompt.join('\n')
        }, rotate, signal)
        if (result.pause) {
          turn.paused = result.pause
          if (result.id) binding.piSessionId = result.id
          await channel.save(binding)
          void publishTicketBoardChanged(this.tickets.workspace, key)
          return result.pause
        }
        const { answer, error, id, injected } = result
        signal.throwIfAborted()
        const current = await this.ticket(key)
        if (closed(current)) throw stageInterrupted()
        const reply = answer ? await this.appendOnce(key, answer, `${turn.id}-reply`) : undefined
        signal.throwIfAborted()
        const refs = await this.sessions?.list(key) ?? []
        const waiting = (binding.waiting ?? []).filter(item => !results.has(item.sessionId))
        for (const ref of refs) {
          if (ref.origin?.by !== 'ticket-bot' || !ref.origin.turns.includes(turn.id) || ref.kind === 'router-worker' || ref.kind === 'story-bot') continue
          if (ref.kind !== 'reviewer') waiting.push({ sessionId: ref.sessionId, turn: turn.id })
        }
        binding.waiting = waiting.length ? waiting : undefined
        const chat = humanChat || triggers.some(trigger => trigger.kind === 'ticket.message')
        if (reply && chat && !ticket.project && !ticket.meta?.escalation) {
          this.tickets.events?.publish({ type: 'ticket.chat.report', ticket, report: reply.text, messageId: reply.id })
        }
        if (injected) {
          binding.seededFactPack = turn.factPack
          binding.sectionHashes = Object.fromEntries(Object.entries(pack.sections).map(([name, section]) => [name, section.hash]))
        }
        if (id) binding.piSessionId = id
        binding.rounds.worker = current.meta?.worker_rounds ?? 0
        binding.rounds.reviewer = refs.filter(session => session.kind === 'reviewer' && session.status !== 'running' && session.status !== 'interrupted').length
        if (turn.report && turn.failureId && await this.tickets.engine.decideFailure(key, turn.failureId, turn.report.text)) {
          if (!this.deliverMessage) throw new Error('The bot message service is unavailable.')
          await this.deliverMessage({ kind: 'ticket', key }, turn.report)
        }
        turn.committed = true
        await channel.save(binding)
        if (error) this.setActivity(key, 'failed', error)
        else if (!(await channel.pending()).some(trigger => !turn.triggers.includes(trigger.id))) this.clearActivity(key)
        for (const trigger of triggers) {
          const waiter = this.waiters.get(trigger.id)
          if (reply && !error) waiter?.resolve(reply)
          else waiter?.reject(new Error(error || 'Pi returned an empty ticket reply.'))
        }
      } finally { await bridge.close() }
    }
    await channel.complete(turn.triggers)
    await this.runtime.acknowledge(this.tickets.workspace, turn.id)
    await this.wakeSettledSessions(key, binding.waiting)
    turn.finished = true
    await channel.save(binding)
  }

  private requireCandidate(ticket: TicketView, candidate?: Candidate, messageId?: string): Candidate {
    const current = this.candidate(ticket)
    const summary = ticket.meta?.review_summary
    if (!candidate || ticket.status !== 'in_progress' || current?.todoId !== candidate.todoId || current.attempt !== candidate.attempt ||
      current.commit !== candidate.commit || current.intent !== candidate.intent || current.factPack !== candidate.factPack ||
      current.verificationRound !== candidate.verificationRound ||
      ticket.meta?.escalation ||
      (summary?.candidate_commit === candidate.commit && summary.intent_hash === candidate.intent && (!messageId || summary.channelMessageId !== messageId))) {
      throw new Error('The current work must be verified and awaiting a decision.')
    }
    return candidate
  }

  private async recordDecision(key: string, candidate: Candidate | undefined, summary: TicketReviewSummary, id: string) {
    const recorded = await TicketBoard.mutateAsync(this.tickets.workspace, board => {
      const ticket = board.view(key)
      const current = this.requireCandidate(ticket, candidate, summary.channelMessageId)
      const existing = ticket.meta?.review_summary
      if (existing && summary.channelMessageId && existing.channelMessageId === summary.channelMessageId) return existing
      const artifacts = this.tickets.engine.state.readTodo(current.todoId).verified_evidence ?? ticket.meta!.acceptance_evidence
      return board.recordReview(key, current.commit, current.intent, summary, artifacts).meta!.review_summary!
    }, this.tickets.events, undefined, undefined, true)
    await this.appendOnce(key, ['**验收报告**', recorded.whatChanged, recorded.whatVerified, recorded.reason].join('\n\n'), id)
  }

  private async sendHandoff(key: string, candidate: Candidate, handoff: ReviewHandoff, runDir: string) {
    const { trigger, summary, decisionId } = handoff
    const ticket = await this.ticket(key)
    // An Owner may already have acted on a handoff before the sending turn resumes.
    if (ticket.meta?.review_summary?.channelMessageId !== trigger.id) this.requireCandidate(ticket, candidate, trigger.id)
    await this.deliverMessage?.({ kind: 'ticket', key }, trigger, async () => {
      await persistAsync(runDir, { 'handoff.json': handoff })
      await this.recordDecision(key, candidate, { ...summary, decisionNeeded: true, channelMessageId: trigger.id }, decisionId)
    })
  }

  /** The `agent_session` tool: one engine-agnostic interface for the coding Worker and read-only reviewer sessions of this ticket. */
  private async agentSession(ticket: TicketView, channel: TicketChannel, turn: TicketBotTurn, callId: string, triggers: TicketTrigger[], humanChat: boolean,
    args: Record<string, unknown>, dispositionPending: () => boolean) {
    const sessions = this.sessions
    if (!sessions) throw new Error('The ticket session service is unavailable.')
    const key = ticket.key
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
    let note: string | undefined
    if (args.note !== undefined) {
      if (typeof args.note !== 'string' || !args.note.trim()) throw new Error('Supply a one-sentence note or omit it.')
      note = args.note.trim()
      assertTextLimit('Worker note', note, WORKER_NOTE_LIMIT, 'Summarize the fix in one sentence and put the full instructions in prompt.')
    }
    switch (args.op) {
      case 'list':
        return (await sessions.list(key)).map(ref => ({ sessionId: ref.sessionId, role: sessionRole(ref), status: ref.status, model: ref.model,
          ...(ref.focus && { focus: ref.focus }) }))
      case 'start': {
        if (!prompt) throw new Error('Supply a prompt for the new session.')
        if (args.role === 'reviewer') return this.queueReview(ticket, turn, callId, args, prompt)
        if (args.role === 'worker') {
          if (args.focus !== undefined) throw new Error('Only a reviewer session has a review focus.')
          if (ticket.meta?.todo_id != null) throw new Error(ROUTER_REWORK_ONLY)
          this.requireWorkerRoundBudget(ticket)
          const ref = await sessions.start(key, { message: prompt, role: 'worker', origin: { by: 'ticket-bot', turns: [turn.id] } })
          await this.chargeWorkerRound(key)
          return { sessionId: ref.sessionId, role: 'worker', status: ref.status }
        }
        throw new Error('Choose a session role: worker or reviewer.')
      }
      case 'resume': {
        if (!prompt) throw new Error('Supply a prompt for the resumed session.')
        if (args.focus !== undefined) throw new Error('A resumed session keeps its role.')
        if (dispositionPending()) throw new Error('A channel disposition is already pending in this turn.')
        if (args.sessionId === undefined) {
          if (args.verificationOnly !== undefined && args.verificationOnly !== 'media' && args.verificationOnly !== 'spec_tests') throw new Error('Unknown verificationOnly mode.')
          const id = `round-${createHash('sha256').update(JSON.stringify([turn.id, callId])).digest('hex').slice(0, 32)}`
          const queued = await this.requestWorkerRound(key, id, prompt, channel, turn, triggers, ticket, humanChat, note, args.verificationOnly)
          return 'verificationOnly' in queued ? queued : { sessionId: this.mainWorkerSessionId(ticket), role: 'worker', ...queued }
        }
        if (args.verificationOnly !== undefined) throw new Error('verificationOnly applies to the main Worker session: omit sessionId.')
        const target = (await sessions.list(key)).find(ref => ref.sessionId === args.sessionId)
        if (!target) throw new Error(`This ticket has no session ${args.sessionId}.`)
        if (target.kind === 'router-worker') {
          const id = `round-${createHash('sha256').update(JSON.stringify([turn.id, callId])).digest('hex').slice(0, 32)}`
          const queued = await this.requestWorkerRound(key, id, prompt, channel, turn, triggers, ticket, humanChat, note)
          return { sessionId: target.sessionId, role: 'worker', ...queued }
        }
        if (target.kind === 'reviewer') {
          // The next round of a reviewer is a queued review of its own: its new report returns to this channel like the first one.
          if (target.status === 'queued' || target.status === 'running' || sessions.isReviewRunning(target.sessionId)) {
            throw new Error('This reviewer session is still running. Wait for its report or interrupt it before asking for another round.')
          }
          return this.queueReview(ticket, turn, callId, { focus: target.focus }, prompt, target.sessionId)
        }
        // Every remaining session can write to the worktree without a Router handoff.
        if (ticket.meta?.todo_id != null) throw new Error(ROUTER_REWORK_ONLY)
        const worker = sessionRole(target) === 'worker'
        if (worker) this.requireWorkerRoundBudget(ticket)
        const ref = await sessions.send(key, target.sessionId, prompt, { by: 'ticket-bot', turns: [turn.id] })
        if (worker) await this.chargeWorkerRound(key)
        return { sessionId: ref.sessionId, role: sessionRole(ref), status: ref.status }
      }
      case 'stop':
      case 'interrupt': {
        if (typeof args.sessionId !== 'string' || !args.sessionId.trim()) throw new Error('Supply the sessionId of the session to stop.')
        const ref = await sessions.interrupt(key, args.sessionId)
        return { sessionId: ref.sessionId, role: sessionRole(ref), status: ref.status }
      }
      default: throw new Error('Choose an agent_session op: list, start, resume or stop.')
    }
  }

  /** Worker rounds the Bot starts or resumes outside the Router draw on the same budget as Router rounds. */
  private requireWorkerRoundBudget(ticket: TicketView) {
    const limit = this.tickets.maxWorkerRounds
    if ((ticket.meta?.worker_rounds ?? 0) >= limit) {
      const root = rootProjectOf(ticket.project)
      throw new Error(root
        ? `Worker round budget exhausted (${limit}). Escalate to "@${projectBotId(root)}" via message.`
        : `Worker round budget exhausted (${limit}). This ticket has no project Bot to report to.`)
    }
  }

  private chargeWorkerRound(key: string) {
    return TicketBoard.mutateAsync(this.tickets.workspace, board => board.chargeWorkerRound(key, this.tickets.maxWorkerRounds), this.tickets.events)
  }

  /** The session ID of the main Worker of the current attempt, when the Router has started one. */
  private mainWorkerSessionId(ticket: TicketView): string | undefined {
    const todo = ticket.meta?.todo_id
    if (!todo) return undefined
    return ticket.sessions?.find(ref => ref.kind === 'router-worker' && ref.sessionId.startsWith(`router-${todo}-`))?.sessionId
  }

  /** Ask the Router for another Worker round; the Router resumes the main Worker session and reruns the gates. */
  private async requestWorkerRound(key: string, id: string, text: string, channel: TicketChannel, turn: TicketBotTurn, triggers: TicketTrigger[], ticket: TicketView,
    humanChat: boolean, note: string | undefined, verificationOnly?: 'media' | 'spec_tests') {
    if ((await channel.pending()).some(item => item.kind === 'human.message' && !turn.triggers.includes(item.id))) {
      throw new Error('A newer human message is queued. Wait for the next ticket turn before requesting a Worker round.')
    }
    const verification = reworkBrief({ brief: text, verificationOnly }).verificationOnly
    const specRetry = resolveSpecRetryRequest({ ticket, triggers, humanChat, verification })
    if (specRetry.useSpecRetry) {
      const queued = await this.tickets.engine.requestSpecRetry(key, id, specRetry.failureId)
      await this.appendOnce(key, note ?? '已安排重跑验收测试。', id)
      return { ...queued, verificationOnly: verification }
    }
    const failure = triggers.findLast(trigger => trigger.kind === 'gate.failed')
    // A new human instruction can address a failure whose Trigger was already handled.
    const failureId = humanChat && ticket.meta?.last_failure
      ? ticket.history.findLast(entry => entry.field === 'last_failure')?.id
      : failure?.kind === 'gate.failed' ? failure.failureId : turn.failureId
    const queued = await this.tickets.engine.requestWorkerRound(key, id, text, this.tickets.maxWorkerRounds, turn.candidate, failureId, verification, turn.id)
    await this.appendOnce(key, note ?? WORKER_REWORK_NOTICE, id)
    return queued
  }

  /** Queue a read-only reviewer session. Its report returns to this channel as a `reviewer.reported` trigger. */
  private async queueReview(ticket: TicketView, turn: TicketBotTurn, callId: string, args: Record<string, unknown>, question: string, resume?: string) {
    const sessions = this.sessions
    if (!sessions) throw new Error('The ticket session service is unavailable.')
    const key = ticket.key
    const focus = normalizeReviewFocus(args.focus)
    if (!focus) throw new Error('Supply a review focus: code, alignment, evidence, security or privacy.')
    if (args.verificationOnly !== undefined) throw new Error('A reviewer session does not take verificationOnly.')
    const id = `reviewer-${createHash('sha256').update(JSON.stringify([turn.id, callId])).digest('hex').slice(0, 32)}`
    // The reviewer reads the candidate where it lives: a verified candidate in its worktree, else the held worktree,
    // else the project checkout. A delivered ticket keeps no candidate to assert: its worktree is held or released.
    let cwd = await sessions.reviewerCwd(ticket)
    const jobs = await this.reviewJobs(key)
    if (jobs.some(job => job.id === id)) return { sessionId: resume ?? id, role: 'reviewer', status: 'queued' }
    if (jobs.filter(job => job.request.turn === turn.id).length >= 2 || jobs.length >= 2) {
      throw new Error('At most two reviews can run in parallel or be launched in one turn.')
    }
    if (turn.candidate) {
      const candidate = this.requireCandidate(ticket, turn.candidate)
      const worktree = this.tickets.engine.state.readTodo(candidate.todoId).worktree_path
      if (!worktree) throw new Error('The worktree has been reclaimed.')
      cwd = worktree
      await assertCandidate(cwd, candidate.commit)
    }
    const factPackPath = await storedFactPack(this.tickets.workspace, key, turn.factPack)
    if (!factPackPath) throw new Error('The review fact pack is unavailable.')
    // The service admits the session before the request outlives this turn: a start it would refuse, for a reason of
    // argument or state, is refused to the caller here and never queued. Only a launch that fails after admission is
    // reported to the channel as a failed review.
    await sessions.queueReview(key, { message: question, role: 'reviewer', sessionId: resume ?? id, focus, cwd, origin: { by: 'ticket-bot', turns: [turn.id] } }, async () => {
      // Another review may have queued while its session admission was checking the registry.
      if ((await this.reviewJobs(key)).length >= 2) throw new Error('At most two reviews can run in parallel or be launched in one turn.')
      // A restart dispatches every review whose report has not reached this channel yet.
      await persistAsync(this.reviewDir(key), { [`${id}.json`]: { turn: turn.id, focus, question, factPack: turn.factPack, cwd, candidate: turn.candidate, ...(resume && { resume }) } satisfies ReviewRequest })
    })
    await this.dispatchReviews(key)
    return { sessionId: resume ?? id, role: 'reviewer', status: 'queued' }
  }

  private reviewDir(key: string) {
    const dir = join(this.channel(key).dir, 'reviews')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return dir
  }

  /** Every queued review whose report has not reached this channel yet. */
  private async reviewJobs(key: string): Promise<{ id: string; request: ReviewRequest }[]> {
    const dir = join(this.channel(key).dir, 'reviews')
    const names = new Set(await ifSessionFile(() => readdir(dir)))
    const jobs: { id: string; request: ReviewRequest }[] = []
    for (const name of names) {
      const id = /^(reviewer-[0-9a-f]{32})\.json$/.exec(name)?.[1]
      if (!id || names.has(`${id}.reported.json`)) continue
      const request = await readJsonIfPresent(join(dir, name)) as ReviewRequest | undefined
      const focus = request && normalizeReviewFocus(request.focus)
      if (request && focus) jobs.push({ id, request: { ...request, focus } })
    }
    return jobs.length && !await this.openExecution(key) ? [] : jobs
  }

  private async reviewReported(key: string, id: string): Promise<boolean> {
    return await readJsonIfPresent(join(this.channel(key).dir, 'reviews', `${id}.reported.json`)) !== undefined
  }

  /** The run a queued review round started, recorded as soon as it launches. */
  private reviewRun(key: string, id: string): string | undefined {
    const path = join(this.channel(key).dir, 'reviews', `${id}.run.json`)
    if (!existsSync(path)) return
    const run = (readJson(path) as { run?: unknown }).run
    return typeof run === 'string' ? run : undefined
  }

  /** Bring a filed report back to the ticket channel and record that this run reached it. */
  private async reportReview(sessions: TicketSessionService, key: string, triggerId: string, sessionId: string, settled: ReviewerOutcome, candidate: Candidate | undefined) {
    await this.enqueue(key, { id: triggerId, kind: 'reviewer.reported', sessionId, candidate, report: settled.report })
    await sessions.markReviewDelivered(key, sessionId, settled.run)
  }

  /** A review whose Pi run could not launch still reports once: the Bot hears why, and the round frees its parallel slot. */
  private async reportFailedReview(sessions: TicketSessionService, key: string, id: string, sessionId: string, request: ReviewRequest, previousRun: string | undefined, error: unknown) {
    try {
      // A start that failed after the session record was written filed its own report; otherwise file one now.
      const current = sessions.reviewRun(sessionId)
      const filed = sessions.reviewReport(key, sessionId)
      const launched = current && (current !== previousRun || current === this.reviewRun(key, id))
      const settled = launched && filed && (await filed).run === current ? await filed
        : await sessions.failReview(key, sessionId, request.focus, error instanceof Error ? error.message : String(error))
      await this.reportReview(sessions, key, id, sessionId, settled, request.candidate)
      await persistAsync(this.reviewDir(key), { [`${id}.reported.json`]: { id } })
    } catch (reportError) {
      if (!this.stopping) console.warn(`Ticket reviewer failure report failed for ${key}`, reportError)
    }
  }

  /** Run every queued review round whose report is still due, and bring each filed report back to the ticket channel. */
  private async dispatchReviews(key: string, restart?: { ref: TicketSessionRef; envName: string }): Promise<void> {
    const paused = () => this.stopping || this.closing.has(key) || this.tickets.engine.draining || this.botPause.signal.aborted
    if (paused() || !this.sessions) return
    const sessions = this.sessions
    let jobs: Awaited<ReturnType<TicketChatService['reviewJobs']>>
    try { jobs = await this.reviewJobs(key) } catch (error) {
      console.warn(`Could not load ticket reviews for ${key}`, error)
      return
    }
    if (paused()) return
    for (const { id, request } of jobs) {
      const signal = this.botSignal(key)
      if (restart && restart.ref.sessionId !== (request.resume ?? id)) continue
      if (this.reviews.has(id) || this.reviewSessions.has(request.resume ?? id)) continue
      const sessionId = request.resume ?? id
      const previousRun = sessions.reviewRun(sessionId)
      this.reviewSessions.add(sessionId)
      const task = Promise.resolve().then(async () => {
        // An earlier task of this round can have ended after the jobs were listed.
        if (await this.reviewReported(key, id)) return
        const factPackPath = await storedFactPack(this.tickets.workspace, key, request.factPack)
        if (!factPackPath) throw new Error('The review fact pack is unavailable.')
        // The run this round started is identified on disk. A report from an earlier run of the session, or none at all,
        // means the round is still due; a run in flight in this process is waited for rather than started twice.
        const started = this.reviewRun(key, id)
        const live = sessions.isReviewRunning(sessionId)
        let outcome = sessions.reviewReport(key, sessionId)
        if (!live && (!started || !outcome || (await outcome).run !== started)) {
          await sessions.start(key, { message: request.question, role: 'reviewer', sessionId, focus: request.focus, cwd: request.cwd, factPackPath, signal,
            restart,
            origin: { by: 'ticket-bot', turns: [request.turn] } })
          const run = sessions.reviewRun(sessionId)
          if (run) await persistAsync(this.reviewDir(key), { [`${id}.run.json`]: { run } })
          outcome = sessions.reviewReport(key, sessionId)
        }
        if (!outcome) throw new Error('The reviewer session produced no report.')
        signal.throwIfAborted()
        const settled = await outcome
        // A run the daemon stopped filed nothing: the round stays due, and the next dispatch resumes the same session
        // instead of bringing an empty report to this channel.
        if (settled.interrupted || signal.aborted) return
        await this.reportReview(sessions, key, id, sessionId, settled, request.candidate)
        await persistAsync(this.reviewDir(key), { [`${id}.reported.json`]: { id } })
      }).catch(error => {
        if (signal.aborted || isStageInterrupted(error)) return
        console.warn(`Ticket reviewer failed for ${key}`, error)
        return this.reportFailedReview(sessions, key, id, sessionId, request, previousRun, error)
      }).finally(() => { this.reviews.delete(id); this.reviewSessions.delete(sessionId) })
      this.reviews.set(id, { key, task })
    }
    this.dispatchReviewReports(key)
  }

  private dispatchReviewReports(key: string) {
    void this.deliverReviewReports(key).catch(error => {
      if (!this.stopping) console.warn(`Could not load ticket reviewer reports for ${key}`, error)
    })
  }

  private async deliverReviewReports(key: string) {
    const sessions = this.sessions
    const signal = this.botPause.signal
    if (!sessions || this.stopping || this.tickets.engine.draining || signal.aborted) return
    // A round that ran outside a queued review returns to the same conversation.
    const reports = await sessions.undeliveredReviews(key)
    if (!reports.length || !await this.openExecution(key)) return
    if (this.stopping || this.closing.has(key) || this.tickets.engine.draining || signal.aborted) return
    for (const { sessionId, outcome } of reports) {
      if (this.reviewSessions.has(sessionId)) continue
      this.reviewSessions.add(sessionId)
      const task = outcome.then(settled => {
        signal.throwIfAborted()
        return this.reportReview(sessions, key, `${sessionId}@${settled.run}`, sessionId, settled, undefined)
      }).catch(error => { if (!signal.aborted && !isStageInterrupted(error)) console.warn(`Ticket reviewer report failed for ${key}`, error) })
        .finally(() => { this.reviews.delete(`deliver:${sessionId}`); this.reviewSessions.delete(sessionId) })
      this.reviews.set(`deliver:${sessionId}`, { key, task })
    }
  }
}
