// @vitest-environment happy-dom
// Unified `客户端 · 简化代号` model display across ticket session views, message timelines, and live cards.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ModelSettingsSnapshot } from '@wrenyard/protocol';
import { agentLedgerEvents } from '@wrenyard/protocol/agent';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMessageTimeline, MessageTimeline } from '../src/renderer/components/conversation/MessageTimeline';
import { MessageScrollerProvider } from '../src/renderer/components/ui/message-scroller';
import { fold } from '../src/renderer/lib/conversation/fold';
import { modelSettingsQuery } from '../src/renderer/lib/queries';
import { CardSummary } from '../src/renderer/pages/channels/RichCard';
import { TicketSessionsPanel } from '../src/renderer/pages/tickets/TicketDetailTabs';
import { TicketSessionCard } from '../src/renderer/pages/tickets/TicketSessionCard';
import { TicketSessionInspector } from '../src/renderer/pages/tickets/TicketSessionInspector';
import { TicketThread } from '../src/renderer/pages/tickets/TicketThread';
import { TicketThreadComposer } from '../src/renderer/pages/tickets/TicketThreadComposer';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';

const at = '2026-12-25T10:00:00.000Z';

let cache: QueryClient;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  cache.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeApi(sessions: WorkspaceResult<'ticket.session.list'>) {
  return createWorkspaceBridge(vi.fn(async (method: string) => {
    if (method === 'ticket.session.list') return sessions;
    if (method === 'ticket.session.events') return { events: [], offsets: [], startCursor: 0, nextCursor: 0, atStart: true, hasMore: false };
    throw new Error(`Unexpected RPC ${method}`);
  }) as never);
}

