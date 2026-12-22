import { canPlanTicket, TICKET_STATUS_LABELS } from '@wrenyard/protocol/common';
import { hasInboxDecision, needsReview, type ChannelDecision } from '@wrenyard/protocol/channel';
import { ticketQueueRow, type TicketQueueRow, type UpstreamPause } from '@wrenyard/protocol/workspace';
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
  blocked: 0, in_review: 1, in_progress: 2, todo: 3,
  backlog: 4, done: 5, cancelled: 6,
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
    (ticket.status === 'blocked' || ticket.status === 'in_review' || ticket.status === 'in_progress' || ticket.status === 'todo'));
  const included = new Set(items.map(ticket => ticket.key));
  for (const bug of bugs) {
    if (bug.affects.some(key => {
      const affected = byKey.get(key);
      return key === intentKey || Boolean(affected && canPlanTicket(affected.type) && belongsToIntent(affected));
    })) {
      const ticket = byKey.get(bug.key);
      if (ticket && !included.has(ticket.key) && (ticket.status === 'blocked' || ticket.status === 'in_review' || ticket.status === 'in_progress' || ticket.status === 'todo')) {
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
  return ticket.status === 'in_progress' && (ticket.meta?.todo_id || ticket.meta?.pending_instruction?.kind === 'approve') ? ['automation'] : [];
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

export function isWorkDecision(ticket: WorkTicket) {
  if ('activeSessions' in ticket) return ticket.inboxVisible !== false && ticket.reviewNeeded === true;
  return ticket.inboxVisible !== false && (needsReview(ticket) || hasInboxDecision(ticket) ||
    ticket.proposals?.some(proposal => proposal.status === 'pending'));
}

export function workPrerequisites(ticket: WorkTicket) {
  if (ticket.status !== 'todo' && ticket.status !== 'backlog') return [];
  return ('activeSessions' in ticket ? ticket.blockedBy : ticket.blocked_by) ?? [];
}

export function workStatus(item: WorkTicket | ChannelDecision, offline = false, byKey?: ReadonlyMap<string, Pick<WorkTicket, 'status'>>) {
  if ('card' in item) return 'decision';
  if (item.status === 'done' || item.status === 'cancelled') return item.status;
  if (isWorkDecision(item) || ('decision' in item && item.decision && item.inboxVisible !== false)) return 'decision';
  if (item.status === 'blocked') return 'blocked';
  const blockers = workPrerequisites(item).filter(key => {
    const prerequisite = byKey?.get(key);
    return prerequisite && !isArchived(prerequisite);
  });
  if (blockers.length) return { kind: 'waiting' as const, blockers };
  if (!offline) {
    if (item.upstream_paused) return 'paused';
    const row = 'activeSessions' in item ? item : ticketQueueRow(item);
    if (row.activeKind) return row.activeStage ? { kind: row.activeKind, stage: row.activeStage } : row.activeKind;
    if (row.activeSessions) return 'agent';
  }
  if (item.status === 'in_progress' || item.status === 'in_review') return 'working';
  return 'queued';
}

export function workDecisionKey(decision: ChannelDecision) {
  return `${decision.channelId}:${decision.messageId}:${decision.cardIndex}`;
}

export type WorkItem<T extends WorkTicket = WorkTicket> = { ticket: T; waitingSince: string } | { decision: ChannelDecision; waitingSince: string };
const compareKey = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;

const RECENT_COMPLETION_HOURS = 24;
const RECENT_COMPLETION_MS = RECENT_COMPLETION_HOURS * 60 * 60 * 1000;

/** The queue groups in display order. Cancelled tickets and completions outside the recent window are history for search and the projects page. */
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
    } else if (isWorkDecision(ticket) || (execution && ticket.status === 'blocked')) {
      const since = 'activeSessions' in ticket ? ticket.attentionSince :
        ticket.proposals?.filter(proposal => proposal.status === 'pending').map(proposal => proposal.created_at).sort()[0] ?? ticket.meta?.escalation?.escalatedAt;
      attention.push({ ticket, waitingSince: since ?? ticket.updated_at });
    } else if (execution) {
      if (ticket.status === 'in_progress' || ticket.status === 'in_review') working.push(ticket);
      else queued.push(ticket);
    }
  }
  for (const decision of decisions) {
    if (decision.card.resolvedOptionId === undefined) {
      attention.push({ decision, waitingSince: decisionDates.get(workDecisionKey(decision)) ?? '' });
    }
  }
  attention.sort((a, b) => a.waitingSince.localeCompare(b.waitingSince));
  const ranks = new Map(working.map(ticket => [ticket.key, ticketLiveness(ticket, devices).agents.length ? 0 : ticket.status === 'in_progress' ? 1 : 2]));
  working.sort((a, b) => ranks.get(a.key)! - ranks.get(b.key)! || compareKey(a.key, b.key));
  queued.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || compareKey(a.key, b.key));
  const completionTime = (ticket: T) => ticket.completed_at ?? ticket.updated_at;
  completed.sort((a, b) => completionTime(b).localeCompare(completionTime(a)) || compareKey(a.key, b.key));
  return { attention, working, queued, completed };
}
