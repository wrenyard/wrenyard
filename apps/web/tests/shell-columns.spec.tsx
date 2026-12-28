// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://127.0.0.1:1/work"}
// Source: three-column workbench spec §§3, 5 and 8.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChannelStore, PiRuntimeService, RpcRouter, TicketRouterService, fixedBudget,
  normalizeWrenyardServiceConfig, registerChannelHandlers, registerTicketHandlers } from '../../../tests/spec/_web-daemon';
import { AppShell } from '../src/renderer/app/AppShell';
import { workspaceChannelsKey } from '../src/renderer/lib/channel-read';
import { shell } from '../src/renderer/lib/desktop';
import { getSidePanelState, restoreDetail } from '../src/renderer/lib/side-panel';
import { ticketSummaryKey } from '../src/renderer/lib/ticket-queries';
import { agentKeys } from '../src/renderer/pages/agents/queries';
import type { AgentBot } from '../src/shell-contract';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';

let rpc: RpcRouter;
vi.mock('../src/renderer/lib/web-transport', async original => ({
  ...await original<typeof import('../src/renderer/lib/web-transport')>(),
  webRpc: (method: string, params?: object) => rpc.invoke(method, params ?? {}),
}));

const api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
const generation = 1;
let host: HTMLDivElement, root: Root, cache: QueryClient, service: TicketRouterService, dir: string;
const button = (label: string, scope: ParentNode = host) => scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const click = (element: HTMLElement) => act(() => element.click());
const select = (label: string) => click(button(label, host.querySelector('[data-icon-rail]')!));
const columns = () => [...host.querySelectorAll('[data-shell-column]')].map(pane => pane.getAttribute('data-shell-column'));
const pane = (id: string) => host.querySelector<HTMLElement>(`[data-shell-column="${id}"]`)!;
const detail = () => host.querySelector<HTMLElement>('aside[data-side-panel]');
const popup = () => document.querySelector<HTMLElement>('[data-slot="popover-content"]');
const settingsDialog = () => document.querySelector<HTMLElement>('[data-settings-dialog][data-open]');
const wait = (check: () => void) => vi.waitFor(async () => { await act(async () => {}); check(); });
const shortcut = () => act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, cancelable: true })));

