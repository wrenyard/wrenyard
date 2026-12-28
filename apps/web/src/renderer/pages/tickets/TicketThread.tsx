import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ChannelCardActionParams, ChannelMessage, EvidenceCardPayload } from '@wrenyard/protocol/channel';
import { ticketElapsedLabel, type BotActivity, type SessionPlanSummary, type TicketAttachment, type TicketSessionLink } from '@wrenyard/protocol/common';
import { Archive, ArrowDown, ArrowRight, CircleCheck, CircleX, FileText, FolderGit2, GitBranch, GitCommitHorizontal, GitMerge, Info, Play, SquareTerminal, Timer, type LucideIcon } from 'lucide-react';
import type { WorkspaceResult } from '../../../workspace-bridge';
import { cn } from 'cn';
import { ActionSheet, sheetAction } from '../../app/mobile/ActionSheet';
import { useShellLayout } from '../../lib/layout';
import { resolveModelDisplayParts, useModelDisplayCatalog } from '../../lib/model-display';
import { normalizeRoleText } from '../../lib/role-labels';
import { ClientIcon } from '../../components/ClientIcon';
import { WorkStatusIcon } from '../../components/WorkStatusIcon';
import { StatusDot } from '../../components/status-label';
import { useNow, useNowPast } from '../../hooks/use-now';
import { useDevices } from '../../lib/queries';
import { offlineOwner, type OfflineOwner } from '../../lib/offline-owner';
import { idleDeadlines, workStatus, type BoardTicket } from '../board/model';
import { PRIORITY_LABELS } from '../board/PriorityIcon';
import { pushSidePanel } from '../../lib/side-panel';
import type { TicketLinkSource } from '../../lib/ticket-refs';
import { CopyMessage, DayDivider, MessageRow, TimelineTime, timelineEntries, type TimelineEntry } from '../channels/ChannelTimeline';
import { BotActivityRow, failureKey } from '../channels/ChannelReplyStatus';
import { normalizeRichCard, RichCard } from '../channels/RichCard';
import { copyToClipboard } from '../channels/shell-actions';
import { TicketMessageMedia } from './TicketAttachmentMedia';
import { TicketSessionCard } from './TicketSessionCard';

type Ticket = WorkspaceResult<'ticket.get'>;
export type ThreadMessage = WorkspaceResult<'ticket.chat.list'>['messages'][number];
export type ThreadEvent = NonNullable<ThreadMessage['event']>;
export interface CiReveal { command: string; source?: 'ticket' | 'project'; index?: number }

export function eventVisual(event: ThreadEvent): { icon: LucideIcon; tone: 'muted' | 'success' | 'destructive' } {
  switch (event.kind) {
    case 'round': return { icon: Play, tone: 'muted' };
    case 'ci': return event.failed ? { icon: event.failed.exit === 'timeout' ? Timer : CircleX, tone: 'destructive' } : { icon: CircleCheck, tone: 'success' };
    case 'integration_failed': return { icon: GitMerge, tone: 'destructive' };
    case 'merged': return { icon: GitMerge, tone: 'success' };
    case 'ac':
    case 'e2e': return event.status === 'passed' ? { icon: CircleCheck, tone: 'success' } : event.status === 'failed' ? { icon: CircleX, tone: 'destructive' } : { icon: Info, tone: 'muted' };
    case 'status': return { icon: ArrowRight, tone: 'muted' };
    case 'rebase': return { icon: GitBranch, tone: 'muted' };
    case 'commit': return { icon: GitCommitHorizontal, tone: 'muted' };
    case 'worktree': return { icon: FolderGit2, tone: 'muted' };
    case 'proposal': return { icon: FileText, tone: 'muted' };
    case 'archived': return { icon: Archive, tone: 'muted' };
    case 'notice': return { icon: Info, tone: 'muted' };
    case 'session': return { icon: SquareTerminal, tone: 'muted' };
  }
}

/** The CI command a failed line points at, or the CI section alone for a conflict. */
export function eventReveal(event: ThreadEvent): CiReveal | undefined {
  if (event.kind === 'ci' && event.failed) return event.failed;
  if (event.kind === 'integration_failed') return { command: event.command ?? '' };
  return undefined;
}

