import { randomBytes, randomUUID } from 'node:crypto'
import { isRequestedTicketReview, projectBotId, rootProjectOf } from '@wrenyard/protocol/channel'
import { parsePipelineKey } from '@wrenyard/protocol/pipeline'
import type { PlannerState, SyncTaskLists } from '@wrenyard/protocol/workspace'
import { acceptsVerdict, canPlanTicket, currentTicket, currentTicketStatus, isAwaitingDecision, isEndedTicketSessionStatus, isNonLocalBranch, isReviewMedia, isUnpassedAc, shownTransition, TICKET_AC_DECISIONS, ticketStatusDestinations, verifiedTicketArtifacts, type TicketAcDecision, type TicketAcStatus, type TicketDeliveryTarget } from '@wrenyard/protocol/common'
import { assertWorktreeAvailable, RouterStateStore } from '../router/state-store.mts'
import { resolveEnvName } from '../../config/env-name.mts'
import { orderSyncWork } from './sync-plan.mts'
import { DEFAULT_PI_SESSION_TIMEOUT_MS, type WrenyardServiceConfig } from '../../config/types.mts'
import type { SyncIssue, SyncThread, SyncWorkInput } from './types.mts'
import { existsSync, readdirSync, readFileSync, realpathSync, watch, type FSWatcher } from 'node:fs'
import { readdir, realpath } from 'node:fs/promises'
import { setImmediate as yieldToEventLoop, setTimeout as delay } from 'node:timers/promises'
import { fileIdentity, fileIdentityAsync } from '../file-identity.mts'
import { dirname, join } from 'node:path'
import { publishWrenyardEvent } from '../../events/event-bus.mts'
import type { WrenyardEvent } from '../../events/event-types.mts'
import { parseWorktreeMetadataRecord } from '../project/checkout-plan.mts'
import { WORKTREE_METADATA_DIR } from '../storage/legacy-state.mts'
import { discoverProjects, discoverProjectsAsync, hostDisplayName } from '../project/loader.mts'
import { localBranchAsync, type MissingTargetBranch } from '../project/local-branch.mts'
import { resolveProject } from '../project/worktree-driver.mts'
import { sameResolvedPath } from '../../config/worktree-roots.mts'
import { runGit } from '../vcs/git.mts'
import { gitOperationInProgress, gitOperationInProgressAsync } from '../vcs/worktree-state.mts'
import { hostVisibleProjects, isProjectVisible } from '../project/visibility.mts'
import { isLocalPlanner, matchesTicketEnv } from './visibility.mts'
import { selectTicketHost } from './environment.mts'
import { resolveWrenyardAttachmentsDir, resolveWrenyardStateRoot } from '@wrenyard/paths'
import { evidencePathSync } from '@wrenyard/paths/evidence'
import { readChannelEvents, readChannelEventsAsync, ticketCard, type ChannelTicketEvent } from './channel-events.mts'
import { acquireBoardLockAsync, boardTransactionPending, boardWriter, CHANNEL_EVENTS_FILE, KEY_PATTERN, localBoardWriter, persist, persistAsync, readJson, readJsonIfPresent, underLock } from './persistence.mts'
import { commentEvent, escalationEvent, type TicketEvent, type TicketEventBus } from './event-bus.mts'
import { editSpecs, specSummary } from './spec-items.mts'
import { checkEnrichmentUpdate, pendingEnrichment, type EnrichmentRequest } from './enrichment.mts'
import { portableTicketText } from './portable-text.mts'
import { checkDescriptionExpansion, checkHumanInput, checkTicketDescription, checkTicketTitle, normalizeStoryFields, placeholderTitle, projectEpicDescription, projectStoryDescription, validateEpicFields } from './authoring.mts'
import { ticketAttachmentFor, validTicketAttachment, writeTicketAttachment, writeTicketAttachmentAsync, type AttachmentSource, type PreparedTicketUpload } from './attachments.mts'
import { bindTicketACEvidence, evidenceFileId, hasUnpassedAC, migrateTicketAC, portableACNote, pruneDanglingEvidence, retainBoundEvidence, ticketACItems, validTicketAC } from './ac.mts'
import { buildIntentTree, intentHash, intentProgress, isArchivedTicket, isCancelledTicket, reviewIntentHash, storySyncState, syncIssue, syncRoundDeadline, testsPassed,
  type IntentTreeFilter } from './intent-tree.mts'
import { ancestors, executionUnitOf, guardIntent, isAuthorizedBot, isBotDelivery, isHumanActor, requireHuman, storyOf, type BotProjectScope } from './intent.mts'
import { entersReview, exceptionalClose, initialStatus, reopen, transition } from './state-machine.mts'
import type { CommitMessageRules } from '../project/commit-hygiene.mts'
import {
  type EscalationInput, type IntegrationFailure, type TicketAutoResume, type TicketBlockedKind, type TicketCiRun, type TicketFailure, type TicketReviewSummary, type TicketSeverity,
  ACCEPTANCE_MODES, DEFAULT_TICKET_PREFIX, SPEC_TEST_STATUSES, TICKET_BLOCKED_SEVERITY, TICKET_ENRICHMENT_STATUSES, TICKET_PRIORITIES, TICKET_SESSION_KINDS, TICKET_SESSION_STATUSES, TICKET_STATUSES, TICKET_TYPES, TicketError, isTicketReviewFocusSelection, logicalSessionId, mergeTicketSessions, normalizeTicketReviewFocus,
  type AcceptanceArtifactMeta, type CreateInput, type DeliveryInput, type DeliveryResult, type PendingDeliveryCleanup, type ReopenTarget,
  type SpecTestItem, type StoryWorkContext, type Ticket, type TicketAcceptanceSpec, type TicketDeliveryMeta, type TicketEnrichment, type TicketFilter, type TicketHistoryEntry, type TicketLinks, type TicketPipelineFailureLink, type TicketResolution,
  type TicketSessionContinuation, type TicketSessionInput, type TicketSessionRef, type TicketStatus, type TicketSummary, type TicketType, type TicketView, type UpdateInput, type ReworkVerification, type StoryFields, type TicketACItem,
} from './types.mts'

const WORKTREE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export function normalizeKey(input: string): string {
  const key = input.trim()
  if (!/^[a-zA-Z][a-zA-Z0-9]{1,9}-[1-9][0-9]*$/.test(key)) throw new TicketError('invalid_key', `Invalid ticket key '${input}'. Expected a key such as TKT-1.`)
  return key.toUpperCase()
}

function compareTicketKeys(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' })
}

type StoredTicket = Ticket & { sync_plan?: { requested_at: string; sessionId?: string; result: TicketView }; worker_budget_message?: string }

function syncRunning(): never {
  throw new TicketError('sync_running', '规划员正在拆解任务，请等待完成或中断后再提交意见。')
}

const summaries = new WeakMap<StoredTicket, Omit<TicketSummary, 'delivery_target' | 'syncState'>>()

export function acceptanceSummary(items: readonly { status: TicketAcStatus }[] = []) {
  const counts = { passed: 0, failed: 0, pending: 0, skipped: 0, total: items.length }
  for (const item of items) counts[item.status]++
  return counts
}

function summary(ticket: StoredTicket, delivery_target: TicketDeliveryTarget | null): TicketSummary {
  let row = summaries.get(ticket)
  if (!row) {
    const { description, reporter, created_at, comments, history, spec_tests, sync_plan, worker_budget_message, ...fields } = ticket
    const completed_at = ticket.status === 'done' ? history.findLast(entry => entry.to_status === 'done')?.timestamp : undefined
    row = { ...fields, sessions: mergeTicketSessions(ticket.sessions ?? []), comment_count: comments.length, spec_summary: specSummary(spec_tests),
      ...(completed_at && { completed_at }) }
    if (committedTickets.has(ticket)) summaries.set(ticket, row)
  }
  return { ...structuredClone(row), delivery_target, ...(ticket.type === 'story' && { syncState: storySyncState(ticket, Date.now()) }) }
}

function storyTaskBrief({ key, parent, type, title, description, status, story_ac_ids }: Ticket) {
  return { key, parent, type, title, description, status, ...(story_ac_ids ? { story_ac_ids } : {}) }
}

function syncTaskTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase()
}

function revisedList(current: string[], add: string[] = [], remove: string[] = []): string[] {
  return [...new Set([...current, ...add])].filter(value => !remove.includes(value))
}

function validBotOrigin(origin: NonNullable<TicketSessionRef['origin']>): boolean {
  return origin?.by === 'ticket-bot' && Array.isArray(origin.turns) && origin.turns.length > 0 &&
    origin.turns.every(turn => typeof turn === 'string' && !!turn)
}

function validSession(ref: TicketSessionRef | null): boolean {
  return !!ref && typeof ref === 'object' && typeof ref.sessionId === 'string' && (TICKET_SESSION_KINDS as readonly string[]).includes(ref.kind) &&
    TICKET_SESSION_STATUSES.includes(ref.status) && typeof ref.model === 'string' && typeof ref.createdAt === 'string' &&
    typeof ref.updatedAt === 'string' && (ref.piSessionId === undefined || typeof ref.piSessionId === 'string') &&
    (ref.interrupt_reason === undefined || ref.interrupt_reason === 'daemon_restart' && ref.status === 'interrupted') &&
    (ref.restart_count === undefined || Number.isSafeInteger(ref.restart_count) && ref.restart_count >= 0) &&
    (ref.focus === undefined || (ref.kind === 'reviewer' && isTicketReviewFocusSelection(ref.focus))) &&
    (ref.origin === undefined || ref.origin?.by === 'router' || ref.origin?.by === 'user' || (ref.origin?.by === 'bot' && typeof ref.origin.id === 'string') || validBotOrigin(ref.origin)) &&
    (ref.legacyStart === undefined || ref.legacyStart === true) &&
    (ref.initialStatus === undefined || TICKET_SESSION_STATUSES.includes(ref.initialStatus)) &&
    (ref.initialUpdatedAt === undefined || typeof ref.initialUpdatedAt === 'string') &&
    (ref.initialModel === undefined || typeof ref.initialModel === 'string') &&
    (ref.continuations === undefined || Array.isArray(ref.continuations) && ref.continuations.every(run =>
      run && typeof run.runId === 'string' && typeof run.createdAt === 'string' &&
      (run.updatedAt === undefined || typeof run.updatedAt === 'string') &&
      (run.status === undefined || TICKET_SESSION_STATUSES.includes(run.status)) &&
      (run.model === undefined || typeof run.model === 'string') &&
      (run.origin === undefined || validBotOrigin(run.origin))))
}

function stripLegacySpecTimeouts(items: unknown): void {
  if (!Array.isArray(items)) return
  for (const item of items) {
    if (item && typeof item === 'object') delete item.timeout_ms
  }
}

function validEnrichment(value: TicketEnrichment | undefined): boolean {
  return value === undefined || !!value && typeof value === 'object' && TICKET_ENRICHMENT_STATUSES.includes(value.status) &&
    typeof value.requested_at === 'string' &&
    (value.updated_at === undefined || typeof value.updated_at === 'string') &&
    (value.bot_id === undefined || typeof value.bot_id === 'string') &&
    (value.error === undefined || typeof value.error === 'string')
}

function readTicketSync(dir: string, name: string): StoredTicket {
  const path = join(dir, name)
  return parseTicket(path, name, readJson(path))
}

async function readTicket(dir: string, name: string): Promise<StoredTicket> {
  const path = join(dir, name)
  return parseTicket(path, name, await readJsonIfPresent(path))
}

function normalizeLegacyAc<T extends { ac?: TicketACItem[]; story_fields?: StoryFields }>(record: T): T {
  const legacy = record as T & { e2e?: TicketACItem[] }
  if (legacy.e2e !== undefined) {
    if (record.ac === undefined) record.ac = legacy.e2e
    delete legacy.e2e
  }
  if (record.story_fields?.acceptance_criteria) {
    for (const criterion of record.story_fields.acceptance_criteria) {
      for (const item of criterion.evidence ?? []) {
        const legacyItem = item as typeof item & { e2e_id?: string }
        if (legacyItem.e2e_id !== undefined) {
          if (legacyItem.ac_id === undefined) legacyItem.ac_id = legacyItem.e2e_id
          delete legacyItem.e2e_id
        }
      }
    }
  }
  return record
}

function parseTicket(path: string, name: string, record: unknown): StoredTicket {
  const stored = record as StoredTicket | null | undefined
  const ticket = stored && currentRecord(stored)
  const legacyE2E = (ticket as (StoredTicket & { e2e?: TicketACItem[] }) | null | undefined)?.e2e
  if (ticket) normalizeLegacyAc(ticket)
  if (ticket?.key !== name.slice(0, -5) || !TICKET_TYPES.includes(ticket.type) || !TICKET_STATUSES.includes(ticket.status) ||
      (ticket.project != null && typeof ticket.project !== 'string') ||
      (ticket.env !== undefined && typeof ticket.env !== 'string') ||
      (ticket.cancelled_reason !== undefined && ticket.cancelled_reason !== null && typeof ticket.cancelled_reason !== 'string') ||
      (ticket.supersedes !== undefined && ticket.supersedes !== null && typeof ticket.supersedes !== 'string') ||
      (ticket.sessions !== undefined && !(Array.isArray(ticket.sessions) && ticket.sessions.every(validSession))) ||
      (ticket.attachments !== undefined && !(Array.isArray(ticket.attachments) && ticket.attachments.every(item => validTicketAttachment(ticket.key, item)))) ||
      (ticket.human_input !== undefined && typeof ticket.human_input !== 'string') ||
      !validEnrichment(ticket.meta?.enrichment) ||
      [ticket.sourceChannelId, ticket.sourceThreadId].some(id => id !== undefined && typeof id !== 'string') ||
      !TICKET_PRIORITIES.includes(ticket.priority) || typeof ticket.title !== 'string' || typeof ticket.description !== 'string' ||
      !Array.isArray(ticket.history) || !Array.isArray(ticket.comments) || !Array.isArray(ticket.spec_tests) ||
      (legacyE2E !== undefined && !(Array.isArray(legacyE2E) && legacyE2E.every(validTicketAC))) ||
      (ticket.ac !== undefined && !(Array.isArray(ticket.ac) && ticket.ac.every(validTicketAC))) ||
      !ticket.spec_tests.every(item => item && SPEC_TEST_STATUSES.includes(item.status)) ||
      ![ticket.blocks, ticket.blocked_by, ticket.labels, ticket.spec_paths].every(list => Array.isArray(list) && list.every(value => typeof value === 'string'))) {
    throw new TicketError('invalid_file', `Invalid ticket record in ${path}. Check its key and ticket fields.`)
  }
  // Normalize the in-memory ticket and any saved sync response without scheduling a write.
  if (ticket.sync_plan?.result) {
    const saved = currentRecord(ticket.sync_plan.result)
    ticket.sync_plan = { ...ticket.sync_plan, result: { ...saved, children: saved.children?.map(currentRecord) } }
  }
  const result = ticket.sync_plan?.result
  for (const snapshot of [ticket, result, ...(result?.children ?? [])]) {
    if (!snapshot) continue
    normalizeLegacyAc(snapshot)
    Reflect.deleteProperty(snapshot, 'delivery')
    if (snapshot.meta) {
      Reflect.deleteProperty(snapshot.meta, 'pushed')
      Reflect.deleteProperty(snapshot.meta, 'remote_ref')
      if (snapshot.meta.pending_cleanup) Reflect.deleteProperty(snapshot.meta.pending_cleanup.result, 'pushed')
    }
    Reflect.deleteProperty(snapshot, 'lock')
    Reflect.deleteProperty(snapshot, 'iteration')
    Reflect.deleteProperty(snapshot, 'sync_snapshot')
    if (snapshot.sync_round) Reflect.deleteProperty(snapshot.sync_round, 'intent_hash')
    else Reflect.deleteProperty(snapshot, 'syncState')
    if ('spec_tests' in snapshot) stripLegacySpecTimeouts(snapshot.spec_tests)
    if (!Array.isArray(snapshot.proposals)) continue
    for (const proposal of snapshot.proposals) {
      stripLegacySpecTimeouts(proposal?.original?.spec_tests)
      stripLegacySpecTimeouts(proposal?.changes?.spec_tests)
    }
  }
  // Records written before schema V2 lack these fields.
  ticket.project ??= null
  if (ticket.supersedes === null) delete ticket.supersedes
  else if (ticket.supersedes !== undefined) {
    try { ticket.supersedes = normalizeKey(ticket.supersedes) }
    catch { throw new TicketError('invalid_file', `Invalid ticket record in ${path}. Check its key and ticket fields.`) }
  }
  ticket.sessions ??= []
  ticket.ac ??= []
  if (ticket.story_ac_ids !== undefined && !(Array.isArray(ticket.story_ac_ids) && ticket.story_ac_ids.every(value => typeof value === 'string'))) delete ticket.story_ac_ids
  for (const item of ticket.ac) if (typeof item.story_ac_id !== 'string' || !item.story_ac_id.trim()) delete item.story_ac_id
  ticket.acceptance ??= null
  // Commands attached to the retired mode were never executable gates.
  const acceptance: { mode: string } | null = ticket.acceptance
  if (acceptance?.mode === 'manual') ticket.acceptance = { mode: 'cli-render', expect_output: [] }
  ticket.meta ??= null
  if (ticket.meta) {
    const meta = ticket.meta as TicketDeliveryMeta & { auto_repair_attempts?: unknown; hygiene_repairs?: unknown; pending_instruction?: unknown; human_approval?: unknown }
    delete meta.pending_instruction
    delete meta.human_approval
    delete meta.auto_repair_attempts
    delete meta.hygiene_repairs
    delete meta.rework
    if (meta.last_failure) delete (meta.last_failure as TicketFailure & { hygiene_repair?: unknown }).hygiene_repair
  }
  if (canPlanTicket(ticket.type)) readPlanningStatus(ticket)
  ticket.labels = currentTicketLabels(ticket.labels)
  committedTickets.add(ticket)
  return ticket
}

interface SnapshotEntry { identity: string; ticket: StoredTicket }
type SnapshotFiles = ReadonlyMap<string, SnapshotEntry>
interface BoardSnapshot {
  files: SnapshotFiles
  projects: ReturnType<typeof discoverProjects>
}
const snapshots = new Map<string, BoardSnapshot>()
const snapshotRevisions = new Map<string, number>()

function publishSnapshot(dir: string, snapshot?: BoardSnapshot) {
  const previous = snapshots.get(dir)
  if (previous && (previous.files !== snapshot?.files || previous.projects !== snapshot?.projects)) {
    snapshotRevisions.set(dir, (snapshotRevisions.get(dir) ?? 0) + 1)
  }
  if (snapshot) snapshots.set(dir, snapshot)
  else snapshots.delete(dir)
}
interface BoardRefresh { canonical?: string; snapshot: Promise<BoardSnapshot | undefined> }
const refreshes = new Map<string, BoardRefresh>()
const committedTickets = new WeakSet<StoredTicket>()
const batchSize = 64

function currentTicketLabels(labels: string[]): string[] {
  return labels.filter(label => !label.startsWith('delivery:'))
}

function isTicketFile(name: string): boolean {
  return name.endsWith('.json') && KEY_PATTERN.test(name.slice(0, -5))
}

/** Bounds the open files and keeps the input order, which is the order of the board. */
async function mapInBatches<T, R>(items: readonly T[], action: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  for (let start = 0; start < items.length; start += batchSize) {
    results.push(...await Promise.all(items.slice(start, start + batchSize).map(action)))
  }
  return results
}

async function indexBoard(dir: string): Promise<Map<string, string>> {
  const entries = await mapInBatches((await readdir(dir)).filter(isTicketFile),
    async name => [name, await fileIdentityAsync(join(dir, name))] as const)
  return new Map(entries.filter((entry): entry is readonly [string, string] => entry[1] !== undefined))
}

function matchesIndex(files: SnapshotFiles, index: Map<string, string>): boolean {
  return files.size === index.size && [...index].every(([name, identity]) => files.get(name)?.identity === identity)
}

/** The scan of a synchronous transaction in a fixture or an offline tool. */
function loadSnapshotSync(dir: string): SnapshotFiles {
  const previous = snapshots.get(dir)?.files
  const next = new Map<string, SnapshotEntry>()
  for (const name of readdirSync(dir).filter(isTicketFile)) {
    const identity = fileIdentity(join(dir, name))
    if (identity === undefined) continue
    const entry = previous?.get(name)
    next.set(name, entry?.identity === identity ? entry : { identity, ticket: readTicketSync(dir, name) })
  }
  return next
}