async function mount(path = '/work') {
  history.replaceState(null, '', path);
  await act(async () => {
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    cache.setQueryData(ticketSummaryKey(generation), await api.ticket.summaries());
    cache.setQueryData(workspaceChannelsKey(generation), await api.channel.list({ includeDecisions: true }));
    cache.setQueryData(['workspace', generation, 'intent-tree', { includeArchived: false }], await api.ticket.tree({ includeArchived: false }));
    root.render(<QueryClientProvider client={cache}><AppShell /></QueryClientProvider>);
  });
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
  notifyManager.setScheduler(queueMicrotask);
  localStorage.clear();
  sessionStorage.clear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  dir = await mkdtemp(join(tmpdir(), '.shell-columns-'));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig: config });
  service = new TicketRouterService(dir, config, await fixedBudget(), runtime);
  rpc = new RpcRouter();
  registerTicketHandlers(rpc, service, runtime, config);
  registerChannelHandlers(rpc, new ChannelStore({ stateRoot: dir, workspaceRoot: dir }));
  cache.setQueryData(['shell', 'settings'], { service: { workspace: { generation } } });
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  cache.clear();
  restoreDetail();
  await service.stop();
  await rm(dir, { recursive: true, force: true });
  notifyManager.setScheduler(defaultScheduler);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('limits every desktop entry to its specified columns with the shortcut, split and full detail', async () => {
  const task = await api.ticket.create({ title: 'Export the report' });
  const story = await api.ticket.create({ type: 'story', title: 'Design the report' });
  await mount();
  expect([...host.querySelectorAll('[data-icon-rail] button')].map(el => el.getAttribute('aria-label')))
    .toEqual(['啾啾工坊', '工作', '项目', '频道', '自动化', '搜索与跳转', '节点状态', '动态', '设置']);
  expect(columns()).toEqual(['queue', 'work-canvas']);
  await click(pane('queue').querySelector<HTMLButtonElement>('ul[aria-label="排队中"] button')!);
  await wait(() => expect(detail()?.textContent).toContain(task.key));
  expect(columns()).toEqual(['queue', 'detail']);
  await shortcut();
  expect(columns()).toEqual(['detail']);
  await shortcut();
  expect(columns()).toEqual(['queue', 'detail']);

  await select('项目');
  await click(button('展开 无项目 未分类'));
  expect(columns()).toEqual(['projects']);
  await shortcut();
  expect(columns()).toEqual(['projects']);
  await click(button(`打开 ${story.key}`));
  expect(columns()).toEqual(['projects', 'detail']);
  await shortcut();
  expect(columns()).toEqual(['detail']);
  await shortcut();
  expect(columns()).toEqual(['projects', 'detail']);

  await select('设置');
  expect(popup()).toBeNull();
  expect(settingsDialog()).not.toBeNull();
  expect(columns()).toEqual(['projects', 'detail']);
  expect(settingsDialog()!.textContent).not.toContain('返回首页');
  expect(settingsDialog()!.querySelector('[data-page="settings"] header h1')?.textContent).toBe('通用');
  const mode = [...settingsDialog()!.querySelectorAll<HTMLButtonElement>('[data-setting-id="appearance.colorMode"] button')].find(el => el.textContent === '深色')!;
  await act(async () => { mode.click(); });
  expect((await shell.getPreferences()).appearance.colorMode).toBe('dark');
  expect(mode.getAttribute('aria-pressed')).toBe('true');
  await click([...settingsDialog()!.querySelectorAll<HTMLButtonElement>('nav[aria-label="设置分类"] button')].find(el => el.textContent?.includes('连接'))!);
  expect(settingsDialog()!.querySelector('[data-page="settings"] header h1')?.textContent).toBe('连接');
  await click(button('关闭设置', settingsDialog()!));
  expect(settingsDialog()).toBeNull();
  expect(columns()).toEqual(['projects', 'detail']);
});

// Regression: the channel portal stayed in the shared directory slot above the work queue.
it('shows only the active directory and reuses it on round trips between work and channels', async () => {
  function directory(column: string, label: string) {
    const entries = pane(column).querySelectorAll('[aria-label="工作队列"], [aria-label="频道目录"]');
    expect(entries).toHaveLength(1);
    expect(entries[0].getAttribute('aria-label')).toBe(label);
    expect(entries[0].closest('[hidden], [inert], [style*="display: none"]')).toBeNull();
    return entries[0];
  }

  await mount();
  const queue = directory('queue', '工作队列');
  await select('频道');
  const channels = directory('channel-directory', '频道目录');
  await select('工作');
  expect(directory('queue', '工作队列')).toBe(queue);
  await select('频道');
  expect(directory('channel-directory', '频道目录')).toBe(channels);
});

