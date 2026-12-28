// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://127.0.0.1:1/work"}
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ActivityItem } from '@wrenyard/protocol/daemon';
import type { ChannelRecord } from '@wrenyard/protocol/channel';
import type { LedgerEvent } from '@wrenyard/protocol/session';
import {
  ChannelStore,
  ChannelTicketBridge,
  RpcRouter,
  registerChannelHandlers,
} from '../../../tests/spec/_web-daemon';
import { AppShell } from '../src/renderer/app/AppShell';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { restoreDetail } from '../src/renderer/lib/side-panel';
import { workspaceChannelsKey } from '../src/renderer/lib/channel-read';
import { agentKeys } from '../src/renderer/pages/agents/queries';

let rpc: RpcRouter;
let activityItems: ActivityItem[] = [];
let dmEventPages: Array<{ events: LedgerEvent[]; lastSeq: number }> = [];
const agentEventsCalls: Array<{ id: string; afterSeq: number }> = [];

vi.mock('../src/renderer/lib/web-transport', async original => ({
  ...await original<typeof import('../src/renderer/lib/web-transport')>(),
  webRpc: (method: string, params: Record<string, unknown> = {}) => {
    if (method === 'ticket.activity') return Promise.resolve({ items: activityItems });
    if (method === 'ticket.activity.markRead') return Promise.resolve({ lastReadAt: new Date().toISOString(), readIds: [] });
    if (method === 'ticket.summaries') return Promise.resolve({ revision: 'r1', rows: [], removed: [] });
    if (method === 'router.status') return Promise.resolve({ draining: false, active: 0, paused: 0, limit: 1, max: 1, slots: [], heartbeat: null, controller: {}, resources: {} });
    if (method === 'project.list') return Promise.resolve([]);
    if (method === 'agent.list') {
      return Promise.resolve({
        bots: [
          { id: 'chief', name: '工坊主管', enabled: true, status: 'idle', location: 'workspace', primary: true, pinned: false, directory: '/bots/chief', tools: [], queued: 0, sessionId: 'sess-chief' },
        ],
      });
    }
    if (method === 'agent.events') {
      const id = String(params.id ?? '');
      const afterSeq = Number(params.afterSeq ?? 0);
      agentEventsCalls.push({ id, afterSeq });
      const nextPage = dmEventPages.find(page => page.lastSeq > afterSeq);
      if (!nextPage) return Promise.resolve({ events: [], lastSeq: afterSeq, activeRuns: [] });
      return Promise.resolve({ events: nextPage.events, lastSeq: nextPage.lastSeq, activeRuns: [] });
    }
    return rpc.invoke(method, params);
  },
}));

let host: HTMLDivElement;
let root: Root;
let cache: QueryClient;
let dir: string;
let store: ChannelStore;
let projectChannel: ChannelRecord;
const generation = 1;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
  notifyManager.setScheduler(queueMicrotask);
  localStorage.clear();
  activityItems = [];
  dmEventPages = [];
  agentEventsCalls.length = 0;

  dir = await mkdtemp(join(tmpdir(), '.alert-jump-'));
  store = new ChannelStore({ workspaceRoot: dir, stateRoot: dir });
  rpc = new RpcRouter();
  const bridge = new ChannelTicketBridge(dir, store, error => { throw error; });
  registerChannelHandlers(rpc, store, bridge);
  await store.reconcileProjectChannels(['wrenyard']);
  projectChannel = (await store.getChannelByRootProject('wrenyard'))!;

  cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  cache.setQueryData(['shell', 'settings'], { service: { workspace: { generation, path: dir, status: 'configured' } } });
  cache.setQueryData(workspaceChannelsKey(generation), { channels: [projectChannel], decisions: [], unreadChannelIds: [] });
  cache.setQueryData(agentKeys.list, {
    bots: [
      { id: 'chief', name: '工坊主管', enabled: true, status: 'idle', location: 'workspace', primary: true, pinned: false, directory: '/bots/chief', tools: [], queued: 0, sessionId: 'sess-chief' },
    ],
  });

  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  restoreDetail();
  cache.clear();
  await rm(dir, { recursive: true, force: true });
  notifyManager.setScheduler(defaultScheduler);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(path = '/work') {
  restoreDetail();
  history.replaceState(null, '', path);
  await act(() => {
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    root.render(<QueryClientProvider client={cache}>
      <LayoutProvider value="regular"><AppShell /></LayoutProvider>
    </QueryClientProvider>);
  });
}

