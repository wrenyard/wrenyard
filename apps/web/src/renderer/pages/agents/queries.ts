import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { BotActivity } from '@wrenyard/protocol/common';
import type { RoutineSchedule } from '@wrenyard/protocol/routine';
import type { LedgerEvent } from '@wrenyard/protocol/session';
import { agentRequest } from '@/renderer/lib/desktop';
import { listen } from '@/renderer/lib/window-events';
import { settingsQuery } from '@/renderer/lib/queries';
import type {
  AgentCreateParams,
  AgentGetResult,
  AgentGroupEventsResult,
  AgentListResult,
  AgentMemoryFile,
  AgentSearchMessagesParams,
  AgentSearchMessagesResult,
  AgentUpdateParams,
  GroupMessage,
  RoutineCreateParams,
  RoutineListResult,
  RoutineState,
  RoutineUpdateParams,
} from '@/shell-contract';
import {
  agentLedgerEvents,
  type AgentPermissionsListResult,
  type AgentPermissionUpdateParams,
} from '@wrenyard/protocol/agent';

/** Cache keys for the agents projections; the mutations invalidate these. */
export const agentKeys = {
  list: ['agents', 'list'] as const,
  permissions: ['agents', 'permissions'] as const,
  config: (id: string) => ['agents', 'config', id] as const,
  memory: (id: string) => ['agents', 'memory', id] as const,
  search: (id: string, query: string) => ['agents', 'search', id, query] as const,
  routines: ['agents', 'routines'] as const,
  routineHistoryRoot: (id: string) => ['agents', 'routines', 'history', id] as const,
  routineHistory: (id: string, limit?: number) => ['agents', 'routines', 'history', id, limit ?? 50] as const,
};

/** Polled bot list; the daemon kernel owns config loading and wake queues. */
export function useAgentsQuery(active = true) {
  return useQuery({
    queryKey: agentKeys.list,
    queryFn: () => agentRequest('agent.list'),
    refetchInterval: 30_000,
    enabled: active,
  });
}

/** Polled permissions & project-scope listing for all bots (including project channel bots). */
export function useAgentPermissionsQuery(active = true) {
  return useQuery({
    queryKey: agentKeys.permissions,
    queryFn: () => agentRequest('agent.permissions.list'),
    refetchInterval: 5000,
    enabled: active,
  });
}

/** Update a bot's project scope or tool permission switch and sync the permissions cache. */
export function useUpdateAgentPermissionMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: AgentPermissionUpdateParams) => agentRequest('agent.permissions.update', params),
    onSuccess: async ({ permissions }, update) => {
      const { id } = update;
      await queryClient.cancelQueries({ queryKey: agentKeys.permissions });
      queryClient.setQueryData<AgentPermissionsListResult>(agentKeys.permissions, (current) =>
        current
          ? {
              bots: current.bots.map((entry) =>
                entry.bot.id === id
                  ? {
                      ...entry,
                      permissions,
                      projects: 'projects' in update ? update.projects : entry.projects,
                    }
                  : entry,
              ),
            }
          : current,
      );
      void queryClient.invalidateQueries({ queryKey: agentKeys.config(id) });
      void queryClient.invalidateQueries({ queryKey: agentKeys.list });
    },
  });
}

/** Raw config file text of one bot, refetched when the bot changes. */
export function useAgentConfigQuery(id: string | null) {
  return useQuery({
    queryKey: agentKeys.config(id ?? ''),
    queryFn: async () => {
      if (id === null) throw new Error('no bot selected');
      return agentRequest('agent.get', { id });
    },
    enabled: id !== null,
    retry: false,
  });
}

/**
 * Read-only memory listing of one bot, for the settings view. It is a separate
 * query from the config so a memory change refetches the listing alone.
 */
export function useAgentMemoryQuery(id: string | null) {
  return useQuery({
    queryKey: agentKeys.memory(id ?? ''),
    queryFn: async (): Promise<AgentMemoryFile[]> => {
      if (id === null) throw new Error('no bot selected');
      const result = await agentRequest('agent.memory.list', { id });
      return result.files;
    },
    enabled: id !== null,
    retry: false,
  });
}

/** Polled routine list of all bots; callers filter the items by botId. */
export function useRoutinesQuery() {
  return useQuery({
    queryKey: agentKeys.routines,
    queryFn: async () => {
      return agentRequest('routine.list', {});
    },
    refetchInterval: 5000,
  });
}

/** Polled execution history of one routine; polls faster while a run is in flight. */
export function useRoutineHistoryQuery(id: string | null, limit = 50) {
  return useQuery({
    queryKey: agentKeys.routineHistory(id ?? '', limit),
    queryFn: async () => {
      if (id === null) throw new Error('no routine selected');
      return agentRequest('routine.history', { id, limit });
    },
    enabled: id !== null,
    refetchInterval: (query) => {
      const runs = query.state.data?.runs;
      return runs?.some((run) => run.status === 'running') ? 2000 : 5000;
    },
    retry: false,
  });
}

/** Invalidate the agent projections after a mutation so they refetch. */
function useAgentInvalidator(): () => void {
  const queryClient = useQueryClient();
  return () => { void queryClient.invalidateQueries({ queryKey: ['agents'] }); };
}

/**
 * Create one bot from the built-in onboard template. The daemon owns the id
 * check across both definition roots, so a clash surfaces as this mutation's
 * error rather than a local guess.
 */
