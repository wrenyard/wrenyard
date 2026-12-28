// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ChannelBotActivity, ChannelMessage, ChannelRecord } from '@wrenyard/protocol/channel';
import { botActivityLabel, type BotActivity } from '@wrenyard/protocol/common';
import type { LedgerEvent } from '@wrenyard/protocol/session';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentBot } from '../src/shell-contract';
import type { WorkspaceBridge, WorkspaceResult } from '../src/workspace-bridge';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { BotConversationPage } from '../src/renderer/pages/bots/BotConversationPage';
import { ChannelConversation } from '../src/renderer/pages/channels/ChannelConversation';
import { BotActivityRow } from '../src/renderer/pages/channels/ChannelReplyStatus';
import { TicketThread } from '../src/renderer/pages/tickets/TicketThread';

const { agentRequestMock, getPreferencesMock } = vi.hoisted(() => ({
  agentRequestMock: vi.fn(),
  getPreferencesMock: vi.fn(),
}));

vi.mock('@/renderer/lib/desktop', () => ({
  agentRequest: agentRequestMock,
  onAppearanceChanged: () => () => {},
  onDaemonChanged: () => () => {},
  onPreferencesChanged: () => () => {},
  onViewChanged: () => () => {},
  shell: {
    initialAppearance: { dark: false, reduceMotion: false },
    getPreferences: getPreferencesMock,
    onPreferencesChanged: () => () => {},
    navigate: vi.fn(async () => {}),
  },
}));

const PHASE_OR_ELAPSED = /\d+\s*秒|已收到，排队中|正在思考|正在查阅资料|正在安排会话|正在更新单据|正在联络频道|正在撰写回复/;
const NOW = '2026-12-11T10:00:00.000Z';

function makeRun(botId: string, status: string, extra: Record<string, unknown> = {}): BotActivity {
  return { botId, status, startedAt: NOW, updatedAt: NOW, ...extra } as unknown as BotActivity;
}

function makeTicket(): WorkspaceResult<'ticket.get'> {
  return {
    key: 'TKT-1',
    type: 'task',
    title: 'Check typing indicator',
    description: 'Verify typing display.',
    status: 'in_progress',
    priority: 'medium',
    project: null,
    parent: null,
    children: [],
    labels: [],
    spec_paths: [],
    spec_tests: [],
    spec_summary: { total: 0, passed: 0, failed: 0, pending: 0 },
    acceptance: [],
    comments: [],
    history: [],
    created_at: NOW,
    updated_at: NOW,
  } as unknown as WorkspaceResult<'ticket.get'>;
}

function makeChannel(): ChannelRecord {
  return {
    id: 'ch-1',
    name: 'planning',
    ownerBotId: 'owner',
    memberBotIds: ['owner'],
    createdAt: NOW,
  };
}

