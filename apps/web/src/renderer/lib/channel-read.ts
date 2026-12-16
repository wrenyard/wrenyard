import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { ChannelListResult } from '@wrenyard/protocol/channel';
import { shell } from './desktop';
import type { Workspace } from '../app/useWorkspace';

export const workspaceChannelsKey = (generation: number) => ['workspace', generation, 'channels'] as const;

// Both layouts can hand off the same open channel while its request is pending.
const inFlight = new WeakMap<QueryClient, Set<string>>();

function subscribeVisibility(onChange: () => void) {
  document.addEventListener('visibilitychange', onChange);
  return () => document.removeEventListener('visibilitychange', onChange);
}
const isVisible = () => document.visibilityState === 'visible';
const serverVisibility = () => false;

export function useChannelReadMarker(channelId: string | undefined, { channels, generation }: Pick<Workspace, 'channels' | 'generation'>) {
  const client = useQueryClient();
  const visible = useSyncExternalStore(subscribeVisibility, isVisible, serverVisibility);
  const entered = useRef<string | undefined>(undefined);
  const supported = channels.data?.unreadChannelIds !== undefined;
  const unread = channelId !== undefined && channels.data?.unreadChannelIds?.includes(channelId);
  const { dataUpdatedAt } = channels;

  useEffect(() => {
    if (!channelId) {
      entered.current = undefined;
      return;
    }
    if (!supported || !visible || !isVisible()) return;
    const requestKey = `${generation}:${channelId}`;
    if (entered.current === requestKey && !unread) return;
    entered.current = requestKey;

    const pending = inFlight.get(client) ?? new Set<string>();
    if (pending.has(requestKey)) return;
    pending.add(requestKey);
    inFlight.set(client, pending);
    const queryKey = workspaceChannelsKey(generation);
    void (async () => {
      try {
        await shell.channel.read.mark({ channelId });
        // Discard any concurrent list request that may have sampled the old cursor.
        await client.cancelQueries({ queryKey, exact: true });
        const data = client.getQueryData<ChannelListResult>(queryKey);
        if (data?.unreadChannelIds?.includes(channelId)) {
          client.setQueryData(queryKey, { ...data, unreadChannelIds: data.unreadChannelIds.filter(id => id !== channelId) });
        }
      } catch {
        // The next poll retries while this channel is visible and still unread.
      } finally {
        pending.delete(requestKey);
      }
    })();
  }, [channelId, client, dataUpdatedAt, generation, supported, unread, visible]);
}
