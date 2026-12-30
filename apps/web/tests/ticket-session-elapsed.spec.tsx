// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { modelSettingsQuery } from '../src/renderer/lib/queries';
import { sessionTabElapsedMs, TicketSessionsPanel } from '../src/renderer/pages/tickets/TicketDetailTabs';
import { TicketSessionCard } from '../src/renderer/pages/tickets/TicketSessionCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeApi(sessions: WorkspaceResult<'ticket.session.list'>) {
  return createWorkspaceBridge(async method => {
    if (method === 'ticket.session.list') return sessions;
    if (method === 'ticket.session.events') return { events: [], offsets: [], nextCursor: 0, startCursor: 0, atStart: true };
    throw new Error(`unexpected ${method}`);
  });
}

describe('ticket session continuation elapsed time', () => {
  let host: HTMLDivElement;
  let root: Root;
  let cache: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    cache.setQueryData(modelSettingsQuery.queryKey, {
      piReady: true,
      piStatus: 'ready',
      slots: {},
      effective: {},
      acpClients: [],
      availableModels: [],
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    cache.clear();
    host.remove();
    vi.useRealTimers();
  });

  it('keeps finished round 1 card frozen and ticks active rework card from its own start time', async () => {
    const t0 = Date.parse('2026-12-28T03:28:00.000Z');
    const round1Duration = (37 * 60 + 7) * 1000;
    const t2 = t0 + (5 * 60 + 20) * 60_000;
    vi.setSystemTime(t2 + 60_000);

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <div>
            <TicketSessionCard
              session={{
                sessionId: 'router-1a2b3c4d-1',
                title: '执行员',
                status: 'completed',
                model: 'acp:agy/gemini-helium',
                createdAt: new Date(t0).toISOString(),
                elapsedMs: round1Duration,
              }}
              compact={false}
              onOpen={() => {}}
            />
            <TicketSessionCard
              session={{
                sessionId: 'router-1a2b3c4d-1',
                title: '执行员返工',
                status: 'running',
                model: 'acp:agy/gemini-helium',
                createdAt: new Date(t2).toISOString(),
                elapsedMs: 60_000,
              }}
              compact={false}
              onOpen={() => {}}
            />
          </div>
        </QueryClientProvider>,
      );
    });

    const round1Card = host.querySelector('[aria-label="编码实施 · 已完成"]');
    expect(round1Card).not.toBeNull();
    expect(round1Card?.textContent).toContain('37m 7s');
    expect(round1Card?.textContent).not.toMatch(/5 小时|5h/);

    const reworkCard = host.querySelector('[aria-label="执行员返工 · 运行中"]');
    expect(reworkCard).not.toBeNull();
    expect(reworkCard?.textContent).toContain('1 分 0 秒');
    expect(reworkCard?.textContent).not.toMatch(/5 小时|5h/);
  });

  it('excludes cross-round idle wait from running and ended sessions in the sessions tab', async () => {
    const t0 = Date.parse('2026-12-28T03:28:00.000Z');
    const t1 = t0 + (37 * 60 + 7) * 1000;
    const t2 = t0 + (5 * 60 + 20) * 60_000;
    const now = t2 + 60_000;
    vi.setSystemTime(now);

    const runningWithPrior: WorkspaceResult<'ticket.session.list'>[number] = {
      sessionId: 'router-1a2b3c4d-1',
      kind: 'router-worker',
      model: 'acp:agy/gemini-helium',
      status: 'running',
      createdAt: new Date(t0).toISOString(),
      updatedAt: new Date(t2).toISOString(),
      initialStatus: 'completed',
      initialUpdatedAt: new Date(t1).toISOString(),
      continuations: [{ runId: 'router-1a2b3c4d-1-r1', createdAt: new Date(t2).toISOString(), status: 'running', updatedAt: new Date(t2).toISOString() }],
      priorElapsedMs: t1 - t0,
      activeStartedAt: new Date(t2).toISOString(),
    };
    const legacyRunning: WorkspaceResult<'ticket.session.list'>[number] = {
      sessionId: 'router-legacy-1',
      kind: 'router-worker',
      model: 'acp:agy/gemini-helium',
      status: 'running',
      createdAt: new Date(t0).toISOString(),
      updatedAt: new Date(t2).toISOString(),
      continuations: [{ runId: 'router-legacy-1-r1', createdAt: new Date(t2).toISOString() }],
    };
    const singleRun: WorkspaceResult<'ticket.session.list'>[number] = {
      sessionId: 'manual-single',
      kind: 'manual',
      model: 'acp:agy/gemini-helium',
      status: 'running',
      createdAt: new Date(now - 90_000).toISOString(),
      updatedAt: new Date(now - 90_000).toISOString(),
    };
    const endedMultiRound: WorkspaceResult<'ticket.session.list'>[number] = {
      sessionId: 'router-ended-1',
      kind: 'router-worker',
      model: 'acp:agy/gemini-helium',
      status: 'completed',
      createdAt: new Date(t0).toISOString(),
      updatedAt: new Date(t2 + 10 * 60_000).toISOString(),
      elapsedMs: (47 * 60 + 7) * 1000,
    };

    expect(sessionTabElapsedMs(runningWithPrior, now)).toBe((38 * 60 + 7) * 1000);
    expect(sessionTabElapsedMs({ ...runningWithPrior, priorElapsedMs: undefined, activeStartedAt: undefined }, now)).toBe((38 * 60 + 7) * 1000);
    expect(sessionTabElapsedMs(legacyRunning, now)).toBe(60_000);
    expect(sessionTabElapsedMs(singleRun, now)).toBe(90_000);
    expect(sessionTabElapsedMs(endedMultiRound, now)).toBe((47 * 60 + 7) * 1000);

    const sessions = [runningWithPrior, legacyRunning, endedMultiRound];
    const api = makeApi(sessions);
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <TicketSessionsPanel standalone api={api} ticketKey="TKT-1" generation={1} sessions={sessions} pending={false} offline={false} />
        </QueryClientProvider>,
      );
    });

    const activeRow = host.querySelector('[data-session-id="router-1a2b3c4d-1"] [data-slot="session-metrics"]');
    expect(activeRow?.textContent).toBe('38 分 7 秒');
    expect(activeRow?.textContent).not.toMatch(/5 小时|5h/);

    const legacyRow = host.querySelector('[data-session-id="router-legacy-1"] [data-slot="session-metrics"]');
    expect(legacyRow?.textContent).toBe('1 分 0 秒');
    expect(legacyRow?.textContent).not.toMatch(/5 小时|5h/);

    const endedRow = host.querySelector('[data-session-id="router-ended-1"] [data-slot="session-metrics"]');
    expect(endedRow?.textContent).toBe('47 分 7 秒');
  });
});