// Source: the channel directory stays beside an open thread and Ctrl+B folds only that directory (2026-12-12 decision).
it('keeps the channel directory beside an open thread and lets Ctrl+B fold only that directory', async () => {
  const { channel } = await api.channel.create({ name: 'reports', ownerBotId: 'owner' });
  const task = await api.ticket.create({ title: 'Export the report' });
  await api.channel.card.post({ channelId: channel.id, authorId: 'owner', authorKind: 'bot', card: {
    kind: 'ticket', ticketKey: task.key, title: task.title, project: null, status: 'todo', specSummary: { passed: 0, total: 0 },
  } });
  await mount('/channel');
  await wait(() => expect(location.search).toBe(`?id=${channel.id}`));
  expect(columns()).toEqual(['channel-directory', 'conversation']);
  const directory = pane('channel-directory').querySelector('nav')!;
  const dm = directory.querySelector<HTMLButtonElement>('section[aria-label="机器人"] button')!;
  await click(dm);
  expect(dm.getAttribute('aria-expanded')).toBe('false');
  await shortcut();
  expect(columns()).toEqual(['conversation']);
  await shortcut();
  expect(columns()).toEqual(['channel-directory', 'conversation']);
  await wait(() => expect(button('在 Thread 中回复')).toBeTruthy());
  await click(button('在 Thread 中回复'));
  expect(columns()).toEqual(['channel-directory', 'conversation', 'detail']);
  expect(location.search).toContain('&thread=');
  expect(pane('channel-directory').contains(directory)).toBe(true);
  // Ctrl+B folds the directory only; the conversation stays and the thread never goes fullscreen.
  await shortcut();
  expect(columns()).toEqual(['conversation', 'detail']);
  expect(getSidePanelState().fullscreen).toBe(false);
  await shortcut();
  expect(columns()).toEqual(['channel-directory', 'conversation', 'detail']);
  expect(getSidePanelState().fullscreen).toBe(false);
  // The user can still collapse the directory by hand and expand it again while the thread is open.
  await click(button('收起频道目录'));
  expect(columns()).toEqual(['conversation', 'detail']);
  await click(button('展开频道目录'));
  expect(columns()).toEqual(['channel-directory', 'conversation', 'detail']);
  // The thread fullscreen button remains the manual way to give the thread the whole canvas.
  await click(button('全屏展开'));
  expect(columns()).toEqual(['detail']);
  await click(button('还原宽度'));
  expect(columns()).toEqual(['channel-directory', 'conversation', 'detail']);
  await click(button('关闭详情'));
  expect(columns()).toEqual(['channel-directory', 'conversation']);
  expect(pane('channel-directory').contains(directory)).toBe(true);
  expect(dm.getAttribute('aria-expanded')).toBe('false');
  await click(pane('conversation').querySelector<HTMLButtonElement>('button[data-card-kind="ticket"], [data-card-kind="ticket"] button')!);
  expect(columns()).toEqual(['channel-directory', 'conversation', 'detail']);
  expect(location.search).toContain(`ticket=${task.key}`);
  await click(button('关闭详情'));
  expect(columns()).toEqual(['channel-directory', 'conversation']);
});

it('restores project and channel positions and closes detail and resets scroll on a repeated entry click', async () => {
  const { channel } = await api.channel.create({ name: 'reports', ownerBotId: 'owner' });
  const story = await api.ticket.create({ type: 'story', project: 'reports', title: 'Design report layout' });
  const bot: AgentBot = { id: 'designer', name: 'Designer', location: 'workspace', status: 'idle', primary: true, pinned: false,
    enabled: true, directory: 'bots/designer', queued: 0, tools: [] };
  cache.setQueryData(agentKeys.list, { bots: [bot] });
  await mount('/projects');
  await click(button('展开 reports 未分类'));
  const tree = pane('projects').querySelector('ul[aria-label="项目页面"]')!;
  const list = tree.closest<HTMLElement>('[data-page-scroller]')!;
  await click(button(`打开 ${story.key}`));
  list.scrollTop = 160;
  await select('频道');
  await wait(() => expect(location.search).toBe(`?id=${channel.id}`));
  await select('项目');
  expect(location.search).toBe(`?ticket=${story.key}`);
  expect(pane('projects').contains(tree)).toBe(true);
  expect(list.scrollTop).toBe(160);
  await select('项目');
  expect(detail()).toBeNull();
  expect(location.search).toBe('');
  expect(list.scrollTop).toBe(0);
  await select('频道');
  expect(location.search).toBe(`?id=${channel.id}`);
  await click(pane('channel-directory').querySelector<HTMLButtonElement>('section[aria-label="机器人"] [data-bot-row] button')!);
  expect(columns()).toEqual(['channel-directory', 'conversation']);
  expect(location.pathname + location.search).toBe('/dm?id=designer');
  expect(button('查看 Designer 的档案').closest('[data-column-header]')).not.toBeNull();
  await select('项目');
  await select('频道');
  expect(location.pathname + location.search).toBe('/dm?id=designer');
});
