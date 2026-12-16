import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChannelCardActionParams, ChannelMessage } from '@wrenyard/protocol/channel';
import { ticketSessionStatuses, type BotActivity, type TicketAttachment } from '@wrenyard/protocol/common';
import { Archive, ArrowDown, ArrowRight, CircleCheck, CircleX, FileText, FolderGit2, GitBranch, GitCommitHorizontal, GitMerge, Info, Play, SquareTerminal, Timer, type LucideIcon } from 'lucide-react';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { cn } from 'cn';
import { ActionSheet, sheetAction } from '../../app/mobile/ActionSheet';
import { useShellLayout } from '../../lib/layout';
import type { OfflineOwner } from '../../lib/offline-owner';
import { openChannelPanel, pushSidePanel, type ChannelPanelTarget } from '../../lib/side-panel';
import { CopyMessage, DayDivider, MessageRow, TimelineCapsule, TimelineDivider, timelineEntries, type CapsuleTone, type TimelineEntry } from '../channels/ChannelTimeline';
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

/** How a system event reads on its capsule: its icon and whether a failure or a success colors it. */
export function eventVisual(event: Exclude<ThreadEvent, { kind: 'round' }>): { icon: LucideIcon; tone: CapsuleTone } {
  switch (event.kind) {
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
  ticket: Ticket;
  runtime: WorkspaceBridge['ticket']['runtime'];
  messages: readonly ThreadMessage[];
  /** The ticket Bot at work: the last row of the discussion, where its reply will appear. */
  activity?: BotActivity;
  attachments?: readonly TicketAttachment[];
  generation: number;
  onRevealCi: (reveal: CiReveal) => void;
  onRevealSession: (id: string) => void;
  onCardAction: (params: ChannelCardActionParams) => Promise<void>;
  pending?: boolean;
  /** The text of a failed thread read. */
  error?: string;
  /** Set while the device of the ticket is offline: live sessions and card actions stay unavailable. */
  offline?: OfflineOwner;
}

/**
 * The ticket thread, built from the channel timeline: the same grouping, day
 * dividers, message rows, cards and compact press sheet as a channel Thread.
 * System facts are capsules of the timeline and never open a nested Thread.
 */
export function TicketThread({ ticket, runtime, messages, activity, attachments = [], generation, onRevealCi, onRevealSession, onCardAction, pending, error, offline }: Props) {
  const key = ticket.key;
  const compact = useShellLayout() === 'compact';
  const [selected, setSelected] = useState<ThreadMessage | null>(null);
  const [unfolded, setUnfolded] = useState<readonly string[]>([]);
  const [dismissed, setDismissed] = useState<readonly string[]>([]);
  const [unseen, setUnseen] = useState(0);
  const end = useRef<HTMLLIElement>(null);
  const scroller = useRef<HTMLElement | undefined>(undefined);
  const atEnd = useRef(false);
  const previous = useRef(messages.length);
  const latest = messages.at(-1)?.id;
  const failedKey = activity?.status === 'failed' ? failureKey(activity) : undefined;
  const shownActivity = activity && (!failedKey || !dismissed.includes(failedKey)) ? activity : undefined;
  const dismiss = (run: BotActivity) => setDismissed([failureKey(run)]);
  const working = !!shownActivity;
  const originals = new Map(messages.map(message => [message.id, message]));
  // The channel timeline names a `ticket-bot` author after its ticket; this ticket supplies the key.
  const channelMessages: ChannelMessage[] = messages.map(message => ({
    id: message.id, channelId: message.address?.channelId ?? '', authorId: message.authorId, authorKind: message.authorKind, text: message.text,
    cards: message.cards, createdAt: message.createdAt, ...(message.authorId === 'ticket-bot' && { ticketKey: key }),
  }));
  const entries = timelineEntries(channelMessages).map(entry => entry.message.cards?.length || !entry.message.text && originals.get(entry.message.id)?.sessions?.length
    ? { ...entry, continued: false } : entry);

  useLayoutEffect(() => {
    const parent = scrollParent(end.current);
    scroller.current = parent;
    if (!parent) return;
    if (atEnd.current) { parent.scrollTop = parent.scrollHeight; setUnseen(0); }
    else if (previous.current) setUnseen(count => count + Math.max(0, messages.length - previous.current));
    atEnd.current = nearBottom(parent);
    previous.current = messages.length;
  }, [latest, messages.length, working]);
  useEffect(() => {
    const onScroll = (event: Event) => {
      const parent = scroller.current;
      if (parent && (event.target === parent || parent.contains(event.target as Node))) {
        atEnd.current = nearBottom(parent);
        if (atEnd.current) setUnseen(0);
      }
    };
    if (typeof window?.addEventListener !== 'function') return;
    window.addEventListener('scroll', onScroll, true);
    return () => window.removeEventListener('scroll', onScroll, true);
  }, []);

  function openCard(message: ThreadMessage, target: ChannelPanelTarget) {
    if (target.view === 'evidence') return pushSidePanel({ ...target, generation });
    const address = message.address;
    if (address) return openChannelPanel(target.view === 'ticket' && target.card.kind === 'decision'
      ? { view: 'thread', channelId: address.channelId, threadRootId: address.threadRootId ?? address.messageId, messageId: address.messageId, generation }
      : { ...target, channelId: address.channelId, generation }, true);
  }

  function renderEntry(entry: TimelineEntry) {
    const { message, continued } = entry;
    const original = originals.get(message.id)!;
    const { event } = original;
    if (event?.kind === 'round') {
      const { session, absorbed, round } = event;
      const label = [`系统开工，第 ${round} 轮`, `${session.title} ${ticketSessionStatuses[session.status]}`, ...absorbed].join('，');
      return <TimelineDivider key={message.id}>
        <span role="separator" aria-label={label} title={[message.text, ...absorbed].join('\n')}
          className="inline-flex shrink-0 items-center gap-1 px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground">
          <Play className="size-3.5" aria-hidden="true" />{message.text}
        </span>
        <TicketSessionCard session={session} compact={compact} offline={!!offline} onOpen={onRevealSession} />
      </TimelineDivider>;
    }
    if (event) {
      // A failed CI line opens its command in the checks section. A folded repair record opens its full text in the record view.
      const reveal = eventReveal(event);
      const onClick = reveal ? () => onRevealCi(reveal) : event.kind === 'archived'
        ? () => pushSidePanel({ view: 'ticket-record', generation, ticketKey: key, messageId: original.id, name: message.text }) : undefined;
      const { icon, tone } = eventVisual(event);
      return <TimelineCapsule key={message.id} messageId={message.id} kind={event.kind} text={message.text} icon={icon} tone={tone} createdAt={message.createdAt} onClick={onClick} compact={compact}>
        {event.kind === 'session' && <TicketSessionCard session={event.session} compact={compact} offline={!!offline} onOpen={onRevealSession} />}
      </TimelineCapsule>;
    }
    const author = original.authorName ?? message.authorId;
    const hasDecision = message.cards?.some(card => card.kind === 'decision');
    return <MessageRow key={message.id} message={message} author={author} continued={continued} botTag layout="stacked" hideText={hasDecision}
      actions={compact || !message.text ? undefined : <CopyMessage text={message.text} />}
      onOptions={compact && message.text ? () => setSelected(original) : undefined}>
      {message.cards && message.cards.length > 0 && <div className="mt-1.5 grid max-w-xl gap-2">
        {message.cards.map((card, index) => <div key={index}>
          <RichCard card={card} channelId={original.address?.channelId ?? ''}
          messageId={original.address?.messageId ?? message.id} cardIndex={original.address?.cardIndex ?? index}
          text={card.kind === 'decision' ? message.text : undefined}
          evidence={card.kind === 'decision' && card.ticketKey?.toUpperCase() === key && <TicketDecisionEvidence runtime={runtime} generation={generation} ticket={ticket} />}
          disabled={!!offline} onOpen={target => openCard(original, target)}
          onAction={onCardAction} /></div>)}
      </div>}
      {original.attachments?.length ? <TicketMessageMedia message={original} ticketKey={key} attachments={[...attachments]} /> : null}
      {!!original.sessions?.length && <div className="mt-1.5 flex flex-wrap gap-1.5">
        {original.sessions.map(session => <TicketSessionCard key={`${session.sessionId}:${session.title}`} session={session} compact={compact} offline={!!offline} onOpen={onRevealSession} />)}
      </div>}
    </MessageRow>;
  }

  const blocks = fold(entries, id => {
    const event = originals.get(id)?.event;
    return !!event && event.kind !== 'round';
  });
  return <section aria-label="Thread" className="flex min-w-0 flex-1 flex-col">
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
        const toggleClass = cn('min-h-11 text-xs text-primary hover:underline', compact ? 'px-4' : 'px-5');
        return [first.day && <DayDivider key={`day-${blockIndex}`} label={first.day} />,
          hidden > 0 && <li key={`more-${blockIndex}`} className="flex justify-center"><button type="button" aria-expanded={false} className={toggleClass}
            onClick={() => setUnfolded(ids => [...ids, first.message.id])}>展开 {hidden} 条系统事件</button></li>,
          ...shown.map(renderEntry),
          open && run.length >= FOLD_THRESHOLD && <li key={`less-${blockIndex}`} className="flex justify-center"><button type="button" aria-expanded="true" className={toggleClass}
            onClick={() => setUnfolded(ids => ids.filter(id => id !== first.message.id))}>收起系统事件</button></li>];
      })}
      {shownActivity && <BotActivityRow run={shownActivity} name="单据助手" onDismiss={dismiss} />}
      <li ref={end} aria-hidden="true" className="h-px" />
    </ol>
    {unseen > 0 && <div className="sticky bottom-3 h-0">
      <button type="button" className="absolute bottom-full left-1/2 inline-flex min-h-11 -translate-x-1/2 items-center gap-1.5 rounded-md bg-primary px-4 text-xs text-primary-foreground"
        onClick={() => { const parent = scroller.current; if (parent) parent.scrollTop = parent.scrollHeight; atEnd.current = true; setUnseen(0); }}>
        <ArrowDown className="size-3.5" aria-hidden="true" />有 {unseen} 条新消息
      </button>
    </div>}
    {selected && <ActionSheet title="消息操作" open onOpenChange={open => { if (!open) setSelected(null); }}>
      <button className={sheetAction} onClick={() => { void copyToClipboard(selected.text!, '已复制消息').catch(() => undefined); setSelected(null); }}>复制消息</button>
    </ActionSheet>}
  </section>;
}
