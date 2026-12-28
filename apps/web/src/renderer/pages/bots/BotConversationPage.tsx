import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Info, Search, TriangleAlert } from 'lucide-react';
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react';
import { createPortal } from 'react-dom';
import { cn } from 'cn';
import type { ChannelMessage } from '@wrenyard/protocol/channel';
import type { BotActivity } from '@wrenyard/protocol/common';
import type { SessionFile } from '@wrenyard/protocol/session';
import { ActionSheet, sheetAction } from '@/renderer/app/mobile/ActionSheet';
import { attachmentFileIdentity } from '@/renderer/components/markdown';
import { MediaAttachments, fromSessionFile } from '@/renderer/components/conversation/MediaAttachments';
import { buildMessageTimeline } from '@/renderer/components/conversation/MessageTimeline';
import { PageHeader, PageTitle } from '@/renderer/components/page';
import { useColumnHeaderSlot, useColumnPage } from '@/renderer/lib/column-header';
import { userSpeakerLabel } from '@/renderer/lib/conversation/describe';
import { fold } from '@/renderer/lib/conversation/fold';
import { shell } from '@/renderer/lib/desktop';
import { useShellLayout } from '@/renderer/lib/layout';
import { getSessionBridge } from '@/renderer/lib/session';
import { openSidePanel, useSidePanelState } from '@/renderer/lib/side-panel';
import { useTicketSummaries } from '@/renderer/lib/ticket-queries';
import { ticketMentions, type TicketLinkSource } from '@/renderer/lib/ticket-refs';
import type { AgentBot, AgentSearchMessageMatch } from '@/shell-contract';
import { useAgentEvents } from '../agents/queries';
import { BotActivityRow, failureKey } from '../channels/ChannelReplyStatus';
import { CopyMessage, DayDivider, MessageRow, dayLabel } from '../channels/ChannelTimeline';
import { copyToClipboard } from '../channels/shell-actions';
import { BotAvatar } from '@/renderer/components/bot-avatar';
import { BotComposer, type BotComposerHandle, type BotDraftPrefillConflict } from './BotComposer';
import { BotConversationSearchBar } from './BotConversationSearchBar';

/** Consecutive messages by one author inside this window collapse under one header (matches ChannelTimeline). */
const GROUP_WINDOW_MS = 5 * 60 * 1000;
/** Scrolling above this distance from the top reveals an older history slice. */
const OLDER_SLICE_MARGIN = 200;
/** Initial rendered tail window size; older messages reveal on upward scroll or search jump. */
const INITIAL_VISIBLE_MESSAGES = 80;
/** Number of older messages revealed per scroll-up gesture. */
const OLDER_SLICE_STEP = 60;
const HIGHLIGHT_DURATION_MS = 2500;
const MAX_SAVED_SCROLL_POSITIONS = 64;

interface SavedScrollPosition {
  scrollTop: number;
  atEnd: boolean;
  visibleCount?: number;
  sessionId?: string;
}

const dmScrollsByClient = new WeakMap<QueryClient, Map<string, SavedScrollPosition>>();

function dmScrollStore(client: QueryClient): Map<string, SavedScrollPosition> {
  let store = dmScrollsByClient.get(client);
  if (!store) {
    store = new Map();
    dmScrollsByClient.set(client, store);
  }
  return store;
}

function dmScrollKey(generation: number, botId: string): string {
  return `${generation}:${botId}`;
}

function readSavedDmScroll(
  client: QueryClient,
  generation: number,
  botId: string,
  sessionId?: string,
): SavedScrollPosition | undefined {
  const saved = dmScrollStore(client).get(dmScrollKey(generation, botId));
  if (!saved) return undefined;
  if (saved.sessionId !== undefined && sessionId !== undefined && saved.sessionId !== sessionId) {
    return undefined;
  }
  return saved;
}

function clearSavedDmScroll(client: QueryClient, generation: number, botId: string): void {
  dmScrollStore(client).delete(dmScrollKey(generation, botId));
}

function writeSavedDmScroll(client: QueryClient, generation: number, botId: string, position: SavedScrollPosition): void {
  const store = dmScrollStore(client);
  const key = dmScrollKey(generation, botId);
  store.delete(key);
  store.set(key, position);
  if (store.size > MAX_SAVED_SCROLL_POSITIONS) {
    const oldestKey = store.keys().next().value;
    if (oldestKey !== undefined) store.delete(oldestKey);
  }
}

function isScrollerVisible(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    if (node.style.display === 'none' || node.className === 'hidden') return false;
  }
  return true;
}

function measureAtEnd(el: HTMLElement, fallback: boolean): boolean {
  if (el.scrollHeight === 0 && el.clientHeight === 0) {
    return el.scrollTop > 0 ? false : fallback;
  }
  return el.scrollHeight - el.scrollTop - el.clientHeight < 32;
}

