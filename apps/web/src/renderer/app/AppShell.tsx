import { Activity, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { canPlanTicket } from '@wrenyard/protocol/common';
import { DEFAULT_SHELL_PAGE, SHELL_PAGES, type AgentBot, type ShellPage } from '../../shell-contract';
import { Button } from '../components/ui/button';
import { useAppearance } from '../lib/appearance';
import { useChannelReadMarker } from '../lib/channel-read';
import { executeCommand, TOGGLE_COLOR_MODE } from '../lib/commands';
import { ColumnPageProvider } from '../lib/column-header';
import { shell, useShellPage } from '../lib/desktop';
import { readWorkspaceRoute } from '../lib/detail-route';
import { useShellLayout } from '../lib/layout';
import { resumeDetailHistory, type ConversationLocation } from '../lib/mobile-stack';
import { navigate, registerSettingsInterceptor, TOGGLE_LEFT_COLUMN } from '../lib/navigation';
import { closeSettingsModal, openSettingsModal, useSettingsModalState } from '../lib/settings-modal';
import { backSidePanel, closeSidePanel, getSidePanelState, openChannelPanel, openSidePanel, toggleSidePanelFullscreen, useSidePanelState, type DetailTrail } from '../lib/side-panel';
import { useTicketQuickJumpOpen } from '../lib/ticket-quick-jump';
import { listen } from '../lib/window-events';
import { AgentsPage } from '../pages/agents';
import { useUpdateAgentMutation } from '../pages/agents/queries';
import { prefillBotDraft } from '../pages/bots/BotComposer';
import { CreateBotDialog } from '../pages/bots/CreateBotDialog';
import { AutomationPage } from '../pages/automation';
import { pipelineItemKey } from '../pages/automation/model';
import { BoardPage } from '../pages/board/BoardPage';
import { Onboarding } from '../pages/board/Onboarding';
import { CreateTicketHost } from '../pages/board/CreateTicketButton';
import { WorkEmpty, WorkQueue } from '../pages/board/WorkQueue';
import { workDecisionKey, type ProjectJump } from '../pages/board/model';
import { ChannelsPage } from '../pages/channels/ChannelsPage';
import { RoutinesPage } from '../pages/routines/RoutinesPage';
import { SettingsDialog, SettingsPage } from '../pages/settings';
import { usePreferenceMutation } from '../pages/settings/queries';
import { ChannelDirectory } from './ChannelDirectory';
import { ActivityMenu, IconRail } from './IconRail';
import { MobileShell, useShellStack } from './mobile/MobileShell';
import { MobileTopBar } from './mobile/MobileTopBar';
import { PRIMARY_NAV, primaryPage, type PrimaryPage } from './nav';
import { ShellColumns } from './ShellColumns';
import { ActivityFeedView } from './side-panel/ActivityFeedView';
import { SidePanel } from './side-panel/SidePanel';
import { TicketQuickJump } from './TicketQuickJump';
import { useActivityOverlay } from './useActivityOverlay';
import { useActivityReadState, useTicketActivity } from './useTicketActivity';
import { useWorkspace, type Workspace } from './useWorkspace';
import { WorkspacePage } from './WorkspacePage';

function hasOpenPopup() {
  const popup = 'dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="popover-content"]';
  return [...document.querySelectorAll(popup)].some(element => !element.closest('[hidden], [inert], [aria-hidden="true"], [data-closed]'));
}

function escapeDetail(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return;
  const editable = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"]';
  if ((event.target instanceof Element && event.target.closest(editable)) || document.activeElement?.closest(editable)) return;
  if (hasOpenPopup()) return;
  if (!getSidePanelState().stack.length) return;
  event.preventDefault();
  backSidePanel();
}

function isSlotVisible(slot: HTMLElement) {
  return !slot.hidden && !slot.closest('[hidden], [inert]');
}

/** Move a stable portal between pane slots while retaining its subtree and scroll positions. */
function usePaneHost(className: string) {
  const [host] = useState(() => Object.assign(document.createElement('div'), { className }));
  const savedScroll = useRef(new WeakMap<HTMLElement, { top: number; left: number }>());
  const attach = useCallback((slot: HTMLDivElement | null) => {
    if (!slot) return;
    slot.append(host);
    if (isSlotVisible(slot)) {
      for (const scroller of host.querySelectorAll<HTMLElement>('[data-page-scroller]')) {
        if (scroller.closest('[hidden], [inert], [style*="display: none"]')) continue;
        const pos = savedScroll.current.get(scroller);
        if (pos) {
          scroller.scrollTop = pos.top;
          scroller.scrollLeft = pos.left;
        }
      }
    }
    return () => {
      if (host.parentNode === slot) {
        if (isSlotVisible(slot)) {
          for (const scroller of host.querySelectorAll<HTMLElement>('[data-page-scroller]')) {
            if (scroller.closest('[hidden], [inert], [style*="display: none"]')) continue;
            savedScroll.current.set(scroller, { top: scroller.scrollTop, left: scroller.scrollLeft });
          }
        }
        host.remove();
      }
    };
  }, [host]);
  return { host, attach };
}

function ExpandDirectory({ label, onClick }: { label: string; onClick: () => void }) {
  return <Button size="icon-sm" variant="ghost" aria-label={label} title={label} onClick={onClick}><PanelLeftOpen /></Button>;
}

/** Retain each conversation while its entry or the compact directory is visible. */
function ConversationPage({ page, workspace, actions }: { page: 'dm' | 'channel'; workspace: Workspace; actions?: ReactNode }) {
  const selection = useRef<Pick<Workspace, 'location' | 'selectedId' | 'selectedMessageId' | 'selectedJumpKey' | 'selectedDraft' | 'selectedDraftKey' | 'generation'> | undefined>(undefined);
  if (workspace.location?.page === page) {
    selection.current = workspace.selectedId
      ? {
          location: workspace.location,
          selectedId: workspace.selectedId,
          selectedMessageId: workspace.selectedMessageId,
          selectedJumpKey: workspace.selectedJumpKey,
          selectedDraft: workspace.selectedDraft,
          selectedDraftKey: workspace.selectedDraftKey,
          generation: workspace.generation,
        }
      : undefined;
  }
  const displayed = selection.current?.generation === workspace.generation ? { ...workspace, ...selection.current } : workspace;
  return page === 'dm' ? <WorkspacePage page={page} workspace={displayed} actions={actions} /> : <ChannelsPage workspace={displayed} actions={actions} />;
}

interface EntryPosition {
  generation: number;
  conversation?: ConversationLocation;
  detail: DetailTrail;
}

export function AppShell() {
  const compact = useShellLayout() === 'compact';
  const page = useShellPage();
  const settingsModal = useSettingsModalState();
  const quickJumpOpen = useTicketQuickJumpOpen();
  // On desktop, settings is a floating window above the page below. A `/settings` address is only a deep
  // link to that window, so the address bar keeps the page that is visible behind it.
  const [backgroundPage, setBackgroundPage] = useState<ShellPage>(() => page === 'settings' ? DEFAULT_SHELL_PAGE : page);
  const activePage = !compact && page === 'settings' ? backgroundPage : page;
  const settingsDialogOpen = !compact && settingsModal.open;
  const entry = primaryPage(activePage);
  const panel = useSidePanelState();
  const detailOpen = panel.stack.length > 0;
  const workspace = useWorkspace(true);
  const mobileNavigation = useShellStack(page, workspace, compact);
  const { generation } = workspace;
  const pages = usePaneHost('contents');
  const channelDirectory = usePaneHost('flex h-full min-h-0 flex-col');
  const shellRoot = useRef<HTMLDivElement>(null);
  const [visited, setVisited] = useState<ReadonlySet<ShellPage>>(() => new Set([activePage]));
  const [queueOpen, setQueueOpen] = useState(true);
  const [channelDirectoryOpen, setChannelDirectoryOpen] = useState(true);
  const [createBotOpen, setCreateBotOpen] = useState(false);
  const [automationSelectedKey, setAutomationSelectedKey] = useState<string | undefined>(undefined);
  const [projectJump, setProjectJump] = useState<ProjectJump & { generation: number }>();
  const afterDetail = useRef<{ page: ShellPage; generation: number; run: () => void }>(undefined);
  const { dark } = useAppearance();
  const { mutate: savePreference } = usePreferenceMutation();
  const updateAgent = useUpdateAgentMutation();
  const toggleBotPin = useCallback((id: string, pinned: boolean) => {
    updateAgent.mutate({ id, pinned });
  }, [updateAgent]);
  const pinningBotId = updateAgent.isPending ? updateAgent.variables?.id : undefined;
  const openCreateBot = useCallback(() => setCreateBotOpen(true), []);
  const handleBotCreated = useCallback((bot: AgentBot) => {
    mobileNavigation.setClosedId(undefined);
    void workspace.select({ page: 'dm', id: bot.id });
  }, [mobileNavigation, workspace]);
  const handleBotDeleted = useCallback((deletedBotId: string) => {
    closeSidePanel();
    if (compact) {
      mobileNavigation.setClosedId(`dm:${deletedBotId}`);
    }
    if (workspace.location?.page === 'dm' && workspace.selectedId === deletedBotId) {
      void navigate('dm', undefined, { replace: true });
    }
  }, [compact, mobileNavigation, workspace.location?.page, workspace.selectedId]);
  const handleBotDraftPrefill = useCallback((botId: string, text: string) => {
    closeSidePanel();
    mobileNavigation.setClosedId(undefined);
    if (workspace.location?.page !== 'dm' || workspace.selectedId !== botId) {
      void workspace.select({ page: 'dm', id: botId });
    }
    prefillBotDraft(botId, text, { conflict: 'confirm' });
  }, [mobileNavigation, workspace]);
  const positions = useRef<Partial<Record<PrimaryPage, EntryPosition>>>({});
  const resetScroll = useRef(false);
  const activityOverlay = useActivityOverlay(compact);
  const closeActivity = activityOverlay.close;

  useLayoutEffect(() => {
    if (compact) return;
    const unregister = registerSettingsInterceptor((state) => {
      closeActivity();
      openSettingsModal(state ? { category: state.category, bot: state.bot, target: state.target } : undefined);
      return true;
    });
    return () => {
      unregister();
      closeSettingsModal();
    };
  }, [compact, closeActivity]);

  useLayoutEffect(() => {
    if (compact) return;
    if (page !== 'settings') {
      setBackgroundPage(page);
      return;
    }
    openSettingsModal();
    void navigate(backgroundPage, undefined, { replace: true });
  }, [compact, page, backgroundPage]);

  useEffect(() => {
    if (quickJumpOpen && settingsDialogOpen) closeSettingsModal();
  }, [quickJumpOpen, settingsDialogOpen]);

  useEffect(() => {
    setAutomationSelectedKey(undefined);
  }, [generation]);

  useEffect(() => setVisited(previous => previous.has(activePage) ? previous : new Set(previous).add(activePage)), [activePage]);
  useLayoutEffect(() => {
    if (!entry) return;
    positions.current[entry] = { generation, conversation: mobileNavigation.conversation,
      detail: { stack: panel.stack, fullscreen: panel.fullscreen, standalone: panel.standalone } };
  }, [entry, generation, mobileNavigation.conversation, panel]);

  const workEntry = useRef<number | undefined>(undefined);
  const lastWorkTicket = useRef<{ key: string; scope: string } | undefined>(undefined);
  useEffect(() => {
    if (activePage !== 'work') {
      workEntry.current = undefined;
      return;
    }
    const { path, work, workReady } = workspace;
    const scope = `wrenyard.work.selection:${path ?? generation}`;
    const root = panel.stack[0]?.target;
    if (root?.view === 'ticket' && root.generation === generation &&
        (lastWorkTicket.current?.key !== root.ticketKey || lastWorkTicket.current.scope !== scope)) {
      lastWorkTicket.current = { key: root.ticketKey, scope };
      try { sessionStorage.setItem(scope, root.ticketKey); } catch { /* Keep the selection in memory. */ }
    }
    if (!generation || workEntry.current === generation) return;
    const route = readWorkspaceRoute(new URL(window.location.href));
    if (compact || getSidePanelState().stack.length || route.ticketKey || route.decisionKey) {
      workEntry.current = generation;
      return;
    }
    let last = lastWorkTicket.current?.scope === scope ? lastWorkTicket.current.key : undefined;
    try { last ??= sessionStorage.getItem(scope) ?? undefined; } catch { /* Keep the selection in memory. */ }
    if (!last && !workReady) return;
    workEntry.current = generation;
    const first = work.attention[0];
    if (last) openSidePanel({ view: 'ticket', ticketKey: last, generation, automatic: true });
    else if (first && 'decision' in first) openSidePanel({ view: 'work-decision', decisionKey: workDecisionKey(first.decision), generation });
    else {
      const ticket = first && ('question' in first ? first.question : first.ticket) || work.working[0];
      if (ticket) openSidePanel({ view: 'ticket', ticketKey: ticket.key, generation, automatic: true });
    }
  }, [activePage, compact, generation, panel.stack, workspace]);

  const firstChannel = workspace.channels.data?.channels[0]?.id;
  useEffect(() => {
    if (compact || activePage !== 'channel' || !firstChannel || workspace.selectedId) return;
    const route = readWorkspaceRoute(new URL(window.location.href));
    if (!route.id && !route.fullscreen) void workspace.select({ page: 'channel', id: firstChannel });
  }, [compact, activePage, firstChannel, workspace]);

  const visibleChannel = (compact ? mobileNavigation.conversation?.page === 'channel' : activePage === 'channel') ? workspace.selectedId : undefined;
  useChannelReadMarker(!compact ? visibleChannel : undefined, workspace);
  const unreadChannels = new Set(workspace.channels.data?.unreadChannelIds);
  if (visibleChannel) unreadChannels.delete(visibleChannel);
  const activity = useTicketActivity(generation, true, activityOverlay.open);
  const activityItems = activity.data?.items ?? [];
  const activityRead = useActivityReadState(activityItems);
  const unreadTicketKeys = new Set(
    activityItems.flatMap(item =>
      item.kind === 'done' && !canPlanTicket(item.ticketType) && activityRead.unreadIds.has(item.id)
        ? [item.ticketKey]
        : [],
    ),
  );
  const activityFeed = <ActivityFeedView items={activityItems} unreadIds={activityRead.unreadIds}
    markRead={activityRead.markRead} markAllRead={activityRead.markAllRead}
    pending={activity.isPending} failed={activity.isError}
    retry={() => { void activity.refetch(); }} onOpen={item => activityOverlay.close(() => {
      if (item.kind === 'bot.alert') {
        mobileNavigation.setClosedId(undefined);
        if (item.channelId) {
          void workspace.select({
            page: 'channel',
            id: item.channelId,
            ...(item.messageId && !item.threadRootId ? { messageId: item.messageId } : {}),
          });
          if (item.threadRootId) {
            openChannelPanel({
              view: 'thread',
              channelId: item.channelId,
              threadRootId: item.threadRootId,
              ...(item.messageId ? { messageId: item.messageId } : {}),
              generation,
            });
          }
        } else {
          void workspace.select({
            page: 'dm',
            id: item.botId,
            ...(item.messageId ? { messageId: item.messageId } : {}),
          });
        }
      } else {
        workspace.openTicket(item.ticketKey, item.ticketType);
      }
    })} />;

  useEffect(() => listen(TOGGLE_COLOR_MODE, () => savePreference({ id: 'appearance.colorMode', value: dark ? 'light' : 'dark' })), [dark, savePreference]);

  const directoryOpen = activePage === 'work' ? queueOpen : channelDirectoryOpen;
  // A channel thread keeps its split: Ctrl+B folds only the directory, and fullscreen stays with the thread header button.
  const togglesDetail = detailOpen && (activePage === 'projects' || (activePage === 'work' && panel.fullscreen));
  const canToggleLeft = !compact && !panel.standalone && (activePage === 'work' || entry === 'channel' || togglesDetail);
  const leftOpen = canToggleLeft ? (togglesDetail ? !panel.fullscreen : directoryOpen) : undefined;
  const selectEntryFromShortcut = useEffectEvent(selectEntry);
  useEffect(() => {
    function toggleLeft() {
      if (!canToggleLeft) return;
      if (togglesDetail) toggleSidePanelFullscreen();
      else if (activePage === 'work') setQueueOpen(open => !open);
      else if (entry === 'channel') setChannelDirectoryOpen(open => !open);
    }
    function keydown(event: KeyboardEvent) {
      if (compact || settingsDialogOpen || event.defaultPrevented || event.isComposing || event.shiftKey || event.altKey || !(event.metaKey || event.ctrlKey)) return;
      if (event.ctrlKey && !event.metaKey && /^[1-9]$/.test(event.key)) {
        const next = PRIMARY_NAV[Number(event.key) - 1];
        if (!next || event.repeat || event.keyCode === 229 || quickJumpOpen || hasOpenPopup()) return;
        event.preventDefault();
        void selectEntryFromShortcut(next.id);
        return;
      }
      if (!entry || event.key.toLowerCase() !== 'b') return;
      event.preventDefault();
      if (!event.repeat) executeCommand('view.toggleSidebar');
    }
    const off = listen(TOGGLE_LEFT_COLUMN, toggleLeft);
    window.addEventListener('keydown', keydown);
    return () => { off(); window.removeEventListener('keydown', keydown); };
  }, [compact, settingsDialogOpen, quickJumpOpen, activePage, entry, canToggleLeft, togglesDetail]);

  useEffect(() => {
    window.addEventListener('keydown', escapeDetail);
    return () => window.removeEventListener('keydown', escapeDetail);
  }, []);

  function scrollEntryToTop() {
    resetScroll.current = false;
    for (const element of shellRoot.current?.querySelectorAll<HTMLElement>('[data-page-scroller]') ?? []) {
      if (!element.closest('[hidden], [inert], [style*="display: none"]')) element.scrollTop = 0;
    }
  }
  useLayoutEffect(() => {
    if (resetScroll.current && !detailOpen) scrollEntryToTop();
  }, [detailOpen]);

  async function selectEntry(next: PrimaryPage) {
    if (entry === next) {
      if (page === 'work') workEntry.current = generation;
      if (compact && page === 'automation') setAutomationSelectedKey(undefined);
      if (detailOpen) {
        resetScroll.current = true;
        closeSidePanel();
      } else scrollEntryToTop();
      return;
    }
    if (compact) setAutomationSelectedKey(undefined);
    activityOverlay.close();
    const remembered = positions.current[next];
    const position = !compact && remembered?.generation === generation ? remembered : undefined;
    if (next === 'work' && position) workEntry.current = generation;
    if (position?.conversation) await workspace.select(position.conversation);
    else await navigate(next, undefined, compact ? { replace: true } : undefined);
    if (position) resumeDetailHistory(generation, position.detail, position.conversation);
  }

  useEffect(() => {
    const request = afterDetail.current;
    if (!request) return;
    if (request.page !== page || request.generation !== generation) afterDetail.current = undefined;
    else if (!detailOpen) {
      afterDetail.current = undefined;
      request.run();
    }
  }, [detailOpen, page, generation]);

  function navigateFromSearch(next: ShellPage, run: () => void) {
    if (next === page && detailOpen) {
      afterDetail.current = { page, generation, run };
      closeSidePanel();
    } else run();
  }

  function openSearchPage(next: PrimaryPage | 'settings') {
    if (next === 'settings') {
      if (!compact) {
        activityOverlay.close();
        openSettingsModal();
        return;
      }
      navigateFromSearch(next, () => {
        mobileNavigation.setCategory(undefined);
        void navigate(next);
      });
    } else void selectEntry(next);
  }

  function revealProjectNode(jump: ProjectJump) {
    setProjectJump({ generation, ...jump });
  }

  function locateTicket(jump: ProjectJump, narrow = compact) {
    if (activePage !== 'projects') return openProject(jump);
    revealProjectNode(jump);
    if (narrow) closeSidePanel();
    else if (panel.fullscreen) toggleSidePanelFullscreen();
  }

  function openProject(jump: ProjectJump) {
    navigateFromSearch('projects', () => {
      revealProjectNode(jump);
      void navigate('projects', undefined, compact ? { replace: true } : undefined);
    });
  }

  function openSearchConversation(target: ConversationLocation) {
    navigateFromSearch(target.page, () => {
      mobileNavigation.setClosedId(undefined);
      void workspace.select(target);
    });
  }

  function openSetup(category: 'session' | 'models') {
    if (compact) mobileNavigation.setCategory(category);
    void navigate('settings', category === 'session' && !compact ? { target: 'session.workspace' } : { category });
  }

  const workspaceReady = workspace.workspaceStatus === 'configured';
  const piReady = workspace.models.data?.piReady === true;
  const projects = Array.isArray(workspace.projects.data) ? workspace.projects.data.map(project => project.name) : [];
  const showSetup = workspace.workspaceStatus && (!workspaceReady || !projects.length || !piReady || !workspace.tickets.data?.length);
  const onboarding = showSetup && <Onboarding generation={generation} workspaceReady={workspaceReady} piReady={piReady}
    projects={projects} onWorkspace={() => openSetup('session')} onModels={() => openSetup('models')} />;

  function renderPage(id: ShellPage) {
    if (id === 'settings') return <SettingsPage />;
    if (id === 'channel' || id === 'dm') return <ConversationPage page={id} workspace={workspace}
      actions={!compact && !channelDirectoryOpen && <ExpandDirectory label="展开频道目录" onClick={() => setChannelDirectoryOpen(true)} />} />;
    if (id === 'projects') return <WorkspacePage page={id} workspace={workspace}>
      {workspace.tickets.data ? <BoardPage tickets={workspace.tickets.data} generation={generation} workspacePath={workspace.path} registered={projects} onboarding={onboarding}
        projectJump={projectJump?.generation === generation ? projectJump : undefined} /> : !workspaceReady && onboarding}
    </WorkspacePage>;
    if (id === 'work') {
      const { tickets, channels, work, devices } = workspace;
      const loading = tickets.isLoading || channels.isLoading;
      const emptyState = (tickets.isError || channels.isError || loading) && <div role="status" className="space-y-1 px-4 py-8 text-center text-sm text-muted-foreground">
        {tickets.isError && <p>读取单据失败 · {tickets.error.message}</p>}
        {channels.isError && <p>读取频道决策失败 · {channels.error.message}</p>}
        {loading && <p>正在读取工作队列…</p>}
      </div>;
      return <WorkQueue key={generation} work={work} tickets={tickets.data ?? []} channels={channels.data?.channels} devices={devices}
        generation={generation} selected={activePage === id ? panel.stack[0]?.id : undefined} emptyState={emptyState || (compact && onboarding)}
        unreadTicketKeys={unreadTicketKeys} onReadTicket={activityRead.markTicketRead} onCollapse={() => setQueueOpen(false)} />;
    }
    if (id === 'automation') {
      const { pipelines, devices } = workspace;
      return (
        <AutomationPage
          generation={generation}
          pipelines={pipelines.data?.pipelines ?? []}
          loading={pipelines.isPending}
          fetching={pipelines.isFetching}
          error={pipelines.isError ? pipelines.error : null}
          onRetry={() => { void pipelines.refetch(); }}
          devices={devices}
          api={shell}
          selectedKey={automationSelectedKey}
          onSelectKey={setAutomationSelectedKey}
          mobileTopBarManaged={compact}
        />
      );
    }
    return id === 'agents' ? <AgentsPage generation={generation} /> : <RoutinesPage />;
  }

  const workCanvas = activePage === 'work' && !panel.fullscreen;
  const expandQueue = !queueOpen && <ExpandDirectory label="展开工作队列" onClick={() => setQueueOpen(true)} />;
  const workEmpty = <>
    {!queueOpen && <header className="flex h-11 shrink-0 items-center border-b px-2">{expandQueue}</header>}
    {onboarding && !workspace.unfinishedWorkCount && !workspace.work.completed.length && (workspace.workReady || !workspaceReady)
      ? <div className="flex min-h-0 flex-1 overflow-auto">{onboarding}</div>
      : workspace.workReady ? <WorkEmpty queued={workspace.work.queued.length} generation={generation} />
      : <p role="status" className="m-auto text-sm text-muted-foreground">正在读取工作队列…</p>}
  </>;
  const selectedAutomationPipeline = automationSelectedKey
    ? workspace.pipelines.data?.pipelines.find(item => pipelineItemKey(item.project, item.config.id) === automationSelectedKey)
    : undefined;
  const unreadActivity = activityRead.unreadIds.size;
  const content = <div ref={shellRoot} data-app-shell="" className="flex h-full min-h-0 flex-col overflow-clip bg-surface-shell">
    {!compact && createPortal(<>
      <header className="flex h-11 shrink-0 items-center justify-between border-b px-3">
        <h1 className="text-sm font-semibold">频道</h1>
        <Button size="icon-sm" variant="ghost" aria-label="收起频道目录" title="收起频道目录"
          onClick={() => setChannelDirectoryOpen(false)}><PanelLeftClose /></Button>
      </header>
      <ChannelDirectory page={activePage} selectedId={workspace.selectedId} channels={workspace.channels.data?.channels}
        unreadChannelIds={workspace.channels.data?.unreadChannelIds} bots={workspace.bots.data?.bots}
        channelsFailed={workspace.channels.isError} botsFailed={workspace.bots.isError}
        onSelect={workspace.select} onTogglePin={toggleBotPin} pinningBotId={pinningBotId} onCreateBot={openCreateBot} />
    </>, channelDirectory.host)}
    {!compact && <div data-shell-top-edge="" aria-hidden="true" className="hidden shrink-0 bg-surface-shell" />}
    {compact ? <>
      <MobileShell workspace={workspace} page={page} navigation={mobileNavigation} unreadActivity={unreadActivity}
        unreadChannels={unreadChannels.size} activityOpen={activityOverlay.open} onActivity={activityOverlay.toggle} onSelectEntry={selectEntry}
        automationTitle={selectedAutomationPipeline?.config.name}
        onBackAutomation={() => setAutomationSelectedKey(undefined)}
        onTogglePin={toggleBotPin} pinningBotId={pinningBotId} onCreateBot={openCreateBot}>
        <div ref={pages.attach} className="contents" />
      </MobileShell>
      <SidePanel api={shell} workspace={workspace} onLocateTicket={locateTicket} onBotDeleted={handleBotDeleted} onBotDraftPrefill={handleBotDraftPrefill} />
    </> : <div data-shell-content="" className="flex min-h-0 flex-1">
      <IconRail page={activePage} settingsOpen={settingsDialogOpen} workspace={workspace} unreadChannels={unreadChannels.size}
        onSelect={selectEntry}
        onSettings={() => { activityOverlay.close(); openSettingsModal(); }}
        activity={<ActivityMenu open={activityOverlay.open} setOpen={activityOverlay.setOpen} unread={unreadActivity}>{activityFeed}</ActivityMenu>} />
      <div className="flex min-h-0 min-w-0 flex-1 py-2 pr-2">
        <ShellColumns page={activePage} open={detailOpen} fullscreen={panel.fullscreen}
          directoryOpen={directoryOpen}
          directory={<div className="contents" ref={activePage === 'work' ? pages.attach : channelDirectory.attach} />}
          main={<div ref={pages.attach} className="contents" />}
          detail={(full, narrow) => <SidePanel api={shell} workspace={workspace} overlay={full} narrow={narrow} workCanvas={workCanvas}
            onLocateTicket={jump => locateTicket(jump, narrow)} onBotDeleted={handleBotDeleted} onBotDraftPrefill={handleBotDraftPrefill} actions={workCanvas ? expandQueue : undefined} />}
          parkedPage={<div ref={pages.attach} hidden inert />}
          workEmpty={workEmpty} />
      </div>
    </div>}
    {createPortal(SHELL_PAGES.map(id => (compact || id !== 'settings') && (visited.has(id) || id === activePage) &&
      <Activity key={id} mode={id === activePage ? 'visible' : 'hidden'}><ColumnPageProvider page={id}>
        <div className="flex min-h-0 flex-1 flex-col">{renderPage(id)}</div>
      </ColumnPageProvider></Activity>), pages.host)}
    {compact && activityOverlay.open && <section aria-label="动态" className="fixed inset-0 z-50 flex h-[var(--app-height,100dvh)] min-w-0 flex-col bg-surface-canvas pl-(--safe-left) pr-(--safe-right)">
      <MobileTopBar canBack slots={false} title="动态" onBack={() => activityOverlay.close()} />
      <div className="min-h-0 flex-1 overflow-auto pb-(--safe-bottom)">{activityFeed}</div>
    </section>}
    {!compact && <SettingsDialog open={settingsDialogOpen} requestToken={settingsModal.requestToken}
      target={settingsModal.target} onClose={closeSettingsModal} />}
    <CreateBotDialog open={createBotOpen} onOpenChange={setCreateBotOpen} onCreated={handleBotCreated} />
    <TicketQuickJump generation={generation} channels={workspace.channels} bots={workspace.bots} dark={dark} leftOpen={leftOpen}
      onProjectTicket={activePage === 'projects' ? revealProjectNode : undefined}
      onPage={openSearchPage} onProject={group => openProject({ group })} onConversation={openSearchConversation} />
  </div>;
  return <CreateTicketHost api={shell} generation={generation} workspaceScope={workspace.path}>{content}</CreateTicketHost>;
}