async function requireStableWorkspace(root: string): Promise<void> {
  if (await gitOperationInProgressAsync(root)) throw workspaceUpdating()
}

function requireStableWorkspaceSync(root: string): void {
  if (gitOperationInProgress(root)) throw workspaceUpdating()
}

function workspaceUpdating() { return new TicketError('board_locked', 'Git is updating the workspace. Retry shortly.') }

/** Recheck file identities after the parse, including edits made without the board lock. */
async function loadStableSnapshot(dir: string, root: string, index: Map<string, string>, previous?: SnapshotFiles): Promise<SnapshotFiles> {
  if (previous && matchesIndex(previous, index)) return previous
  const next: SnapshotFiles = new Map(await mapInBatches([...index], async ([name, identity]) => {
    const entry = previous?.get(name)
    return [name, entry?.identity === identity ? entry : { identity, ticket: await readTicket(dir, name) }] as const
  }))
  if (!matchesIndex(next, await indexBoard(dir))) {
    throw new TicketError('board_locked', 'The ticket files changed during the read. Retry shortly.')
  }
  await requireStableWorkspace(root)
  return next
}

/** The board lock fences ticket transactions and replays an abandoned journal before the read. */
async function snapshotUnderLock(dir: string, root: string): Promise<BoardSnapshot> {
  await requireStableWorkspace(root)
  const [projects, index] = await Promise.all([discoverProjectsAsync(root, true), indexBoard(dir)])
  const files = await loadStableSnapshot(dir, root, index, snapshots.get(dir)?.files)
  await requireStableWorkspace(root)
  return { files, projects }
}

function diffSnapshotFiles(previous: SnapshotFiles, next: SnapshotFiles): string[] {
  const changed: string[] = []
  for (const [name, entry] of next) {
    if (previous.get(name)?.identity !== entry.identity) changed.push(name.slice(0, -5))
  }
  for (const name of previous.keys()) {
    if (!next.has(name)) changed.push(name.slice(0, -5))
  }
  return changed
}

async function refreshSnapshot(dir: string, root: string, onDeferred?: () => void): Promise<BoardSnapshot> {
  for (;;) {
    const identity = await fileIdentityAsync(dir)
    const [writer, pending, updating] = await Promise.all([boardWriter(dir), boardTransactionPending(dir), gitOperationInProgressAsync(root)])
    const previous = snapshots.get(dir)
    if (writer) {
      if (previous) {
        onDeferred?.()
        return previous
      }
      // A cold reader can scan atomic ticket replacements. A partial transaction
      // or checkout needs to finish before the first snapshot is safe to use.
      const unknownPeer = writer.operation === 'unknown' && writer.pid !== process.pid
      if (pending || unknownPeer || writer.operation === 'workspace.integrate' || updating) {
        await delay(15)
        continue
      }
    } else if (pending) {
      // Only recovery writes to disk. Acquiring the lock replays the abandoned journal.
      const release = await acquireBoardLockAsync(dir, true, 'board.write')
      await release()
      continue
    } else if (updating) {
      if (previous) {
        onDeferred?.()
        return previous
      }
      throw workspaceUpdating()
    }
    const unchanged = async () => {
      const [current, pending] = await Promise.all([fileIdentityAsync(dir), boardTransactionPending(dir)])
      return current === identity && !pending
    }
    try {
      const [projects, index] = await Promise.all([discoverProjectsAsync(root, true), indexBoard(dir)])
      if (previous && matchesIndex(previous.files, index) || await unchanged()) {
        const files = await loadStableSnapshot(dir, root, index, previous?.files)
        const [stable] = await Promise.all([unchanged(), requireStableWorkspace(root)])
        if (stable) {
          // The checks above wait for the disk. Never replace a version that a commit or another read published meanwhile.
          const current = snapshots.get(dir)
          if (current === previous) {
            const snapshot = { files, projects }
            publishSnapshot(dir, snapshot)
            return snapshot
          }
          if (current && current.projects === projects && matchesIndex(current.files, index)) return current
          continue
        }
      }
    } catch (error) {
      if (await unchanged() && !(error instanceof TicketError && error.code === 'board_locked')) throw error
    }
    const committed = snapshots.get(dir)
    if (committed) {
      onDeferred?.()
      return committed
    }
    await yieldToEventLoop()
  }
}

/** Records written before Epics and Stories had four states: todo and blocked meant planned, done as wontfix or duplicate meant cancelled. */
function readPlanningStatus(ticket: Ticket): void {
  if (ticket.status === 'todo' || ticket.status === 'blocked') {
    ticket.status = ticket.sync_round ? 'in_progress' : 'backlog'
    ticket.blocked_reason = null
  }
  if (ticket.status === 'done' && exceptionalClose(ticket.resolution)) {
    ticket.status = 'cancelled'
    ticket.cancelled_reason ??= ticket.history.findLast(entry => entry.to_status === 'done')?.reason ?? null
  }
}

/** Maps the retired review status of a stored record without writing the file. */
function currentRecord<T extends Pick<Ticket, 'type' | 'status' | 'resolution' | 'meta'>>(stored: T): T {
  const ticket = currentTicket(stored)
  if (ticket !== stored && ticket.type === 'story') restoreLegacyStorySync(ticket)
  return ticket
}

function restoreLegacyStorySync(story: Pick<Ticket, 'status' | 'resolution' | 'meta'>): void {
  // Only the old sync finalizer put an alignment digest on an uncommitted review.
  const meta = story.meta
  const digest = meta?.review_summary?.candidate_commit === '' ? meta.review_summary.intent_hash : undefined
  story.status = digest ? 'done' : 'in_progress'
  story.resolution = digest ? 'done' : null
  if (meta) {
    delete meta.review_summary
    delete meta.review_reply
    delete meta.escalation
    delete meta.review_required
  }
}

function bridgeId(value: string, field: string): string {
  const id = value.trim()
  if (!id) throw new TicketError('invalid_argument', `Supply a non-empty ${field} ID.`)
  return id
}

function parseExternalSource(value: NonNullable<CreateInput['external_source']>): NonNullable<CreateInput['external_source']> {
  const platform = value.platform.trim()
  const submitter = value.submitter.trim()
  if (!platform || /[\r\n\0]/.test(platform)) throw new TicketError('invalid_argument', 'Supply a valid external platform name.')
  if (!submitter || /[\r\n\0]/.test(submitter)) throw new TicketError('invalid_argument', 'Supply a valid external submitter display name.')
  return { platform, submitter }
}

function parsePipelineFailure(value: NonNullable<CreateInput['pipeline_failure']>): TicketPipelineFailureLink {
  const pipelineKey = typeof value?.pipelineKey === 'string' ? value.pipelineKey.trim() : ''
  const runId = typeof value?.runId === 'string' ? value.runId.trim() : ''
  const parsed = parsePipelineKey(pipelineKey)
  if (!parsed) throw new TicketError('invalid_argument', 'pipeline_failure.pipelineKey must use "<project>:<pipelineId>" format.')
  if (!runId || /[\r\n\0]/.test(runId)) throw new TicketError('invalid_argument', 'Supply a valid pipeline_failure.runId.')
  return { pipelineKey: `${parsed.project}:${parsed.pipelineId}`, runId }
}

function sessionFields(input: TicketSessionInput) {
  const sessionId = input.sessionId.trim()
  const model = input.model?.trim()
  const piSessionId = input.piSessionId?.trim()
  if (!sessionId) throw new TicketError('invalid_argument', 'Supply a non-empty session ID.')
  if (input.model !== undefined && !model) throw new TicketError('invalid_argument', 'Supply a non-empty session model.')
  if (input.piSessionId !== undefined && !piSessionId) throw new TicketError('invalid_argument', 'Supply a non-empty pi session ID.')
  return { sessionId, model, piSessionId }
}

/** A ticket keeps its worktree until delivery cleans it up or the binding is released. */
export function heldWorktree(ticket: Ticket): string | null {
  return ticket.meta?.worktree_id != null && (ticket.meta.merged_branch == null || ticket.meta.worktree_retained) ? ticket.meta.worktree_id : null
}

export function assertTicketStarted(ticket: Ticket): void {
  if (ticket.status === 'backlog' || ticket.status === 'todo') {
    throw new TicketError('ticket_not_started', `Move ${ticket.key} to in_progress before starting a working session.`)
  }
}

function acceptanceSpec(patch: Partial<TicketAcceptanceSpec>, current?: TicketAcceptanceSpec | null): TicketAcceptanceSpec {
  if (patch.mode !== undefined && !ACCEPTANCE_MODES.includes(patch.mode)) throw new TicketError('invalid_argument', `Unknown acceptance mode '${patch.mode}'.`)
  return { mode: 'cli-render', expect_output: [], ...current, ...patch }
}

function emptyMeta(): TicketDeliveryMeta {
  return {
    todo_id: null, worktree_id: null, branch: null, candidate_commit: null, commit: null, delivery_base: null,
    merged_branch: null, merged_at: null, attempts: 0, acceptance_evidence: [],
  }
}

function ticketBotActor(ticket: Ticket): 'ticket-bot' | `story-bot:${string}` {
  return ticket.type === 'story' ? `story-bot:${ticket.key}` : 'ticket-bot'
}

/** The refusal names the exact project Bot the ticket Bot reports to, or that there is none. */
function workerRoundExhausted(ticket: Ticket, limit: number): TicketError {
  const root = rootProjectOf(ticket.project)
  return new TicketError('worker_round_limit', root
    ? `Worker round budget exhausted (${limit}). Report privately to "@${projectBotId(root)}" with message.`
    : `Worker round budget exhausted (${limit}). This ticket has no project Bot to report to.`)
}

type Entry = Omit<TicketHistoryEntry, 'id' | 'actor' | 'timestamp'>
type BoardOptions = Pick<WrenyardServiceConfig, 'envName'> & { botScope?: BotProjectScope }

/** Whether a ticket counts as started work for the Epics and Stories above it. */
function hasStarted(ticket: Ticket): boolean {
  return ticket.type !== 'epic' && !isCancelledTicket(ticket) &&
    ['in_progress', 'done'].includes(ticket.status)
}

// Only executable checks with a bound worktree can wait for the pre-merge gate.
function reviewSpecs(ticket: Ticket) {
  if (!ticket.meta?.worktree_id) return ticket.spec_tests
  return ticket.spec_tests.filter(test => !test.command?.trim() || test.status !== 'pending')
}

/** One consistent snapshot per command. Validation and edits complete in memory before publication. */
export class TicketBoard {
  private readonly tickets = new Map<string, StoredTicket>()
  private readonly wrenyardEvents: WrenyardEvent[] = []
  private readonly channelEvents: ChannelTicketEvent[] = []
  private readonly writes: Record<string, unknown> = {}
  private rejectedWrites?: Record<string, unknown>
  private readonly attachmentWrites = new Map<string, Buffer>()
  private readonly now = new Date().toISOString()
  private readonly dir: string

  private readonly changes: TicketEvent[] = []
  /** Execution channels to retire after this transaction commits, including children closed recursively. */
  readonly closedExecutions = new Set<string>()
  private projects?: ReturnType<typeof discoverProjects>

  private constructor(dir: string, snapshot?: BoardSnapshot, private readonly events?: TicketEventBus,
    private readonly isRegisteredBot?: (id: string) => boolean, private readonly config: BoardOptions = {},
    private readonly deliveryChecks?: (() => Promise<void>)[], private readonly reservationToken?: symbol) {
    this.dir = dir
    this.projects = snapshot?.projects
    if (!snapshot) return
    for (const { ticket } of snapshot.files.values()) this.tickets.set(ticket.key, ticket)
  }

  private commit() {
    if (this.channelEvents.length) this.writes[CHANNEL_EVENTS_FILE] = [...readChannelEvents(this.dir), ...this.channelEvents]
    for (const [path, bytes] of this.attachmentWrites) writeTicketAttachment(resolveWrenyardAttachmentsDir(dirname(this.dir)), path, bytes)
    persist(this.dir, this.writes)
  }

  private async validateDeliveryTargets() {
    for (const check of this.deliveryChecks?.splice(0) ?? []) await check()
  }

  private async commitAsync() {
    await this.validateDeliveryTargets()
    if (this.channelEvents.length) this.writes[CHANNEL_EVENTS_FILE] = [...await readChannelEventsAsync(this.dir), ...this.channelEvents]
    for (const [path, bytes] of this.attachmentWrites) await writeTicketAttachmentAsync(resolveWrenyardAttachmentsDir(dirname(this.dir)), path, bytes)
    if (Object.keys(this.writes).length) {
      await requireStableWorkspace(dirname(this.dir))
      await persistAsync(this.dir, this.writes)
    }
  }

  /** The snapshot after a commit reads back only the tickets it wrote. */
  private async committedSnapshot(dir: string, snapshot: BoardSnapshot, writes = this.writes): Promise<BoardSnapshot> {
    const names = Object.keys(writes).filter(isTicketFile)
    if (!names.length) return snapshot
    const files = new Map(snapshot.files)
    for (const name of names) {
      const identity = await fileIdentityAsync(join(dir, name))
      if (identity === undefined) files.delete(name)
      else files.set(name, { identity, ticket: await readTicket(dir, name) })
    }
    return { ...snapshot, files }
  }

  private publishEvents() {
    for (const event of this.wrenyardEvents) void publishWrenyardEvent(event)
    if (this.changes.length) queueMicrotask(() => {
      for (const change of this.changes) this.events?.publish(change)
    })
  }

  /** A synchronous transaction for fixtures and offline tools. It never waits for the lock or runs Git; the daemon uses `mutateAsync`. */
  static run<T>(root: string, readOnly: boolean, action: (board: TicketBoard) => T, events?: TicketEventBus,
    isRegisteredBot?: (id: string) => boolean, config?: BoardOptions): T {
    const dir = join(root, 'tickets')
    if (readOnly && !existsSync(dir)) return action(new TicketBoard(dir))
    requireStableWorkspaceSync(root)
    let committed: TicketBoard | undefined
    const result = underLock(dir, () => {
      requireStableWorkspaceSync(root)
      const canonical = realpathSync.native(dir)
      const snapshot = { files: loadSnapshotSync(canonical), projects: discoverProjects(root, true) }
      requireStableWorkspaceSync(root)
      publishSnapshot(canonical, snapshot)
      const board = new TicketBoard(dir, snapshot, events, isRegisteredBot, config)
      let result: T
      try { result = action(board) } catch (error) {
        if (board.rejectedWrites) {
          persist(dir, board.rejectedWrites)
          publishSnapshot(canonical, { ...snapshot, files: loadSnapshotSync(canonical) })
        }
        throw error
      }
      board.commit()
      if (Object.keys(board.writes).some(isTicketFile)) publishSnapshot(canonical, { ...snapshot, files: loadSnapshotSync(canonical) })
      committed = board
      return result
    }, readOnly ? 'board.read' : 'board.write')
    committed?.publishEvents()
    return result
  }

  private static async canonicalDir(dir: string): Promise<string | undefined> {
    try { return await realpath(dir) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  /** Overlapping reads join one refresh and resume in call order, which keeps the events that they answer in order. */
  private static readSnapshot(root: string, dir: string): Promise<BoardSnapshot | undefined> {
    const current = refreshes.get(dir)
    if (current) {
      // A concurrent refresh may itself be recovering an interrupted write.
      const previous = current.canonical && snapshots.get(current.canonical)
      return previous && localBoardWriter(current.canonical!) ? Promise.resolve(previous) : current.snapshot
    }
    const refresh: BoardRefresh = { snapshot: TicketBoard.canonicalDir(dir).then(canonical => {
      refresh.canonical = canonical
      return canonical ? refreshSnapshot(canonical, root) : undefined
    }).finally(() => refreshes.delete(dir)) }
    refreshes.set(dir, refresh)
    return refresh.snapshot
  }

  static async read<T>(root: string, action: (board: TicketBoard) => T | Promise<T>): Promise<T> {
    const dir = join(root, 'tickets')
    return action(new TicketBoard(dir, await TicketBoard.readSnapshot(root, dir)))
  }

  /** Look up one media reference without cloning a ticket or building its detail view. */
  static async readMedia(root: string, key: string, digest: string) {
    const snapshot = await TicketBoard.readSnapshot(root, join(root, 'tickets'))
    const ticket = snapshot?.files.get(`${normalizeKey(key)}.json`)?.ticket
    if (!ticket) return null
    if (digest.startsWith('spec:')) return { specPaths: [...ticket.spec_paths] }
    const attachment = ticket.attachments?.find(entry => entry.sha256 === digest)
    if (attachment) return { attachment: { path: attachment.path, mime: attachment.mime, name: attachment.name } }
    for (const comment of ticket.comments) {
      const artifact = comment.evidence?.find(entry => entry.sha256 === digest && entry.uri.startsWith(`state://evidence/${key}/`))
      if (artifact) return { artifact: { uri: artifact.uri, kind: artifact.kind } }
    }
    const artifacts = await verifiedTicketArtifacts(ticket, async id =>
      await new RouterStateStore(root).readTodoIfPresent(id) ?? { ticket_key: null })
    const artifact = artifacts.find(entry => entry.sha256 === digest)
    return artifact ? { artifact: { uri: artifact.uri, kind: artifact.kind } } : null
  }

  /** Start a fresh check for workflows, using the last committed version during a write. */
  static async readLatest<T>(root: string, action: (board: TicketBoard) => T): Promise<T> {
    const dir = join(root, 'tickets')
    const canonical = await TicketBoard.canonicalDir(dir)
    return action(new TicketBoard(dir, canonical ? await refreshSnapshot(canonical, root) : undefined))
  }

  static snapshotRevision(root: string) {
    const dir = join(root, 'tickets')
    let canonical: string | undefined
    return () => {
      if (!canonical && existsSync(dir)) canonical = realpathSync.native(dir)
      return snapshotRevisions.get(canonical ?? dir) ?? 0
    }
  }

  static async invalidateSnapshot(root: string): Promise<void> {
    const dir = join(root, 'tickets')
    try { publishSnapshot(await realpath(dir)) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      publishSnapshot(dir)
    }
  }

  static watch(root: string, changed?: (key?: string) => void, onError?: (error: unknown) => void): () => void {
    const dir = join(root, 'tickets')
    let watcher: FSWatcher | undefined
    let timer: NodeJS.Timeout | undefined
    const keys = new Set<string | undefined>()
    let refreshing = false
    let stopped = false
    let observed: SnapshotFiles | undefined
    try {
      if (existsSync(dir)) observed = snapshots.get(realpathSync.native(dir))?.files
    } catch { /* Directory may have been removed before the watcher attached. */ }
    const stop = () => { stopped = true; clearTimeout(timer); watcher?.close() }
    const schedule = () => {
      if (stopped) return
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (refreshing) schedule()
        else if (!stopped && keys.size) void flush()
      }, 100).unref()
    }
    const flush = async () => {
      refreshing = true
      const pending = [...keys]
      keys.clear()
      let deferred = false
      try {
        const canonical = await TicketBoard.canonicalDir(dir)
        const snapshot = canonical ? await refreshSnapshot(canonical, root, () => { deferred = true }) : undefined
        const nextFiles: SnapshotFiles = snapshot?.files ?? new Map()
        if (stopped) return
        if (observed === undefined) {
          if (deferred) {
            for (const key of pending) keys.add(key)
            schedule()
          } else {
            observed = nextFiles
            for (const key of pending) changed?.(key)
          }
          return
        }
        // OS watchers can split one atomic write across multiple event batches.
        // Emit only keys whose file identity or presence changed since the last observed snapshot.
        const diff = observed === nextFiles ? [] : diffSnapshotFiles(observed, nextFiles)
        if (diff.length) {
          observed = nextFiles
          for (const key of diff) changed?.(key)
        }
        if (deferred && !stopped) {
          for (const key of pending) keys.add(key)
          schedule()
        }
      } catch (error) {
        for (const key of pending) keys.add(key)
        if (error instanceof TicketError && error.code === 'board_locked') schedule()
        else onError?.(error)
      } finally { refreshing = false }
    }
    try {
      watcher = watch(dir, { persistent: false }, (_event, name) => {
        const key = name?.endsWith('.json') ? name.slice(0, -5) : undefined
        if (!name || key && KEY_PATTERN.test(key)) keys.add(key)
        else if (name !== '.lock') return
        if (keys.size) schedule()
      })
      watcher.on('error', error => { stop(); onError?.(error) })
    } catch (error) {
      // Reads still verify the board if the filesystem cannot watch the directory.
      onError?.(error)
    }
    return stop
  }

