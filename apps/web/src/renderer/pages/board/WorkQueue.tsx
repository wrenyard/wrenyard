import { useState, type ReactNode } from 'react';
import { PanelLeftClose } from 'lucide-react';
import { cn } from 'cn';
import type { ChannelRecord } from '@wrenyard/protocol/channel';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { ColumnActions, PageContent, PageHeader, PageTitle } from '../../components/page';
import { Button } from '../../components/ui/button';
import { NativeSelect } from '../../components/ui/native-select';
import { WorkStatusIcon } from '../../components/WorkStatusIcon';
import { useNow } from '../../hooks/use-now';
import { shell } from '../../lib/desktop';
import { useShellLayout } from '../../lib/layout';
import { NO_DEVICES, offlineOwner, offlineOwnerLabel, type Devices, type OfflineOwner } from '../../lib/offline-owner';
import { openSidePanel } from '../../lib/side-panel';
import { CreateTicketButton } from './CreateTicketButton';
import { pauseDetail, pauseLabel, repairBadge, ticketTypeLabels, workDecisionKey, workStatus, type WorkTicket, type groupWork, type WorkItem } from './model';
import { TicketFilterActions, ticketField } from './TicketFilters';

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
  const [search, setSearch] = useState('');
  const [project, setProject] = useState('all');
  const [type, setType] = useState('all');
  const projectsByChannel = new Map(channels.map(channel => [channel.id, channel.rootProject ?? null]));
  const decisions = work.attention.flatMap(item => 'decision' in item ? [item.decision] : []);
  const projects = [...new Set([
    ...tickets.flatMap(ticket => ticket.project ? [ticket.project] : []),
    ...decisions.flatMap(decision => projectsByChannel.get(decision.channelId) ?? []),
  ])].sort();
  const selectedProject = project === 'all' ? undefined : project === 'none' ? null : project.slice(8);
  const term = search.trim().toLowerCase();
  const filtered = Boolean(term) || selectedProject !== undefined || type !== 'all';
  const matchesProject = (value: string | null) => selectedProject === undefined || value === selectedProject;
  const matchesTerm = (values: readonly (string | undefined)[]) => !term || values.some(value => value?.toLowerCase().includes(term));
  const matchesTicket = (ticket: WorkTicket) => matchesProject(ticket.project) && (type === 'all' || type === ticket.type) &&
    matchesTerm([ticket.key, ticket.title, ticket.project ?? undefined,
      'activeSessions' in ticket ? ticket.decision?.prompt : ticket.decisionCard?.card.prompt, ...ticket.labels]);
  const byKey = new Map(tickets.map(ticket => [ticket.key, ticket]));
  const rows = {
    attention: work.attention.filter(item => {
      if ('ticket' in item) return matchesTicket(item.ticket);
      const { decision } = item;
      return (type === 'all' || type === 'decision') && matchesProject(projectsByChannel.get(decision.channelId) ?? null) &&
        matchesTerm([decision.card.prompt, decision.card.summary, decision.channelName, decision.text]);
    }),
    working: work.working.filter(matchesTicket),
    queued: work.queued.filter(matchesTicket),
    completed: work.completed.filter(matchesTicket),
  };
  const actions = <TicketFilterActions active={filtered} action={
    <CreateTicketButton api={api} generation={generation} defaultType="task" project={selectedProject} projects={projects} />
  }>
    <div className="grid gap-2 [&_input]:min-h-11 [&_select]:min-h-11">
      <input type="search" aria-label="搜索单据" placeholder="关键词" value={search} onChange={event => setSearch(event.target.value)} className={ticketField} />
      <NativeSelect aria-label="项目" value={project} onChange={event => setProject(event.target.value)} className={ticketField}>
        <option value="all">全部项目</option><option value="none">无项目</option>
        {selectedProject && !projects.includes(selectedProject) && <option value={project}>{selectedProject}</option>}
        {projects.map(id => <option key={id} value={`project:${id}`}>{id}</option>)}
      </NativeSelect>
      <NativeSelect aria-label="类型" value={type} onChange={event => setType(event.target.value)} className={ticketField}>
        <option value="all">全部类型</option>
        {Object.entries(ticketTypeLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        <option value="decision">频道决策</option>
      </NativeSelect>
    </div>
  </TicketFilterActions>;
  return <div data-page="work" className={cn('flex h-full min-h-0 flex-col', !compact && 'bg-surface-shell')}>
    {compact ? <>
      <PageHeader tools><PageTitle>工作</PageTitle></PageHeader>
      <ColumnActions>{actions}</ColumnActions>
    </> : <header className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border px-2">
      <h1 className="mr-auto truncate pl-2 text-sm font-semibold">工作</h1>
      {actions}
      {onCollapse && <Button variant="ghost" size="icon-sm" aria-label="收起工作队列" title="收起工作队列" onClick={onCollapse}>
        <PanelLeftClose />
      </Button>}
    </header>}
    <PageContent flush aria-label="工作队列" className="bg-surface-shell">
      {emptyState && Object.values(work).every(group => !group.length) ? emptyState : <>
        {filtered && Object.values(rows).every(group => !group.length) &&
          <p className="px-4 py-8 text-center text-sm text-muted-foreground">没有匹配的单据</p>}
        {compact && !filtered && !rows.attention.length && !rows.working.length && !rows.queued.length &&
          <p className="px-4 py-8 text-center text-sm text-muted-foreground">现在没有需要处理的任务</p>}
        <div key={JSON.stringify([term, project, type])} className={cn(!compact && 'px-2')}>
          <WorkGroup title="需要关注" rows={rows.attention} renderRow={renderAttention} />
          <WorkGroup title="工作中" rows={rows.working} renderRow={renderTicket} />
          <WorkGroup title="排队中" rows={rows.queued} renderRow={renderTicket} />
          <WorkGroup title="最近完成" rows={rows.completed} renderRow={renderTicket} paged={false} />
        </div>
      </>}
    </PageContent>
  </div>;

  function renderAttention(item: WorkItem) {
    if ('ticket' in item) return renderTicket(item.ticket);
    const { decision } = item;
    const decisionKey = workDecisionKey(decision);
    return <li key={decisionKey}>
      <button type="button" className={rowStyle} aria-current={selected === `work-decision:${generation}:${decisionKey}` || undefined}
        onClick={() => openSidePanel({ view: 'work-decision', decisionKey, generation })}>
        <WorkStatusIcon status={workStatus(decision)} />
        <span className={textStyle}>
          <span className={titleStyle} title={decision.card.prompt}>{decision.card.prompt}</span>
          <span className={cn(subtitleStyle, 'truncate')}>#{decision.channelName}</span>
        </span>
      </button>
    </li>;
  }

  function renderTicket(ticket: WorkTicket) {
    const done = ticket.status === 'done';
    const env = ticket.env?.trim();
    const offline = offlineOwner(ticket, devices);
    const explanation = !done && describeTicket(ticket, Boolean(offline));
    return <li key={ticket.key}>
      <button type="button" className={rowStyle} aria-current={selected === `ticket:${generation}:${ticket.key}` || undefined}
        onClick={() => openSidePanel({ view: 'ticket', ticketKey: ticket.key, generation })}>
        <WorkStatusIcon status={workStatus(ticket, Boolean(offline), byKey)} />
        <span className={textStyle}>
          <span className={titleStyle} title={ticket.title}>{ticket.title}</span>
          <span className={cn(subtitleStyle, 'flex items-center gap-2')}>
            <span className={keyStyle}>{ticket.key}</span>
            {offline ? <OfflineText owner={offline} /> : env && <span className="max-w-1/2 truncate" title={env}>{env}</span>}
            {typeof explanation === 'string' ? <span className="truncate" title={explanation}>{explanation}</span> : explanation}
          </span>
        </span>
      </button>
    </li>;
  }

  function describeTicket(ticket: WorkTicket, offline: boolean) {
    const summary = 'activeSessions' in ticket;
    const blocked = ticket.status === 'blocked' && (summary ? ticket.blockedReason : ticket.blocked_reason || ticket.meta?.escalation?.summary);
    if (blocked) return blocked;
    if (!offline && ticket.upstream_paused) return <span className="truncate" title={pauseDetail(ticket.upstream_paused)}>{pauseLabel}</span>;
    return repairBadge(ticket);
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
    <CreateTicketButton api={shell} generation={generation} defaultType="task" projects={[]} labeled />
  </div>;
}
