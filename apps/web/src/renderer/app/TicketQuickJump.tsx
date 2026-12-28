import { useEffect, useMemo, useRef, useState, type Ref } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Bot, GitBranch, Hash, Moon, PanelLeft, Plus, Settings, Sun, type LucideIcon } from 'lucide-react';
import { rootProjectOf } from '@wrenyard/protocol/channel';
import { TicketTypeIcon } from '../components/TicketTypeIcon';
import { Command, CommandDialog, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from '../components/ui/command';
import { executeCommand } from '../lib/commands';
import { shell } from '../lib/desktop';
import type { ConversationLocation } from '../lib/mobile-stack';
import { projectCatalogQuery } from '../lib/queries';
import { openSidePanel, useSidePanelState } from '../lib/side-panel';
import {
  closeTicketQuickJump, parseCandidateTicketKey, quickJumpStatusLabel, rankQuickJumpTickets, readRecentTicketKeys,
  recordRecentTicketKey, useTicketQuickJumpOpen, type QuickJumpTicket,
} from '../lib/ticket-quick-jump';
import { StatusLabel } from '../components/status-label';
import { projectJumpForTicket, type ProjectJump } from '../pages/board/model';
import { statusTone } from '../pages/board/status';
import { useTicketSummaries } from '../lib/ticket-queries';
import { PRIMARY_NAV, type PrimaryPage } from './nav';
import type { Workspace } from './useWorkspace';

const EMPTY_TICKETS: readonly QuickJumpTicket[] = [];
const PAGES = [...PRIMARY_NAV, { id: 'settings', label: '设置', icon: Settings }] as const;

type Props = {
  generation: number; channels?: Workspace['channels']; bots?: Workspace['bots']; dark: boolean; leftOpen?: boolean;
  onPage: (page: PrimaryPage | 'settings') => void;
  onProject: (group: string) => void;
  onProjectTicket?: (jump: ProjectJump) => void;
  onConversation: (target: ConversationLocation) => void;
};
type NamedResult = { id: string; label: string; aliases?: readonly string[]; hint?: string; icon: LucideIcon; open: () => void };

export function TicketQuickJump(props: Props) {
  const { generation } = props;
  const open = useTicketQuickJumpOpen();
  const input = useRef<HTMLInputElement>(null);
  const panel = useSidePanelState();
  const ticketKey = panel.view === 'ticket' && !panel.channelPanel && panel.generation === generation && !panel.automatic
    ? panel.ticketKey : undefined;
  useEffect(() => {
    if (ticketKey) recordRecentTicketKey(ticketKey);
  }, [ticketKey, generation]);

  return <CommandDialog title="搜索与跳转" description="搜索单据、前往页面或执行操作"
    open={open} onOpenChange={next => { if (!next) closeTicketQuickJump(); }} initialFocus={input}
    className="top-[18%] gap-0 sm:max-w-xl">
    {open && <TicketQuickJumpSearch key={generation} {...props} input={input} />}
  </CommandDialog>;
}

function TicketQuickJumpSearch({ generation, channels, bots, dark, leftOpen, onPage, onProject, onProjectTicket, onConversation, input }: Props & { input: Ref<HTMLInputElement> }) {
  const [query, setQuery] = useState('');
  const [recentKeys] = useState(readRecentTicketKeys);
  const [selection, setSelection] = useState('');
  const [waitingKey, setWaitingKey] = useState<string>();
  const [settledQuery, setSettledQuery] = useState('');
  const term = query.trim();
  useEffect(() => {
    const timer = setTimeout(() => setSettledQuery(term), 150);
    return () => clearTimeout(timer);
  }, [term]);
  const board = useTicketSummaries(shell.ticket, generation, {}, false);
  const known = board.data;
  const recentRows = useTicketSummaries(shell.ticket, generation, { keys: [...recentKeys].sort() }, !known && !term && recentKeys.length > 0);
  const searchKey = parseCandidateTicketKey(term);
  const results = useTicketSummaries(shell.ticket, generation, settledQuery ? { quickSearch: settledQuery.slice(0, 200) }
    : { status: ['in_progress', 'blocked', 'todo', 'backlog'] }, !known && term === settledQuery && !searchKey);
  const available = useMemo(() => known ?? (!term ? [...new Map([...(results.data ?? []), ...(recentRows.data ?? [])]
    .map(row => [row.key, row])).values()] : term === settledQuery ? results.data ?? EMPTY_TICKETS : EMPTY_TICKETS),
  [known, term, settledQuery, results.data, recentRows.data]);
  const ranked = useMemo(() => rankQuickJumpTickets(available, query, recentKeys), [available, query, recentKeys]);
  const search = 'matches' in ranked ? ranked : undefined;
  const recommendations = 'recent' in ranked ? ranked : undefined;
  const { matches, candidate } = search ?? {};
  const { recent, active } = recommendations ?? {};
  const cached = candidate ? matches?.find(ticket => ticket.key.toUpperCase() === candidate) : undefined;
  const lookupKey = candidate && !cached ? candidate : null;
  const lookup = useTicketSummaries(shell.ticket, generation, { keys: lookupKey ? [lookupKey] : [] }, Boolean(lookupKey));
  const found = lookupKey ? lookup.data?.[0] : undefined;
  const pending = lookupKey && lookup.isPending ? lookupKey : null;
  const direct = found?.key ?? pending;
  const rows = matches ?? [...(recent ?? []), ...(active ?? [])];
  const failure = lookupKey && (lookup.isError ? `暂时无法查询单据 ${lookupKey}`
    : lookup.isSuccess && !found ? `未找到单据 ${lookupKey}` : null);

  const catalog = useQuery({ ...projectCatalogQuery(shell.project, generation), enabled: Boolean(term) });
  const projects = new Map<string, string>();
  for (const ticket of term ? known ?? available : []) {
    if (ticket.project) projects.set(ticket.project, ticket.project);
  }
  for (const project of catalog.data ?? []) projects.set(project.name, project.displayName || project.name);
  const pageResults: NamedResult[] = PAGES.map(({ id, label, icon }) => ({
    id: `page:${id}`,
    label,
    ...(id === 'automation' ? { aliases: ['automation', 'pipeline', 'pipelines', '管线', '流水线'] } : {}),
    icon,
    open: () => onPage(id),
  }));
  const projectResults: NamedResult[] = [...projects].flatMap(([id, label]) => {
    const group = rootProjectOf(id);
    return group ? [{ id: `project:${id}`, label, aliases: [id], hint: label === id ? undefined : id,
      icon: GitBranch, open: () => onProject(group) }] : [];
  });
  const channelResults: NamedResult[] = (channels?.data?.channels ?? []).map(({ id, name }) => ({
    id: `channel:${id}`, label: name, aliases: [`#${name}`], icon: Hash, open: () => onConversation({ page: 'channel', id }),
  }));
  const botResults: NamedResult[] = (bots?.data?.bots ?? []).map(({ id, name }) => ({
    id: `dm:${id}`, label: name, aliases: [id], icon: Bot, open: () => onConversation({ page: 'dm', id }),
  }));
  const actions: NamedResult[] = [
    { id: 'ticket.create', label: '新建单据', icon: Plus, open: () => executeCommand('ticket.create') },
    { id: 'view.toggleColorMode', label: dark ? '切换浅色' : '切换深色', aliases: ['主题', '颜色模式'], icon: dark ? Sun : Moon,
      open: () => executeCommand('view.toggleColorMode') },
  ];
  if (leftOpen !== undefined) actions.push({ id: 'view.toggleSidebar', label: leftOpen ? '收起左栏' : '展开左栏',
    aliases: ['侧栏', '切换左栏'], icon: PanelLeft, open: () => executeCommand('view.toggleSidebar') });

  const normalized = term.toLowerCase();
  const names = (result: NamedResult) => [result.label, ...result.aliases ?? []].map(label => label.toLowerCase());
  const pageGroup = { heading: '前往', results: pageResults, promoteExact: true };
  const categories = term ? [
    pageGroup,
    { heading: '项目', results: projectResults, promoteExact: true },
    { heading: '频道', results: channelResults, promoteExact: true },
    { heading: '机器人', results: botResults, promoteExact: false },
    { heading: '操作', results: actions, promoteExact: false },
  ] : [pageGroup];
  const groups = categories.map(group => ({
    ...group, results: group.results.filter(result => names(result).some(name => name.includes(normalized))),
  }));
  const promotedGroup = !term || direct || cached ? undefined : groups.find(group => group.promoteExact &&
    group.results.some(result => names(result).includes(normalized)));
  const promoted = promotedGroup?.results.find(result => names(result).includes(normalized));
  const named = groups.flatMap(group => group.results);
  const values = [direct, promoted?.id, ...rows.map(ticket => ticket.key), ...named.map(result => result.id)];
  const selected = selection && values.includes(selection) ? selection : values.find(Boolean) ?? '';

  useEffect(() => {
    if (!waitingKey || waitingKey !== candidate) return;
    const resolved = cached ?? found;
    if (resolved) jumpToTicket(resolved, generation, onProjectTicket);
    else if (failure) setWaitingKey(undefined);
  }, [waitingKey, candidate, cached, found, generation, failure, onProjectTicket]);

  function ticketRow(ticket: QuickJumpTicket) {
    return <CommandItem key={ticket.key} value={ticket.key} onSelect={() => jumpToTicket(ticket, generation, onProjectTicket)}>
      <TicketTypeIcon type={ticket.type} />
      <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">{ticket.key}</span>
      <span className="min-w-0 flex-1 truncate font-medium text-foreground" title={ticket.title}>{ticket.title}</span>
      <span data-slot="command-shortcut" className="ml-auto flex shrink-0 items-center gap-2 tracking-normal">
        {ticket.project && <span className="max-w-16 truncate text-xs text-muted-foreground sm:max-w-28" title={ticket.project}>{ticket.project}</span>}
        <StatusLabel className="shrink-0" tone={statusTone(ticket.status)} label={quickJumpStatusLabel(ticket.status)} />
      </span>
    </CommandItem>;
  }

  function namedRow(result: NamedResult) {
    return <CommandItem key={result.id} value={result.id} onSelect={() => {
      closeTicketQuickJump();
      result.open();
    }}>
      <result.icon aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate" title={result.label}>{result.label}</span>
      {result.hint && <CommandShortcut>{result.hint}</CommandShortcut>}
    </CommandItem>;
  }

  return <Command shouldFilter={false} loop vimBindings={false} label="搜索与跳转" value={selected} onValueChange={setSelection}>
    <CommandInput ref={input} placeholder="搜索单据、项目、频道或操作…" value={query} onValueChange={value => {
      setQuery(value);
      setSelection('');
      setWaitingKey(undefined);
    }} />
    <CommandList label="搜索结果">
      {promoted && <CommandGroup heading={promotedGroup?.heading}>{namedRow(promoted)}</CommandGroup>}
      {direct && <CommandGroup heading="单号直达">
        {found ? ticketRow(found) : <CommandItem value={direct} onSelect={() => setWaitingKey(direct)}>打开单据 {direct}…</CommandItem>}
      </CommandGroup>}
      {matches?.length ? <CommandGroup>{matches.map(ticketRow)}</CommandGroup> : null}
      {recent?.length ? <CommandGroup heading="最近访问">{recent.map(ticketRow)}</CommandGroup> : null}
      {active?.length ? <CommandGroup heading="活跃单据">{active.map(ticketRow)}</CommandGroup> : null}
      {groups.map(({ heading, results }) => {
        const remaining = results.filter(result => result !== promoted);
        return remaining.length > 0 && <CommandGroup key={heading} heading={heading}>{remaining.map(namedRow)}</CommandGroup>;
      })}
    </CommandList>
    {(failure || (!direct && !rows.length && !named.length)) && <p role="status" className="py-6 text-center text-sm text-muted-foreground">
      {failure ?? ((!known && (term !== settledQuery || results.isFetching)) || catalog.isFetching || channels?.isFetching || bots?.isFetching
        ? '正在搜索…' : '没有匹配的结果')}
    </p>}
    <div className="flex gap-3 border-t border-border/50 px-3 py-1.5 text-[11px] text-muted-foreground">
      <span>↑↓ 选择</span><span>↵ 打开</span><span>Esc 关闭</span>
    </div>
  </Command>;
}

function jumpToTicket(ticket: QuickJumpTicket, generation: number, onProjectTicket: Props['onProjectTicket']): void {
  recordRecentTicketKey(ticket.key);
  closeTicketQuickJump();
  const jump = onProjectTicket && projectJumpForTicket(ticket);
  openSidePanel({ view: 'ticket', generation, ticketKey: ticket.key }, { split: Boolean(jump) });
  if (jump) onProjectTicket(jump);
}
