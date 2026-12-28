// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://127.0.0.1:1/channel"}
// Preserve main channel scrollTop when returning from a Thread across desktop
// split/fullscreen, desktop narrow, and mobile compact full-screen switching.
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
import { navigate } from '../src/renderer/lib/navigation';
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
const wait = (check: () => void) => vi.waitFor(async () => { await act(async () => {}); check(); });
const columns = () => [...host.querySelectorAll('[data-shell-column]')].map(pane => pane.getAttribute('data-shell-column'));

function channelScroller() {
  return host.querySelector<HTMLElement>('[data-page="channel"] [data-page-scroller]')!;
}

function button(label: string, scope: ParentNode = host) {
  return scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
}

/**
 * Simulate real browser behavior where detaching a DOM subtree (`node.remove()`) or placing it
 * under a `[hidden]` ancestor resets `scrollTop` of scrollable descendants to `0`.
 */
function simulateBrowserScrollResetOnDetach(scroller: HTMLElement) {
  const originalRemove = Element.prototype.remove;
  const spy = vi.spyOn(Element.prototype, 'remove').mockImplementation(function (this: Element) {
    const containsScroller = this === scroller || this.contains(scroller);
    originalRemove.call(this);
    if (containsScroller) scroller.scrollTop = 0;
  });
  return () => spy.mockRestore();
}

function attachScrollGeometry(scroller: HTMLElement, { clientHeight = 500, rowHeight = 40 } = {}) {
  Object.defineProperty(scroller, 'clientHeight', { get: () => clientHeight, configurable: true });
  Object.defineProperty(scroller, 'scrollHeight', {
    get: () => scroller.querySelectorAll('[data-message-id]').length * rowHeight,
    configurable: true,
  });
}

async function seedLongChannel(name = 'scroll-history') {
  const { channel } = await api.channel.create({ name, ownerBotId: 'designer' });
  const messages = [];
  for (let i = 1; i <= 45; i++) {
    const { message } = await api.channel.message.post({
      channelId: channel.id,
      authorId: 'user',
      authorKind: 'user',
      text: `Channel message #${i}`,
    });
    messages.push(message);
  }
  const rootMessage = messages[25]!;
  await api.channel.thread.reply({
    channelId: channel.id,
    threadRootId: rootMessage.id,
    authorId: 'designer',
    authorKind: 'bot',
    text: 'Detailed thread discussion reply',
  });
  return { channel, messages, rootMessage };
}

