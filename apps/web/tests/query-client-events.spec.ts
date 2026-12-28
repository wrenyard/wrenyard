// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceBridge } from '../src/workspace-bridge';
import { queryClient, shouldInvalidateChannelQuery, shouldInvalidateRouterQuery } from '../src/renderer/app/query-client';
import { MODEL_SETTINGS_STALE_TIME_MS, modelSettingsQuery } from '../src/renderer/lib/queries';
import { ticketTreeQuery } from '../src/renderer/lib/ticket-queries';
import { routeWorkspaceEvent } from '../src/renderer/lib/web-bridge';
import { emit } from '../src/renderer/lib/window-events';

const generation = 7;
const key = (kind: string, id?: unknown) => ['workspace', generation, kind, id];

function seed(...keys: readonly unknown[][]) {
  for (const queryKey of keys) queryClient.setQueryData(queryKey, { value: queryKey });
}

function invalidated(queryKey: readonly unknown[]) {
  return queryClient.getQueryState(queryKey)?.isInvalidated;
}

afterEach(() => {
  queryClient.clear();
  vi.useRealTimers();
});

describe('workspace event query invalidation', () => {
  it('targets the direct external channel query as well as its message feed', async () => {
    const directory = key('channels');
    const external = key('channel', 'external-1');
    const otherExternal = key('channel', 'external-2');
    const feed = key('messages', 'external-1');
    seed(directory, external, otherExternal, feed);

    routeWorkspaceEvent('channel.external_updated', { channelId: 'external-1' }, 'channel');
    await vi.waitFor(() => expect(invalidated(external)).toBe(true));

    expect(invalidated(directory)).toBe(true);
    expect(invalidated(feed)).toBe(true);
    expect(invalidated(otherExternal)).toBe(false);
    expect(shouldInvalidateChannelQuery(external, 'external-1')).toBe(true);
    expect(shouldInvalidateChannelQuery(otherExternal, 'external-1')).toBe(false);
  });

  it('invalidates all channel feeds when the event has no channel id', () => {
    const external = key('channel', 'external-1');
    const feed = key('messages', 'external-2');
    const router = key('router');
    seed(external, feed, router);

    emit('channel-data-changed');

    expect(invalidated(external)).toBe(true);
    expect(invalidated(feed)).toBe(true);
    expect(invalidated(router)).toBe(false);
  });

  it('routes decision and router events to their targeted cache invalidation', async () => {
    const tree = key('intent-tree', { includeArchived: false } as unknown as string);
    const external = key('channel', 'external-1');
    const router = key('router');
    seed(tree, external, router);
    vi.useFakeTimers();

    routeWorkspaceEvent('ticket.decision_changed', { key: 'DEMO-1', channelId: 'external-1' }, 'channel');
    emit('router-data-changed');
    await vi.advanceTimersByTimeAsync(100);

    expect(invalidated(tree)).toBe(true);
    expect(invalidated(external)).toBe(true);
    expect(invalidated(router)).toBe(true);
    expect(shouldInvalidateRouterQuery(router)).toBe(true);
  });

  it('routes bot.alert events to channel invalidation or DM refresh', async () => {
    const directory = key('channels');
    const feed = key('messages', 'ch_alert');
    seed(directory, feed);

    const dmEvents: unknown[] = [];
    const listener = (event: Event) => { dmEvents.push((event as CustomEvent).detail); };
    window.addEventListener('agent-events-changed', listener);
    try {
      routeWorkspaceEvent('bot.alert', { botId: 'proj-bot', channelId: 'ch_alert' }, 'bot');
      await vi.waitFor(() => expect(invalidated(feed)).toBe(true));
      expect(invalidated(directory)).toBe(true);
      expect(dmEvents).toEqual([]);

      routeWorkspaceEvent('bot.alert', { botId: 'chief' }, 'bot');
      expect(dmEvents).toEqual([{ botId: 'chief' }]);
    } finally {
      window.removeEventListener('agent-events-changed', listener);
    }
  });

  it('invalidates model settings queries on config.models.updated events and caches them for 5 minutes', async () => {
    const primary = modelSettingsQuery.queryKey;
    const scoped = [...modelSettingsQuery.queryKey, 'local'] as const;
    seed([...primary], [...scoped]);

    expect(modelSettingsQuery.staleTime).toBe(MODEL_SETTINGS_STALE_TIME_MS);
    expect(MODEL_SETTINGS_STALE_TIME_MS).toBe(300_000);

    routeWorkspaceEvent('config.models.updated', undefined, 'model-directory');
    await vi.waitFor(() => expect(invalidated(primary)).toBe(true));
    expect(invalidated(scoped)).toBe(true);
  });
});

describe('ticketTreeQuery', () => {
  it('is an on-demand query for the selected archive mode', async () => {
    const tree = vi.fn().mockResolvedValue({ roots: [] });
    const query = ticketTreeQuery({ tree } as unknown as WorkspaceBridge['ticket'], generation, true);

    expect(query.queryKey).toEqual(['workspace', generation, 'intent-tree', { includeArchived: true }]);
    expect(query.staleTime).toBe(Infinity);
    await query.queryFn?.({} as never);
    expect(tree).toHaveBeenCalledWith({ includeArchived: true });
  });
});