  static async mutateAsync<T>(root: string, action: (board: TicketBoard) => T | Promise<T>, events?: TicketEventBus,
    isRegisteredBot?: (id: string) => boolean, config?: BoardOptions, waitForLocal = true, reservationToken?: symbol): Promise<T> {
    const dir = join(root, 'tickets')
    const release = await acquireBoardLockAsync(dir, waitForLocal, 'board.write')
    let board: TicketBoard
    let result: T
    let canonical = dir
    let committed: BoardSnapshot | undefined
    try {
      canonical = await realpath(dir)
      const snapshot = await snapshotUnderLock(canonical, root)
      // Make the pre-write version available even when this is the first board operation.
      publishSnapshot(canonical, snapshot)
      board = new TicketBoard(dir, snapshot, events, isRegisteredBot, config, [], reservationToken)
      try { result = await action(board) } catch (error) {
        if (board.rejectedWrites) {
          await persistAsync(dir, board.rejectedWrites)
          committed = await board.committedSnapshot(canonical, snapshot, board.rejectedWrites)
        }
        throw error
      }
      await board.commitAsync()
      committed = await board.committedSnapshot(canonical, snapshot)
    } finally {
      await release(() => { if (committed) publishSnapshot(canonical, committed) })
    }
    board.publishEvents()
    return result
  }

  migrateACItems(): number {
    let count = 0
    for (const key of this.tickets.keys()) {
      const ticket = this.get(key)
      const migrated = migrateTicketAC(ticket, this.now)
      if (!migrated) continue
      count += migrated
      this.record(ticket, 'system', { action: 'updated', field: 'ac', summary: 'Migrated legacy AC items' })
    }
    return count
  }

  private projectCatalog() {
    return this.projects ??= discoverProjects(dirname(this.dir), true)
  }

  projectDefinition(id: string) {
    return this.projectCatalog().get(id)?.config
  }

  visibleProjects() {
    return hostVisibleProjects(this.projectCatalog())
  }

  private projectGit(project: string | null) {
    return project ? this.projectCatalog().get(project)?.config.git : undefined
  }

  private deliveryTarget(ticket: Pick<Ticket, 'project' | 'type' | 'deliver_to'>): TicketDeliveryTarget | null {
    if (!ticket.project || canPlanTicket(ticket.type)) return null
    const defaultBranch = this.projectGit(ticket.project)?.default_branch ?? 'main'
    const branch = ticket.deliver_to ?? defaultBranch
    return isNonLocalBranch(branch) ? null : { branch, isDefault: branch === defaultBranch }
  }

  private normalizeDeliveryTarget(type: Ticket['type'], project: string | null, target: string | null | undefined, checks?: (() => Promise<void>)[]): string | undefined {
    if (target === undefined) return undefined
    if (canPlanTicket(type) || !project && target !== null) {
      throw new TicketError('invalid_delivery_target', 'Delivery targets require a Task, Bug or Subtask with a project.')
    }
    if (target === null) return undefined
    const branch = this.projectGit(project)?.default_branch ?? 'main'
    if (target.startsWith('wrenyard/')) {
      throw new TicketError('unsupported_delivery_target', `'${target}' is reserved for managed worktrees.`)
    }
    if (isNonLocalBranch(target)) {
      throw new TicketError('unsupported_delivery_target', `'${target}' is a remote delivery target. Choose a local branch.`)
    }
    if (target === branch && target !== 'HEAD') return undefined
    const required = checks ?? this.requireDeliveryChecks()
    required.push(async () => {
      const name = await runGit(dirname(this.dir), ['check-ref-format', '--branch', target])
      if (name.code !== 0 || name.stdout !== `${target}\n`) {
        throw new TicketError('unsupported_delivery_target', `'${target}' is not a valid Git branch name.`)
      }
    })
    return target
  }

  /** Git runs only in an asynchronous transaction, which completes these checks before it commits. */
  private requireDeliveryChecks(): (() => Promise<void>)[] {
    if (!this.deliveryChecks) throw new Error('A custom delivery target requires an asynchronous board transaction.')
    return this.deliveryChecks
  }

  private checkLocalDeliveryTarget(ticket: Pick<Ticket, 'type' | 'project' | 'deliver_to'>, env: string | undefined): void {
    const target = this.deliveryTarget(ticket)
    if (!target || target.isDefault || !ticket.project) return
    const localEnv = resolveEnvName(this.config)
    if (!matchesTicketEnv(env, localEnv)) {
      throw new TicketError('unsupported_delivery_target', `Check local branch '${target.branch}' on the execution device '${env}'. To change devices here, first reset the delivery target to the default branch.`)
    }
    const project = ticket.project
    const workspace = dirname(this.dir)
    const checkoutError = () => new TicketError('unsupported_delivery_target', `Project '${project}' has no Git checkout on '${localEnv}'. Configure its checkout here, or set the target on the execution device that has the checkout.`)
    const branchError = () => new TicketError('unsupported_delivery_target', `Local branch '${target.branch}' does not exist in project '${project}'.`)
    const checkoutPath = () => {
      if (!this.projectGit(project)) throw checkoutError()
      return resolveProject(workspace, project).checkout
    }
    this.requireDeliveryChecks().push(async () => {
      let checkout: string
      try {
        checkout = checkoutPath()
        const root = await runGit(checkout, ['rev-parse', '--show-toplevel'])
        if (root.code !== 0 || !sameResolvedPath(await realpath(root.stdout.trimEnd()), await realpath(checkout))) throw checkoutError()
      } catch { throw checkoutError() }
      if (!await localBranchAsync(checkout, target.branch)) throw branchError()
    })
  }

  /** Every prefix the board's tickets use. */
  ticketPrefixes(): string[] {
    return [...new Set([...this.tickets.keys()].map(key => key.split('-')[0]))]
  }

  /** Every prefix on the board, so a commit message naming any of their tickets is attributed. */
  commitMessageRules(ticket?: Pick<Ticket, 'key' | 'meta'>, todoId = ticket?.meta?.todo_id): CommitMessageRules {
    const prefixes = new Set(this.ticketPrefixes())
    if (ticket) prefixes.add(ticket.key.split('-')[0])
    return { prefixes: [...prefixes], todoId }
  }

  /**
   * The prefix a project's tickets use: the newest ticket of the project itself, else of its nearest ancestor
   * project that has tickets. A sibling sub-project keeps its own default prefix; only its ancestors are shared.
   */
  private projectPrefix(project: string): string | undefined {
    const chain = project.split('/')
    for (let depth = chain.length; depth > 0; depth--) {
      const id = chain.slice(0, depth).join('/')
      let newest: Ticket | undefined
      for (const ticket of this.tickets.values()) {
        if (ticket.project === id && (!newest || ticket.created_at > newest.created_at)) newest = ticket
      }
      if (newest) return newest.key.split('-')[0]
    }
    return undefined
  }

  /** A prefix continues after its highest ticket on the board. */
  private allocateKey(project: string | null, explicit: string | undefined): string {
    if (explicit !== undefined && !/^[A-Za-z][A-Za-z0-9]{1,9}$/.test(explicit)) {
      throw new TicketError('invalid_prefix', 'Supply --prefix with 2 to 10 letters or digits starting with a letter.')
    }
    // Project-less tickets never bind a prefix: each takes --prefix or the board default.
    const bound = project === null ? undefined : this.projectPrefix(project)
    const derived = project === null || project === 'default' ? DEFAULT_TICKET_PREFIX
      : project.replace(/[^a-z0-9]/gi, '').toUpperCase().slice(0, 10) || DEFAULT_TICKET_PREFIX
    const prefix = explicit?.toUpperCase() ?? bound ?? derived.padEnd(2, 'X')
    if (!/^[A-Z][A-Z0-9]{1,9}$/.test(prefix)) throw new TicketError('invalid_prefix', 'Supply --prefix with 2 to 10 letters or digits starting with a letter.')
    if (explicit !== undefined && bound !== undefined && prefix !== bound) throw new TicketError('prefix_conflict', `Project '${project}' already uses prefix ${bound}.`)
    let last = 0
    for (const key of this.tickets.keys()) {
      if (key.startsWith(`${prefix}-`)) last = Math.max(last, Number(key.slice(prefix.length + 1)))
    }
    if (!Number.isSafeInteger(last + 1)) throw new TicketError('invalid_sequence', `Check the ${prefix} ticket numbers on the board.`)
    return `${prefix}-${last + 1}`
  }

  ticketProject(key: string): string | null | undefined {
    return this.tickets.get(key)?.project
  }

  findView(key: string): TicketView | undefined {
    return this.tickets.has(key) ? this.view(key) : undefined
  }

  private get(input: string): StoredTicket {
    const key = normalizeKey(input)
    const ticket = this.tickets.get(key)
    if (!ticket) throw new TicketError('ticket_not_found', `Ticket ${key} does not exist.`)
    if (!committedTickets.has(ticket)) return ticket
    // Commands edit their own copies. An abandoned transaction cannot change the published snapshot.
    const copy = structuredClone(ticket)
    this.tickets.set(key, copy)
    return copy
  }

  private record(ticket: Ticket, actor: string, entry: Entry): void {
    ticket.history.push({ id: `h${ticket.history.length + 1}`, timestamp: this.now, actor, ...entry,
      ...(entry.reason !== undefined && { reason: portableTicketText(entry.reason) }) })
    ticket.updated_at = this.now
    this.writes[`${ticket.key}.json`] = ticket
    if (entry.action === 'transition' && entry.to_status) {
      if (!canPlanTicket(ticket.type) && (entry.to_status === 'done' || entry.to_status === 'cancelled')) this.closedExecutions.add(ticket.key)
      this.wrenyardEvents.push({ id: `${ticket.key}:${ticket.history.length}`, kind: 'ticket.status_changed', source: 'ticket-board',
        severity: entry.to_status === 'blocked' ? 'warning' : 'info', refs: {}, occurredAt: this.now,
        data: { key: ticket.key, type: ticket.type, ticketType: ticket.type, resolution: ticket.resolution, storyKey: this.parentStory(ticket.key),
          title: ticket.title, status: entry.to_status, workspace: dirname(this.dir) } })
      // Bot handoffs notify devices without triggering another bot round.
      if (actor === 'ticket-bot' || actor.startsWith('story-bot:')) return
    }
    const change = entry.action === 'transition' ? shownTransition(entry) : undefined
    if (this.events && change) {
      this.changes.push({ type: 'ticket.status_changed', ticket: structuredClone(this.view(ticket.key)), ...change })
    }
  }

  private matchingTickets(filter: TicketFilter, keys?: Pick<ReadonlySet<string>, 'has'>) {
    const search = filter.search?.toLowerCase()
    const status = filter.status?.map(value => currentTicketStatus(value))
    const found = [...this.tickets.values()].filter(ticket =>
      (!keys || keys.has(ticket.key)) && (!status || status.includes(ticket.status)) && (!filter.type || filter.type.includes(ticket.type)) &&
      (!filter.priority || filter.priority.includes(ticket.priority)) && (filter.project === undefined || filter.project === ticket.project) &&
      (filter.parent === undefined || filter.parent === ticket.parent) && (filter.assignee === undefined || filter.assignee === ticket.assignee) &&
      (filter.includeArchived !== false || !isArchivedTicket(ticket)) &&
      (!filter.labels || filter.labels.every(label => ticket.labels.includes(label))) &&
      (!search || [ticket.key, ticket.title, ticket.description].some(field => field.toLowerCase().includes(search))))
    return found.sort((a, b) => Number(a.key.split('-')[1]) - Number(b.key.split('-')[1]) || a.key.localeCompare(b.key, 'en'))
  }

  list(filter: TicketFilter = {}, keys?: ReadonlySet<string>): TicketSummary[] {
    return this.matchingTickets(filter, keys).map(ticket => summary(ticket, this.deliveryTarget(ticket)))
  }

  /** Aggregate over authorized tickets before applying display filters. Avoid cloning session and delivery records. */
  overview(filter: TicketFilter, workspace: boolean, allowed?: (project: string) => boolean, key?: string) {
    const projects = workspace ? null : this.visibleProjects()
    const visible = new Map([...this.tickets].filter(([, ticket]) => isProjectVisible(ticket.project, projects) &&
      (!allowed || !!ticket.project && allowed(ticket.project))))
    const progress = intentProgress(visible, key)
    const open = new Map<string, number>()
    for (const ticket of visible.values()) {
      if (ticket.status === 'done' || ticket.status === 'cancelled') continue
      for (const parent of ancestors(ticket, visible)) open.set(parent.key, (open.get(parent.key) ?? 0) + 1)
    }
    const selected = key ? new Set(visible.has(key) ? [key] : []) : visible
    return this.matchingTickets(filter, selected).map(ticket => {
      const { key, type, status, priority, project, parent, title, updated_at } = ticket
      return { key, type, status, priority, project, parent, title, updated_at,
        progress: progress.get(key) ?? null, open_descendant_count: open.get(key) ?? 0,
        ac_summary: acceptanceSummary(ticket.story_fields?.acceptance_criteria) }
    })
  }

  /** The full records are shared with the board snapshot, so callers must not change or return them. Copying every history blocks the event loop. */
  activityTickets(): { ticket: Readonly<Ticket>; review: TicketSummary }[] {
    return [...this.tickets.values()].filter(ticket => ticket.type !== 'epic' || ticket.status === 'done')
      .map(ticket => ({ ticket, review: summary(ticket, this.deliveryTarget(ticket)) }))
  }

  tree(project?: string | null, rootProject?: string, projects: ReadonlySet<string> | null = null, filter: IntentTreeFilter = {}) {
    // Filter before computing ancestry, progress and bug targets.
    const tickets = filter.allowedProjects
      ? new Map([...this.tickets].filter(([, ticket]) => ticket.project && filter.allowedProjects!(ticket.project)))
      : this.tickets
    return structuredClone(buildIntentTree(tickets, project, rootProject, projects, filter))
  }

  /** Opens a round for the selected Story and the unfinished, uncancelled Stories in its subtree. */
  sync(key: string, actor: string, reason?: string, timeoutMs = DEFAULT_PI_SESSION_TIMEOUT_MS,
    planner?: Pick<PlannerState['request'], 'entry' | 'instruction' | 'documents' | 'attachments'> & {
      sessionId: string; model: string; allowedProjects?: (project: string) => boolean
    }): { ticket: TicketView; stories: string[] } {
    const ticket = this.get(key)
    if (ticket.type !== 'story' && ticket.type !== 'epic') throw new TicketError('invalid_sync_target', '只能对 Epic 或 Story 进行规划拆单。')
    if (!ticket.project) throw new TicketError('worktree_requires_project', '拆单需要已绑定项目的单据。')
    if (isCancelledTicket(ticket)) throw new TicketError('invalid_sync_target', `${ticket.key} 已取消，请先重新打开。`)
    const allowed = planner?.allowedProjects
    const stories = this.descendantStories(ticket.key).filter(story => story.status !== 'done' && !isCancelledTicket(story) &&
      (!allowed || !!story.project && allowed(story.project)))
    if (ticket.type === 'story') stories.unshift(ticket)
    if (stories.some(story => rootProjectOf(story.project) !== rootProjectOf(ticket.project))) {
      throw new TicketError('invalid_sync_target', '拆单范围内的 Story 必须归属同一个根项目。')
    }
    if (planner) {
      const keys = new Set(stories.map(story => story.key))
      for (const target of this.tickets.values()) {
        if (target.sessions?.some(ref => ref.planner && (ref.status === 'queued' || ref.status === 'running') &&
          (target.key === ticket.key || ref.planner.stories.some(id => keys.has(id))))) syncRunning()
      }
      delete ticket.sync_thread
    }
    const env = hostDisplayName(resolveEnvName(this.config))
    for (const story of stories) this.openSyncRound(this.get(story.key), actor, timeoutMs, env, reason, planner?.sessionId)
    if (ticket.type === 'epic') {
      if (ticket.status === 'backlog') this.moveTicket(ticket, 'in_progress', actor, reason)
      this.record(ticket, actor, { action: 'updated', field: 'sync_round', summary: `Requested planning for ${stories.length} stories` })
    }
    const keys = stories.map(story => story.key)
    if (planner) this.addSession(key, { kind: 'planner', status: 'queued', sessionId: planner.sessionId, model: planner.model,
      origin: actor.startsWith('bot:') ? { by: 'bot', id: actor.slice(4) } : { by: 'user' },
      planner: { env, stories: keys, request: { actor, entry: planner.entry, ...(reason && { reason: portableTicketText(reason) }),
        ...(planner.instruction?.trim() && { instruction: portableTicketText(planner.instruction) }),
        ...(planner.documents?.length && { documents: planner.documents }), ...(planner.attachments?.length && { attachments: planner.attachments }) },
        deadline: new Date(Date.parse(this.now) + timeoutMs).toISOString(), plans: {}, specs: [] } }, actor)
    return { ticket: this.view(key), stories: keys }
  }

  /** Replies about this round belong in the same thread. */
  bindSyncThread(keys: string[], channelId: string, threadRootId: string): void {
    for (const key of keys) {
      const ticket = this.get(key)
      ticket.sync_thread = { channel_id: channelId, thread_root_id: threadRootId }
      this.writes[`${ticket.key}.json`] = ticket
    }
  }

  /** Exclude the planner's upstream wait from each unplanned Story's time budget. */
  extendPlannerRound(sessionId: string, ms: number): void {
    for (const ticket of this.tickets.values()) {
      const round = ticket.sync_round
      if (round?.planner_session_id !== sessionId || round.planned_at || round.failure) continue
      const current = this.get(ticket.key)
      current.sync_round!.deadline_at = new Date(syncRoundDeadline(round) + ms).toISOString()
      this.writes[`${ticket.key}.json`] = current
    }
  }

  failPlanner(sessionId: string, issue: SyncIssue): void {
    for (const ticket of this.tickets.values()) {
      if (ticket.sync_round?.planner_session_id !== sessionId || ticket.sync_round.planned_at) continue
      const current = this.get(ticket.key)
      current.sync_round!.failure = issue
      this.writes[`${ticket.key}.json`] = current
    }
  }

  requirePlanner(key: string, actor: string, sessionId?: string, localEnv = resolveEnvName(this.config)) {
    const story = this.get(key)
    const binding = story.sync_round?.planner_session_id ?? story.sync_plan?.sessionId
    const target = actor.startsWith('planner:') && this.tickets.has(actor.slice(8)) ? this.get(actor.slice(8)) : undefined
    const ref = target?.sessions?.find(item => item.sessionId === binding)
    if (!target || !ref?.planner || !isLocalPlanner(ref, localEnv) || ref.status !== 'running' || !ref.planner.stories.includes(story.key) ||
        (story.sync_round && story.sync_round.env !== ref.planner.env) ||
        (sessionId !== undefined && binding !== sessionId) || Date.parse(ref.planner.deadline) <= Date.parse(this.now)) {
      throw new TicketError('forbidden_actor', '只有本轮运行中的规划员可以提交计划。')
    }
    return { target, planner: ref.planner, sessionId: ref.sessionId }
  }