async function mount(path = '/channel', layout: ShellLayout = 'regular') {
  restoreDetail();
  await navigate('channel');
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
  dir = await mkdtemp(join(tmpdir(), '.channel-thread-scroll-'));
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

describe('Channel scroll restoration after returning from a Thread', () => {
  it('restores middle and bottom scrollTop in narrow desktop mode after the main pane is parked and re-attached', async () => {
    const BrowserResizeObserver = ResizeObserver;
    vi.stubGlobal('ResizeObserver', class extends BrowserResizeObserver {
      constructor(private readonly report: ResizeObserverCallback) { super(report); }
      override observe(target: Element, options?: ResizeObserverOptions) {
        super.observe(target, options);
        if (target.getAttribute('data-slot') === 'resizable-panel-group') {
          this.report([{ target, contentRect: { width: 780, height: 700 } as DOMRectReadOnly } as ResizeObserverEntry], this);
        }
      }
    });

    const { channel } = await seedLongChannel();
    await mount('/channel', 'regular');
    await wait(() => expect(location.search).toBe(`?id=${channel.id}`));
    await wait(() => expect(channelScroller().querySelectorAll('[data-message-id]').length).toBe(45));

    const scroller = channelScroller();
    attachScrollGeometry(scroller);
    const restoreRemove = simulateBrowserScrollResetOnDetach(scroller);
    try {
      // 1. Middle scroll position -> enter Thread (parks main pane) -> click Back.
      await act(async () => {
        scroller.scrollTop = 720;
        scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
      const threadButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find(el => el.textContent?.includes('查看 Thread'))!;
      await click(threadButton);
      await wait(() => expect(columns()).toEqual(['detail']));
      // Real browsers reset scrollTop to 0 when the host is removed and parked in [hidden].
      expect(scroller.closest('[hidden]')).not.toBeNull();
      expect(scroller.scrollTop).toBe(0);

      await click(button('返回'));
      await wait(() => expect(columns()).toEqual(['channel-directory', 'conversation']));
      expect(channelScroller().scrollTop).toBe(720);

      // 2. Bottom scroll position -> enter Thread -> new message arrives -> click Back -> stays at bottom.
      await act(async () => {
        scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
        scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
      expect(scroller.scrollTop).toBe(1300);
      await click(threadButton);
      await wait(() => expect(columns()).toEqual(['detail']));
      expect(scroller.scrollTop).toBe(0);

      await api.channel.message.post({ channelId: channel.id, authorId: 'designer', authorKind: 'bot', text: 'Message while in thread' });
      await act(async () => { await cache.refetchQueries({ queryKey: ['workspace', generation, 'messages', channel.id] }); });

      await click(button('返回'));
      await wait(() => expect(columns()).toEqual(['channel-directory', 'conversation']));
      expect(channelScroller().scrollTop).toBe(46 * 40 - 500);
    } finally {
      restoreRemove();
    }
  });

  it('restores scrollTop in desktop wide mode across split sidebar, fullscreen expansion, and back, while keeping repeated nav click reset', async () => {
    const { channel } = await seedLongChannel();
    await mount('/channel', 'regular');
    await wait(() => expect(location.search).toBe(`?id=${channel.id}`));
    await wait(() => expect(channelScroller().querySelectorAll('[data-message-id]').length).toBe(45));

    const scroller = channelScroller();
    attachScrollGeometry(scroller);
    const restoreRemove = simulateBrowserScrollResetOnDetach(scroller);
    try {
      await act(async () => {
        scroller.scrollTop = 640;
        scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
      const threadButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find(el => el.textContent?.includes('查看 Thread'))!;
      await click(threadButton);
      expect(columns()).toEqual(['channel-directory', 'conversation', 'detail']);
      expect(scroller.scrollTop).toBe(640);

      // Scrolling the main channel while the split sidebar is open updates the preserved position.
      await act(async () => {
        scroller.scrollTop = 840;
        scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      });

      // Expand Thread to fullscreen (parks main channel and resets scrollTop to 0), then restore width.
      await click(button('全屏展开'));
      expect(columns()).toEqual(['detail']);
      expect(scroller.scrollTop).toBe(0);

      await click(button('还原宽度'));
      expect(columns()).toEqual(['channel-directory', 'conversation', 'detail']);
      expect(channelScroller().scrollTop).toBe(840);

      // Expand to fullscreen again and close detail completely.
      await click(button('全屏展开'));
      expect(columns()).toEqual(['detail']);
      expect(scroller.scrollTop).toBe(0);

      await click(button('关闭详情'));
      expect(columns()).toEqual(['channel-directory', 'conversation']);
      expect(channelScroller().scrollTop).toBe(840);

      // Repeated click on the active Channel rail button still intentionally closes detail and resets scroll to 0.
      await click(threadButton);
      await click(button('全屏展开'));
      expect(columns()).toEqual(['detail']);
      await click(button('频道', host.querySelector('[data-icon-rail]')!));
      expect(columns()).toEqual(['channel-directory', 'conversation']);
      expect(channelScroller().scrollTop).toBe(0);
    } finally {
      restoreRemove();
    }
  });

  it('restores scrollTop in compact mobile layout when returning from a fullscreen Thread via Back button or browser back', async () => {
    const { channel } = await seedLongChannel();
    await mount('/channel', 'compact');
    const channelRow = [...host.querySelectorAll<HTMLButtonElement>('section[aria-label="频道"] button')]
      .find(btn => btn.textContent?.includes(channel.name))!;
    await click(channelRow);
    await wait(() => expect(channelScroller().querySelectorAll('[data-message-id]').length).toBe(45));

    const scroller = channelScroller();
    attachScrollGeometry(scroller);
    await act(async () => {
      scroller.scrollTop = 580;
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });

    // 1. Open Thread and return via the MobileTopBar Back button.
    const threadButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find(el => el.textContent?.includes('查看 Thread'))!;
    await click(threadButton);
    await wait(() => expect(host.querySelector('.mobile-stack-layer')).not.toBeNull());
    expect(scroller.closest('[inert]')).not.toBeNull();
    // Simulate WebKit/mobile viewport resetting or clamping the inert background scroller to 0.
    scroller.scrollTop = 0;

    await click(button('返回', host.querySelector('.mobile-stack-layer')!));
    await wait(() => expect(scroller.closest('[inert]')).toBeNull());
    expect(channelScroller().scrollTop).toBe(580);

    // 2. Open Thread again and return via system edge-swipe / history.back().
    await click(threadButton);
    await wait(() => expect(scroller.closest('[inert]')).not.toBeNull());
    scroller.scrollTop = 0;

    await back();
    await wait(() => expect(scroller.closest('[inert]')).toBeNull());
    expect(channelScroller().scrollTop).toBe(580);
  });
});