export function useCreateAgentMutation() {
  const queryClient = useQueryClient();
  const invalidate = useAgentInvalidator();
  return useMutation({
    mutationFn: (params: AgentCreateParams) => agentRequest('agent.create', params),
    onSuccess: (result) => {
      queryClient.setQueryData<AgentListResult>(agentKeys.list, (previous) => {
        if (!previous) return { bots: [result.bot] };
        const exists = previous.bots.some((bot) => bot.id === result.bot.id);
        return {
          ...previous,
          bots: exists
            ? previous.bots.map((bot) => (bot.id === result.bot.id ? result.bot : bot))
            : [...previous.bots, result.bot],
        };
      });
      invalidate();
    },
  });
}

/** Update mutable bot profile & settings (name, avatar, description, pinned, notifications) and refresh caches. */
export function useUpdateAgentMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: AgentUpdateParams) => agentRequest('agent.update', params),
    onSuccess: (result) => {
      const updated = result.bot;
      queryClient.setQueryData<AgentListResult>(agentKeys.list, (previous) =>
        previous
          ? {
              ...previous,
              bots: previous.bots.map((bot) => (bot.id === updated.id ? updated : bot)),
            }
          : previous,
      );
      queryClient.setQueryData<AgentGetResult>(agentKeys.config(updated.id), (previous) =>
        previous ? { ...previous, bot: updated } : previous,
      );
      queryClient.setQueryData<AgentPermissionsListResult>(agentKeys.permissions, (previous) =>
        previous
          ? {
              ...previous,
              bots: previous.bots.map((entry) =>
                entry.bot.id === updated.id ? { ...entry, bot: updated } : entry,
              ),
            }
          : previous,
      );
      void queryClient.invalidateQueries({ queryKey: agentKeys.list });
      void queryClient.invalidateQueries({ queryKey: agentKeys.config(updated.id) });
      void queryClient.invalidateQueries({ queryKey: agentKeys.permissions });
    },
  });
}

/** Delete a custom bot and evict its caches across bot list, profile, permissions, routines, and connectors. */
export function useDeleteAgentMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => agentRequest('agent.delete', { id }),
    onSuccess: (_result, id) => {
      queryClient.setQueryData<AgentListResult>(agentKeys.list, (previous) =>
        previous
          ? {
              ...previous,
              bots: previous.bots.filter((bot) => bot.id !== id),
            }
          : previous,
      );
      queryClient.setQueryData<AgentPermissionsListResult>(agentKeys.permissions, (previous) =>
        previous
          ? {
              ...previous,
              bots: previous.bots.filter((entry) => entry.bot.id !== id),
            }
          : previous,
      );
      queryClient.removeQueries({ queryKey: agentKeys.config(id) });
      queryClient.removeQueries({ queryKey: agentKeys.memory(id) });
      clearAgentEventsCache(queryClient, id);
      void queryClient.invalidateQueries({ queryKey: ['agents'] });
      void queryClient.invalidateQueries({ queryKey: ['connectors'] });
    },
  });
}

/** Wake one bot with the composer text and optional cross-bot mention IDs; the queue count returns in the result. */
export function useWakeMutation() {
  return useMutation({
    mutationFn: ({ id, text, mentions }: { id: string; text: string; mentions?: string[] }) =>
      agentRequest('agent.wake', { id, text, ...(mentions && mentions.length > 0 ? { mentions } : {}) }),
  });
}

/** Search human-visible messages across a bot's private conversation ledger. */
export function searchAgentMessages(params: AgentSearchMessagesParams): Promise<AgentSearchMessagesResult> {
  return agentRequest('agent.searchMessages', params);
}

/** Cached query for searching a bot's private conversation messages. */
export function useSearchAgentMessagesQuery(id: string | null, query: string, limit = 100) {
  const trimmed = query.trim();
  return useQuery({
    queryKey: agentKeys.search(id ?? '', trimmed),
    queryFn: () => {
      if (id === null || trimmed === '') return Promise.resolve<AgentSearchMessagesResult>({ matches: [], total: 0 });
      return searchAgentMessages({ id, query: trimmed, limit });
    },
    enabled: id !== null && trimmed !== '',
    retry: false,
    staleTime: 10_000,
  });
}

/* ------------------------------------------------------------------ */
/* Shared group transcript                                             */
/* ------------------------------------------------------------------ */

/** One catch-up page; keep the cold-load request bounded for the first screen. */
const GROUP_PAGE_LIMIT = 80;
/** Bounded catch-up burst: a long absence appends at most this many pages per tick. */
const GROUP_CATCH_UP_PAGES = 5;
/** Cold-load/resnapshot tail window; older entries are fetched by `loadOlder`. */
const GROUP_SNAPSHOT_LIMIT = 80;
/** Transcript entries retained per endpoint identity; older ones are trimmed. */
const GROUP_CACHE_MESSAGES = 1000;
/** The transcript poll; replies land through the daemon, never by local replay. */
const GROUP_POLL_MS = 1000;

/** Persisted reading anchor: pinned to the tail or to one transcript entry. */
export type GroupTranscriptAnchor =
  | { mode: 'bottom' }
  | { mode: 'message'; seq: number; offsetPx: number };

