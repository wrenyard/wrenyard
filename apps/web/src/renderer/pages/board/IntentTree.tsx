import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { UseQueryResult } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Inbox, Loader2, Play } from 'lucide-react';
import { cn } from 'cn';
import { rootProjectOf } from '@wrenyard/protocol/channel';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { TicketTypeIcon } from '../../components/TicketTypeIcon';
import { WorkStatusIcon, WorkStatusText } from '../../components/WorkStatusIcon';
import { useNowPast } from '../../hooks/use-now';
import { useShellLayout } from '../../lib/layout';
import { openSidePanel, useSidePanelState } from '../../lib/side-panel';
import { usePlanningMutation } from '../tickets/planning-queries';
import { CreateTicketShortcut } from './CreateTicketButton';
import { IntentProgressRing } from './IntentProgressRing';
import { ProjectGroupIcon, formatProjectGroupTitle } from './ProjectGroupIcon';
import type { useIntentTreeCollapse } from './intent-tree-collapse';
import { columnLabels, diskWaitDetail, idleDeadlines, intentWorkItems, isArchived, pauseDetail, pauseReasonLabel, workSeverity, workStatus, type ProjectJump, type TicketLiveness, type WorkTicket } from './model';

const rowClass = 'relative isolate flex min-w-0 rounded-lg transition-colors hover:bg-surface-container/60 data-[selected=true]:bg-secondary-container/80';
const iconSlotClass = 'inline-flex size-5 shrink-0 items-center justify-center';
const toggleClass = 'inline-flex shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-surface-container hover:text-foreground';
const projectOrder = new Intl.Collator('en', { numeric: true });
const messageClass = 'wrap-anywhere px-4 py-3 text-sm';
type Node = WorkspaceResult<'ticket.tree'>['roots'][number];
const isIntent = (node: Node) => node.type === 'epic' || node.type === 'story';

function useIntentAnchor(open: boolean, ready: boolean) {
  const tree = useRef<HTMLUListElement>(null);
  const anchor = useRef<{ button: HTMLButtonElement; row: HTMLElement; offset: number; width: number; scroll: number }>(null);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    const scroller = tree.current?.closest<HTMLElement>('[data-page-scroller]');
    if (!scroller) return;
    const offset = (row: HTMLElement) => row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    function rememberScroll() {
      const current = anchor.current;
      if (current && scroller && current.width === scroller.clientWidth && current.scroll !== scroller.scrollTop) {
        current.offset = offset(current.row);
        current.scroll = scroller.scrollTop;
      }
    }
    const observer = new scroller.ownerDocument.defaultView!.ResizeObserver(() => {
      const current = anchor.current;
      if (!current?.row.isConnected || current.width === scroller.clientWidth) return;
      current.width = scroller.clientWidth;
      const scale = scroller.getBoundingClientRect().width / scroller.offsetWidth || 1;
      scroller.scrollTop += (offset(current.row) - current.offset) / scale;
      current.scroll = scroller.scrollTop;
    });
    observer.observe(scroller);
    scroller.addEventListener('scroll', rememberScroll);
    return () => { observer.disconnect(); scroller.removeEventListener('scroll', rememberScroll); };
  }, [ready]);
  useLayoutEffect(() => {
    if (wasOpen.current && !open) anchor.current?.button.focus({ preventScroll: true });
    wasOpen.current = open;
  }, [open]);
  function remember(button: HTMLButtonElement) {
    const scroller = button.closest<HTMLElement>('[data-page-scroller]');
    const row = button.closest<HTMLElement>('[data-intent-row]');
    if (scroller && row) anchor.current = { button, row, width: scroller.clientWidth, scroll: scroller.scrollTop,
      offset: row.getBoundingClientRect().top - scroller.getBoundingClientRect().top };
  }
  return { tree, remember };
}

type Notices = Pick<TicketLiveness, 'offline' | 'pause'>;
const previewLimit = 8;