function makeBot(status: AgentBot['status'] = 'running'): AgentBot {
  return {
    id: 'helper',
    name: '需求助手',
    enabled: true,
    status,
    location: 'workspace',
    primary: true,
    pinned: false,
    directory: '/bots/helper',
    tools: [],
    queued: status === 'running' ? 1 : 0,
  };
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let cache: QueryClient;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  notifyManager.setScheduler(queueMicrotask);
  getPreferencesMock.mockResolvedValue({
    appearance: { colorMode: 'light', motion: 'system', zoom: 100 },
    session: { sendKey: 'enter' },
    notifications: { enabled: false },
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  await act(() => root.unmount());
  notifyManager.setScheduler(defaultScheduler);
  cache.clear();
  container.remove();
  agentRequestMock.mockReset();
  getPreferencesMock.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// Channels, threads and DMs share one typing display. Ticket discussions keep only the dismissible failure row.
describe('Unified Bot typing indicator', () => {
  it.each([
    ['typing', {}],
    ['queued', {}],
    ['thinking', {}],
    ['tool', { toolKind: 'read' }],
    ['tool', { toolKind: 'session' }],
    ['texting', {}],
  ])('maps %s from current or legacy peers to typing only, with no phase or elapsed time', async (status, extra) => {
    const run = makeRun('helper', status, extra);
    expect(botActivityLabel(run)).toBe('正在输入…');
    await act(() => root.render(
      <LayoutProvider value="regular">
        <ol><BotActivityRow run={run} name="需求助手" /></ol>
      </LayoutProvider>,
    ));
    const row = container.querySelector<HTMLElement>('ol > li[data-bot-activity="helper"]')!;
    expect(row.textContent).toContain('需求助手');
    expect(row.textContent).toContain('BOT');
    expect(row.textContent).toContain('正在输入…');
    expect(row.textContent).not.toMatch(PHASE_OR_ELAPSED);
    expect(row.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('需求助手 正在输入…');
    expect(row.querySelector('[data-status-dot]')?.getAttribute('data-live')).toBe('true');
  });

  it('shows consistent typing, clears on reply and allows dismissing failures in channels and threads', async () => {
    const channel = makeChannel();
    const rootMessage: ChannelMessage = { id: 'm-root', channelId: channel.id, authorId: 'user', authorKind: 'user', text: 'Need update', createdAt: NOW };
    let feedMessages: ChannelMessage[] = [rootMessage];
    let replies: ChannelMessage[] = [];
    let runs: ChannelBotActivity[] = [makeRun('owner', 'queued') as ChannelBotActivity];
    const channelApi = {
      message: {
        list: vi.fn(async () => ({ messages: feedMessages, threads: [], activeRuns: runs })),
        post: vi.fn(),
      },
      thread: {
        list: vi.fn(async () => ({ root: rootMessage, replies, activeRuns: runs })),
        reply: vi.fn(),
      },
      card: { action: vi.fn() },
      attachment: { upload: vi.fn() },
    } as unknown as WorkspaceBridge['channel'];

    for (const threadRootId of [undefined, rootMessage.id]) {
      runs = [makeRun('owner', 'tool', { toolKind: 'read', ...(threadRootId && { threadRootId }) }) as ChannelBotActivity];
      feedMessages = [rootMessage];
      replies = [];
      cache.clear();
      await act(() => root.render(
        <QueryClientProvider client={cache}>
          <LayoutProvider value="regular">
            <ChannelConversation api={channelApi} generation={1} channel={channel} threadRootId={threadRootId}
              members={[{ id: 'owner', name: '审阅员' }]} ticketsByKey={new Map()} />
          </LayoutProvider>
        </QueryClientProvider>,
      ));
      await vi.waitFor(() => expect(container.querySelector('ol > li[data-bot-activity="owner"]')).not.toBeNull());
      const row = container.querySelector<HTMLElement>('ol > li[data-bot-activity="owner"]')!;
      expect(row.textContent).toContain('审阅员');
      expect(row.textContent).toContain('正在输入…');
      expect(row.textContent).not.toMatch(PHASE_OR_ELAPSED);
      expect(row.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('审阅员 正在输入…');

      // Reply arrives: typing row disappears and formal reply takes its place.
      const reply: ChannelMessage = {
        id: `reply-${threadRootId ?? 'main'}`, channelId: channel.id, ...(threadRootId && { threadRootId }),
        authorId: 'owner', authorKind: 'bot', text: '正式回复已发出', createdAt: '2026-12-11T10:00:05.000Z',
      };
      if (threadRootId) replies = [reply];
      else feedMessages = [rootMessage, reply];
      runs = [];
      await act(async () => { await cache.refetchQueries(); });
      expect(container.querySelector('[data-bot-activity]')).toBeNull();
      expect(container.textContent).toContain('正式回复已发出');

      // Failure notice is dismissible.
      runs = [makeRun('owner', 'failed', { error: '上游不可用', updatedAt: '2026-12-11T10:00:10.000Z', ...(threadRootId && { threadRootId }) }) as ChannelBotActivity];
      await act(async () => { await cache.refetchQueries(); });
      const failed = container.querySelector<HTMLElement>('ol > li[data-bot-activity="owner"]')!;
      expect(failed.querySelector('[role="alert"]')?.textContent).toBe('回复失败：上游不可用');
      await act(() => failed.querySelector<HTMLButtonElement>('button[aria-label="关闭 审阅员 的失败提示"]')!.click());
      expect(container.querySelector('[data-bot-activity]')).toBeNull();
    }
  });

  it('shows unified typing in DM without header working badge or TurnStatus, clears on reply and dismisses failures cleanly', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const bot = makeBot('running');
    let events: LedgerEvent[] = [
      { seq: 1, at: NOW, type: 'turn.started', turn: 1, id: 'w1', text: '[wake:user] 你好', model: { provider: 'magpie', model: 'bot' } },
      { seq: 2, at: NOW, type: 'span.started', turn: 1, step: 1, id: 'r1', parent: 's1', kind: 'auxiliary', request: { role: 'reply', model: 'bot', system: '', prompt: '' } },
    ] as unknown as LedgerEvent[];
    let activeRuns: BotActivity[] = [makeRun(bot.id, 'thinking')];
    agentRequestMock.mockImplementation(async (method: string, params?: { afterSeq?: number }) => {
      if (method === 'agent.events') {
        const afterSeq = params?.afterSeq ?? 0;
        const page = events.filter(event => event.seq > afterSeq);
        return { events: page, lastSeq: page.at(-1)?.seq ?? afterSeq, activeRuns };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <LayoutProvider value="regular">
            <BotConversationPage bot={bot} bots={[bot]} column botNames={new Map([[bot.id, bot.name]])} draft="" onDraftChange={() => {}} />
          </LayoutProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });

    const row = container.querySelector<HTMLElement>('ol > li[data-bot-activity="helper"]')!;
    expect(row).not.toBeNull();
    expect(row.textContent).toContain('需求助手');
    expect(row.textContent).toContain('BOT');
    expect(row.textContent).toContain('正在输入…');
    expect(row.textContent).not.toMatch(PHASE_OR_ELAPSED);
    expect(row.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('需求助手 正在输入…');
    // No duplicate header working label and no legacy TurnStatus bubble.
    expect(container.querySelector('header')?.textContent).not.toMatch(/工作中|运行中/);
    expect(container.querySelector('[aria-label="正在撰写回复"]')).toBeNull();

    // Reply arrives on next 1s poll: typing row vanishes and reply renders.
    events = [
      ...events,
      { seq: 3, at: '2026-12-11T10:00:02.000Z', type: 'reply.sent', turn: 1, text: '私信正式回复', kind: 'final', source: 'agent-text' },
      { seq: 4, at: '2026-12-11T10:00:02.000Z', type: 'turn.finished', turn: 1, id: 'w1', status: 'completed' },
    ];
    activeRuns = [];
    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });
    expect(container.querySelector('[data-bot-activity]')).toBeNull();
    expect(container.textContent).toContain('私信正式回复');

    // Failed DM turn: shows only one dismissible failure row (no duplicate derived error bubble).
    events = [
      ...events,
      { seq: 5, at: '2026-12-11T10:00:05.000Z', type: 'turn.started', turn: 2, id: 'w2', text: '[wake:user] 再试一次', model: { provider: 'magpie', model: 'bot' } },
      { seq: 6, at: '2026-12-11T10:00:06.000Z', type: 'turn.finished', turn: 2, id: 'w2', status: 'failed', error: '连接中断' },
    ];
    activeRuns = [makeRun(bot.id, 'failed', { error: '连接中断', updatedAt: '2026-12-11T10:00:06.000Z' })];
    await act(async () => { vi.advanceTimersByTime(2000); await Promise.resolve(); });
    const failed = container.querySelector<HTMLElement>('ol > li[data-bot-activity="helper"]')!;
    expect(failed.querySelector('[role="alert"]')?.textContent).toBe('回复失败：连接中断');
    expect(container.textContent).not.toContain('出错了：');
    await act(() => failed.querySelector<HTMLButtonElement>('button[aria-label="关闭 需求助手 的失败提示"]')!.click());
    expect(container.querySelector('[data-bot-activity]')).toBeNull();
  });

  it('keeps typing out of the ticket timeline and allows dismissing failures', async () => {
    const ticket = makeTicket();
    const baseProps = {
      ticket,
      generation: 1,
      onRevealCi: () => {},
      onRevealSession: () => {},
      onCardAction: async () => {},
    };

    // Legacy activity from another device also stays out of the timeline.
    await act(() => root.render(
      <LayoutProvider value="regular">
        <TicketThread {...baseProps} messages={[]} activity={makeRun('ticket-bot', 'tool', { toolKind: 'read' })} />
      </LayoutProvider>,
    ));
    expect(container.querySelector('[data-bot-activity]')).toBeNull();
    await act(() => root.render(
      <LayoutProvider value="regular">
        <TicketThread {...baseProps} messages={[{
          id: 'r1', authorId: 'ticket-bot', authorKind: 'bot', authorName: '单据助手', text: '单据助手回复', createdAt: NOW,
        }]} activity={undefined} />
      </LayoutProvider>,
    ));
    expect(container.querySelector('[data-bot-activity]')).toBeNull();
    expect(container.textContent).toContain('单据助手回复');

    // A device on an earlier version can still list channel decision cards in its discussion.
    await act(() => root.render(
      <LayoutProvider value="regular">
        <TicketThread {...baseProps} messages={[{
          id: 'd1', authorId: '#sample', authorKind: 'bot', authorName: '#sample', text: '', createdAt: NOW,
          cards: [{ kind: 'decision', decisionId: 'caption', prompt: '接受这次交付？', options: [{ id: 'accept', label: '接受' }] }],
        }]} activity={undefined} />
      </LayoutProvider>,
    ));
    expect(container.querySelector('[data-card-kind="decision"], [data-message-id="d1"]')).toBeNull();

    // Failed turn shows one dismissible alert.
    await act(() => root.render(
      <LayoutProvider value="regular">
        <TicketThread {...baseProps} messages={[]} activity={makeRun('ticket-bot', 'failed', { error: '请求超时', updatedAt: '2026-12-11T10:00:12.000Z' })} />
      </LayoutProvider>,
    ));
    const failed = container.querySelector<HTMLElement>('ol > li[data-bot-activity="ticket-bot"]')!;
    expect(failed.querySelector('[role="alert"]')?.textContent).toBe('回复失败：请求超时');
    await act(() => failed.querySelector<HTMLButtonElement>('button[aria-label="关闭 单据助手 的失败提示"]')!.click());
    expect(container.querySelector('[data-bot-activity]')).toBeNull();
  });
});
