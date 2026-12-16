import { createHash } from 'node:crypto'
import { canPlanTicket } from '@wrenyard/protocol/common'
import { rootProjectOf } from '@wrenyard/protocol/channel'
import type { IntentNode, IntentProgress, IntentTree } from '@wrenyard/protocol/workspace'
import { DEFAULT_BOT_TURN_TIMEOUT_MS } from '../../config/types.mts'
import { isProjectVisible } from '../project/visibility.mts'
import { ancestors } from './intent.mts'
import { TicketError, type StorySyncState, type SyncIssue, type Ticket, type TicketApproval, type TicketView } from './types.mts'

export function intentHash(ticket: Ticket): string {
  // Keep the retired timeout slot empty so existing hashes match tickets that used the default.
  const tests = ticket.spec_tests.map(test => [test.id, test.feature, test.rule, test.rule_description, test.example,
    test.kind, test.command, null, test.spec_path]).sort(([a], [b]) => String(a).localeCompare(String(b), 'en'))
  const acceptance = ticket.acceptance
  const e2e = (ticket.e2e ?? []).map(item => [item.id, item.title, item.description]).sort(([a], [b]) => String(a).localeCompare(String(b), 'en'))
  const intent = [ticket.title, ticket.description, [...ticket.spec_paths].sort(), tests, e2e,
    acceptance && [acceptance.mode, acceptance.command, acceptance.expect_output]]
  return createHash('sha256').update(JSON.stringify(intent)).digest('hex')
}

export function reviewIntentHash(ticket: Ticket): string {
  return createHash('sha256').update(JSON.stringify([intentHash(ticket), ticket.project, ticket.type, ticket.labels])).digest('hex')
}

export function approvalMatches(ticket: TicketView, approval: TicketApproval): boolean {
  return !approval.invalidated && reviewIntentHash(ticket) === approval.intent_hash &&
    JSON.stringify(ticket.delivery_target) === JSON.stringify(approval.delivery_target)
}

export function testsPassed(ticket: Ticket): boolean {
  return ticket.spec_tests.length > 0 && ticket.spec_tests.every(test => test.status === 'passed')
}

// Older deliveries have verified artifact receipts but no digest. Trust the current intent
// only if the audit trail has no subsequent edit that could have changed it.
export function legacySnapshot(ticket: Ticket): Ticket['sync_snapshot'] {
  if (ticket.type !== 'story' || ticket.status !== 'done' || ticket.resolution !== 'done') return
  const review = ticket.meta?.review_summary
  if (review?.candidate_commit === '') return { intent_hash: review.intent_hash, source: 'sync' }
  if (ticket.sync_snapshot === null) return
  const receipt = ticket.meta?.acceptance_evidence?.some(artifact => ['screenshot', 'video'].includes(artifact.kind)
    && artifact.uri?.startsWith(`state://evidence/${ticket.key}/`) && /^[a-f0-9]{64}$/.test(artifact.sha256) && artifact.bytes >= 1024)
  if (!receipt) return
  const done = ticket.history.map(entry => entry.to_status).lastIndexOf('done')
  if (done < 0) return
  const edited = ticket.history.slice(done + 1).some(entry => ['title', 'description', 'acceptance', 'spec_tests', 'spec_paths', 'type'].includes(entry.field ?? ''))
  return { source: 'delivery', intent_hash: edited ? 'unknown' : intentHash(ticket) }
}

export function syncRoundDeadline(round: NonNullable<Ticket['sync_round']>): number {
  return round.deadline_at ? Date.parse(round.deadline_at) : Date.parse(round.requested_at) + DEFAULT_BOT_TURN_TIMEOUT_MS
}

export function syncIssue(round: NonNullable<Ticket['sync_round']>, now: number): SyncIssue | undefined {
  if (round.planned_at) return
  return round.failure ?? (now >= syncRoundDeadline(round) ? 'timed_out' : undefined)
}
export function storySyncState(ticket: Ticket, now: number): StorySyncState {
  const round = ticket.status === 'in_progress' ? ticket.sync_round : undefined
  if (round) return syncIssue(round, now) ?? 'syncing'
  return ticket.sync_snapshot?.intent_hash === intentHash(ticket) ? 'synced' : 'unsynced'
}

/** A cancelled ticket, or one closed as wontfix or duplicate before the cancelled state existed. */
export function isCancelledTicket(ticket: Pick<Ticket, 'status' | 'resolution'>): boolean {
  return ticket.status === 'cancelled' ||
    (ticket.status === 'done' && (ticket.resolution === 'wontfix' || ticket.resolution === 'duplicate'))
}

/** A done or cancelled Epic or Story is archived: the default intent tree hides it. */
export function isArchivedTicket(ticket: Pick<Ticket, 'type' | 'status' | 'resolution'>): boolean {
  return canPlanTicket(ticket.type) && (ticket.status === 'done' || isCancelledTicket(ticket))
}

export type { IntentNode, IntentTree } from '@wrenyard/protocol/workspace'

const collation = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