function hasBlockedTreeChild(node: Node): boolean {
  for (const child of node.children) {
    if (isIntent(child)) {
      if (child.status !== 'cancelled' && hasBlockedTreeChild(child)) return true;
    } else if (child.status === 'blocked') {
      return true;
    }
  }
  return false;
}

function StartStoryButton({ api, generation, ticketKey }: {
  api: WorkspaceBridge['ticket']; generation: number; ticketKey: string;
}) {
  const start = usePlanningMutation(generation, () => api.start({ key: ticketKey }));
  return <button
    type="button"
    data-start-button=""
    aria-label={`开工 ${ticketKey}`}
    disabled={start.isPending}
    onClick={event => {
      event.stopPropagation();
      if (!start.isPending) start.mutate(undefined);
    }}
    className={cn(
      'h-6 shrink-0 items-center gap-1 rounded-md border border-border/80 bg-surface-canvas px-2 text-xs font-medium text-foreground shadow-2xs transition-colors hover:border-foreground/30 hover:bg-surface-container focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 disabled:opacity-60',
      start.isPending ? 'inline-flex' : 'hidden group-hover/row:inline-flex group-focus-within/row:inline-flex',
    )}
  >
    {start.isPending
      ? <Loader2 className="size-3 animate-spin" aria-hidden="true" />
      : <Play className="size-3 fill-current" aria-hidden="true" />}
    <span>{start.isPending ? '开工中…' : '开工'}</span>
  </button>;
}

function IntentWorkPreview({ items, ticketsByKey, livenessByKey, generation }: {
  items: readonly WorkTicket[]; ticketsByKey: ReadonlyMap<string, WorkTicket>; livenessByKey: ReadonlyMap<string, Notices>; generation: number;
}) {
  const now = useNowPast(idleDeadlines(items));
  return <div className="space-y-0.5">
    {items.slice(0, previewLimit).map(ticket => {
      const offline = !!livenessByKey.get(ticket.key)?.offline;
      const status = workStatus(ticket, now, offline, ticketsByKey);
      const severity = workSeverity(status);
      const tone = severity === 'error' ? 'text-destructive' : severity === 'warning' ? 'text-warning' : 'text-muted-foreground';
      const detail = !offline && typeof status === 'object' && status.kind === 'disk_space' ? diskWaitDetail(status.detail) : undefined;
      if (detail) {
        return <button key={ticket.key} type="button"
          className="flex w-full flex-col gap-0.5 rounded-md px-1 py-1 text-left hover:bg-surface-container focus-visible:bg-surface-container"
          onClick={() => openSidePanel({ view: 'ticket', ticketKey: ticket.key, generation })}>
          <span className="flex w-full items-center gap-2">
            <WorkStatusIcon status={status} />
            <span className="shrink-0 font-mono text-muted-foreground">{ticket.key}</span>
            <span className="min-w-0 flex-1 truncate" title={ticket.title}>{ticket.title}</span>
            <WorkStatusText status={status} className={cn('shrink-0', tone)} />
          </span>
          <span className="pl-7 text-[11px] tabular-nums text-muted-foreground">{detail}</span>
        </button>;
      }
      return <button key={ticket.key} type="button"
        className="flex w-full items-center gap-2 rounded-md px-1 py-1 text-left hover:bg-surface-container focus-visible:bg-surface-container"
        onClick={() => openSidePanel({ view: 'ticket', ticketKey: ticket.key, generation })}>
        <WorkStatusIcon status={status} />
        <span className="shrink-0 font-mono text-muted-foreground">{ticket.key}</span>
        <span className="min-w-0 flex-1 truncate" title={ticket.title}>{ticket.title}</span>
        {offline ? <span className="shrink-0 text-muted-foreground">{columnLabels[ticket.status]}</span>
          : <WorkStatusText status={status} className={cn('shrink-0', tone)} />}
      </button>;
    })}
    {items.length > previewLimit && <p className="text-muted-foreground">另有 {items.length - previewLimit} 项</p>}
  </div>;
}

