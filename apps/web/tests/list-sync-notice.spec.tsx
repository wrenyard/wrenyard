// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://127.0.0.1:1/work"}
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelRecord } from '@wrenyard/protocol/channel';
import { AppShell } from '../src/renderer/app/AppShell';
import { workspaceChannelsKey } from '../src/renderer/lib/channel-read';
import { shell } from '../src/renderer/lib/desktop';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { navigate } from '../src/renderer/lib/navigation';
import { transport } from '../src/renderer/lib/node-transport';
import { closeSettingsModal } from '../src/renderer/lib/settings-modal';
import { restoreDetail } from '../src/renderer/lib/side-panel';
import { ticketSummaryKey } from '../src/renderer/lib/ticket-queries';
import { agentKeys } from '../src/renderer/pages/agents/queries';

vi.hoisted(() => vi.stubGlobal('fetch', async () => new Response(null, { status: 503 })));

vi.mock('../src/renderer/lib/web-transport', async original => ({
  ...await original<typeof import('../src/renderer/lib/web-transport')>(),
  webRpc: async (method: string) => {
    if (method === 'project.catalog') return [];
    if (method === 'ticket.summaries') return [];
    if (method === 'ticket.tree') return { roots: [] };
    if (method === 'ticket.activity') return { items: [] };
    if (method === 'channel.list') return { channels: [], decisions: [], unreadChannelIds: [] };
    if (method === 'channel.message.list') return { messages: [], threads: [] };
    if (method === 'agent.list' || method === 'agent.permissions.list') return { bots: [] };
    if (method === 'connector.list') return { connectors: [] };
    if (method === 'router.status') return { active: 0, queued: 0 };
    if (method === 'config.models.get') return { slots: {}, effective: {}, piReady: false, piStatus: 'no_auth', availableModels: [] };
    return {};
  },
}));