function applyScrollPosition(el: HTMLElement, saved: SavedScrollPosition): boolean {
  if (saved.atEnd) {
    el.scrollTop = el.clientHeight > 0 ? Math.max(0, el.scrollHeight - el.clientHeight) : el.scrollHeight;
    return el.scrollHeight > 0;
  }
  el.scrollTop = saved.scrollTop;
  if (saved.scrollTop > 0 && el.scrollTop === 0 && el.scrollHeight <= el.clientHeight) return false;
  return true;
}

function dayKey(time: number): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function findMessageAnchorElement(container: HTMLElement | null, targetId: string): HTMLElement | null {
  if (!container || !targetId) return null;
  const escaped = CSS.escape(targetId);
  return container.querySelector<HTMLElement>(`[data-message-id="${escaped}"], [data-dm-seq="${escaped}"]`);
}

interface DmTimelineItem {
  reactKey: string;
  message: ChannelMessage;
  author: string;
  avatarBot?: AgentBot;
  dmSeq?: string;
  alertId?: string;
  seq?: number;
  userAttachments?: readonly SessionFile[];
  isReply: boolean;
}

interface PendingJumpTarget {
  targetId: string;
  behavior: 'auto' | 'smooth';
}

export interface BotConversationPageProps {
  bot: AgentBot;
  /** Full bot list for cross-bot @mention candidates and avatar/name resolution. */
  bots?: readonly AgentBot[];
  /** Optional fallback bot id -> display name map. */
  botNames?: ReadonlyMap<string, string>;
  draft: string;
  onDraftChange: (value: string) => void;
  /** True when rendered inside the main workspace column (uses PageHeader / MobileTopBar slots). */
  column?: boolean;
  /** Optional shell column actions (e.g. expand collapsed channel directory). */
  actions?: ReactNode;
  /** Workspace generation; enables ticket auto-linking and side panel scoping. */
  generation?: number;
  /** Deep-link message anchor (`alert:<wakeId>` or `dm-seq:<seq>`). */
  messageId?: string;
  jumpKey?: string;
  /** External draft prefill payload (e.g. from routine edit route navigation). */
  prefill?: { text: string; key?: string | number; conflict?: BotDraftPrefillConflict };
  /** Optional imperative handle to prefill or focus the composer. */
  composerRef?: Ref<BotComposerHandle>;
}

/**
 * Unified bot private conversation view: clean ID-free header (avatar, display
 * name -> bot profile, search button), embedded history search with smooth
 * scroll & 2.5s highlight, channel-unified message stream (`MessageRow`,
 * `DayDivider`, 5-minute same-author folding, hover copy, `ChannelMarkdown`,
 * ticket auto-links, attachments, `BotActivityRow`, unread scroll-to-bottom
 * capsule), and `BotComposer` with private `@其他 BOT` mentions and external
 * draft prefill.
 */
