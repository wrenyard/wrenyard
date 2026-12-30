import { useState, type ReactNode } from 'react';
import { PanelLeftClose } from 'lucide-react';
import { cn } from 'cn';
import { canPlanTicket } from '@wrenyard/protocol/common';
import type { ChannelRecord } from '@wrenyard/protocol/channel';
import type { TicketSeverity } from '@wrenyard/protocol/workspace';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { PageContent, PageHeader, PageTitle } from '../../components/page';
import { Button } from '../../components/ui/button';
import { WorkStatusIcon, WorkStatusText } from '../../components/WorkStatusIcon';
import { useNow, useNowPast } from '../../hooks/use-now';
import { shell } from '../../lib/desktop';
import { useShellLayout } from '../../lib/layout';
import { NO_DEVICES, offlineOwner, offlineOwnerLabel, type Devices, type OfflineOwner } from '../../lib/offline-owner';
import { openChannelPanel, openSidePanel } from '../../lib/side-panel';
import { CreateTicketButton } from './CreateTicketButton';
import { autoResumeDetail, idleDeadlines, repairBadge, workDecisionKey, workSeverity, workStatus, type WorkStatus, type WorkTicket, type groupWork, type WorkItem } from './model';

const PAGE_SIZE = 20;

function OfflineText({ owner }: { owner: OfflineOwner }) {
  const label = offlineOwnerLabel(owner, useNow());
  return <span className="truncate" title={label}>{label}</span>;
}

function severityRowStyle(severity: TicketSeverity | undefined) {
  if (severity === 'error') {
    return 'relative bg-destructive/[0.045] hover:bg-destructive/[0.08] before:pointer-events-none before:absolute before:inset-y-1.5 before:left-0.5 before:w-[2.5px] before:rounded-full before:bg-destructive/80';
  }
  if (severity === 'warning') {
    return 'relative bg-warning/[0.045] hover:bg-warning/[0.08] before:pointer-events-none before:absolute before:inset-y-1.5 before:left-0.5 before:w-[2.5px] before:rounded-full before:bg-warning/80';
  }
  return undefined;
}

function severityTextStyle(severity: TicketSeverity | undefined) {
  if (severity === 'error') return 'text-destructive';
  if (severity === 'warning') return 'text-warning';
  return undefined;
}

