import { ticketElapsedLabel, ticketSessionStatuses, type TicketSessionLink } from '@wrenyard/protocol/common';
import { cn } from 'cn';
import { ClientIcon } from '../../components/ClientIcon';
import { StatusDotSlot, type StatusTone } from '../../components/status-label';
import { formatElapsedMs } from '../../lib/format';
import { compactModelLabel, useFormattedModelParts } from '../../lib/model-display';
import { normalizeRoleText } from '../../lib/role-labels';
import { useNow } from '../../hooks/use-now';
import { DEVICE_OFFLINE_NOTICE } from '../../lib/offline-owner';

const sessionTones: Record<TicketSessionLink['status'], StatusTone> = {
  queued: 'idle', running: 'running', completed: 'success', failed: 'danger', interrupted: 'muted',
};

export function sessionTone(status: TicketSessionLink['status'], offline: boolean): StatusTone {
  return status === 'running' && offline ? 'muted' : sessionTones[status];
}

/** A session entry in the thread that opens its transcript while the owner is online. */
export function TicketSessionCard({ session, compact, offline = false, onOpen }: {
  session: TicketSessionLink; compact: boolean;
  offline?: boolean;
  onOpen: (id: string) => void;
}) {
  const now = useNow();
  // Each running card ticks from its own run's start timestamp; ended cards stay frozen on their recorded elapsedMs.
  const created = Date.parse(session.createdAt);
  const liveElapsed = session.status === 'running' && Number.isFinite(created) ? Math.max(0, now - created) : undefined;
  const elapsedMs = liveElapsed ?? session.elapsedMs;
  const status = ticketSessionStatuses[session.status];
  const normalizedTitle = normalizeRoleText(session.title);
  const title = normalizedTitle === '执行员' ? '编码实施' : normalizedTitle;
  const modelParts = useFormattedModelParts(session.model);
  const modelLabel = modelParts?.label ?? '';
  const detail = [normalizedTitle, status, modelLabel].filter(Boolean);
  if (elapsedMs !== undefined) detail.push(ticketElapsedLabel(elapsedMs));
  return <button type="button" aria-label={`${title} · ${status}`} title={offline ? DEVICE_OFFLINE_NOTICE : detail.join(' · ')} disabled={offline}
    className={cn('group/session inline-flex min-w-0 max-w-full items-center rounded-sm text-xs focus-visible:outline-ring enabled:cursor-pointer disabled:opacity-60 pointer-coarse:min-h-11', compact && 'min-h-11')}
    onClick={() => onOpen(session.sessionId)}>
    <span className={cn('inline-flex min-w-0 items-center gap-1.5 rounded-sm leading-5 text-muted-foreground',
      !offline && 'bg-surface-container pl-1.5 pr-2 ring-1 ring-border/70 transition-colors group-hover/session:ring-primary/50')}>
      <StatusDotSlot tone={sessionTone(session.status, offline)} />
      <span className="shrink-0 font-medium text-foreground">{title}</span>
      {modelParts && (
        <span className="inline-flex min-w-0 items-center gap-1">
          <ClientIcon client={modelParts.clientId} label={modelParts.clientIcon !== 'unknown' ? modelParts.client : undefined} size={14} />
          <span className="truncate">{compactModelLabel(modelParts)}</span>
        </span>
      )}
      {elapsedMs !== undefined && <span className="truncate tabular-nums">{liveElapsed !== undefined ? ticketElapsedLabel(elapsedMs) : formatElapsedMs(elapsedMs)}</span>}
    </span>
  </button>;
}