  syncPlanned(key: string, summary: string, actor: string, tasks: SyncWorkInput[] = [], sessionId?: string,
    questions: string[] = [], uploads = new Map<string, PreparedTicketUpload>()): TicketView {
    const ticket = this.get(key)
    const bound = this.requirePlanner(key, actor, sessionId)
    const round = ticket.sync_round
    if (ticket.status === 'in_progress' && ticket.sync_plan && (!round || ticket.sync_plan.requested_at === round.requested_at)) {
      return ticket.sync_plan.result.status === ticket.status ? ticket.sync_plan.result : this.view(key)
    }
    if (ticket.type !== 'story' || !round || ticket.status !== 'in_progress') {
      throw new TicketError('invalid_sync_state', `${ticket.key} has no open sync round.`)
    }
    // Older boards have the plan but no saved response.
    if (round.planned_at) return this.view(key)
    if (syncIssue(round, Date.parse(this.now))) {
      throw new TicketError('invalid_sync_state', `${ticket.key} 的拆单已结束，请退回未启动后重新开始进行。`)
    }
    const text = summary.trim()
    if (!text) throw new TicketError('invalid_argument', 'Supply a human-readable alignment summary.')
    if (tasks.length) {
      const existing = new Map(this.openStoryWork(ticket.key).flatMap(story => story.tasks.map(task => [syncTaskTitle(task.title), task.key] as const)))
      const proposed = new Set<string>()
      for (const { title, project } of tasks) {
        if (project !== undefined && (rootProjectOf(project) !== rootProjectOf(ticket.project) || !this.projectDefinition(project))) {
          throw new TicketError('invalid_sync_plan', `Project '${project}' must be registered under the same root as ${ticket.key}.`)
        }
        const normalized = syncTaskTitle(title)
        const coveredBy = existing.get(normalized)
        if (coveredBy) throw new TicketError('duplicate_sync_task', `任务「${title}」已由未完成的 ${coveredBy} 覆盖。请从计划中移除，并在总结中写明该任务编号。`)
        if (proposed.has(normalized)) throw new TicketError('duplicate_sync_task', `计划中重复列出了任务「${title}」。请只保留一项。`)
        proposed.add(normalized)
      }
    }
    // Tasks and the plan commit together, so no task can finish before the round counts as planned.
    const refs = new Map<string, string>()
    const created: string[] = []
    for (const task of orderSyncWork(tasks, ticket, this.tickets)) {
      const { type = 'task', title, description, parent: parentKey, priority, spec_paths, ac, story_ac_ids } = task
      const parent = parentKey === undefined ? ticket : this.get(parentKey)
      if (parent.type !== 'story' || (parent !== ticket && (
        rootProjectOf(parent.project) !== rootProjectOf(ticket.project) ||
        ![...ancestors(parent, this.tickets)].some(ancestor => ancestor.key === ticket.key)
      ))) {
        throw new TicketError('invalid_parent', `请选择 ${ticket.key} 或同一根项目下位于其子树内的 Story 来挂载任务。`)
      }
      if (parent.status !== 'in_progress' || parent.sync_round?.planner_session_id !== bound.sessionId || syncIssue(parent.sync_round, Date.parse(this.now))) {
        throw new TicketError('invalid_sync_state', `${parent.key} 没有开放的拆单轮，无法挂载本轮任务。`)
      }
      const files = task.attachments?.map(id => {
        const upload = uploads.get(id)
        if (!upload || !ticket.attachments?.some(file => file.id === id)) throw new TicketError('invalid_sync_plan', `Unknown attachment: ${id}`)
        return upload
      })
      const work = this.create({ type, title, description, parent: parent.key, project: task.project ?? parent.project, env: task.env, labels: [...parent.labels], reporter: actor,
        priority, spec_paths, ac, story_ac_ids, blocked_by: task.blocked_by?.map(key => refs.get(key) ?? key),
        spec_tests: task.spec_tests?.map(test => ({ ...test, status: 'pending' })) }, files)
      if (task.ref) refs.set(task.ref, work.key)
      created.push(work.key)
    }
    const covered = [...new Set(text.toUpperCase().match(/[A-Z][A-Z0-9]{1,9}-[1-9]\d*/g))].filter(id => {
      const existing = this.tickets.get(id)
      return existing && !canPlanTicket(existing.type) && !created.includes(id) && rootProjectOf(existing.project) === rootProjectOf(ticket.project) &&
        existing.status !== 'done' && !isCancelledTicket(existing)
    })
    questions = questions.map(question => portableTicketText(question))
    bound.planner.plans[ticket.key] = { tasks: created, covered, questions }
    this.writes[`${bound.target.key}.json`] = bound.target
    ticket.sync_round = { ...round, planned_at: this.now, summary: portableTicketText(text), questions }
    this.record(ticket, actor, { action: 'updated', field: 'sync_round', summary: 'Planned the planning round' })
    const lists = { created_tasks: created, covered_tasks: covered }
    // The target receives the combined summary when the planner settles.
    if (bound.target !== ticket) this.syncComment(key, text, actor, lists)
    this.finishStorySync(ticket, lists)
    const result = this.view(key)
    ticket.sync_plan = { requested_at: round.requested_at, sessionId: bound.sessionId, result: structuredClone(result) }
    return result
  }

  private childStories(key: string): Ticket[] {
    return [...this.tickets.values()].filter(ticket => ticket.parent === key && ticket.type === 'story')
  }

  private descendantStories(key: string): Ticket[] {
    const stories = this.childStories(key)
    const seen = new Set([key])
    for (const story of stories) {
      if (seen.has(story.key)) throw new TicketError('link_cycle', `Cyclic ticket parent at ${story.key}.`)
      seen.add(story.key)
      stories.push(...this.childStories(story.key))
    }
    return stories
  }

  /** Groups unfinished work by its nearest Story, including Stories outside the current sync round. */
  openStoryWork(key: string): StoryWorkContext[] {
    const target = this.get(key)
    const rootProject = rootProjectOf(target.project)
    const stories = this.descendantStories(target.key).filter(story => !isCancelledTicket(story) && rootProjectOf(story.project) === rootProject)
    if (target.type === 'story') stories.unshift(target)
    const work = new Map<string, StoryWorkContext>(stories.map(({ key, parent, title, status }) => [key, { key, parent, title, status, tasks: [] }]))
    for (const task of this.tickets.values()) {
      if (task.status === 'backlog' || task.status === 'done' || isCancelledTicket(task)) continue
      const story = storyOf(task, this.tickets)
      if (story) work.get(story)?.tasks.push(storyTaskBrief(task))
    }
    return [...work.values()]
  }

  private openSyncRound(story: StoredTicket, actor: string, timeoutMs: number, env: string, reason?: string, sessionId?: string): void {
    const now = Date.parse(this.now)
    if (!sessionId && story.sync_round && story.status === 'in_progress' && !reason && !syncIssue(story.sync_round, now)) return
    const previous = story.sync_round?.requested_at ?? story.sync_plan?.requested_at
    const requestedAt = previous ? Math.max(now, Date.parse(previous) + 1) : now
    // A sync is the first work on a planned Story; a finished one reopens for the new round.
    if (story.status === 'backlog') this.moveTicket(story, 'in_progress', actor, reason)
    else if (story.status === 'done') this.reopen(story.key, 'in_progress', actor, reason ?? 'Story sync requested')
    // Stories executed under the retired model kept a router binding. Detach it: the router no longer runs Stories.
    if (story.meta && (story.meta.todo_id != null || story.meta.worktree_id != null)) {
      story.meta = { ...story.meta, todo_id: null, worktree_id: null }
      this.record(story, actor, { action: 'updated', field: 'meta', summary: 'Detached the retired story worker binding' })
    }
    delete story.sync_requested
    delete story.sync_plan
    delete story.sync_thread
    story.sync_round = { env, planner_session_id: sessionId, requested_at: new Date(requestedAt).toISOString(), requested_by: actor,
      deadline_at: new Date(requestedAt + timeoutMs).toISOString() }
    this.record(story, actor, { action: 'updated', field: 'sync_round', reason, summary: 'Opened a sync round' })
  }

  /** A plan completes only its own Story's sync. Closing the Story still requires a person. */
  private finishStorySync(story: Ticket, lists: SyncTaskLists): void {
    const round = story.sync_round!
    delete story.sync_round
    this.record(story, 'router', { action: 'updated', field: 'sync_round', reason: round.summary, summary: 'Sync round completed', ...lists })
  }

  executionUnit(ticket: Ticket | TicketSummary) {
    return executionUnitOf(ticket, this.tickets)
  }

  private ticketEnv(type: TicketType, project: string | null, parentKey: string | null, requested: CreateInput['env'], existing?: string): string | undefined {
    if (canPlanTicket(type)) return undefined
    const parent = parentKey ? this.tickets.get(parentKey) : undefined
    if (requested === undefined) {
      if (existing) return hostDisplayName(existing)
      if (type === 'subtask' && parent?.env && !canPlanTicket(parent.type)) return hostDisplayName(parent.env)
    }
    const hosts = project ? this.projectDefinition(project)?.hosts : undefined
    return selectTicketHost(Object.keys(hosts ?? {}), resolveEnvName(this.config), project,
      parent?.type === 'story' ? parent.key : undefined, this.tickets.values(), requested)
  }

  executionEnv(ticket: Pick<Ticket, 'type' | 'parent' | 'env'>): string | undefined {
    return ticket.type === 'subtask' && ticket.parent ? this.tickets.get(ticket.parent)?.env : ticket.env
  }

  /** The planning threads of a ticket and its ancestors, nearest first. */
  syncThreads(ticket: Pick<TicketView, 'key' | 'ancestors'>): SyncThread[] {
    return [...ticket.ancestors ?? [], ticket.key].reverse().flatMap(key => this.tickets.get(key)?.sync_thread ?? [])
  }

  assignedTo(ticket: Pick<Ticket, 'type' | 'parent' | 'env'>, envName: string): boolean {
    return matchesTicketEnv(this.executionEnv(ticket), envName)
  }

  private storyTasks(key: string) {
    return [...this.tickets.values()].filter(ticket => storyOf(ticket, this.tickets) === key)
  }

  private supersededBy(key: string): string[] {
    return [...this.tickets.values()]
      .filter(ticket => ticket.type === 'story' && ticket.supersedes === key)
      .map(ticket => ticket.key)
      .sort(compareTicketKeys)
  }

  private requireSupersedesHuman(actor: string): void {
    if (!isHumanActor(actor, this.isRegisteredBot)) throw new TicketError('forbidden_actor', '仅允许人工设置取代关系。')
  }

  private validateSupersedes(ticket: Pick<Ticket, 'key' | 'type' | 'project'>, value: string): StoredTicket {
    if (ticket.type !== 'story') throw new TicketError('invalid_argument', '只有 Story 可以设置取代关系。')
    let targetKey: string
    try { targetKey = normalizeKey(value) }
    catch { throw new TicketError('invalid_argument', `找不到被取代的单据 ${value.trim()}。`) }
    if (targetKey === ticket.key) throw new TicketError('invalid_argument', 'Story 不能取代自身。')
    const target = this.tickets.get(targetKey)
    if (!target) throw new TicketError('invalid_argument', `找不到被取代的单据 ${targetKey}。`)
    if (target.type !== 'story') throw new TicketError('invalid_argument', `${targetKey} 不是 Story，只能取代 Story。`)
    if (rootProjectOf(target.project) !== rootProjectOf(ticket.project)) {
      throw new TicketError('invalid_argument', '只能取代同一根项目下的 Story。')
    }
    const chain = [ticket.key, target.key]
    const seen = new Set([ticket.key, target.key])
    let current: StoredTicket | undefined = target
    while (current?.supersedes) {
      let nextKey: string
      try { nextKey = normalizeKey(current.supersedes) }
      catch { break }
      if (nextKey === ticket.key) {
        throw new TicketError('invalid_argument', `取代关系不能形成循环：${[...chain, ticket.key].join(' → ')}。`)
      }
      if (seen.has(nextKey)) break
      seen.add(nextKey)
      chain.push(nextKey)
      current = this.tickets.get(nextKey)
    }
    return target
  }

  private cancelSupersededWork(newStory: Ticket, oldStory: StoredTicket, actor: string): void {
    if (oldStory.status === 'backlog' || oldStory.status === 'in_progress') {
      this.moveTicket(oldStory, 'cancelled', actor, `已被 ${newStory.key} 取代`)
    }
    for (const child of [...this.tickets.values()]) {
      if (child.status === 'todo' && storyOf(child, this.tickets) === oldStory.key) {
        this.moveTicket(this.get(child.key), 'cancelled', actor, `父 Story 已被 ${newStory.key} 取代`)
      }
    }
  }

  view(key: string, visibleProjects: ReadonlySet<string> | null = null): TicketView {
    const ticket = this.get(key)
    const unit = this.executionUnit(ticket)
    const { sync_plan, worker_budget_message, ...fields } = ticket
    const view = { ...fields, sessions: mergeTicketSessions(ticket.sessions ?? []), delivery_target: this.deliveryTarget(ticket),
      ancestors: Array.from(ancestors(ticket, this.tickets), ancestor => ancestor.key).reverse(),
      children: this.list({ parent: ticket.key }), spec_summary: specSummary(ticket.spec_tests) }
    if (canPlanTicket(ticket.type)) {
      // Exact lookup of a ticket outside the host's project scope keeps its full view.
      const scope = isProjectVisible(ticket.project, visibleProjects) ? visibleProjects : null
      const progress = intentProgress(this.tickets, ticket.key, scope).get(ticket.key)
      if (ticket.type === 'story') {
        const story_tasks = this.storyTasks(ticket.key).map(storyTaskBrief)
        const superseded_by = this.supersededBy(ticket.key)
        return { ...view, story_tasks, syncState: storySyncState(ticket, Date.now()), progress,
          ...(superseded_by.length ? { superseded_by } : {}) }
      }
      return { ...view, progress }
    }
    return unit && unit !== ticket.key ? { ...view, story_key: unit } : view
  }

  /** Enforces the 0..1 exclusive binding: no two tickets may hold the same worktree. */
  private assertWorktreeFree(ticket: Ticket, worktreeId: string): void {
    assertWorktreeAvailable(dirname(this.dir), worktreeId, this.reservationToken)
    for (const other of this.tickets.values()) {
      if (other.key !== ticket.key && heldWorktree(other) === worktreeId) {
        throw new TicketError('worktree_already_claimed', `Worktree ${worktreeId} is already claimed by ${other.key}. A worktree belongs to at most one ticket.`)
      }
    }
  }

  private assertWorktreeNotExternal(worktreeId: string): void {
    const metadataPath = join(resolveWrenyardStateRoot(), 'worktrees', WORKTREE_METADATA_DIR, `${worktreeId}.json`)
    if (!existsSync(metadataPath)) return
    let content: string
    try {
      content = readFileSync(metadataPath, 'utf8')
    } catch {
      return
    }
    const metadata = parseWorktreeMetadataRecord(worktreeId, content)
    if (metadata?.lease?.branch_ownership === 'external') {
      throw new TicketError(
        'external_branch_protected',
        `Worktree ${worktreeId} checks out external branch '${metadata.lease.branch}' and cannot be bound to a ticket.`,
      )
    }
  }

  private bindWorktree(ticket: Ticket, to: string | null, actor: string): void {
    const from = ticket.meta?.worktree_id ?? null
    if (to === from) return
    // A finished router ticket may release its worktree; an active one keeps it until delivery.
    if (ticket.meta?.todo_id != null && !(to === null && ticket.status === 'done')) {
      throw new TicketError('worktree_managed', `The router manages the worktree of ${ticket.key}. Reopen the ticket to rework it in place.`)
    }
    if (to !== null) {
      if (!WORKTREE_ID.test(to)) throw new TicketError('invalid_worktree', 'Supply a worktree ID of up to 64 letters, digits, dots, dashes or underscores.')
      if (ticket.project === null) throw new TicketError('worktree_requires_project', `Bind ${ticket.key} to a project before giving it a worktree.`)
      this.assertWorktreeFree(ticket, to)
      this.assertWorktreeNotExternal(to)
    }
    ticket.meta = { ...(ticket.meta ?? emptyMeta()), worktree_id: to }
    this.record(ticket, actor, { action: 'updated', field: 'worktree_id', from, to, summary: to ? `Bound worktree ${to}` : 'Released worktree' })
  }

  private checkHierarchy(ticket: Ticket, checkSubtaskParent: boolean): void {
    const parent = ticket.parent && this.get(ticket.parent)
    const seen = new Set([ticket.key])
    for (let ancestor = parent; ancestor; ancestor = ancestor.parent && this.get(ancestor.parent)) {
      if (seen.has(ancestor.key)) throw new TicketError('link_cycle', `Parent link would create a cycle at ${ancestor.key}.`)
      seen.add(ancestor.key)
    }
    if (ticket.type === 'epic' && parent) throw new TicketError('invalid_parent', 'An epic cannot have a parent.')
    if (ticket.type === 'story' && parent && parent.type !== 'epic' && parent.type !== 'story') {
      throw new TicketError('invalid_parent', 'A Story parent must be an Epic or Story.')
    }
    if (ticket.type === 'subtask') {
      if (!parent || parent.type === 'subtask') {
        throw new TicketError('invalid_parent', 'A subtask requires a parent of another type.')
      }
      if (checkSubtaskParent && parent.type === 'story' && this.childStories(parent.key).length) {
        throw new TicketError('invalid_parent', '请选择该 Story 下的 Task 或 Bug 作为子任务的父单。')
      }
    }
  }

  private dependency(source: Ticket, target: Ticket, remove: boolean, actor: string): void {
    if (!remove) {
      const seen = new Set<string>()
      const queue = [target.key]
      while (queue.length) {
        const key = queue.pop()!
        if (key === source.key) throw new TicketError('link_cycle', `Linking ${source.key} to ${target.key} would create a dependency cycle.`)
        if (seen.has(key)) continue
        seen.add(key)
        for (const next of this.get(key).blocks) queue.push(next)
      }
    }
    for (const [ticket, field, key] of [[source, 'blocks', target.key], [target, 'blocked_by', source.key]] as const) {
      if (ticket[field].includes(key) === !remove) continue
      ticket[field] = remove ? ticket[field].filter(value => value !== key) : [...ticket[field], key]
      this.record(ticket, actor, { action: remove ? 'unlinked' : 'linked', field, summary: `${remove ? 'Removed' : 'Added'} ${field} link to ${key}` })
    }
  }

  links(key: string, links: TicketLinks, remove: boolean, actor: string): TicketView {
    const ticket = this.get(key)
    if (links.parent !== undefined) {
      guardIntent(ticket, actor, this.isRegisteredBot)
      const from = ticket.parent
      ticket.parent = links.parent === null ? null : normalizeKey(links.parent)
      this.checkHierarchy(ticket, from !== ticket.parent)
      if (from !== ticket.parent && ticket.type === 'subtask') this.checkLocalDeliveryTarget(ticket, this.executionEnv(ticket))
      this.record(ticket, actor, { action: remove ? 'unlinked' : 'linked', field: 'parent', from, to: ticket.parent, summary: ticket.parent ? `Set parent to ${ticket.parent}` : 'Removed parent' })
      this.settleAncestors(ticket, actor)
    }
    for (const other of links.blocks ?? []) this.dependency(ticket, this.get(other), remove, actor)
    for (const other of links.blocked_by ?? []) this.dependency(this.get(other), ticket, remove, actor)
    return this.view(key)
  }

  private normalizeStoryAcIds(type: TicketType, parent: string | null, requested: unknown, ac: readonly { story_ac_id?: unknown }[], key = '__new-ticket'): string[] | undefined {
    const requestedIds = Array.isArray(requested) ? requested.filter((id): id is string => typeof id === 'string' && !!id.trim()).map(id => id.trim()) : []
    const acIds = ac.flatMap(item => typeof item.story_ac_id === 'string' && item.story_ac_id.trim() ? [item.story_ac_id.trim()] : [])
    const ids = [...new Set([...requestedIds, ...acIds])]
    if (!ids.length) return undefined
    if (!['task', 'bug', 'subtask'].includes(type)) throw new TicketError('invalid_argument', '只有执行单可以关联验收标准。')
    const synthetic = { key, type, parent } as Ticket
    const storyKey = storyOf(synthetic, this.tickets)
    const story = storyKey ? this.tickets.get(storyKey) : undefined
    if (!story?.story_fields) throw new TicketError('invalid_argument', '只有挂在结构化 Story 下的执行单才能关联验收标准。')
    const known = new Set(story.story_fields.acceptance_criteria.map(item => item.id))
    for (const id of ids) if (!known.has(id)) throw new TicketError('invalid_argument', `${story.key} 没有验收标准 ${id}。`)
    return ids.sort(compareTicketKeys)
  }

