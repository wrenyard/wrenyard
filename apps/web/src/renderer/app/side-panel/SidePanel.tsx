import { Activity, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { GitCompareArrows, LocateFixed } from 'lucide-react';
import type { ChannelDecision } from '@wrenyard/protocol/channel';
import { cn } from 'cn';
import { MobileStackView } from '../mobile/MobileStackView';
import { useShellLayout } from '../../lib/layout';
import { ChannelDrawer } from '../../pages/channels/ChannelDrawer';
import type { Workspace } from '../useWorkspace';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { renderPanelContent, SIDE_PANEL_TITLES } from './views';
import { DetailHeader, detailPresentation } from './SidePanelView';
import { useSidePanelState, type DetailEntry } from '../../lib/side-panel';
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

export function SidePanel({ api, workspace, overlay = false, narrow = false, workCanvas = false, actions, onLocateTicket }: {
  api: WorkspaceBridge; workspace?: Workspace; overlay?: boolean; narrow?: boolean; workCanvas?: boolean; actions?: ReactNode;
  onLocateTicket?: (jump: ProjectJump) => void;
}) {
  const panel = useSidePanelState();
  const compact = useShellLayout() === 'compact';
  const top = panel.stack.at(-1);
  const [fileActions, setFileActions] = useState<HTMLSpanElement | null>(null);
  function content(entry: DetailEntry) {
    const resource = entry.channelPanel ?? entry.target;
    if (workspace && 'generation' in resource && resource.generation !== workspace.generation) return null;
    if (entry.channelPanel) return workspace && <ChannelDrawer api={api} panel={entry.channelPanel} workspace={workspace} />;
    if (entry.target.view === 'work-decision') return workspace && <WorkDecision api={api} workspace={workspace} decisionKey={entry.target.decisionKey} />;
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
    const key = ticketKeyOf(entry);
    if (target.view === 'ticket' && key && onLocateTicket) {
      return <LocateTicket api={api} generation={target.generation} ticketKey={key} workspace={workspace} onLocate={onLocateTicket} />;
    }
  }
  function breadcrumb(entry: DetailEntry) {
    const target = entry.target ?? entry.channelPanel;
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
    const channel = target.view === 'thread' && workspace?.channels.data?.channels.find(c => c.id === target.channelId);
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
      {panel.stack.map((entry, index) => <Activity key={`${index}:${entry.id}`} mode={entry === top ? 'visible' : 'hidden'}>
        <div className={cn('h-full overflow-auto', (entry.channelPanel ?? entry.target).view === 'ticket' && 'overscroll-none')}
          aria-label={detailPresentation(entry).label} aria-hidden={entry !== top}>{content(entry)}</div>
      </Activity>)}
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
