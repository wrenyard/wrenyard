import { canPlanTicket, isAwaitingDecision, TICKET_STATUS_LABELS } from '@wrenyard/protocol/common';
import { hasInboxDecision, needsReview, type ChannelDecision } from '@wrenyard/protocol/channel';
import { ticketIdleDeadline, ticketPhase, ticketQueueRow, type TicketAutoResume, type TicketLiveStage, type TicketQueueRow, type TicketSeverity, type TicketWaitingDetail, type UpstreamPause } from '@wrenyard/protocol/workspace';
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
  return `剩余 ${formatDiskSpaceGb(detail.availableBytes)} / 需 ${formatDiskSpaceGb(detail.requiredBytes)}`;
}

export const pauseLabel = '模型暂不可用';

export type PauseCause = 'quota' | 'unavailable' | 'capacity';

export function pauseCause(pause: UpstreamPause | undefined): PauseCause {
  if (!pause) return 'capacity';
  return pause.pause_kind === 'upstream_quota' ? 'quota' : 'unavailable';
}

export function pauseReasonLabel(pause: Pick<UpstreamPause, 'pause_kind'>) {
  return pause.pause_kind === 'upstream_quota' ? '模型限流' : '模型暂不可用';
}

export function pauseHttpStatus(pause: Pick<UpstreamPause, 'pause_detail'>): string | undefined {
  const detail = pause.pause_detail.trim();
  return detail.startsWith('HTTP ') ? detail : undefined;
}

function pad2(value: number) {
  return value.toString().padStart(2, '0');
}

export function pauseDetail(pause: UpstreamPause, now?: number) {
  const reason = pauseReasonLabel(pause);
  const http = pauseHttpStatus(pause);
  const head = http ? `${reason} (${http})` : reason;
  const resumeMs = Date.parse(pause.resume_after);
  if (now !== undefined) {
    if (Number.isFinite(resumeMs) && resumeMs > now) {
      const minutes = Math.ceil((resumeMs - now) / 60_000);
      return `${head} · ${minutes} 分钟后重试`;
    }
    return head;
  }
  if (Number.isFinite(resumeMs)) {
    const at = new Date(resumeMs);
    return `${head} · ${pad2(at.getHours())}:${pad2(at.getMinutes())} 重试`;
  }
  return head;
}

export function autoResumeDetail(autoResume: TicketAutoResume | null | undefined): string | undefined {
  if (!autoResume || autoResume.kind !== 'checkout_ready') return undefined;
  const files = autoResume.paths.length > 0
    ? `（${autoResume.paths.slice(0, 3).join('、')}${autoResume.paths.length > 3 ? ` 等 ${autoResume.paths.length} 个文件` : ''}）`
    : '';
  return `清理 ${autoResume.branch} 重叠改动${files}后自动继续`;
}

const LEGACY_STAGE_JARGON = /基础设施退避等待|基础设施退避|看板锁被占用|等待重查\s*Git|等待排载|服务热切恢复|board_locked|ENOSPC|checkout_not_ready/i;

