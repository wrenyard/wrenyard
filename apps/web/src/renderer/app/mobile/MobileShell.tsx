import { Settings } from 'lucide-react';
import { useLayoutEffect, useState, type ReactNode } from 'react';
import { cn } from 'cn';
import type { ShellPage } from '../../../shell-contract';
import { navigate } from '../../lib/navigation';
import { useChannelReadMarker } from '../../lib/channel-read';
import { recordDesktopConversation, recordMobileDestination, usePrimaryEdgeSwipeGuard, useStackHistory } from '../../lib/mobile-stack';
import { readWorkspaceRoute } from '../../lib/detail-route';
import { useSidePanelState } from '../../lib/side-panel';
import { useVisualViewport } from '../../lib/viewport';
import { MobileSettingsDirectory } from '../../pages/settings/components/SettingsToc';
import { ConnectionMenu } from '../ConnectionMenu';
import type { Workspace } from '../useWorkspace';
import { MobileChannelList } from './MobileChannelList';
import { MobileTabBar, shouldRenderTabBar } from './MobileTabBar';
import { MobileTopBar } from './MobileTopBar';
import { primaryPage, type PrimaryPage } from '../nav';

export function isMobilePrimaryRoot({ page, conversationOpen, categoryOpen, stackDepth, activityOpen, automationOpen = false }: {
  page: ShellPage; conversationOpen: boolean; categoryOpen: boolean; stackDepth: number; activityOpen: boolean; automationOpen?: boolean;
}): boolean {
  return primaryPage(page) !== undefined && !conversationOpen && !categoryOpen && !automationOpen && stackDepth === 0 && !activityOpen;
}

export function useShellStack(page: ShellPage, workspace: Workspace, compact: boolean) {
  const [closedId, setClosedId] = useState<string>();
  const [category, setCategory] = useState<string>();
  const id = workspace.location?.page === page ? workspace.selectedId : undefined;
  const messageId = workspace.location?.page === page ? workspace.selectedMessageId : undefined;
  const conversation = (page === 'dm' || page === 'channel') && id && (!compact || closedId !== `${page}:${id}`)
    ? { page, id, ...(messageId ? { messageId } : {}) } : undefined;
  const activeCategory = page === 'settings' ? category : undefined;
  useStackHistory(workspace.generation, { conversation, restoreBase(saved) {
    const route = readWorkspaceRoute(new URL(window.location.href), saved?.page);
    const opened = saved?.conversation ?? (route.id && (route.page === 'channel' || route.page === 'dm')
      ? { page: route.page, id: route.id, ...(!route.thread && route.message ? { messageId: route.message } : {}) } : undefined);
    setClosedId(opened ? undefined : `${page}:${id}`);
    setCategory(saved?.category);
    if (opened && (opened.id !== id || opened.page !== page || opened.messageId !== messageId)) void workspace.select(opened);
    else if (saved?.category && saved.category !== category) void navigate('settings', { category: saved.category });
  } });
  useLayoutEffect(() => {
    if (compact) recordMobileDestination(workspace.generation, page, conversation, activeCategory);
    else if (conversation) recordDesktopConversation(workspace.generation, conversation);
  }, [compact, workspace.generation, page, conversation?.id, conversation?.messageId, activeCategory]);
  return { conversation, category: activeCategory, setCategory, setClosedId };
}