export interface GroupTranscript {
  /** Canonical transcript entries in `seq` order, de-duplicated by sequence. */
  messages: readonly GroupMessage[];
  /** Last poll failure, cleared by the next successful page. */
  error: string | null;
  /** Whether the initial snapshot for the current endpoint identity was read. */
  ready: boolean;
  /** Whether older retained history exists before the loaded window. */
  hasMoreBefore: boolean;
  /** True while a backward history page is in flight. */
  loadingOlder: boolean;
  /** Whether live entries exist beyond the retained window's tail edge. */
  liveGap: boolean;
  /**
   * Monotonic counter bumped on every published tail resnapshot; lets the
   * view reset its bounded DOM window without watching message identity.
   */
  snapshotGen: number;
  /**
   * Fetch the next page now, e.g. right after a send, without waiting for the
   * timer. Resolves true only when the read (or live-gap resnapshot) actually
   * published a fresh snapshot; false on failure, so callers can gate UI
   * side effects like scrolling on real success.
   */
  refresh: () => Promise<boolean>;
  /** Prepend one older history page before the current earliest loaded seq. */
  loadOlder: () => void;
  /**
   * Resnapshot the newest tail window, closing any live gap. Resolves true
   * only after a real `latest` snapshot was published for this intent;
   * resolves false on failure or cancellation, never rejects.
   */
  jumpToLatest: () => Promise<boolean>;
  /** Persist the reading anchor; view state only, never publishes a snapshot. */
  setAnchor: (anchor: GroupTranscriptAnchor) => void;
  /** Read the persisted reading anchor. */
  getAnchor: () => GroupTranscriptAnchor;
}

/** Read one bounded transcript page after a sequence cursor. */
export function fetchGroupEvents(
  afterSeq: number,
  limit: number = GROUP_PAGE_LIMIT,
): Promise<AgentGroupEventsResult> {
  return agentRequest('agent.group.events', { afterSeq, limit });
}

/**
 * Read one bounded transcript page before a sequence cursor. The cursor is
 * exclusive: the newest entries with `seq < beforeSeq` are returned.
 */
export function fetchGroupEventsBefore(
  beforeSeq: number,
  limit: number = GROUP_PAGE_LIMIT,
): Promise<AgentGroupEventsResult> {
  return agentRequest('agent.group.events', { beforeSeq, limit });
}

/**
 * Read the newest transcript window in one request. The `afterSeq`,
 * `beforeSeq` and `latest` parameter modes are mutually exclusive.
 */
export function fetchGroupEventsLatest(
  limit: number = GROUP_SNAPSHOT_LIMIT,
): Promise<AgentGroupEventsResult> {
  return agentRequest('agent.group.events', { latest: true, limit });
}

/**
 * Trim `entry.messages` to the cap without evicting a persisted message
 * anchor. Overflow at the head is dropped only while the anchor stays inside
 * the retained window; when it would be evicted, the newest tail entries are
 * dropped instead so prepended history stays reachable. After any trim the
 * retained-first seq becomes `earliestSeq`, and `hasMoreBefore` stays true
 * whenever a dropped head range remains fetchable via `beforeSeq`.
 */
function retainWindow(entry: GroupTranscriptCacheEntry, fetchedHeadCount = 0): void {
  const anchor = entry.anchor;
  const protectedSeq = anchor.mode === 'message' ? anchor.seq : null;
  const headBefore = entry.messages.length === 0 ? null : entry.messages[0]!.seq;
  let messages = entry.messages;
  if (messages.length > GROUP_CACHE_MESSAGES) {
    let anchorIndex = messages.length - 1;
    if (protectedSeq !== null) {
      const found = messages.findIndex((message) => message.seq === protectedSeq);
      if (found !== -1) anchorIndex = found;
    }
    const overflow = messages.length - GROUP_CACHE_MESSAGES;
    if (fetchedHeadCount === 0 && overflow <= anchorIndex) {
      // Head-trim only when the dropped zone holds neither fetched entries
      // nor the anchor; the range stays refetchable via beforeSeq.
      messages = messages.slice(overflow);
      entry.messages = messages;
      entry.hasMoreBefore = true;
    } else if (anchorIndex < GROUP_CACHE_MESSAGES) {
      // Tail-trim: keep the fetched head page and the anchor, drop the
      // newest tail. Any dropped entry sits beyond the retained tail edge,
      // and dropped seqs are skipped by the cursor advance either way, so
      // the gap exists regardless of their relation to the old cursor; only
      // a fresh tail snapshot closes it.
      const dropped = messages.slice(GROUP_CACHE_MESSAGES);
      messages = messages.slice(0, GROUP_CACHE_MESSAGES);
      entry.messages = messages;
      if (dropped.length > 0) entry.liveGap = true;
    } else {
      // The anchor and the fetched head cannot coexist in one window: the
      // anchor wins and the dropped head stays refetchable via beforeSeq.
      messages = messages.slice(-GROUP_CACHE_MESSAGES);
      entry.messages = messages;
      entry.hasMoreBefore = true;
    }
  }
  const first = messages[0];
  // The retained-first seq is always the real backward edge; anything below
  // it was dropped but remains refetchable via the exclusive beforeSeq.
  entry.earliestSeq = first === undefined ? 0 : first.seq;
  // A trim that moved the retained head invalidates in-flight older pages.
  if (first !== undefined && first.seq !== headBefore) entry.windowGen += 1;
}

interface GroupTranscriptCacheEntry {
  messages: readonly GroupMessage[];
  /** Sequence cursor for the next incremental `afterSeq` page. */
  cursor: number;
  /** Whether the first snapshot for this identity completed successfully. */
  initialized: boolean;
  error: string | null;
  /** Persisted reading position; view state, not part of the published data. */
  anchor: GroupTranscriptAnchor;
  /** Lowest seq currently loaded in `messages`. */
  earliestSeq: number;
  /** Whether older retained history exists before `earliestSeq`. */
  hasMoreBefore: boolean;
  /** Single-flight guard for `beforeSeq` prepend requests. */
  loadingOlder: boolean;
  /** Whether live entries exist beyond the retained window's tail edge. */
  liveGap: boolean;
  /**
   * Monotonic window generation, bumped on every `latest` resnapshot and on
   * any trim/replace that moves the retained head. `loadOlder` fences its
   * reply against this so a stale page can never merge into a newer window.
   */
  windowGen: number;
  /** Count of published tail resnapshots; a view reset signal, not a fence. */
  snapshotGen: number;
}