export function BotConversationPage({
  bot,
  bots,
  botNames,
  draft,
  onDraftChange,
  column = false,
  actions,
  generation = 0,
  messageId,
  jumpKey,
  prefill,
  composerRef,
}: BotConversationPageProps) {
  const compact = useShellLayout() === 'compact';
  const columnPage = useColumnPage();
  const mobileTitleSlot = useColumnHeaderSlot(columnPage, 'title');
  const mobileActionSlot = useColumnHeaderSlot(columnPage, 'mobileAction');

  const cache = useQueryClient();
  const panel = useSidePanelState();
  const panelOpen = panel.stack.length > 0;
  const panelFullscreen = panel.fullscreen;

  const { events, activeRuns, refresh } = useAgentEvents(bot.id, bot.sessionId, generation);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const failures = activeRuns.filter((run) => run.status === 'failed').map(failureKey);
  const shownRuns = activeRuns.filter((run) => run.status !== 'failed' || !dismissed.includes(failureKey(run)));
  const dismissRun = (run: BotActivity) => setDismissed((previous) => failures.filter((key) => key === failureKey(run) || previous.includes(key)));

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchFocusToken, setSearchFocusToken] = useState(0);
  const [mobileMenuMessage, setMobileMenuMessage] = useState<ChannelMessage | null>(null);
  const [unseenCount, setUnseenCount] = useState(0);
  const [highlightedAnchor, setHighlightedAnchor] = useState<string | undefined>(undefined);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const conversationScope = dmScrollKey(generation, bot.id);
  const initialSaved = readSavedDmScroll(cache, generation, bot.id, bot.sessionId);

  // Reset per-bot transient UI state when switching bots/generations or rotating sessions in place.
  const [visibleCount, setVisibleCount] = useState(() =>
    Math.max(INITIAL_VISIBLE_MESSAGES, initialSaved?.visibleCount ?? INITIAL_VISIBLE_MESSAGES),
  );
  const previousUiScopeRef = useRef({ scope: conversationScope, sessionId: bot.sessionId });
  if (previousUiScopeRef.current.scope !== conversationScope) {
    previousUiScopeRef.current = { scope: conversationScope, sessionId: bot.sessionId };
    setVisibleCount(Math.max(INITIAL_VISIBLE_MESSAGES, initialSaved?.visibleCount ?? INITIAL_VISIBLE_MESSAGES));
    setSearchOpen(false);
    setUnseenCount(0);
    setHighlightedAnchor(undefined);
    setDismissed([]);
  } else if (
    previousUiScopeRef.current.sessionId !== undefined
    && bot.sessionId !== undefined
    && previousUiScopeRef.current.sessionId !== bot.sessionId
  ) {
    previousUiScopeRef.current = { scope: conversationScope, sessionId: bot.sessionId };
    setVisibleCount(INITIAL_VISIBLE_MESSAGES);
    setUnseenCount(0);
    setHighlightedAnchor(undefined);
    setDismissed([]);
  } else if (previousUiScopeRef.current.sessionId === undefined && bot.sessionId !== undefined) {
    previousUiScopeRef.current = { scope: conversationScope, sessionId: bot.sessionId };
  }

  useEffect(() => () => {
    if (highlightTimerRef.current !== undefined) clearTimeout(highlightTimerRef.current);
  }, []);

  const botsById = useMemo(() => {
    const map = new Map<string, AgentBot>();
    for (const entry of bots ?? []) map.set(entry.id, entry);
    map.set(bot.id, bot);
    return map;
  }, [bots, bot]);

  const resolvedBotNames = useMemo(() => {
    const map = new Map<string, string>(botNames);
    for (const entry of bots ?? []) map.set(entry.id, entry.name);
    map.set(bot.id, bot.name);
    return map;
  }, [botNames, bots, bot]);

  const foldSessionKey = `${generation}:${bot.sessionId ?? `bot:${bot.id}`}`;
  const model = useMemo(() => fold(events, [], { sessionId: foldSessionKey }), [events, foldSessionKey]);

  const taskAttachments = useMemo(() => {
    const files = new Map<string, SessionFile>();
    for (const turn of model.turns) {
      for (const action of turn.actions) {
        for (const file of action.files ?? []) {
          if (file.source !== 'task') continue;
          const identity = attachmentFileIdentity(file);
          if (!files.has(identity)) files.set(identity, file);
        }
      }
    }
    return [...files.values()];
  }, [model.turns]);

  const onReadAttachment = useCallback(async (file: SessionFile): Promise<string | undefined> => {
    if (!bot.sessionId) return undefined;
    try {
      const result = await getSessionBridge().mediaRead({ sessionId: bot.sessionId, path: file.path });
      return result.dataUrl;
    } catch {
      return undefined;
    }
  }, [bot.sessionId]);

  const onRevealAttachment = useCallback((file: SessionFile): void => {
    if (!bot.sessionId) return;
    void getSessionBridge().revealMedia({ sessionId: bot.sessionId, path: file.path }).catch(() => undefined);
  }, [bot.sessionId]);

  const markdownAttachments = useMemo(() => (
    bot.sessionId && taskAttachments.length > 0
      ? {
        attachments: taskAttachments,
        attachmentSessionId: bot.sessionId,
        onReadAttachment,
        onRevealAttachment,
      }
      : undefined
  ), [bot.sessionId, taskAttachments, onReadAttachment, onRevealAttachment]);

  // Project folded turns into channel-style message entries preserving both
  // `alert:<wakeId>` (for final alert replies) and `dm-seq:<seq>` anchors.
  const allItems = useMemo<DmTimelineItem[]>(() => {
    const timeline = buildMessageTimeline(model.turns, []).filter(
      (entry) => (entry.kind !== 'user' || entry.turn.user.text !== '' || (entry.turn.user.attachments?.length ?? 0) > 0)
        && !(entry.kind === 'reply' && entry.reply.tone === 'destructive'),
    );
    return timeline.flatMap<DmTimelineItem>((entry) => {
      if (entry.kind === 'pending') return [];
      if (entry.kind === 'user') {
        const senderBotId = entry.turn.user.sender?.botId;
        const seq = entry.turn.user.seq;
        const dmSeq = seq !== undefined ? `dm-seq:${seq}` : undefined;
        const author = userSpeakerLabel(entry.turn.user.sender, resolvedBotNames, entry.turn.user.origin);
        return [{
          reactKey: entry.id,
          message: {
            id: dmSeq ?? entry.id,
            channelId: `dm:${bot.id}`,
            authorId: senderBotId ?? 'user',
            authorKind: senderBotId ? 'bot' : 'user',
            text: entry.turn.user.text,
            createdAt: entry.at,
            ...(entry.turn.user.origin ? { origin: entry.turn.user.origin } : {}),
          },
          author,
          avatarBot: senderBotId ? botsById.get(senderBotId) : undefined,
          dmSeq,
          seq,
          userAttachments: entry.turn.user.attachments,
          isReply: false,
        }];
      }
      const seq = entry.reply.seq;
      const dmSeq = seq !== undefined ? `dm-seq:${seq}` : undefined;
      const isLastReply = entry.turn.replies.at(-1) === entry.reply;
      const alertId = isLastReply && entry.turn.wakeId ? `alert:${entry.turn.wakeId}` : undefined;
      return [{
        reactKey: entry.id,
        message: {
          id: alertId ?? dmSeq ?? entry.id,
          channelId: `dm:${bot.id}`,
          authorId: bot.id,
          authorKind: 'bot',
          text: entry.reply.text,
          createdAt: entry.at,
        },
        author: bot.name,
        avatarBot: bot,
        dmSeq,
        alertId,
        seq,
        isReply: true,
      }];
    });
  }, [model.turns, bot, botsById, resolvedBotNames]);

  // Batch-read all ticket keys mentioned across the DM messages.
  const ticketKeys = useMemo(
    () => [...new Set(allItems.flatMap((item) => ticketMentions(item.message.text)))].sort(),
    [allItems],
  );
  const ticketReferences = useTicketSummaries(
    generation > 0 ? shell?.ticket : undefined,
    generation,
    { keys: ticketKeys },
    ticketKeys.length > 0 && generation > 0,
  );
  const ticketLinks = useMemo<TicketLinkSource | undefined>(() => (
    ticketKeys.length > 0 && generation > 0
      ? {
        tickets: new Map(ticketReferences.data?.map((ticket) => [ticket.key, ticket])),
        open: (ticketKey) => {
          recordScroll(scrollRef.current);
          openSidePanel({ view: 'ticket', ticketKey, generation });
        },
      }
      : undefined
  ), [ticketKeys, generation, ticketReferences.data]);

  // Bounded rendered tail slice for smooth upward history loading.
  const startIndex = Math.max(0, allItems.length - visibleCount);
  const hasOlder = startIndex > 0;
  const visibleItems = useMemo(() => allItems.slice(startIndex), [allItems, startIndex]);

  // Compute DayDivider and 5-minute same-author folding across visible entries.
  const renderedRows = useMemo(() => {
    let previous: DmTimelineItem | undefined;
    let previousDay: string | undefined;
    const now = Date.now();
    return visibleItems.map((item) => {
      const time = Date.parse(item.message.createdAt);
      const valid = Number.isFinite(time);
      const currentDay = valid ? dayKey(time) : previousDay;
      const day = valid && currentDay !== previousDay ? dayLabel(time, now) : undefined;
      const gap = previous ? time - Date.parse(previous.message.createdAt) : Infinity;
      const continued = Boolean(
        previous
        && !day
        && previous.message.authorId === item.message.authorId
        && previous.message.authorKind === item.message.authorKind
        && previous.author === item.author
        && gap >= 0
        && gap < GROUP_WINDOW_MS,
      );
      previous = item;
      previousDay = currentDay;
      return { item, continued, day };
    });
  }, [visibleItems]);

  // Scroll container, saved reading position, older-history anchor, and unseen tail tracking.
  const scrollRef = useRef<HTMLDivElement>(null);
  const atEndRef = useRef(initialSaved ? initialSaved.atEnd : true);
  const savedPositionRef = useRef<SavedScrollPosition | undefined>(initialSaved);
  const pendingRestoreRef = useRef<SavedScrollPosition | undefined>(initialSaved);
  const restoringRef = useRef(false);
  const visibleCountRef = useRef(visibleCount);
  const botSessionIdRef = useRef(bot.sessionId);
  const olderAnchorRef = useRef<{ node: Element; top: number } | undefined>(undefined);
  const seenTailCountRef = useRef(0);
  const latestKey = allItems.at(-1)?.reactKey;
  const previousLatestKeyRef = useRef<string | undefined>(undefined);

  useLayoutEffect(() => {
    visibleCountRef.current = visibleCount;
    botSessionIdRef.current = bot.sessionId;
  }, [visibleCount, bot.sessionId]);

  // Dual anchor jump state (prop deep-link `messageId` AND embedded search match).
  const pendingJumpRef = useRef<PendingJumpTarget | undefined>(
    messageId ? { targetId: messageId, behavior: 'auto' } : undefined,
  );
  const jumpSignature = `${messageId ?? ''}\u0000${jumpKey ?? ''}`;
  const lastJumpSignatureRef = useRef(jumpSignature);
  if (lastJumpSignatureRef.current !== jumpSignature) {
    lastJumpSignatureRef.current = jumpSignature;
    pendingJumpRef.current = messageId ? { targetId: messageId, behavior: 'auto' } : undefined;
  }

  function recordScroll(el: HTMLElement | null) {
    if (!el || !isScrollerVisible(el)) return;
    const nextAtEnd = measureAtEnd(el, atEndRef.current);
    atEndRef.current = nextAtEnd;
    const next: SavedScrollPosition = {
      scrollTop: el.scrollTop,
      atEnd: nextAtEnd,
      visibleCount: nextAtEnd ? INITIAL_VISIBLE_MESSAGES : visibleCountRef.current,
      sessionId: botSessionIdRef.current,
    };
    savedPositionRef.current = next;
    writeSavedDmScroll(cache, generation, bot.id, next);
  }

  function restoreScroll(el: HTMLElement | null, target: SavedScrollPosition | undefined): boolean {
    if (!el || !target || !isScrollerVisible(el) || pendingJumpRef.current) return false;
    restoringRef.current = true;
    const applied = applyScrollPosition(el, target);
    atEndRef.current = target.atEnd;
    restoringRef.current = false;
    return applied;
  }

  const triggerHighlight = useCallback((anchorId: string) => {
    setHighlightedAnchor(anchorId);
    if (highlightTimerRef.current !== undefined) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = undefined;
      setHighlightedAnchor((current) => (current === anchorId ? undefined : current));
    }, HIGHLIGHT_DURATION_MS);
  }, []);

  const requestJump = useCallback((targetId: string, behavior: 'auto' | 'smooth') => {
    pendingJumpRef.current = { targetId, behavior };
    pendingRestoreRef.current = undefined;
    atEndRef.current = false;

    const index = allItems.findIndex(
      (item) => item.message.id === targetId || item.dmSeq === targetId || item.alertId === targetId,
    );
    if (index >= 0) {
      if (index < startIndex) {
        // Expand the rendered slice to include the target historical message plus a small buffer.
        setVisibleCount(allItems.length - Math.max(0, index - 10));
        return;
      }
      const el = findMessageAnchorElement(scrollRef.current, targetId);
      if (el) {
        pendingJumpRef.current = undefined;
        el.scrollIntoView(behavior === 'smooth' ? { block: 'center', behavior: 'smooth' } : { block: 'center' });
        recordScroll(scrollRef.current);
        triggerHighlight(targetId);
      }
      return;
    }
    // Message not yet in loaded events; ask `useAgentEvents` to catch up immediately.
    refresh();
  }, [allItems, startIndex, refresh, triggerHighlight]);

  const handleSelectSearchMatch = useCallback((match: AgentSearchMessageMatch) => {
    requestJump(match.messageId, 'smooth');
  }, [requestJump]);

  // Execute pending jumps whenever items or rendered slice updates.
  useLayoutEffect(() => {
    const pending = pendingJumpRef.current;
    if (!pending || allItems.length === 0) return;
    const index = allItems.findIndex(
      (item) => item.message.id === pending.targetId || item.dmSeq === pending.targetId || item.alertId === pending.targetId,
    );
    if (index < 0) return;
    if (index < startIndex) {
      setVisibleCount(allItems.length - Math.max(0, index - 10));
      return;
    }
    const el = findMessageAnchorElement(scrollRef.current, pending.targetId);
    if (!el) return;
    pendingJumpRef.current = undefined;
    pendingRestoreRef.current = undefined;
    atEndRef.current = false;
    el.scrollIntoView(pending.behavior === 'smooth' ? { block: 'center', behavior: 'smooth' } : { block: 'center' });
    recordScroll(scrollRef.current);
    triggerHighlight(pending.targetId);
  }, [allItems, startIndex, messageId, jumpKey, triggerHighlight]);

  // Keep the first visible row anchored when revealing an older history slice above it.
  const oldestVisibleKey = visibleItems[0]?.reactKey;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const held = olderAnchorRef.current;
    if (!el || !held || held.node.getAttribute('data-message-id') === oldestVisibleKey) return;
    olderAnchorRef.current = undefined;
    el.scrollTop += held.node.getBoundingClientRect().top - held.top;
    recordScroll(el);
  }, [oldestVisibleKey]);

  const loadOlderSlice = useCallback(() => {
    if (!hasOlder) return;
    const first = visibleItems[0];
    const node = first ? findMessageAnchorElement(scrollRef.current, first.message.id) : null;
    if (node) olderAnchorRef.current = { node, top: node.getBoundingClientRect().top };
    setVisibleCount((previous) => Math.min(allItems.length, previous + OLDER_SLICE_STEP));
  }, [hasOlder, visibleItems, allItems.length]);

  // Preserve scroll across unmount, React <Activity> hide/show, and in-place bot/generation switches.
  const previousScopeRef = useRef(conversationScope);
  const previousScrollSessionRef = useRef(bot.sessionId);
  const hiddenByActivityRef = useRef(false);
  useLayoutEffect(() => {
    const scopeChanged = previousScopeRef.current !== conversationScope;
    previousScopeRef.current = conversationScope;
    if (scopeChanged) {
      previousScrollSessionRef.current = botSessionIdRef.current;
      const saved = readSavedDmScroll(cache, generation, bot.id, botSessionIdRef.current);
      atEndRef.current = saved ? saved.atEnd : true;
      savedPositionRef.current = saved;
      pendingRestoreRef.current = saved;
      previousLatestKeyRef.current = undefined;
      seenTailCountRef.current = 0;
      hiddenByActivityRef.current = false;
    } else if (hiddenByActivityRef.current) {
      hiddenByActivityRef.current = false;
      const target = savedPositionRef.current ?? readSavedDmScroll(cache, generation, bot.id, botSessionIdRef.current);
      if (target) {
        if (allItems.length > 0 && restoreScroll(scrollRef.current, target)) pendingRestoreRef.current = undefined;
        else pendingRestoreRef.current = target;
      }
    }
    return () => {
      recordScroll(scrollRef.current);
      hiddenByActivityRef.current = true;
    };
  }, [cache, conversationScope]);

  // Reset saved scroll state when the active bot's session genuinely rotates in place.
  useLayoutEffect(() => {
    const previous = previousScrollSessionRef.current;
    if (previous !== undefined && bot.sessionId !== undefined && previous !== bot.sessionId) {
      clearSavedDmScroll(cache, generation, bot.id);
      atEndRef.current = true;
      savedPositionRef.current = undefined;
      pendingRestoreRef.current = undefined;
      previousLatestKeyRef.current = undefined;
      seenTailCountRef.current = 0;
    }
    if (bot.sessionId !== undefined) previousScrollSessionRef.current = bot.sessionId;
  }, [cache, generation, bot.id, bot.sessionId]);

  // Auto-scroll to bottom on new arrivals when pinned, or count unread messages when scrolled up.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const totalCount = allItems.length;
    const hadLatest = previousLatestKeyRef.current;
    previousLatestKeyRef.current = latestKey;

    if (pendingJumpRef.current) return;
    if (el && pendingRestoreRef.current) {
      if (totalCount > 0 && restoreScroll(el, pendingRestoreRef.current)) {
        pendingRestoreRef.current = undefined;
        seenTailCountRef.current = totalCount;
      }
      return;
    }
    if (totalCount === 0) {
      seenTailCountRef.current = 0;
      setUnseenCount(0);
      return;
    }
    if (hadLatest === undefined) {
      seenTailCountRef.current = totalCount;
      if (el && isScrollerVisible(el) && atEndRef.current) {
        el.scrollTop = el.clientHeight > 0 ? Math.max(0, el.scrollHeight - el.clientHeight) : el.scrollHeight;
        recordScroll(el);
      }
      return;
    }
    if (latestKey !== hadLatest) {
      if (atEndRef.current && el && isScrollerVisible(el)) {
        el.scrollTop = el.clientHeight > 0 ? Math.max(0, el.scrollHeight - el.clientHeight) : el.scrollHeight;
        recordScroll(el);
        seenTailCountRef.current = totalCount;
        setUnseenCount(0);
      } else if (totalCount > seenTailCountRef.current) {
        setUnseenCount(totalCount - seenTailCountRef.current);
      }
    }
  }, [latestKey, allItems.length, conversationScope]);

  // Preserve reading position when opening and returning from `bot-profile` or other side panels.
  const previousPanelRef = useRef({ open: panelOpen, fullscreen: panelFullscreen });
  useLayoutEffect(() => {
    const prev = previousPanelRef.current;
    previousPanelRef.current = { open: panelOpen, fullscreen: panelFullscreen };
    const returning = (prev.open && !panelOpen) || (prev.fullscreen && !panelFullscreen);
    if (!returning) return;
    const target = savedPositionRef.current ?? readSavedDmScroll(cache, generation, bot.id, bot.sessionId);
    if (!target) return;
    const el = scrollRef.current;
    if (!compact && !prev.fullscreen && el && el.scrollTop > 0 && el.scrollTop !== target.scrollTop && isScrollerVisible(el)) {
      recordScroll(el);
      return;
    }
    if (restoreScroll(el, target)) pendingRestoreRef.current = undefined;
    else pendingRestoreRef.current = target;
  }, [panelOpen, panelFullscreen, compact, cache, generation, bot.id, bot.sessionId]);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.clientHeight > 0 ? Math.max(0, el.scrollHeight - el.clientHeight) : el.scrollHeight;
      atEndRef.current = true;
      recordScroll(el);
    }
    seenTailCountRef.current = allItems.length;
    setUnseenCount(0);
  }, [allItems.length]);

  const openProfile = () => {
    recordScroll(scrollRef.current);
    openSidePanel({ view: 'bot-profile', botId: bot.id, botName: bot.name, generation });
  };

  const openOrFocusSearch = () => {
    setSearchOpen(true);
    setSearchFocusToken((token) => token + 1);
  };

  const toggleSearch = () => {
    if (searchOpen) {
      setSearchOpen(false);
    } else {
      openOrFocusSearch();
    }
  };

  const profileButton = (
    <button
      type="button"
      data-bot-profile-trigger=""
      aria-label={`查看 ${bot.name} 的档案`}
      className={cn(
        'flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-surface-container/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
        compact && 'min-h-11',
      )}
      onClick={openProfile}
    >
      <BotAvatar bot={bot} size="sm" />
      <span className="truncate text-sm font-semibold text-foreground">{bot.name}</span>
    </button>
  );

  const searchButton = (
    <button
      type="button"
      data-bot-search-trigger=""
      aria-label="搜索聊天记录"
      title="搜索聊天记录"
      aria-expanded={searchOpen}
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-container hover:text-foreground',
        compact ? 'size-11 active:bg-surface-container' : 'size-8',
        searchOpen && 'bg-surface-container text-foreground',
      )}
      onClick={toggleSearch}
    >
      <Search className={compact ? 'size-5' : 'size-4'} aria-hidden="true" />
    </button>
  );

  const infoButton = (
    <button
      type="button"
      data-bot-info-trigger=""
      aria-label="机器人资料"
      title="机器人资料"
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-container hover:text-foreground',
        compact ? 'size-11 active:bg-surface-container' : 'size-8',
        panel.view === 'bot-profile' && panel.botId === bot.id && 'bg-surface-container text-foreground',
      )}
      onClick={openProfile}
    >
      <Info className={compact ? 'size-5' : 'size-4'} aria-hidden="true" />
    </button>
  );

  const useMobileShellSlots = column && compact && mobileTitleSlot !== null;

  const headerNode = column ? (
    useMobileShellSlots ? (
      <>
        <PageHeader>
          <PageTitle className="min-w-0">{profileButton}</PageTitle>
          {mobileActionSlot === null && searchButton}
        </PageHeader>
        {mobileActionSlot !== null && createPortal(searchButton, mobileActionSlot)}
      </>
    ) : compact ? (
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
        <PageTitle className="min-w-0">{profileButton}</PageTitle>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {searchButton}
          {infoButton}
          {actions}
        </div>
      </header>
    ) : (
      <PageHeader>
        <PageTitle className="min-w-0">{profileButton}</PageTitle>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {searchButton}
          {infoButton}
          {actions}
        </div>
      </PageHeader>
    )
  ) : (
    <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
      <div className="flex min-w-0 items-center">{profileButton}</div>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {searchButton}
        {infoButton}
        {actions}
      </div>
    </header>
  );

  const empty = renderedRows.length === 0 && shownRuns.length === 0;

  return (
    <div
      data-bot-conversation=""
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col outline-none"
      onKeyDown={(event) => {
        if (compact) return;
        if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
          event.preventDefault();
          openOrFocusSearch();
        }
      }}
    >
      {headerNode}

      {(!bot.enabled || bot.warning !== undefined) && (
        <div
          role="status"
          data-bot-notice=""
          className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/60 bg-surface-container-low/60 px-4 py-1.5 text-xs text-muted-foreground"
        >
          {!bot.enabled && <span>已停用，仅可查看历史消息。</span>}
          {bot.warning !== undefined && (
            <span className="flex min-w-0 items-center gap-1.5">
              <TriangleAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
              <span title={bot.warning} className="truncate">{bot.warning}</span>
            </span>
          )}
        </div>
      )}

      <BotConversationSearchBar
        botId={bot.id}
        botName={bot.name}
        open={searchOpen}
        focusToken={searchFocusToken}
        onClose={() => setSearchOpen(false)}
        onSelectMatch={handleSelectSearchMatch}
      />

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <div
          ref={scrollRef}
          data-page-scroller=""
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]"
          onScroll={({ currentTarget: el }) => {
            if (restoringRef.current || !isScrollerVisible(el)) return;
            pendingRestoreRef.current = undefined;
            recordScroll(el);
            if (atEndRef.current) {
              seenTailCountRef.current = allItems.length;
              setUnseenCount(0);
            } else if (hasOlder && el.scrollTop < OLDER_SLICE_MARGIN) {
              loadOlderSlice();
            }
          }}
        >
          {hasOlder && (
            <div className="flex justify-center pt-2">
              <button
                type="button"
                className="h-8 px-4 text-xs text-muted-foreground transition-colors hover:text-foreground"
                onClick={loadOlderSlice}
              >
                加载更早的消息
              </button>
            </div>
          )}

          {empty ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-6 py-12 text-center">
              <button
                type="button"
                data-bot-empty-avatar-trigger=""
                aria-label={`查看 ${bot.name} 的资料`}
                title={`查看 ${bot.name} 的资料`}
                className="inline-flex cursor-pointer rounded-[10px] transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                onClick={openProfile}
              >
                <BotAvatar bot={bot} size="lg" />
              </button>
              <p className="text-sm font-semibold text-foreground">{bot.name}</p>
              <p className="max-w-xs text-xs text-muted-foreground">
                {bot.enabled ? '暂无私聊消息 · 在下方输入即可向机器人发私信。' : '该机器人已停用，暂无历史消息。'}
              </p>
            </div>
          ) : (
            <ol aria-label="私聊消息" className="pb-3">
              {renderedRows.map(({ item, continued, day }) => {
                const isHighlighted = Boolean(
                  highlightedAnchor
                  && (
                    highlightedAnchor === item.message.id
                    || (item.dmSeq !== undefined && highlightedAnchor === item.dmSeq)
                    || (item.alertId !== undefined && highlightedAnchor === item.alertId)
                  ),
                );
                const userAttachmentItems = item.userAttachments?.map(fromSessionFile) ?? [];
                return (
                  <Fragment key={item.reactKey}>
                    {day && <DayDivider label={day} />}
                    <MessageRow
                      message={item.message}
                      author={item.author}
                      avatar={item.avatarBot?.avatar}
                      primary={item.avatarBot?.primary}
                      continued={continued}
                      botTag={item.message.authorKind === 'bot'}
                      dmSeq={item.dmSeq}
                      highlighted={isHighlighted}
                      ticketLinks={ticketLinks}
                      markdownAttachments={item.isReply ? markdownAttachments : undefined}
                      actions={item.message.text ? <CopyMessage text={item.message.text} /> : undefined}
                      onAvatarClick={item.message.authorKind === 'bot' ? () => {
                        recordScroll(scrollRef.current);
                        openSidePanel({
                          view: 'bot-profile',
                          botId: item.message.authorId,
                          botName: item.avatarBot?.name ?? item.author,
                          generation,
                        });
                      } : undefined}
                      onOptions={compact ? () => setMobileMenuMessage(item.message) : undefined}
                    >
                      {userAttachmentItems.length > 0 && (
                        <MediaAttachments
                          items={userAttachmentItems}
                          sessionId={bot.sessionId}
                          className="mt-2"
                        />
                      )}
                    </MessageRow>
                  </Fragment>
                );
              })}
              {shownRuns.map((run) => (
                <BotActivityRow
                  key={run.botId}
                  run={run}
                  name={bot.name}
                  avatar={bot.avatar}
                  primary={bot.primary}
                  onAvatarClick={openProfile}
                  onDismiss={dismissRun}
                />
              ))}
            </ol>
          )}
        </div>

        {unseenCount > 0 && (
          <button
            type="button"
            data-unread-capsule=""
            className={cn(
              'absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full bg-primary px-3.5 text-xs font-medium text-primary-foreground shadow-(--shadow-popover) transition-colors hover:bg-primary/92',
              compact ? 'min-h-11 px-4 text-sm' : 'h-8',
            )}
            onClick={scrollToBottom}
          >
            ↓ {unseenCount} 条新消息
          </button>
        )}
      </div>

      {mobileMenuMessage && (
        <ActionSheet
          title="消息操作"
          open
          onOpenChange={(nextOpen) => { if (!nextOpen) setMobileMenuMessage(null); }}
        >
          {mobileMenuMessage.text && (
            <button
              type="button"
              className={sheetAction}
              onClick={() => {
                void copyToClipboard(mobileMenuMessage.text, '已复制消息').catch(() => undefined);
                setMobileMenuMessage(null);
              }}
            >
              复制消息
            </button>
          )}
        </ActionSheet>
      )}

      <div className={compact ? 'sticky bottom-0 shrink-0 bg-surface-canvas px-3 pt-1 pb-(--composer-padding)' : 'shrink-0 px-5 pt-1 pb-4'}>
        <BotComposer
          botId={bot.id}
          enabled={bot.enabled}
          bots={bots}
          draft={draft}
          onDraftChange={onDraftChange}
          prefill={prefill}
          composerRef={composerRef}
          onSent={() => {
            setDismissed(failures);
            atEndRef.current = true;
            setUnseenCount(0);
            refresh();
          }}
        />
      </div>
    </div>
  );
}
