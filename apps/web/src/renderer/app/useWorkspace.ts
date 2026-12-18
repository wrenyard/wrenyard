import type { ActivityItem } from '@wrenyard/protocol/daemon';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { makeDetailEntry, openSidePanel, restoreDetail, type DetailEntry } from '../lib/side-panel';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { canPlanTicket, type TicketType } from '@wrenyard/protocol/common';
import { normalizeWorkspaceAddress, readWorkspaceRoute } from '../lib/detail-route';
import { seedDetailHistory, type ConversationLocation } from '../lib/mobile-stack';
import { useShellLayout } from '../lib/layout';
import { emit, listen, transport } from '../lib/web-transport';
import { shell } from '@/renderer/lib/desktop';
import { useNowMinute } from '@/renderer/hooks/use-now';
import { navigate, useCurrentLocation } from '@/renderer/lib/navigation';
import { modelSettingsQuery, projectCatalogQuery, settingsQuery, useDevices } from '@/renderer/lib/queries';
import { useAgentsQuery } from '@/renderer/pages/agents/queries';
import { workspaceChannelsKey } from '../lib/channel-read';
import { groupWork, workDecisionKey } from '../pages/board/model';
import { ticketDetailQuery, useTicketSummaries } from '../lib/ticket-queries';

export function openWorkspaceDeepLink(generation: number, compact = false, type?: TicketType) {
  if (history.state?.wyLocation?.generation === generation) return;
  const { page, fullscreen, ticketKey, decisionKey, id, thread, message } = readWorkspaceRoute(normalizeWorkspaceAddress());
  const destination = fullscreen && type && canPlanTicket(type) ? 'projects' : page;
  const conversation = id && (page === 'channel' || page === 'dm') ? { page, id } : undefined;
  const stack: DetailEntry[] = [];
  if (conversation?.page === 'channel' && thread) {
    stack.push(makeDetailEntry({ channelPanel: { view: 'thread', generation, channelId: conversation.id, threadRootId: thread, messageId: message } }));
  }
  if (ticketKey) stack.push(makeDetailEntry({ target: { view: 'ticket', ticketKey, generation } }));
  else if (page === 'work' && decisionKey) stack.push(makeDetailEntry({ target: { view: 'work-decision', decisionKey, generation } }));
  if (stack.length || (compact && conversation)) {
    seedDetailHistory(generation, destination, { stack, fullscreen, standalone: fullscreen }, conversation, compact && Boolean(conversation));
    if (destination !== page) emit('web-page', destination);
  }
  if (conversation) void navigate(page, { id: conversation.id, generation: String(generation) });
}

const subscribeWorkspace = (change: () => void) => listen('web-workspace-identity', change);

