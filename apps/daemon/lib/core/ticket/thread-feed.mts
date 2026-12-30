import type { EvidenceCardPayload } from '@wrenyard/protocol/channel'
import { proposalSummary } from '@wrenyard/protocol/channel'
import { isEndedTicketSessionStatus, TICKET_AC_STATUSES, shownTransition, ticketEventText, ticketSessionTitle, type TicketSessionLink, type TicketThreadEvent } from '@wrenyard/protocol/common'
import type { TicketChatMessage, TicketThreadMessage } from '../../protocol/methods/ticket-session.mts'
import { ticketSessionRounds, type AcceptanceArtifactMeta, type TicketComment, type TicketHistoryEntry, type TicketSessionContinuation, type TicketSessionRef, type TicketSessionStatus, type TicketView } from './types.mts'

export interface ThreadSources {
  /** Journal records of the ticket channel. */
  journal: readonly TicketChatMessage[]
  sessions?: readonly TicketSessionRef[]
  /** Commit subjects by full sha. */
  subjects?: ReadonlyMap<string, string>
}

type Timed = { at: number; seq: number; message: TicketThreadMessage };

/** Repair rounds recorded before they were retired: a repair Bot report or the notice that announced one. */
const RETIRED_REPAIR = /^(?:Auto-repair|Commit hygiene repair) \d+\/\d+ · |^(?:合入遇到冲突|交付检查未通过)，正在修复并复测/
const WORKTREE_REBASE_NOTICE = /^(?:已自动变基至 \S+@[a-f0-9]{7,40}（|目标分支 \S+@[a-f0-9]{7,40} 已前进 \d+ 个提交，)/
/** A worktree reclaimed this close to a merge is implied by the merge and leaves the thread. */
const MERGE_IMPLIES_RECLAIM_MS = 120_000
const ROUND_EVENT_WINDOW_MS = 120_000

function systemEvent(id: string, createdAt: string, event: TicketThreadEvent): TicketThreadMessage {
  return { id, authorId: 'system', authorKind: 'system', text: ticketEventText(event), event, createdAt }
}

function displayName(authorId: string): string {
  if (authorId === 'user') return '你'
  return authorId === 'ticket-bot' ? '单据助手' : authorId
}

/** A journal record as the thread shows it. Returns nothing for records that live elsewhere (review reports). */
export function journalEntry(key: string, record: TicketChatMessage, evidence: ReadonlyMap<string, AcceptanceArtifactMeta> = new Map()): TicketThreadMessage | undefined {
  if (record.role === 'assistant' && record.text.startsWith(`Dry Run · ${key}\n\n`)) return undefined
  if (record.id.endsWith('-decision')) return undefined
  if (record.role === 'system') return systemEvent(record.id, record.createdAt, systemComment(record.text))
  if (record.role === 'assistant' && (record.id.startsWith('repair-') || RETIRED_REPAIR.test(record.text))) {
    return systemEvent(record.id, record.createdAt, { kind: 'archived', summary: record.text })
  }
  const authorId = record.role === 'assistant' ? 'ticket-bot' : !record.author || /^(?:user|local|human)$/.test(record.author) ? 'user' : record.author
  const artifacts = (record.attachments ?? []).flatMap(ref => record.evidence?.find(item => item.uri === ref) ?? evidence.get(ref) ?? [])
  const base = { id: record.id, createdAt: record.createdAt, authorId, authorKind: authorId === 'user' ? 'user' as const : 'bot' as const, authorName: displayName(authorId),
    text: record.text }
  return authorId === 'ticket-bot' && artifacts.length
    ? { ...base, cards: [evidenceCard(key, '验收证据', artifacts)] }
    : { ...base, attachments: (record.attachments ?? []).filter(ref => !evidence.has(ref) && !ref.startsWith('state://')) }
}

function evidenceCard(ticketKey: string, title: string, artifacts: readonly AcceptanceArtifactMeta[]): EvidenceCardPayload {
  return { kind: 'evidence', ticketKey, summary: title,
    artifacts: artifacts.map(({ uri, kind }) => ({ uri, mediaType: kind === 'video' ? 'video' : 'image' })) }
}

