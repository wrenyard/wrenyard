import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { UseQueryResult } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import { cn } from 'cn';
import { rootProjectOf } from '@wrenyard/protocol/channel';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { TicketTypeIcon } from '../../components/TicketTypeIcon';
import { useShellLayout } from '../../lib/layout';
import { openSidePanel, useSidePanelState } from '../../lib/side-panel';
import { IntentIconButton } from '../tickets/IntentControls';
import { useSyncDialog } from '../tickets/SyncDialog';
import { IntentProgressBar } from '../tickets/IntentProgressBar';
import { CreateTicketShortcut } from './CreateTicketButton';
import { WorkingAgents } from './WorkingAgents';
import type { useIntentTreeCollapse } from './intent-tree-collapse';
import { isArchived, pauseDetail, pauseLabel, storySyncLabels, type ProjectJump, type TicketLiveness } from './model';

const rowClass = 'relative flex min-w-0 rounded-lg transition-colors hover:bg-surface-container/60 data-[selected=true]:bg-secondary-container/80';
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

/**
 * Primary intent view: Epic roots with their Stories nested underneath. Tasks and subtasks
 * contribute to progress and are reached from the detail page.
 */
export function IntentTree({ api, generation, tree, includeArchived, projectsByKey, livenessByKey, collapse, actions, projectJump, registered, onboarding }: {
  registered: readonly string[]; onboarding?: ReactNode;
  api: WorkspaceBridge; generation: number; tree: UseQueryResult<WorkspaceResult<'ticket.tree'>>;
  includeArchived: boolean;
  projectsByKey: ReadonlyMap<string, string | null>;
  /** What runs for a ticket, or its offline device; the tree rolls both up into the Epic and Story above it. */
  livenessByKey: ReadonlyMap<string, TicketLiveness>;
  collapse: ReturnType<typeof useIntentTreeCollapse>; actions: (count: number, expanded: boolean) => ReactNode;
  projectJump?: ProjectJump;
}) {
  const sync = useSyncDialog(api, generation);
  const compact = useShellLayout() === 'compact';
  const columnClass = {
    progress: 'w-24 pr-2 [@media(hover:none)]:w-20 [@media(hover:none)]:pr-1',
    button: 'size-7 [@media(hover:none)]:size-11',
    gap: 'gap-1 [@media(hover:none)]:gap-0',
  };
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
  const { notice } = sync;
  // Keep archived containers when they lead to a visible intent.
  const visibleIntents = new Set<string>();
  const subtreeLiveness = new Map<string, TicketLiveness>();
  const collapsedPath: string[] = [];
  let showNotice = sync.pending;
  function visit(node: Node): { containsTarget: boolean; hasVisibleChild: boolean } & TicketLiveness {
    if (node.key === sync.key && node.syncing) showNotice = true;
    let containsTarget = node.key === storyTarget;
    let hasVisibleChild = false;
    const own = livenessByKey.get(node.key);
    const agents = [...(own?.agents ?? [])];
    let offline = own?.offline;
    let pause = own?.pause;
    for (const child of node.children) {
      const subtree = visit(child);
      if (subtree.containsTarget) {
        containsTarget = true;
        if (collapse.overrides[node.key] ?? collapse.collapsedByDefault) collapsedPath.push(node.key);
      }
      if (visibleIntents.has(child.key)) hasVisibleChild = true;
      for (const agent of subtree.agents) agents.push(agent);
      offline ??= subtree.offline;
      pause ??= subtree.pause;
    }
    if (isIntent(node) && (includeArchived || !isArchived(node) || hasVisibleChild)) {
      visibleIntents.add(node.key);
      subtreeLiveness.set(node.key, { agents, offline, pause });
    }
    return { containsTarget, hasVisibleChild, agents, offline, pause };
  }
  const groups = new Map<string, { roots: Node[]; count: number }>();
  let anyExpanded = false;
  for (const node of tree.data?.roots ?? []) {
    const previousCount = visibleIntents.size;
    const { containsTarget, hasVisibleChild } = visit(node);
    if (!visibleIntents.has(node.key)) continue;
    // Project headings stay open on both actions. An expanded branch must have an expanded root.
    if (hasVisibleChild && !(collapse.overrides[node.key] ?? collapse.collapsedByDefault)) anyExpanded = true;
    const project = rootProjectOf(projectsByKey.get(node.key)) ?? '';
    if (containsTarget && collapse.overrides[`project:${project}`]) collapsedPath.push(`project:${project}`);
    let group = groups.get(project);
    if (!group) {
      group = { roots: [], count: 0 };
      groups.set(project, group);
    }
    group.roots.push(node);
    group.count += visibleIntents.size - previousCount;
  }
  for (const name of registered) {
    const root = rootProjectOf(name);
    if (root && !groups.has(root)) groups.set(root, { roots: [], count: 0 });
  }
  if (groupTarget !== undefined) {
    if (!groups.has(groupTarget)) groups.set(groupTarget, { roots: [], count: 0 });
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
    // The mutation stays pending while the tree refreshes after dispatch.
    const pending = sync.pending && sync.key === node.key;
    const dispatching = pending && !notice;
    const refused = sync.key === node.key && sync.refused;
    const problem = refused || node.syncIssue;
    const issue = node.syncIssue ?? 'failed';
    const syncState = dispatching ? 'dispatching' : problem ? issue : node.syncing ? 'syncing'
      : pending ? 'sent' : 'idle';
    const syncTip = dispatching ? '正在启动规划员…'
      : problem ? `${storySyncLabels[issue]}，点击重新同步${refused ? `：${refused}` : ''}`
      : node.syncing ? '同步进行中'
      : syncState === 'sent' ? '规划员已开始同步'
      : '交给规划员核查实现与描述的差距并安排任务';
    const project = projectsByKey.get(node.key) ?? null;
    const selected = node.key === selectedKey ? true : undefined;
    const liveness = subtreeLiveness.get(node.key);
    const hasLiveness = Boolean(liveness && (liveness.agents.length > 0 || liveness.offline));
    function openTicket(event: MouseEvent<HTMLButtonElement>) {
      anchor.remember(event.currentTarget);
      openSidePanel({ view: 'ticket', ticketKey: node.key, generation });
    }
    const title = <button type="button" aria-current={selected} title={node.title} onClick={openTicket}
      className={cn('flex min-w-0 text-left', node.type === 'epic' ? 'font-semibold' : 'font-normal', compact
        ? 'h-full flex-1 items-center gap-1.5 text-muted-foreground after:absolute after:inset-0'
        : 'w-full items-start gap-2 [&>svg]:mt-0.5 @2xl/main:w-auto @2xl/main:items-center @2xl/main:[&>svg]:mt-0 @2xl/main:[&>span]:truncate')}>
      <TicketTypeIcon type={node.type} />
      <span className={cn('min-w-0 text-sm text-foreground', compact ? 'truncate' : 'break-words')}>{node.title}</span>
    </button>;
    return <div ref={node.key === storyTarget ? jumpRow : undefined} data-intent-row="" data-selected={selected}
      data-highlighted={node.key === highlight?.storyKey || undefined} className={cn(
      rowClass, 'data-[highlighted=true]:bg-primary/10 data-[highlighted=true]:ring-1 data-[highlighted=true]:ring-primary/50',
      compact
        ? [depth === 0 ? 'pl-4' : 'pl-1', 'h-11 flex-nowrap items-center gap-2.5 pr-3 active:bg-surface-container-low']
        : 'mx-2 items-start gap-2 px-2 py-1.5 @2xl/main:min-h-9 @2xl/main:items-center @2xl/main:py-1',
    )}>
      {leading}
      {compact ? title : <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 text-xs text-muted-foreground @2xl/main:flex-nowrap">
        {title}
        <div className="flex w-full min-w-0 flex-nowrap items-center gap-2 pl-5.5 @2xl/main:contents @2xl/main:pl-0">
          <button type="button" aria-label={`打开 ${node.key}`} title="在右侧打开单据详情"
            className="inline-flex h-7 shrink-0 items-center rounded-md font-mono text-[11px] tabular-nums text-primary/75 underline-offset-4 hover:text-primary hover:underline focus-visible:text-primary focus-visible:underline"
            onClick={openTicket}>{node.key}</button>
          {liveness?.pause && <span className="truncate" title={pauseDetail(liveness.pause)}>{pauseLabel}</span>}
          {hasLiveness && liveness && <div className={cn('flex min-w-0 shrink overflow-hidden', liveness.agents.length > 0 && '@2xl/main:shrink-0')}>
            <WorkingAgents {...liveness} />
          </div>}
          {node.status === 'cancelled' && node.cancelled_reason && <span className="min-w-0 max-w-64 truncate" title={node.cancelled_reason}>
            {node.cancelled_reason}
          </span>}
          <div className={cn('ml-auto flex shrink-0 items-center', columnClass.gap)}>
            {node.progress?.total
              ? <IntentProgressBar node={node} hint={false} fixedColumn className={cn(columnClass.progress, 'flex-nowrap justify-end gap-2')} />
              : <span aria-hidden="true" className={columnClass.progress} />}
            {node.status === 'cancelled' ? <>
              <span aria-hidden="true" className={columnClass.button} />
              <span aria-hidden="true" className={columnClass.button} />
            </> : <>
              <IntentIconButton label={problem ? `${storySyncLabels[issue]}，重新同步 ${node.key}` : `同步 ${node.key}`} description={syncTip}
                data-sync-state={syncState} disabled={sync.pending} onClick={() => sync.open({ key: node.key, title: node.title, project })}
                className={syncState === 'failed' || syncState === 'timed_out' ? 'text-destructive' : undefined}>
                <RefreshCw aria-hidden="true"
                  className={dispatching || (node.syncing && !problem) ? 'animate-spin' : undefined} />
              </IntentIconButton>
              <CreateTicketShortcut api={api} generation={generation} parent={node} project={project} />
            </>}
          </div>
        </div>
      </div>}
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

  function renderGroup([project, group]: [string, { roots: Node[]; count: number }]) {
    const key = `project:${project}`;
    const label = project || '无项目';
    const expanded = !(collapse.overrides[key] ?? false);
    const Chevron = expanded ? ChevronDown : ChevronRight;
    return <li key={key} ref={project === groupTarget ? jumpGroup : undefined} className="min-w-0 not-first:mt-3">
      <div className="group/project sticky top-0 z-10 flex items-center bg-surface-canvas">
        <button type="button" aria-label={`${expanded ? '折叠' : '展开'} ${label} 项目`} aria-expanded={expanded}
          onClick={() => collapse.toggleNode(key, false)}
          className={cn('flex w-full min-w-0 items-center gap-2 px-4 text-left text-xs font-semibold text-muted-foreground hover:text-foreground', compact ? 'min-h-11' : 'h-8')}>
          <span className={cn('grid shrink-0 place-items-center', compact ? '-mx-2.5 size-11' : 'size-7')}><Chevron size={16} aria-hidden="true" /></span>
          <span className="truncate">{label}</span><span className="shrink-0 font-normal tabular-nums text-muted-foreground/70">{group.count}</span>
        </button>
        {!compact && <span className="mr-4 shrink-0 [@media(hover:hover)]:opacity-0 group-hover/project:opacity-100 group-focus-within/project:opacity-100">
          <CreateTicketShortcut api={api} generation={generation} project={project} />
        </span>}
      </div>
      {expanded && (group.roots.length
        ? <ul aria-label={`${label} 项目意图`} className="min-w-0">{group.roots.map(node => renderNode(node, 0))}</ul>
        : <p className={cn(messageClass, 'text-muted-foreground')}>没有匹配的意图</p>)}
    </li>;
  }

  const toolbar = actions(visibleIntents.size, anyExpanded);
  if (!tree.data) return <>{toolbar}<p role="status" className={messageClass}>{tree.error?.message ?? '正在加载项目页面…'}</p></>;
  const orderedGroups = [...groups].sort(([a], [b]) => a && b ? projectOrder.compare(a, b) : Number(!a) - Number(!b));
  return <>{toolbar}
    {showNotice && notice && <p role="status" className={messageClass}>{notice}</p>}
    {sync.dialog}
    {sync.feedback || (tree.error && <p role="alert" className={cn(messageClass, 'text-destructive')}>{tree.error.message}</p>)}
    {!visibleIntents.size && onboarding}
    <ul ref={anchor.tree} aria-label="项目页面" className={compact ? 'pt-2 pb-20' : 'py-2'}>{orderedGroups.map(renderGroup)}</ul>
    {!orderedGroups.length && !onboarding && <p className={cn(messageClass, 'text-muted-foreground')}>没有匹配的意图</p>}
  </>;
}
