import { useState, type ReactNode } from 'react';
import { PanelLeftClose } from 'lucide-react';
import { cn } from 'cn';
import type { ChannelRecord } from '@wrenyard/protocol/channel';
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
import { idleDeadlines, pauseDetail, repairBadge, workDecisionKey, workStatus, type WorkTicket, type groupWork, type WorkItem } from './model';

const PAGE_SIZE = 20;

function OfflineText({ owner }: { owner: OfflineOwner }) {
  const label = offlineOwnerLabel(owner, useNow());
  return <span className="truncate" title={label}>{label}</span>;
}

export function WorkQueue({ work, tickets, channels = [], devices = NO_DEVICES, selected, generation, api = shell, onCollapse, emptyState }: {
  work: ReturnType<typeof groupWork>; tickets: readonly WorkTicket[]; channels?: readonly ChannelRecord[]; devices?: Devices;
  selected?: string; generation: number; api?: WorkspaceBridge; onCollapse?: () => void; emptyState?: ReactNode;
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
          <WorkGroup title="需要关注" rows={work.attention} renderRow={renderAttention} />
          <WorkGroup title="工作中" rows={work.working} renderRow={ticket => renderTicket(ticket)} />
          <WorkGroup title="排队中" rows={work.queued} renderRow={ticket => renderTicket(ticket, 'queued')} />
          <WorkGroup title="最近完成" rows={work.completed} renderRow={ticket => renderTicket(ticket)} paged={false} />
        </div>
      </>}
    </PageContent>
  </div>;

  function renderAttention(item: WorkItem) {
    if ('ticket' in item) return renderTicket(item.ticket, item.stalled && 'stalled');
    if ('question' in item) return renderQuestion(item.question);
    const { decision } = item;
    const decisionKey = workDecisionKey(decision);
    return <li key={decisionKey}>
      <button type="button" className={rowStyle} aria-current={selected === `work-decision:${generation}:${decisionKey}` || undefined}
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
  function renderQuestion(ticket: WorkTicket) {
    const prompt = ('activeSessions' in ticket ? ticket.decision?.prompt : ticket.decisionCard?.card.prompt) || ticket.title;
    return <li key={`question:${ticket.key}`}>
      <button type="button" className={rowStyle} onClick={() => openSidePanel({ view: 'ticket', ticketKey: ticket.key, generation })}>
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

  function renderTicket(ticket: WorkTicket, place?: 'stalled' | 'queued') {
    const done = ticket.status === 'done';
    const env = ticket.env?.trim();
    const offline = offlineOwner(ticket, devices);
    const status = workStatus(ticket, now, Boolean(offline), byKey, place === 'queued');
    const explanation = !done && describeTicket(ticket, status, Boolean(offline));
    // A stalled ticket continues in the channel topic of its project Bot.
    const topic = place === 'stalled' ? ticket.run_state?.topic : undefined;
    const target = topic ? `thread:${generation}:${topic.channelId}:${topic.threadRootId}` : `ticket:${generation}:${ticket.key}`;
    return <li key={ticket.key}>
      <button type="button" className={rowStyle} aria-current={selected === target || undefined}
        onClick={() => topic ? openChannelPanel({ view: 'thread', ...topic, generation })
          : openSidePanel({ view: 'ticket', ticketKey: ticket.key, generation })}>
        <WorkStatusIcon status={status} />
        <span className={textStyle}>
          <span className={titleStyle} title={ticket.title}>{ticket.title}</span>
          <span className={cn(subtitleStyle, 'flex items-center gap-2')}>
            <span className={keyStyle}>{ticket.key}</span>
            {offline ? <OfflineText owner={offline} /> : env && <span className="max-w-1/2 shrink-[999] truncate" title={env}>{env}</span>}
            {typeof explanation === 'string' ? <span className="truncate" title={explanation}>{explanation}</span> : explanation}
          </span>
        </span>
      </button>
    </li>;
  }

  function describeTicket(ticket: WorkTicket, status: ReturnType<typeof workStatus>, offline: boolean) {
    const summary = 'activeSessions' in ticket;
    const blocked = ticket.status === 'blocked' && (summary ? ticket.blockedReason : ticket.blocked_reason || ticket.meta?.escalation?.summary);
    if (blocked) return blocked;
    if (offline) return repairBadge(ticket);
    if (typeof status === 'object' && status.kind === 'waiting_disk') {
      return <WorkStatusText status={status} className="shrink-0" />;
    }
    // The heading of the queue group already names these, and an offline device shows its last sync instead.
    if (ticket.status === 'todo' || status === 'working') return repairBadge(ticket);
    return <WorkStatusText status={status} className="truncate" title={ticket.upstream_paused && pauseDetail(ticket.upstream_paused)} />;
  }
}

const subtitleStyle = 'min-w-0 text-xs text-muted-foreground';
const keyStyle = 'shrink-0 font-mono text-xs text-muted-foreground';

function WorkGroup<T>({ title, rows, renderRow, paged = true }: {
  title: string; rows: readonly T[]; renderRow: (row: T) => ReactNode; paged?: boolean;
}) {
  const compact = useShellLayout() === 'compact';
  const [limit, setLimit] = useState(PAGE_SIZE);
  if (!rows.length) return null;
  const headingStyle = cn('pb-1.5 text-xs font-semibold text-muted-foreground', compact ? 'px-4' : 'px-2.5');
  return <section aria-label={title} className="pt-4 first:pt-2">
    <h2 className={headingStyle}>{title}（{rows.length}）</h2>
    <ul aria-label={title} className="space-y-0.5">{(paged ? rows.slice(0, limit) : rows).map(renderRow)}</ul>
    {paged && limit < rows.length && <button type="button" className={cn(headingStyle, 'w-full pt-1.5 text-left hover:text-foreground', compact && 'min-h-11')}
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
