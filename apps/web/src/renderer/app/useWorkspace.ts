import type { ActivityItem } from '@wrenyard/protocol/daemon';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { makeDetailEntry, openSidePanel, restoreDetail, type DetailEntry } from '../lib/side-panel';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { canPlanTicket, type TicketType } from '@wrenyard/protocol/common';
import { normalizeWorkspaceAddress, readWorkspaceRoute } from '../lib/detail-route';
import { seedDetailHistory, type ConversationLocation } from '../lib/mobile-stack';
import { useShellLayout } from '../lib/layout';
import { emit, listen, transport } from '../lib/web-transport';
import { shell } from '@/renderer/lib/desktop';
import { useNowPast } from '@/renderer/hooks/use-now';
import { navigate, useCurrentLocation } from '@/renderer/lib/navigation';
import { MODEL_SETTINGS_STALE_TIME_MS, modelSettingsQuery, projectCatalogQuery, settingsQuery, useDevices } from '@/renderer/lib/queries';
import { useAgentsQuery } from '@/renderer/pages/agents/queries';
import { automationNavStatus, pipelineListQuery } from '@/renderer/pages/automation';
import { workspaceChannelsKey } from '../lib/channel-read';
import { groupWork, idleDeadlines, workDecisionKey } from '../pages/board/model';
import { ticketDetailQuery, useTicketSummaries } from '../lib/ticket-queries';

let jumpSequence = 0;

export function openWorkspaceDeepLink(generation: number, compact = false, type?: TicketType) {
  if (history.state?.wyLocation?.generation === generation) return;
  const { page, fullscreen, ticketKey, decisionKey, id, thread, message, draft } = readWorkspaceRoute(normalizeWorkspaceAddress());
  const destination = fullscreen && type && canPlanTicket(type) ? 'projects' : page;
  const conversation = id && (page === 'channel' || page === 'dm')
    ? { page, id, ...(!thread && message ? { messageId: message } : {}), ...(page === 'dm' && draft ? { draft } : {}) }
    : undefined;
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
  if (conversation) void navigate(page, {
    id: conversation.id,
    generation: String(generation),
    ...(conversation.messageId ? { messageId: conversation.messageId } : {}),
    ...(conversation.draft ? { draft: conversation.draft, draftKey: String(++jumpSequence) } : {}),
  });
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
  // SSE events invalidate the channel and router snapshots. Keep a slow recovery read for stream outages.
  const polling = { enabled: enabled && (Boolean(generation) || settings.isError), refetchInterval: 30_000 };
  const root = ['workspace', generation];
  const channels = useQuery({ ...polling, queryKey: workspaceChannelsKey(generation), queryFn: ({ signal }) => shell.channel.list({ includeDecisions: true }, signal) });
  // Every primary page keeps the lightweight summaries, so the Work entry counts unfinished tasks everywhere.
  const tickets = useTicketSummaries(shell.ticket, generation, {}, enabled);
  const router = useQuery({ ...polling, queryKey: [...root, 'router'], queryFn: () => shell.router.status() });
  const pipelines = useQuery({
    ...pipelineListQuery(shell.pipeline, generation),
    enabled: polling.enabled && Boolean(shell.pipeline),
  });
  const automationStatus = automationNavStatus(pipelines.data?.pipelines);
  const workspaceStatus = settings.data?.service.workspace.status;
  const projects = useQuery({ ...projectCatalogQuery(shell.project, generation), enabled: enabled && generation > 0 && !!shell.project });
  const models = useQuery({ ...modelSettingsQuery, enabled: enabled && Boolean(shell.config), refetchInterval: MODEL_SETTINGS_STALE_TIME_MS });
  const bots = useAgentsQuery(enabled);
  const location = useCurrentLocation();
  const selectedId = location?.state?.generation === String(generation) ? location.state.id : undefined;
  const selectedMessageId = location?.state?.generation === String(generation) ? location.state.messageId : undefined;
  const selectedJumpKey = location?.state?.generation === String(generation) ? location.state.jump : undefined;
  const selectedDraft = location?.state?.generation === String(generation) ? location.state.draft : undefined;
  const selectedDraftKey = location?.state?.generation === String(generation) ? location.state.draftKey : undefined;
  function select(target: ConversationLocation) {
    return navigate(target.page, {
      id: target.id,
      generation: String(generation),
      ...(target.messageId ? { messageId: target.messageId, jump: String(++jumpSequence) } : {}),
      ...(target.draft !== undefined ? { draft: target.draft, draftKey: String(++jumpSequence) } : {}),
    });
  }
  const devices = useDevices();
  const decisions = channels.data?.decisions ?? [];
  const decisionDates = new Map(decisions.map(decision => [workDecisionKey(decision), decision.createdAt] as const));
  const counted = tickets.data;
  // Recent completions age out and idle tickets need attention on their own, so the groups follow the clock between list refreshes.
  const now = useNowPast(idleDeadlines(counted ?? []));
  const work = groupWork(counted ?? [], decisions, devices, decisionDates, now);
  const workReady = (!tickets.isPending || tickets.fetchStatus === 'paused') && (!channels.isPending || channels.fetchStatus === 'paused');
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
    // The question of a queued ticket is not another ticket.
    unfinishedWorkCount: work.attention.filter(item => !('question' in item)).length + work.working.length + work.queued.length, enabled, generation, path, location, selectedId, selectedMessageId, selectedJumpKey, selectedDraft, selectedDraftKey,
    channels, tickets, router, pipelines, automationStatus, bots, models, workspaceStatus, projects, select, openTicket };
}

export type Workspace = ReturnType<typeof useWorkspace>;
