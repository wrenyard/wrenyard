import { canPlanTicket, isAwaitingDecision, TICKET_STATUS_LABELS } from '@wrenyard/protocol/common';
import { hasInboxDecision, needsReview, type ChannelDecision } from '@wrenyard/protocol/channel';
import { ticketIdleDeadline, ticketPhase, ticketQueueRow, type TicketQueueRow, type TicketWaitingDetail, type UpstreamPause } from '@wrenyard/protocol/workspace';
import type { WorkspaceResult } from '../../../workspace-bridge';
import { NO_DEVICES, offlineOwner, type Devices, type OfflineOwner } from '../../lib/offline-owner';
import { PRIORITY_RANK } from './PriorityIcon';
import type { RunningWork } from './WorkingAgents';

export { hasInboxDecision, needsReview };

export type BoardTicket = WorkspaceResult<'ticket.list'>[number];
export type ProjectJump = { group: string } | { storyKey: string; archived: boolean };
export type WorkTicket = BoardTicket | TicketQueueRow;
export type IntentWorkTicket = Pick<WorkTicket, 'key' | 'title' | 'type' | 'status' | 'priority'> & { parent?: string | null };
const intentWorkStatusRank: Record<IntentWorkTicket['status'], number> = {
  blocked: 0, in_progress: 1, todo: 2,
  backlog: 3, done: 4, cancelled: 5,
};

/** Returns unfinished execution tickets that belong to an intent's direct or indirect children. */
export function intentWorkItems(intentKey: string, tickets: readonly WorkTicket[], bugs: readonly { key: string; affects: readonly string[] }[] = []): WorkTicket[] {
  const byKey = new Map(tickets.map(ticket => [ticket.key, ticket]));
  function belongsToIntent(ticket: { parent?: string | null }) {
    const visited = new Set<string>();
    let parent = ticket.parent;
    while (parent && !visited.has(parent)) {
      if (parent === intentKey) return true;
      visited.add(parent);
      const ancestor = byKey.get(parent);
      if (ancestor && canPlanTicket(ancestor.type) && ancestor.status === 'cancelled') return false;
      parent = ancestor?.parent ?? null;
    }
    return false;
  }
  const items = tickets.filter(ticket => !canPlanTicket(ticket.type) && belongsToIntent(ticket) &&
    (ticket.status === 'blocked' || ticket.status === 'in_progress' || ticket.status === 'todo'));
  const included = new Set(items.map(ticket => ticket.key));
  for (const bug of bugs) {
    if (bug.affects.some(key => {
      const affected = byKey.get(key);
      return key === intentKey || Boolean(affected && canPlanTicket(affected.type) && belongsToIntent(affected));
    })) {
      const ticket = byKey.get(bug.key);
      if (ticket && !included.has(ticket.key) && (ticket.status === 'blocked' || ticket.status === 'in_progress' || ticket.status === 'todo')) {
        items.push(ticket);
        included.add(ticket.key);
      }
    }
  }
  return items.sort((a, b) => intentWorkStatusRank[a.status] - intentWorkStatusRank[b.status] ||
    PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || compareKey(a.key, b.key));
}

export const columnLabels = TICKET_STATUS_LABELS;
export { TICKET_TYPE_LABELS as ticketTypeLabels } from '@wrenyard/protocol/workspace';

/** Session kinds that run an external Pi process: the Router's Worker, a delegated Worker, a read-only reviewer and the Story planner. */
const EXTERNAL_PI_SESSION_KINDS = ['router-worker', 'worker', 'reviewer', 'planner'];

/** The number of external Pi sessions (coding Workers, read-only reviewers and planners) running for a ticket right now. */
export function activePiSessionCount(ticket: { sessions?: readonly { kind: string; status: string }[] }) {
  return ticket.sessions?.filter(session => session.status === 'running' && EXTERNAL_PI_SESSION_KINDS.includes(session.kind)).length ?? 0;
}

