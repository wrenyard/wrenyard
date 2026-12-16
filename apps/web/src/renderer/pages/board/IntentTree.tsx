import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { useMutation, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import { cn } from 'cn';
import { rootProjectOf } from '@wrenyard/protocol/channel';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { TicketTypeIcon } from '../../components/TicketTypeIcon';
import { useShellLayout } from '../../lib/layout';
import { openSidePanel, useSidePanelState } from '../../lib/side-panel';
import { IntentIconButton, IntentLock } from '../tickets/IntentLock';
import { IntentProgressBar } from '../tickets/IntentProgressBar';
import { WorkingAgents } from './WorkingAgents';
import type { useIntentTreeCollapse } from './intent-tree-collapse';
import { isArchived, pauseDetail, pauseLabel, storySyncLabels, type ProjectJump, type TicketLiveness } from './model';

const rowClass = 'relative flex min-w-0 items-start gap-2 rounded-lg transition-colors hover:bg-surface-container/60 data-[selected=true]:bg-secondary-container/80';
const toggleClass = 'inline-flex shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-surface-container hover:text-foreground';
const projectOrder = new Intl.Collator('en', { numeric: true });
const messageClass = 'wrap-anywhere px-4 py-3 text-sm';
type Node = WorkspaceResult<'ticket.tree'>['roots'][number];
const isIntent = (node: Node) => node.type === 'epic' || node.type === 'story';

function syncErrorSummary(error: Error): string {
  const line = error.message.trim().split(/[\r\n\u2028\u2029]/, 1)[0].trim();
  if (!line || error instanceof SyntaxError || /<[!?]|<\/?[a-z][\w:-]*[\s/>]/i.test(line)
    || /^(?:at\s|Traceback\b|Daemon HTTP \d{3}$)/.test(line)) {
    return '请稍后重试。';
  }
  return line.replace(/^(.{95}).{2,}$/u, '$1…');
}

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
export function IntentTree({ api, generation, tree, visibleKeys, filtering, includeArchived, projectsByKey, livenessByKey, collapse, actions, projectJump }: {
  api: WorkspaceBridge['ticket']; generation: number; tree: UseQueryResult<WorkspaceResult<'ticket.tree'>>;
  visibleKeys: Set<string>; filtering: boolean; includeArchived: boolean;
  projectsByKey: ReadonlyMap<string, string | null>;
  /** What runs for a ticket, or its offline device; the tree rolls both up into the Epic and Story above it. */
  livenessByKey: ReadonlyMap<string, TicketLiveness>;
  collapse: ReturnType<typeof useIntentTreeCollapse>; actions: (count: number) => ReactNode;
  projectJump?: ProjectJump;
}) {
  const cache = useQueryClient();
  const compact = useShellLayout() === 'compact';
  // Every row ends with three fixed columns, so progress, Sync and lock line up down the tree; a row without a
  // control keeps its column empty. The columns are 96, 28 and 28px with 4px between them. Where a finger does the
  // pointing, which is the compact layout or a touch screen, the buttons grow to 44px without gaps and the progress
  // column gives up the difference.
  const columnClass = compact
    ? { progress: 'w-20 pr-1', button: 'size-11', gap: 'gap-0' }
    : { progress: 'w-24 pr-2 [@media(hover:none)]:w-20 [@media(hover:none)]:pr-1', button: 'size-7 [@media(hover:none)]:size-11', gap: 'gap-1 [@media(hover:none)]:gap-0' };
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
  const [notice, setNotice] = useState('');
  // Show a short confirmation until the tree reflects the new round.
  const [sent, setSent] = useState<string>();
  const mutation = useMutation({
    mutationFn: (node: Node) => api.startSync({ key: node.key }),
    onSuccess: async (result, node) => {
      setSent(node.key);
      setNotice(`规划员已开始同步 ${node.key}（会话 ${result.sessionId}）`);
      await Promise.all([tree.refetch(), cache.invalidateQueries({ queryKey: ['workspace', generation, 'tickets'] })]);
    },
  });
  const running = mutation.error?.message.includes('规划员正在同步') || mutation.error?.message.includes('sync_running');
  // Keep matching intentions and their ancestor paths, including archived containers.
  const visibleIntents = new Set<string>();
  const subtreeLiveness = new Map<string, TicketLiveness>();
  const collapsedPath: string[] = [];
  function visit(node: Node): { match: boolean; containsTarget: boolean } & TicketLiveness {
    let containsTarget = node.key === storyTarget;
    const archived = !includeArchived && isIntent(node) && isArchived(node);
    let match = !archived && (!filtering || visibleKeys.has(node.key));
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
      if (subtree.match && (!archived || isIntent(child))) match = true;
      for (const agent of subtree.agents) agents.push(agent);
      offline ??= subtree.offline;
      pause ??= subtree.pause;
    }
    if (match && isIntent(node)) {
      visibleIntents.add(node.key);
      subtreeLiveness.set(node.key, { agents, offline, pause });
    }
    return { match, containsTarget, agents, offline, pause };
  }
  const groups = new Map<string, { roots: Node[]; count: number }>();
  for (const node of tree.data?.roots ?? []) {
    const previousCount = visibleIntents.size;
    const { containsTarget } = visit(node);
    if (!visibleIntents.has(node.key)) continue;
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
    // What the Sync button shows, most urgent first: its own dispatch in flight, a problem (a dispatch that was
    // refused, or a failed or overdue round), an open round, the last sync, a dispatch that just left, or nothing yet.
    const dispatching = mutation.isPending && mutation.variables?.key === node.key;
    const refused = !running && mutation.isError && mutation.variables?.key === node.key ? mutation.error : null;
    const problem = refused ?? node.syncIssue;
    const issue = node.syncIssue ?? 'failed';
    const syncState = dispatching ? 'dispatching' : problem ? issue : node.syncing ? 'syncing'
      : node.syncState === 'synced' ? 'synced' : sent === node.key ? 'sent' : 'idle';
    const syncTip = dispatching ? '正在启动规划员…'
      : problem ? `${storySyncLabels[issue]}，点击重新同步${refused ? `：${syncErrorSummary(refused)}` : ''}`
      : node.syncing ? '同步进行中'
      : syncState === 'synced' ? '已与实现同步，点击重新核查'
      : syncState === 'sent' ? '规划员已开始同步'
      : '交给规划员核查实现与描述的差距并安排任务';
    const selected = node.key === selectedKey ? true : undefined;
    const liveness = subtreeLiveness.get(node.key);
    const hasLiveness = Boolean(liveness && (liveness.agents.length > 0 || liveness.offline));
    function openTicket(event: MouseEvent<HTMLButtonElement>) {
      anchor.remember(event.currentTarget);
      openSidePanel({ view: 'ticket', ticketKey: node.key, generation });
    }
    // Below the wide breakpoint the key starts the second line under the title text.
    const keyLink = <button type="button" aria-label={`打开 ${node.key}`} title="在右侧打开单据详情"
      className={cn('inline-flex shrink-0 items-center rounded-md font-mono text-[11px] tabular-nums text-primary/75 underline-offset-4 hover:text-primary hover:underline focus-visible:text-primary focus-visible:underline',
        compact ? 'min-h-11 min-w-11 justify-start' : 'h-7')}
      onClick={openTicket}>{node.key}</button>;
    return <div ref={node.key === storyTarget ? jumpRow : undefined} data-intent-row="" data-selected={selected}
      data-highlighted={node.key === highlight?.storyKey || undefined} className={cn(
      rowClass, 'data-[highlighted=true]:bg-primary/10 data-[highlighted=true]:ring-1 data-[highlighted=true]:ring-primary/50',
      compact
        ? [depth === 0 ? 'mx-2 px-2' : 'ml-0 mr-2 pl-1 pr-2', 'pt-2 pb-0 active:bg-surface-container-low']
        : 'mx-2 px-2 py-1.5 @2xl/main:min-h-9 @2xl/main:items-center @2xl/main:py-1',
    )}>
      {leading}
      <div className={cn('flex min-w-0 flex-1 flex-wrap items-center gap-x-2 text-xs text-muted-foreground', !compact && '@2xl/main:flex-nowrap')}>
        <button type="button" aria-current={selected} title={node.title} onClick={openTicket}
          className={cn('flex w-full min-w-0 items-start gap-2 text-left [&>svg]:mt-0.5', node.type === 'epic' ? 'font-semibold' : 'font-normal',
            !compact && '@2xl/main:w-auto @2xl/main:items-center @2xl/main:[&>svg]:mt-0 @2xl/main:[&>span]:truncate')}>
          <TicketTypeIcon type={node.type} />
          <span className="min-w-0 break-words text-sm text-foreground">{node.title}</span>
        </button>
        <div className={cn('flex w-full min-w-0 flex-nowrap items-center gap-2 pl-5.5', !compact && '@2xl/main:contents @2xl/main:pl-0')}>
          {keyLink}
          {liveness?.pause && <span className="truncate" title={pauseDetail(liveness.pause)}>{pauseLabel}</span>}
          {hasLiveness && liveness && <div className={cn('flex min-w-0 shrink overflow-hidden', !compact && liveness.agents.length > 0 && '@2xl/main:shrink-0')}>
            <WorkingAgents {...liveness} compact={compact} />
          </div>}
          {node.status === 'cancelled' && node.cancelled_reason && <span className="min-w-0 max-w-64 truncate" title={node.cancelled_reason}>
            {node.cancelled_reason}
          </span>}
          <div className={cn('ml-auto flex shrink-0 items-center', columnClass.gap)}>
            {node.progress?.total
              ? <IntentProgressBar node={node} hint={false} fixedColumn className={cn(columnClass.progress, 'flex-nowrap justify-end gap-2')} />
              : <span aria-hidden="true" className={columnClass.progress} />}
            {node.status === 'cancelled'
              ? <span aria-hidden="true" className={columnClass.button} />
              : <IntentIconButton label={problem ? `${storySyncLabels[issue]}，重新同步 ${node.key}` : `同步 ${node.key}`} description={syncTip}
                data-sync-state={syncState} disabled={mutation.isPending} onClick={() => { setNotice(''); setSent(undefined); mutation.mutate(node); }}
                className={syncState === 'failed' || syncState === 'timed_out' ? 'text-destructive' : undefined}>
                <RefreshCw aria-hidden="true"
                  className={dispatching || (node.syncing && !problem) ? 'animate-spin' : undefined} />
                {syncState === 'synced' && <span aria-hidden="true" className="absolute top-1 right-1 size-1.5 rounded-full bg-success" />}
              </IntentIconButton>}
            {node.type === 'story'
              ? <IntentLock api={api} generation={generation} node={node} variant="tree" />
              : <span aria-hidden="true" className={columnClass.button} />}
          </div>
        </div>
      </div>
    </div>;
  }

  function renderNode(node: Node, depth: number): ReactNode {
    const shown = node.children.filter(child => visibleIntents.has(child.key));
    const expanded = shown.length > 0 && !(collapse.overrides[node.key] ?? collapse.collapsedByDefault);
    // Limit cumulative indentation so compact rows have space for their controls.
    const indent = !compact || depth < 3;
    const Chevron = expanded ? ChevronDown : ChevronRight;
    return <li key={node.key} className="min-w-0">
      {renderRow(node, depth, shown.length > 0
        ? <button type="button" aria-label={`${expanded ? '折叠' : '展开'} ${node.key}`} aria-expanded={expanded} onClick={() => collapse.toggleNode(node.key)}
          className={cn(toggleClass, compact ? '-mx-2.5 -my-2 size-11 pb-2' : '-mt-1 size-7 @2xl/main:mt-0')}><Chevron size={16} aria-hidden="true" /></button>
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
      <button type="button" aria-label={`${expanded ? '折叠' : '展开'} ${label} 项目`} aria-expanded={expanded}
        onClick={() => collapse.toggleNode(key, false)}
        className={cn('sticky top-0 z-10 flex w-full min-w-0 items-center gap-2 bg-surface-canvas px-4 text-left text-xs font-semibold text-muted-foreground hover:text-foreground', compact ? 'min-h-11' : 'h-8')}>
        <span className={cn('grid shrink-0 place-items-center', compact ? '-mx-2.5 size-11' : 'size-7')}><Chevron size={16} aria-hidden="true" /></span>
        <span className="truncate">{label}</span><span className="shrink-0 font-normal tabular-nums text-muted-foreground/70">{group.count}</span>
      </button>
      {expanded && (group.roots.length
        ? <ul aria-label={`${label} 项目意图`} className="min-w-0">{group.roots.map(node => renderNode(node, 0))}</ul>
        : <p className={cn(messageClass, 'text-muted-foreground')}>没有匹配的意图</p>)}
    </li>;
  }

  const toolbar = actions(visibleIntents.size);
  if (!tree.data) return <>{toolbar}<p role="status" className={messageClass}>{tree.error?.message ?? '正在加载意图树…'}</p></>;
  const orderedGroups = [...groups].sort(([a], [b]) => a && b ? projectOrder.compare(a, b) : Number(!a) - Number(!b));
  return <>{toolbar}
    {notice && <p role="status" className={messageClass}>{notice}</p>}
    {running ? <p role="status" className={messageClass}>规划员正在同步</p> : mutation.error ? <p role="alert" className="mx-4 my-2 h-8 w-fit max-w-[min(32rem,calc(100%-2rem))] truncate rounded-md border border-border bg-surface-container-low px-2.5 text-xs leading-7 text-foreground">
      同步失败：{syncErrorSummary(mutation.error)}
    </p> : tree.error && <p role="alert" className={cn(messageClass, 'text-destructive')}>{tree.error.message}</p>}
    <ul ref={anchor.tree} aria-label="意图树" className="py-2">{orderedGroups.map(renderGroup)}</ul>
    {!orderedGroups.length && <p className={cn(messageClass, 'text-muted-foreground')}>没有匹配的意图</p>}
  </>;
}