const eventLink = 'cursor-pointer text-left underline decoration-current/40 underline-offset-2 hover:decoration-current focus-visible:outline-ring pointer-coarse:min-h-11';
function eventRow(compact: boolean) {
  return cn('flex items-center gap-2 text-xs leading-5 text-muted-foreground pointer-coarse:min-h-11', compact ? 'min-h-11' : 'min-h-8');
}

type LiveStage = NonNullable<Ticket['live_stage']>;

function LiveEvent({ stage, plan, compact, inspect }: {
  stage: LiveStage; plan?: SessionPlanSummary; compact: boolean; inspect: (target: NonNullable<LiveStage['inspect']>) => void;
}) {
  const now = useNow();
  const modelCatalog = useModelDisplayCatalog();
  const retry = stage.retry_at && Date.parse(stage.retry_at);
  const start = stage.started_at && Date.parse(stage.started_at);
  const clock = retry ? retry > now ? `${ticketElapsedLabel(retry - now)}后重试` : '等待重试' : start ? ticketElapsedLabel(now - start) : undefined;
  const target = stage.inspect;
  const detailParts = stage.detail && target?.kind === 'session' ? resolveModelDisplayParts(stage.detail, modelCatalog) : undefined;
  const detail = detailParts ? detailParts.label : stage.detail;
  const activePlan = plan ?? stage.plan;
  const stageLabel = normalizeRoleText(stage.label);
  const headline = [stageLabel, detail].filter(Boolean).join(' · ');
  const planSummary = activePlan ? `${activePlan.completed}/${activePlan.total}${activePlan.current ? ` ${activePlan.current}` : ''}` : undefined;
  const title = [headline, planSummary].filter(Boolean).join(' · ');
  return <li data-event="live" aria-label="当前活动" className={eventRow(compact)}>
    <span className="grid size-5 shrink-0 place-items-center"><StatusDot tone="running" /></span>
    <span className="min-w-0 flex-1 truncate" title={title}>
      {detailParts ? (
        <>
          {stageLabel}
          {' · '}
          <ClientIcon client={detailParts.clientId} size={13} className="mr-1 inline-block align-[-0.18em]" />
          {detailParts.label}
        </>
      ) : headline}
      {activePlan && (
        <>
          <span className="mx-1 text-muted-foreground/60">·</span>
          <span data-slot="live-plan-count" className="font-mono tabular-nums text-foreground/80">{activePlan.completed}/{activePlan.total}</span>
          {activePlan.current && <span data-slot="live-plan-current" className="ml-1 text-foreground/85">{activePlan.current}</span>}
        </>
      )}
    </span>
    {clock && <span className="shrink-0 tabular-nums">{clock}</span>}
    {target && <button type="button" className={cn(eventLink, 'min-h-8 shrink-0')} onClick={() => inspect(target)}>
      {target.kind === 'session' ? '查看会话' : target.kind === 'ci' ? '查看日志' : '查看记录'}
    </button>}
  </li>;
}

