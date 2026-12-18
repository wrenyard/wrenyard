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
    if (method === 'agent.list') return { bots: [] };
    if (method === 'router.status') return { active: 0, queued: 0 };
    if (method === 'config.models.get') return { effective: {} };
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
    cache.setQueryData(['config', 'models'], { effective: {} });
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
    restoreDetail();
    cache.clear();
    notifyManager.setScheduler(defaultScheduler);
    vi.useRealTimers();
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

  it('keeps project tools next to the title and only creation on the right while loading', async () => {
    cache.removeQueries({ queryKey: ['workspace', generation, 'intent-tree'] });
    const pending = Promise.withResolvers<never>();
    vi.spyOn(shell.ticket, 'tree').mockReturnValueOnce(pending.promise);
    await mount();
    await act(() => navigate('projects'));
    const projects = host.querySelector('[data-page="projects"]')!;
    expect(projects.querySelector('[role="status"]')?.textContent).toBe('正在加载项目页面…');
    const header = projects.querySelector('[data-column-header]')!;
    expect(Array.from(header.querySelectorAll('h1, button, .tabular-nums'), el => el.getAttribute('aria-label') ?? el.textContent))
      .toEqual(['项目', '添加项目', '显示已归档', '全部展开', '0 张单据', '新建单据']);
    const right = header.querySelector('.ml-auto')!;
    expect(right.children).toHaveLength(1);
    expect(right.firstElementChild?.getAttribute('aria-label')).toBe('新建单据');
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
    const checklist = () => host.querySelector('[aria-label="首次使用"]')!;
    await mount(layout);
    expect(checklist().textContent).toContain('已完成 0 / 3');
    expect([...checklist().querySelectorAll('li')].map(item => item.textContent)).toEqual([
      '1选择或初始化工作区待完成', '2连接模型端点待完成', '3添加第一个 Git 项目待完成',
    ]);
    await act(async () => {
      cache.setQueryData(['shell', 'settings'], { service: { workspace: { generation, status: 'configured' } } });
      await navigate('projects');
    });
    const projects = host.querySelector('[data-page="projects"]')!;
    expect(projects.textContent).toContain('已完成 1 / 3');
    await act(async () => { cache.setQueryData(['workspace', generation, 'project-catalog'], [{ name: 'demo' }]); });
    expect(projects.textContent).toContain('已完成 2 / 3');
    expect(projects.textContent).toContain('连接模型端点待完成');
    await act(async () => { cache.setQueryData(['config', 'models'], { effective: {}, endpointConfigured: true }); });
    expect(projects.querySelector('[aria-label="首次使用"]')).toBeNull();
    const create = [...projects.querySelectorAll('button')].find(el => el.textContent === '创建你的第一张任务单')!;
    await act(async () => create.click());
    expect(document.querySelector<HTMLSelectElement>('[role="dialog"] select')?.value).toBe('task');
    expect(document.querySelector<HTMLInputElement>('[role="dialog"] [name="project"]')?.value).toBe('demo');
  });

  it('previews only the latest path and shows a confirmed project in the tree before it has tickets', async () => {
    vi.useFakeTimers();
    cache.setQueryData(['shell', 'settings'], { service: { workspace: { generation, status: 'configured' } } });
    cache.setQueryData(['config', 'models'], { effective: {}, endpointConfigured: true });
    const draft = { checkout_path: '/repo', project: 'repo', default_branch: 'trunk', ci: ['pnpm run ci', 'cargo test'] };
    const first = Promise.withResolvers<typeof draft>();
    const probe = vi.spyOn(shell.project, 'probe').mockRejectedValueOnce(Object.assign(new Error(), { code: 'invalid_checkout' }))
      .mockReturnValueOnce(first.promise).mockResolvedValueOnce(draft);
    const add = vi.spyOn(shell.project, 'add').mockResolvedValue({ project: 'sample', path: '/repo', registered: true, file: 'projects/sample/sample.wyproj' });
    vi.spyOn(shell.project, 'catalog').mockImplementation(async () => add.mock.calls.length ? [{ name: 'sample' }] : []);
    await mount();
    await act(() => navigate('projects'));
    const button = (label: string) => [...document.querySelectorAll('button')].find(el => el.textContent === label)!;
    await act(async () => button('添加项目').click());
    const fields = () => [...document.querySelectorAll<HTMLInputElement>('[role="dialog"] input')];
    async function input(index: number, value: string) {
      await act(async () => {
        const field = fields()[index];
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    await input(0, '../repo');
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain('绝对路径');
    expect(button('确认添加').disabled).toBe(true);
    await input(0, '/old');
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    await input(0, '/repo');
    expect(button('确认添加').disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    await act(async () => first.resolve({ ...draft, project: 'stale' }));
    expect(probe).toHaveBeenLastCalledWith({ checkout_path: '/repo' });
    expect(fields().map(field => field.value)).toEqual(['/repo', 'repo', 'trunk']);
    expect(document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')?.value).toBe('pnpm run ci\ncargo test');
    await input(1, 'sample');
    await act(async () => button('确认添加').click());
    expect(add).toHaveBeenCalledWith({ ...draft, project: 'sample' });
    expect(host.querySelector('[aria-label="折叠 sample 项目"]')).not.toBeNull();
    expect(host.querySelector('[data-page="projects"]')?.textContent).toContain('创建你的第一张任务单');
  });

  it('preserves the compact empty state while a device is offline', async () => {
    await mount('compact');
    expect(host.querySelector('[aria-label="工作队列"]')?.textContent).toBe('现在没有需要处理的任务');
  });
});