describe('Unified session model display', () => {
  it('renders simplified codenames in the transcript header without acp: or Magpie', async () => {
    const sessions: WorkspaceResult<'ticket.session.list'> = [
      { sessionId: 's-acp', kind: 'router-worker', model: 'acp:agy/gemini-4-neon', status: 'running', createdAt: at, updatedAt: at },
      { sessionId: 's-pi', kind: 'reviewer', focus: 'code', model: 'pi:magpie/codex/gpt-6.3-astra', status: 'completed', createdAt: at, updatedAt: at },
      { sessionId: 's-claude', kind: 'reviewer', focus: 'code', model: 'pi:magpie/claude/claude-opus-5-6', status: 'completed', createdAt: at, updatedAt: at },
    ];
    const api = makeApi(sessions);

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <TicketSessionInspector api={api} generation={1} ticketKey="TKT-1" sessionId="s-acp" />
        </QueryClientProvider>,
      );
    });
    await act(async () => vi.waitFor(() => expect(host.querySelector('header p')?.textContent).toContain('Neon')));
    const acpHeader = host.querySelector('header p')!;
    expect(acpHeader.textContent).toBe('编码实施 · Neon');
    expect(acpHeader.getAttribute('title')).toBe('编码实施 · Antigravity · Neon');
    expect(acpHeader.querySelector('[data-client-icon="agy"]')?.getAttribute('aria-label')).toBe('Antigravity');
    expect(acpHeader.textContent).not.toContain('Antigravity');
    expect(acpHeader.textContent).not.toContain('acp:');

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <TicketSessionInspector api={api} generation={1} ticketKey="TKT-1" sessionId="s-pi" />
        </QueryClientProvider>,
      );
    });
    await act(async () => vi.waitFor(() => expect(host.querySelector('header p')?.textContent).toContain('Astra 6.3')));
    const piHeader = host.querySelector('header p')!;
    expect(piHeader.textContent).toBe('代码评审 · Astra 6.3');
    expect(piHeader.getAttribute('title')).toBe('代码评审 · Pi · Astra 6.3');
    expect(piHeader.querySelector('[data-client-icon="pi"]')?.getAttribute('aria-label')).toBe('Pi');
    expect(piHeader.textContent).not.toContain('Pi');
    expect(piHeader.textContent.toLowerCase()).not.toContain('magpie');

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <TicketSessionInspector api={api} generation={1} ticketKey="TKT-1" sessionId="s-claude" />
        </QueryClientProvider>,
      );
    });
    await act(async () => vi.waitFor(() => expect(host.querySelector('header p')?.textContent).toContain('Opus 5.6')));
    expect(host.querySelector('header p')?.textContent).toBe('代码评审 · Opus 5.6');
    expect(host.querySelector('header p')?.getAttribute('title')).toBe('代码评审 · Pi · Opus 5.6');
  });

  it('renders simplified codenames in discussion session capsules, sessions list, live stage, live-run cards, and message footers', async () => {
    const sessions: WorkspaceResult<'ticket.session.list'> = [
      { sessionId: 's-acp', kind: 'router-worker', model: 'acp:agy/gemini-helium', status: 'running', createdAt: at, updatedAt: at, toolCalls: 4 },
      { sessionId: 's-pi', kind: 'reviewer', focus: 'code', model: 'pi:magpie/codex/gpt-6.3-astra', status: 'completed', createdAt: '2026-12-25T09:00:00.000Z', updatedAt: at, elapsedMs: 12_000 },
    ];
    const api = makeApi(sessions);
    const ticket = {
      key: 'TKT-1', type: 'task', title: 'Unify model labels', status: 'in_progress', project: 'wy', priority: 'medium',
      parent: null, story_key: null, assignee: null, reporter: 'local', labels: [], blocks: [], blocked_by: [], blocked_reason: null,
      resolution: null, description: '', spec_paths: [], spec_tests: [], attachments: [], comments: [], history: [],
      sessions, meta: null, delivery_target: null, comment_count: 0,
      spec_summary: { pending: 0, passed: 0, failed: 0, skipped: 0, total: 0 }, created_at: at, updated_at: at, children: [],
      ci: { items: [], passed: 0, total: 0 }, files: [],
      live_stage: { kind: 'worker', label: 'Worker 正在执行', detail: 'acp:agy/gemini-4-neon', started_at: at, inspect: { kind: 'session', sessionId: 's-acp' } },
    } as unknown as WorkspaceResult<'ticket.get'>;

    const dmEvents = agentLedgerEvents([
      { type: 'turn.started', id: 't1', at, turn: 1, seq: 1, model: { provider: 'magpie', model: 'codex/gpt-6.3-astra' }, text: 'Hi' },
      { type: 'reply.sent', at, turn: 1, seq: 2, text: 'Hello!', kind: 'final', source: 'agent-text' },
    ]);
    const { turns: dmTurns } = fold(dmEvents, [], { sessionId: 'bot:test' });

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <div>
            <TicketSessionCard
              session={{ sessionId: 's-acp', title: 'Worker', status: 'running', model: 'acp:agy/gemini-4-neon', createdAt: at, elapsedMs: 5_000 }}
              compact={false}
              onOpen={() => {}}
            />
            <TicketSessionCard
              session={{ sessionId: 's-pi', title: '代码评审', status: 'completed', model: 'pi:magpie/codex/gpt-6.3-astra', createdAt: at, elapsedMs: 5_000 }}
              compact={false}
              onOpen={() => {}}
            />
            <TicketSessionsPanel standalone api={api} ticketKey="TKT-1" generation={1} sessions={sessions} pending={false} offline={false} />
            <TicketThread
              ticket={ticket}
              messages={[{ id: 'm1', authorId: 'local', authorKind: 'user', authorName: '你', text: 'Checking', createdAt: at }]}
              generation={1}
              onRevealCi={() => {}}
              onRevealSession={() => {}}
              onCardAction={async () => {}}
            />
            <TicketThreadComposer
              liveStage={ticket.live_stage}
              ciItems={ticket.ci.items}
              onRevealSession={() => {}}
              send={async () => {}}
            />
            <div data-dm-timeline="">
              <MessageScrollerProvider>
                <MessageTimeline
                  turns={dmTurns}
                  timeline={buildMessageTimeline(dmTurns, [])}
                  showTurnStatus={false}
                  onRetry={() => {}}
                  onRemove={() => {}}
                  onReply={() => {}}
                />
              </MessageScrollerProvider>
            </div>
          </div>
        </QueryClientProvider>,
      );
    });

    // Discussion session capsules: sharp micro-rounded chips showing client icon + model codename only
    const acpCapsule = host.querySelector('button[aria-label="编码实施 · 运行中"]')!;
    expect(acpCapsule.textContent).toContain('Neon');
    expect(acpCapsule.textContent).not.toContain('Antigravity');
    expect(acpCapsule.getAttribute('title')).toContain('Antigravity · Neon');
    expect(acpCapsule.querySelector('[data-client-icon="agy"]')?.getAttribute('aria-label')).toBe('Antigravity');
    expect(acpCapsule.className).toContain('rounded-sm');
    expect(acpCapsule.className).not.toContain('rounded-full');
    expect(acpCapsule.firstElementChild?.className).toContain('rounded-sm');
    expect(acpCapsule.firstElementChild?.className).not.toContain('rounded-full');
    expect(acpCapsule.textContent).not.toContain('acp:');

    const piCapsule = host.querySelector('button[aria-label="代码评审 · 已完成"]')!;
    expect(piCapsule.textContent).toContain('Astra 6.3');
    expect(piCapsule.textContent).not.toContain('Pi');
    expect(piCapsule.getAttribute('title')).toContain('Pi · Astra 6.3');
    expect(piCapsule.querySelector('[data-client-icon="pi"]')?.getAttribute('aria-label')).toBe('Pi');
    expect(piCapsule.textContent.toLowerCase()).not.toContain('magpie');

    // Sessions list tab: client icon replaces verbose client text prefix while title preserves full client name
    const acpItem = host.querySelector('[data-session-id="s-acp"]')!;
    const acpRow = acpItem.querySelector('button')!;
    const acpIdentity = acpRow.querySelector('[data-slot="session-identity"]')!;
    expect(acpIdentity.querySelector('[data-client-icon="agy"]')?.getAttribute('aria-label')).toBe('Antigravity');
    expect(acpIdentity.querySelector('[data-slot="session-model"]')?.textContent).toBe('Helium');
    expect(acpIdentity.querySelector('[data-slot="session-model"]')?.getAttribute('title')).toBe('Antigravity · Helium');
    expect(acpIdentity.textContent).not.toContain('Antigravity');
    const acpTools = acpItem.querySelector('[data-slot="session-tool-calls"]')!;
    expect(acpTools.textContent).toBe('4');
    expect(acpTools.getAttribute('aria-label')).toBe('4 次工具调用');
    expect(acpTools.getAttribute('title')).toBe('4 次工具调用');
    expect(acpRow.getAttribute('title')).toBe('编码实施 · Antigravity · Helium');

    const piItem = host.querySelector('[data-session-id="s-pi"]')!;
    const piRow = piItem.querySelector('button')!;
    const piIdentity = piRow.querySelector('[data-slot="session-identity"]')!;
    expect(piIdentity.querySelector('[data-client-icon="pi"]')?.getAttribute('aria-label')).toBe('Pi');
    expect(piIdentity.querySelector('[data-slot="session-model"]')?.textContent).toBe('Astra 6.3');
    expect(piIdentity.querySelector('[data-slot="session-model"]')?.getAttribute('title')).toBe('Pi · Astra 6.3');
    expect(piRow.getAttribute('title')).toBe('代码评审 · Pi · Astra 6.3');

    // Live stage row lives above the composer, never inside the thread message list
    expect(host.querySelector('[aria-label="Thread"] [data-event="live"]')).toBeNull();
    const liveRow = host.querySelector('[data-event="live"]')!;
    expect(liveRow.textContent).toContain('执行员正在执行 · Neon');
    expect(liveRow.textContent).not.toContain('Antigravity');
    expect(liveRow.querySelector('[data-client-icon="agy"]')?.getAttribute('aria-label')).toBe('Antigravity');
    expect(liveRow.querySelector('[title]')?.getAttribute('title')).toContain('Antigravity · Neon');
    expect(liveRow.textContent).not.toContain('acp:');

    // MessageTimeline reply footer uses simplified codename without exposing raw provider/magpie paths
    const dmTimeline = host.querySelector('[data-dm-timeline]')!;
    expect(dmTimeline.textContent).toContain('Astra 6.3');
    expect(dmTimeline.textContent).not.toContain('codex/gpt-6.3-astra');
    expect(dmTimeline.textContent.toLowerCase()).not.toContain('magpie');

    // Standalone LiveRunCard (also verifies safe rendering outside QueryClientProvider)
    const liveCardHtml = renderToStaticMarkup(
      <CardSummary card={{ kind: 'live-run', runId: 'r1', actor: 'Worker', model: 'acp:agy/gemini-4-neon', status: 'running', summary: 'Coding' }} />,
    );
    expect(liveCardHtml).toContain('执行员');
    expect(liveCardHtml).toContain('Neon');
    expect(liveCardHtml).toContain('title="Antigravity · Neon"');
    expect(liveCardHtml).toContain('aria-label="Antigravity"');
    expect(liveCardHtml).not.toContain('acp:');
  });

  it('reactively applies custom ACP client and catalog display names from cached model settings', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <TicketSessionCard
            session={{ sessionId: 's-custom', title: 'Worker', status: 'running', model: 'acp:mybot/nova-2', createdAt: at }}
            compact={false}
            onOpen={() => {}}
          />
        </QueryClientProvider>,
      );
    });
    const capsule = () => host.querySelector('button[aria-label="编码实施 · 运行中"]')!;
    expect(capsule().textContent).toContain('Mybot · Nova 2');

    const snapshot: ModelSettingsSnapshot = {
      piReady: true,
      piStatus: 'ready',
      slots: {},
      effective: {},
      acpClients: [{ id: 'mybot', displayName: 'Nova Bot', available: true, modelsCount: 1 }],
      availableModels: [{ id: 'acp:mybot/nova-2', displayName: 'Nova 2 Pro', source: 'acp' }],
    };
    await act(async () => {
      cache.setQueryData(modelSettingsQuery.queryKey, snapshot);
    });
    expect(capsule().textContent).toContain('Nova Bot · Nova 2 Pro');
    expect(capsule().getAttribute('title')).toContain('Nova Bot · Nova 2 Pro');
  });

  it('never stacks a Pi prefix on canonical ACP models or already-formatted catalog display names', async () => {
    const snapshot: ModelSettingsSnapshot = {
      piReady: true,
      piStatus: 'ready',
      slots: {},
      effective: {},
      acpClients: [{ id: 'agy', displayName: 'Antigravity', available: true, modelsCount: 1 }],
      availableModels: [
        { id: 'agy:gemini-helium', displayName: 'Antigravity · Gemini Helium', client: 'agy', source: 'acp' },
      ],
    };
    cache.setQueryData(modelSettingsQuery.queryKey, snapshot);

    const sessions: WorkspaceResult<'ticket.session.list'> = [
      { sessionId: 's-agy', kind: 'router-worker', model: 'agy:gemini-helium', status: 'running', createdAt: at, updatedAt: at },
      { sessionId: 's-agy-thinking', kind: 'router-worker', model: 'agy:gemini-helium:high', status: 'running', createdAt: at, updatedAt: at },
      { sessionId: 's-stacked', kind: 'router-worker', model: 'Pi · Antigravity · Gemini Helium', status: 'running', createdAt: at, updatedAt: at },
    ];
    const api = makeApi(sessions);

    for (const sessionId of ['s-agy', 's-agy-thinking', 's-stacked']) {
      await act(async () => {
        root.render(
          <QueryClientProvider client={cache}>
            <TicketSessionInspector api={api} generation={1} ticketKey="TKT-2" sessionId={sessionId} />
          </QueryClientProvider>,
        );
      });
      await act(async () => vi.waitFor(() => expect(host.querySelector('header p')?.textContent).toContain('Helium')));
      const header = host.querySelector('header p')!;
      expect(header.textContent).toBe('编码实施 · Helium');
      expect(header.getAttribute('title')).toBe('编码实施 · Antigravity · Helium');
      expect(header.querySelector('[data-client-icon="agy"]')?.getAttribute('aria-label')).toBe('Antigravity');
      expect(header.textContent).not.toContain('Pi · Antigravity');
    }
  });
});