/** Produces human-friendly label and detail for a ticket's live stage, removing legacy backend jargon. */
export function formatLiveStage(stage: Pick<TicketLiveStage, 'kind' | 'phase' | 'label' | 'detail' | 'retry_at'>, pause?: UpstreamPause) {
  const isWaiting = stage.kind === 'waiting_backoff' || stage.phase === 'waiting';
  if (isWaiting) {
    if (pause) {
      return { label: pauseReasonLabel(pause), detail: pauseHttpStatus(pause) };
    }
    const cleanLabel = !stage.label || LEGACY_STAGE_JARGON.test(stage.label) || stage.label.includes('限流等待')
      ? (stage.retry_at ? '等待继续' : '等待设备计算资源')
      : stage.label;
    const rawDetail = stage.detail?.trim();
    const cleanDetail = rawDetail && rawDetail !== cleanLabel && !LEGACY_STAGE_JARGON.test(rawDetail) && !rawDetail.includes('限流等待')
      ? rawDetail
      : undefined;
    return { label: cleanLabel, detail: cleanDetail };
  }
  const cleanLabel = LEGACY_STAGE_JARGON.test(stage.label) ? '正在准备环境' : stage.label;
  const rawDetail = stage.detail?.trim();
  const cleanDetail = rawDetail && rawDetail !== cleanLabel && !LEGACY_STAGE_JARGON.test(rawDetail) ? rawDetail : undefined;
  return { label: cleanLabel, detail: cleanDetail };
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

export type WorkStatus =
  | 'decision'
  | 'blocked'
  | 'stalled'
  | 'cooking'
  | 'reviewing'
  | 'merging'
  | 'working'
  | 'queued'
  | 'done'
  | 'cancelled'
  | { kind: 'dirty_target'; branch?: string; paths?: readonly string[]; reason?: string }
  | { kind: 'conflict'; reason?: string }
  | { kind: 'disk_space'; detail?: TicketWaitingDetail; reason?: string }
  | { kind: 'agent_unavailable'; reason?: string }
  | { kind: 'blocked_warning'; reason?: string }
  | { kind: 'worktree_damaged'; reason?: string }
  | { kind: 'system_error'; reason?: string }
  | { kind: 'gate_failed'; reason?: string }
  | { kind: 'paused'; cause: PauseCause; resumeAt?: string; pause?: UpstreamPause }
  | { kind: 'waiting'; blockers: string[] };

/** Derives the attention severity (`warning` or `error`) from a resolved work status, or undefined when normal. */
export function workSeverity(status: WorkStatus | 'backlog'): TicketSeverity | undefined {
  if (typeof status === 'string') {
    if (status === 'decision' || status === 'stalled') return 'warning';
    if (status === 'blocked') return 'error';
    return undefined;
  }
  switch (status.kind) {
    case 'dirty_target':
    case 'conflict':
    case 'disk_space':
    case 'agent_unavailable':
    case 'blocked_warning':
      return 'warning';
    case 'worktree_damaged':
    case 'system_error':
    case 'gate_failed':
      return 'error';
    default:
      return undefined;
  }
}

function blockedWorkStatus(row: TicketQueueRow): WorkStatus {
  const reason = row.blockedReason || undefined;
  switch (row.blocked_kind) {
    case 'dirty_target':
      return { kind: 'dirty_target', branch: row.auto_resume?.branch, paths: row.auto_resume?.paths, reason };
    case 'conflict':
      return { kind: 'conflict', reason };
    case 'disk_space':
      return { kind: 'disk_space', detail: row.waitingDetail, reason };
    case 'agent_unavailable':
      return { kind: 'agent_unavailable', reason };
    case 'worktree_damaged':
      return { kind: 'worktree_damaged', reason };
    case 'system_error':
      return { kind: 'system_error', reason };
    case 'gate_failed':
      return { kind: 'gate_failed', reason };
    default:
      if (row.mergeConflict) return { kind: 'conflict', reason };
      if (row.blocked_severity === 'warning') return { kind: 'blocked_warning', reason };
      return 'blocked';
  }
}

/** What a row reports about its current work without the run state, which devices on older versions and planning tickets do not have. */
function reportedActivity(row: TicketQueueRow): WorkStatus | undefined {
  if (row.activeStage === 'preflight') return 'cooking';
  if (row.activeStage === 'waiting_backoff') {
    return { kind: 'paused', cause: pauseCause(row.upstream_paused), resumeAt: row.upstream_paused?.resume_after, pause: row.upstream_paused };
  }
  if (row.activeKind === 'bot') return 'reviewing';
  if (row.activeKind === 'ci') return 'merging';
  if (row.activeKind === 'preparing' || row.activeKind === 'system_wait') return 'merging';
  if (row.activeKind === 'agent' || row.activeSessions) return canPlanTicket(row.type) ? 'reviewing' : 'cooking';
}

/**
 * The one status every surface shows for a ticket at `now`. An `offline` device cannot report progress.
 * `inLine` is a queued ticket whose open question has its own row.
 */
export function workStatus(item: WorkTicket | ChannelDecision, now: number, offline = false, byKey?: ReadonlyMap<string, Pick<WorkTicket, 'status'>>, inLine = false): WorkStatus {
  if ('card' in item) return 'decision';
  if (item.status === 'done' || item.status === 'cancelled') return item.status;
  if (!inLine && isWorkDecision(item)) return 'decision';
  if (item.status === 'blocked') return blockedWorkStatus(queueRow(item));
  const blockers = workPrerequisites(item).filter(key => {
    const prerequisite = byKey?.get(key);
    return prerequisite && !isArchived(prerequisite);
  });
  if (blockers.length) return { kind: 'waiting', blockers };
  if (!offline && item.status === 'todo' && item.waitingReason === 'disk_space') {
    return { kind: 'disk_space', detail: item.waitingDetail };
  }
  if (!offline && item.status !== 'todo') {
    const row = queueRow(item);
    const phase = ticketPhase({ ...row, decision: undefined }, now);
    if (phase === 'warning') return row.mergeConflict ? { kind: 'conflict' } : { kind: 'blocked_warning' };
    if (phase === 'error') return { kind: 'gate_failed' };
    if (phase === 'stalled_idle') return 'stalled';
    if (phase === 'waiting' || (!phase || phase === 'advancing') && item.upstream_paused) {
      // A cooldown reports its end as the start of the idle time.
      return {
        kind: 'paused',
        cause: pauseCause(item.upstream_paused),
        resumeAt: item.upstream_paused?.resume_after ?? row.run_state?.idle_since,
        pause: item.upstream_paused,
      };
    }
    if (phase && phase !== 'advancing' && phase !== 'decision') return phase;
    const activity = !row.run_state ? reportedActivity(row) : undefined;
    if (activity) return activity;
  }
  if (item.status === 'in_progress') return 'working';
  return 'queued';
}

/** Nothing works on the ticket any more, with or without a recorded failure. */
export function isStalled(status: WorkStatus) {
  return status === 'stalled' || (typeof status === 'object' && (status.kind === 'conflict' || status.kind === 'gate_failed'));
}

export function workDecisionKey(decision: ChannelDecision) {
  return `${decision.channelId}:${decision.messageId}:${decision.cardIndex}`;
}

export type WorkItem<T extends WorkTicket = WorkTicket> =
  /** `stalled` marks a ticket in progress that nothing works on any more. */
  | { ticket: T; stalled?: true; severity: TicketSeverity; waitingSince: string }
  /** The open question of a ticket that itself stays in the queue. */
  | { question: T; severity: TicketSeverity; waitingSince: string }
  | { decision: ChannelDecision; severity: TicketSeverity; waitingSince: string };
const compareKey = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;

const RECENT_COMPLETION_HOURS = 24;
const RECENT_COMPLETION_MS = RECENT_COMPLETION_HOURS * 60 * 60 * 1000;

/** When each ticket in progress moves to the attention group unless something works on it again. */
export function idleDeadlines(tickets: readonly WorkTicket[]): number[] {
  return tickets.flatMap(ticket => ticketIdleDeadline(ticket) ?? []);
}

const severityRank: Record<TicketSeverity, number> = { error: 0, warning: 1 };

/** The queue groups in display order. An execution ticket is in one group at most. Cancelled tickets and completions outside the recent window are history for search and the projects page. */
export function groupWork<T extends WorkTicket>(tickets: readonly T[], decisions: readonly ChannelDecision[] = [], devices: Devices = NO_DEVICES,
  decisionDates: ReadonlyMap<string, string> = new Map(), now = Date.now()) {
  const attention: WorkItem<T>[] = [];
  const working: T[] = [];
  const queued: T[] = [];
  const completed: T[] = [];
  const byKey = new Map(tickets.map(ticket => [ticket.key, ticket]));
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
      if (isWorkDecision(ticket)) attention.push({ ticket, severity: 'warning', waitingSince });
      continue;
    }
    const offline = Boolean(offlineOwner(ticket, devices));
    if (ticket.status === 'backlog') {
      if (isWorkDecision(ticket)) attention.push({ question: ticket, severity: 'warning', waitingSince });
      continue;
    }
    if (ticket.status === 'todo') {
      const lineStatus = workStatus(ticket, now, offline, byKey, true);
      if (typeof lineStatus === 'object' && lineStatus.kind === 'disk_space') {
        attention.push({ ticket, severity: 'warning', waitingSince });
        continue;
      }
      if (isWorkDecision(ticket)) attention.push({ question: ticket, severity: 'warning', waitingSince });
      queued.push(ticket);
      continue;
    }
    // Only the device of a ticket can tell that it is idle, and only while it is online.
    const status = workStatus(ticket, now, offline, byKey);
    const severity = workSeverity(status);
    if (severity) {
      const stalled = ticket.status === 'in_progress' && isStalled(status);
      attention.push({
        ticket,
        ...(stalled && { stalled: true }),
        severity,
        waitingSince: stalled ? (row.run_state?.idle_since ?? waitingSince) : waitingSince,
      });
    } else if (typeof status === 'object' && status.kind === 'paused') {
      queued.push(ticket);
    } else {
      working.push(ticket);
    }
  }
  for (const decision of decisions) {
    if (decision.card.resolvedOptionId === undefined) {
      attention.push({ decision, severity: 'warning', waitingSince: decisionDates.get(workDecisionKey(decision)) ?? '' });
    }
  }
  attention.sort((a, b) => severityRank[a.severity] - severityRank[b.severity] || a.waitingSince.localeCompare(b.waitingSince));
  const ranks = new Map(working.map(ticket => [ticket.key, ticketLiveness(ticket, devices).agents.length ? 0 : 1]));
  working.sort((a, b) => ranks.get(a.key)! - ranks.get(b.key)! || compareKey(a.key, b.key));
  queued.sort((a, b) => (a.status === 'in_progress' ? 0 : 1) - (b.status === 'in_progress' ? 0 : 1) ||
    PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || compareKey(a.key, b.key));
  const completionTime = (ticket: T) => ticket.completed_at ?? ticket.updated_at;
  completed.sort((a, b) => completionTime(b).localeCompare(completionTime(a)) || compareKey(a.key, b.key));
  return { attention, working, queued, completed };
}