it('jumps from a channel bot.alert in the notification center to the persisted channel message and highlights it', async () => {
  const alertMessage = await store.postAlertMessage({
    channelId: projectChannel.id,
    authorKind: 'bot',
    authorId: projectChannel.ownerBotId,
    text: '日间巡检异常\n工作池出现阻塞，请检查。',
  }, 'alert:wake-proj-1');
  activityItems = [{
    id: alertMessage.id,
    kind: 'bot.alert',
    botId: projectChannel.ownerBotId,
    channelId: projectChannel.id,
    messageId: alertMessage.id,
    title: '日间巡检异常',
    detail: '工作池出现阻塞，请检查。',
    severity: 'warning',
    at: alertMessage.createdAt,
  }];
  cache.setQueryData(['ticket-activity', generation], { items: activityItems });

  const scrollSpy = vi.fn();
  Element.prototype.scrollIntoView = scrollSpy;

  await mount('/work');
  const bell = host.querySelector<HTMLButtonElement>('button[aria-label="动态"]')!;
  await act(() => bell.click());
  const alertButton = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"][aria-label="动态"] button')]
    .find(btn => btn.textContent?.includes('日间巡检异常'))!;
  expect(alertButton).toBeTruthy();

  await act(() => alertButton.click());
  await vi.waitFor(() => {
    const row = host.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(alertMessage.id)}"]`);
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('工作池出现阻塞，请检查。');
    expect(row?.getAttribute('data-highlighted')).toBe('true');
  });
  expect(scrollSpy).toHaveBeenCalledWith({ block: 'center' });
  expect(new URL(window.location.href).pathname).toBe('/channel');
  expect(new URL(window.location.href).searchParams.get('id')).toBe(projectChannel.id);
  expect(new URL(window.location.href).searchParams.get('message')).toBe(alertMessage.id);
});

it('jumps from a chief DM bot.alert to the exact DM reply after catching up past an empty ledger page', async () => {
  const alertMessageId = 'alert:wake-chief-1';
  const at = new Date().toISOString();
  // First page advances lastSeq with 0 displayable events; second page carries the alert turn.
  dmEventPages = [
    { events: [], lastSeq: 500 },
    {
      lastSeq: 503,
      events: [
        { seq: 501, at, type: 'turn.started', id: 'wake-chief-1', turn: 10, text: '', model: { provider: 'pi', model: 'bot-model' } },
        { seq: 502, at, type: 'reply.sent', turn: 10, text: '巡检提醒\nchief 发现待处理告警。', kind: 'final', source: 'agent-text' },
        { seq: 503, at, type: 'turn.finished', id: 'wake-chief-1', turn: 10, status: 'completed' },
      ],
    },
  ];
  activityItems = [{
    id: alertMessageId,
    kind: 'bot.alert',
    botId: 'chief',
    messageId: alertMessageId,
    title: '巡检提醒',
    detail: 'chief 发现待处理告警。',
    severity: 'warning',
    at,
  }];
  cache.setQueryData(['ticket-activity', generation], { items: activityItems });

  const scrollSpy = vi.fn();
  Element.prototype.scrollIntoView = scrollSpy;

  await mount('/work');
  const bell = host.querySelector<HTMLButtonElement>('button[aria-label="动态"]')!;
  await act(() => bell.click());
  const alertButton = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"][aria-label="动态"] button')]
    .find(btn => btn.textContent?.includes('巡检提醒'))!;
  expect(alertButton).toBeTruthy();

  await act(() => alertButton.click());
  await vi.waitFor(() => {
    const row = host.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(alertMessageId)}"]`);
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('chief 发现待处理告警。');
    expect(row?.getAttribute('data-highlighted')).toBe('true');
  });
  expect(scrollSpy).toHaveBeenCalledWith({ block: 'center' });
  expect(agentEventsCalls.some(call => call.id === 'chief' && call.afterSeq === 500)).toBe(true);
  expect(new URL(window.location.href).pathname).toBe('/dm');
  expect(new URL(window.location.href).searchParams.get('id')).toBe('chief');
  expect(new URL(window.location.href).searchParams.get('message')).toBe(alertMessageId);
});

it('restores direct deep links to a channel alert message and highlights it', async () => {
  const alertMessage = await store.postAlertMessage({
    channelId: projectChannel.id,
    authorKind: 'bot',
    authorId: projectChannel.ownerBotId,
    text: '构建告警\n请核查最新构建失败原因。',
  }, 'alert:wake-deep-1');
  const scrollSpy = vi.fn();
  Element.prototype.scrollIntoView = scrollSpy;

  await mount(`/channel?id=${encodeURIComponent(projectChannel.id)}&message=${encodeURIComponent(alertMessage.id)}`);
  await vi.waitFor(() => {
    const row = host.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(alertMessage.id)}"]`);
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('请核查最新构建失败原因。');
    expect(row?.getAttribute('data-highlighted')).toBe('true');
  });
  expect(scrollSpy).toHaveBeenCalledWith({ block: 'center' });
});

