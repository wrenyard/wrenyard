import { cardSurfaces } from '../../lib/card-surfaces';
import { useShellLayout } from '../../lib/layout';
import { Check } from 'lucide-react';
import { cn } from 'cn';
import { EvidencePreview } from '../tickets/EvidenceGallery';
import { TicketDiffView } from '../tickets/TicketDiffView';
import { TicketWorkbench } from '../tickets/TicketWorkbench';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import type { Workspace } from '../../app/useWorkspace';
import type { ChannelPanel } from '../../lib/side-panel';
import { WorkspaceConversation } from './ChannelConversation';
import { CardSummary } from './RichCard';
import { ChannelMarkdown } from './ChannelMarkdown';

export function ChannelDrawer({ api, panel, workspace }: {
  api: WorkspaceBridge; panel: ChannelPanel; workspace: Workspace;
}) {
  const compact = useShellLayout() === 'compact';
  if (workspace.generation !== panel.generation) return null;
  if (panel.view === 'thread') {
    const channel = workspace.channels.data?.channels.find(entry => entry.id === panel.channelId);
    if (!channel) return <p role="status" className="px-4 py-3 text-sm text-muted-foreground">{workspace.channels.isPending ? '正在读取讨论串…' : '频道不可用'}</p>;
    return <div className="flex h-full min-h-0 flex-col">
      {!compact && <p className="shrink-0 px-5 pt-3 text-[11px] font-medium text-muted-foreground">Thread · #{channel.name}</p>}
      <WorkspaceConversation key={`${panel.threadRootId}:${panel.messageId ?? ''}`} api={api} workspace={workspace} channel={channel} threadRootId={panel.threadRootId} messageId={panel.messageId} />
    </div>;
  }
  if (panel.view === 'evidence') return <EvidencePreview api={api} generation={panel.generation} card={panel.card} />;
  if (panel.view === 'ticket-diff') return <TicketDiffView api={api} generation={panel.generation} ticketKey={panel.ticketKey} target={panel} />;
  const card = panel.card;
  const summary = card.kind !== 'ticket' &&
    <div className="space-y-3 break-words px-4 pt-4 pb-2 text-sm">
      <div data-surface="inset" className={cn(cardSurfaces.inset, 'p-3')}><CardSummary card={card} /></div>
      {card.kind === 'decision' && <ul className="divide-y divide-border-soft">{card.options.map(option => {
        const chosen = option.id === card.resolvedOptionId;
        return <li key={option.id} className={cn('flex items-center gap-2 px-3 py-2', chosen ? 'bg-primary/8 font-medium text-primary' : 'text-muted-foreground')}>
          <span className={cn('inline-flex size-4 items-center justify-center rounded-md', chosen ? 'bg-primary text-primary-foreground' : 'bg-surface-container-high')}>{chosen && <Check className="size-3" aria-hidden="true" />}</span>
          {option.label}{chosen && <span className="ml-auto text-xs font-normal">已选择</span>}
        </li>;
      })}</ul>}
      {card.kind === 'live-run' && <p className="text-xs text-muted-foreground">运行 ID · <code className="select-text font-mono">{card.runId}</code></p>}
      {panel.text && <ChannelMarkdown>{panel.text}</ChannelMarkdown>}
    </div>;
  return card.ticketKey ? <TicketWorkbench target={panel} api={api} ticketKey={card.ticketKey} generation={panel.generation}>{summary}</TicketWorkbench> : summary;
}