describe('AppShell list layout', () => {
  const generation = 1;
  const general: ChannelRecord = { id: 'general', name: 'General', ownerBotId: 'bot', memberBotIds: [], createdAt: '' };
  let cache: QueryClient;
  let host: HTMLDivElement;
  let root: Root;

  async function mount(layout: ShellLayout = 'regular') {
    history.replaceState(null, '', '/work');
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
      root.render(<QueryClientProvider client={cache}><LayoutProvider value={layout}><AppShell /></LayoutProvider></QueryClientProvider>);
    });
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
    notifyManager.setScheduler(queueMicrotask);
    localStorage.clear();
    sessionStorage.clear();
    cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    cache.setQueryData(['shell', 'settings'], { service: { workspace: { generation } } });
    cache.setQueryData(ticketSummaryKey(generation), []);
    cache.setQueryData(workspaceChannelsKey(generation), { channels: [general], decisions: [], unreadChannelIds: [] });
    cache.setQueryData(['workspace', generation, 'intent-tree', { includeArchived: false }], { roots: [] });
    cache.setQueryData(['workspace', generation, 'messages', general.id], { messages: [], threads: [] });
    cache.setQueryData(agentKeys.list, { bots: [] });
    cache.setQueryData(['ticket-activity', generation], { items: [] });
    cache.setQueryData(['workspace', generation, 'router'], { active: 0, queued: 0 });
    cache.setQueryData(['config', 'models'], { slots: {}, effective: {}, piReady: false, piStatus: 'no_auth', availableModels: [] });
    vi.spyOn(transport, 'settled').mockReturnValue(true);
    vi.spyOn(transport, 'nodes').mockReturnValue([{ name: 'Worker-A', online: false, isSelf: false }]);
    const offline = [{ device: 'Worker-A', offline: true, at: Date.now() }];
    cache.setQueryData(['workspace', generation, 'list-notices', 'ticket-summaries'], offline);
    cache.setQueryData(['workspace', generation, 'list-notices', 'channels'], offline);
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    host.remove();
    closeSettingsModal();
    restoreDetail();
    cache.clear();
    notifyManager.setScheduler(defaultScheduler);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // An offline device must not push list content below a sync banner.
  it('keeps the first work group, projects and channel unobstructed while a device is offline', async () => {
    cache.setQueryData(ticketSummaryKey(generation), [{ key: 'DEMO-1', title: 'Export totals', type: 'task', status: 'todo',
      project: 'demo', env: 'Worker-A', labels: [], priority: 'medium', activeSessions: 0, updated_at: new Date().toISOString() }]);
    await mount();
    expect(host.querySelector('[aria-label="节点状态"]')?.getAttribute('aria-description')).toContain('离线');
    const queue = host.querySelector('[aria-label="工作队列"]')!;
    expect(queue.firstElementChild?.querySelector('h2')?.textContent).toContain('排队中');
    expect(queue.querySelector('li')?.textContent).toContain('Worker-A 离线 · 上次同步');
    expect(queue.querySelector('[role="status"]')).toBeNull();

    await act(() => navigate('projects'));
    const projects = host.querySelector('[data-page="projects"]')!;
    expect(projects.querySelector('[aria-label="项目页面"]')).not.toBeNull();
    expect(projects.textContent).not.toMatch(/设备离线|上次同步/);

    await act(() => navigate('channel', { id: general.id, generation: String(generation) }));
    const channel = host.querySelector('[data-page="channel"]')!;
    expect(channel.textContent).toContain(general.name);
    expect(channel.textContent).not.toMatch(/设备离线|上次同步/);
  });

  it('keeps project title and count subtitle on the left and three equal-width action buttons on the right while loading', async () => {
    cache.removeQueries({ queryKey: ['workspace', generation, 'intent-tree'] });
    const pending = Promise.withResolvers<never>();
    vi.spyOn(shell.ticket, 'tree').mockReturnValueOnce(pending.promise);
    await mount();
    await act(() => navigate('projects'));
    const projects = host.querySelector('[data-page="projects"]')!;
    expect(projects.querySelector('[role="status"]')?.textContent).toBe('正在加载项目页面…');
    const header = projects.querySelector('[data-column-header]')!;
    const left = header.querySelector('header')!;
    expect(Array.from(left.querySelectorAll('h1, [data-project-count]'), el => el.textContent)).toEqual(['项目', '0 张单据']);
    expect(left.querySelector('button')).toBeNull();
    const toolbar = header.querySelector('[data-project-toolbar]')!;
    expect([...toolbar.classList]).toEqual(expect.arrayContaining(['grid', 'grid-cols-3']));
    expect(Array.from(toolbar.querySelectorAll('button'), el => el.getAttribute('aria-label') ?? el.textContent))
      .toEqual(['显示全部', '全部展开', '新建单据']);
  });

  it('shows loading and read errors as the only queue content when no work is available', async () => {
    cache.removeQueries({ queryKey: ticketSummaryKey(generation), exact: true });
    const pending = Promise.withResolvers<never>();
    vi.spyOn(shell.ticket, 'summaries').mockReturnValueOnce(pending.promise);
    await mount('compact');
    const queue = host.querySelector('[aria-label="工作队列"]')!;
    expect(queue.textContent).toBe('正在读取工作队列…');
    await act(async () => pending.reject(new Error('Device unavailable')));
    expect(queue.textContent).toBe('读取单据失败 · Device unavailable');
  });

  it.each(['regular', 'compact'] as const)('tracks onboarding on both empty pages in %s layout', async layout => {
    cache.setQueryData(['shell', 'settings'], { service: { workspace: { generation, status: 'missing' } } });
    cache.setQueryData(['workspace', generation, 'project-catalog'], []);
    const availableModels = [{ id: 'example/model', displayName: 'Example' }];
    cache.setQueryData(['config', 'models'], { slots: {}, effective: {}, piReady: false, piStatus: 'probe_failed', availableModels });
    const checklist = () => host.querySelector('[aria-label="首次使用"]')!;
    await mount(layout);
    expect(checklist().textContent).toContain('已完成 0 / 3');
    expect([...checklist().querySelectorAll('button')].map(item => item.textContent)).toEqual([
      '1选择或初始化工作区待完成', '2连接本机 Pi 模型待完成',
    ]);
    const projectStep = checklist().querySelector('li:last-child')!;
    expect(projectStep.textContent).toContain('3添加第一个 Git 项目待完成');
    expect(projectStep.textContent).toContain('目标设备的 Git 仓库目录');
    expect(projectStep.querySelector('code')?.textContent).toBe('wrenyard project add');
    await act(async () => {
      cache.setQueryData(['shell', 'settings'], { service: { workspace: { generation, status: 'configured' } } });
      await navigate('projects');
    });
    const projects = host.querySelector('[data-page="projects"]')!;
    expect(projects.textContent).toContain('已完成 1 / 3');
    expect(projects.textContent).toContain('wrenyard project add');
    expect(projects.textContent).not.toContain('添加项目');
    await act(async () => { cache.setQueryData(['workspace', generation, 'project-catalog'], [{ name: 'demo' }]); });
    expect(projects.textContent).toContain('已完成 2 / 3');
    expect(projects.textContent).not.toContain('wrenyard project add');
    expect(projects.querySelector('[aria-label="折叠 demo 项目"]')).toBeNull();
    expect(projects.textContent).toContain('连接本机 Pi 模型待完成');
    await act(async () => { cache.setQueryData(['config', 'models'], { slots: {}, effective: {}, piReady: true, piStatus: 'ready', availableModels }); });
    expect(projects.querySelector('[aria-label="首次使用"]')).toBeNull();
    const create = [...projects.querySelectorAll('button')].find(el => el.textContent === '创建你的第一张任务单')!;
    await act(async () => create.click());
    expect(document.querySelector<HTMLSelectElement>('[role="dialog"] select')?.value).toBe('task');
    expect(document.querySelector<HTMLInputElement>('[role="dialog"] [name="project"]')?.value).toBe('demo');
  });

  it('opens model settings from the second onboarding step', async () => {
    cache.setQueryData(['shell', 'settings'], { service: { workspace: { generation, status: 'configured' } } });
    await mount();
    const button = host.querySelector<HTMLButtonElement>('[aria-label="首次使用"] li:nth-child(2) button')!;
    await act(async () => button.click());
    expect(document.querySelector('[data-settings-dialog] [data-page="settings"] header h1')?.textContent).toBe('模型');
  });

  it('preserves the compact empty state while a device is offline', async () => {
    await mount('compact');
    expect(host.querySelector('[aria-label="工作队列"]')?.textContent).toBe('现在没有需要处理的任务');
  });
});