  private collectStoryEvidence(ticket: StoredTicket, skipArchived: boolean): void {
    if (ticket.resolution !== 'done' || !ticket.story_ac_ids?.length) return
    const storyKey = storyOf(ticket, this.tickets)
    const story = storyKey ? this.get(storyKey) : undefined
    if (!story?.story_fields || story.status === 'cancelled' || skipArchived && story.status === 'done') return
    const artifacts = (ticket.meta?.acceptance_evidence ?? []).filter(item =>
      (item.kind === 'screenshot' || item.kind === 'video') && isReviewMedia(item.uri))
    const byId = new Map((ticket.ac ?? []).flatMap(item => item.story_ac_id ? [[item.id, item.story_ac_id] as const] : []))
    const evidenceByAc = new Map<string, AcceptanceArtifactMeta[]>()
    for (const artifact of artifacts) {
      const bound = (ticket.ac ?? []).find(item => item.evidence.includes(evidenceFileId(artifact.uri)))
      const ids = bound?.story_ac_id ? [bound.story_ac_id] : ticket.story_ac_ids
      for (const id of ids) {
        if (!story.story_fields.acceptance_criteria.some(item => item.id === id)) continue
        const list = evidenceByAc.get(id) ?? []
        if (!list.some(item => item.uri === artifact.uri)) list.push(artifact)
        evidenceByAc.set(id, list)
      }
    }
    let changed = false
    const nextCriteria = story.story_fields.acceptance_criteria.map(criterion => {
      if (!ticket.story_ac_ids!.includes(criterion.id)) return criterion
      const retained = (criterion.evidence ?? []).filter(item => item.ticket_key !== ticket.key)
      const additions = (evidenceByAc.get(criterion.id) ?? []).map(artifact => {
        const boundAcId = byId.size ? [...byId].find(([acId]) => (ticket.ac ?? []).find(item => item.id === acId)?.evidence.includes(evidenceFileId(artifact.uri)))?.[0] : undefined
        return {
          ticket_key: ticket.key, kind: artifact.kind, uri: artifact.uri, sha256: artifact.sha256, bytes: artifact.bytes,
          ...(artifact.width !== undefined && { width: artifact.width }), ...(artifact.height !== undefined && { height: artifact.height }),
          ...(boundAcId ? { ac_id: boundAcId } : {}),
          captured_at: this.now,
        }
      })
      const evidence = [...retained, ...additions.filter(item => !retained.some(old => old.uri === item.uri))]
      if (JSON.stringify(evidence) === JSON.stringify(criterion.evidence ?? [])) return criterion
      changed = true
      return { ...criterion, evidence }
    })
    if (!changed) return
    story.story_fields = { ...story.story_fields, acceptance_criteria: nextCriteria }
    story.description = projectStoryDescription(story.story_fields)
    this.record(story, 'system', { action: 'updated', field: 'story_fields', summary: `Collected evidence from ${ticket.key}` })
  }

  private authorizedBot(ticket: Ticket, actor: string): boolean {
    return isAuthorizedBot(ticket.project, actor, this.config.botScope, this.isRegisteredBot)
  }

  markAc(key: string, id: string, status: TicketAcDecision, note: string, actor = 'local'): TicketView {
    const ticket = this.get(key)
    const allowed = actor === 'ticket-bot' ? !canPlanTicket(ticket.type) && status !== 'skipped'
      : this.authorizedBot(ticket, actor) && this.isRegisteredBot?.(actor.slice(4))
    if (!allowed) throw new TicketError('forbidden_actor', '仅允许获项目授权的 Bot 标记验收标准，单据助手只能对执行单标记通过或未通过。')
    if (!TICKET_AC_DECISIONS.includes(status) || typeof note !== 'string' || !note.trim()) {
      throw new TicketError('invalid_argument', '标记验收标准时必须填写有效状态和备注。')
    }
    if (!canPlanTicket(ticket.type)) return this.markExecutionAc(ticket, id, status, note, actor)
    const story = ticket
    if (story.type !== 'story' || !story.story_fields) throw new TicketError('invalid_argument', `${story.key} 没有结构化验收标准。`)
    if (story.status !== 'in_progress') throw new TicketError('invalid_transition', 'Bot 只能在进行中的 Story 上勾选验收标准。')
    const criterion = story.story_fields.acceptance_criteria.find(item => item.id === id)
    if (!criterion) throw new TicketError('unknown_story_ac', `${story.key} 没有验收标准 ${id}。`)
    if (status === 'passed') {
      const tasks = this.storyTasks(story.key).filter(task => task.story_ac_ids?.includes(id) && !isCancelledTicket(task))
      if (tasks.length) {
        const open = tasks.filter(task => task.status !== 'done')
        if (open.length) throw new TicketError('story_ac_unmet', `${id} 还有未完成的关联任务：${open.map(task => task.key).join('、')}。`)
      } else {
        const { open, hasDone } = this.descendantState(story.key)
        if (open.length) throw new TicketError('story_ac_unmet', `${id} 还有未完成的子项：${open.join('、')}。`)
        if (!hasDone) throw new TicketError('story_ac_unmet', `${id} 没有关联的有效任务。`)
      }
    }
    criterion.status = status
    criterion.note = portableTicketText(note.trim())
    criterion.checked_by = actor
    criterion.checked_at = this.now
    story.description = projectStoryDescription(story.story_fields)
    this.record(story, actor, { action: 'updated', field: 'story_fields', summary: `AC ${id}: ${status}` })
    return this.view(key)
  }

  create(input: CreateInput, uploads?: PreparedTicketUpload[]): TicketView {
    const type = input.type ?? 'task'
    const labels = currentTicketLabels(revisedList([], input.labels))
    const project = input.project ?? null
    const deliverTo = this.normalizeDeliveryTarget(type, project, input.deliver_to)
    const parent = input.parent ? normalizeKey(input.parent) : null
    const env = this.ticketEnv(type, project, parent, input.env)
    const actor = input.reporter ?? 'local'
    if (input.epic_fields !== undefined && type !== 'epic') throw new TicketError('invalid_argument', 'epic_fields 只能写入 Epic。')
    if (input.story_fields !== undefined && type !== 'story') throw new TicketError('invalid_argument', 'story_fields 只能写入 Story。')
    if (type === 'epic') {
      requireHuman(actor, this.isRegisteredBot)
      if (input.human_input !== undefined) throw new TicketError('invalid_argument', 'Epic 请直接填写五项结构化字段，不使用用户原话补全。')
    }
    const epicFields = input.epic_fields === undefined ? undefined : validateEpicFields(input.epic_fields)
    const storyFields = input.story_fields === undefined ? undefined : normalizeStoryFields(input.story_fields)
    if ((type === 'epic' || type === 'story') && input.ac?.some(item => typeof item?.story_ac_id === 'string' && item.story_ac_id.trim())) {
      throw new TicketError('invalid_argument', '只有执行单可以关联验收标准。')
    }
    const ac = ticketACItems(input.ac, type, this.now)
    const storyAcIds = this.normalizeStoryAcIds(type, parent, input.story_ac_ids, ac)
    const structuredDescription = epicFields ? projectEpicDescription(epicFields) : storyFields ? projectStoryDescription(storyFields) : undefined
    const humanInput = input.human_input === undefined ? undefined : checkHumanInput(input.human_input)
    // A ticket raised from a person's words alone still needs a readable title until a Bot completes it.
    const suppliedTitle = input.title?.trim()
    const title = suppliedTitle || (humanInput === undefined ? '' : placeholderTitle(humanInput))
    if (!title) throw new TicketError('invalid_argument', 'Supply a title or the person’s own words.')
    if (suppliedTitle) checkTicketTitle(suppliedTitle)
    const description = structuredDescription ?? input.description ?? ''
    checkTicketDescription(description, type)
    const projects = project === null ? null : this.projectCatalog()
    if (project !== null && projects && projects.size > 0 && !projects.has(project)) {
      if (deliverTo) {
        throw new TicketError('unsupported_delivery_target', `Cannot verify local branch '${deliverTo}' because project '${project}' is not registered.`)
      }
      throw new TicketError('unknown_project', `Unknown project '${project}'. Registered project IDs: ${[...projects.keys()].sort().join(', ')}.`)
    }
    const key = this.allocateKey(project, input.prefix)
    const externalSource = input.external_source === undefined ? undefined : parseExternalSource(input.external_source)
    const pipelineFailure = input.pipeline_failure === undefined ? undefined : parsePipelineFailure(input.pipeline_failure)
    let supersedes: string | undefined
    if (input.supersedes !== undefined) {
      if (type !== 'story') throw new TicketError('invalid_argument', '只有 Story 可以设置取代关系。')
      this.requireSupersedesHuman(actor)
      supersedes = this.validateSupersedes({ key, type, project }, input.supersedes).key
    }
    // Details a caller supplied are already complete; words alone wait for a channel Bot to fill the rest in.
    const enrichment = humanInput === undefined || type === 'epic' ? undefined
      : storyFields !== undefined ? { status: 'done' as const, requested_at: this.now }
      : input.enrich === true || input.enrich === undefined && !description.trim()
        ? { status: 'pending' as const, requested_at: this.now } : { status: 'done' as const, requested_at: this.now }
    const ticket: Ticket = {
      key, project, type, title, description, status: initialStatus(type, input.status),
      ...(humanInput === undefined ? {} : { human_input: humanInput }),
      ...(epicFields === undefined ? {} : { epic_fields: epicFields }),
      ...(storyFields === undefined ? {} : { story_fields: storyFields }),
      ...(supersedes === undefined ? {} : { supersedes }),
      ...(deliverTo === undefined ? {} : { deliver_to: deliverTo }),
      ...(env === undefined ? {} : { env }),
      priority: input.priority ?? 'medium', labels, assignee: input.assignee ?? null, reporter: actor,
      parent, blocked_reason: null, resolution: null, blocks: [], blocked_by: [],
      spec_paths: revisedList([], input.spec_paths), spec_tests: editSpecs([], { add: input.spec_tests }, this.now),
      ac, ...(storyAcIds === undefined ? {} : { story_ac_ids: storyAcIds }),
      acceptance: input.acceptance ? acceptanceSpec(input.acceptance) : null, sessions: [],
      meta: enrichment || pipelineFailure
        ? {
            ...emptyMeta(),
            ...(enrichment ? { enrichment } : {}),
            ...(pipelineFailure ? { pipeline_failure: pipelineFailure } : {}),
          }
        : null,
      ...(input.sourceChannelId === undefined ? {} : { sourceChannelId: bridgeId(input.sourceChannelId, 'source channel') }),
      ...(input.sourceThreadId === undefined ? {} : { sourceThreadId: bridgeId(input.sourceThreadId, 'source thread') }),
      ...(externalSource === undefined ? {} : { external_source: externalSource }),
      comments: [], history: [], created_at: this.now, updated_at: this.now,
    }
    this.checkLocalDeliveryTarget(ticket, this.executionEnv(ticket))
    this.tickets.set(key, ticket)
    this.checkHierarchy(ticket, true)
    this.record(ticket, actor, { action: 'created', summary: `Created ${ticket.type} in ${ticket.status}` })
    if (supersedes) this.cancelSupersededWork(ticket, this.get(supersedes), actor)
    this.attach(key, uploads, actor)
    const view = this.links(key, { blocks: input.blocks, blocked_by: input.blocked_by }, false, actor)
    if (this.events && !view.story_key) this.changes.push({ type: 'ticket.created', ticket: structuredClone(view) })
    return view
  }

  update(key: string, input: UpdateInput, actor: string, enrichment?: EnrichmentRequest, uploads?: PreparedTicketUpload[]): TicketView {
    const ticket = this.get(key)
    assertWorktreeAvailable(dirname(this.dir), ticket.meta?.worktree_id, this.reservationToken)
    const type = input.type ?? ticket.type
    const storyDefinitionChanged = input.title !== undefined || input.description !== undefined || input.human_input !== undefined ||
      input.type !== undefined || input.parent !== undefined || input.acceptance !== undefined || input.ac !== undefined ||
      input.story_ac_ids !== undefined || input.epic_fields !== undefined || input.story_fields !== undefined || input.supersedes !== undefined ||
      input.priority !== undefined || input.assignee !== undefined || input.labels !== undefined || input.addLabels?.length || input.removeLabels?.length ||
      input.addPaths?.length || input.removePaths?.length || input.specs?.replace || input.specs?.add?.length || input.specs?.remove?.length ||
      input.env !== undefined || input.deliver_to !== undefined || input.worktree_id !== undefined || uploads?.length
    if (ticket.type === 'story' && ticket.status !== 'backlog' && storyDefinitionChanged) {
      throw new TicketError('story_immutable', '进行中或已关闭的 Story 不可修改内容；如需调整需求，请新建 Story 并使用 supersedes 取代旧 Story。')
    }
    if (input.supersedes !== undefined) {
      if (type !== 'story') throw new TicketError('invalid_argument', '只有 Story 可以设置取代关系。')
      this.requireSupersedesHuman(actor)
    }
    const supersedes = input.supersedes === undefined || input.supersedes === null
      ? undefined : this.validateSupersedes({ key: ticket.key, type, project: ticket.project }, input.supersedes).key
    // Test results (status and evidence) are execution data. The definitions are intent: an authorized Bot may edit
    // the title, structured fields and spec definitions of a Story, and everything else belongs to a person.
    if ([input.description, input.human_input, input.type, input.parent, input.acceptance, input.ac, input.story_ac_ids, input.epic_fields, input.supersedes].some(field => field !== undefined) ||
      input.addPaths?.length || input.removePaths?.length) {
      guardIntent(ticket, actor, this.isRegisteredBot)
    } else if (input.title !== undefined || input.story_fields !== undefined ||
      input.specs?.replace || input.specs?.add?.length || input.specs?.remove?.length) {
      if (!this.authorizedBot(ticket, actor) || ticket.type !== 'story') guardIntent(ticket, actor, this.isRegisteredBot)
    }
    if (input.type && canPlanTicket(input.type) && isAwaitingDecision(ticket)) {
      throw new TicketError('invalid_transition', 'A ticket that awaits a decision cannot become an Epic or Story. Settle the decision first.')
    }
    if ((ticket.meta?.pending_cleanup || ticket.meta?.close_cleanup_requested) &&
        [input.type, input.deliver_to, input.worktree_id, input.labels, input.addLabels, input.removeLabels].some(value => value !== undefined)) {
      throw new TicketError('cleanup_pending', 'Complete ticket delivery before changing its delivery target or worktree binding.')
    }
    if (input.epic_fields !== undefined && type !== 'epic') throw new TicketError('invalid_argument', 'epic_fields 只能写入 Epic。')
    if (input.story_fields !== undefined && type !== 'story') throw new TicketError('invalid_argument', 'story_fields 只能写入 Story。')
    if (type === 'epic' && input.human_input !== undefined) throw new TicketError('invalid_argument', 'Epic 请直接填写五项结构化字段，不使用用户原话补全。')
    const planning = canPlanTicket(type)
    const leavingPlanning = canPlanTicket(ticket.type) && !planning
    if (type !== ticket.type && (planning || leavingPlanning) && (ticket.status === 'done' || ticket.status === 'cancelled')) {
      this.requirePlanningHuman(actor)
    }
    const parent = input.parent === undefined ? ticket.parent : input.parent && normalizeKey(input.parent)
    const env = this.ticketEnv(type, ticket.project, parent, input.env, leavingPlanning ? undefined : ticket.env)
    const deliverTo = this.normalizeDeliveryTarget(type, ticket.project, input.deliver_to)
    const nextTarget = input.deliver_to !== undefined || leavingPlanning ? deliverTo : ticket.deliver_to
    const next = { type, project: ticket.project, env, deliver_to: nextTarget, parent }
    if (input.deliver_to !== undefined && this.deliveryTarget(next)?.branch !== this.deliveryTarget(ticket)?.branch &&
      (ticket.meta?.worktree_id || ticket.meta?.attempts || ticket.history.some(entry =>
        entry.to_status === 'in_progress' || entry.field === 'worktree_id' && entry.to))) {
      throw new TicketError('delivery_target_locked', 'The delivery branch is locked after work starts. Create a new ticket to deliver to a different branch.')
    }
    if (input.deliver_to !== undefined || input.env !== undefined || next.parent !== ticket.parent || type !== ticket.type) {
      this.checkLocalDeliveryTarget(next, this.executionEnv(next))
    }
    if ((input.env !== undefined || input.type !== undefined) && env !== ticket.env) {
      for (const child of this.tickets.values()) {
        if (child.type === 'subtask' && child.parent === ticket.key) this.checkLocalDeliveryTarget(child, env)
      }
    }
    // Declarations are the reviewed contract. They stay locked once a ticket entered review, and also while an
    // automated review round holds a candidate.
    const reviewing = isAwaitingDecision(ticket) || !!(ticket.meta?.todo_id && ticket.meta.candidate_commit) ||
      !!ticket.meta?.pending_cleanup || !!ticket.meta?.review_summary
    if (input.ac !== undefined && (reviewing || ticket.history.some(entersReview))) {
      throw new TicketError('ac_locked', 'AC declarations cannot be replaced after the ticket enters review.')
    }
    const nextAc = input.ac !== undefined ? ticketACItems(input.ac, type, this.now) : planning ? [] : ticket.ac ?? []
    const storyAcIds = input.story_ac_ids === undefined ? undefined
      : this.normalizeStoryAcIds(type, parent, input.story_ac_ids, nextAc, ticket.key)
    // A person's own words belong to that person: an agent may record words a ticket has none of, but never rewrite them.
    const humanInput = input.human_input === undefined ? undefined : checkHumanInput(input.human_input)
    if (humanInput !== undefined && ticket.human_input !== undefined && humanInput !== ticket.human_input &&
        !isHumanActor(actor, this.isRegisteredBot)) {
      throw new TicketError('human_input_protected', '只有人类可以修改原话。')
    }
    const epicFields = input.epic_fields === undefined ? undefined : validateEpicFields({ ...ticket.epic_fields, ...input.epic_fields })
    const storyFields = input.story_fields === undefined ? undefined : normalizeStoryFields(input.story_fields, ticket.story_fields)
    const structuredDescription = epicFields ? projectEpicDescription(epicFields) : storyFields ? projectStoryDescription(storyFields) : undefined
    const description = structuredDescription ?? input.description
    if (enrichment) {
      checkEnrichmentUpdate(ticket, enrichment, actor, input)
      if (uploads?.length) throw new TicketError('invalid_argument', 'Enrichment cannot attach files.')
    }
    if (description !== undefined && description !== ticket.description &&
        ['in_progress', 'blocked'].includes(ticket.status) && !isHumanActor(actor, this.isRegisteredBot)) {
      checkDescriptionExpansion(ticket.description, description)
    }
    if (input.title !== undefined && input.title !== ticket.title) checkTicketTitle(input.title)
    if ((description !== undefined && description !== ticket.description) || (input.type === 'story' && ticket.type !== 'story')) {
      checkTicketDescription(description ?? ticket.description, type)
    }
    if (input.type === 'subtask' && ticket.type !== 'subtask' && this.list({ parent: ticket.key }).length) {
      throw new TicketError('invalid_parent', 'A ticket with children cannot become a subtask.')
    }
    const change = <K extends keyof Ticket>(field: K, to: Ticket[K] | undefined) => {
      if (to === undefined || JSON.stringify(ticket[field]) === JSON.stringify(to)) return
      const from = ticket[field]
      ticket[field] = to
      this.record(ticket, actor, { action: 'updated', field, from, to, summary: `Updated ${field}` })
    }
    const previousHumanInput = ticket.human_input
    const previousDescription = ticket.description
    const previousSupersedes = ticket.supersedes
    if (input.acceptance) change('acceptance', acceptanceSpec(input.acceptance, ticket.acceptance))
    change('title', input.title)
    change('description', description)
    change('human_input', humanInput)
    if (epicFields !== undefined) change('epic_fields', epicFields)
    if (storyFields !== undefined) change('story_fields', storyFields)
    if (input.supersedes !== undefined && previousSupersedes !== supersedes) {
      if (supersedes === undefined) delete ticket.supersedes
      else ticket.supersedes = supersedes
      this.record(ticket, actor, { action: 'updated', field: 'supersedes', from: previousSupersedes, to: supersedes, summary: 'Updated supersedes' })
    }
    this.settleEnrichment(ticket, actor, {
      wordsChanged: type !== 'epic' && humanInput !== undefined && humanInput !== previousHumanInput,
      detailsWritten: !!description?.trim() && (!!enrichment || description !== previousDescription),
      done: input.enrichment_done === true || type === 'epic' && ticket.meta?.enrichment?.status === 'pending',
    })
    const previousParent = ticket.parent
    const previousType = ticket.type
    change('type', input.type)
    if (type !== previousType && planning) readPlanningStatus(ticket)
    change('priority', input.priority)
    change('assignee', input.assignee)
    change('parent', parent)
    if (input.parent !== undefined || input.type !== undefined) {
      this.checkHierarchy(ticket, previousParent !== ticket.parent || previousType !== ticket.type)
    }
    if (input.parent !== undefined || input.type !== undefined) this.settleAncestors(ticket, actor)
    if (input.type !== undefined && input.type !== 'story' && input.type !== 'epic' &&
      [...this.tickets.values()].some(child => child.parent === ticket.key && child.type === 'story')) {
      throw new TicketError('invalid_parent', 'A ticket with child Stories must remain an Epic or Story.')
    }
    if (input.supersedes !== undefined && previousSupersedes !== supersedes && supersedes) {
      this.cancelSupersededWork(ticket, this.get(supersedes), actor)
    }
    // A stale target on a planning ticket cannot become an execution target through a type change.
    if (deliverTo !== undefined) change('deliver_to', deliverTo)
    else if ((planning || leavingPlanning || input.deliver_to !== undefined) && ticket.deliver_to !== undefined) {
      const from = ticket.deliver_to
      delete ticket.deliver_to
      this.record(ticket, actor, { action: 'updated', field: 'deliver_to', from, summary: 'Cleared the delivery target' })
    }
    if (env !== undefined) change('env', env)
    else if (ticket.env !== undefined) {
      const from = ticket.env
      delete ticket.env
      this.record(ticket, actor, { action: 'updated', field: 'env', from, summary: 'Cleared the device assignment' })
    }
    if (leavingPlanning && ticket.status === 'backlog') this.moveTicket(ticket, 'todo', actor)
    if (input.worktree_id !== undefined) this.bindWorktree(ticket, input.worktree_id?.trim() ?? null, actor)
    change('labels', currentTicketLabels(revisedList(input.labels ?? ticket.labels, input.addLabels, input.removeLabels)))
    change('spec_paths', revisedList(ticket.spec_paths, input.addPaths, input.removePaths))
    if (input.ac !== undefined) change('ac', nextAc)
    else if (planning && ticket.ac?.length) change('ac', [])
    if (input.story_ac_ids !== undefined) {
      if (storyAcIds !== undefined) change('story_ac_ids', storyAcIds)
      else if (ticket.story_ac_ids !== undefined) {
        const from = ticket.story_ac_ids
        delete ticket.story_ac_ids
        this.record(ticket, actor, { action: 'updated', field: 'story_ac_ids', from, summary: 'Updated story_ac_ids' })
      }
    } else if (planning && ticket.story_ac_ids !== undefined) {
      const from = ticket.story_ac_ids
      delete ticket.story_ac_ids
      this.record(ticket, actor, { action: 'updated', field: 'story_ac_ids', from, summary: 'Cleared story_ac_ids' })
    }
    if (input.specs) {
      const before = ticket.spec_tests
      ticket.spec_tests = editSpecs(before, input.specs, this.now)
      const oldItems = new Map(before.map(item => [item.id, item]))
      const newItems = new Map(ticket.spec_tests.map(item => [item.id, item]))
      const changed = [...new Set([...oldItems.keys(), ...newItems.keys()])].filter(id => oldItems.get(id) !== newItems.get(id))
      if (changed.length) this.record(ticket, actor, { action: 'spec_updated', field: 'spec_tests', summary: `Updated spec tests: ${changed.join(', ')}` })
    }
    this.attach(key, uploads, actor)
    return this.view(key)
  }