/** Roll up execution tickets to every planning ancestor before presentation filters are applied. */
export function intentProgress(allTickets: ReadonlyMap<string, Ticket>, key?: string, projects: ReadonlySet<string> | null = null): ReadonlyMap<string, IntentProgress> {
  const tickets = projects === null ? allTickets : new Map([...allTickets].filter(([, ticket]) => isProjectVisible(ticket.project, projects)))
  const progress = new Map<string, IntentProgress>()
  for (const ticket of tickets.values()) {
    if (key !== undefined && ticket.key !== key) continue
    if (canPlanTicket(ticket.type)) progress.set(ticket.key, { completed: 0, total: 0 })
  }
  for (const ticket of tickets.values()) {
    if (canPlanTicket(ticket.type) || isCancelledTicket(ticket)) continue
    const plans = [...ancestors(ticket, tickets)].filter(ancestor => canPlanTicket(ancestor.type))
    if (plans.some(isCancelledTicket)) continue
    for (const plan of plans) {
      const counts = progress.get(plan.key)
      if (!counts) continue
      counts.total++
      if (ticket.status === 'done') counts.completed++
    }
  }
  return progress
}

function intentAncestor(tickets: ReadonlyMap<string, Ticket>, key: string | null) {
  const seen = new Set<string>()
  let ticket = key && tickets.get(key)
  while (ticket) {
    if (seen.has(ticket.key)) throw new TicketError('link_cycle', `Cyclic ticket parent at ${ticket.key}.`)
    seen.add(ticket.key)
    if (canPlanTicket(ticket.type)) return ticket
    ticket = ticket.parent && tickets.get(ticket.parent)
  }
}

export function bugTargets(tickets: ReadonlyMap<string, Ticket>, bug: Ticket): string[] {
  return [...new Set([bug.parent, ...bug.blocks].flatMap(key => {
    const target = intentAncestor(tickets, key)
    return target ? [target.key] : []
  }))]
}

export interface IntentTreeFilter {
  allowedProjects?: (project: string) => boolean
  /** Also list the done and cancelled Epics and Stories the default tree hides. */
  includeArchived?: boolean
}

export function buildIntentTree(tickets: ReadonlyMap<string, Ticket>, project?: string | null, rootProject?: string,
  projects: ReadonlySet<string> | null = null, filter: IntentTreeFilter = {}): IntentTree {
  if (!isProjectVisible(project, projects) || !isProjectVisible(rootProject, projects)) return { roots: [], bugs: [] }
  const ordered = [...tickets.values()].filter(ticket => isProjectVisible(ticket.project, projects)).sort((a, b) => collation.compare(a.key, b.key))
  const visible = (ticket: Ticket) => (project === undefined || project === ticket.project) && (!rootProject || rootProjectOf(ticket.project) === rootProject)
  const progress = intentProgress(tickets, undefined, projects)
  const now = Date.now()
  const nodes = new Map<string, IntentNode>()
  for (const ticket of ordered) {
    if (ticket.type === 'bug' || !visible(ticket)) continue
    const node: IntentNode = { key: ticket.key, title: ticket.title, type: ticket.type, status: ticket.status, children: [] }
    if (ticket.lock) node.lock = ticket.lock
    if (ticket.cancelled_reason !== undefined) node.cancelled_reason = ticket.cancelled_reason
    if (canPlanTicket(ticket.type)) node.progress = progress.get(ticket.key)
    if (ticket.type === 'story') {
      const state = storySyncState(ticket, now)
      node.syncState = state
      node.syncing = state === 'syncing'
      if (state === 'failed' || state === 'timed_out') node.syncIssue = state
    }
    nodes.set(node.key, node)
  }
  const shown = new Set<string>()
  for (const node of nodes.values()) {
    const ticket = tickets.get(node.key)!
    if (!canPlanTicket(ticket.type) || !filter.includeArchived && isArchivedTicket(ticket)) continue
    shown.add(node.key)
    // Keep the visible ancestors of each selected planning node, including archived containers.
    for (const ancestor of ancestors(ticket, tickets)) {
      if (nodes.has(ancestor.key)) shown.add(ancestor.key)
    }
  }
  const roots: IntentNode[] = []
  for (const node of nodes.values()) {
    const ticket = tickets.get(node.key)!
    const parent = intentAncestor(tickets, ticket.parent)
    const parentNode = parent && nodes.get(parent.key)
    if (canPlanTicket(node.type)) {
      if (!shown.has(node.key)) continue
    } else if (parentNode && !shown.has(parentNode.key)) continue
    const siblings = parentNode?.children ?? roots
    siblings.push(node)
  }
  function storiesSyncing(node: IntentNode): boolean {
    return Boolean(node.syncing) && node.children.filter(child => child.type === 'story').every(storiesSyncing)
  }
  for (const epic of nodes.values()) {
    if (epic.type !== 'epic') continue
    const stories = epic.children.filter(node => node.type === 'story')
    // An Epic stays available to sync the Stories that are not in a round yet.
    epic.syncing = stories.length > 0 && stories.every(storiesSyncing)
    const session = tickets.get(epic.key)?.sessions?.findLast(ref => ref.kind === 'planner')
    for (const key of session?.planner?.stories ?? []) {
      const round = tickets.get(key)?.sync_round
      if (!round || round.planner_session_id !== session?.sessionId) continue
      const issue = syncIssue(round, now)
      if (issue) { epic.syncIssue = issue; epic.syncing = false; break }
    }
  }
  const bugs: IntentTree['bugs'] = []
  for (const ticket of ordered) {
    if (ticket.type !== 'bug') continue
    const affects = bugTargets(tickets, ticket).filter(key => isProjectVisible(tickets.get(key)!.project, projects))
    if (visible(ticket) || affects.some(key => visible(tickets.get(key)!))) {
      bugs.push({ key: ticket.key, title: ticket.title, status: ticket.status, affects })
    }
  }
  return { roots, bugs }
}