function EventText({ text, onClick, compact }: { text: string; onClick?: () => void; compact: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const expandable = !onClick && text.includes('\n');
  if (!onClick && !expandable) return <span className="truncate">{text}</span>;
  return <button type="button" className={cn(eventLink, compact && 'min-h-11', expanded ? 'wrap-anywhere whitespace-pre-wrap' : 'truncate')}
    aria-expanded={expandable ? expanded : undefined} onClick={onClick ?? (() => setExpanded(!expanded))}>
    {expanded ? text : text.split('\n')[0]}
  </button>;
}

/** Keep session links with a real reply. A dispatch without a reply gets its own event row. */
function threadRows(message: ThreadMessage): ThreadMessage[] {
  if ((message.created_tasks || message.covered_tasks) && message.text.includes('新建执行单（按依赖顺序）：')) {
    const [heading, ...lines] = message.text.split(/\r?\n/);
    const retry = lines.find(line => line.includes('可退回未启动后重新开始进行以重试') || line.includes('可再次点击同步重试'));
    const spec = lines.find(line => line.startsWith('Spec：'))?.slice('Spec：'.length).trim();
    const text = [heading, retry, spec && spec !== '无变更' && `规格：${spec}`].filter(Boolean).join('\n');
    return [{ ...message, text }];
  }
  if (message.text || message.cards?.length || message.attachments?.length || !message.sessions?.length) return [message];
  return message.sessions.map(session => ({
    id: `${message.id}:${session.sessionId}:${session.title}`, createdAt: message.createdAt, authorId: 'system', authorKind: 'system',
    text: `系统派发了${normalizeRoleText(session.title)}`, event: { kind: 'session', session },
  }));
}

function sessionInRow(message: ThreadMessage | undefined, sessionId: string): TicketSessionLink | undefined {
  const event = message?.event;
  if ((event?.kind === 'round' || event?.kind === 'session') && event.session.sessionId === sessionId) return event.session;
  return message?.sessions?.find(session => session.sessionId === sessionId);
}

const FOLD_THRESHOLD = 4;
const FOLD_VISIBLE = 2;

type Block = { kind: 'entry'; entry: TimelineEntry } | { kind: 'events'; entries: TimelineEntry[] };

/** Consecutive system lines form one block that folds to its last lines. */
function fold(entries: readonly TimelineEntry[], isEvent: (id: string) => boolean): Block[] {
  const blocks: Block[] = [];
  for (const entry of entries) {
    const latest = blocks.at(-1);
    if (!isEvent(entry.message.id)) blocks.push({ kind: 'entry', entry });
    else if (!entry.day && latest?.kind === 'events') latest.entries.push(entry);
    else blocks.push({ kind: 'events', entries: [entry] });
  }
  return blocks;
}

function scrollParent(element: Element | null): HTMLElement | undefined {
  if (typeof getComputedStyle !== 'function') return undefined;
  for (let node = element?.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) return node;
  }
  return typeof document === 'undefined' || typeof document.scrollingElement === 'undefined' ? undefined : (document.scrollingElement as HTMLElement | null) ?? undefined;
}

const nearBottom = (parent: HTMLElement) => parent.scrollHeight - parent.scrollTop - parent.clientHeight < 120;

interface Props {
  split?: boolean;
  ticket: Ticket;
  sessions?: WorkspaceResult<'ticket.session.list'>;
  messages: readonly ThreadMessage[];
  syncTasks?: WorkspaceResult<'ticket.summaries'>;
  /** Only failures remain in the discussion. Typing appears above the composer. */
  activity?: BotActivity;
  attachments?: readonly TicketAttachment[];
  generation: number;
  onRevealCi: (reveal: CiReveal) => void;
  onRevealSession: (id: string) => void;
  onCardAction: (params: ChannelCardActionParams) => Promise<void>;
  onLoadOlder?: () => void;
  hasMore?: boolean;
  totalCount?: number;
  olderPending?: boolean;
  olderError?: boolean;
  pending?: boolean;
  /** The text of a failed thread read. */
  error?: string;
  /** Set while the device of the ticket is offline: live sessions and card actions stay unavailable. */
  offline?: OfflineOwner;
  renderTicketThumbnail?: (key: string, meta?: BoardTicket['meta']) => ReactNode;
  renderEvidenceThumbnail?: (card: EvidenceCardPayload, meta?: BoardTicket['meta']) => ReactNode;
}

/**
 * The ticket thread, built from the channel timeline: the same grouping, day
 * dividers, message rows, cards and compact press sheet as a channel Thread.
 * System events share the message gutter and never open a nested Thread.
 */
