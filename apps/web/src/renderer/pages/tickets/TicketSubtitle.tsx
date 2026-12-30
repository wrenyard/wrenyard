import { canPlanTicket, ticketStatusDestinations } from '@wrenyard/protocol/common';
import { ticketQueueActivity, ticketQueueRow, ticketSeverity } from '@wrenyard/protocol/workspace';
import { cn } from 'cn';
import { ChevronDown, GitBranch, GitMerge, Monitor, X } from 'lucide-react';
import { useState, type ComponentProps } from 'react';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { StatusDot } from '../../components/status-label';
import { WorkStatusIcon, WorkStatusText } from '../../components/WorkStatusIcon';
import { useNow } from '../../hooks/use-now';
import { formatRelativeUpdated } from '../../lib/format';
import { DEVICE_OFFLINE_NOTICE } from '../../lib/offline-owner';
import { openChannelPanel, pushSidePanel } from '../../lib/side-panel';
import { useTicketSummaries } from '../../lib/ticket-queries';
import { useOfflineOwner } from '../../lib/queries';
import { useIntentMutation } from './IntentControls';
import { copyToClipboard } from '../channels/shell-actions';
import { PRIORITY_LABELS, PriorityIcon } from '../board/PriorityIcon';
import { formatProjectGroupTitle, resolveProjectIcon } from '../board/ProjectGroupIcon';
import { autoResumeDetail, boundWorktree, columnLabels, diskWaitDetail, isStalled, pauseDetail, pauseReasonLabel, workSeverity, workStatus } from '../board/model';
import { statusTone } from '../board/status';
import { IntentProgressBar } from './IntentProgressBar';
import { PlanningStatus } from './PlanningStatus';

type Ticket = WorkspaceResult<'ticket.get'>;

function SubtitleBadge({ className, ...props }: ComponentProps<'span'>) {
  return <span {...props} data-slot="badge" className={cn(
    'inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border/60 bg-surface-container-low px-2 text-[11.5px] leading-none whitespace-nowrap',
    className)} />;
}

function ProjectBadge({ project }: { project: string }) {
  const trimmed = project.trim();
  if (!trimmed) return null;
  const { name, icon: Icon } = resolveProjectIcon(trimmed);
  const label = formatProjectGroupTitle(trimmed);
  return <SubtitleBadge data-property="project" data-project-icon={name} title={label}>
    <Icon size={12} className="shrink-0 text-muted-foreground" aria-hidden="true" />
    <span className="max-w-[14rem] truncate font-mono font-medium text-foreground">{label}</span>
  </SubtitleBadge>;
}

function DeliveryBadge({ ticket }: { ticket: Ticket }) {
  const merged = ticket.meta?.merged_branch;
  const target = merged ?? ticket.delivery_target?.branch;
  const worktree = boundWorktree(ticket);
  const source = ticket.meta?.branch ?? (worktree && `wrenyard/${worktree}`);
  if (!target) return <SubtitleBadge data-property="delivery" title={source ? `工作分支 ${source}` : undefined}>
    <GitBranch size={12} aria-hidden="true" />交付到：无
  </SubtitleBadge>;

  const label = merged ? '已合入：' : '交付到：';
  const mapping = source ? `工作分支 ${source} → ${target}` : `${label}${target}`;
  return <button type="button" data-property="delivery" className="group inline-flex min-w-0 max-w-full items-center rounded-md"
    aria-label={`${label}${target}，复制目标分支`} title={`${mapping} · 点击复制目标分支`}
    onClick={() => void copyToClipboard(target, '已复制分支').catch(() => undefined)}>
    <SubtitleBadge className="transition-colors group-hover:bg-surface-container">
      {merged ? <GitMerge size={12} className="shrink-0 text-success" aria-hidden="true" />
        : <GitBranch size={12} className="shrink-0 text-muted-foreground" aria-hidden="true" />}
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="max-w-[14rem] truncate font-mono font-medium text-foreground">{target}</span>
    </SubtitleBadge>
  </button>;
}

function RelationBadge({ property, label, target, ariaLabel, onClick }: {
  property: string; label: string; target: string; ariaLabel: string; onClick: () => void;
}) {
  return <button type="button" data-property={property} className="group inline-flex min-w-0 max-w-full items-center rounded-md"
    aria-label={ariaLabel} title={ariaLabel} onClick={onClick}>
    <SubtitleBadge className="transition-colors group-hover:bg-surface-container">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="max-w-[14rem] truncate font-mono font-medium text-foreground">{target}</span>
    </SubtitleBadge>
  </button>;
}