  attach(key: string, uploads: PreparedTicketUpload[] | undefined, actor: string, references: string[] = []): string[] {
    if (!uploads?.length && !references.length) return []
    const ticket = this.get(key)
    const known = new Map((ticket.attachments ?? []).map(item => [item.id, item]))
    const paths = new Set((ticket.attachments ?? []).map(item => item.path.toLowerCase()))
    for (const upload of uploads ?? []) {
      if (known.has(upload.sha256)) continue
      const item = ticketAttachmentFor(ticket.key, upload, actor, this.now)
      const destination = item.path.toLowerCase()
      if (paths.has(destination)) throw new TicketError('attachment_conflict', 'An attachment with this name and hash prefix already exists. Rename the file and retry.')
      known.set(item.id, item)
      paths.add(destination)
      this.attachmentWrites.set(item.path.slice('attachments/'.length), upload.data)
    }
    const artifacts = new Set([...(ticket.meta?.acceptance_evidence ?? []), ...ticket.comments.flatMap(comment => comment.evidence ?? [])].map(item => item.uri))
    if (references.some(ref => !known.has(ref) && !artifacts.has(ref))) {
      throw new TicketError('invalid_attachment', 'Select attachments or verified evidence from this ticket.')
    }
    if (known.size > (ticket.attachments?.length ?? 0)) {
      ticket.attachments = [...known.values()]
      this.record(ticket, actor, { action: 'updated', field: 'attachments', summary: 'Added ticket attachments' })
    }
    return [...new Set([...references, ...(uploads ?? []).map(upload => upload.sha256)])]
  }

  pendingEnrichments() {
    return [...this.tickets.values()].filter(ticket => ticket.meta?.enrichment?.status === 'pending')
      .map(ticket => summary(ticket, this.deliveryTarget(ticket)))
  }

  failEnrichment(request: EnrichmentRequest, reason: string) {
    const current = this.tickets.get(request.key)
    if (!current || !pendingEnrichment(current, request)) return
    const ticket = this.get(request.key)
    ticket.meta!.enrichment = { status: 'failed', requested_at: request.requestedAt, updated_at: this.now, error: reason }
    this.record(ticket, 'system', { action: 'updated', field: 'enrichment', to: 'failed', reason, summary: 'Enrichment failed' })
  }

  /**
   * Keeps the channel Bot round in step with the ticket. A person rewriting the words asks for a new round; a
   * Bot or agent writing the details it owed finishes the pending one.
   */
  private settleEnrichment(ticket: StoredTicket, actor: string, changed: { wordsChanged: boolean; detailsWritten: boolean; done: boolean }): void {
    const current = ticket.meta?.enrichment
    const pending = current?.status === 'pending'
    let next: TicketEnrichment | undefined
    if (changed.wordsChanged && isHumanActor(actor, this.isRegisteredBot)) {
      // The request time also identifies a wake, even for consecutive edits in the same millisecond.
      const previous = Date.parse(current?.requested_at ?? '')
      next = { status: 'pending', requested_at: previous >= Date.parse(this.now) ? new Date(previous + 1).toISOString() : this.now }
    } else if (changed.done && current) next = { ...current, status: 'done', updated_at: this.now }
    else if (pending && changed.detailsWritten) {
      next = { ...current, status: 'done', updated_at: this.now, ...(actor.startsWith('bot:') && { bot_id: actor.slice(4) }) }
    }
    if (!next || (current?.status === 'done' && next.status === 'done' && current.updated_at === next.updated_at)) return
    ticket.meta = { ...(ticket.meta ?? emptyMeta()), enrichment: next }
    this.record(ticket, actor, { action: 'updated', field: 'enrichment', to: next.status, summary: `Enrichment ${next.status}` })
  }

  attachmentSources(key: string): AttachmentSource[] {
    const seen = new Set<string>()
    const sources: AttachmentSource[] = []
    for (let ticket: Ticket | undefined = this.get(key); ticket && !seen.has(ticket.key); ticket = this.tickets.get(ticket.parent ?? '')) {
      seen.add(ticket.key)
      if (ticket.attachments?.length) sources.push({ key: ticket.key, attachments: ticket.attachments })
    }
    for (const child of this.tickets.values()) {
      if (child.type === 'subtask' && child.attachments?.length && child.key !== key && this.executionUnit(child) === key) {
        sources.push({ key: child.key, attachments: child.attachments })
      }
    }
    return sources
  }

  comment(key: string, body: string, author: string, references?: string[], uploads?: PreparedTicketUpload[], notify = true): TicketView {
    const attachments = this.attach(key, uploads, author, references)
    if (!body.trim() && !attachments.length) throw new TicketError('invalid_argument', 'Supply comment text or an attachment.')
    const ticket = this.get(key)
    const evidence = ticket.meta?.acceptance_evidence?.filter(item => attachments.includes(item.uri))
    this.addComment(ticket, body, author, attachments, evidence)
    const view = this.view(key)
    if (notify && this.events && isHumanActor(author, this.isRegisteredBot)) {
      this.changes.push(commentEvent(structuredClone(view), view.comments.at(-1)!))
    }
    return view
  }

  syncComment(key: string, body: string, author: string, lists: SyncTaskLists): void {
    this.addComment(this.get(key), body, author, [], undefined, lists)
  }

  private addComment(ticket: Ticket, body: string, author: string, attachments: string[], evidence?: AcceptanceArtifactMeta[], lists?: SyncTaskLists): string {
    const id = `c${ticket.comments.length + 1}`
    ticket.comments.push({ id, body: portableTicketText(body), author, created_at: this.now, ...lists,
      ...(attachments.length && { attachments }), ...(evidence?.length && { evidence }) })
    this.record(ticket, author, { action: 'commented', summary: `Added comment ${id}` })
    return id
  }

  move(key: string, to: TicketStatus, actor: string, reason?: string, resolution?: TicketResolution, close = false, decision?: TicketHistoryEntry['decision']): TicketView {
    const ticket = this.get(key)
    this.moveTicket(ticket, to, actor, reason, resolution, close, decision)
    return this.view(key)
  }

  parentStory(key: string): string | undefined {
    const ticket = this.tickets.get(key)
    if (!ticket || ticket.type === 'epic') return
    if (ticket.type !== 'story') return storyOf(ticket, this.tickets)
    if (ticket.parent && this.tickets.get(ticket.parent)?.type === 'story') return ticket.parent
  }

  /** Follow parent links through archived nodes too. Parents precede their children. */
  private descendantState(key: string) {
    const children = new Map<string, string[]>()
    for (const ticket of this.tickets.values()) {
      if (!ticket.parent) continue
      const siblings = children.get(ticket.parent) ?? []
      siblings.push(ticket.key)
      children.set(ticket.parent, siblings)
    }
    const branch = new Set([key])
    const open: string[] = []
    let hasDone = false
    for (const parent of branch) {
      for (const child of children.get(parent) ?? []) {
        if (branch.has(child)) throw new TicketError('link_cycle', `Cyclic ticket parent at ${child}.`)
        branch.add(child)
        const { status, resolution } = this.tickets.get(child)!
        if (status === 'done' && !exceptionalClose(resolution)) hasDone = true
        if (status !== 'done' && status !== 'cancelled') open.push(child)
      }
    }
    return { open, hasDone }
  }

  openDescendants(key: string): string[] {
    return this.descendantState(key).open
  }

  /** Unpassed Story ACs ready for verification after `trigger` reaches done. */
  verifiableStoryAc(storyKey: string, trigger: Pick<Ticket, 'type' | 'status' | 'resolution' | 'story_ac_ids'>): string[] {
    const story = this.tickets.get(storyKey)
    if (story?.type !== 'story' || story.status !== 'in_progress' || !story.story_fields) return []
    if (trigger.type === 'epic' || trigger.status !== 'done' || trigger.resolution !== 'done') return []
    const tasks = this.storyTasks(story.key)
    let allChildrenDone: boolean | undefined
    const hasAllChildrenDone = () => {
      if (allChildrenDone === undefined) {
        const { open, hasDone } = this.descendantState(story.key)
        allChildrenDone = !open.length && hasDone
      }
      return allChildrenDone
    }
    return story.story_fields.acceptance_criteria
      .filter(item => {
        if (!isUnpassedAc(item)) return false
        const linked = tasks.filter(child => child.story_ac_ids?.includes(item.id) && !isCancelledTicket(child))
        if (linked.length) {
          return !canPlanTicket(trigger.type) && Boolean(trigger.story_ac_ids?.includes(item.id)) &&
            linked.every(child => child.status === 'done')
        }
        return hasAllChildrenDone()
      })
      .map(item => item.id)
  }

  async autoCloseStories(key: string, pendingDecision?: (project: string | null, key: string) => Promise<boolean>): Promise<string[]> {
    const closed: string[] = []
    let story = this.tickets.get(key)
    while (story?.type === 'story' && story.status === 'in_progress') {
      const criteria = story.story_fields?.acceptance_criteria ?? []
      if (story.sync_round || criteria.some(isUnpassedAc)) return closed
      if (story.blocked_by.some(id => {
        const status = this.tickets.get(id)?.status
        return status !== 'done' && status !== 'cancelled'
      })) return closed
      const { open, hasDone } = this.descendantState(story.key)
      if (open.length || !hasDone || await pendingDecision?.(story.project, story.key)) return closed
      const reason = criteria.length ? '全部子单已完成且 AC 核验通过，自动关闭' : '全部子单已完成，自动关闭'
      this.moveTicket(this.get(story.key), 'done', 'system', reason, 'done', false, undefined, 'auto-close')
      closed.push(story.key)
      story = story.parent ? this.tickets.get(story.parent) : undefined
    }
    return closed
  }

  completeBranch(key: string, actor: string, reason?: string): TicketView {
    requireHuman(actor, this.isRegisteredBot)
    const root = this.get(key)
    const open = this.openDescendants(root.key)
    if (!canPlanTicket(root.type)) throw new TicketError('invalid_transition', 'Only a Story or Epic can complete a branch.')
    const completing = new Set([...open.reverse(), root.key])
    for (const id of completing) {
      const ticket = this.get(id)
      if (!canPlanTicket(ticket.type)) {
        throw new TicketError('delivery_gate_unmet', `请先通过 ticket.deliver 合入 ${id}，或通过 ticket.close 取消。`)
      }
      this.moveTicket(ticket, 'done', actor, reason, 'done', false, undefined, { completing })
    }
    this.settleAncestors(root, actor)
    return this.view(root.key)
  }

  private requirePlanningHuman(actor: string): void {
    if (!isHumanActor(actor, this.isRegisteredBot)) throw new TicketError('forbidden_actor', '仅允许人工转换已完成或已取消单据的规划类型。')
  }

  private guardPlanningActor(ticket: Ticket, to: TicketStatus, actor: string): void {
    if (ticket.type === 'story' && ticket.status !== to && !ticketStatusDestinations(ticket.type, ticket.status).includes(to)) return
    if (canPlanTicket(ticket.type) && ['done', 'cancelled'].some(state => state === ticket.status || state === to) &&
        !isHumanActor(actor, this.isRegisteredBot) && !this.authorizedBot(ticket, actor)) {
      throw new TicketError('forbidden_actor', '仅允许人工或获项目授权的 Bot 完成、取消或重新打开 Epic 与 Story。')
    }
  }

  /** The first child to start work moves the backlog Epics and Stories above it to in_progress. */
  private settleAncestors(ticket: Ticket, actor: string): void {
    if (!hasStarted(ticket)) return
    for (const ancestor of ancestors(ticket, this.tickets)) {
      if (canPlanTicket(ancestor.type) && ancestor.status === 'backlog') this.moveTicket(this.get(ancestor.key), 'in_progress', actor, '子项已开始执行')
    }
  }

  private moveTicket(ticket: StoredTicket, to: TicketStatus, actor: string, reason?: string, resolution?: TicketResolution, close = false,
    decision?: TicketHistoryEntry['decision'], operation?: 'auto-close' | 'resume-review' | 'deliver' | 'target-missing' | 'resume-integration' | { completing: ReadonlySet<string> }, ignoreChecks = false): void {
    const completing = typeof operation === 'object' ? operation.completing : undefined
    assertWorktreeAvailable(dirname(this.dir), ticket.meta?.worktree_id, this.reservationToken)
    if (ticket.meta?.pending_cleanup) throw new TicketError('cleanup_pending', 'Complete ticket delivery before moving the ticket.')
    const from = ticket.status
    const planning = canPlanTicket(ticket.type)
    if (planning && to === 'done' && exceptionalClose(resolution)) to = 'cancelled'
    if (operation !== 'auto-close') this.guardPlanningActor(ticket, to, actor)
    if (from === 'cancelled' && ticket.meta?.close_cleanup_requested) throw new TicketError('cleanup_pending', 'Complete worktree cleanup before reopening the ticket.')
    if (!planning && to === 'cancelled' && !isHumanActor(actor, this.isRegisteredBot)) {
      if (!this.authorizedBot(ticket, actor)) throw new TicketError('forbidden_actor', '仅允许人工或获项目授权的 Bot 取消执行单。')
    }
    if (planning && to === 'done' && !completing) {
      const openStories = this.descendantStories(ticket.key).filter(child => !isCancelledTicket(child) && child.status !== 'done')
      if (openStories.length) throw new TicketError('open_child_stories', `请先完成或取消未完结的子 Story：${openStories.map(child => child.key).join('、')}。`)
      if (ticket.type === 'story') {
        const open = this.storyTasks(ticket.key).filter(child => !isCancelledTicket(child) && child.status !== 'done')
        if (open.length) throw new TicketError('open_child_tasks', `请先完成或取消未完结的子任务：${open.map(child => child.key).join('、')}。`)
      }
    }
    const text = portableTicketText(reason)
    const cancelReason = text?.trim()
    if (to === 'cancelled' && planning && !cancelReason) throw new TicketError('invalid_argument', '取消 Epic 或 Story 时必须填写取消原因。')
    // A resumed review keeps its verdict, evidence and AC judgments: automation continues the same review.
    const awaiting = isAwaitingDecision(ticket)
    const resumed = awaiting && operation === 'resume-review'
    // Work resumes under the same status once the decision is settled.
    const settled = awaiting && to === from
    if (!settled) transition(ticket, to, other => this.get(other), resolution, text, operation === 'deliver', completing, ignoreChecks)
    if (to === 'done' && ticket.type !== 'story' && ticket.resolution === 'done') this.collectStoryEvidence(ticket, !!completing)
    if (to === 'cancelled') ticket.cancelled_reason = cancelReason || null
    if (to === 'cancelled' && ticket.meta?.worktree_id) {
      ticket.meta.close_cleanup_requested = true
    }
    const reviewed = ticket.meta?.reviewed_story
    if (reviewed && ticket.meta) {
      if (ticket.type === 'story' && to === 'done' && ticket.resolution === 'done' && testsPassed(ticket)) {
        ticket.meta.acceptance_evidence = reviewed.artifacts
      }
      delete ticket.meta.reviewed_story
    }
    if (from === 'done' && ticket.type === 'story' && ticket.meta) ticket.meta.acceptance_evidence = []
    if (ticket.sync_requested && ['done', 'cancelled', 'blocked', 'backlog'].includes(to)) delete ticket.sync_requested
    if (ticket.sync_round && ['done', 'cancelled', 'blocked', 'backlog', 'todo'].includes(to)) delete ticket.sync_round
    // Rework after a pending decision ends the current review round; a delivery only drops its pending handoff.
    if (awaiting && to !== 'done' && !resumed && operation !== 'target-missing') this.endReviewRound(ticket)
    if (ticket.meta) delete ticket.meta.awaiting_decision
    if (ticket.meta && from === 'in_progress' && to === 'done') {
      delete ticket.meta.escalation
      delete ticket.meta.review_reply
    }
    if (ticket.meta && ['done', 'cancelled', 'blocked', 'todo', 'backlog'].includes(to)) {
      delete ticket.meta.review_required
    }
    if (to === 'blocked') {
      delete ticket.blocked_kind
      delete ticket.blocked_severity
      delete ticket.auto_resume
    }
    if (ticket.meta && from === 'blocked') {
      delete ticket.meta.escalation
      if (operation !== 'resume-integration') {
        delete ticket.meta.last_failure
        delete ticket.meta.integration_failure
      }
      if (isHumanActor(actor, this.isRegisteredBot)) delete ticket.meta.worker_rounds
      delete ticket.meta.worker_request
    }
    if (planning && (to === 'cancelled' || to === 'backlog' || from === 'done' || from === 'cancelled')) delete ticket.sync_plan
    if (settled) {
      this.record(ticket, actor, { action: 'updated', field: 'awaiting_decision', to: null, reason, summary: 'Resumed after the pending decision' })
      return
    }
    this.record(ticket, actor, { action: 'transition', from_status: from, to_status: to, reason: to === 'cancelled' ? cancelReason : reason,
      resolution: ticket.resolution, ...(decision && { decision }), summary: `${close && !planning ? '直接 close · ' : ''}${from} -> ${to}` })
    if (!completing && ['in_progress', 'done'].includes(to)) this.settleAncestors(ticket, actor)
  }