export function MobileShell({ page, workspace, navigation, children, unreadActivity, unreadChannels, activityOpen, onActivity, onSelectEntry, automationTitle, onBackAutomation, onTogglePin, pinningBotId, onCreateBot }: {
  page: ShellPage; workspace: Workspace; navigation: ReturnType<typeof useShellStack>; children: ReactNode; unreadActivity?: number;
  unreadChannels?: number; activityOpen?: boolean; onActivity?: () => void; onSelectEntry?: (page: PrimaryPage) => void;
  automationTitle?: string; onBackAutomation?: () => void;
  onTogglePin?: (botId: string, pinned: boolean) => void;
  pinningBotId?: string;
  onCreateBot?: () => void;
}) {
  const panel = useSidePanelState();
  const keyboardOpen = useVisualViewport(true);
  const { conversation, category, setCategory, setClosedId } = navigation;
  const [scrolled, setScrolled] = useState(false);
  const channelTab = page === 'channel' || page === 'dm';
  const channelsRoot = channelTab && !conversation;
  useChannelReadMarker(workspace.enabled && conversation?.page === 'channel' ? conversation.id : undefined, workspace);
  const settingsRoot = page === 'settings' && !category;
  const automationDetail = page === 'automation' && Boolean(automationTitle);
  const canBack = Boolean(conversation || category || automationDetail);
  const primaryRoot = isMobilePrimaryRoot({
    page,
    conversationOpen: Boolean(conversation),
    categoryOpen: Boolean(category),
    automationOpen: automationDetail,
    stackDepth: panel.stack.length,
    activityOpen: Boolean(activityOpen),
  });
  usePrimaryEdgeSwipeGuard(primaryRoot);
  function resetChrome() {
    setClosedId(undefined);
    setCategory(undefined);
    setScrolled(false);
  }
  function selectTab(next: PrimaryPage) {
    if (next !== page) resetChrome();
    if (onSelectEntry) onSelectEntry(next);
    else void navigate(next, undefined, { replace: true });
  }
  const title = channelsRoot ? '频道' : settingsRoot ? '设置' : automationDetail ? automationTitle : undefined;
  // Secondary views use native browser edge-swipe back; primary tab roots block it.
  return <div data-mobile-primary-root={primaryRoot ? 'true' : undefined}
    className={cn('flex h-full min-h-0 w-full min-w-0 flex-col bg-surface-canvas', primaryRoot && 'overscroll-x-none')}
    inert={panel.stack.length > 0 || activityOpen}>
    <MobileTopBar page={page} title={title} canBack={canBack} scrolled={scrolled} unreadActivity={unreadActivity}
      onBack={automationDetail ? onBackAutomation : undefined}
      onActivity={canBack ? undefined : onActivity} search={!canBack} leading={!canBack && !settingsRoot &&
        <button type="button" aria-label="设置" className="grid size-11 place-items-center rounded-md active:bg-surface-container"
          onClick={() => { resetChrome(); void navigate('settings'); }}><Settings size={20} /></button>} />
    <div className="flex min-h-0 flex-1 flex-col overflow-clip" onScrollCapture={event => setScrolled((event.target as HTMLElement).scrollTop > 0)}>
      {channelsRoot && <MobileChannelList channels={workspace.channels.data?.channels} bots={workspace.bots.data?.bots} selectedId={workspace.selectedId}
        selectedPage={workspace.location?.page} unreadChannelIds={workspace.channels.data?.unreadChannelIds}
        channelsError={workspace.channels.isError} botsError={workspace.bots.isError}
        onTogglePin={onTogglePin} pinningBotId={pinningBotId} onCreateBot={onCreateBot}
        onSelect={target => { setClosedId(undefined); void workspace.select(target); }} />}
      {settingsRoot && <>
        <MobileSettingsDirectory onSelect={id => { setCategory(id); void navigate('settings', { category: id }); }} />
        <div className="flex shrink-0 px-4 py-2">
          <ConnectionMenu workspace={workspace} />
        </div>
      </>}
      <div className={channelsRoot || settingsRoot ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>{children}</div>
    </div>
    {shouldRenderTabBar({ layout: 'compact', keyboardOpen, stackDepth: panel.stack.length, conversationOpen: canBack }) &&
      <MobileTabBar page={page} unfinishedWorkCount={workspace.unfinishedWorkCount} reviewCount={workspace.reviewCount}
        unreadChannels={unreadChannels} automationStatus={workspace.automationStatus} onSelect={selectTab} />}
  </div>;
}