/**
 * The Session line of the ticket properties: how many Sessions a ticket has, and how many of them run or failed.
 * A continued Worker session counts once, whatever the daemon recorded for its resumes.
 */
export function sessionSummary(sessions: readonly { kind: string; status: string }[], offline = false): string | undefined {
  if (!sessions.length) return undefined;
  const running = offline ? 0 : activePiSessionCount({ sessions });
  const failed = sessions.filter(session => session.status === 'failed').length;
  return [`${sessions.length} 个 Session`, running > 0 && `${running} 运行中`, failed > 0 && `${failed} 失败`].filter(Boolean).join(' · ');
}

const GIB = 1024 ** 3;

function formatDiskSpaceGb(bytes: number) {
  const value = Number.isFinite(bytes) && bytes > 0 ? bytes / GIB : 0;
  return `${value.toFixed(1)} GB`;
}

export function diskWaitDetail(detail: TicketWaitingDetail | undefined) {
  if (!detail || !Number.isFinite(detail.availableBytes) || !Number.isFinite(detail.requiredBytes)) return undefined;
  return `可用 ${formatDiskSpaceGb(detail.availableBytes)} / 需预留 ${formatDiskSpaceGb(detail.requiredBytes)}`;
}

export const pauseLabel = '任务暂停 · 等待上游恢复';

export function pauseDetail(pause: UpstreamPause) {
  const reason = pause.pause_kind === 'upstream_quota' ? '模型额度耗尽或限流' : '上游服务暂不可用';
  const status = pause.pause_detail.startsWith('HTTP ') ? ` (${pause.pause_detail})` : '';
  return `${reason}${status} · ${new Date(pause.resume_after).toLocaleString('zh-CN', { hour12: false })} 自动重试`;
}

type TicketWork = Pick<BoardTicket, 'sessions' | 'status' | 'meta'> | Pick<TicketQueueRow, 'activeSessions' | 'automation'>;

export function workingAgents(ticket: TicketWork): RunningWork[] {
  if ('activeSessions' in ticket) {
    return ticket.activeSessions ? Array.from({ length: ticket.activeSessions }, () => 'pi') : ticket.automation ? ['automation'] : [];
  }
  const sessions = activePiSessionCount(ticket);
  if (sessions) return Array.from({ length: sessions }, () => 'pi');
  // A managed ticket in progress runs its gates, ticket Bot review or delivery without a Worker session.
  return ticket.status === 'in_progress' && !isAwaitingDecision(ticket) && ticket.meta?.todo_id ? ['automation'] : [];
}

/** The work shown for a ticket: what runs now, or the offline device in place of work the Web cannot see. */
export interface TicketLiveness { agents: RunningWork[]; offline?: OfflineOwner; pause?: UpstreamPause }

/**
 * A ticket shows work only while the device it belongs to is online and can confirm it. The sessions of an offline
 * device are its last synced state, so the ticket shows that device and the sync time instead.
 */
export function ticketLiveness(ticket: Pick<BoardTicket, 'type' | 'env' | 'status' | 'updated_at' | 'upstream_paused'> & TicketWork, devices: Devices): TicketLiveness {
  if (ticket.upstream_paused) {
    // The pause is the state of the device of the ticket; an offline device still shows in its place.
    const offline = offlineOwner(ticket, devices);
    return offline ? { agents: [], offline } : { agents: [], pause: ticket.upstream_paused };
  }
  const agents = workingAgents(ticket);
  if (!agents.length && !('activeSessions' in ticket)) return { agents };
  const offline = offlineOwner(ticket, devices);
  return offline ? { agents: [], offline } : { agents };
}

export function boundWorktree(ticket: Pick<BoardTicket, 'meta'>) {
  const meta = ticket.meta;
  return meta?.merged_branch && !meta.worktree_retained ? null : meta?.worktree_id ?? null;
}