/** The work status of an execution ticket next to its stored status. Hidden while it would only repeat that status. */
function LiveStatus({ ticket, api, generation, now }: { ticket: Ticket; api: WorkspaceBridge; generation: number; now: number }) {
  const keys = ticket.status === 'todo' ? ticket.blocked_by : [];
  const prerequisites = useTicketSummaries(api.ticket, generation, { keys }, keys.length > 0);
  const row = ticketQueueRow({ ...ticket, ...(ticket.live_stage && ticketQueueActivity(ticket.live_stage.kind)), comment_count: 0 });
  const status = workStatus(row, now, false, new Map(prerequisites.data?.map(item => [item.key, item])));
  if (status === 'working' || status === row.status) return null;
  const severity = workSeverity(status);
  const capsule = <SubtitleBadge data-property="live" data-severity={severity} className={cn(
    'pl-1 font-medium',
    severity === 'warning' ? 'border-warning/30 bg-warning/10 text-warning'
      : severity === 'error' ? 'border-destructive/30 bg-destructive/10 text-destructive'
      : 'text-foreground',
  )}>
    <WorkStatusIcon status={status} /><WorkStatusText status={status} />
  </SubtitleBadge>;
  // A stalled ticket continues in the channel topic of its project Bot.
  const topic = ticket.status === 'in_progress' && isStalled(status) ? row.run_state?.topic : undefined;
  if (!topic) return capsule;
  return <button type="button" className="inline-flex min-w-0 max-w-full items-center rounded-md" title="打开频道话题"
    onClick={() => openChannelPanel({ view: 'thread', ...topic, generation }, true)}>{capsule}</button>;
}

function TicketLabelsRow({ ticket, api, generation, offline }: { ticket: Ticket; api: WorkspaceBridge; generation: number; offline: boolean }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const mutation = useIntentMutation(generation, ticket.key);
  const canEdit = !offline && !!api.ticket.update && (ticket.type !== 'story' || ticket.status === 'backlog');
  const [writing, setWriting] = useState(false);
  const update = (labels: { addLabels?: string[]; removeLabels?: string[] }) => {
    setWriting(true);
    mutation.mutate(() => api.ticket.update({ key: ticket.key, ...labels }).finally(() => setWriting(false)));
  };
  if (!ticket.labels.length && !canEdit) return null;
  return <div aria-label="单据标签" data-label-row="" className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5">
    {canEdit && <button type="button" aria-label="添加标签" title="添加标签" disabled={writing}
      className="inline-flex size-6 shrink-0 items-center justify-center rounded-md border border-border/60 bg-surface-container-low text-sm leading-none hover:bg-surface-container disabled:opacity-60"
      onClick={() => setEditing(true)}>+</button>}
    {ticket.labels.map(label => <SubtitleBadge key={label} className="group/label">
      <span className="max-w-[14rem] truncate">{label}</span>
      {canEdit && <button type="button" aria-label={`删除标签 ${label}`} title={`删除标签 ${label}`} disabled={writing}
        className="-mr-1 text-muted-foreground hover:text-destructive [@media(hover:hover)]:opacity-0 group-hover/label:opacity-100 focus:opacity-100"
        onClick={() => update({ removeLabels: [label] })}><X className="size-3" /></button>}
    </SubtitleBadge>)}
    {canEdit && editing && <form onSubmit={event => {
      event.preventDefault();
      const label = draft.trim();
      if (label) update({ addLabels: [label] });
      setDraft(''); setEditing(false);
    }}><input autoFocus aria-label="新标签" value={draft} disabled={writing} onChange={event => setDraft(event.target.value)}
      onBlur={() => { if (!draft) setEditing(false); }} className="h-6 w-28 rounded-md border border-border bg-surface-canvas px-2 text-[11.5px] outline-none focus:border-primary" placeholder="回车添加" /></form>}
  </div>;
}

