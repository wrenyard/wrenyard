// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://127.0.0.1:1/work"}
// Regression suite for mobile primary tab history replacement and left-edge swipe guard.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ChannelStore,
  PiRuntimeService,
  RpcRouter,
  TicketRouterService,
  fixedBudget,
  normalizeWrenyardServiceConfig,
  registerChannelHandlers,
  registerTicketHandlers,
} from '../../../tests/spec/_web-daemon';
import { AppShell } from '../src/renderer/app/AppShell';
import { workspaceChannelsKey } from '../src/renderer/lib/channel-read';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { restoreDetail } from '../src/renderer/lib/side-panel';
import { ticketSummaryKey } from '../src/renderer/lib/ticket-queries';
import { agentKeys } from '../src/renderer/pages/agents/queries';
import type { AgentBot } from '../src/shell-contract';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';

let rpc: RpcRouter;
vi.mock('../src/renderer/lib/web-transport', async original => ({
  ...await original<typeof import('../src/renderer/lib/web-transport')>(),
  webRpc: (method: string, params?: object) => rpc.invoke(method, params ?? {}),
}));
vi.mock('../src/renderer/lib/node-transport', async original => {
  const actual = await original<typeof import('../src/renderer/lib/node-transport')>();
  return {
    ...actual,
    transport: {
      ...actual.transport,
      events: () => () => {},
      refresh: async () => [],
      workspaceGeneration: () => 1,
      workspaceStatus: async () => ({ path: '/tmp/workspace', generation: 1 }),
    },
  };
});

const api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
const generation = 1;
let host: HTMLDivElement;
let root: Root;
let cache: QueryClient;
let service: TicketRouterService;
let dir: string;

const click = (element: HTMLElement) => act(async () => { element.click(); });
const back = () => act(async () => { history.back(); });

function tabButton(label: '工作' | '项目' | '频道') {
  const nav = host.querySelector<HTMLElement>('nav[aria-label="主导航"]')!;
  return [...nav.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.includes(label))!;
}

async function dispatchTouch(
  target: EventTarget,
  type: 'touchstart' | 'touchmove' | 'touchend',
  touches: Array<{ clientX: number; clientY: number; identifier?: number }>,
) {
  const event = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  const list = touches.map((touch, index) => ({
    identifier: touch.identifier ?? index,
    clientX: touch.clientX,
    clientY: touch.clientY,
    target,
  }));
  Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : list });
  Object.defineProperty(event, 'changedTouches', { value: list });
  await act(async () => { target.dispatchEvent(event); });
  return event;
}