export function IntentTree({ api, generation, tree, ticketsByKey, includeArchived, livenessByKey, collapse, actions, projectJump, registered, onboarding }: {
  registered: readonly string[]; onboarding?: ReactNode;
  api: WorkspaceBridge; generation: number; tree: UseQueryResult<WorkspaceResult<'ticket.tree'>>;
  ticketsByKey: ReadonlyMap<string, WorkTicket>;
  includeArchived: boolean;
  livenessByKey: ReadonlyMap<string, Notices>;
  collapse: ReturnType<typeof useIntentTreeCollapse>; actions: (count: number, expanded: boolean) => ReactNode;
  projectJump?: ProjectJump;
}) {
  const compact = useShellLayout() === 'compact';
  const allTickets = [...ticketsByKey.values()];
  const bugs = tree.data?.bugs ?? [];
  const panel = useSidePanelState();
  const root = panel.stack[0]?.target;
  const selectedKey = root?.view === 'ticket' && root.generation === generation ? root.ticketKey : undefined;
  const anchor = useIntentAnchor(panel.stack.length > 0, Boolean(tree.data));
  const jumpGroup = useRef<HTMLLIElement>(null);
  const jumpRow = useRef<HTMLDivElement>(null);
  const completedJump = useRef<ProjectJump>(undefined);
  const groupTarget = projectJump && 'group' in projectJump ? projectJump.group : undefined;
  const storyTarget = projectJump && 'storyKey' in projectJump ? projectJump.storyKey : undefined;
  const [highlight, setHighlight] = useState<{ storyKey: string }>();
  useEffect(() => {
    if (!highlight) return;
    const timer = setTimeout(() => setHighlight(undefined), 1800);
    return () => clearTimeout(timer);
  }, [highlight]);
  // Keep archived containers when they lead to a visible intent.
  const visibleIntents = new Set<string>();
  const subtreeLiveness = new Map<string, Notices>();
  const collapsedPath: string[] = [];
  function visit(node: Node): { containsTarget: boolean; hasVisibleChild: boolean } & Notices {
    let containsTarget = node.key === storyTarget;
    let hasVisibleChild = false;
    const own = livenessByKey.get(node.key);
    let offline = own?.offline;
    let pause = own?.pause;
    for (const child of node.children) {
      const subtree = visit(child);
      if (subtree.containsTarget) {
        containsTarget = true;
        if (collapse.overrides[node.key] ?? collapse.collapsedByDefault) collapsedPath.push(node.key);
      }
      if (visibleIntents.has(child.key)) hasVisibleChild = true;
      offline ??= subtree.offline;
      pause ??= subtree.pause;
    }
    if (isIntent(node) && (includeArchived || !isArchived(node) || hasVisibleChild)) {
      visibleIntents.add(node.key);
      subtreeLiveness.set(node.key, { offline, pause });
    }
    return { containsTarget, hasVisibleChild, offline, pause };
  }
  const groups = new Map<string, { roots: Node[]; noEpic: Node[]; count: number }>();
  let anyExpanded = false;
  for (const node of tree.data?.roots ?? []) {
    const previousCount = visibleIntents.size;
    const { containsTarget, hasVisibleChild } = visit(node);
    if (!visibleIntents.has(node.key)) continue;
    // Project headings stay open on both actions. An expanded branch must have an expanded root.
    if (hasVisibleChild && !(collapse.overrides[node.key] ?? collapse.collapsedByDefault)) anyExpanded = true;
    const project = rootProjectOf(ticketsByKey.get(node.key)?.project) ?? '';
    let group = groups.get(project);
    if (!group) {
      group = { roots: [], noEpic: [], count: 0 };
      groups.set(project, group);
    }
    if (node.type === 'story') group.noEpic.push(node);
    else group.roots.push(node);
    group.count += visibleIntents.size - previousCount;
    if (containsTarget && collapse.overrides[`project:${project}`]) collapsedPath.push(`project:${project}`);
  }
  for (const [project, group] of groups) {
    const key = `no-epic:${project}`;
    const expanded = !(collapse.overrides[key] ?? collapse.collapsedByDefault);
    if (group.noEpic.length && expanded) anyExpanded = true;
    if (storyTarget && group.noEpic.some(node => containsIntent(node, storyTarget)) && !expanded) collapsedPath.push(key);
  }
  if (groupTarget !== undefined) {
    if (!groups.has(groupTarget)) groups.set(groupTarget, { roots: [], noEpic: [], count: 0 });
    if (collapse.overrides[`project:${groupTarget}`]) collapsedPath.push(`project:${groupTarget}`);
  }
  useLayoutEffect(() => {
    if (!projectJump || completedJump.current === projectJump || tree.isPlaceholderData) return;
    if (!anchor.tree.current || anchor.tree.current.closest('[hidden], [inert]')) return;
    if (collapsedPath.length) {
      collapse.expandPath(collapsedPath);
      return;
    }
    if ('storyKey' in projectJump) {
      if (!jumpRow.current) return;
      jumpRow.current.scrollIntoView({ block: 'center' });
      setHighlight(projectJump);
    } else {
      if (!jumpGroup.current) return;
      jumpGroup.current.scrollIntoView({ block: 'start' });
    }
    completedJump.current = projectJump;
  });

  function renderRow(node: Node, depth: number, leading?: ReactNode) {
    const selected = node.key === selectedKey ? true : undefined;
    const liveness = subtreeLiveness.get(node.key);
    const workItems = intentWorkItems(node.key, allTickets, bugs);
    const hasBlocked = workItems.some(ticket => ticket.status === 'blocked')
      || hasBlockedTreeChild(node)
      || bugs.some(bug => bug.status === 'blocked' && bug.affects.includes(node.key));
    function openTicket(event: MouseEvent<HTMLButtonElement>) {
      anchor.remember(event.currentTarget);
      openSidePanel({ view: 'ticket', ticketKey: node.key, generation });
    }
    const title = <button type="button" aria-current={selected} title={node.title} onClick={openTicket}
      className={cn('flex min-w-0 gap-2 text-left', node.type === 'epic' ? 'font-semibold' : 'font-normal', compact
        ? 'h-full flex-1 items-center text-muted-foreground after:absolute after:inset-0'
        : 'w-full items-start @2xl/main:w-auto @2xl/main:items-center')}>
      <span data-icon-slot="" className={iconSlotClass}><TicketTypeIcon type={node.type} /></span>
      <span className={cn('min-w-0 text-sm text-foreground', compact ? 'truncate' : 'break-words @2xl/main:truncate')}>{node.title}</span>
    </button>;
    const ring = <IntentProgressRing
      node={node}
      hasBlocked={hasBlocked}
      preview={workItems.length > 0
        ? <IntentWorkPreview items={workItems} ticketsByKey={ticketsByKey} livenessByKey={livenessByKey} generation={generation} />
        : undefined}
    />;
    return <div ref={node.key === storyTarget ? jumpRow : undefined} data-intent-row="" data-selected={selected}
      data-highlighted={node.key === highlight?.storyKey || undefined} className={cn(
      'group/row', rowClass, 'data-[highlighted=true]:bg-primary/10 data-[highlighted=true]:ring-1 data-[highlighted=true]:ring-primary/50',
      compact
        ? [depth === 0 ? 'pl-4' : 'pl-1', 'h-11 flex-nowrap items-center gap-2.5 pr-0 active:bg-surface-container-low']
        : 'ml-2 items-start gap-2 pl-2 pr-0.5 py-1.5 @2xl/main:min-h-9 @2xl/main:items-center @2xl/main:py-1',
    )}>
      {leading}
      {compact ? title : <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 text-xs text-muted-foreground @2xl/main:flex-nowrap">
        {title}
        <div className="flex w-full min-w-0 flex-nowrap items-center gap-2 pl-7 @2xl/main:contents @2xl/main:pl-0">
          <button type="button" aria-label={`打开 ${node.key}`} title="在右侧打开单据详情"
            className="inline-flex h-7 shrink-0 items-center rounded-md font-mono text-[11px] tabular-nums text-primary/75 underline-offset-4 hover:text-primary hover:underline focus-visible:text-primary focus-visible:underline"
            onClick={openTicket}>{node.key}</button>
          {node.type === 'story' && node.status === 'backlog' && <StartStoryButton api={api.ticket} generation={generation} ticketKey={node.key} />}
          {liveness?.pause && <span className="truncate" title={pauseDetail(liveness.pause)}>{pauseReasonLabel(liveness.pause)}</span>}
          {node.status === 'cancelled' && node.cancelled_reason && <span className="min-w-0 max-w-64 truncate" title={node.cancelled_reason}>
            {node.cancelled_reason}
          </span>}
        </div>
      </div>}
      <div data-intent-ring-column="" className="ml-auto flex shrink-0 items-center">
        {ring}
      </div>
    </div>;
  }

  function renderNode(node: Node, depth: number): ReactNode {
    const shown = node.children.filter(child => visibleIntents.has(child.key));
    const expanded = shown.length > 0 && !(collapse.overrides[node.key] ?? collapse.collapsedByDefault);
    // Cap compact indentation to preserve title width.
    const indent = !compact || depth < 3;
    const Chevron = expanded ? ChevronDown : ChevronRight;
    return <li key={node.key} className="min-w-0">
      {renderRow(node, depth, shown.length > 0
        ? <button type="button" aria-label={`${expanded ? '折叠' : '展开'} ${node.key}`} aria-expanded={expanded} onClick={() => collapse.toggleNode(node.key)}
          className={cn(toggleClass, compact ? 'relative z-1 -mx-2.5 size-11' : '-mt-1 size-7 @2xl/main:mt-0')}><Chevron size={16} aria-hidden="true" /></button>
        : <span aria-hidden="true" className={compact ? 'w-6 shrink-0' : 'min-w-7'} />)}
      {/* Guides run under the parent chevron (28px at root and +16px per compact level; 30px in regular). */}
      {expanded && <ul className={cn('min-w-0', indent && ['border-l border-border/60', compact ? [depth === 0 ? 'ml-[27px]' : 'ml-[15px]', 'pl-0'] : 'ml-[29px] @max-md/main:ml-3'])}>
        {shown.map(child => renderNode(child, depth + 1))}
      </ul>}
    </li>;
  }

  function containsIntent(node: Node, key: string): boolean {
    return node.key === key || node.children.some(child => containsIntent(child, key));
  }

  function renderNoEpicGroup(project: string, label: string, roots: Node[]) {
    const key = `no-epic:${project}`;
    const expanded = !(collapse.overrides[key] ?? collapse.collapsedByDefault);
    const Chevron = expanded ? ChevronDown : ChevronRight;
    return <li key={key} className="min-w-0">
      <div className={cn('group/no-epic', rowClass,
        compact
          ? 'h-11 flex-nowrap items-center gap-2.5 pl-4 pr-0'
          : 'ml-2 items-center gap-2 pl-2 pr-0.5 py-1.5 @2xl/main:min-h-9')}>
        {compact ? <>
          <button type="button" aria-label={`${expanded ? '折叠' : '展开'} ${label} 未分类`} aria-expanded={expanded}
            onClick={() => collapse.toggleNode(key)}
            className={cn(toggleClass, 'relative z-1 -mx-2.5 size-11')}><Chevron size={16} aria-hidden="true" /></button>
          <button type="button" aria-expanded={expanded}
            onClick={() => collapse.toggleNode(key)}
            className="flex h-full min-w-0 flex-1 items-center gap-2 text-left font-semibold text-foreground">
            <span data-icon-slot="" className={iconSlotClass}><Inbox size={14} className="shrink-0" aria-hidden="true" /></span>
            <span className="truncate text-sm text-foreground">未分类</span>
            <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground/70">{roots.length}</span>
          </button>
        </> : <button type="button" aria-label={`${expanded ? '折叠' : '展开'} ${label} 未分类`} aria-expanded={expanded}
          onClick={() => collapse.toggleNode(key)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left font-semibold text-foreground min-h-7">
          <span className="grid shrink-0 place-items-center size-7"><Chevron size={16} aria-hidden="true" /></span>
          <span data-icon-slot="" className={iconSlotClass}><Inbox size={14} className="shrink-0" aria-hidden="true" /></span>
          <span className="truncate text-sm text-foreground">未分类</span>
          <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground/70">{roots.length}</span>
        </button>}
        {!compact && <span className="shrink-0 [@media(hover:hover)]:opacity-0 group-hover/no-epic:opacity-100 group-focus-within/no-epic:opacity-100">
          <CreateTicketShortcut api={api} generation={generation} project={project} />
        </span>}
      </div>
      {expanded && <ul aria-label={`${label} 未分类`} className={cn('min-w-0 border-l border-border/60', compact ? ['ml-[27px]', 'pl-0'] : 'ml-[29px] @max-md/main:ml-3')}>{roots.map(node => renderNode(node, 1))}</ul>}
    </li>;
  }

  function renderGroup([project, group]: [string, { roots: Node[]; noEpic: Node[]; count: number }]) {
    const key = `project:${project}`;
    const label = project || '无项目';
    const displayTitle = formatProjectGroupTitle(project);
    const expanded = !(collapse.overrides[key] ?? false);
    const Chevron = expanded ? ChevronDown : ChevronRight;
    return <li key={key} ref={project === groupTarget ? jumpGroup : undefined} className="min-w-0 not-first:mt-3">
      <div data-project-header="" className="group/project sticky top-0 z-[1] flex items-center bg-surface-canvas">
        <button type="button" aria-label={`${expanded ? '折叠' : '展开'} ${label} 项目`} aria-expanded={expanded}
          onClick={() => collapse.toggleNode(key, false)}
          className={cn(
            'flex w-full min-w-0 items-center pl-4 pr-0.5 text-left text-xs font-semibold text-muted-foreground transition-colors hover:text-foreground',
            compact ? 'min-h-11 gap-2.5' : 'h-8 gap-2',
          )}>
          <span className={cn('grid shrink-0 place-items-center', compact ? '-mx-2.5 size-11' : 'size-7')}><Chevron size={16} aria-hidden="true" /></span>
          <span className="flex min-w-0 items-center gap-2">
            <ProjectGroupIcon project={project} />
            <span data-project-title="" title={displayTitle} className={cn('truncate text-foreground/85 group-hover/project:text-foreground', project && 'tracking-wider')}>{displayTitle}</span>
          </span>
          <span className="shrink-0 font-normal tabular-nums text-muted-foreground/70">{group.count}</span>
        </button>
        {!compact && <span className="mr-0.5 shrink-0 [@media(hover:hover)]:opacity-0 group-hover/project:opacity-100 group-focus-within/project:opacity-100">
          <CreateTicketShortcut api={api} generation={generation} project={project} />
        </span>}
      </div>
      {expanded && (group.roots.length || group.noEpic.length
        ? <ul aria-label={`${label} 项目意图`} className="min-w-0">
          {group.roots.map(node => renderNode(node, 0))}
          {group.noEpic.length > 0 && renderNoEpicGroup(project, label, group.noEpic)}
        </ul>
        : <p className={cn(messageClass, 'text-muted-foreground')}>没有匹配的意图</p>)}
    </li>;
  }

  const toolbar = actions(visibleIntents.size, anyExpanded);
  if (!tree.data) return <>{toolbar}<p role="status" className={messageClass}>{tree.error?.message ?? '正在加载项目页面…'}</p></>;
  const orderedGroups = [...groups].sort(([a], [b]) => a && b ? projectOrder.compare(a, b) : Number(!a) - Number(!b));
  return <>{toolbar}
    {tree.error && <p role="alert" className={cn(messageClass, 'text-destructive')}>{tree.error.message}</p>}
    {!visibleIntents.size && onboarding}
    <ul ref={anchor.tree} aria-label="项目页面" className={compact ? 'pt-2 pr-3.5 pb-20' : 'py-2 pr-3.5'}>{orderedGroups.map(renderGroup)}</ul>
    {!orderedGroups.length && !onboarding && <p className={cn(messageClass, 'text-muted-foreground')}>没有匹配的意图</p>}
  </>;
}