export function repairBadge(ticket: WorkTicket) {
  const failed = 'activeSessions' in ticket ? ticket.gateFailed : ticket.meta?.last_failure;
  return failed ? '门禁未通过' : undefined;
}

export function isArchived(ticket: Pick<WorkTicket, 'status'>) {
  return ticket.status === 'done' || ticket.status === 'cancelled';
}

export function projectJumpForTicket(ticket: Pick<WorkTicket, 'key' | 'type' | 'status'>) {
  if (canPlanTicket(ticket.type)) return { storyKey: ticket.key, archived: isArchived(ticket) };
}

const queueRow = (ticket: WorkTicket): TicketQueueRow => 'activeSessions' in ticket ? ticket : ticketQueueRow(ticket);

/** A planning ticket waits for any review; an execution ticket only for the answer to a question that is really open. */
export function isWorkDecision(ticket: WorkTicket) {
  if (!canPlanTicket(ticket.type)) return !isArchived(ticket) && ticket.inboxVisible !== false && ('activeSessions' in ticket ? Boolean(ticket.decision) : Boolean(ticket.decisionCard) && hasInboxDecision(ticket));
  if ('activeSessions' in ticket) return ticket.inboxVisible !== false && ticket.reviewNeeded === true;
  return ticket.inboxVisible !== false && (needsReview(ticket) || hasInboxDecision(ticket));
}

export function workPrerequisites(ticket: WorkTicket) {
  if (ticket.status !== 'todo' && ticket.status !== 'backlog') return [];
  return ('activeSessions' in ticket ? ticket.blockedBy : ticket.blocked_by) ?? [];
}

/** What a row reports about its current work without the run state, which devices on older versions and planning tickets do not have. */
function reportedActivity(row: TicketQueueRow) {
  if (row.activeStage === 'preflight') return 'coding';
  if (row.activeStage === 'waiting_backoff') return { kind: 'paused' as const, resumeAt: undefined };
  if (row.activeKind === 'bot') return 'bot_working';
  if (row.activeKind === 'ci') return 'verifying';
  if (row.activeKind === 'preparing' || row.activeKind === 'system_wait') return 'delivering';
  if (row.activeKind === 'agent' || row.activeSessions) return canPlanTicket(row.type) ? 'bot_working' : 'coding';
}

/**
 * The one status every surface shows for a ticket at `now`. An `offline` device cannot report progress.
 * `inLine` is a queued ticket whose open question has its own row.
 */
export function workStatus(item: WorkTicket | ChannelDecision, now: number, offline = false, byKey?: ReadonlyMap<string, Pick<WorkTicket, 'status'>>, inLine = false) {
  if ('card' in item) return 'decision';
  if (item.status === 'done' || item.status === 'cancelled') return item.status;
  if (!inLine && isWorkDecision(item)) return 'decision';
  if (item.status === 'blocked') return 'blocked';
  const blockers = workPrerequisites(item).filter(key => {
    const prerequisite = byKey?.get(key);
    return prerequisite && !isArchived(prerequisite);
  });
  if (blockers.length) return { kind: 'waiting' as const, blockers };
  if (!offline && item.status === 'todo' && item.waitingReason === 'disk_space') {
    return { kind: 'waiting_disk' as const, detail: item.waitingDetail };
  }
  if (!offline && item.status !== 'todo') {
    const row = queueRow(item);
    const phase = ticketPhase({ ...row, decision: undefined }, now);
    if (phase === 'error') return row.mergeConflict ? 'conflict' : 'failed';
    if (phase === 'stalled_idle') return 'stalled';
    if (phase === 'paused_recoverable' || (!phase || phase === 'advancing') && item.upstream_paused) {
      // A cooldown reports its end as the start of the idle time.
      return { kind: 'paused' as const, resumeAt: item.upstream_paused?.resume_after ?? row.run_state?.idle_since };
    }
    if (phase && phase !== 'advancing' && phase !== 'decision') return phase;
    const activity = !row.run_state && reportedActivity(row);
    if (activity) return activity;
  }
  if (item.status === 'in_progress') return 'working';
  return 'queued';
}

