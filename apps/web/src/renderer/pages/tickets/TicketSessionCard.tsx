import { ticketElapsedLabel, ticketSessionStatuses, type TicketSessionLink } from '@wrenyard/protocol/common';
import { cn } from 'cn';
import { StatusDot, type StatusTone } from '../../components/status-label';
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
  const detail = [session.title, status, session.model];
  if (session.elapsedMs !== undefined) detail.push(ticketElapsedLabel(session.elapsedMs));
  return <button type="button" aria-label={`${session.title} · ${status}`} title={offline ? DEVICE_OFFLINE_NOTICE : detail.join(' · ')} disabled={offline}
    className={cn('inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-md px-2.5 text-xs text-muted-foreground transition-colors enabled:hover:bg-surface-container enabled:hover:text-foreground focus-visible:outline focus-visible:outline-ring disabled:opacity-60 pointer-coarse:min-h-11 pointer-coarse:min-w-11',
      compact && 'min-h-11 min-w-11')}
    onClick={() => onOpen(session.sessionId)}>
    <StatusDot tone={sessionTone(session.status, offline)} />
    <span className="truncate">{session.title}</span>
  </button>;
}
