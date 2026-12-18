import { ticketElapsedLabel, ticketSessionStatuses, type TicketSessionLink } from '@wrenyard/protocol/common';
import { cn } from 'cn';
import { StatusDot, type StatusTone } from '../../components/status-label';
import { formatElapsedMs } from '../../lib/format';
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
  const status = ticketSessionStatuses[session.status];
  const title = session.title === 'Worker' ? '编码实施' : session.title;
  const detail = [session.title, status, session.model];
  if (session.elapsedMs !== undefined) detail.push(ticketElapsedLabel(session.elapsedMs));
  return <button type="button" aria-label={`${title} · ${status}`} title={offline ? DEVICE_OFFLINE_NOTICE : detail.join(' · ')} disabled={offline}
    className={cn('group/session inline-flex min-w-0 max-w-full items-center rounded-full text-xs focus-visible:outline-ring enabled:cursor-pointer disabled:opacity-60 pointer-coarse:min-h-11', compact && 'min-h-11')}
    onClick={() => onOpen(session.sessionId)}>
    <span className={cn('inline-flex min-w-0 items-center gap-1.5 rounded-full leading-5 text-muted-foreground',
      !offline && 'bg-surface-container px-2 ring-1 ring-border/70 transition-colors group-hover/session:ring-primary/50')}>
      <StatusDot tone={sessionTone(session.status, offline)} />
      <span className="shrink-0 font-medium text-foreground">{title}</span>
      <span className="truncate">{session.model}</span>
      {session.elapsedMs !== undefined && <span className="truncate tabular-nums">{formatElapsedMs(session.elapsedMs)}</span>}
    </span>
  </button>;
}