export function WorkQueue({ work, tickets, channels = [], devices = NO_DEVICES, selected, generation, api = shell, onCollapse, emptyState, unreadTicketKeys, onReadTicket }: {
  work: ReturnType<typeof groupWork>; tickets: readonly WorkTicket[]; channels?: readonly ChannelRecord[]; devices?: Devices;
  selected?: string; generation: number; api?: WorkspaceBridge; onCollapse?: () => void; emptyState?: ReactNode;
  unreadTicketKeys?: ReadonlySet<string>; onReadTicket?: (ticketKey: string) => void;
}) {
  const compact = useShellLayout() === 'compact';
  const rowStyle = cn(
    'flex w-full min-w-0 items-center gap-2 text-left hover:bg-surface-container-low aria-[current=true]:bg-secondary-container aria-[current=true]:text-on-secondary-container',
    compact ? 'min-h-11 px-4 py-3' : 'rounded-lg px-2.5 py-2.5',
  );
  const textStyle = cn('flex min-w-0 flex-1 flex-col', compact ? 'gap-1.5' : 'gap-1');
  const titleStyle = cn(compact ? 'text-[15px]' : 'text-[13.5px]', 'truncate font-medium leading-snug');
  const projectsByChannel = new Map(channels.map(channel => [channel.id, channel.rootProject ?? null]));
  const decisions = work.attention.flatMap(item => 'decision' in item ? [item.decision] : []);
  const projects = [...new Set([
    ...tickets.flatMap(ticket => ticket.project ? [ticket.project] : []),
    ...decisions.flatMap(decision => projectsByChannel.get(decision.channelId) ?? []),
  ])].sort();
  const byKey = new Map(tickets.map(ticket => [ticket.key, ticket]));
  const now = useNowPast(idleDeadlines(tickets));
  const errorCount = work.attention.filter(item => item.severity === 'error').length;
  const warningCount = work.attention.filter(item => item.severity === 'warning').length;
  const attentionSummary = (errorCount > 0 || warningCount > 0) ? (
    <span className="flex shrink-0 items-center gap-2 text-[11px] font-medium tabular-nums">
      {errorCount > 0 && <span data-severity-count="error" className="inline-flex items-center gap-1 text-destructive">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-destructive" />{errorCount} 异常
      </span>}
      {warningCount > 0 && <span data-severity-count="warning" className="inline-flex items-center gap-1 text-warning">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />{warningCount} 提醒
      </span>}
    </span>
  ) : undefined;
  const create = <CreateTicketButton api={api} generation={generation} defaultType="task" projects={projects} />;
  return <div data-page="work" className={cn('flex h-full min-h-0 flex-col', !compact && 'bg-surface-shell')}>
    {compact ? <>
      <PageHeader><PageTitle>工作</PageTitle></PageHeader>
      {create}
    </> : <header className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border px-2">
      <h1 className="mr-auto truncate pl-2 text-sm font-semibold">工作</h1>
      {create}
      {onCollapse && <Button variant="ghost" size="icon-sm" aria-label="收起工作队列" title="收起工作队列" onClick={onCollapse}>
        <PanelLeftClose />
      </Button>}
    </header>}
    <PageContent flush aria-label="工作队列" className="bg-surface-shell">
      {emptyState && Object.values(work).every(group => !group.length) ? emptyState : <>
        {compact && !work.attention.length && !work.working.length && !work.queued.length &&
          <p className="px-4 py-8 text-center text-sm text-muted-foreground">现在没有需要处理的任务</p>}
        <div className={compact ? 'pb-20' : 'px-2'}>
          <WorkGroup title="需要关注" rows={work.attention} renderRow={renderAttention} extra={attentionSummary} />
          <WorkGroup title="工作中" rows={work.working} renderRow={ticket => renderTicket(ticket)} />
          <WorkGroup title="排队中" rows={work.queued} renderRow={ticket => renderTicket(ticket, 'queued')} />
          <WorkGroup title="最近完成" rows={work.completed} renderRow={ticket => renderTicket(ticket)} paged={false} />
        </div>
      </>}
    </PageContent>
  </div>;

  function renderAttention(item: WorkItem) {
    if ('ticket' in item) return renderTicket(item.ticket, item.stalled ? 'stalled' : 'attention', item.severity);
    if ('question' in item) return renderQuestion(item.question, item.severity);
    const { decision, severity } = item;
    const decisionKey = workDecisionKey(decision);
    return <li key={decisionKey} data-severity={severity}>
      <button type="button" data-severity={severity} className={cn(rowStyle, severityRowStyle(severity))}
        aria-current={selected === `work-decision:${generation}:${decisionKey}` || undefined}
        onClick={() => openSidePanel({ view: 'work-decision', decisionKey, generation })}>
        <WorkStatusIcon status={workStatus(decision, now)} />
        <span className={textStyle}>
          <span className={titleStyle} title={decision.card.prompt}>{decision.card.prompt}</span>
          <span className={cn(subtitleStyle, 'truncate')}>#{decision.channelName}</span>
        </span>
      </button>
    </li>;
  }

  /** The open question of a queued ticket. The ticket holds the answer options. */
  function renderQuestion(ticket: WorkTicket, severity: TicketSeverity) {
    const prompt = ('activeSessions' in ticket ? ticket.decision?.prompt : ticket.decisionCard?.card.prompt) || ticket.title;
    return <li key={`question:${ticket.key}`} data-severity={severity}>
      <button type="button" data-severity={severity} className={cn(rowStyle, severityRowStyle(severity))}
        onClick={() => openSidePanel({ view: 'ticket', ticketKey: ticket.key, generation })}>
        <WorkStatusIcon status="decision" />
        <span className={textStyle}>
          <span className={titleStyle} title={prompt}>{prompt}</span>
          <span className={cn(subtitleStyle, 'flex items-center gap-2')}>
            <span className={keyStyle}>{ticket.key}</span>
            <span className="truncate" title={ticket.title}>{ticket.title}</span>
          </span>
        </span>
      </button>
    </li>;
  }

  function renderTicket(ticket: WorkTicket, place?: 'stalled' | 'queued' | 'attention', attentionSeverity?: TicketSeverity) {
    const done = ticket.status === 'done';
    const env = ticket.env?.trim();
    const offline = offlineOwner(ticket, devices);
    const inLine = place === 'queued' && ticket.status === 'todo';
    const status = workStatus(ticket, now, Boolean(offline), byKey, inLine);
    const severity = attentionSeverity ?? (place === 'attention' || place === 'stalled' ? workSeverity(status) : undefined);
    const explanation = !done && describeTicket(ticket, status, Boolean(offline), severity);
    // A stalled ticket continues in the channel topic of its project Bot.
    const topic = place === 'stalled' ? ticket.run_state?.topic : undefined;
    const target = topic ? `thread:${generation}:${topic.channelId}:${topic.threadRootId}` : `ticket:${generation}:${ticket.key}`;
    const unread = !canPlanTicket(ticket.type) && Boolean(unreadTicketKeys?.has(ticket.key));
    return <li key={ticket.key} data-severity={severity}>
      <button type="button" data-severity={severity} data-unread={unread || undefined} className={cn(rowStyle, severityRowStyle(severity))}
        aria-current={selected === target || undefined}
        onClick={() => {
          if (unread) onReadTicket?.(ticket.key);
          if (topic) openChannelPanel({ view: 'thread', ...topic, generation });
          else openSidePanel({ view: 'ticket', ticketKey: ticket.key, generation });
        }}>
        <WorkStatusIcon status={status} />
        <span className={textStyle}>
          <span className={titleStyle} title={ticket.title}>{ticket.title}</span>
          <span className={cn(subtitleStyle, 'flex items-center gap-2')}>
            <span className={keyStyle}>{ticket.key}</span>
            {offline ? <OfflineText owner={offline} /> : env && <span className={cn('truncate', explanation ? 'max-w-1/2 shrink-[999]' : 'min-w-0')} title={env}>{env}</span>}
            {typeof explanation === 'string'
              ? <span className={cn('truncate', severityTextStyle(severity))} title={explanation}>{explanation}</span>
              : explanation}
          </span>
        </span>
        {unread && <span data-unread-dot="true" role="img" aria-label="有未读动态" className="ml-auto size-2 shrink-0 rounded-full bg-destructive" />}
      </button>
    </li>;
  }

  function describeTicket(ticket: WorkTicket, status: WorkStatus, offline: boolean, severity: TicketSeverity | undefined) {
    const summary = 'activeSessions' in ticket;
    const toneClass = severityTextStyle(severity);
    const blocked = ticket.status === 'blocked' && (summary ? ticket.blockedReason : ticket.blocked_reason || ticket.meta?.escalation?.summary);
    if (blocked) {
      const resumeHint = autoResumeDetail(ticket.auto_resume);
      const tooltip = resumeHint && !blocked.includes(resumeHint) ? `${blocked} · ${resumeHint}` : blocked;
      return <span className={cn('truncate', toneClass)} title={tooltip}>{blocked}</span>;
    }
    if (offline) return repairBadge(ticket);
    if (typeof status === 'object' && status.kind === 'disk_space') {
      return <WorkStatusText status={status} className={cn('shrink-0', toneClass ?? 'text-warning')} />;
    }
    // The leading status icon already communicates normal advancing and waiting states; omit duplicate labels so the device name is not squeezed.
    if (status === 'cooking' || status === 'reviewing' || status === 'merging' || (typeof status === 'object' && status.kind === 'paused')) {
      return undefined;
    }
    // The heading of the queue group already names unstarted queued items, and an offline device shows its last sync instead.
    if (ticket.status === 'todo' || status === 'working') return repairBadge(ticket);
    return <WorkStatusText status={status} className={cn('truncate', toneClass)} />;
  }
}