/**
 * Keep transcript state per workspace across Activity resumes and GroupView remounts.
 */
const groupTranscriptCache = new Map<string, GroupTranscriptCacheEntry>();

function groupTranscriptEntry(key: string): GroupTranscriptCacheEntry {
  for (const stale of groupTranscriptCache.keys()) {
    if (stale !== key) groupTranscriptCache.delete(stale);
  }
  let entry = groupTranscriptCache.get(key);
  if (entry === undefined) {
    entry = {
      messages: [],
      cursor: 0,
      initialized: false,
      error: null,
      anchor: { mode: 'bottom' },
      earliestSeq: 0,
      hasMoreBefore: false,
      loadingOlder: false,
      liveGap: false,
      windowGen: 0,
      snapshotGen: 0,
    };
    groupTranscriptCache.set(key, entry);
  }
  return entry;
}

/**
 * Poll the daemon's persistent group transcript. The first load for an
 * endpoint identity is a single `latest` tail snapshot; remounts synchronously
 * rehydrate messages and the cursor from the module-level cache and resume
 * with incremental `afterSeq` pages, so no history is ever replayed. A
 * rollback of the daemon's latest seq, a gap before the first returned entry,
 * or a backlog still incomplete after the bounded catch-up burst all trigger
 * one atomic tail resnapshot instead of paging through lost history. Polling
 * is single-flight and stops while hidden via the Activity effect lifecycle.
 */
