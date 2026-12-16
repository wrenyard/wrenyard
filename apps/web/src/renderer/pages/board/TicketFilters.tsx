import { useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Search, SlidersHorizontal, X } from 'lucide-react';
import { cn } from 'cn';
import { ColumnActions } from '../../components/page';
import { Button } from '../../components/ui/button';
import { NativeSelect } from '../../components/ui/native-select';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { useShellLayout } from '../../lib/layout';
import { storySyncLabels, type BoardTicket } from './model';

export const ticketField = 'h-8 min-w-0 rounded-md border border-border/80 bg-surface-canvas px-2 text-[13px] text-foreground';
export const columnHeaderPill = 'h-7 rounded-md';
const hoverPill = 'hover:bg-[color-mix(in_oklch,var(--sidebar),var(--sidebar-foreground)_8%)]';
const activePill = 'bg-secondary-container text-on-secondary-container hover:bg-[color-mix(in_oklch,var(--secondary-container),var(--on-secondary-container)_8%)]';

type FilterTicket = Pick<BoardTicket, 'key' | 'title' | 'project' | 'type' | 'labels' | 'syncState'>;

export function useTicketFilters(tickets: readonly FilterTicket[]) {
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState('all');
  const [status, setStatus] = useState('all');
  const projects = [...new Set(tickets.flatMap(ticket => ticket.project == null ? [] : [ticket.project]))].sort();
  // Prefix project IDs so projects named "all" or "none" remain selectable.
  const selection = selected.startsWith('project:') && !projects.includes(selected.slice(8)) ? 'all' : selected;
  const project = selection === 'all' ? undefined : selection === 'none' ? null : selection.slice(8);
  const term = search.trim().toLowerCase();
  const matchesProject = (ticket: FilterTicket) => project === undefined || ticket.project === project;
  const matchesStatus = (ticket: FilterTicket) => status === 'all' || (ticket.type === 'story' && (ticket.syncState ?? 'unsynced') === status);
  const matchesSearch = (ticket: FilterTicket) => !term || [ticket.key, ticket.title, ticket.project ?? '', ...(ticket.labels ?? [])]
    .some(value => value.toLowerCase().includes(term));
  const matches = tickets.filter(ticket => matchesProject(ticket) && matchesStatus(ticket) && matchesSearch(ticket));
  function reveal(key: string) {
    const ticket = tickets.find(item => item.key === key);
    if (!ticket || !matchesProject(ticket)) setSelected('all');
    if (!ticket || !matchesStatus(ticket)) setStatus('all');
    if (!ticket || !matchesSearch(ticket)) setSearch('');
  }
  return { search, setSearch, projects, selection, setSelected, status, setStatus, project, matches, reveal };
}

export function TicketFilterSelect({ className, ...props }: ComponentProps<'select'>) {
  const compact = useShellLayout() === 'compact';
  const active = props.value !== 'all';
  return <NativeSelect {...props} className={cn(compact ? ticketField : cn(columnHeaderPill, 'py-0 text-[13px]',
    active ? activePill : cn('text-muted-foreground', hoverPill)), className)}
    wrapperClassName={!compact && active ? 'text-on-secondary-container' : undefined} />;
}

export function IntentFilters({ includeArchived, onArchiveToggle }: {
  includeArchived: boolean; onArchiveToggle: () => void;
}) {
  const compact = useShellLayout() === 'compact';
  return <button type="button" aria-label="显示已归档" aria-pressed={includeArchived} onClick={onArchiveToggle}
    className={cn(compact ? ticketField : cn(columnHeaderPill, 'px-2 text-[13px]'), includeArchived ? activePill : cn('text-muted-foreground', hoverPill))}>
    显示已归档
  </button>;
}

type Filters = ReturnType<typeof useTicketFilters>;

function TicketSearch({ filters, compact, className }: { filters: Filters; compact: boolean; className?: string }) {
  const input = useRef<HTMLInputElement>(null);
  return <div className={cn('relative min-w-0', className)}>
    <Search size={14} className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
    <input ref={input} type="search" aria-label="搜索单据" placeholder="搜索单号、标题、标签…" value={filters.search}
      onChange={event => filters.setSearch(event.target.value)}
      className={compact ? cn(ticketField, 'w-full pl-7') : cn(columnHeaderPill,
        'w-full bg-surface-container/60 pl-7 text-[13px] hover:bg-surface-container focus:bg-surface-container focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ring [&::-webkit-search-cancel-button]:hidden',
        filters.search && 'pr-7')} />
    {!compact && filters.search && <Button variant="ghost" size="icon-sm" aria-label="清除搜索"
      className="absolute inset-y-0 right-0 border-0 text-muted-foreground" onClick={() => {
        filters.setSearch('');
        input.current?.focus();
      }}><X /></Button>}
  </div>;
}

export function TicketFilters({ filters, count, children, action, extraActive }: {
  filters: Filters; count: number; children: ReactNode; action?: ReactNode; extraActive?: boolean;
}) {
  const compact = useShellLayout() === 'compact';
  const selects = <>
    <TicketFilterSelect aria-label="项目" value={filters.selection}
      onChange={event => filters.setSelected(event.target.value)}>
      <option value="all">项目</option><option value="none">无项目</option>
      {filters.projects.map(id => <option key={id} value={`project:${id}`}>{id}</option>)}
    </TicketFilterSelect>
    <TicketFilterSelect aria-label="同步状态" value={filters.status} onChange={event => filters.setStatus(event.target.value)}>
      <option value="all">同步状态</option>
      {Object.entries(storySyncLabels).map(([status, label]) => <option key={status} value={status}>{label}</option>)}
    </TicketFilterSelect>
    {children}
  </>;
  const active = filters.selection !== 'all' || filters.status !== 'all' || extraActive || Boolean(filters.search.trim());
  return <ColumnActions>{compact ? <TicketFilterActions active={active} action={action}>
    <TicketSearch filters={filters} compact />
    {selects}
    <span className={countStyle}>{count} 张单据</span>
  </TicketFilterActions> : <RegularTicketFilters filters={filters} count={count} selects={selects} action={action} active={active} />}</ColumnActions>;
}

