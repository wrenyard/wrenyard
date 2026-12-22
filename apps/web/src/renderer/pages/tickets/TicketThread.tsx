import { useLayoutEffect, useRef, useState } from 'react';
import type { ChannelCardActionParams, ChannelMessage } from '@wrenyard/protocol/channel';
import { ticketElapsedLabel, type BotActivity, type TicketAttachment, type TicketSessionLink } from '@wrenyard/protocol/common';
import { Archive, ArrowDown, ArrowRight, CircleCheck, CircleX, FileText, FolderGit2, GitBranch, GitCommitHorizontal, GitMerge, Info, Play, SquareTerminal, Timer, type LucideIcon } from 'lucide-react';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { cn } from 'cn';
import { ActionSheet, sheetAction } from '../../app/mobile/ActionSheet';
import { useShellLayout } from '../../lib/layout';
import { WorkStatusIcon } from '../../components/WorkStatusIcon';
import { StatusDot } from '../../components/status-label';
import { useNow } from '../../hooks/use-now';
import { useDevices } from '../../lib/queries';
import { offlineOwner, type OfflineOwner } from '../../lib/offline-owner';
import { workStatus } from '../board/model';
import { PRIORITY_LABELS } from '../board/PriorityIcon';
import { openChannelPanel, pushSidePanel, type ChannelPanelTarget } from '../../lib/side-panel';
import { CopyMessage, DayDivider, MessageRow, TimelineTime, timelineEntries, type TimelineEntry } from '../channels/ChannelTimeline';
import { BotActivityRow, failureKey } from '../channels/ChannelReplyStatus';
import { RichCard } from '../channels/RichCard';
import { copyToClipboard } from '../channels/shell-actions';
import { TicketMessageMedia } from './TicketAttachmentMedia';
import { TicketDecisionEvidence } from './EvidenceGallery';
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
    case 'e2e': return event.status === 'passed' ? { icon: CircleCheck, tone: 'success' } : { icon: CircleX, tone: 'destructive' };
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

function LiveEvent({ stage, compact, inspect }: {
  stage: LiveStage; compact: boolean; inspect: (target: NonNullable<LiveStage['inspect']>) => void;
}) {
  const now = useNow();
  const retry = stage.retry_at && Date.parse(stage.retry_at);
  const start = stage.started_at && Date.parse(stage.started_at);
  const clock = retry ? retry > now ? `${ticketElapsedLabel(retry - now)}后重试` : '等待重试' : start ? ticketElapsedLabel(now - start) : undefined;
  const target = stage.inspect;
  const text = [stage.label, stage.detail].filter(Boolean).join(' · ');
  return <li data-event="live" aria-label="当前活动" className={eventRow(compact)}>
    <span className="grid size-5 shrink-0 place-items-center"><StatusDot tone="running" /></span>
    <span className="min-w-0 flex-1 truncate" title={text}>{text}</span>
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
    text: `系统派发了${session.title}`, event: { kind: 'session', session },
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
  runtime: WorkspaceBridge['ticket']['runtime'];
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
}

/**
 * The ticket thread, built from the channel timeline: the same grouping, day
 * dividers, message rows, cards and compact press sheet as a channel Thread.
 * System events share the message gutter and never open a nested Thread.
 */
export function TicketThread({ split = false, ticket, runtime, messages, syncTasks, activity, attachments = [], generation, onRevealCi, onRevealSession, onCardAction, onLoadOlder, hasMore = false, totalCount = messages.length, olderPending = false, olderError = false, pending, error, offline }: Props) {
  const devices = useDevices();
  const tasks = new Map(syncTasks?.map(row => [row.key, row]));
  const key = ticket.key;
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
  const rows = messages.flatMap(threadRows);
  const liveSessionId = stage?.inspect?.kind === 'session' ? stage.inspect.sessionId : undefined;
  const tailSession = liveSessionId ? sessionInRow(rows.at(-1), liveSessionId) : undefined;
  const hideLiveEvent = tailSession?.status === 'running';
  const originals = new Map(rows.map(message => [message.id, message]));
  // The channel timeline names a `ticket-bot` author after its ticket; this ticket supplies the key.
  const channelMessages: ChannelMessage[] = rows.map(message => ({
    id: message.id, channelId: message.address?.channelId ?? '', authorId: message.authorId, authorKind: message.authorKind, text: message.text,
    cards: message.cards, createdAt: message.createdAt, ...(message.authorId === 'ticket-bot' && { ticketKey: key }),
  }));
  const entries = timelineEntries(channelMessages).map(entry => entry.message.cards?.length ? { ...entry, continued: false } : entry);

  function runningSince(session: TicketSessionLink): string | undefined {
    if (session.status !== 'running' || stage?.inspect?.kind !== 'session' || stage.inspect.sessionId !== session.sessionId) return undefined;
    return stage.started_at;
  }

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

  function openCard(message: ThreadMessage, target: ChannelPanelTarget) {
    if (target.view === 'evidence') return pushSidePanel({ ...target, generation });
    const address = message.address;
    if (address) return openChannelPanel(target.view === 'ticket' && target.card.kind === 'decision'
      ? { view: 'thread', channelId: address.channelId, threadRootId: address.threadRootId ?? address.messageId, messageId: address.messageId, generation }
      : { ...target, channelId: address.channelId, generation }, true);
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
            <WorkStatusIcon status={row && workStatus(row, !!offlineOwner(row, devices), tasks)} />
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
          <TicketSessionCard session={event.session} compact={compact} offline={!!offline} runningSince={runningSince(event.session)} onOpen={onRevealSession} />
          {event.kind === 'round' && <span className="sr-only">{event.absorbed.join('，')}</span>}
        </div> : <EventText text={message.text} onClick={onClick} compact={compact} />}
        <TimelineTime createdAt={message.createdAt} />
      </li>;
    }
    const author = original.authorName ?? message.authorId;
    const hasDecision = message.cards?.some(card => card.kind === 'decision');
    return <MessageRow key={message.id} message={message} author={author} continued={continued} botTag layout="stacked" hideText={hasDecision}
      actions={compact || !message.text ? undefined : <CopyMessage text={message.text} />}
      onOptions={compact && message.text ? () => setSelected(original) : undefined}>
      {syncResults(original)}
      {message.cards && message.cards.length > 0 && <div className="mt-1.5 grid max-w-xl gap-2">
        {message.cards.map((card, index) => <div key={index}>
          <RichCard card={card} channelId={original.address?.channelId ?? ''}
          messageId={original.address?.messageId ?? message.id} cardIndex={original.address?.cardIndex ?? index}
          text={card.kind === 'decision' ? message.text : undefined}
          evidence={card.kind === 'decision' && card.ticketKey?.toUpperCase() === key && <TicketDecisionEvidence runtime={runtime} generation={generation} ticket={ticket} />}
          disabled={!!offline} onOpen={target => openCard(original, target)}
          onAction={onCardAction} /></div>)}
      </div>}
      {original.attachments?.length ? <TicketMessageMedia message={original} ticketKey={key} generation={generation} attachments={[...attachments]} /> : null}
      {!!original.sessions?.length && <div className="mt-1.5 flex flex-wrap gap-1.5">
        {original.sessions.map(session => <TicketSessionCard key={`${session.sessionId}:${session.title}`} session={session} compact={compact} offline={!!offline}
          runningSince={runningSince(session)} onOpen={onRevealSession} />)}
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
      {stage && !hideLiveEvent && <LiveEvent stage={stage} compact={compact} inspect={inspect} />}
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
