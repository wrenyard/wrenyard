import type { ChannelMessage } from '@wrenyard/protocol/channel';
import { currentTicketStatus } from '@wrenyard/protocol/common';
import type { IntentTree, TicketFilter, TicketSummary, TicketView } from '@wrenyard/protocol/workspace';
import type { WorkspaceResult } from '../../workspace-bridge';

type TicketPatch = Partial<Pick<TicketView, 'title' | 'description' | 'status' | 'cancelled_reason' | 'priority' | 'assignee'>>;
export interface TicketReceipt {
  ticket: TicketView;
  fields: (keyof TicketPatch)[];
  source: string;
  started: number;
  at: number;
  observed?: number;
}

/** A read sampled before the write, or a Git copy behind the receipt, cannot supersede it. */
export function receiptWins(receipt: TicketReceipt, row: Partial<TicketView> | undefined, source: string, read: number) {
  if (read < receipt.at) return true;
  if (!row) return receipt.observed === undefined || source !== receipt.source;
  if (row.updated_at !== receipt.ticket.updated_at) return (row.updated_at ?? '') < receipt.ticket.updated_at;
  return receipt.observed === undefined && receipt.fields.some(field => (field !== 'description' || 'description' in row) &&
    JSON.stringify(row[field]) !== JSON.stringify(receipt.ticket[field]));
}

export function optimisticTicket(method: string, params: Record<string, unknown>, planning = true): TicketPatch {
  if (method === 'ticket.start') return { status: 'in_progress', cancelled_reason: null };
  if (method === 'ticket.reopen') return { status: params.to === 'backlog' ? 'backlog' : planning ? 'in_progress' : 'todo', cancelled_reason: null };
  if (method === 'ticket.close') {
    const cancelled = !planning || params.status === 'cancelled';
    return { status: cancelled ? 'cancelled' : 'done', cancelled_reason: cancelled ? String(params.reason ?? '') : null };
  }
  if (method === 'ticket.transition') return { status: currentTicketStatus(String(params.to)) as TicketView['status'],
    cancelled_reason: params.to === 'cancelled' ? String(params.reason ?? '') : null };
  const patch: TicketPatch = {};
  if (typeof params.title === 'string') patch.title = params.title.trim();
  if (typeof params.description === 'string') patch.description = params.description;
  if (typeof params.priority === 'string') patch.priority = params.priority as TicketPatch['priority'];
  if (typeof params.assignee === 'string' || params.assignee === null) patch.assignee = params.assignee;
  return patch;
}

export function detailWithReceipt(ticket: TicketView, current?: WorkspaceResult<'ticket.get'>): WorkspaceResult<'ticket.get'> {
  return { ci: { items: [], passed: 0, total: 0 }, files: [], ...current, ...ticket, status: currentTicketStatus(ticket.status),
    env: ticket.env, deliver_to: ticket.deliver_to, cancelled_reason: ticket.cancelled_reason };
}

export function ticketSummary(ticket: TicketView): TicketSummary {
  const { description: _description, reporter: _reporter, created_at: _created, comments, history: _history, spec_tests: _tests,
    ancestors: _ancestors, children: _children, story_tasks: _tasks, story_key: _story, progress: _progress, ...row } = ticket;
  return { ...row, status: currentTicketStatus(row.status), comment_count: comments.length };
}

export function matchesTicket(row: TicketSummary, filter: TicketFilter) {
  return (!filter.status || filter.status.map(currentTicketStatus).includes(currentTicketStatus(row.status))) && (!filter.type || filter.type.includes(row.type)) &&
    (!filter.priority || filter.priority.includes(row.priority)) && (filter.project === undefined || filter.project === row.project) &&
    (filter.parent === undefined || filter.parent === row.parent) && (filter.assignee === undefined || filter.assignee === row.assignee) &&
    (filter.includeArchived !== false || !((row.type === 'epic' || row.type === 'story') && (row.status === 'done' || row.status === 'cancelled'))) &&
    (!filter.labels || filter.labels.every(label => row.labels.includes(label)));
}

export function ticketOrder(a: TicketSummary, b: TicketSummary) {
  return Number(a.key.split('-')[1]) - Number(b.key.split('-')[1]) || a.key.localeCompare(b.key, 'en');
}

export function patchTree(tree: IntentTree, patch: (key: string) => TicketPatch | undefined): IntentTree {
  const visit = (node: IntentTree['roots'][number]): IntentTree['roots'][number] => ({ ...node, status: currentTicketStatus(node.status), ...patch(node.key), children: node.children.map(visit) });
  return { ...tree, roots: tree.roots.map(visit), bugs: tree.bugs?.map(bug => ({ ...bug, status: currentTicketStatus(bug.status), ...patch(bug.key) })) ?? [] };
}

export function mergeMessages(messages: ChannelMessage[], added: readonly ChannelMessage[]) {
  const byId = new Map(messages.map(message => [message.id, message]));
  const unique = byId.size;
  for (const message of added) if (!byId.has(message.id)) byId.set(message.id, message);
  return unique === messages.length && byId.size === unique ? messages : [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