async function mount(path = '/work', layout: ShellLayout = 'compact') {
  restoreDetail();
  history.replaceState(null, '', path);
  await act(async () => {
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    cache.setQueryData(ticketSummaryKey(generation), await api.ticket.summaries());
    cache.setQueryData(workspaceChannelsKey(generation), await api.channel.list({ includeDecisions: true }));
    cache.setQueryData(['workspace', generation, 'intent-tree', { includeArchived: false }], await api.ticket.tree({ includeArchived: false }));
    root.render(
      <QueryClientProvider client={cache}>
        <LayoutProvider value={layout}>
          <AppShell />
        </LayoutProvider>
      </QueryClientProvider>,
    );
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
  dir = await mkdtemp(join(tmpdir(), '.mobile-tab-nav-'));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig: config });
  service = new TicketRouterService(dir, config, await fixedBudget(), runtime);
  rpc = new RpcRouter();
  registerTicketHandlers(rpc, service, runtime, config);
  registerChannelHandlers(rpc, new ChannelStore({ stateRoot: dir, workspaceRoot: dir }));
  cache.setQueryData(['shell', 'settings'], { service: { workspace: { generation } } });
  cache.setQueryData(['ticket-activity', generation], { items: [] });
  const bot: AgentBot = {
    id: 'designer',
    name: 'Designer',
    location: 'workspace',
    status: 'idle',
    primary: true,
    pinned: false,
    enabled: true,
    directory: 'bots/designer',
    queued: 0,
    tools: [],
  };
  cache.setQueryData(agentKeys.list, { bots: [bot] });
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  cache.clear();
  restoreDetail();
  delete document.documentElement.dataset.mobilePrimaryRoot;
  await service.stop();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  notifyManager.setScheduler(defaultScheduler);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('mobile primary tab navigation and edge-swipe guard', () => {
  it('replaces history entries when switching bottom tabs without increasing history length', async () => {
    await mount('/work', 'compact');
    const pushSpy = vi.spyOn(history, 'pushState');
    const replaceSpy = vi.spyOn(history, 'replaceState');
    const initialLength = history.length;

    await click(tabButton('项目'));
    expect(location.pathname).toBe('/projects');
    expect(history.length).toBe(initialLength);
    expect(pushSpy).not.toHaveBeenCalled();
    expect(replaceSpy).toHaveBeenCalledTimes(1);

    await click(tabButton('频道'));
    expect(location.pathname).toBe('/channel');
    expect(history.length).toBe(initialLength);
    expect(pushSpy).not.toHaveBeenCalled();
    expect(replaceSpy).toHaveBeenCalledTimes(2);

    await click(tabButton('工作'));
    expect(location.pathname).toBe('/work');
    expect(history.length).toBe(initialLength);
    expect(pushSpy).not.toHaveBeenCalled();
    expect(replaceSpy).toHaveBeenCalledTimes(3);

    expect(document.documentElement.dataset.mobilePrimaryRoot).toBe('true');
    const shell = host.querySelector<HTMLElement>('[data-mobile-primary-root="true"]');
    expect(shell).not.toBeNull();
    expect(shell!.classList.contains('overscroll-x-none')).toBe(true);
  });

  it('intercepts left-edge touchstart and horizontal swipe on primary root without blocking normal touches or edge taps', async () => {
    await mount('/work', 'compact');
    const content = host.querySelector<HTMLElement>('[data-mobile-primary-root="true"]')!;

    const leftEdgeStart = await dispatchTouch(content, 'touchstart', [{ clientX: 12, clientY: 220 }]);
    expect(leftEdgeStart.defaultPrevented).toBe(true);
    const leftEdgeMove = await dispatchTouch(content, 'touchmove', [{ clientX: 90, clientY: 224 }]);
    expect(leftEdgeMove.defaultPrevented).toBe(true);
    await dispatchTouch(content, 'touchend', [{ clientX: 90, clientY: 224 }]);

    const boundaryStart = await dispatchTouch(content, 'touchstart', [{ clientX: 24, clientY: 220 }]);
    expect(boundaryStart.defaultPrevented).toBe(true);
    await dispatchTouch(content, 'touchend', [{ clientX: 24, clientY: 220 }]);

    const centerStart = await dispatchTouch(content, 'touchstart', [{ clientX: 40, clientY: 220 }]);
    expect(centerStart.defaultPrevented).toBe(false);
    const centerMove = await dispatchTouch(content, 'touchmove', [{ clientX: 42, clientY: 120 }]);
    expect(centerMove.defaultPrevented).toBe(false);
    await dispatchTouch(content, 'touchend', [{ clientX: 42, clientY: 120 }]);

    const multiTouchStart = await dispatchTouch(content, 'touchstart', [
      { clientX: 10, clientY: 200, identifier: 0 },
      { clientX: 180, clientY: 240, identifier: 1 },
    ]);
    expect(multiTouchStart.defaultPrevented).toBe(false);

    // An unmoved tap on the top-left Settings button still activates it even inside clientX <= 24px.
    const settingsButton = host.querySelector<HTMLButtonElement>('button[aria-label="设置"]')!;
    const tapStart = await dispatchTouch(settingsButton, 'touchstart', [{ clientX: 20, clientY: 22 }]);
    expect(tapStart.defaultPrevented).toBe(true);
    await dispatchTouch(settingsButton, 'touchend', [{ clientX: 20, clientY: 22 }]);
    expect(location.pathname).toBe('/settings');
    expect(document.documentElement.dataset.mobilePrimaryRoot).toBeUndefined();
  });

  it('keeps pushState, popstate back navigation and unblocked edge touches for secondary views', async () => {
    const task = await api.ticket.create({ title: 'Review mobile back swipe' });
    const story = await api.ticket.create({ type: 'story', title: 'Plan mobile navigation' });
    const { channel } = await api.channel.create({ name: 'mobile-team', ownerBotId: 'designer' });
    await mount('/work', 'compact');
    const pushSpy = vi.spyOn(history, 'pushState');
    const startLength = history.length;

    // 1. Ticket detail from Work primary root.
    const ticketRow = [...host.querySelectorAll<HTMLButtonElement>('ul[aria-label="排队中"] button')].find(btn =>
      btn.textContent?.includes(task.title),
    )!;
    await click(ticketRow);
    expect(location.search).toContain(`ticket=${task.key}`);
    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(history.length).toBe(startLength + 1);
    expect(document.documentElement.dataset.mobilePrimaryRoot).toBeUndefined();
    expect((await dispatchTouch(window, 'touchstart', [{ clientX: 10, clientY: 200 }])).defaultPrevented).toBe(false);

    await back();
    expect(location.pathname).toBe('/work');
    expect(location.search).toBe('');
    expect(document.documentElement.dataset.mobilePrimaryRoot).toBe('true');
    expect((await dispatchTouch(window, 'touchstart', [{ clientX: 10, clientY: 200 }])).defaultPrevented).toBe(true);

    // 2. Switch to Projects primary root (replaceState), open Story detail (pushState), and return.
    await click(tabButton('项目'));
    expect(location.pathname).toBe('/projects');
    expect(pushSpy).toHaveBeenCalledTimes(1);
    const noEpicToggle = host.querySelector<HTMLButtonElement>('button[aria-label="展开 无项目 未分类"]');
    await click(noEpicToggle!);
    const storyOpener = host.querySelector<HTMLButtonElement>(`[data-intent-row] button[title="${story.title}"]`)!;
    await click(storyOpener);
    expect(location.search).toContain(`ticket=${story.key}`);
    expect(pushSpy).toHaveBeenCalledTimes(2);
    expect(document.documentElement.dataset.mobilePrimaryRoot).toBeUndefined();
    expect((await dispatchTouch(window, 'touchstart', [{ clientX: 10, clientY: 200 }])).defaultPrevented).toBe(false);

    await back();
    expect(location.pathname).toBe('/projects');
    expect(location.search).toBe('');
    expect(document.documentElement.dataset.mobilePrimaryRoot).toBe('true');

    // 3. Switch to Channels primary root (replaceState), then open Channel conversation (pushState).
    await click(tabButton('频道'));
    expect(location.pathname).toBe('/channel');
    expect(pushSpy).toHaveBeenCalledTimes(2);
    const channelRow = [...host.querySelectorAll<HTMLButtonElement>('section[aria-label="频道"] button')].find(btn =>
      btn.textContent?.includes(channel.name),
    )!;
    await click(channelRow);
    expect(location.pathname).toBe('/channel');
    expect(location.search).toBe(`?id=${channel.id}`);
    expect(pushSpy).toHaveBeenCalledTimes(3);
    expect(document.documentElement.dataset.mobilePrimaryRoot).toBeUndefined();
    expect((await dispatchTouch(window, 'touchstart', [{ clientX: 10, clientY: 200 }])).defaultPrevented).toBe(false);

    await back();
    expect(location.pathname).toBe('/channel');
    expect(location.search).toBe('');
    expect(host.querySelector('section[aria-label="频道"]')).not.toBeNull();
    expect(document.documentElement.dataset.mobilePrimaryRoot).toBe('true');
    expect((await dispatchTouch(window, 'touchstart', [{ clientX: 10, clientY: 200 }])).defaultPrevented).toBe(true);

    // 4. Open DM conversation from Channels directory (pushState), then return via popstate.
    const dmRow = [...host.querySelectorAll<HTMLButtonElement>('section[aria-label="机器人"] [data-bot-row] button')].find(btn =>
      btn.textContent?.includes('Designer'),
    )!;
    await click(dmRow);
    expect(location.pathname).toBe('/dm');
    expect(location.search).toBe('?id=designer');
    expect(pushSpy).toHaveBeenCalledTimes(4);
    expect(document.documentElement.dataset.mobilePrimaryRoot).toBeUndefined();
    expect((await dispatchTouch(window, 'touchstart', [{ clientX: 10, clientY: 200 }])).defaultPrevented).toBe(false);

    await back();
    expect(location.pathname).toBe('/channel');
    expect(document.documentElement.dataset.mobilePrimaryRoot).toBe('true');

    // 5. Open Settings root and a Settings category (pushState), then return step-by-step via popstate.
    await click(host.querySelector<HTMLButtonElement>('button[aria-label="设置"]')!);
    expect(location.pathname).toBe('/settings');
    expect(pushSpy).toHaveBeenCalledTimes(5);
    expect(document.documentElement.dataset.mobilePrimaryRoot).toBeUndefined();
    expect((await dispatchTouch(window, 'touchstart', [{ clientX: 10, clientY: 200 }])).defaultPrevented).toBe(false);

    const categories = [...host.querySelectorAll<HTMLButtonElement>('nav[aria-label="设置分类"] button')];
    expect(categories.slice(0, 2).map(btn => btn.textContent)).toEqual(['通用', '通知']);
    await click(categories[1]!);
    expect(pushSpy).toHaveBeenCalledTimes(6);
    expect(document.documentElement.dataset.mobilePrimaryRoot).toBeUndefined();
    expect((await dispatchTouch(window, 'touchstart', [{ clientX: 10, clientY: 200 }])).defaultPrevented).toBe(false);

    await back();
    expect(location.pathname).toBe('/settings');
    expect(host.querySelector('nav[aria-label="设置分类"]')).not.toBeNull();
    expect(document.documentElement.dataset.mobilePrimaryRoot).toBeUndefined();
    expect((await dispatchTouch(window, 'touchstart', [{ clientX: 10, clientY: 200 }])).defaultPrevented).toBe(false);

    await back();
    expect(location.pathname).toBe('/channel');
    expect(document.documentElement.dataset.mobilePrimaryRoot).toBe('true');
    expect((await dispatchTouch(window, 'touchstart', [{ clientX: 10, clientY: 200 }])).defaultPrevented).toBe(true);

    // 6. Open Activity notification overlay (pushState), then return via popstate.
    await click(host.querySelector<HTMLButtonElement>('button[aria-label="动态"]')!);
    expect(host.querySelector('section[aria-label="动态"]')).not.toBeNull();
    expect(pushSpy).toHaveBeenCalledTimes(7);
    expect(document.documentElement.dataset.mobilePrimaryRoot).toBeUndefined();
    expect((await dispatchTouch(window, 'touchstart', [{ clientX: 10, clientY: 200 }])).defaultPrevented).toBe(false);

    await back();
    expect(host.querySelector('section[aria-label="动态"]')).toBeNull();
    expect(document.documentElement.dataset.mobilePrimaryRoot).toBe('true');
    expect((await dispatchTouch(window, 'touchstart', [{ clientX: 10, clientY: 200 }])).defaultPrevented).toBe(true);
  });

  it('leaves desktop primary entry history pushState and touch behavior unchanged', async () => {
    await mount('/work', 'regular');
    const pushSpy = vi.spyOn(history, 'pushState');
    const initialLength = history.length;

    const projectsRailButton = host.querySelector<HTMLButtonElement>('[data-icon-rail] button[aria-label="项目"]')!;
    await click(projectsRailButton);
    expect(location.pathname).toBe('/projects');
    expect(pushSpy).toHaveBeenCalled();
    expect(history.length).toBe(initialLength + 1);
    expect(document.documentElement.dataset.mobilePrimaryRoot).toBeUndefined();
    expect((await dispatchTouch(window, 'touchstart', [{ clientX: 10, clientY: 200 }])).defaultPrevented).toBe(false);
  });
});