  /** Holds a managed ticket for the project channel or a person. The Router leaves it alone until the hold is cleared. */
  private awaitDecision(ticket: StoredTicket, actor: string, reason?: string): void {
    assertWorktreeAvailable(dirname(this.dir), ticket.meta?.worktree_id, this.reservationToken)
    const meta = ticket.meta
    if (!meta?.todo_id || isAwaitingDecision(ticket)) return
    if (meta.pending_cleanup) throw new TicketError('cleanup_pending', 'Complete ticket delivery before moving the ticket.')
    const text = portableTicketText(reason)
    meta.awaiting_decision = { at: this.now, actor, ...(text && { reason: text }) }
    this.record(ticket, actor, { action: 'updated', field: 'awaiting_decision', to: meta.awaiting_decision, reason, summary: 'Awaiting a decision' })
  }

  /** Review replies and escalation are round-specific. AC decisions and their media persist. */
  private endReviewRound(ticket: Ticket): void {
    if (!ticket.meta) return
    delete ticket.meta.escalation
    delete ticket.meta.review_reply
    delete ticket.meta.review_summary
    ticket.meta.acceptance_evidence = retainBoundEvidence(ticket, [])
    this.pruneACEvidence(ticket)
  }

  claim(key: string, input: { todo_id: string; worktree_id: string; branch: string }): TicketView {
    const ticket = this.get(key)
    if (ticket.status !== 'todo') throw new TicketError('invalid_transition', 'Only a todo ticket can be claimed.')
    if (ticket.project === null) throw new TicketError('worktree_requires_project', `Bind ${ticket.key} to a project before dispatch.`)
    const previous = ticket.meta
    if (previous?.todo_id == null && previous?.worktree_id != null && previous.worktree_id !== input.worktree_id) {
      throw new TicketError('worktree_conflict', `${ticket.key} is bound to worktree ${previous.worktree_id} outside the router. Release it before dispatch.`)
    }
    const worktreeId = previous?.worktree_id ?? input.worktree_id
    this.assertWorktreeNotExternal(worktreeId)
    this.assertWorktreeFree(ticket, worktreeId)
    ticket.meta = {
      ...emptyMeta(), acceptance_evidence: retainBoundEvidence(ticket, []), todo_id: previous?.todo_id ?? input.todo_id, worktree_id: worktreeId,
      branch: previous?.branch ?? input.branch, attempts: (previous?.attempts ?? 0) + 1,
      ...(previous?.worker_rounds && { worker_rounds: previous.worker_rounds }),
      ...(previous?.enrichment && { enrichment: previous.enrichment }),
      ...(previous?.pipeline_failure && { pipeline_failure: previous.pipeline_failure }),
    }
    this.pruneACEvidence(ticket)
    return this.move(key, 'in_progress', 'router')
  }

  recordWorktreeCreated(key: string, branch: string): TicketView {
    const ticket = this.get(key)
    this.record(ticket, 'router', { action: 'updated', field: 'worktree', to: branch, summary: 'Created worktree' })
    return this.view(key)
  }

  recoverMissingDispatch(key: string, id: string): void {
    const ticket = this.get(key)
    if (ticket.status !== 'in_progress' || isAwaitingDecision(ticket) || ticket.meta?.todo_id !== id || canPlanTicket(ticket.type)) return
    const reason = '派单在写入本地执行记录前中断，单据已退回待办，执行次数保留。'
    this.move(key, 'todo', 'router', reason)
    this.comment(key, reason, 'router')
  }

  reopen(key: string, to: ReopenTarget, actor: string, reason?: string): TicketView {
    const ticket = this.get(key)
    if (ticket.type === 'story') reopen(ticket, to)
    const from = ticket.status
    const meta = ticket.meta
    if (meta?.pending_cleanup) throw new TicketError('cleanup_pending', 'Complete ticket delivery before reopening the ticket.')
    this.guardPlanningActor(ticket, to, actor)
    if (from === 'cancelled' && meta?.close_cleanup_requested) throw new TicketError('cleanup_pending', 'Complete worktree cleanup before reopening the ticket.')
    const newDispatch = (from === 'done' || from === 'cancelled') && to === 'todo' && !!meta?.todo_id
    if (newDispatch) assertWorktreeAvailable(dirname(this.dir), meta.worktree_id, this.reservationToken)
    else if (meta?.worktree_id != null) this.assertWorktreeFree(ticket, meta.worktree_id)
    reopen(ticket, to)
    delete ticket.sync_requested
    delete ticket.sync_round
    delete ticket.sync_plan
    // Keep the superseded delivery in the audit trail; the bindings themselves stay.
    const delivered = meta?.commit ? { from: { commit: meta.commit, merged_branch: meta.merged_branch }, to: null } : {}
    if (meta) {
      delete meta.review_required
      delete meta.awaiting_decision
      delete meta.review_summary
      delete meta.review_reply
      delete meta.rework
      delete meta.reviewed_story
      delete meta.close_cleanup_requested
      delete meta.escalation
      delete meta.last_failure
      delete meta.integration_failure
      delete meta.worker_rounds
      delete meta.worker_request
      if (newDispatch) {
        meta.todo_id = null
        meta.worktree_id = null
        meta.branch = null
        delete meta.worktree_retained
      }
      ticket.meta = {
        ...meta, candidate_commit: null, commit: null, delivery_base: null, merged_branch: null, merged_at: null, acceptance_evidence: retainBoundEvidence(ticket, []),
      }
    }
    this.record(ticket, actor, { action: 'transition', from_status: from, to_status: to, reason, resolution: null, summary: `${from} -> ${to} (reopened)`, ...delivered })
    this.settleAncestors(ticket, actor)
    return this.view(key)
  }

  queueRework(key: string, text: string, actor = 'ticket-bot'): TicketView {
    const ticket = this.get(key)
    if (canPlanTicket(ticket.type) || ticket.status === 'done' || ticket.status === 'cancelled') {
      throw new TicketError('invalid_transition', 'Rework requires an open Task, Bug or Subtask.')
    }
    const brief = text?.trim()
    if (!brief) throw new TicketError('invalid_argument', 'Supply the concrete changes to make.')
    if (ticket.meta?.pending_cleanup) throw new TicketError('cleanup_pending', 'Complete delivery before queuing rework.')
    if (ticket.status !== 'todo') this.moveTicket(ticket, 'todo', actor, brief)
    else this.record(ticket, actor, { action: 'updated', field: 'rework', reason: brief, summary: 'Rework brief ready' })
    const revision = ticket.history.at(-1)!
    revision.comment_id = this.addComment(ticket, brief, actor, [])
    const meta = ticket.meta ??= emptyMeta()
    this.endReviewRound(ticket)
    meta.candidate_commit = null
    delete meta.worker_rounds
    delete meta.worker_request
    delete meta.awaiting_decision
    delete meta.review_required
    delete meta.integration_failure
    delete meta.last_failure
    return this.view(key)
  }

  /** Records a new work session opened inside the ticket. */
  addSession(key: string, input: TicketSessionInput, actor: string): TicketView {
    const ticket = this.get(key)
    // A read-only reviewer writes nothing and depends on no ticket status: it reads a backlog Story or a reviewed ticket where it lives.
    if (input.kind !== 'reviewer' && input.kind !== 'planner') assertTicketStarted(ticket)
    const { sessionId, model, piSessionId } = sessionFields(input)
    const sessions = ticket.sessions ?? []
    if (sessions.some(ref => ref.sessionId === sessionId)) throw new TicketError('session_exists', `${ticket.key} already records session ${sessionId}.`)
    if (!model) throw new TicketError('invalid_argument', `Supply a model for new session ${sessionId}.`)
    const focus = input.focus === undefined ? undefined : normalizeTicketReviewFocus(input.focus)
    if (input.focus !== undefined) {
      if (input.kind !== 'reviewer') throw new TicketError('invalid_argument', 'Only a reviewer session has a review focus.')
      if (!focus) throw new TicketError('invalid_argument', 'A reviewer session requires a review focus: code, alignment, evidence, security or privacy.')
    }
    const ref: TicketSessionRef = {
      sessionId, kind: input.kind ?? 'manual', ...(focus && { focus }), ...(piSessionId ? { piSessionId } : {}), model,
      ...(input.planner && { planner: input.planner }), ...(input.origin && { origin: input.origin }), ...(input.continuation && { continuations: [input.continuation] }),
      status: input.status ?? 'running', createdAt: this.now, updatedAt: this.now,
    }
    ticket.sessions = [...sessions, ref]
    this.record(ticket, actor, { action: 'session_added', field: 'sessions', to: ref.status, summary: `Added ${ref.kind} session ${sessionId}` })
    return this.view(key)
  }

  /** Updates the current run and keeps the turns that requested earlier runs of the same session. */
  updateSession(key: string, input: TicketSessionInput & Pick<TicketSessionRef, 'interrupt_reason' | 'restart_count'>, actor: string): TicketView {
    const ticket = this.get(key)
    const { sessionId, model, piSessionId } = sessionFields(input)
    const sessions = ticket.sessions ?? []
    // A continuation ID names the session it continues: the update lands on the record of its first run.
    const id = logicalSessionId(sessionId)
    const records = sessions.filter(ref => logicalSessionId(ref.sessionId) === id)
    const current = records.find(ref => ref.sessionId === id) ?? records[0]
    if (!current) throw new TicketError('session_not_found', `${ticket.key} has no session ${sessionId}.`)
    const [active] = mergeTicketSessions(records)
    if (input.kind !== undefined && input.kind !== current.kind) {
      throw new TicketError('invalid_argument', `Session ${sessionId} is a ${current.kind} session; its kind cannot change.`)
    }
    const { continuation, origin } = input
    const turns = current.origin?.by === 'ticket-bot' ? current.origin.turns : []
    const existingContinuations = current.continuations ?? []
    const matchedIndex = continuation
      ? existingContinuations.findIndex(run => run.runId === continuation.runId ||
        run.origin?.turns.some(turn => continuation.origin?.turns.includes(turn)))
      : -1
    const addingContinuation = Boolean(continuation && matchedIndex === -1)
    const piId = piSessionId ?? active.piSessionId
    const nextStatus = input.status ?? active.status
    const nextModel = model ?? active.model
    // A new update wins over a legacy per-run record even when both writes occur in the same millisecond.
    const latest = Date.parse(active.updatedAt)
    const updatedAt = records.length > 1 && latest >= Date.parse(this.now) ? new Date(latest + 1).toISOString() : this.now

    let initialStatus = current.initialStatus
    let initialUpdatedAt = current.initialUpdatedAt
    let initialModel = current.initialModel
    let nextContinuations: TicketSessionContinuation[] | undefined = current.continuations

    if (addingContinuation && continuation) {
      if (existingContinuations.length === 0) {
        // Freeze the initial run's terminal state and end timestamp before the first continuation starts.
        initialStatus ??= isEndedTicketSessionStatus(active.status) ? active.status : 'interrupted'
        initialUpdatedAt ??= active.updatedAt
        initialModel ??= active.model
      }
      const priorContinuations = existingContinuations.map((run, index) => {
        if (index !== existingContinuations.length - 1) {
          return run.status && !isEndedTicketSessionStatus(run.status)
            ? { ...run, status: 'interrupted' as const }
            : run
        }
        // Freeze the immediately preceding continuation before starting the next one.
        const frozenStatus = run.status && isEndedTicketSessionStatus(run.status)
          ? run.status
          : isEndedTicketSessionStatus(active.status) ? active.status : 'interrupted'
        return {
          ...run,
          status: frozenStatus,
          updatedAt: run.updatedAt ?? active.updatedAt,
          model: run.model ?? active.model,
        }
      })
      const appended: TicketSessionContinuation = {
        ...continuation,
        status: continuation.status ?? nextStatus,
        updatedAt: continuation.updatedAt ?? updatedAt,
        model: continuation.model ?? nextModel,
      }
      nextContinuations = [...priorContinuations, appended]
    } else if (existingContinuations.length > 0) {
      const targetIndex = matchedIndex >= 0
        ? matchedIndex
        : sessionId !== id
          ? existingContinuations.findIndex(run => run.runId === sessionId)
          : existingContinuations.length - 1
      const resolvedIndex = targetIndex >= 0 ? targetIndex : existingContinuations.length - 1
      const target = existingContinuations[resolvedIndex]!
      const targetStatus = input.status ?? target.status ?? active.status
      const targetModel = model ?? target.model ?? active.model
      const targetChanged = targetStatus !== target.status || targetModel !== target.model || !target.updatedAt
      if (targetChanged) {
        nextContinuations = existingContinuations.map((run, index) => index === resolvedIndex
          ? { ...run, status: targetStatus, model: targetModel, updatedAt }
          : run)
      }
    }

    const base = { ...current }
    if (input.status) delete base.interrupt_reason
    if ('restart_count' in input) delete base.restart_count
    const next: TicketSessionRef = {
      ...base,
      ...(input.planner && { planner: input.planner }),
      ...(piId ? { piSessionId: piId } : {}),
      model: nextModel,
      status: nextStatus,
      ...(input.status === 'interrupted' && input.interrupt_reason && { interrupt_reason: input.interrupt_reason }),
      ...(input.restart_count !== undefined && { restart_count: input.restart_count }),
      ...(origin?.by === 'ticket-bot' && { origin: { by: 'ticket-bot', turns: [...new Set([...turns, ...origin.turns])] } }),
      ...(origin?.by === 'ticket-bot' && !current.origin && current.kind !== 'manual' && { legacyStart: true }),
      ...(initialStatus && { initialStatus }),
      ...(initialUpdatedAt && { initialUpdatedAt }),
      ...(initialModel && { initialModel }),
      ...(nextContinuations && { continuations: nextContinuations }),
    }
    if (JSON.stringify(next) === JSON.stringify(current) && next.status === active.status && next.model === active.model) return this.view(key)
    ticket.sessions = sessions.map(ref => ref === current ? { ...next, updatedAt } : ref)
    this.record(ticket, actor, { action: 'session_updated', field: 'sessions', from: active.status, to: next.status, summary: `Updated session ${sessionId}` })
    return this.view(key)
  }

  handoff(key: string, candidateCommit: string, artifacts?: AcceptanceArtifactMeta[]): TicketView {
    const ticket = this.get(key)
    if (ticket.status !== 'in_progress' || !ticket.meta?.todo_id) throw new TicketError('invalid_transition', 'Handoff requires a claimed ticket in progress.')
    delete ticket.meta.last_failure
    delete ticket.meta.integration_failure
    delete ticket.meta.rework
    ticket.meta.candidate_commit = candidateCommit
    if (artifacts) {
      const combined = retainBoundEvidence(ticket, artifacts)
      bindTicketACEvidence(ticket, combined, this.now)
      ticket.meta.acceptance_evidence = combined
    }
    // The ticket stays in progress: gates, the ticket Bot review and delivery all run under the same status.
    this.record(ticket, ticketBotActor(ticket), { action: 'updated', field: 'candidate_commit', to: candidateCommit, summary: 'Candidate ready for automated review' })
    return this.view(key)
  }

  /** Returns a ticket that awaits a decision to the automated review that was paused for a human decision. */
  resumeAutomation(key: string): TicketView {
    const ticket = this.get(key)
    if (isAwaitingDecision(ticket)) {
      this.moveTicket(ticket, 'in_progress', ticketBotActor(ticket), undefined, undefined, false, undefined, 'resume-review')
    }
    return this.view(key)
  }

  /** Advances the tracked candidate commit from a clean managed worktree; patch-equivalent clean rebases preserve review and AC state. */
  updateCandidateCommit(key: string, fromCommit: string | null, toCommit: string, rebasedCleanly: boolean): TicketView {
    const ticket = this.get(key)
    const meta = ticket.meta
    if (!meta?.todo_id || ticket.status !== 'in_progress' || meta.pending_cleanup) return this.view(key)
    if (meta.candidate_commit === toCommit) return this.view(key)
    const previous = meta.candidate_commit ?? fromCommit
    meta.candidate_commit = toCommit
    const hash = reviewIntentHash(ticket)
    if (rebasedCleanly) {
      if (previous && meta.review_summary?.candidate_commit === previous && meta.review_summary.intent_hash === hash) {
        meta.review_summary = { ...meta.review_summary, candidate_commit: toCommit }
      }
      this.record(ticket, 'router', { action: 'updated', field: 'candidate_commit', from: previous, to: toCommit,
        summary: 'Updated candidate commit after clean rebase' })
    } else {
      delete meta.last_failure
      delete meta.integration_failure
      delete meta.review_summary
      delete meta.review_reply
      delete meta.review_required
      this.record(ticket, 'router', { action: 'updated', field: 'candidate_commit', from: previous, to: toCommit,
        summary: 'Updated candidate commit from clean managed worktree' })
    }
    return this.view(key)
  }

  /** Returns a blocked ticket with an integration CI failure to in_progress while preserving its failure receipt for gate re-verification. */
  resumeUnblockedIntegration(key: string, reason: string): TicketView {
    const ticket = this.get(key)
    if (ticket.status === 'blocked') {
      this.moveTicket(ticket, 'in_progress', 'router', reason, undefined, false, undefined, 'resume-integration')
    }
    this.addComment(ticket, reason, 'router', [])
    return this.view(key)
  }

  /** Resumes a ticket previously blocked with a `checkout_ready` auto-resume trigger. Never touches manual blocks. */
  resumeAutoResumed(key: string, reason: string): TicketView {
    const ticket = this.get(key)
    if (ticket.status !== 'blocked' || ticket.auto_resume?.kind !== 'checkout_ready') {
      return this.view(key)
    }
    this.moveTicket(ticket, 'in_progress', 'router', reason, undefined, false, undefined, 'resume-integration')
    return this.view(key)
  }

  recordDeliveryFailure(key: string, summary: string): void {
    const ticket = this.get(key)
    if (ticket.status !== 'in_progress') return
    const last = ticket.history.at(-1)
    if (last?.field === 'delivery_failure' && last.summary === summary) return
    this.record(ticket, 'router', { action: 'updated', field: 'delivery_failure', summary })
  }

  clearIntegrationFailure(key: string): void {
    const ticket = this.get(key)
    if (!ticket.meta?.integration_failure) return
    delete ticket.meta.integration_failure
    this.writes[`${ticket.key}.json`] = ticket
  }

  recordCiRun(key: string, run: TicketCiRun): void {
    if (!run.items.length) return
    const ticket = this.get(key)
    const meta = ticket.meta ??= emptyMeta()
    const runs = meta.ci_runs ?? []
    if (runs.length && runs[runs.length - 1].seq >= run.seq) return
    meta.ci_runs = [...runs, run].slice(-5)
    this.writes[`${ticket.key}.json`] = ticket
  }

  recordIntegrationFailure(key: string, failure: IntegrationFailure, detail: string, actor = 'router'): TicketView {
    const ticket = this.get(key)
    const meta = ticket.meta ??= emptyMeta()
    meta.integration_failure = failure
    meta.last_failure = { code: failure.code, detail: portableTicketText(detail), ...(failure.conflicts && { conflicts: failure.conflicts }) }
    delete meta.worker_request
    // A failed integration ends the review round of its candidate. The ticket stays in progress while the ticket Bot handles it.
    if (ticket.status === 'in_progress' && !isAwaitingDecision(ticket)) this.endReviewRound(ticket)
    else this.moveTicket(ticket, 'in_progress', 'router', failure.code)
    this.record(ticket, actor, { action: 'updated', field: 'last_failure', summary: failure.code })
    this.addComment(ticket, detail, 'system', [])
    return this.view(key)
  }

  recordGateFailure(key: string, failure: TicketFailure, consumedWorkerRequestId?: string): TicketView {
    const ticket = this.get(key)
    const meta = ticket.meta
    if (!meta?.todo_id || ticket.status !== 'in_progress') throw new TicketError('invalid_transition', 'A gate failure requires an active Router ticket.')
    meta.candidate_commit = null
    delete meta.integration_failure
    meta.last_failure = { ...failure, detail: portableTicketText(failure.detail),
      ...(failure.conflicts && { conflicts: failure.conflicts.map(path => portableTicketText(path)) }) }
    if (consumedWorkerRequestId && meta.worker_request?.id === consumedWorkerRequestId) delete meta.worker_request
    delete meta.review_summary
    delete meta.review_reply
    meta.acceptance_evidence = retainBoundEvidence(ticket, [])
    this.pruneACEvidence(ticket)
    // A gate failure is automation's to handle: a ticket that awaits a decision goes back to the ticket Bot.
    if (isAwaitingDecision(ticket)) this.moveTicket(ticket, 'in_progress', ticketBotActor(ticket), failure.code)
    this.record(ticket, 'router', { action: 'updated', field: 'last_failure', summary: failure.code,
      ...(failure.code === 'router_failed' && { reason: meta.last_failure.detail }) })
    return this.view(key)
  }