const subtitleStyle = 'min-w-0 text-xs text-muted-foreground';
const keyStyle = 'shrink-0 font-mono text-xs text-muted-foreground';

function WorkGroup<T>({ title, rows, renderRow, extra, paged = true }: {
  title: string; rows: readonly T[]; renderRow: (row: T) => ReactNode; extra?: ReactNode; paged?: boolean;
}) {
  const compact = useShellLayout() === 'compact';
  const [limit, setLimit] = useState(PAGE_SIZE);
  if (!rows.length) return null;
  const headingStyle = 'text-xs font-semibold text-muted-foreground';
  const insetStyle = compact ? 'px-4' : 'px-2.5';
  return <section aria-label={title} className="pt-4 first:pt-2">
    <div className={cn('flex items-center justify-between gap-2 pb-1.5', insetStyle)}>
      <h2 className={headingStyle}>{title}（{rows.length}）</h2>
      {extra}
    </div>
    <ul aria-label={title} className="space-y-0.5">{(paged ? rows.slice(0, limit) : rows).map(renderRow)}</ul>
    {paged && limit < rows.length && <button type="button" className={cn(headingStyle, insetStyle, 'w-full pt-1.5 text-left hover:text-foreground', compact && 'min-h-11')}
      onClick={() => setLimit(current => current + PAGE_SIZE)}>加载更多（剩余 {rows.length - limit} 条）</button>}
  </section>;
}

export function WorkEmpty({ queued, generation }: { queued: number; generation: number }) {
  return <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4 py-10 text-center text-sm">
    <p>现在没有需要处理的任务</p>
    {queued > 0 && <p className="text-xs text-muted-foreground">排队中 {queued}</p>}
    <CreateTicketButton api={shell} generation={generation} defaultType="task" projects={[]} label="新建单据" />
  </div>;
}