function commentAuthor(author: string): { authorId: string; authorName: string } {
  if (author === 'ticket-bot' || /^story-bot:/.test(author)) return { authorId: 'ticket-bot', authorName: '单据助手' }
  const project = /^bot:(.+)-bot$/.exec(author)
  if (project) return { authorId: `#${project[1]}`, authorName: `#${project[1]}` }
  if (author.startsWith('planner:')) return { authorId: author, authorName: '规划员' }
  if (author.startsWith('worker:')) return { authorId: author, authorName: '执行员' }
  if (author.startsWith('reviewer:')) return { authorId: author, authorName: '评审员' }
  if (author.startsWith('bot:')) return { authorId: author, authorName: author }
  return { authorId: 'user', authorName: '你' }
}

/** System comments carry one finished fact each; their text is the daemon's own record. */
function systemComment(body: string): TicketThreadEvent {
  const merged = /^已合入 (\S+) @([a-f0-9]{7,40})。$/.exec(body)
  if (merged) return { kind: 'merged', target: `${merged[1]}@${merged[2].slice(0, 7)}` }
  const created = /^工作树已创建(?:[ ：]+`?([^`\s。]+)`?)?[。]?$/.exec(body)
  if (created) return { kind: 'worktree', action: 'created', branch: created[1] ?? '' }
  const retained = /^工作树已回收，未合入的分支 `([^`]+)` 保留。$/.exec(body)
  if (retained) return { kind: 'worktree', action: 'removed', branch: retained[1], kept: true }
  if (/^合入 (\S+) 时变基冲突：/.test(body)) return { kind: 'integration_failed', code: 'integration_conflict', summary: body }
  const failed = /^合入 (\S+) 前 CI 未通过：`([^`]+)` /.exec(body)
  if (failed) return { kind: 'integration_failed', code: 'integration_ci_failed', summary: body, command: failed[2] }
  return { kind: 'notice', summary: body }
}

function commentEntry(key: string, comment: TicketComment): TicketThreadMessage | undefined {
  if (comment.author === 'system' || comment.author === 'router') {
    if (WORKTREE_REBASE_NOTICE.test(comment.body)) return
    return systemEvent(`comment:${comment.id}`, comment.created_at, systemComment(comment.body))
  }
  const { authorId, authorName } = commentAuthor(comment.author)
  const artifacts = comment.evidence ?? []
  const report = comment.body.startsWith('**验收报告**')
  return { id: `comment:${comment.id}`, createdAt: comment.created_at, authorId, authorName, authorKind: authorId === 'user' ? 'user' : 'bot', text: comment.body,
    ...(comment.created_tasks && { created_tasks: comment.created_tasks, covered_tasks: comment.covered_tasks }),
    ...(artifacts.length && { cards: [evidenceCard(key, report ? '验收证据' : '交付证据', artifacts)] }),
    ...(authorId === 'user' && comment.attachments?.length && { attachments: comment.attachments.filter(ref => !artifacts.some(item => item.uri === ref)) }) }
}

function historyEvent(ticket: TicketView, entry: TicketHistoryEntry): TicketThreadEvent | undefined {
  if (entry.action === 'transition') {
    const change = shownTransition(entry)
    return change ? { kind: 'status', ...change } : undefined
  }
  if (entry.action !== 'updated') return undefined
  if (entry.field === 'proposals') {
    const submitted = /^Submitted (\S+)$/.exec(entry.summary)
    const resolved = /^(\S+): (accept|reject|stale)$/.exec(entry.summary)
    const proposal = ticket.proposals?.find(item => item.id === (submitted?.[1] ?? resolved?.[1]))
    if (!proposal) return undefined
    return { kind: 'proposal', decision: submitted ? 'submitted' : resolved![2] as 'accept' | 'reject' | 'stale', summary: proposalSummary(proposal, ticket.title) }
  }
  if (entry.field === 'ac' || entry.field === 'e2e' || entry.field === 'story_fields') {
    const mark = /^(?:E2E|AC) (\S+): (\S+)$/.exec(entry.summary)
    const status = TICKET_AC_STATUSES.find(value => value === mark?.[2])
    if (mark && status) {
      const story = entry.field === 'story_fields'
      const title = story ? ticket.story_fields?.acceptance_criteria.find(item => item.id === mark[1])?.then
        : ticket.ac?.find(item => item.id === mark[1])?.title
      if (title) return { kind: 'ac', title, status, ...(story && { story: true }) }
    }
  }
  if (entry.field === 'worktree' && entry.summary === 'Created worktree' && typeof entry.to === 'string') return { kind: 'worktree', action: 'created', branch: entry.to }
  if (entry.field === 'worktree_id' && entry.summary === 'Reclaimed the worktree') return { kind: 'worktree', action: 'removed', branch: '' }
  if (entry.summary === 'Migrated legacy AC items' || entry.summary === 'Migrated legacy E2E items') return { kind: 'notice', summary: '已迁移旧版验收条目' }
  return undefined
}

function buildSessionLink(
  session: TicketSessionRef,
  now: number,
  options: {
    rework: boolean
    status: TicketSessionStatus
    model: string
    createdAt: string
    updatedAt?: string
  },
): TicketSessionLink {
  const { status, model, createdAt, updatedAt, rework } = options
  const started = Date.parse(status === 'queued' ? (updatedAt ?? createdAt) : createdAt)
  const end = status === 'running' || status === 'queued' ? now : (updatedAt ? Date.parse(updatedAt) : NaN)
  const elapsedMs = Number.isFinite(started) && Number.isFinite(end) ? Math.max(0, end - started) : undefined
  return {
    sessionId: session.sessionId,
    title: ticketSessionTitle(session, rework),
    status,
    model,
    createdAt,
    ...(elapsedMs !== undefined && { elapsedMs }),
  }
}

/** Builds the link for the initial run. Once any continuation exists, the initial run stays frozen in its terminal state. */
function initialSessionLink(session: TicketSessionRef, now: number, rework = false): TicketSessionLink {
  if (!session.continuations?.length) {
    return buildSessionLink(session, now, {
      rework,
      status: session.status,
      model: session.model,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    })
  }
  const status: TicketSessionStatus = session.initialStatus && isEndedTicketSessionStatus(session.initialStatus)
    ? session.initialStatus
    : 'completed'
  return buildSessionLink(session, now, {
    rework,
    status,
    model: session.initialModel ?? session.model,
    createdAt: session.createdAt,
    updatedAt: session.initialUpdatedAt,
  })
}

/** Builds an independent link for one continuation run. Earlier continuations stay frozen; the latest tracks live state from its own `createdAt`. */
function continuationSessionLink(
  session: TicketSessionRef,
  run: TicketSessionContinuation,
  isLatest: boolean,
  now: number,
): TicketSessionLink {
  const status: TicketSessionStatus = isLatest
    ? (run.status
      ? (!isEndedTicketSessionStatus(run.status) && isEndedTicketSessionStatus(session.status) ? session.status : run.status)
      : session.status)
    : (run.status && isEndedTicketSessionStatus(run.status) ? run.status : 'completed')
  const updatedAt = isLatest ? (run.updatedAt ?? session.updatedAt) : run.updatedAt
  return buildSessionLink(session, now, {
    rework: true,
    status,
    model: run.model ?? session.model,
    createdAt: run.createdAt,
    updatedAt,
  })
}

type RoundEvent = Extract<TicketThreadEvent, { kind: 'round' }>

function attachSessions(sessions: readonly TicketSessionRef[], replies: TicketThreadMessage[], push: (message: TicketThreadMessage) => void, now: number) {
  const byReplyId = new Map(replies.map(reply => [reply.id, reply]))
  const orderedReplies = replies.filter(reply => reply.text.trim() && !reply.id.startsWith('round-'))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
  const generated = new Set<TicketThreadMessage>()
  const rounds: { at: number; event: RoundEvent }[] = []

  function attach(link: TicketSessionLink, id: string, createdAt: string, turns?: readonly string[], legacyStart = false) {
    const replyIds = turns?.map(turn => `${turn}-reply`) ?? []
    if (!turns || legacyStart) {
      const time = Date.parse(createdAt)
      const original = orderedReplies.find(reply => !replyIds.includes(reply.id) && Date.parse(reply.createdAt) >= time)
      replyIds.push(original?.id ?? `session:${id}`)
    }
    for (const replyId of replyIds) {
      let reply = byReplyId.get(replyId)
      if (!reply) {
        reply = { id: replyId, authorId: 'ticket-bot', authorKind: 'bot', authorName: '单据助手', text: '', createdAt }
        byReplyId.set(replyId, reply)
        generated.add(reply)
      } else if (generated.has(reply) && Date.parse(createdAt) < Date.parse(reply.createdAt)) {
        reply.createdAt = createdAt
      }
      reply.sessions ??= []
      if (!reply.sessions.some(card => card.sessionId === link.sessionId && card.title === link.title && card.createdAt === link.createdAt)) {
        reply.sessions.push(link)
      }
    }
  }

  for (const { session, startsRound, round } of ticketSessionRounds(sessions)) {
    const { sessionId, createdAt, origin, kind } = session
    const legacyRework = kind === 'router-worker' && !startsRound && origin?.by !== 'user'
    const link = initialSessionLink(session, now, legacyRework)
    if (startsRound) {
      const event: RoundEvent = { kind: 'round', round, session: link, absorbed: [] }
      rounds.push({ at: Date.parse(createdAt), event })
      push(systemEvent(`round:${sessionId}`, createdAt, event))
    } else if (kind === 'manual' || origin?.by === 'user') {
      push(systemEvent(`session:${sessionId}`, createdAt, { kind: 'session', session: link }))
    }
    if (origin?.by === 'ticket-bot' || !origin && !startsRound && kind !== 'manual') {
      attach(link, sessionId, createdAt, origin?.by === 'ticket-bot' ? origin.turns : undefined, session.legacyStart)
    }
    const continuations = session.continuations ?? []
    for (let index = 0; index < continuations.length; index++) {
      const run = continuations[index]!
      attach(continuationSessionLink(session, run, index === continuations.length - 1, now), run.runId, run.createdAt, run.origin?.turns)
    }
  }
  for (const reply of generated) push(reply)
  return rounds
}

function absorbRoundEvent(message: TicketThreadMessage, at: number, rounds: readonly { at: number; event: RoundEvent }[]): boolean {
  const { event } = message
  const startsWork = event?.kind === 'status' && event.from === 'todo' && event.to === 'in_progress'
    || event?.kind === 'worktree' && event.action === 'created'
  if (!startsWork) return false
  let closest: RoundEvent | undefined
  let distance = ROUND_EVENT_WINDOW_MS
  for (const round of rounds) {
    const gap = Math.abs(round.at - at)
    if (gap <= distance) { closest = round.event; distance = gap }
  }
  if (!closest) return false
  closest.absorbed.push(message.text)
  return true
}

/** The commits handed off and the CI commands that did not pass. A passing run is the CI tab's badge, and a rebase its latest target. */
function ciEvents(ticket: TicketView, subjects: ReadonlyMap<string, string> | undefined): TicketThreadMessage[] {
  const out: TicketThreadMessage[] = []
  for (const run of ticket.meta?.ci_runs ?? []) {
    if (run.phase === 'handoff') out.push(systemEvent(`commit:${run.seq}`, run.started_at, { kind: 'commit', sha: run.commit, subject: subjects?.get(run.commit) ?? '' }))
    const failed = run.items.find(item => item.status === 'failed' || item.status === 'timeout')
    if (!failed) continue
    const index = run.items.filter(item => item.source === failed.source).indexOf(failed)
    out.push(systemEvent(`ci:${run.seq}`, run.started_at, { kind: 'ci', phase: run.phase,
      passed: run.items.filter(item => item.status === 'passed').length, total: run.items.length,
      duration_ms: run.items.reduce((sum, item) => sum + item.duration_ms, 0),
      failed: { command: failed.command, source: failed.source, index, ...(failed.status === 'timeout' ? { exit: 'timeout' as const } : failed.exit !== undefined && { exit: failed.exit }) } }))
  }
  return out
}

/** A worktree reclaimed without a retained branch, this close to a merge: the merge line already says it. */
function impliedReclaim(message: TicketThreadMessage, merges: readonly number[]): boolean {
  const { event } = message
  if (event?.kind !== 'worktree' || event.action !== 'removed' || event.kept) return false
  const at = Date.parse(message.createdAt)
  return Number.isFinite(at) && merges.some(mergedAt => Math.abs(at - mergedAt) <= MERGE_IMPLIES_RECLAIM_MS)
}

/**
 * Merges every record of a ticket into one time-ordered thread: speech and
 * cards from people and Bots, one capsule per system fact. Channel decision
 * cards stay in the project channel.
 */
export function ticketThreadFeed(ticket: TicketView, sources: ThreadSources, now = Date.now()): TicketThreadMessage[] {
  const items: Timed[] = []
  let seq = 0
  const push = (message: TicketThreadMessage | undefined) => {
    if (!message) return
    const at = Date.parse(message.createdAt)
    items.push({ at: Number.isFinite(at) ? at : 0, seq: seq++, message })
  }
  const known = new Map<string, AcceptanceArtifactMeta>()
  for (const item of ticket.meta?.acceptance_evidence ?? []) known.set(item.uri, item)
  for (const comment of ticket.comments) for (const item of comment.evidence ?? []) known.set(item.uri, item)
  const recorded = new Set<string>()
  for (const entry of ticket.history) {
    const commented = entry.action === 'commented' ? ticket.comments.find(comment => `Added comment ${comment.id}` === entry.summary) : undefined
    if (commented) recorded.add(commented.id)
    const event = historyEvent(ticket, entry)
    if (event) push(systemEvent(`history:${entry.id}`, entry.timestamp, event))
    push(commented && commentEntry(ticket.key, commented))
  }
  for (const comment of ticket.comments) if (!recorded.has(comment.id)) push(commentEntry(ticket.key, comment))
  const replies: TicketThreadMessage[] = []
  for (const record of sources.journal) {
    if (record.role === 'user' && recorded.has(record.id)) continue
    const message = journalEntry(ticket.key, record, known)
    if (message?.authorId === 'ticket-bot') replies.push(message)
    push(message)
  }
  if (ticket.status === 'done') {
    // System comments are single lines; evidence they mention is still shown by the delivery card below.
    const reported = new Set(ticket.comments.filter(comment => comment.author !== 'system' && comment.author !== 'router')
      .flatMap(comment => [...comment.attachments ?? [], ...comment.evidence?.map(item => item.uri) ?? []]))
    const unreported = (ticket.meta?.acceptance_evidence ?? []).filter(item => !reported.has(item.uri))
    if (unreported.length) {
      const delivered = ticket.history.findLast(entry => entry.to_status === 'done')
      push({ id: 'delivery-evidence', authorId: 'ticket-bot', authorKind: 'bot', authorName: '单据助手', text: '交付证据',
        cards: [evidenceCard(ticket.key, '交付证据', unreported)], createdAt: delivered?.timestamp ?? ticket.updated_at })
    }
  }
  const rounds = attachSessions(sources.sessions ?? ticket.sessions ?? [], replies, push, now)
  for (const event of ciEvents(ticket, sources.subjects)) push(event)
  const ordered = items.sort((a, b) => a.at - b.at || a.seq - b.seq)
    .filter(({ message, at }) => !absorbRoundEvent(message, at, rounds)).map(item => item.message)
  const merges = ordered.flatMap(message => {
    if (message.event?.kind !== 'merged') return []
    const at = Date.parse(message.createdAt)
    return Number.isFinite(at) ? [at] : []
  })
  return ordered.filter(message => !impliedReclaim(message, merges))
}
