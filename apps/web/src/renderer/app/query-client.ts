import { QueryClient } from '@tanstack/react-query';
import type { ChannelMessage } from '@wrenyard/protocol/channel';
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

export function shouldInvalidateChannelQuery(queryKey: readonly unknown[], channelId?: string) {
  return queryKey[2] === 'channels' ||
    (queryKey[2] === 'channel' || queryKey[2] === 'messages') && (!channelId || queryKey[3] === channelId);
}

export function shouldInvalidateRouterQuery(queryKey: readonly unknown[]) {
  return queryKey[2] === 'router';
}

export function shouldInvalidatePipelineQuery(queryKey: readonly unknown[], project?: string, pipelineId?: string) {
  if (queryKey[2] === 'pipelines') return true;
  if (queryKey[2] !== 'pipeline-runs') return false;
  if (project && queryKey[3] !== project) return false;
  if (pipelineId && queryKey[4] !== pipelineId) return false;
  return true;
}

if (typeof window !== 'undefined') {
  installTicketRefresh(queryClient, transport.ticketStreamsReady);
  listen('web-workspace', () => void queryClient.invalidateQueries({
    queryKey: ['workspace'], predicate: query => !isOnDemandTicketQuery(query.queryKey),
  }, { cancelRefetch: false }));
  listen<{ channelId?: string }>('channel-data-changed', detail => void queryClient.invalidateQueries({
    queryKey: ['workspace'], predicate: ({ queryKey }) => shouldInvalidateChannelQuery(queryKey, detail?.channelId),
  }, { cancelRefetch: false }));
  listen('router-data-changed', () => void queryClient.invalidateQueries({
    queryKey: ['workspace'], predicate: ({ queryKey }) => shouldInvalidateRouterQuery(queryKey),
  }, { cancelRefetch: false }));
  listen<{ project?: string; pipelineId?: string }>('pipeline-run-updated', detail => void queryClient.invalidateQueries({
    queryKey: ['workspace'], predicate: ({ queryKey }) => shouldInvalidatePipelineQuery(queryKey, detail?.project, detail?.pipelineId),
  }, { cancelRefetch: false }));
  listen('model-catalog-updated', () => void queryClient.invalidateQueries({
    queryKey: modelSettingsQuery.queryKey,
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
      const threadKey = [...feed, message.threadRootId];
      queryClient.setQueryData<{ messages: ChannelMessage[]; totalReplies?: number }>(threadKey, thread => {
        if (!thread) return undefined;
        const messages = mergeMessages(thread.messages, [message]);
        return { ...thread, messages, totalReplies: (thread.totalReplies ?? Math.max(0, thread.messages.length - 1)) + (messages.length - thread.messages.length) };
      });
      return;
    }
    queryClient.setQueryData<WorkspaceResult<'channel.message.list'>>(feed, current => current ?
      { ...current, messages: mergeMessages(current.messages, [message]) } : { messages: [message], threads: [], hasMore: false });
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