export function useGroupEvents(): GroupTranscript {
  const settings = useQuery(settingsQuery);
  const workspacePath = settings.data?.service.workspace.path ?? null;
  const [messages, setMessages] = useState<readonly GroupMessage[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [hasMoreBefore, setHasMoreBefore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [liveGap, setLiveGap] = useState(false);
  const [snapshotGen, setSnapshotGen] = useState(0);
  const refreshRef = useRef<() => Promise<boolean>>(() => Promise.resolve(false));
  const loadOlderRef = useRef<() => void>(() => {});
  const jumpToLatestRef = useRef<() => Promise<boolean>>(() => Promise.resolve(false));
  const anchorRef = useRef<GroupTranscriptAnchor>({ mode: 'bottom' });

  useEffect(() => {
    const key = workspacePath ?? '';
    const entry = groupTranscriptEntry(workspacePath ?? '');
    anchorRef.current = entry.anchor;
    // Rehydrate synchronously from the cache; never clear on setup.
    setMessages(entry.messages);
    setError(entry.error);
    setReady(entry.initialized);
    setHasMoreBefore(entry.hasMoreBefore);
    setLoadingOlder(entry.loadingOlder);
    setLiveGap(entry.liveGap);
    setSnapshotGen(entry.snapshotGen);
    let cancelled = false;
    let inFlight = false;
    // Explicit latest intents arriving while a read is in flight coalesce
    // into one pending resnapshot; every queued Promise resolves with the
    // success flag after that single snapshot attempt settles.
    let pendingLatest: Array<(success: boolean) => void> | null = null;

    const publish = (): void => {
      if (cancelled || groupTranscriptCache.get(key) !== entry) return;
      setMessages(entry.messages);
      setError(entry.error);
      setReady(entry.initialized);
      setHasMoreBefore(entry.hasMoreBefore);
      setLoadingOlder(entry.loadingOlder);
      setLiveGap(entry.liveGap);
      setSnapshotGen(entry.snapshotGen);
    };

    /**
     * Atomic tail swap used for cold loads, explicit latest intents, and any
     * lost-continuation case. An automatic resnapshot triggered while the
     * reader is anchored on a message keeps the retained reading band: the
     * fetched tail is a disconnected newer range, so it is not spliced in;
     * the canonical cursor still advances to the snapshot high-water mark
     * and `liveGap` marks the new tail as reachable via explicit latest.
     */
    const resnapshot = async (automatic = false): Promise<void> => {
      const snap = await fetchGroupEventsLatest();
      if (cancelled) return;
      if (automatic && entry.anchor.mode === 'message') {
        entry.cursor = Math.max(entry.cursor, snap.latestSeq);
        entry.initialized = true;
        entry.error = null;
        entry.liveGap = true;
        retainWindow(entry);
        publish();
        return;
      }
      entry.messages = snap.messages.slice(-GROUP_CACHE_MESSAGES);
      entry.windowGen += 1;
      entry.snapshotGen += 1;
      entry.cursor = Math.max(snap.lastSeq, snap.latestSeq);
      entry.initialized = true;
      entry.error = null;
      entry.earliestSeq = entry.messages.length === 0 ? 0 : (snap.firstSeq > 0 ? snap.firstSeq : snap.earliestSeq);
      entry.hasMoreBefore = snap.hasMoreBefore;
      // A fresh tail snapshot always closes a live gap.
      entry.liveGap = false;
      retainWindow(entry);
      // A resnapshot that dropped the anchored entry resets the reading
      // position to the tail rather than pointing at vanished content.
      const anchor = entry.anchor;
      if (anchor.mode === 'message'
        && !entry.messages.some((message) => message.seq === anchor.seq)) {
        entry.anchor = { mode: 'bottom' };
        anchorRef.current = entry.anchor;
      }
      publish();
    };

    const poll = async (): Promise<boolean> => {
      if (cancelled || inFlight) return false;
      inFlight = true;
      const initial = !entry.initialized;
      try {
        if (initial) {
          await resnapshot();
        } else {
          // Catch-up pages accumulate privately and the burst commits once:
          // publishing each page would visibly replay backlog history in the
          // pinned viewport, so only the final coherent window is published.
          let burst: GroupMessage[] = [];
          let cursor = entry.cursor;
          let drained = false;
          for (let page = 0; page < GROUP_CATCH_UP_PAGES; page += 1) {
            const result = await fetchGroupEvents(cursor);
            if (cancelled) return false;
            if (result.latestSeq < cursor) {
              // Watermark rollback is a true epoch/cursor reset, not a
              // continuation gap: the old anchor and retained band belong to
              // a dead epoch, so discard them and fence any in-flight older
              // page before the replacement publishes — a stale beforeSeq
              // reply must never merge into the new window.
              entry.anchor = { mode: 'bottom' };
              anchorRef.current = entry.anchor;
              entry.windowGen += 1;
              await resnapshot();
              return !cancelled;
            }
            // A gap before the first returned entry is a same-epoch lost
            // continuation: keep the anchored band via resnapshot(true).
            if (result.messages.length > 0 && result.firstSeq > cursor + 1) {
              await resnapshot(true);
              return !cancelled;
            }
            burst = burst.concat(result.messages);
            cursor = Math.max(cursor, result.lastSeq);
            if (!result.hasMoreAfter) {
              drained = true;
              break;
            }
          }
          // A backlog still incomplete after the bounded burst resnapshots
          // once rather than visibly replaying intermediate history.
          if (!drained) {
            await resnapshot(true);
            return !cancelled;
          }
          // Once a live gap opens, incoming seqs are discontinuous with the
          // retained tail: keep advancing the cursor so nothing is missed,
          // but only a tail resnapshot appends again.
          if (!entry.liveGap && burst.length > 0) {
            const last = entry.messages.length === 0 ? 0 : entry.messages[entry.messages.length - 1]!.seq;
            const additions = burst.filter((message) => message.seq > last);
            if (additions.length > 0) {
              entry.messages = [...entry.messages, ...additions];
              retainWindow(entry, 0);
            }
          }
          entry.cursor = Math.max(entry.cursor, cursor);
          entry.error = null;
        }
        if (cancelled) return false;
        entry.error = null;
        publish();
        return true;
      } catch (cause) {
        if (!cancelled) {
          entry.error = cause instanceof Error ? cause.message : String(cause);
          publish();
        }
        return false;
      } finally {
        inFlight = false;
        void runPendingLatest();
      }
    };

    /** Prepend one older history page; never touches the live `cursor`. */
    const loadOlder = async (): Promise<void> => {
      if (cancelled || !entry.initialized || !entry.hasMoreBefore || entry.loadingOlder) return;
      entry.loadingOlder = true;
      // Fence the reply against window mutations: a resnapshot or a head
      // trim while the request flies makes the result's relative position
      // unknowable, so it must be dropped rather than merged.
      const gen = entry.windowGen;
      publish();
      try {
        const result = await fetchGroupEventsBefore(entry.earliestSeq);
        if (cancelled) return;
        // Contiguity: the page must end immediately before the retained
        // head. A gap means part of the range was trimmed or the window was
        // replaced; merging would splice discontinuous history together, so
        // the whole reply is discarded and `hasMoreBefore` stays true — the
        // range remains fetchable via the exclusive beforeSeq.
        const headSeq = entry.messages.length === 0 ? null : entry.messages[0]!.seq;
        if (entry.windowGen !== gen || headSeq === null || result.lastSeq + 1 !== headSeq) {
          entry.hasMoreBefore = true;
          return;
        }
        const first = result.firstSeq > 0 ? result.firstSeq : result.earliestSeq;
        if (first > 0) {
          entry.earliestSeq = entry.earliestSeq === 0
            ? first
            : Math.min(entry.earliestSeq, first);
        }
        entry.hasMoreBefore = result.hasMoreBefore;
        const known = new Set(entry.messages.map((message) => message.seq));
        const additions = result.messages.filter((message) => !known.has(message.seq));
        if (additions.length > 0) {
          // A contiguous reply stays contiguous after a dedupe union only
          // when the union's head-to-tail ordering still joins; since the
          // reply ends at headSeq - 1, dedupe can only drop its own entries
          // already present at the head, which keeps the merge contiguous.
          const merged = [...additions, ...entry.messages];
          if (merged.length < 2
            || merged.every((message, index) => index === 0 || message.seq > merged[index - 1]!.seq)) {
            entry.messages = merged;
            // The fetched page is protected head: pass its size so the
            // normal case keeps the whole page inside the retained window.
            retainWindow(entry, additions.length);
          }
        }
        entry.error = null;
      } catch (cause) {
        if (!cancelled) entry.error = cause instanceof Error ? cause.message : String(cause);
      } finally {
        if (!cancelled) {
          entry.loadingOlder = false;
          publish();
        }
      }
    };

    /**
     * One atomic tail resnapshot that closes a live gap, single-flight.
     * Reports real success: resolves true only after a `latest` snapshot was
     * actually published for this intent; resolves false when cancelled or
     * the fetch failed — the error is published through `entry.error` while
     * messages, anchor, liveGap and unread state stay untouched, so callers
     * must gate scrolling or indicator clearing on `=== true`. Never
     * rejects, so click and send paths cannot produce unhandled rejections.
     */
    const runLatest = async (): Promise<boolean> => {
      inFlight = true;
      try {
        await resnapshot();
        return !cancelled;
      } catch (cause) {
        if (!cancelled) {
          entry.error = cause instanceof Error ? cause.message : String(cause);
          publish();
        }
        return false;
      } finally {
        inFlight = false;
        // Intents queued while this resnapshot ran drain into one follow-up.
        void runPendingLatest();
      }
    };

    const runPendingLatest = async (): Promise<void> => {
      if (cancelled || inFlight || pendingLatest === null) return;
      const waiters = pendingLatest;
      pendingLatest = null;
      const success = await runLatest();
      for (const resolve of waiters) resolve(success);
    };

    const requestLatest = (): Promise<boolean> => {
      if (cancelled || !entry.initialized) return Promise.resolve(false);
      if (inFlight) {
        return new Promise<boolean>((resolve) => {
          if (pendingLatest === null) pendingLatest = [];
          pendingLatest.push(resolve);
        });
      }
      return runLatest();
    };

    // A refresh while a live gap is open resnapshots the tail instead of
    // polling into a discontinuous window; a pending latest intent queued
    // behind the current poll is still honored once the poll settles.
    refreshRef.current = () => (entry.liveGap ? requestLatest() : poll());
    loadOlderRef.current = () => { void loadOlder(); };
    jumpToLatestRef.current = requestLatest;
    void poll();
    const timer = window.setInterval(() => { void poll(); }, GROUP_POLL_MS);
    return () => {
      cancelled = true;
      refreshRef.current = () => Promise.resolve(false);
      loadOlderRef.current = () => {};
      jumpToLatestRef.current = () => Promise.resolve(false);
      window.clearInterval(timer);
    };
  }, [workspacePath]);

  return {
    messages,
    error,
    ready,
    hasMoreBefore,
    loadingOlder,
    liveGap,
    snapshotGen,
    refresh: () => refreshRef.current(),
    loadOlder: () => { loadOlderRef.current(); },
    jumpToLatest: () => jumpToLatestRef.current(),
    setAnchor: (anchor) => {
      const entry = groupTranscriptEntry(workspacePath ?? '');
      entry.anchor = anchor;
      anchorRef.current = anchor;
    },
    getAnchor: () => anchorRef.current,
  };
}

/**
 * Post one user entry to the group. The daemon publishes it once and wakes
 * mentioned bots; the returned `awakened` list is the only success signal the
 * UI reports, so an unknown or disabled mention never looks like a wake.
 */
export function useGroupSendMutation() {
  return useMutation({
    mutationFn: (text: string) => agentRequest('agent.group.send', { text }),
  });
}

/** Create one routine owned by the selected bot. */
export function useCreateRoutineMutation() {
  const invalidate = useAgentInvalidator();
  return useMutation({
    mutationFn: (params: RoutineCreateParams) => agentRequest('routine.create', params),
    onSuccess: invalidate,
  });
}

/** Pause, resume, or update one routine and sync cached list immediately. */
export function useUpdateRoutineMutation() {
  const queryClient = useQueryClient();
  const invalidate = useAgentInvalidator();
  return useMutation({
    mutationFn: (params: RoutineUpdateParams) => agentRequest('routine.update', params),
    onSuccess: (result) => {
      queryClient.setQueryData<RoutineListResult>(agentKeys.routines, (previous) =>
        previous
          ? {
              routines: previous.routines.map((entry) =>
                entry.id === result.routine.id ? result.routine : entry,
              ),
            }
          : previous,
      );
      invalidate();
    },
  });
}

/** Fire one routine immediately and refresh routine state and history. */
export function useRunRoutineMutation() {
  const queryClient = useQueryClient();
  const invalidate = useAgentInvalidator();
  return useMutation({
    mutationFn: (id: string) => agentRequest('routine.run', { id }),
    onSuccess: (result, id) => {
      queryClient.setQueryData<RoutineListResult>(agentKeys.routines, (previous) =>
        previous
          ? {
              routines: previous.routines.map((entry) =>
                entry.id === result.routine.id ? result.routine : entry,
              ),
            }
          : previous,
      );
      void queryClient.invalidateQueries({ queryKey: agentKeys.routineHistoryRoot(id) });
      invalidate();
    },
  });
}

/** Delete one routine and remove it from cached list immediately. */
export function useDeleteRoutineMutation() {
  const queryClient = useQueryClient();
  const invalidate = useAgentInvalidator();
  return useMutation({
    mutationFn: (id: string) => agentRequest('routine.delete', { id }),
    onSuccess: (_result, id) => {
      queryClient.setQueryData<RoutineListResult>(agentKeys.routines, (previous) =>
        previous
          ? {
              routines: previous.routines.filter((entry) => entry.id !== id),
            }
          : previous,
      );
      void queryClient.removeQueries({ queryKey: agentKeys.routineHistoryRoot(id) });
      invalidate();
    },
  });
}

export interface AgentEventsFeed {
  events: readonly LedgerEvent[];
  activeRuns: readonly BotActivity[];
  refresh: () => void;
}

const EMPTY_AGENT_EVENTS: readonly LedgerEvent[] = [];
const EMPTY_ACTIVE_RUNS: readonly BotActivity[] = [];

/** Maximum number of bots whose private DM event streams are retained per QueryClient (LRU). */
export const MAX_AGENT_EVENTS_CACHE_ENTRIES = 32;

export interface AgentEventsCacheEntry {
  events: readonly LedgerEvent[];
  activeRuns: readonly BotActivity[];
  afterSeq: number;
  sessionId?: string;
  generation: number;
}

const agentEventsByClient = new WeakMap<QueryClient, Map<string, AgentEventsCacheEntry>>();

function agentEventsStore(client: QueryClient): Map<string, AgentEventsCacheEntry> {
  let store = agentEventsByClient.get(client);
  if (!store) {
    store = new Map();
    agentEventsByClient.set(client, store);
  }
  return store;
}

function isRealSessionSwitch(previous: string | undefined, next: string | undefined): boolean {
  return previous !== undefined && next !== undefined && previous !== next;
}

function peekAgentEventsCache(
  client: QueryClient,
  id: string | null,
  sessionId: string | undefined,
  generation: number,
): AgentEventsCacheEntry | undefined {
  if (id === null) return undefined;
  const entry = agentEventsByClient.get(client)?.get(id);
  if (!entry) return undefined;
  if (entry.generation !== generation) return undefined;
  if (isRealSessionSwitch(entry.sessionId, sessionId)) return undefined;
  return entry;
}

function writeAgentEventsCache(client: QueryClient, id: string, entry: AgentEventsCacheEntry): void {
  const store = agentEventsStore(client);
  store.delete(id);
  store.set(id, entry);
  while (store.size > MAX_AGENT_EVENTS_CACHE_ENTRIES) {
    const oldestKey = store.keys().next().value;
    if (oldestKey === undefined) break;
    store.delete(oldestKey);
  }
}

/** Clear cached DM event feeds for one bot or for the entire QueryClient when `id` is omitted. */
export function clearAgentEventsCache(client: QueryClient, id?: string): void {
  const store = agentEventsByClient.get(client);
  if (!store) return;
  if (id === undefined) store.clear();
  else store.delete(id);
}

interface AgentEventsFeedState {
  client: QueryClient;
  id: string | null;
  generation: number;
  sessionId: string | undefined;
  sessionEpoch: number;
  events: readonly LedgerEvent[];
  activeRuns: readonly BotActivity[];
}

function createInitialFeedState(
  client: QueryClient,
  id: string | null,
  sessionId: string | undefined,
  generation: number,
  sessionEpoch = 0,
): AgentEventsFeedState {
  const cached = peekAgentEventsCache(client, id, sessionId, generation);
  return {
    client,
    id,
    generation,
    sessionId: sessionId ?? cached?.sessionId,
    sessionEpoch,
    events: cached?.events ?? EMPTY_AGENT_EVENTS,
    activeRuns: cached?.activeRuns ?? EMPTY_ACTIVE_RUNS,
  };
}

/**
 * Accumulating poll of one bot's context ledger and live working activity:
 * polls every second while the bot is typing and every two seconds while idle
 * or failed. Caches `{ events, activeRuns, afterSeq, sessionId }` per
 * `QueryClient + botId` with an LRU cap so re-entering the same bot renders
 * cached messages on the first frame and fetches only incremental events from
 * the last `afterSeq`; resets only on a genuine `sessionId` rotation or
 * workspace `generation` change.
 */
export function useAgentEvents(id: string | null, sessionId?: string, generation = 0): AgentEventsFeed {
  const queryClient = useQueryClient();
  const [state, setState] = useState<AgentEventsFeedState>(() =>
    createInitialFeedState(queryClient, id, sessionId, generation),
  );

  // Synchronously reconcile cached or reset state before commit so remounts
  // and in-place bot/session/generation switches never flash empty or stale data.
  let current = state;
  if (state.client !== queryClient || state.id !== id || state.generation !== generation) {
    current = createInitialFeedState(queryClient, id, sessionId, generation, state.sessionEpoch);
    setState(current);
  } else if (isRealSessionSwitch(state.sessionId, sessionId)) {
    current = {
      client: queryClient,
      id,
      generation,
      sessionId,
      sessionEpoch: state.sessionEpoch + 1,
      events: EMPTY_AGENT_EVENTS,
      activeRuns: EMPTY_ACTIVE_RUNS,
    };
    setState(current);
  } else if (state.sessionId === undefined && sessionId !== undefined) {
    current = { ...state, sessionId };
    setState(current);
  }

  const sessionIdRef = useRef<string | undefined>(current.sessionId);
  const refreshRef = useRef<() => void>(() => {});

  // Keep sessionId ref and cached entry aligned when sessionId arrives after initial load
  // without restarting the polling loop.
  useEffect(() => {
    sessionIdRef.current = current.sessionId;
    if (id === null || current.sessionId === undefined) return;
    const entry = agentEventsByClient.get(queryClient)?.get(id);
    if (entry && entry.generation === generation && entry.sessionId === undefined) {
      writeAgentEventsCache(queryClient, id, { ...entry, sessionId: current.sessionId });
    }
  }, [queryClient, id, generation, current.sessionId]);

  useEffect(() => {
    if (id === null) {
      refreshRef.current = () => {};
      return;
    }

    const store = agentEventsStore(queryClient);
    const existing = store.get(id);
    const valid = existing
      && existing.generation === generation
      && !isRealSessionSwitch(existing.sessionId, sessionIdRef.current)
      ? existing
      : undefined;

    if (existing && !valid) {
      store.delete(id);
    }

    let currentEvents: readonly LedgerEvent[] = valid?.events ?? EMPTY_AGENT_EVENTS;
    let currentRuns: readonly BotActivity[] = valid?.activeRuns ?? EMPTY_ACTIVE_RUNS;
    let afterSeq = valid?.afterSeq ?? 0;

    if (valid) {
      const resolvedSessionId = sessionIdRef.current ?? valid.sessionId;
      sessionIdRef.current = resolvedSessionId;
      const touched: AgentEventsCacheEntry = resolvedSessionId !== valid.sessionId
        ? { ...valid, sessionId: resolvedSessionId }
        : valid;
      writeAgentEventsCache(queryClient, id, touched);
      setState((previous) => {
        if (
          previous.client !== queryClient
          || previous.id !== id
          || previous.generation !== generation
          || previous.sessionEpoch !== current.sessionEpoch
        ) {
          return previous;
        }
        if (previous.events === currentEvents && previous.activeRuns === currentRuns) {
          return previous;
        }
        return { ...previous, events: currentEvents, activeRuns: currentRuns };
      });
    }

    let cancelled = false;
    let inFlight = false;
    let pendingRefresh = false;
    let timer: number | undefined;

    const schedule = (delayMs: number): void => {
      if (cancelled) return;
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => { void poll(); }, delayMs);
    };

    const poll = async (): Promise<void> => {
      if (cancelled) return;
      if (inFlight) {
        pendingRefresh = true;
        return;
      }
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
      inFlight = true;
      let typing = false;
      let catchUp = false;
      try {
        const previousAfterSeq = afterSeq;
        const page = await agentRequest('agent.events', { id, afterSeq: previousAfterSeq });
        if (cancelled) return;
        const runs = page.activeRuns ?? EMPTY_ACTIVE_RUNS;
        const nextRuns = runs.length === 0 && currentRuns.length === 0 ? currentRuns : runs;
        typing = runs.some((run) => run.status !== 'failed');
        const normalized = page.events.length > 0 ? agentLedgerEvents(page.events) : EMPTY_AGENT_EVENTS;
        const additions = previousAfterSeq > 0
          ? normalized.filter((event) => event.seq > previousAfterSeq)
          : normalized;
        const nextEvents = additions.length > 0 ? [...currentEvents, ...additions] : currentEvents;
        const nextSeq = Math.max(previousAfterSeq, page.lastSeq ?? 0, normalized.at(-1)?.seq ?? 0);
        const eventsChanged = nextEvents !== currentEvents;
        const runsChanged = nextRuns !== currentRuns;
        currentEvents = nextEvents;
        currentRuns = nextRuns;
        afterSeq = nextSeq;
        writeAgentEventsCache(queryClient, id, {
          events: nextEvents,
          activeRuns: nextRuns,
          afterSeq: nextSeq,
          sessionId: sessionIdRef.current,
          generation,
        });
        if (eventsChanged || runsChanged) {
          setState((previous) => {
            if (
              previous.client !== queryClient
              || previous.id !== id
              || previous.generation !== generation
              || previous.sessionEpoch !== current.sessionEpoch
            ) {
              return previous;
            }
            if (previous.events === nextEvents && previous.activeRuns === nextRuns) {
              return previous;
            }
            return { ...previous, events: nextEvents, activeRuns: nextRuns };
          });
        }
        // Catch up immediately when a full page returned or filtered events advanced the sequence watermark.
        catchUp = nextSeq > previousAfterSeq && (page.events.length >= 500 || page.events.length === 0);
      } catch {
        // The bot may not have a context session yet; retry on the next tick.
      } finally {
        inFlight = false;
        if (!cancelled) {
          if (pendingRefresh) {
            pendingRefresh = false;
            void poll();
          } else {
            schedule(catchUp ? 0 : typing ? 1000 : 2000);
          }
        }
      }
    };

    refreshRef.current = () => { void poll(); };
    const stopListening = typeof window !== 'undefined'
      ? listen<{ botId?: string }>('agent-events-changed', detail => {
        if (!detail?.botId || detail.botId === id) void poll();
      })
      : undefined;
    void poll();
    return () => {
      cancelled = true;
      stopListening?.();
      refreshRef.current = () => {};
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [queryClient, id, generation, current.sessionEpoch]);

  const refresh = useCallback(() => { refreshRef.current(); }, []);
  return { events: current.events, activeRuns: current.activeRuns, refresh };
}

/** Chinese label and tone of every routine state. */
export const ROUTINE_STATE_VIEW: Record<RoutineState, { label: string; tone: 'idle' | 'muted' }> = {
  active: { label: '运行中', tone: 'idle' },
  paused: { label: '已暂停', tone: 'muted' },
};

export const WEEKDAYS: Record<string, string> = {
  mon: '周一', tue: '周二', wed: '周三', thu: '周四', fri: '周五', sat: '周六', sun: '周日',
};

export function frequencyText({ intervalMinutes, window, days, at, cron }: RoutineSchedule): string {
  if (cron !== undefined) return `Cron ${cron}`;
  const selected = Object.keys(WEEKDAYS).filter(day => days?.includes(day));
  const dayText = selected.length === 7 ? '每天'
    : selected.join(',') === 'mon,tue,wed,thu,fri' ? '工作日'
      : selected.map(day => WEEKDAYS[day]).join('、');
  if (at !== undefined) return `${dayText || '每天'} ${[at].flat().join('、')}`;
  if (intervalMinutes === undefined) return '—';
  const unit = intervalMinutes % 1440 === 0 ? `${intervalMinutes / 1440} 天`
    : intervalMinutes % 60 === 0 ? `${intervalMinutes / 60} 小时`
      : `${intervalMinutes} 分钟`;
  return [dayText, window?.replace('-', '–'), `每 ${unit}`].filter(Boolean).join(' ');
}