export function TicketSubtitle({ ticket, api, generation }: { ticket: Ticket; api: WorkspaceBridge; generation: number }) {
  const planning = canPlanTicket(ticket.type);
  const offline = useOfflineOwner(ticket);
  const now = useNow();
  const live = !planning && !offline && ticket.status !== 'backlog';
  const row = ticketQueueRow({ ...ticket, ...(ticket.live_stage && ticketQueueActivity(ticket.live_stage.kind)), comment_count: 0 });
  const blockedSeverity = ticket.status === 'blocked' ? ticketSeverity(row, now) : undefined;
  // The live capsule of an execution ticket shows the pause next to the stored status.
  const paused = !live && ticket.upstream_paused;
  const tone = paused ? 'muted'
    : ticket.status === 'blocked' ? (blockedSeverity === 'warning' ? 'warning' : 'danger')
    : statusTone(ticket.status);
  const canTransition = planning && !ticket.upstream_paused && ticketStatusDestinations(ticket.type, ticket.status).length > 0;
  const pausedTitle = paused ? pauseReasonLabel(paused) : undefined;
  const status = <SubtitleBadge data-property="status" data-severity={blockedSeverity} className={cn('font-medium',
    canTransition && 'transition-[filter,background-color] group-hover/status:brightness-95 group-aria-expanded/status:brightness-95',
    tone === 'active' || tone === 'success' ? 'border-success/20 bg-success/10 text-success'
      : tone === 'warning' ? 'border-warning/20 bg-warning/10 text-warning'
      : tone === 'danger' ? 'border-destructive/20 bg-destructive/10 text-destructive'
      : 'bg-surface-container text-muted-foreground')}>
    <StatusDot tone={tone} />{pausedTitle ?? columnLabels[ticket.status]}
    {canTransition && <ChevronDown size={13} aria-hidden="true" />}
  </SubtitleBadge>;
  const reason = ticket.status === 'cancelled' ? ticket.cancelled_reason : ticket.status === 'blocked' ? ticket.blocked_reason : undefined;
  const resumeHint = ticket.status === 'blocked' ? autoResumeDetail(ticket.auto_resume) : undefined;
  const diskDetail = !offline && ticket.status === 'todo' && ticket.waitingReason === 'disk_space'
    ? diskWaitDetail(ticket.waitingDetail)
    : undefined;
  return <div aria-label="单据摘要" className="mt-2 min-w-0 text-xs text-muted-foreground">
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {canTransition ? <PlanningStatus api={api.ticket} generation={generation} node={ticket}>{status}</PlanningStatus> : status}
      {live && <LiveStatus ticket={ticket} api={api} generation={generation} now={now} />}
      {ticket.upstream_paused && <span data-property="pause" className="min-w-0 break-words font-mono tabular-nums">{pauseDetail(ticket.upstream_paused, now)}</span>}
      {diskDetail && <span data-property="disk-wait" className="min-w-0 break-words font-mono tabular-nums text-warning">{diskDetail}</span>}
      {ticket.project && <ProjectBadge project={ticket.project} />}
      {!planning && <DeliveryBadge ticket={ticket} />}
      {ticket.type === 'story' && ticket.supersedes && <RelationBadge property="supersedes" label="取代 " target={ticket.supersedes}
        ariaLabel={`取代 ${ticket.supersedes}，打开被取代的 Story`} onClick={() => pushSidePanel({ view: 'ticket', ticketKey: ticket.supersedes!, generation })} />}
      {ticket.type === 'story' && ticket.superseded_by?.map(key => <RelationBadge key={key} property="superseded-by" label="已被 " target={`${key} 取代`}
        ariaLabel={`已被 ${key} 取代，打开新 Story`} onClick={() => pushSidePanel({ view: 'ticket', ticketKey: key, generation })} />)}
      {planning && (ticket.progress?.total ?? 0) > 0 && <SubtitleBadge data-property="progress">
        <IntentProgressBar node={ticket} className="text-[11.5px] leading-none" />
      </SubtitleBadge>}
      <SubtitleBadge data-property="priority">
        <PriorityIcon priority={ticket.priority} className={ticket.priority === 'urgent' || ticket.priority === 'highest' ? 'bg-destructive/10 text-destructive' : undefined} />
        {PRIORITY_LABELS[ticket.priority]}
      </SubtitleBadge>
      {!planning && ticket.env && <SubtitleBadge data-property="env" className={offline ? 'border-dashed opacity-60' : undefined}
        title={offline ? `${ticket.env} · ${DEVICE_OFFLINE_NOTICE}` : ticket.env}>
        <Monitor size={12} className="shrink-0" aria-hidden="true" /><span className="truncate font-mono">{ticket.env}</span>
      </SubtitleBadge>}
      <time className="whitespace-nowrap text-xs tabular-nums text-muted-foreground" dateTime={ticket.updated_at}>{formatRelativeUpdated(ticket.updated_at, now)}</time>
    </div>
    <TicketLabelsRow ticket={ticket} api={api} generation={generation} offline={!!offline} />
    {reason && <p data-property={ticket.status === 'cancelled' ? 'cancelled' : 'blocked'} data-severity={blockedSeverity} title={reason}
      className={cn('mt-2', ticket.status === 'blocked' && (blockedSeverity === 'warning' ? 'text-warning' : 'text-destructive'))}>
      {reason}
      {resumeHint && !reason.includes(resumeHint) && <span className="ml-1.5 text-muted-foreground">· {resumeHint}</span>}
    </p>}
  </div>;
}
