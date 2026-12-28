// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/dm"}
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { BotActivity } from '@wrenyard/protocol/common';
import type { LedgerEvent } from '@wrenyard/protocol/session';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_AGENT_EVENTS_CACHE_ENTRIES,
  useAgentEvents,
  type AgentEventsFeed,
} from '../src/renderer/pages/agents/queries';

const { agentRequestMock } = vi.hoisted(() => ({
  agentRequestMock: vi.fn(),
}));

vi.mock('@/renderer/lib/desktop', () => ({
  agentRequest: agentRequestMock,
  onAppearanceChanged: () => () => {},
  onDaemonChanged: () => () => {},
  onPreferencesChanged: () => () => {},
  onViewChanged: () => () => {},
  shell: {
    initialAppearance: { dark: false, reduceMotion: false },
    getPreferences: vi.fn(),
    onPreferencesChanged: () => () => {},
    navigate: vi.fn(async () => {}),
    openExternal: vi.fn(async () => {}),
  },
}));

const NOW = '2026-12-27T09:00:00.000Z';

function makeTurnEvents(turn: number, startSeq: number, label: string): LedgerEvent[] {
  return [
    {
      seq: startSeq,
      at: NOW,
      type: 'turn.started',
      turn,
      id: `wake-${label}-${turn}`,
      text: `用户 ${label} #${turn}`,
      model: { provider: 'magpie', model: 'bot' },
    },
    {
      seq: startSeq + 1,
      at: NOW,
      type: 'reply.sent',
      turn,
      text: `回复 ${label} #${turn}`,
      kind: 'final',
      source: 'agent-text',
    },
    {
      seq: startSeq + 2,
      at: NOW,
      type: 'turn.finished',
      turn,
      id: `wake-${label}-${turn}`,
      status: 'completed',
    },
  ] as unknown as LedgerEvent[];
}

