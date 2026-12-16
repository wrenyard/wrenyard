import type { StatusTone } from '../../components/status-label';

const ticketTones: Readonly<Partial<Record<string, StatusTone>>> = {
  backlog: 'idle',
  todo: 'idle',
  in_progress: 'active',
  in_review: 'warning',
  blocked: 'danger',
  done: 'success',
  cancelled: 'muted',
};

export function statusTone(status: string): StatusTone {
  return Object.hasOwn(ticketTones, status) ? ticketTones[status] ?? 'idle' : 'idle';
}
