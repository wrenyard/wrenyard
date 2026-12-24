import { currentTicket, currentTicketStatus, shownTransition, ticketEventText, type RecordedTicketStatus } from '@wrenyard/protocol/common';
import type { IntentNode, IntentTree, TicketFilter, TicketSummaryResult, TicketThreadMessage, TicketView } from '@wrenyard/protocol/workspace';

/** Methods that answer with one full ticket. */
const VIEW_METHODS = new Set(['ticket.get', 'ticket.create', 'ticket.update', 'ticket.transition', 'ticket.close', 'ticket.reopen', 'ticket.instruct',
  'ticket.comment', 'ticket.deliver', 'ticket.retryDelivery']);

function currentView(view: TicketView): TicketView {
  const ticket = currentTicket(view);
  return { ...ticket, ...(ticket.children && { children: ticket.children.map(currentTicket) }),
    ...(ticket.story_tasks && { story_tasks: ticket.story_tasks.map(currentTicket) }) };
}

function currentNode(node: IntentNode): IntentNode {
  return { ...node, status: currentTicketStatus(node.status), children: node.children.map(currentNode) };
}

/** Older devices send the finished text of a status line, so the line is written again without the retired status. */
function currentMessages(messages: TicketThreadMessage[]): TicketThreadMessage[] {
  return messages.flatMap(message => {
    const { event } = message;
    if (event?.kind !== 'status' || ![event.from, event.to].some(status => (status as RecordedTicketStatus) === 'in_review')) return [message];
    const change = shownTransition({ from_status: event.from, to_status: event.to });
    const current = change && { ...event, ...change };
    return current ? [{ ...message, event: current, text: ticketEventText(current) }] : [];
  });
}

/** Maps the retired review status in the answer of a device on an older version. Every RPC answer passes through here. */
export function currentTicketData(method: string, result: unknown): unknown {
  if (!result || typeof result !== 'object') return result;
  if (VIEW_METHODS.has(method)) return currentView(result as TicketView);
  switch (method) {
    case 'ticket.list': return (result as TicketView[]).map(currentTicket);
    case 'ticket.summaries': {
      const page = result as TicketSummaryResult;
      return page.rows ? { ...page, rows: page.rows.map(currentTicket) } : page;
    }
    case 'ticket.tree': {
      const tree = result as IntentTree;
      return { ...tree, roots: tree.roots.map(currentNode), bugs: tree.bugs?.map(bug => ({ ...bug, status: currentTicketStatus(bug.status) })) };
    }
    case 'ticket.chat.list': {
      const chat = result as { messages: TicketThreadMessage[] };
      return Array.isArray(chat.messages) ? { ...chat, messages: currentMessages(chat.messages) } : chat;
    }
    default: return result;
  }
}

/** A device on an older version lists its tickets under review only when the filter names their retired status. */
export function statusesWithRetired(status: NonNullable<TicketFilter['status']>): RecordedTicketStatus[] {
  return status.includes('in_progress') ? [...status, 'in_review'] : status;
}
