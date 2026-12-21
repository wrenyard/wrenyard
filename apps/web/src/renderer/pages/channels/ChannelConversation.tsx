import { useLayoutEffect, useRef, useState } from 'react';
import { useShellLayout } from '../../lib/layout';
import { queryOptions, replaceEqualDeep, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { ChannelBotActivity, ChannelCardActionParams, ChannelMessageListResult, ChannelRecord, ChannelThreadListResult } from '@wrenyard/protocol/channel';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { externalChatTypeLabel, platformLabel } from '../../lib/connector-labels';
import { requestFailure } from '../../lib/offline-owner';
import { transport } from '../../lib/node-transport';
import { mergeMessages } from '../../lib/workspace-writes';
import { openChannelPanel } from '../../lib/side-panel';
import { ticketMentions } from '../../lib/ticket-refs';
import { useTicketSummaries } from '../../lib/ticket-queries';
import type { Workspace } from '../../app/useWorkspace';
import { TicketDecisionEvidence, TicketEvidenceThumbnail } from '../tickets/EvidenceGallery';
import { ChannelComposer, channelMembers } from './ChannelComposer';
import { BotActivityRow, failureKey } from './ChannelReplyStatus';
import { ChannelTimeline, type ChannelTickets } from './ChannelTimeline';

interface ConversationProps {
  api: WorkspaceBridge['channel'];
  ticketRuntime?: WorkspaceBridge['ticket']['runtime'];
  ticketApi?: WorkspaceBridge['ticket'];
  generation: number;
  channel: ChannelRecord;
  members: readonly { id: string; name: string }[];
  ticketsByKey?: ChannelTickets;
  threadRootId?: string;
  messageId?: string;
}

export function WorkspaceConversation({ api, workspace, channel, threadRootId, messageId }: {
  api: WorkspaceBridge; workspace: Workspace; channel: ChannelRecord; threadRootId?: string; messageId?: string;
}) {
  return <ChannelConversation api={api.channel} ticketApi={api.ticket} ticketRuntime={api.ticket.runtime} generation={workspace.generation}
    channel={channel} threadRootId={threadRootId} messageId={messageId} members={channelMembers(channel, workspace.bots.data?.bots ?? [])} />;
}

function feedKey(generation: number, channelId: string) {
  return ['workspace', generation, 'messages', channelId];
}

/** Scrolling above this distance from the top reads the earlier page. */
const OLDER_PAGE_MARGIN = 200;
export type ConversationResult = ChannelMessageListResult & { totalReplies?: number };

/**
 * Commit `next` over the feed shown so far. A result that already holds every message shown, such as a page read
 * with `before` or a sent message, passes as it is. A newest page keeps the history paged in before it when it reaches
 * back to that history. When it does not, the history is dropped and read again on demand, as on a first entry.
 */
export function withNewestPage(loaded: ConversationResult | undefined, next: ConversationResult): ConversationResult {
  if (!loaded) return next;
  const covered = new Set(next.messages.map(message => message.id));
  const kept = loaded.messages.filter(message => !covered.has(message.id));
  if (kept.length === 0) return next;
  const first = next.messages[0];
  const firstAt = loaded.messages.findIndex(message => message.id === first?.id);
  // The page starts beyond the history shown. Kept, that history would leave a gap that paging up can never read.
  // Only a message newer than the page, one sent but not yet in it, stays after the page.
  if (firstAt < 0) {
    const newer = first ? kept.filter(message => message.createdAt >= first.createdAt) : kept;
    const newerIds = new Set(newer.map(message => message.id));
    return newer.length === 0 ? next : { ...next, messages: mergeMessages(next.messages, newer),
      threads: [...next.threads, ...loaded.threads.filter(thread => newerIds.has(thread.threadRootId))] };
  }
  // History paged in earlier stays in front of the newest page and keeps saying whether messages remain before it.
  // A message sent but not yet in the page is not history: the page alone decides, and the message follows it.
  const earlier = kept.filter(message => loaded.messages.indexOf(message) < firstAt);
  const later = kept.filter(message => loaded.messages.indexOf(message) > firstAt);
  return { ...next, hasMore: earlier.length > 0 ? loaded.hasMore : next.hasMore,
    messages: mergeMessages(earlier, [...next.messages, ...later]),
    threads: [...loaded.threads.filter(thread => !covered.has(thread.threadRootId)), ...next.threads] };
}

/**
 * The newest page commits over the feed shown so far, at the moment of the commit. Equal data keeps its reference, as with
 * the default sharing. The sharing hook is typed for any query; this one always caches a feed.
 */
function commitNewestPage(loaded: unknown, page: unknown): unknown {
  return replaceEqualDeep(loaded, withNewestPage(loaded as ConversationResult | undefined, page as ConversationResult));
}

/** A page read with `before` extends the feed upwards. It comes first in append order, so it also comes first among messages of one instant. */
export function withOlderPage(loaded: ConversationResult, page: ConversationResult): ConversationResult {
  return { ...loaded, hasMore: page.hasMore, messages: mergeMessages(page.messages, loaded.messages), threads: [...page.threads, ...loaded.threads] };
}

/** Read the page before the oldest message shown and add it to the feed. Resolves to the feed, or to nothing when no earlier page remains. */
export async function loadOlderMessages(api: ConversationProps['api'], client: QueryClient, generation: number, channelId: string, threadRootId?: string) {
  const key = feedKey(generation, channelId);
  const queryKey = threadRootId ? [...key, threadRootId] : key;
  const loaded = client.getQueryData<ConversationResult>(queryKey);
  const before = threadRootId ? loaded?.messages[1]?.id : loaded?.messages[0]?.id;
  if (!loaded || !before || !loaded.hasMore) return undefined;
  let normalized: ConversationResult;
  if (threadRootId) {
    const page = await api.thread.list({ channelId, threadRootId, before }) as ChannelThreadListResult;
    normalized = { messages: [page.root, ...page.replies], threads: [], hasMore: page.hasMore, totalReplies: page.totalReplies, activeRuns: page.activeRuns };
  } else {
    normalized = await api.message.list({ channelId, before });
  }
  return client.setQueryData<ConversationResult>(queryKey, feed => feed && withOlderPage(feed, normalized));
}

export function conversationQuery(api: ConversationProps['api'], generation: number, channelId: string, threadRootId?: string) {
  const key = feedKey(generation, channelId);
  // Each read returns the newest page alone. It is committed over the feed shown so far, which keeps the history paged in.
  return queryOptions<ConversationResult>({
    queryKey: threadRootId ? [...key, threadRootId] : key,
    structuralSharing: commitNewestPage,
    queryFn: async (): Promise<ConversationResult> => {
      if (threadRootId) {
        const thread = await api.thread.list({ channelId, threadRootId }) as ChannelThreadListResult;
        return { messages: [thread.root, ...thread.replies], threads: [], hasMore: thread.hasMore, totalReplies: thread.totalReplies, activeRuns: thread.activeRuns };
      }
      return api.message.list({ channelId });
    },
    refetchInterval: query => query.state.data?.activeRuns?.some(run => run.status !== 'failed') ? 1000 : 30_000,
  });
}

export function postChannelMessage(api: ConversationProps['api'], channelId: string, text: string, threadRootId?: string, uploads?: string[]) {
  const post = { channelId, authorId: 'user', authorKind: 'user' as const, text, ...(uploads?.length && { uploads }) };
  return threadRootId ? api.thread.reply({ ...post, threadRootId }) : api.message.post(post);
}

export function ChannelConversation({ api, ticketApi, ticketRuntime, generation, channel, threadRootId, messageId, members, ticketsByKey }: ConversationProps) {
  const compact = useShellLayout() === 'compact';
  const [unseen, setUnseen] = useState(false);
  const channelId = channel.id;
  const root = ['workspace', generation];
  const messagesKey = feedKey(generation, channelId);
  const query = useQuery(conversationQuery(api, generation, channelId, threadRootId));
  // The tickets the cards name and the keys the prose mentions are read in one batch; a key the board holds becomes a link.
  const keys = [...new Set(query.data?.messages.flatMap(message => [
    ...(message.cards?.flatMap(card => card.ticketKey ? [card.ticketKey.toUpperCase()] : []) ?? []),
    ...ticketMentions(message.text),
  ]))].sort();
  const references = useTicketSummaries(ticketApi, generation, { keys }, keys.length > 0 && !ticketsByKey);
  const ticketReferences = ticketsByKey ?? new Map(references.data?.map(ticket => [ticket.key, ticket]));
  const [dismissed, setDismissed] = useState<string[]>([]);
  const runs = query.data?.activeRuns ?? [];
  const failures = runs.filter(run => run.status === 'failed').map(failureKey);
  const shown = runs.filter(run => run.status !== 'failed' || !dismissed.includes(failureKey(run)));
  // A root project Owner is shown under its channel name, as in the message list.
  const botName = (id: string) => channel.rootProject && id === channel.ownerBotId ? `#${channel.rootProject}` : members.find(member => member.id === id)?.name ?? id;
  const dismiss = (run: ChannelBotActivity) => setDismissed(previous => failures.filter(key => key === failureKey(run) || previous.includes(key)));
  const cache = useQueryClient();
  const scroll = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const latest = query.data?.messages.at(-1)?.id;
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el) return;
    if (atEnd.current) el.scrollTop = el.scrollHeight;
    else if (compact && latest) setUnseen(true);
  }, [latest, compact]);
  const oldest = threadRootId ? query.data?.messages[1]?.id ?? query.data?.messages[0]?.id : query.data?.messages[0]?.id;
  const hasMore = query.data?.hasMore ?? false;
  /** The first row on screen when an earlier page was requested. It stays in place once that page lands above it. */
  const anchor = useRef<{ node: Element; top: number } | undefined>(undefined);
  // One page is read at a time. The flag is set at once: the scroll events of one gesture all arrive before a render.
  // The conversation is mounted per channel, so the flag never carries over to the next one.
  const pendingOlder = useRef(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  useLayoutEffect(() => {
    const el = scroll.current;
    const held = anchor.current;
    // Only the earlier page moves the anchor row down. A newest page that keeps it the oldest message leaves the anchor for the page still coming.
    if (!el || !held || held.node.getAttribute('data-message-id') === oldest) return;
    anchor.current = undefined;
    el.scrollTop += held.node.getBoundingClientRect().top - held.top;
  }, [oldest]);
  // A page shorter than the viewport cannot be scrolled up: read the next one.
  useLayoutEffect(() => {
    const el = scroll.current;
    if (el?.clientHeight && el.scrollHeight <= el.clientHeight) void loadOlder();
  }, [oldest, latest, hasMore]);
  async function loadOlder() {
    const first = oldest ? scroll.current?.querySelector(`[data-message-id="${CSS.escape(oldest)}"]`) : undefined;
    if (!first || pendingOlder.current || !hasMore) return;
    pendingOlder.current = true;
    setLoadingOlder(true);
    anchor.current = { node: first, top: first.getBoundingClientRect().top };
    const applied = await loadOlderMessages(api, cache, generation, channelId, threadRootId).catch(() => undefined);
    if (!applied) anchor.current = undefined;
    pendingOlder.current = false;
    setLoadingOlder(false);
  }
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!compact || !el) return;
    const observer = new ResizeObserver(() => { if (atEnd.current) el.scrollTop = el.scrollHeight; });
    observer.observe(el);
    return () => observer.disconnect();
  }, [compact]);
  const linkedMessage = useRef(messageId ?? (typeof window === 'undefined' ? '' : window.location.hash.slice(1)));
  useLayoutEffect(() => {
    if (!latest || !linkedMessage.current) return;
    const el = scroll.current?.querySelector(`[data-message-id="${CSS.escape(linkedMessage.current)}"]`);
    if (el) { linkedMessage.current = ''; el.scrollIntoView({ block: 'center' }); }
  }, [latest]);
  async function send(text: string, uploads?: string[]) {
    transport.checkWorkspace(generation);
    await postChannelMessage(api, channelId, text, threadRootId, uploads);
    setDismissed(failures);
    atEnd.current = true;
    void cache.invalidateQueries({ queryKey: messagesKey }, { cancelRefetch: false });
  }
  async function act(params: ChannelCardActionParams) {
    const { card } = await api.card.action(params);
    if (card.kind === 'decision') {
      await cache.cancelQueries({ queryKey: messagesKey });
      cache.setQueriesData<ChannelMessageListResult>({ queryKey: messagesKey }, feed => feed && ({ ...feed,
        messages: feed.messages.map(message => message.id === params.messageId && message.cards ? { ...message,
          cards: message.cards.map((item, index) => index === (params.cardIndex ?? 0) ? card : item),
        } : message),
      }));
    }
    await Promise.all([messagesKey, [...root, 'channels']].map(queryKey => cache.invalidateQueries({ queryKey })));
  }
  const empty = query.data && query.data.messages.length === 0;
  const readOnly = Boolean(channel.external);
  const activity = shown.map(run => <BotActivityRow key={run.botId} run={run} name={botName(run.botId)} onDismiss={dismiss} />);
  return <>
    <div data-page-scroller="" className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]" ref={scroll} onScroll={({ currentTarget: el }) => {
      atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
      if (atEnd.current) setUnseen(false);
      else if (el.scrollTop < OLDER_PAGE_MARGIN) void loadOlder();
    }}>
      {/* The slot keeps its height whether or not a page is being read, so asking for one moves nothing the reader sees. */}
      {loadingOlder || hasMore ? <p role="status" className="h-8 px-5 text-center text-xs leading-8 text-muted-foreground">{loadingOlder ? '正在读取更早的消息…' : ''}</p> : null}
      {query.isPending && <div role="status" className="space-y-4 px-5 py-6" aria-label="正在读取消息…">
        {[0, 1, 2].map(row => <div key={row} className="flex gap-3">
          <span className="size-8 rounded-lg bg-surface-container" />
          <span className="flex-1 space-y-2 pt-1"><span className="block h-3 w-28 rounded-sm bg-surface-container" /><span className="block h-3 w-3/4 rounded-sm bg-surface-container-low" /></span>
        </div>)}
        <span className="sr-only">正在读取消息…</span>
      </div>}
      {query.isError && <p role="alert" data-surface="inset" className="m-5 rounded-lg bg-surface-container-low px-3 py-2 text-sm text-destructive">{requestFailure(query.error, '读取消息失败：')}</p>}
      {empty && shown.length === 0 && <div className="flex h-full flex-col items-center justify-center gap-2 px-6 py-12 text-center">
        <span className="inline-flex size-11 items-center justify-center rounded-lg bg-surface-container text-lg text-muted-foreground">#</span>
        <p className="text-sm font-medium">{readOnly ? channel.name : threadRootId ? '还没有回复' : `#${channel.name} 的开端`}</p>
        <p className="max-w-xs text-xs text-muted-foreground">{readOnly ? '暂无外部消息。外部平台收到的对话将同步显示在这里（只读）。' : channel.rootProject ? '暂无消息 · 在下方输入即可向频道发消息。' : '暂无消息 · 在下方输入，使用 @ 呼叫频道里的机器人。'}</p>
      </div>}
      {query.data && (!empty || shown.length > 0) && <ChannelTimeline {...query.data} threadRootId={threadRootId} readOnly={readOnly} members={members} ticketsByKey={ticketReferences}
        renderDecisionEvidence={(key, meta) => (ticketApi || meta) && <TicketDecisionEvidence api={ticketApi} runtime={ticketRuntime} generation={generation} ticket={{ key, meta }} />}
        renderTicketThumbnail={(key, meta) => (ticketApi || meta) && <TicketEvidenceThumbnail api={ticketApi} runtime={ticketRuntime} generation={generation} ticket={{ key, meta }} />}
        onAction={act} onOpen={target => openChannelPanel({ ...target, channelId, generation }, Boolean(threadRootId))} tail={activity} />}
    </div>
    {readOnly ? <div data-readonly-notice="" className="shrink-0 border-t border-border/60 bg-surface-container-low/50 px-5 py-2.5 text-xs text-muted-foreground">
      来自外部平台（{platformLabel(channel.external!.platform)} · {externalChatTypeLabel(channel.external!.chatType)}）的对话，网页端仅支持只读查看。
    </div> : <div className={compact ? 'sticky bottom-0 shrink-0 bg-surface-canvas px-3 pt-1 pb-(--composer-padding)' : threadRootId ? 'shrink-0 px-3 pt-1 pb-3' : 'shrink-0 px-5 pt-1 pb-4'}>
      {compact && unseen && <button type="button" className="absolute bottom-full left-1/2 mb-3 min-h-11 -translate-x-1/2 rounded-md bg-primary px-4 text-primary-foreground" onClick={() => {
        if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
        atEnd.current = true; setUnseen(false);
      }}>↓ 新消息</button>}
      <ChannelComposer members={members} compact={Boolean(threadRootId)} label={threadRootId ? '回复 Thread' : `发送到 #${channel.name}`}
        placeholder={threadRootId ? '回复 Thread…' : `发送到 #${channel.name}`}
        upload={file => {
          transport.checkWorkspace(generation);
          return api.attachment.upload({ channelId, ...file });
        }} onSend={send} />
    </div>}
  </>;
}
