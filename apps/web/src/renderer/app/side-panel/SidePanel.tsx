import { Activity, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { GitCompareArrows, LocateFixed, Plus } from 'lucide-react';
import type { ChannelDecision } from '@wrenyard/protocol/channel';
import { cn } from 'cn';
import { Button } from '../../components/ui/button';
import { MobileStackView } from '../mobile/MobileStackView';
import { platformLabel } from '../../lib/connector-labels';
import { useShellLayout } from '../../lib/layout';
import { BotProfilePanel } from '../../pages/bots/BotProfilePanel';
import { ConnectorListContent } from '../../pages/bots/BotConnectorsListPage';
import { ConnectorEditorForm } from '../../pages/bots/BotConnectorEditorPage';
import { prefillBotDraft } from '../../pages/bots/BotComposer';
import { BotRoutinesListContent } from '../../pages/bots/BotRoutinesListPage';
import { BotRoutineDetailContent } from '../../pages/bots/BotRoutineDetailPage';
import { BotRoutineHistoryContent } from '../../pages/bots/BotRoutineHistoryPage';
import { routineCreateDraft, routineEditDraft, routineTitle } from '../../pages/bots/routine-shared';
import { ChannelDrawer } from '../../pages/channels/ChannelDrawer';
import type { Workspace } from '../useWorkspace';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { renderPanelContent, SIDE_PANEL_TITLES } from './views';
import { DetailHeader, detailPresentation } from './SidePanelView';
import { backSidePanel, closeSidePanel, pushSidePanel, useSidePanelState, type DetailEntry, type SidePanelViewId } from '../../lib/side-panel';
import { workspacePageUrl } from '../../lib/detail-route';
import { projectJumpForTicket, workDecisionKey, type ProjectJump } from '../../pages/board/model';
import { ChannelReviewCard } from '../../pages/tickets/TicketReviewCard';
import { TicketBreadcrumb } from '../../pages/tickets/TicketWorkbench';
import { TranscriptHeading } from '../../pages/tickets/TicketSessionInspector';
import { IntentIconButton } from '../../pages/tickets/IntentControls';
import { ticketDetailQuery, ticketSummaryKey } from '../../lib/ticket-queries';

function LocateTicket({ api, generation, ticketKey, workspace, onLocate }: {
  api: WorkspaceBridge; generation: number; ticketKey: string; workspace?: Workspace; onLocate: (jump: ProjectJump) => void;
}) {
  const cache = useQueryClient();
  const { data, isPending } = useQuery(ticketDetailQuery(api.ticket, generation, ticketKey));
  // Exact-key jumps can resolve a summary outside the workspace list before the detail arrives.
  const ticket = isPending ? workspace?.tickets.data?.find(row => row.key === ticketKey)
    ?? cache.getQueryData<WorkspaceResult<'ticket.summaries'>>(ticketSummaryKey(generation, { keys: [ticketKey] }))?.[0] : data;
  const jump = ticket && projectJumpForTicket(ticket);
  if (!jump) return null;
  return <IntentIconButton label="在项目页面中查看" description="在项目页面中查看" onClick={() => onLocate(jump)}>
    <LocateFixed aria-hidden="true" />
  </IntentIconButton>;
}

function isBotPanelView(view: SidePanelViewId): boolean {
  return (
    view === 'bot-profile'
    || view === 'bot-connectors'
    || view === 'bot-connector-editor'
    || view === 'bot-routines'
    || view === 'bot-routine-detail'
    || view === 'bot-routine-history'
  );
}

export function SidePanel({ api, workspace, overlay = false, narrow = false, workCanvas = false, actions, onLocateTicket, onBotDeleted, onBotDraftPrefill }: {
  api: WorkspaceBridge; workspace?: Workspace; overlay?: boolean; narrow?: boolean; workCanvas?: boolean; actions?: ReactNode;
  onLocateTicket?: (jump: ProjectJump) => void;
  onBotDeleted?: (botId: string) => void;
  onBotDraftPrefill?: (botId: string, text: string) => void;
}) {
  const panel = useSidePanelState();
  const compact = useShellLayout() === 'compact';
  const top = panel.stack.at(-1);
  const [fileActions, setFileActions] = useState<HTMLSpanElement | null>(null);
  function jumpToBotDraft(botId: string, text: string) {
    if (onBotDraftPrefill) {
      onBotDraftPrefill(botId, text);
      return;
    }
    closeSidePanel();
    if (workspace && (workspace.location?.page !== 'dm' || workspace.selectedId !== botId)) {
      void workspace.select({ page: 'dm', id: botId });
    }
    prefillBotDraft(botId, text, { conflict: 'confirm' });
  }
  function content(entry: DetailEntry) {
    const resource = entry.channelPanel ?? entry.target;
    if (workspace && !isBotPanelView(resource.view) && 'generation' in resource && resource.generation !== workspace.generation) return null;
    if (entry.channelPanel) return workspace && <ChannelDrawer api={api} panel={entry.channelPanel} workspace={workspace} />;
    if (entry.target.view === 'work-decision') return workspace && <WorkDecision api={api} workspace={workspace} decisionKey={entry.target.decisionKey} />;
    if (entry.target.view === 'bot-profile') {
      const { botId, botName, generation } = entry.target;
      const bot = workspace?.bots?.data?.bots.find(candidate => candidate.id === botId);
      const isBuiltInProjectBot = workspace?.channels?.data?.channels.some(
        channel => channel.rootProject !== undefined && channel.ownerBotId === botId,
      ) ?? false;
      return (
        <BotProfilePanel
          botId={botId}
          botName={bot?.name ?? botName}
          bot={bot}
          isBuiltInProjectBot={isBuiltInProjectBot}
          inSidePanel
          generation={generation}
          onDeleted={onBotDeleted}
        />
      );
    }
    if (entry.target.view === 'bot-connectors') {
      const { botId, botName, generation } = entry.target;
      const bot = workspace?.bots?.data?.bots.find(candidate => candidate.id === botId);
      const resolvedName = bot?.name ?? botName;
      return (
        <div data-page="bot-connectors-list" className="mx-auto flex w-full max-w-2xl flex-col gap-4 p-5">
          <ConnectorListContent
            botId={botId}
            onAdd={initialPlatform => pushSidePanel({
              view: 'bot-connector-editor',
              botId,
              botName: resolvedName,
              initialPlatform,
              generation,
            })}
            onEdit={connector => pushSidePanel({
              view: 'bot-connector-editor',
              botId,
              botName: resolvedName,
              connector,
              generation,
            })}
          />
        </div>
      );
    }
    if (entry.target.view === 'bot-connector-editor') {
      const { botId, connector, initialPlatform } = entry.target;
      return (
        <div data-page="bot-connector-editor" className="mx-auto flex w-full max-w-2xl flex-col gap-4 p-5">
          <ConnectorEditorForm
            botId={botId}
            connector={connector}
            initialPlatform={initialPlatform}
            onCancel={backSidePanel}
            onSaved={backSidePanel}
            onDeleted={backSidePanel}
          />
        </div>
      );
    }
    if (entry.target.view === 'bot-routines') {
      const { botId, botName, generation } = entry.target;
      const bot = workspace?.bots?.data?.bots.find(candidate => candidate.id === botId);
      const resolvedName = bot?.name ?? botName;
      return (
        <div data-page="bot-routines" className="mx-auto flex w-full max-w-2xl flex-col gap-4 p-5">
          <BotRoutinesListContent
            botId={botId}
            onSelectRoutine={(routine) => pushSidePanel({
              view: 'bot-routine-detail',
              botId,
              routineId: routine.id,
              botName: resolvedName,
              routineTitle: routineTitle(routine),
              generation,
            })}
            onCreate={() => jumpToBotDraft(botId, routineCreateDraft())}
          />
        </div>
      );
    }
    if (entry.target.view === 'bot-routine-detail') {
      const { botId, routineId, botName, generation } = entry.target;
      const bot = workspace?.bots?.data?.bots.find(candidate => candidate.id === botId);
      const resolvedName = bot?.name ?? botName;
      return (
        <div data-page="bot-routine-detail" className="mx-auto flex w-full max-w-2xl flex-col gap-4 p-5">
          <BotRoutineDetailContent
            botId={botId}
            routineId={routineId}
            onOpenHistory={(routine) => pushSidePanel({
              view: 'bot-routine-history',
              botId,
              routineId: routine.id,
              botName: resolvedName,
              routineTitle: routineTitle(routine),
              generation,
            })}
            onEdit={(routine) => jumpToBotDraft(botId, routineEditDraft(routine))}
            onDeleted={backSidePanel}
            onBack={backSidePanel}
          />
        </div>
      );
    }
    if (entry.target.view === 'bot-routine-history') {
      const { routineId } = entry.target;
      return (
        <div data-page="bot-routine-history" className="mx-auto flex w-full max-w-2xl flex-col gap-4 p-5">
          <BotRoutineHistoryContent routineId={routineId} />
        </div>
      );
    }
    return renderPanelContent(entry.target, api, entry === top ? fileActions : null);
  }
  /** The ticket an entry shows or belongs to: the ticket itself, a ticket card of a channel, or the diff of one. */
  function ticketKeyOf(entry: DetailEntry): string | undefined {
    const target = entry.target ?? entry.channelPanel;
    if (target.view === 'ticket') return 'ticketKey' in target ? target.ticketKey : target.card.ticketKey;
    return target.view === 'ticket-diff' || target.view === 'ticket-evidence-detail' ? target.ticketKey : undefined;
  }
  function headerAction(entry: DetailEntry) {
    const target = entry.target ?? entry.channelPanel;
    if (target.view === 'ticket-file' && entry === top) return <span className="contents" ref={setFileActions} />;
    if (target.view === 'bot-connectors') {
      const { botId, botName, generation } = target;
      const bot = workspace?.bots?.data?.bots.find(candidate => candidate.id === botId);
      return (
        <Button
          type="button"
          size="xs"
          onClick={() => pushSidePanel({
            view: 'bot-connector-editor',
            botId,
            botName: bot?.name ?? botName,
            generation,
          })}
        >
          <Plus className="size-3.5" aria-hidden="true" />
          添加连接
        </Button>
      );
    }
    if (target.view === 'bot-routines') {
      const { botId } = target;
      return (
        <Button
          type="button"
          size="xs"
          data-create-routine-header=""
          onClick={() => jumpToBotDraft(botId, routineCreateDraft())}
        >
          <Plus className="size-3.5" aria-hidden="true" />
          新建
        </Button>
      );
    }
    const key = ticketKeyOf(entry);
    if (target.view === 'ticket' && key && onLocateTicket) {
      return <LocateTicket api={api} generation={target.generation} ticketKey={key} workspace={workspace} onLocate={onLocateTicket} />;
    }
  }
  function breadcrumb(entry: DetailEntry) {
    const target = entry.target ?? entry.channelPanel;
    if (target.view === 'bot-profile') {
      return <span className="block truncate text-sm font-semibold text-foreground">机器人资料</span>;
    }
    if (target.view === 'bot-connectors') {
      return <span className="block truncate text-sm font-semibold text-foreground">外部连接</span>;
    }
    if (target.view === 'bot-connector-editor') {
      const title = target.connector ? `编辑 ${platformLabel(target.connector.platform)} 连接` : '添加外部连接';
      return <span className="block truncate text-sm font-semibold text-foreground">{title}</span>;
    }
    if (target.view === 'bot-routines') {
      return <span className="block truncate text-sm font-semibold text-foreground">例行任务</span>;
    }
    if (target.view === 'bot-routine-detail') {
      return <span className="block truncate text-sm font-semibold text-foreground">{target.routineTitle || '例行任务详情'}</span>;
    }
    if (target.view === 'bot-routine-history') {
      return <span className="block truncate text-sm font-semibold text-foreground">运行历史</span>;
    }
    if (target.view === 'transcript' && !target.label) return <TranscriptHeading {...target} api={api} />;
    const key = ticketKeyOf(entry);
    if (!key) return;
    if (target.view === 'ticket-diff') return <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      <GitCompareArrows className="size-3.5 shrink-0" aria-hidden="true" /><span className="truncate font-mono">{key}</span><span>/</span><span className="truncate text-foreground">变更</span>
    </span>;
    return <TicketBreadcrumb api={api} generation={target.generation} ticketKey={key} />;
  }
  if (compact) return <MobileStackView stack={panel.stack} renderEntry={content} titleForEntry={entry => {
    const target = entry.channelPanel ?? entry.target;
    if (target.view === 'bot-profile') return '机器人资料';
    if (target.view === 'bot-connectors') return '外部连接';
    if (target.view === 'bot-connector-editor') {
      return target.connector ? `编辑 ${platformLabel(target.connector.platform)} 连接` : '添加外部连接';
    }
    if (target.view === 'bot-routines') return '例行任务';
    if (target.view === 'bot-routine-detail') return target.routineTitle || '例行任务详情';
    if (target.view === 'bot-routine-history') return '运行历史';
    const channel = target.view === 'thread' && workspace?.channels?.data?.channels.find(c => c.id === target.channelId);
    return channel ? `Thread · #${channel.name}` : detailPresentation(entry).title;
  }} topBarTitleForEntry={breadcrumb} topBarActionForEntry={headerAction} />;
  if (!top || panel.view === null) return null;
  return <aside aria-label={SIDE_PANEL_TITLES[panel.view]} data-side-panel={panel.view}
    data-panel-fullscreen={overlay || undefined}
    className="flex h-full min-h-0 min-w-0 flex-col overflow-clip bg-surface-canvas">
    <DetailHeader entry={top} fullscreen={panel.fullscreen} canBack={panel.stack.length > 1 || panel.fullscreen || narrow}
      closeOnBack={narrow && panel.stack.length === 1} showFullscreen={!narrow}
      actions={<>{headerAction(top)}{actions}</>} label={breadcrumb(top)}
      workCanvas={workCanvas && (panel.stack[0].target?.view === 'ticket' || panel.stack[0].target?.view === 'work-decision')} />
    {/* The diff view is an editor layout and fills the panel; the other objects read as a centred column. */}
    <div className={cn('min-h-0 flex-1', overlay && panel.view !== 'ticket' && panel.view !== 'ticket-diff' && 'mx-auto w-full max-w-5xl')}>
      {panel.stack.map((entry, index) => {
        const entryView = (entry.channelPanel ?? entry.target).view;
        return <Activity key={`${index}:${entry.id}`} mode={entry === top ? 'visible' : 'hidden'}>
          <div className={cn('h-full', entryView === 'bot-profile' ? 'overflow-x-hidden overflow-y-auto' : 'overflow-auto', entryView === 'ticket' && 'overscroll-none')}
            aria-label={detailPresentation(entry).label} aria-hidden={entry !== top}>{content(entry)}</div>
        </Activity>;
      })}
    </div>
  </aside>;
}

function WorkDecision({ api, workspace, decisionKey }: { api: WorkspaceBridge; workspace: Workspace; decisionKey: string }) {
  const { channels, generation } = workspace;
  const current = channels.data?.decisions?.find(decision => workDecisionKey(decision) === decisionKey);
  const last = useRef<ChannelDecision | undefined>(undefined);
  if (current) last.current = current;
  const decision = current ?? last.current;
  if (!decision) return <p role="status" className="px-5 py-4 text-sm text-muted-foreground">
    {channels.isPending ? '正在读取决策…' : '未找到频道决策'}
  </p>;
  const href = workspacePageUrl('channel', new URL(window.location.href));
  href.searchParams.set('id', decision.channelId);
  href.searchParams.set('thread', decision.threadRootId);
  href.searchParams.set('message', decision.messageId);
  return <div className="mx-auto w-full max-w-3xl p-4">
    <ChannelReviewCard decision={decision} api={api} generation={generation} channelHref={`${href.pathname}${href.search}`}
      available={Boolean(current && current.card.resolvedOptionId === undefined)} refresh={() => channels.refetch()} />
  </div>;
}