  resetWorkerRoundBudget(key: string, messageId?: string): void {
    const ticket = this.get(key)
    if (messageId !== undefined) {
      if (ticket.worker_budget_message === messageId) return
      // Commit the reset and its receipt together, before the Bot can use the new budget.
      ticket.worker_budget_message = messageId
      this.writes[`${ticket.key}.json`] = ticket
    }
    const meta = ticket.meta
    if (!meta) return
    // A queued or running round still needs its request to launch or resume.
    const previousRequest = ticket.status === 'in_progress' && !isAwaitingDecision(ticket) ? undefined : meta.worker_request
    if (meta.worker_rounds === undefined && !previousRequest) return
    delete meta.worker_rounds
    if (previousRequest) delete meta.worker_request
    this.writes[`${ticket.key}.json`] = ticket
  }

  /** Charge one Worker round to a coding session the ticket Bot started or resumed outside the Router, within the same budget. */
  chargeWorkerRound(key: string, limit: number): TicketView {
    const ticket = this.get(key)
    const meta = ticket.meta ??= emptyMeta()
    if ((meta.worker_rounds ?? 0) >= limit) throw workerRoundExhausted(ticket, limit)
    meta.worker_rounds = (meta.worker_rounds ?? 0) + 1
    this.record(ticket, 'ticket-bot', { action: 'updated', field: 'worker_rounds', to: meta.worker_rounds, summary: 'Charged a Worker round to an external Pi session' })
    return this.view(key)
  }

  requestWorkerRound(key: string, request: NonNullable<TicketDeliveryMeta['worker_request']>, limit: number, verification?: ReworkVerification): TicketView {
    const ticket = this.get(key)
    const meta = ticket.meta
    if (meta?.worker_request?.id === request.id) return this.view(key)
    if (meta?.last_failure?.code === 'integration_ci_failed' && meta.integration_failure?.baseline) {
      throw new TicketError('baseline_failed', 'The target branch failed the same check. Request a project decision or reverify after the fix.')
    }
    // The Bot continues a ticket that holds its candidate or failure: awaiting a decision, or between handoff and delivery.
    const active = isAwaitingDecision(ticket) || ticket.status === 'in_progress' && !!(meta?.candidate_commit || meta?.last_failure)
    if (!meta?.todo_id || !active || meta.pending_cleanup || meta.escalation || meta.review_summary) {
      throw new TicketError('worker_unavailable', 'The ticket needs an active Router review with no other disposition.')
    }
    if ((meta.worker_rounds ?? 0) >= limit) throw workerRoundExhausted(ticket, limit)
    if (verification === 'spec_tests' && !ticket.spec_tests.some(test => test.command?.trim())) {
      throw new TicketError('invalid_argument', 'Verification-only rework requires an executable spec test on the ticket.')
    }
    delete meta.rework
    meta.worker_rounds = (meta.worker_rounds ?? 0) + 1
    meta.worker_request = { ...request, text: portableTicketText(request.text) }
    delete meta.last_failure
    meta.candidate_commit = null
    if (isAwaitingDecision(ticket)) this.moveTicket(ticket, 'in_progress', 'ticket-bot', 'Requested another Worker round')
    else {
      // The next candidate is a new review round: earlier judgments and evidence no longer apply to it.
      this.endReviewRound(ticket)
      this.record(ticket, 'ticket-bot', { action: 'updated', field: 'worker_request', summary: 'Requested another Worker round' })
    }
    return this.view(key)
  }

  escalate(key: string, input: EscalationInput): TicketView {
    const ticket = this.get(key)
    if (ticket.status === 'blocked' && ticket.meta?.escalation) return this.view(key)
    if (!ticket.project) throw new TicketError('missing_project', 'A project is required to route an escalation.')
    if (ticket.status !== 'in_progress') throw new TicketError('invalid_transition', 'Escalation requires an active ticket.')
    const { reason, summary, suggestedOptions } = input
    if (typeof reason !== 'string' || !reason.trim() || typeof summary !== 'string' || !summary.trim() ||
        (suggestedOptions !== undefined && !(Array.isArray(suggestedOptions) && suggestedOptions.every(s => typeof s === 'string' && s.trim())))) {
      throw new TicketError('invalid_argument', 'Supply a reason, decision summary and optional list of choices.')
    }
    ticket.meta ??= emptyMeta()
    this.moveTicket(ticket, 'blocked', ticketBotActor(ticket), `${reason}: ${summary}`)
    return this.queueEscalation(ticket, input)
  }

  blockWithKind(key: string, input: { kind: TicketBlockedKind; severity?: TicketSeverity; reason: string; autoResume?: TicketAutoResume }): TicketView {
    const ticket = this.get(key)
    const reason = portableTicketText(input.reason)
    const severity = input.severity ?? TICKET_BLOCKED_SEVERITY[input.kind]
    if (ticket.meta?.pending_cleanup) {
      this.recordDeliveryFailure(key, reason)
    } else if (ticket.status !== 'blocked') {
      this.moveTicket(ticket, 'blocked', 'router', reason)
    } else {
      ticket.blocked_reason = reason
      this.writes[`${ticket.key}.json`] = ticket
    }
    ticket.blocked_kind = input.kind
    ticket.blocked_severity = severity
    if (input.autoResume) ticket.auto_resume = { ...input.autoResume, paths: [...input.autoResume.paths] }
    else delete ticket.auto_resume
    this.writes[`${ticket.key}.json`] = ticket
    return this.view(key)
  }

  environmentBlocked(key: string, summary: string, options?: { kind?: TicketBlockedKind; severity?: TicketSeverity; autoResume?: TicketAutoResume }): TicketView {
    const ticket = this.get(key)
    const kind = options?.kind ?? 'system_error'
    const severity = options?.severity ?? TICKET_BLOCKED_SEVERITY[kind]
    // An applied delivery must finish its receipt even if cleanup needs operator help.
    if (ticket.meta?.pending_cleanup) {
      if (ticket.meta.escalation?.reason === '环境阻塞' && ticket.meta.escalation.summary === portableTicketText(summary)) return this.view(key)
      this.recordDeliveryFailure(key, summary)
    } else this.moveTicket(ticket, 'blocked', 'router', summary)
    ticket.blocked_kind = kind
    ticket.blocked_severity = severity
    if (options?.autoResume) ticket.auto_resume = { ...options.autoResume, paths: [...options.autoResume.paths] }
    else delete ticket.auto_resume
    this.writes[`${ticket.key}.json`] = ticket
    return this.queueEscalation(ticket, { reason: '环境阻塞', summary }, 'router')
  }

  private queueEscalation(ticket: Ticket, input: EscalationInput, actor: 'router' | ReturnType<typeof ticketBotActor> = ticketBotActor(ticket)): TicketView {
    const reason = portableTicketText(input.reason)
    const summary = portableTicketText(input.summary)
    const suggestedOptions = input.suggestedOptions?.map(option => portableTicketText(option))
    const meta = ticket.meta ??= emptyMeta()
    // Keep the historical field as the durable escalation id. New events have no public thread.
    meta.escalation = { threadRootId: `ticket_${ticket.key}_${ticket.history.at(-1)!.id}`, reason, summary, suggestedOptions, escalatedBy: actor, escalatedAt: this.now }
    const view = this.view(ticket.key)
    this.channelEvents.push({ id: meta.escalation.threadRootId, ticket: ticketCard(view), escalation: { reason, summary, suggestedOptions } })
    this.changes.push(escalationEvent(structuredClone(view)))
    if (isRequestedTicketReview(view)) {
      this.wrenyardEvents.push({ id: meta.escalation.threadRootId, kind: 'ticket.escalated', source: 'ticket-board',
        severity: 'info', refs: {}, occurredAt: this.now, data: { ticketKey: ticket.key, title: ticket.title, reason, workspace: dirname(this.dir) } })
    }
    return view
  }

  private pruneACEvidence(ticket: StoredTicket): void {
    if (pruneDanglingEvidence(ticket, this.now)) this.writes[`${ticket.key}.json`] = ticket
  }

  private markExecutionAc(ticket: StoredTicket, id: string, status: TicketAcDecision, note: string, actor: string): TicketView {
    if (actor === 'ticket-bot' && !acceptsVerdict(ticket) && !(ticket.status === 'in_progress' && ticket.meta?.candidate_commit)) {
      throw new TicketError('invalid_transition', 'AC judgments require a ticket with its candidate in automated or human review.')
    }
    const item = ticket.ac?.find(item => item.id === id)
    if (!item) throw new TicketError('unknown_ac_id', `Unknown AC item '${id}'.`)
    const before = item.evidence.length
    this.pruneACEvidence(ticket)
    if (actor === 'ticket-bot' && status === 'passed' && !ticket.meta?.acceptance_evidence.some(artifact =>
      item.evidence.includes(evidenceFileId(artifact.uri)) && evidencePathSync(resolveWrenyardStateRoot(), ticket.key, artifact.uri))) {
      // Persist pruning even when the decision is rejected.
      if (before !== item.evidence.length) this.rejectedWrites = { [`${ticket.key}.json`]: ticket }
      throw new TicketError('ac_evidence_missing', 'An AC item cannot pass without resolvable bound evidence.')
    }
    item.status = status
    item.note = portableACNote(note)
    item.checked_by = actor
    item.updated_at = this.now
    this.record(ticket, actor, { action: 'updated', field: 'ac', summary: `AC ${id}: ${status}` })
    return this.view(ticket.key)
  }

  /** Check custom branch names before opening a delivery transaction. */
  async deliverySnapshot(key: string) {
    const ticket = this.view(key)
    if (!ticket.meta?.pending_cleanup && ticket.deliver_to !== undefined) {
      const checks: (() => Promise<void>)[] = []
      this.normalizeDeliveryTarget(ticket.type, ticket.project, ticket.deliver_to, checks)
      for (const check of checks) await check()
    }
    return ticket
  }

  recordReview(key: string, commit: string, hash: string, summary: TicketReviewSummary, artifacts: AcceptanceArtifactMeta[]): TicketView {
    const ticket = this.get(key)
    if (ticket.status !== 'in_progress' || ticket.meta?.candidate_commit !== commit || reviewIntentHash(ticket) !== hash) {
      throw new TicketError('candidate_changed', 'The ticket changed during review.')
    }
    const specs = specSummary(reviewSpecs(ticket))
    if (specs.failed || specs.pending) throw new TicketError('delivery_gate_unmet', 'Complete the spec tests before recording a review.')
    return this.saveReview(ticket, commit, hash, summary, artifacts)
  }

  private saveReview(ticket: StoredTicket, commit: string, hash: string, summary: TicketReviewSummary, artifacts: AcceptanceArtifactMeta[]): TicketView {
    const actor = ticketBotActor(ticket)
    // Only a verdict that needs a human takes the ticket out of the automated flow, before its report is written.
    if (summary.decisionNeeded) this.awaitDecision(ticket, actor)
    const { whatChanged, whatVerified, reason, headline, question, options } = summary
    const review = {
      ...summary, whatChanged: portableTicketText(whatChanged), whatVerified: portableTicketText(whatVerified), reason: portableTicketText(reason),
      ...(headline !== undefined && { headline: portableTicketText(headline) }),
      ...(question !== undefined && { question: portableTicketText(question) }),
      ...(options && { options: options.map(option => ({ ...option, label: portableTicketText(option.label) })) }),
    }
    const meta = ticket.meta!
    delete meta.review_required
    meta.review_summary = { ...review, candidate_commit: commit, intent_hash: hash }
    const combined = retainBoundEvidence(ticket, artifacts)
    meta.acceptance_evidence = combined
    this.record(ticket, actor, { action: 'updated', field: 'review_summary', to: meta.review_summary, summary: review.reason })
    this.addReviewComment(ticket, review, combined)
    return review.decisionNeeded && !review.channelMessageId ? this.queueReviewEscalation(ticket, review) : this.view(ticket.key)
  }

  /** Restores the channel handoff for a persisted verdict that predates it. */
  restoreReviewEscalation(key: string): TicketView {
    const ticket = this.get(key)
    const view = this.view(key)
    const verdict = ticket.meta?.review_summary
    if (!verdict || verdict.channelMessageId || ticket.meta?.escalation || !ticket.project || canPlanTicket(ticket.type) || !isRequestedTicketReview(view)) return view
    this.record(ticket, ticketBotActor(ticket), { action: 'updated', field: 'escalation', summary: 'Restored the review handoff' })
    return this.queueReviewEscalation(ticket, verdict)
  }

  private queueReviewEscalation(ticket: Ticket, verdict: TicketReviewSummary): TicketView {
    return this.queueEscalation(ticket, { reason: 'review_requested',
      summary: [verdict.whatChanged, verdict.whatVerified, verdict.reason].join('\n') })
  }

  private addReviewComment(ticket: Ticket, summary: TicketReviewSummary, artifacts: AcceptanceArtifactMeta[]) {
    const text = ['**验收报告**', summary.whatChanged, summary.whatVerified, summary.reason].filter(Boolean).join('\n\n')
    this.addComment(ticket, text, ticketBotActor(ticket), artifacts.map(item => item.uri), artifacts)
  }

  /** The ticket Bot reported a gate failure to the root project channel: the ticket leaves automation until the Owner decides. */
  handOffFailure(key: string, reason: string): void {
    const ticket = this.get(key)
    const meta = ticket.meta
    // The Bot may queue its Worker round before it escalates: requestWorkerRound cleared last_failure, so the
    // escalation cannot depend on it. The caller hands off failures only; a verified candidate goes through recordReview.
    if (ticket.status !== 'in_progress' || isAwaitingDecision(ticket) || !meta?.todo_id) return
    // A failed integration blocks the ticket; any other gate failure awaits a decision.
    const blocked = meta.last_failure ? meta.last_failure.code === meta.integration_failure?.code : !!meta.integration_failure
    if (blocked) this.moveTicket(ticket, 'blocked', 'ticket-bot', reason)
    else this.awaitDecision(ticket, 'ticket-bot', reason)
  }

  block(key: string, reason: string | MissingTargetBranch): TicketView {
    if (typeof reason === 'string') return this.move(key, 'blocked', 'router', reason)
    const ticket = this.get(key)
    this.moveTicket(ticket, 'blocked', 'router', reason.message, undefined, false, undefined, 'target-missing')
    if (ticket.meta?.worktree_id) ticket.meta.last_failure = { code: reason.code, detail: reason.message }
    return this.view(key)
  }

  recordSpecResults(key: string, results: Pick<SpecTestItem, 'id' | 'status' | 'evidence'>[]): TicketView {
    const changes = results.map(result => ({ id: result.id, status: result.status, ...('evidence' in result && { evidence: result.evidence }) }))
    return this.update(key, { specs: { changes } }, 'router')
  }

  delivery(key: string, input: DeliveryInput, beforeCi = false, checked?: TicketView) {
    const ticket = this.get(key)
    const { meta } = ticket
    const projectBot = isBotDelivery(ticket.project, input)
    if (input.ignore_checks && !projectBot) throw new TicketError('forbidden_actor', 'Only a Bot authorized for this project may bypass checks.')
    if (canPlanTicket(ticket.type) || ticket.status !== 'in_progress') {
      throw new TicketError('invalid_transition', 'Delivery requires an in-progress Task, Bug or Subtask.')
    }
    if (checked && (ticket.project !== checked.project || ticket.type !== checked.type || ticket.deliver_to !== checked.deliver_to)) {
      throw new TicketError('candidate_changed', 'The delivery target changed during verification.')
    }
    if (!meta?.pending_cleanup) {
      if (!projectBot && hasUnpassedAC(ticket)) throw new TicketError('delivery_gate_unmet', 'All acceptance criteria must be passed or skipped.')
      if (!input.actor && (isAwaitingDecision(ticket) || meta?.escalation || meta?.review_required || meta?.last_failure)) {
        throw new TicketError('delivery_gate_unmet', 'Automatic delivery requires a completed review.')
      }
      const specs = beforeCi ? ticket.spec_tests.filter(test => !test.command?.trim()) : ticket.spec_tests
      transition({ ...ticket, spec_tests: specs }, 'done', other => this.get(other), undefined, undefined, true, undefined, input.ignore_checks)
    }
    return this.view(key)
  }

  prepareDelivery(key: string, head: string, input: DeliveryInput): TicketView {
    const ticket = this.get(key)
    const meta = ticket.meta!
    if (ticket.status === 'blocked' && meta.last_failure) this.moveTicket(ticket, 'in_progress', 'router')
    this.delivery(key, input, true)
    if (meta.last_failure || meta.integration_failure || meta.candidate_commit !== head) {
      delete meta.last_failure
      delete meta.integration_failure
      meta.candidate_commit = head
      this.record(ticket, input.actor ?? 'router', { action: 'updated', field: 'candidate_commit', to: head, summary: 'Deliver worktree HEAD' })
    }
    return this.view(key)
  }

  recordRetainedBranch(key: string, branch: string): void {
    const ticket = this.get(key)
    assertWorktreeAvailable(dirname(this.dir), ticket.meta?.worktree_id, this.reservationToken)
    if (ticket.meta) ticket.meta.branch = branch
    this.addComment(ticket, `工作树已回收，未合入的分支 \`${branch}\` 保留。`, 'system', [])
  }

  releaseCompletedWorktree(key: string, id: string): void {
    const ticket = this.get(key)
    assertWorktreeAvailable(dirname(this.dir), id, this.reservationToken)
    if ((ticket.status !== 'done' && ticket.status !== 'cancelled') || ticket.meta?.worktree_id !== id || ticket.meta.pending_cleanup) return
    ticket.meta.worktree_id = null
    delete ticket.meta.worktree_retained
    delete ticket.meta.close_cleanup_requested
    this.record(ticket, 'system', { action: 'updated', field: 'worktree_id', from: id, to: null, summary: 'Reclaimed the worktree' })
  }

  stageDeliveryCleanup(key: string, pending: PendingDeliveryCleanup): void {
    const ticket = this.get(key)
    ticket.meta ??= emptyMeta()
    const { completion } = pending
    ticket.meta.pending_cleanup = { ...pending, completion: { ...completion, evidence_summary: portableTicketText(completion.evidence_summary) } }
    this.record(ticket, pending.completion.actor ?? 'router', { action: 'updated', field: 'meta', summary: 'Prepared worktree cleanup' })
  }

  completeDelivery(key: string, input: DeliveryInput, result: DeliveryResult): TicketView {
    const ticket = this.get(key)
    ticket.meta = {
      ...(ticket.meta ?? emptyMeta()), candidate_commit: result.candidate, commit: result.commit, delivery_base: result.base ?? null,
      merged_branch: result.mergedBranch ?? null, merged_at: result.mergedBranch ? this.now : null, acceptance_evidence: result.evidence,
    }
    if (result.released) {
      ticket.meta.worktree_id = null
      delete ticket.meta.worktree_retained
    }
    delete ticket.meta.pending_cleanup
    delete ticket.meta.last_failure
    delete ticket.meta.integration_failure
    delete ticket.meta.rework
    if (result.mergedBranch && result.commit) {
      // Persist the Bot's verdict with the successful merge. Failed attempts remain retryable.
      if (input.actor === 'ticket-bot' && (input.whatChanged || input.whatVerified || input.reason)) {
        const { whatChanged = '', whatVerified = '', reason = '' } = input
        this.saveReview(ticket, result.candidate ?? result.commit, reviewIntentHash(ticket),
          { whatChanged, whatVerified, reason, decisionNeeded: false }, result.evidence)
      }
      if (input.actor && isBotDelivery(ticket.project, input)) {
        for (const item of ticket.ac ?? []) {
          if (item.status === 'pending' || item.status === 'failed') {
            this.markExecutionAc(ticket, item.id, 'skipped', '获授权的 Bot 放行交付，条目跳过', input.actor)
          }
        }
      }
      const reported = new Set(ticket.comments.flatMap(comment => comment.attachments ?? []))
      const evidence = result.evidence.filter(item => !reported.has(item.uri))
      this.addComment(ticket, `已合入 ${result.mergedBranch} @${result.commit}。`,
        'system', evidence.map(item => item.uri), evidence)
    }
    const summary = [input.whatChanged, input.whatVerified, input.reason, input.evidence_summary].filter(Boolean).join('\n')
    this.moveTicket(ticket, 'done', input.actor ?? 'router', summary || undefined, 'done', false, result.decision, 'deliver', input.ignore_checks)
    return this.view(key)
  }
}
