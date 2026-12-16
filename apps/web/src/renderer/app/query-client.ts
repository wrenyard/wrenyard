import { QueryClient } from '@tanstack/react-query';
import type { WorkspaceResult } from '../../workspace-bridge';
import { listen, transport } from '../lib/web-transport';
import type { ListPublication, WritePublication } from '../lib/node-transport';
import { detailWithReceipt, mergeMessages, patchTree } from '../lib/workspace-writes';
import { modelSettingsQuery } from '@/renderer/lib/queries';
import { installTicketRefresh, isOnDemandTicketQuery, ticketSummaryKey } from '../lib/ticket-queries';
import {
  onDaemonChanged,
  onPreferencesChanged,
} from '@/renderer/lib/desktop';

/**
 * Single renderer query client. Queries retry once and refetch when the window
 * regains focus; bridge pushes invalidate the affected keys exactly once, at
 * module load, rather than per component.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: true,
    },
  },
});

if (typeof window !== 'undefined') {
  installTicketRefresh(queryClient, transport.ticketStreamsReady);
  listen('web-workspace', () => void queryClient.invalidateQueries({
    queryKey: ['workspace'], predicate: query => !isOnDemandTicketQuery(query.queryKey),
  }, { cancelRefetch: false }));
  listen('web-workspace-identity', () => {
    const generation = transport.workspaceGeneration();
    queryClient.removeQueries({ queryKey: ['workspace'], predicate: query => query.queryKey[1] !== generation });
  });
  listen<ListPublication>('web-workspace-list', publication => {
    const { generation, kind, data, notices } = publication;
    if (kind === 'ticket-summaries') {
      queryClient.setQueryData(ticketSummaryKey(generation, publication.filter), data);
      if (Object.keys(publication.filter).length) return;
    } else queryClient.setQueryData(['workspace', generation, kind], data);
    queryClient.setQueryData(['workspace', generation, 'list-notices', kind], notices);
  });
  listen<WritePublication>('web-workspace-write', receipt => {
    const scope = ['workspace', receipt.generation];
    if ('ticket' in receipt) {
      const { ticket, created } = receipt;
      const key = [...scope, 'ticket', ticket.key];
      queryClient.setQueryData<WorkspaceResult<'ticket.get'>>(key, current => current || created ? detailWithReceipt(ticket, current) : undefined);
      if (created) void queryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: 'none' });
      queryClient.setQueriesData<WorkspaceResult<'ticket.tree'>>({ queryKey: [...scope, 'intent-tree'] }, tree => tree && patchTree(tree, key => key === ticket.key ? {
        title: ticket.title, status: ticket.status, cancelled_reason: ticket.cancelled_reason,
      } : undefined));
      return;
    }
    const { message } = receipt;
    const feed = [...scope, 'messages', message.channelId];
    if (message.threadRootId) {
      feed.push(message.threadRootId);
      queryClient.setQueryData<WorkspaceResult<'channel.thread.list'>>([...scope, 'thread', message.channelId, message.threadRootId], thread =>
        thread && ({ ...thread, replies: mergeMessages(thread.replies, [message]) }));
    }
    queryClient.setQueryData<WorkspaceResult<'channel.message.list'>>(feed, current => current ?
      { ...current, messages: mergeMessages(current.messages, [message]) } : message.threadRootId ? undefined : { messages: [message], threads: [], hasMore: false });
  });
}

onDaemonChanged(() => {
  void queryClient.invalidateQueries({ queryKey: ['daemon'] });
  // Settings are daemon-owned, so a daemon change also refreshes them.
  void queryClient.invalidateQueries({ queryKey: ['shell', 'settings'] });
  void queryClient.invalidateQueries({ queryKey: modelSettingsQuery.queryKey });
});

onPreferencesChanged(() => {
  void queryClient.invalidateQueries({ queryKey: ['preferences'] });
});