/** Nothing works on the ticket any more, with or without a recorded failure. */
export function isStalled(status: ReturnType<typeof workStatus>) {
  return status === 'failed' || status === 'conflict' || status === 'stalled';
}

export function workDecisionKey(decision: ChannelDecision) {
  return `${decision.channelId}:${decision.messageId}:${decision.cardIndex}`;
}

export type WorkItem<T extends WorkTicket = WorkTicket> =
  /** `stalled` marks a ticket in progress that nothing works on any more. */
  | { ticket: T; stalled?: true; waitingSince: string }
  /** The open question of a ticket that itself stays in the queue. */
  | { question: T; waitingSince: string }
  | { decision: ChannelDecision; waitingSince: string };
const compareKey = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;

const RECENT_COMPLETION_HOURS = 24;
const RECENT_COMPLETION_MS = RECENT_COMPLETION_HOURS * 60 * 60 * 1000;

/** When each ticket in progress moves to the attention group unless something works on it again. */
export function idleDeadlines(tickets: readonly WorkTicket[]): number[] {
  return tickets.flatMap(ticket => ticketIdleDeadline(ticket) ?? []);
}

/** The queue groups in display order. An execution ticket is in one group at most. Cancelled tickets and completions outside the recent window are history for search and the projects page. */
export function groupWork<T extends WorkTicket>(tickets: readonly T[], decisions: readonly ChannelDecision[] = [], devices: Devices = NO_DEVICES,
  decisionDates: ReadonlyMap<string, string> = new Map(), now = Date.now()) {
  const attention: WorkItem<T>[] = [];
  const working: T[] = [];
  const queued: T[] = [];
  const completed: T[] = [];
  for (const ticket of tickets) {
    const execution = !canPlanTicket(ticket.type);
    if (isArchived(ticket)) {
      // Rows from devices on older versions carry no completion time; their update time stands in.
      if (execution && ticket.status === 'done' && now - Date.parse(ticket.completed_at ?? ticket.updated_at) < RECENT_COMPLETION_MS) completed.push(ticket);
      continue;
    }
    const row = queueRow(ticket);
    const waitingSince = row.attentionSince ?? ticket.updated_at;
    if (!execution) {
      if (isWorkDecision(ticket)) attention.push({ ticket, waitingSince });
      continue;
    }
    if (ticket.status === 'todo' || ticket.status === 'backlog') {
      if (isWorkDecision(ticket)) attention.push({ question: ticket, waitingSince });
      if (ticket.status === 'todo') queued.push(ticket);
      continue;
    }
    // Only the device of a ticket can tell that it is idle, and only while it is online.
    const status = workStatus(ticket, now, Boolean(offlineOwner(ticket, devices)));
    if (status === 'decision' || status === 'blocked') attention.push({ ticket, waitingSince });
    else if (isStalled(status)) attention.push({ ticket, stalled: true, waitingSince: row.run_state?.idle_since ?? waitingSince });
    else working.push(ticket);
  }
  for (const decision of decisions) {
    if (decision.card.resolvedOptionId === undefined) {
      attention.push({ decision, waitingSince: decisionDates.get(workDecisionKey(decision)) ?? '' });
    }
  }
  attention.sort((a, b) => a.waitingSince.localeCompare(b.waitingSince));
  const ranks = new Map(working.map(ticket => [ticket.key, ticketLiveness(ticket, devices).agents.length ? 0 : 1]));
  working.sort((a, b) => ranks.get(a.key)! - ranks.get(b.key)! || compareKey(a.key, b.key));
  queued.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || compareKey(a.key, b.key));
  const completionTime = (ticket: T) => ticket.completed_at ?? ticket.updated_at;
  completed.sort((a, b) => completionTime(b).localeCompare(completionTime(a)) || compareKey(a.key, b.key));
  return { attention, working, queued, completed };
}