export function useWorkspace(enabled: boolean) {
  const settings = useQuery({ ...settingsQuery, enabled });
  const liveGeneration = useSyncExternalStore(subscribeWorkspace, transport.workspaceGeneration, transport.workspaceGeneration);
  const generation = liveGeneration || settings.data?.service.workspace.generation || 0;
  const path = settings.data?.service.workspace.path;
  const openedGeneration = useRef(0);
  const compact = useShellLayout() === 'compact';
  const cache = useQueryClient();
  useEffect(() => {
    if (!generation) return;
    if (openedGeneration.current && openedGeneration.current !== generation) {
      openedGeneration.current = generation;
      restoreDetail();
      void navigate(readWorkspaceRoute(new URL(window.location.href)).page);
      return;
    }
    openedGeneration.current = generation;
    if (history.state?.wyLocation?.generation === generation) return;
    const address = window.location.href;
    const { fullscreen, ticketKey } = readWorkspaceRoute(new URL(address));
    if (!fullscreen || !ticketKey) {
      openWorkspaceDeepLink(generation, compact);
      return;
    }
    let cancelled = false;
    function open(type?: TicketType) {
      if (!cancelled && window.location.href === address) openWorkspaceDeepLink(generation, compact, type);
    }
    void cache.fetchQuery(ticketDetailQuery(shell.ticket, generation, ticketKey)).then(ticket => open(ticket.type), () => open());
    return () => { cancelled = true; };
  }, [cache, generation, compact]);
  const polling = { enabled: enabled && (Boolean(generation) || settings.isError), refetchInterval: 3000 };
  const root = ['workspace', generation];
  const channels = useQuery({ ...polling, queryKey: workspaceChannelsKey(generation), queryFn: ({ signal }) => shell.channel.list({ includeDecisions: true }, signal) });
  // Every primary page keeps the lightweight summaries, so the Work entry counts unfinished tasks everywhere.
  const tickets = useTicketSummaries(shell.ticket, generation, {}, enabled);
  const router = useQuery({ ...polling, queryKey: [...root, 'router'], queryFn: () => shell.router.status() });
  const workspaceStatus = settings.data?.service.workspace.status;
  const projects = useQuery({ ...projectCatalogQuery(shell.project, generation), enabled: enabled && generation > 0 && !!shell.project });
  const models = useQuery({ ...modelSettingsQuery, enabled: enabled && Boolean(shell.config), refetchInterval: 15000 });
  const bots = useAgentsQuery(enabled);
  const location = useCurrentLocation();
  const selectedId = location?.state?.generation === String(generation) ? location.state.id : undefined;
  function select(target: ConversationLocation) {
    return navigate(target.page, { id: target.id, generation: String(generation) });
  }
  const devices = useDevices();
  const decisions = channels.data?.decisions ?? [];
  // Decision list rows carry message references. Read the original thread for its immutable timestamps.
  const decisionsByThread = new Map<string, typeof decisions>();
  for (const decision of decisions) {
    const key = `${decision.channelId}:${decision.threadRootId}`;
    const existing = decisionsByThread.get(key);
    if (existing) existing.push(decision);
    else decisionsByThread.set(key, [decision]);
  }
  const threads = [...decisionsByThread.values()];
  const threadQueries = useQueries({ queries: threads.map(rows => {
    const { channelId, threadRootId } = rows[0];
    return { queryKey: [...root, 'work-decision-dates', channelId, threadRootId, [...new Set(rows.map(row => row.messageId))].sort()],
      queryFn: () => shell.channel.thread.list({ channelId, threadRootId }), enabled, staleTime: Infinity, retry: false };
  }) });
  const datesByMessage = new Map<string, string>();
  threads.forEach(([{ channelId }], index) => {
    const thread = threadQueries[index].data;
    if (thread) for (const message of [thread.root, ...thread.replies]) {
      datesByMessage.set(`${channelId}:${message.id}`, message.createdAt);
    }
  });
  const decisionDates = new Map(decisions.flatMap(decision => {
    const date = datesByMessage.get(`${decision.channelId}:${decision.messageId}`);
    return date ? [[workDecisionKey(decision), date] as const] : [];
  }));
  const counted = tickets.data;
  // Recent completions age out of the queue on their own, so the groups follow the clock between list refreshes.
  const now = useNowMinute();
  const work = groupWork(counted ?? [], decisions, devices, decisionDates, now);
  const workReady = (!tickets.isPending || tickets.fetchStatus === 'paused') && (!channels.isPending || channels.fetchStatus === 'paused') &&
    !threadQueries.some(query => query.isPending && query.isFetching);
  function openTicket(key: string, type?: ActivityItem['ticketType']) {
    const knownType = type ?? counted?.find(ticket => ticket.key === key)?.type;
    function open(ticketType?: TicketType) {
      void navigate(ticketType && canPlanTicket(ticketType) ? 'projects' : 'work');
      openSidePanel({ view: 'ticket', generation, ticketKey: key });
    }
    if (knownType) open(knownType);
    else void cache.fetchQuery(ticketDetailQuery(shell.ticket, generation, key)).then(ticket => open(ticket.type), () => open());
  }
  return { work, workReady, devices, reviewCount: work.attention.length,
    unfinishedWorkCount: work.attention.length + work.working.length + work.queued.length, enabled, generation, path, location, selectedId,
    channels, tickets, router, bots, models, workspaceStatus, projects, select, openTicket };
}

export type Workspace = ReturnType<typeof useWorkspace>;