export function TicketFilterActions({ active, action, children }: { active: boolean; action?: ReactNode; children: ReactNode }) {
  const compact = useShellLayout() === 'compact';
  const filters = <Popover>
    {compact ? <PopoverTrigger aria-label="筛选单据" className={cn('grid min-h-11 min-w-11 place-items-center rounded-md', active && activePill)}>
      <SlidersHorizontal size={19} />
    </PopoverTrigger> : <PopoverTrigger render={<Button variant={active ? 'secondary' : 'ghost'} size="icon-sm" aria-label="筛选单据" title="筛选单据"
      className={cn(columnHeaderPill, 'border-0', !active && 'text-muted-foreground')} />}><SlidersHorizontal /></PopoverTrigger>}
    <PopoverContent align={compact ? 'start' : 'end'} aria-label="筛选单据" className="max-w-[calc(100vw-2rem)]">
      <div className={cn('flex min-w-0 flex-col gap-2', compact && '[&_button]:min-h-11 [&_input]:min-h-11 [&_select]:min-h-11')}>
        {children}
      </div>
    </PopoverContent>
  </Popover>;
  return compact ? <div className="flex min-w-0 items-center justify-between gap-2">{filters}{action}</div> : <>{filters}{action}</>;
}

const countStyle = 'shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground';
// Keep natural widths measurable when controls leave the row. Fixed positioning
// keeps these elements out of both the flex layout and the page scroll area.
const outOfRow = 'invisible fixed top-0 left-0 w-max';

type FoldedTools = 'none' | 'count' | 'filters' | 'search';

function RegularTicketFilters({ filters, count, selects, action, active }: {
  filters: Filters; count: number; selects: ReactNode; action?: ReactNode; active: boolean;
}) {
  const [folded, setFolded] = useState<FoldedTools>('none');
  const row = useRef<HTMLDivElement>(null);
  const filterGroup = useRef<HTMLDivElement>(null);
  const createAction = useRef<HTMLDivElement>(null);
  const counter = useRef<HTMLSpanElement>(null);
  const hasAction = Boolean(action);

  useLayoutEffect(() => {
    const tools = row.current;
    const main = tools?.closest('[data-column-header]');
    const filterControls = filterGroup.current;
    const actionControl = createAction.current;
    const countText = counter.current;
    if (!main || !tools || !filterControls || !countText) return;

    const fitTools = () => {
      const mainWidth = main.getBoundingClientRect().width;
      const available = tools.getBoundingClientRect().width;
      if (!mainWidth || !available) return;
      // Include the fixed creation button, 6px gaps, and the 28px overflow trigger.
      const actionSpace = actionControl ? actionControl.getBoundingClientRect().width + 6 : 0;
      const filterSpace = filterControls.getBoundingClientRect().width + 6;
      const countSpace = countText.getBoundingClientRect().width + 6;
      const searchWidth = mainWidth >= 760 ? 176 : 160;
      const overflowSpace = 28 + actionSpace;
      const fullWidth = searchWidth + filterSpace + countSpace + actionSpace;
      const countFoldedWidth = searchWidth + filterSpace + overflowSpace + 6;

      let next: FoldedTools = 'search';
      if (mainWidth >= 760 && available >= fullWidth) next = 'none';
      else if (mainWidth >= 560 && available >= countFoldedWidth) next = 'count';
      else if (mainWidth >= 400 && available >= 64 + overflowSpace + 6) next = 'filters';
      setFolded(next);
    };

    fitTools();
    const observer = new ResizeObserver(fitTools);
    for (const element of [main, tools, filterControls, actionControl, countText]) {
      if (element) observer.observe(element);
    }
    return () => observer.disconnect();
  }, [hasAction]);

  const filtersFolded = folded === 'filters' || folded === 'search';
  return <div ref={row} className="flex w-full min-w-0 items-center justify-end gap-1.5 whitespace-nowrap">
    {folded !== 'search' && <TicketSearch filters={filters} compact={false}
      className="w-40 min-w-16 @min-[760px]/column-header:w-44" />}
    <div ref={filterGroup} inert={filtersFolded}
      className={cn('flex shrink-0 items-center gap-1.5 [&>[data-slot=native-select]]:max-w-24', filtersFolded && outOfRow)}>
      {selects}
    </div>
    {folded !== 'none' && <TicketFilterActions active={active}>
      {folded === 'search' && <TicketSearch filters={filters} compact={false} />}
      {filtersFolded && selects}
      <span className={countStyle}>{count} 张单据</span>
    </TicketFilterActions>}
    {hasAction && <div ref={createAction} className="flex shrink-0">{action}</div>}
    <span ref={counter} aria-hidden={folded !== 'none'} className={cn(countStyle, 'pl-2', folded !== 'none' && outOfRow)}>
      {count} 张单据
    </span>
  </div>;
}
