import { canPlanTicket } from '@wrenyard/protocol/common';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { StatusLabel } from '../../components/status-label';
import { useNow } from '../../hooks/use-now';
import { formatRelativeUpdated } from '../../lib/format';
import { DEVICE_OFFLINE_NOTICE } from '../../lib/offline-owner';
import { useOfflineOwner } from '../../lib/queries';
import { copyToClipboard } from '../channels/shell-actions';
import { PRIORITY_LABELS, PriorityIcon } from '../board/PriorityIcon';
import { boundWorktree, columnLabels, pauseDetail, pauseLabel, storySyncLabels } from '../board/model';
import { statusTone } from '../board/status';
import { IntentProgressBar } from './IntentProgressBar';
import { PlanningStatus } from './PlanningStatus';

type Ticket = WorkspaceResult<'ticket.get'>;

function Branch({ branch }: { branch: string }) {
  return <button type="button" aria-label="复制分支" title={`复制 ${branch}`} className="inline-flex min-w-0 items-center gap-1 text-left font-mono hover:text-primary"
    onClick={() => void copyToClipboard(branch, '已复制分支').catch(() => undefined)}>
    <span className="truncate">{branch}</span>
  </button>;
}

export function TicketSubtitle({ ticket, api, generation }: { ticket: Ticket; api: WorkspaceBridge; generation: number }) {
  const planning = canPlanTicket(ticket.type);
  const offline = useOfflineOwner(ticket);
  const now = useNow();
  const worktree = boundWorktree(ticket);
  const delivery = ticket.delivery_target;
  const merged = ticket.meta?.merged_branch;
  const reason = ticket.status === 'cancelled' ? ticket.cancelled_reason : ticket.status === 'blocked' ? ticket.blocked_reason : undefined;
  return <div aria-label="单据摘要" className="mt-2 min-w-0 text-xs text-muted-foreground">
    <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5" data-property="status">
      {ticket.upstream_paused ? <StatusLabel tone="muted" label={pauseLabel} />
        : planning ? <PlanningStatus api={api.ticket} generation={generation} node={ticket} />
        : <StatusLabel tone={statusTone(ticket.status)} label={columnLabels[ticket.status]} />}
      {ticket.type === 'story' ? <span>{storySyncLabels[ticket.syncState ?? 'unsynced']}</span>
        : ticket.upstream_paused && <span data-property="pause" className="font-mono tabular-nums">{pauseDetail(ticket.upstream_paused)}</span>}
      {!planning && <span className="inline-flex min-w-0 max-w-full items-center gap-1.5" data-property="delivery" title={offline ? DEVICE_OFFLINE_NOTICE : undefined}>
        {worktree && <Branch branch={`wrenyard/${worktree}`} />}
        {worktree && delivery && !merged && <span>→</span>}
        {merged ? <>已合入 <Branch branch={merged} /></>
          : delivery ? <Branch branch={delivery.branch} /> : <span>交付到无</span>}
      </span>}
      {planning && (ticket.progress?.total ?? 0) > 0 && <span data-property="progress"><IntentProgressBar node={ticket} /></span>}
      <span className="inline-flex items-center gap-1.5"><PriorityIcon priority={ticket.priority} />{PRIORITY_LABELS[ticket.priority]}</span>
      {!planning && ticket.env && <span data-property="env">{ticket.env}</span>}
      <time dateTime={ticket.updated_at}>{formatRelativeUpdated(ticket.updated_at, now)}</time>
    </div>
    {reason && <p data-property={ticket.status === 'cancelled' ? 'cancelled' : 'blocked'} title={reason}
      className={ticket.status === 'blocked' ? 'mt-2 text-destructive' : 'mt-2'}>{reason}</p>}
  </div>;
}
