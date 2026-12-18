import { ticketEventText } from '@wrenyard/protocol/common';
import type { TicketComment, TicketHistoryEntry, TicketThreadMessage } from '@wrenyard/protocol/workspace';

function commentAuthor(author: string): { authorId: string; authorName: string } {
  if (author === 'ticket-bot' || author.startsWith('story-bot:')) return { authorId: 'ticket-bot', authorName: '单据助手' };
  const project = /^bot:(.+)-bot$/.exec(author);
  if (project) return { authorId: `#${project[1]}`, authorName: `#${project[1]}` };
  if (author.startsWith('planner:')) return { authorId: author, authorName: '规划员' };
  if (/^(?:bot|worker):/.test(author)) return { authorId: author, authorName: author };
  return { authorId: 'user', authorName: '你' };
}

/** A comment of the ticket record as the thread shows it. */
function commentMessage(comment: TicketComment): TicketThreadMessage {
  if (comment.author === 'system' || comment.author === 'router') {
    return { id: `comment:${comment.id}`, authorId: 'system', authorKind: 'system', text: comment.body, event: { kind: 'notice', summary: comment.body },
      createdAt: comment.created_at };
  }
  const { authorId, authorName } = commentAuthor(comment.author);
  return { id: `comment:${comment.id}`, authorId, authorName, authorKind: authorId === 'user' ? 'user' : 'bot', text: comment.body, createdAt: comment.created_at,
    created_tasks: comment.created_tasks, covered_tasks: comment.covered_tasks,
    ...(comment.attachments?.length && { attachments: comment.attachments }) };
}

function historyMessage(entry: TicketHistoryEntry): TicketThreadMessage[] {
  if (entry.action !== 'transition' || !entry.from_status || !entry.to_status) return [];
  const event = { kind: 'status', from: entry.from_status, to: entry.to_status } as const;
  return [{ id: `history:${entry.id}`, authorId: 'system', authorKind: 'system', text: ticketEventText(event), event, createdAt: entry.timestamp }];
}

/** The comments on a ticket record as the thread shows them, in time order. */
export function recordedComments(ticket: { comments: TicketComment[] }): TicketThreadMessage[] {
  return ticket.comments.map(commentMessage).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/**
 * The discussion as the workspace Git copy records it, for an execution ticket whose device is offline: the comments
 * and status changes kept in the ticket itself. The conversation with the ticket Bot is that device's own record
 * and stays out until the device is back.
 */
export function recordedThread(ticket: { comments: TicketComment[]; history: TicketHistoryEntry[] }): TicketThreadMessage[] {
  return [...recordedComments(ticket), ...ticket.history.flatMap(historyMessage)]
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}