function makeRun(botId: string, status = 'thinking'): BotActivity {
  return { botId, status, startedAt: NOW, updatedAt: NOW } as unknown as BotActivity;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useAgentEvents QueryClient + botId LRU cache', () => {
  let container: HTMLDivElement;
  let root: Root;
  let cache: QueryClient;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    notifyManager.setScheduler(queueMicrotask);
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(() => root.unmount());
    cache.clear();
    container.remove();
    agentRequestMock.mockReset();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    notifyManager.setScheduler(defaultScheduler);
  });

  it('hydrates cached events and activeRuns on the first frame after remount and polls only incrementally with afterSeq > 0', async () => {
    const initialEvents = makeTurnEvents(1, 1, 'initial');
    const incrementalEvents = makeTurnEvents(2, 4, 'delta');
    const typingRun = makeRun('chief', 'thinking');
    const calls: Array<{ id: string; afterSeq: number }> = [];
    const pendingDelta = deferred<{ events: LedgerEvent[]; lastSeq: number; activeRuns: BotActivity[] }>();
    let remounted = false;

    agentRequestMock.mockImplementation((method: string, params: { id: string; afterSeq: number }) => {
      if (method !== 'agent.events') throw new Error(`Unexpected method ${method}`);
      calls.push({ id: params.id, afterSeq: params.afterSeq });
      if (!remounted) {
        return Promise.resolve({ events: initialEvents, lastSeq: 3, activeRuns: [typingRun] });
      }
      return pendingDelta.promise;
    });

    const snapshots: Array<{ events: number; runs: number }> = [];
    let latestFeed!: AgentEventsFeed;
    function Probe({ id, sessionId, generation }: { id: string | null; sessionId?: string; generation?: number }) {
      const feed = useAgentEvents(id, sessionId, generation);
      latestFeed = feed;
      snapshots.push({ events: feed.events.length, runs: feed.activeRuns.length });
      return null;
    }

    // First mount: cold load from afterSeq = 0.
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <Probe id="chief" sessionId="sess-1" generation={1} />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
    expect(calls).toEqual([{ id: 'chief', afterSeq: 0 }]);
    expect(latestFeed.events.map(e => e.seq)).toEqual([1, 2, 3]);
    expect(latestFeed.activeRuns).toEqual([typingRun]);

    // Unmount completely (simulating route navigation away or switching keyed BotConversationPage).
    await act(async () => {
      root.render(<QueryClientProvider client={cache}>{null}</QueryClientProvider>);
    });

    // Remount same bot: first render frame must already show cached events & activeRuns BEFORE network settles.
    remounted = true;
    snapshots.length = 0;
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <Probe id="chief" sessionId="sess-1" generation={1} />
        </QueryClientProvider>,
      );
    });

    // Very first render frame after remount already had cached data (zero empty flash).
    expect(snapshots[0]).toEqual({ events: 3, runs: 1 });
    expect(latestFeed.events.map(e => e.seq)).toEqual([1, 2, 3]);
    expect(latestFeed.activeRuns).toEqual([typingRun]);
    // Background request carries previous afterSeq = 3 (> 0).
    expect(calls).toEqual([
      { id: 'chief', afterSeq: 0 },
      { id: 'chief', afterSeq: 3 },
    ]);

    // Resolve background incremental poll -> appends delta events and clears typing run.
    await act(async () => {
      pendingDelta.resolve({ events: incrementalEvents, lastSeq: 6, activeRuns: [] });
      await Promise.resolve();
    });
    expect(latestFeed.events.map(e => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(latestFeed.activeRuns).toEqual([]);
  });

  it('isolates cached feeds per QueryClient instance', async () => {
    const calls: Array<{ id: string; afterSeq: number }> = [];
    agentRequestMock.mockImplementation(async (_method: string, params: { id: string; afterSeq: number }) => {
      calls.push({ id: params.id, afterSeq: params.afterSeq });
      return { events: makeTurnEvents(1, 1, 'isolated'), lastSeq: 3, activeRuns: [] };
    });

    let latestFeed!: AgentEventsFeed;
    function Probe({ id }: { id: string }) {
      latestFeed = useAgentEvents(id, 'sess-1', 1);
      return null;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <Probe id="chief" />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
    expect(latestFeed.events).toHaveLength(3);

    const otherClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const firstFrameCounts: number[] = [];
    function ProbeFresh({ id }: { id: string }) {
      latestFeed = useAgentEvents(id, 'sess-1', 1);
      firstFrameCounts.push(latestFeed.events.length);
      return null;
    }
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={otherClient}>
            <ProbeFresh id="chief" />
          </QueryClientProvider>,
        );
        await Promise.resolve();
      });
      expect(firstFrameCounts[0]).toBe(0);
      expect(calls).toEqual([
        { id: 'chief', afterSeq: 0 },
        { id: 'chief', afterSeq: 0 },
      ]);
    } finally {
      otherClient.clear();
    }
  });

  it('keeps cache across undefined <-> sessionId hydration and resets to afterSeq=0 on real sessionId rotation or generation change', async () => {
    const calls: Array<{ id: string; afterSeq: number }> = [];
    let currentLedger = makeTurnEvents(1, 1, 'sess-a');

    agentRequestMock.mockImplementation(async (_method: string, params: { id: string; afterSeq: number }) => {
      calls.push({ id: params.id, afterSeq: params.afterSeq });
      const page = currentLedger.filter(e => e.seq > params.afterSeq);
      return { events: page, lastSeq: page.at(-1)?.seq ?? params.afterSeq, activeRuns: [] };
    });

    let latestFeed!: AgentEventsFeed;
    function Probe({ id, sessionId, generation }: { id: string; sessionId?: string; generation: number }) {
      latestFeed = useAgentEvents(id, sessionId, generation);
      return null;
    }

    // 1. Mount without sessionId yet -> loads seq 1..3.
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <Probe id="chief" sessionId={undefined} generation={1} />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
    expect(calls).toEqual([{ id: 'chief', afterSeq: 0 }]);
    expect(latestFeed.events.map(e => e.seq)).toEqual([1, 2, 3]);

    // 2. sessionId hydrates from undefined -> 'sess-a': NOT a rotation, keeps cache & does not refetch from 0.
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <Probe id="chief" sessionId="sess-a" generation={1} />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
    expect(calls).toHaveLength(1);
    expect(latestFeed.events.map(e => e.seq)).toEqual([1, 2, 3]);

    // 3. sessionId briefly omitted ('sess-a' -> undefined): NOT a rotation, keeps cache.
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <Probe id="chief" sessionId={undefined} generation={1} />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
    expect(calls).toHaveLength(1);
    expect(latestFeed.events.map(e => e.seq)).toEqual([1, 2, 3]);

    // 4. Real session rotation ('sess-a' -> 'sess-b') while mounted: clears cache & refetches from afterSeq=0!
    currentLedger = makeTurnEvents(1, 1, 'sess-b');
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <Probe id="chief" sessionId="sess-b" generation={1} />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
    expect(calls).toEqual([
      { id: 'chief', afterSeq: 0 },
      { id: 'chief', afterSeq: 0 },
    ]);
    expect((latestFeed.events[0] as { text?: string }).text).toBe('用户 sess-b #1');

    // 5. Session rotation while UNMOUNTED ('sess-b' -> 'sess-c'): remount must clear stale cache & poll from 0!
    await act(async () => {
      root.render(<QueryClientProvider client={cache}>{null}</QueryClientProvider>);
    });
    currentLedger = makeTurnEvents(1, 1, 'sess-c');
    const remountFirstFrameCounts: number[] = [];
    function ProbeCheck({ sessionId, generation }: { sessionId?: string; generation: number }) {
      latestFeed = useAgentEvents('chief', sessionId, generation);
      remountFirstFrameCounts.push(latestFeed.events.length);
      return null;
    }
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <ProbeCheck sessionId="sess-c" generation={1} />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
    expect(remountFirstFrameCounts[0]).toBe(0);
    expect(calls).toEqual([
      { id: 'chief', afterSeq: 0 },
      { id: 'chief', afterSeq: 0 },
      { id: 'chief', afterSeq: 0 },
    ]);
    expect((latestFeed.events[0] as { text?: string }).text).toBe('用户 sess-c #1');

    // 6. Workspace generation change (1 -> 2): clears cache & refetches from afterSeq=0!
    currentLedger = makeTurnEvents(1, 1, 'gen-2');
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <ProbeCheck sessionId="sess-c" generation={2} />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
    expect(calls).toEqual([
      { id: 'chief', afterSeq: 0 },
      { id: 'chief', afterSeq: 0 },
      { id: 'chief', afterSeq: 0 },
      { id: 'chief', afterSeq: 0 },
    ]);
    expect((latestFeed.events[0] as { text?: string }).text).toBe('用户 gen-2 #1');
  });

  it('enforces LRU eviction when distinct cached bots exceed MAX_AGENT_EVENTS_CACHE_ENTRIES', async () => {
    const calls: Array<{ id: string; afterSeq: number }> = [];
    agentRequestMock.mockImplementation(async (_method: string, params: { id: string; afterSeq: number }) => {
      calls.push({ id: params.id, afterSeq: params.afterSeq });
      if (params.afterSeq === 0) {
        return { events: makeTurnEvents(1, 1, params.id), lastSeq: 3, activeRuns: [] };
      }
      return { events: [], lastSeq: params.afterSeq, activeRuns: [] };
    });

    const firstFrameCountByMount: number[] = [];
    function Probe({ id }: { id: string }) {
      const feed = useAgentEvents(id, `sess-${id}`, 1);
      firstFrameCountByMount.push(feed.events.length);
      return null;
    }

    const mountBot = async (id: string) => {
      firstFrameCountByMount.length = 0;
      await act(async () => {
        root.render(
          <QueryClientProvider client={cache}>
            <Probe key={id} id={id} />
          </QueryClientProvider>,
        );
        await Promise.resolve();
      });
      return firstFrameCountByMount[0]!;
    };

    // Fill cache to exact capacity: bot-0 .. bot-(N-1).
    for (let i = 0; i < MAX_AGENT_EVENTS_CACHE_ENTRIES; i += 1) {
      expect(await mountBot(`bot-${i}`)).toBe(0);
    }

    // Touch bot-0 so bot-1 becomes the least recently used entry.
    calls.length = 0;
    expect(await mountBot('bot-0')).toBe(3);
    expect(calls).toEqual([{ id: 'bot-0', afterSeq: 3 }]);

    // Add one new bot -> evicts bot-1 (oldest), preserves bot-0.
    calls.length = 0;
    expect(await mountBot('bot-overflow')).toBe(0);
    expect(calls).toEqual([{ id: 'bot-overflow', afterSeq: 0 }]);

    // bot-0 is still cached (first frame = 3, incremental afterSeq = 3).
    calls.length = 0;
    expect(await mountBot('bot-0')).toBe(3);
    expect(calls).toEqual([{ id: 'bot-0', afterSeq: 3 }]);

    // bot-1 was evicted (first frame = 0, cold fetch afterSeq = 0).
    calls.length = 0;
    expect(await mountBot('bot-1')).toBe(0);
    expect(calls).toEqual([{ id: 'bot-1', afterSeq: 0 }]);
  });
});