export function TicketThread({ split = false, ticket, sessions, messages, syncTasks, activity, attachments = [], generation, onRevealCi, onRevealSession, onCardAction, onLoadOlder, hasMore = false, totalCount = messages.length, olderPending = false, olderError = false, pending, error, offline, renderTicketThumbnail, renderEvidenceThumbnail }: Props) {
  const devices = useDevices();
  const tasks = new Map(syncTasks?.map(row => [row.key, row]));
  const now = useNowPast(idleDeadlines(syncTasks ?? []));
  const key = ticket.key;
  const ticketLinks = useMemo<TicketLinkSource>(() => {
    const map = new Map<string, { title: string; status: string }>();
    for (const row of syncTasks ?? []) map.set(row.key, row);
    if (!map.has(key)) map.set(key, ticket);
    return { tickets: map, open: ticketKey => pushSidePanel({ view: 'ticket', ticketKey, generation }) };
  }, [syncTasks, key, ticket, generation]);
  const compact = useShellLayout() === 'compact';
  const [selected, setSelected] = useState<ThreadMessage | null>(null);
  const [unfolded, setUnfolded] = useState<readonly string[]>([]);
  const [dismissed, setDismissed] = useState<readonly string[]>([]);
  const [unseen, setUnseen] = useState(0);
  const end = useRef<HTMLLIElement>(null);
  const atEnd = useRef(false);
  const previous = useRef({ split, length: messages.length });
  const latest = messages.at(-1)?.id;
  const stage = offline || ticket.live_stage?.kind === 'ticket_bot' ? undefined : ticket.live_stage;
  const failure = activity?.status === 'failed' && !dismissed.includes(failureKey(activity)) ? activity : undefined;
  const dismiss = (run: BotActivity) => setDismissed([failureKey(run)]);
  // Channel decision cards belong to the channel, the work list and the decision area of the ticket.
  const rows = messages.filter(message => !message.cards?.some(card => card.kind === 'decision')).flatMap(threadRows);
  const liveSessionId = stage?.inspect?.kind === 'session' ? stage.inspect.sessionId : undefined;
  const liveSession = liveSessionId ? sessions?.find(item => item.sessionId === liveSessionId) : undefined;
  const livePlan = liveSession?.plan ?? stage?.plan;
  const tailSession = liveSessionId ? sessionInRow(rows.at(-1), liveSessionId) : undefined;
  const hideLiveEvent = tailSession?.status === 'running';
  const originals = new Map(rows.map(message => [message.id, message]));
  // The channel timeline names a `ticket-bot` author after its ticket; this ticket supplies the key.
  const channelMessages: ChannelMessage[] = rows.map(message => ({
    id: message.id, channelId: '', authorId: message.authorId, authorKind: message.authorKind, text: message.text,
    cards: message.cards, createdAt: message.createdAt, ...(message.authorId === 'ticket-bot' && { ticketKey: key }),
  }));
  const entries = timelineEntries(channelMessages).map(entry => entry.message.cards?.length ? { ...entry, continued: false } : entry);

  function updatePosition(parent: HTMLElement) {
    atEnd.current = nearBottom(parent);
    if (atEnd.current) setUnseen(0);
  }

  useLayoutEffect(() => {
    const parent = scrollParent(end.current);
    if (!parent) return;
    if (previous.current.split === split && atEnd.current) parent.scrollTop = parent.scrollHeight;
    const onScroll = () => updatePosition(parent);
    onScroll();
    const added = messages.length - previous.current.length;
    if (!atEnd.current && previous.current.length && added > 0) setUnseen(count => count + added);
    previous.current = { split, length: messages.length };
    parent.addEventListener('scroll', onScroll);
    return () => parent.removeEventListener('scroll', onScroll);
  }, [split, latest, messages.length, ticket.live_stage?.kind, activity?.status, !!failure]);

  function inspect(target: NonNullable<LiveStage['inspect']>) {
    if (target.kind === 'session') return onRevealSession(target.sessionId);
    if (target.kind === 'discussion') return end.current?.parentElement?.scrollIntoView?.({ block: 'start' });
    const item = ticket.ci.items[target.index];
    if (item) onRevealCi({ command: item.command, source: item.source,
      index: ticket.ci.items.slice(0, target.index).filter(other => other.source === item.source).length });
  }

  function syncResults({ created_tasks: created = [], covered_tasks: covered = [] }: ThreadMessage) {
    if (!created.length && !covered.length) return null;
    return <section aria-label="同步任务" className="mt-1.5 max-w-xl overflow-hidden rounded-lg border border-border/70 bg-surface-container-low/60 text-xs">
      <h5 className="flex gap-3 px-3 py-1.5 font-medium text-muted-foreground">
        {!!created.length && <span>新建 {created.length} 个任务</span>}
        {!!covered.length && <span>关联 {covered.length} 个任务</span>}
      </h5>
      <ul>{[...created, ...covered].map((ticketKey, index) => {
        const row = tasks.get(ticketKey);
        const title = row?.title ?? ticket.story_tasks?.find(task => task.key === ticketKey)?.title;
        return <li key={ticketKey} className="border-t border-border/60">
          <button type="button" className="flex min-h-8 w-full items-center gap-2 px-2.5 py-1 text-left hover:bg-surface-container pointer-coarse:min-h-11"
            onClick={() => pushSidePanel({ view: 'ticket', ticketKey, generation })}>
            <WorkStatusIcon status={row && workStatus(row, now, !!offlineOwner(row, devices), tasks)} />
            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{ticketKey}</span>
            <span className="min-w-0 flex-1 truncate text-[13px]" title={title}>{title}</span>
            {row && <span className="shrink-0 text-[11px] text-muted-foreground" title={`优先级 · ${PRIORITY_LABELS[row.priority]}`}>
              {created.length > 0 && index >= created.length && '关联 · '}{PRIORITY_LABELS[row.priority]}
            </span>}
          </button>
        </li>;
      })}</ul>
    </section>;
  }

  function renderEntry(entry: TimelineEntry) {
    const { message, continued } = entry;
    const original = originals.get(message.id)!;
    const { event } = original;
    if (event) {
      const reveal = eventReveal(event);
      const onClick = reveal ? () => onRevealCi(reveal) : event.kind === 'archived'
        ? () => pushSidePanel({ view: 'ticket-record', generation, ticketKey: key, messageId: original.id, name: message.text }) : undefined;
      const { icon: Icon, tone } = eventVisual(event);
      const dispatch = event.kind === 'round' && event.round > 1 ? `第 ${event.round} 轮派发了` : '系统派发了';
      const title = event.kind === 'round' ? [`第 ${event.round} 轮`, ...event.absorbed].join('\n') : message.text;
      return <li key={message.id} data-event={event.kind} data-message-id={message.id} title={title}
        className={eventRow(compact)}>
        <span className={cn('grid size-5 shrink-0 place-items-center', tone === 'success' && 'text-success', tone === 'destructive' && 'text-destructive')}>
          <Icon className="size-3.5" aria-hidden="true" />
        </span>
        {event.kind === 'round' || event.kind === 'session' ? <div className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0">{dispatch}</span>
          <TicketSessionCard session={event.session} compact={compact} offline={!!offline} onOpen={onRevealSession} />
          {event.kind === 'round' && <span className="sr-only">{event.absorbed.join('，')}</span>}
        </div> : <EventText text={message.text} onClick={onClick} compact={compact} />}
        <TimelineTime createdAt={message.createdAt} />
      </li>;
    }
    const author = original.authorName ?? message.authorId;
    return <MessageRow key={message.id} message={message} author={author} continued={continued} botTag layout="stacked" ticketLinks={ticketLinks}
      actions={compact || !message.text ? undefined : <CopyMessage text={message.text} />}
      onOptions={compact && message.text ? () => setSelected(original) : undefined}>
      {syncResults(original)}
      {message.cards && message.cards.length > 0 && <div className="mt-1.5 grid max-w-xl gap-2">
        {message.cards.map((rawCard, index) => {
          const card = normalizeRichCard(rawCard);
          const cardKey = card.ticketKey?.toUpperCase();
          const linked = cardKey ? tasks.get(cardKey) : undefined;
          const cardMeta = cardKey === key ? ticket.meta : undefined;
          const displayCard = card.kind === 'ticket' && !card.ticketType && (linked || cardKey === key)
            ? { ...card, ticketType: (linked ?? ticket).type } : card;
          return <div key={index}>
            <RichCard card={displayCard} channelId="" messageId={message.id} cardIndex={index}
              status={linked?.status ?? (cardKey === key ? ticket.status : undefined)}
              thumbnail={displayCard.kind === 'ticket' && cardKey ? renderTicketThumbnail?.(cardKey, cardMeta) || undefined
                : displayCard.kind === 'evidence' ? renderEvidenceThumbnail?.(displayCard, cardMeta) || undefined : undefined}
              disabled={!!offline} onOpen={target => {
                if (target.view === 'evidence') pushSidePanel({ view: 'evidence', card: target.card, generation });
                else if (target.view === 'ticket-diff') pushSidePanel({ view: 'ticket-diff', ticketKey: target.ticketKey, generation });
                else if (target.view === 'ticket') {
                  if (target.card.kind === 'live-run') onRevealSession(target.card.runId);
                  else if (target.card.ticketKey) pushSidePanel({ view: 'ticket', ticketKey: target.card.ticketKey, generation });
                }
              }}
              onAction={onCardAction} /></div>;
        })}
      </div>}
      {original.attachments?.length ? <TicketMessageMedia message={original} ticketKey={key} generation={generation} attachments={[...attachments]} /> : null}
      {!!original.sessions?.length && <div className="mt-1.5 flex flex-wrap gap-1.5">
        {original.sessions.map(session => <TicketSessionCard key={`${session.sessionId}:${session.title}`} session={session} compact={compact} offline={!!offline}
          onOpen={onRevealSession} />)}
      </div>}
    </MessageRow>;
  }

  const blocks = fold(entries, id => {
    const event = originals.get(id)?.event;
    return !!event && event.kind !== 'round' && event.kind !== 'session';
  });
  return <section aria-label="Thread" className="flex min-w-0 flex-1 flex-col">
    {hasMore && <div className={cn('px-5 py-2 text-xs text-muted-foreground', compact && 'px-4')}>
      <button type="button" className="min-h-8 text-primary hover:underline" disabled={olderPending} onClick={onLoadOlder}>
        {olderPending ? '正在加载更早记录…' : `加载更早记录${totalCount > messages.length ? `（剩余 ${totalCount - messages.length} 条）` : ''}`}
      </button>
      {olderError && <span role="alert" className="ml-2 text-destructive">加载失败</span>}
    </div>}
    {pending && <p role="status" className={cn('text-xs text-muted-foreground', compact ? 'px-4' : 'px-5')}>正在读取讨论串…</p>}
    {error && <p role="alert" className={cn('text-xs text-destructive', compact ? 'px-4' : 'px-5')}>{error}</p>}
    <ol aria-label="讨论串消息" className="flex-1 pb-3">
      {blocks.map((block, blockIndex) => {
        if (block.kind === 'entry') return [block.entry.day && <DayDivider key={`day-${blockIndex}`} label={block.entry.day} />, renderEntry(block.entry)];
        const { entries: run } = block;
        const first = run[0]!;
        const open = unfolded.includes(first.message.id);
        const hidden = run.length >= FOLD_THRESHOLD && !open ? run.length - FOLD_VISIBLE : 0;
        const shown = hidden ? run.slice(run.length - FOLD_VISIBLE) : run;
        const toggleClass = cn(eventLink, 'min-h-8 text-xs text-primary', compact && 'min-h-11');
        return [first.day && <DayDivider key={`day-${blockIndex}`} label={first.day} />,
          hidden > 0 && <li key={`more-${blockIndex}`} className="pl-7"><button type="button" aria-expanded={false} className={toggleClass}
            onClick={() => setUnfolded(ids => [...ids, first.message.id])}>展开 {hidden} 条系统事件</button></li>,
          ...shown.map(renderEntry),
          open && run.length >= FOLD_THRESHOLD && <li key={`less-${blockIndex}`} className="pl-7"><button type="button" aria-expanded="true" className={toggleClass}
            onClick={() => setUnfolded(ids => ids.filter(id => id !== first.message.id))}>收起系统事件</button></li>];
      })}
      {failure && <BotActivityRow run={failure} name="单据助手" onDismiss={dismiss} />}
      {stage && !hideLiveEvent && <LiveEvent stage={stage} plan={livePlan} compact={compact} inspect={inspect} />}
      <li ref={end} aria-hidden="true" className="h-px" />
    </ol>
    {unseen > 0 && <div className="sticky bottom-3 h-0">
      <button type="button" className="absolute bottom-full left-1/2 inline-flex min-h-11 -translate-x-1/2 items-center gap-1.5 rounded-md bg-primary px-4 text-xs text-primary-foreground"
        onClick={() => {
          const parent = scrollParent(end.current);
          if (!parent) return;
          parent.scrollTop = parent.scrollHeight;
          updatePosition(parent);
        }}>
        <ArrowDown className="size-3.5" aria-hidden="true" />有 {unseen} 条新消息
      </button>
    </div>}
    {selected && <ActionSheet title="消息操作" open onOpenChange={open => { if (!open) setSelected(null); }}>
      <button className={sheetAction} onClick={() => { void copyToClipboard(selected.text!, '已复制消息').catch(() => undefined); setSelected(null); }}>复制消息</button>
    </ActionSheet>}
  </section>;
}
