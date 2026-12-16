import { statusTone } from '../pages/board/status';
import { ticketRefUrl } from '../lib/ticket-refs';
import { StatusDot } from './status-label';

/** A ticket key in message prose as a link: a key badge with a status dot, the title on hover, opening the ticket detail. */
export function TicketLink({ ticketKey, title, status, onOpen }: {
  ticketKey: string; title: string; status: string; onOpen: (ticketKey: string) => void;
}) {
  return <a href={ticketRefUrl(ticketKey)} data-ticket-link={ticketKey} title={title}
    onClick={event => { event.preventDefault(); onOpen(ticketKey); }}>
    <StatusDot tone={statusTone(status)} />{ticketKey}
  </a>;
}
