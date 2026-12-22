// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://127.0.0.1:1/projects"}
// Source: desktop centered settings modal (user decision 2026-12-12).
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
import { executeCommand } from '../src/renderer/lib/commands';
import { shell } from '../src/renderer/lib/desktop';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { navigate } from '../src/renderer/lib/navigation';
import { closeSettingsModal } from '../src/renderer/lib/settings-modal';
import { getSidePanelState, restoreDetail } from '../src/renderer/lib/side-panel';
import { closeTicketQuickJump } from '../src/renderer/lib/ticket-quick-jump';
import { ticketSummaryKey } from '../src/renderer/lib/ticket-queries';
import { agentKeys } from '../src/renderer/pages/agents/queries';
import type { AgentBot } from '../src/shell-contract';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';

let rpc: RpcRouter;
const modelSettingsSnapshot = {
  slots: {},
  effective: {},
  availableModels: [],
};
const botPermissionsSnapshot = {
  bots: [
    {
      bot: {
        id: 'helper',
        name: 'Helper',
        location: 'workspace',
        status: 'idle',
        primary: true,
        enabled: true,
        directory: 'bots/helper',
        queued: 0,
        tools: [],
      },
      permissions: ['ticket'],
    },
    {
      bot: {
        id: 'designer',
        name: 'Designer',
        location: 'workspace',
        status: 'idle',
        primary: false,
        enabled: true,
        directory: 'bots/designer',
        queued: 0,
        tools: [],
      },
      permissions: ['ticket', 'docs'],
    },
  ],
};

vi.mock('../src/renderer/lib/web-transport', async original => ({
  ...await original<typeof import('../src/renderer/lib/web-transport')>(),
  webRpc: async (method: string, params?: object) => {
    if (method === 'config.models.get') return modelSettingsSnapshot;
    if (method === 'agent.permissions.list') return botPermissionsSnapshot;
    if (method === 'agent.get') {
      const id = (params as { id?: string } | undefined)?.id ?? 'helper';
      const found = botPermissionsSnapshot.bots.find(entry => entry.bot.id === id) ?? botPermissionsSnapshot.bots[0];
      return { bot: found.bot, config: '{}', identity: '' };
    }
    if (method === 'agent.memory.list') return { files: [] };
    if (method === 'agent.events') return { events: [], activeRuns: [] };
    return rpc.invoke(method, params ?? {});
  },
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

const settingsDialog = () => document.querySelector<HTMLElement>('[data-settings-dialog][data-open]');
const settingsOverlay = () => document.querySelector<HTMLElement>('[data-slot="dialog-overlay"][data-open]');
const popover = () => document.querySelector<HTMLElement>('[data-slot="popover-content"]');
const dialogHeading = () => settingsDialog()?.querySelector<HTMLElement>('[data-page="settings"] header h1')?.textContent;
const click = (element: HTMLElement) => act(async () => { element.click(); });
const wait = (check: () => void) => vi.waitFor(async () => {
  await act(async () => {});
  check();
});

async function mount(path = '/projects', layout: ShellLayout = 'regular') {
  restoreDetail();
  closeSettingsModal();
  closeTicketQuickJump();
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

async function searchSettings(input: HTMLInputElement, term: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, term);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function pressEscape(target: EventTarget = document.activeElement ?? document) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
}

async function clickBackdrop() {
  const overlay = settingsOverlay()!;
  await act(async () => {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      overlay.dispatchEvent(new PointerEvent(type, { pointerType: 'mouse', bubbles: true, composed: true }));
    }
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
  dir = await mkdtemp(join(tmpdir(), '.settings-modal-'));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig: config });
  service = new TicketRouterService(dir, config, await fixedBudget(), runtime);
  rpc = new RpcRouter();
  registerTicketHandlers(rpc, service, runtime, config);
  registerChannelHandlers(rpc, new ChannelStore({ stateRoot: dir, workspaceRoot: dir }));
  cache.setQueryData(['shell', 'settings'], { service: { workspace: { generation }, status: 'connected' }, about: { wrenyardVersion: '2.0.0' } });
  cache.setQueryData(['ticket-activity', generation], { items: [] });
  const bots: AgentBot[] = botPermissionsSnapshot.bots.map(entry => entry.bot as AgentBot);
  cache.setQueryData(agentKeys.list, { bots });
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  cache.clear();
  closeSettingsModal();
  closeTicketQuickJump();
  restoreDetail();
  await service.stop();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  notifyManager.setScheduler(defaultScheduler);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Desktop centered settings modal', () => {
  it('opens directly from the IconRail gear button in one click without a secondary popover', async () => {
    await mount('/projects', 'regular');
    const gear = host.querySelector<HTMLButtonElement>('[data-icon-rail] button[aria-label="设置"]')!;
    expect(gear.getAttribute('aria-haspopup')).toBe('dialog');
    expect(gear.getAttribute('aria-expanded')).toBe('false');

    await click(gear);

    expect(popover()).toBeNull();
    const dialog = settingsDialog();
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute('role')).toBe('dialog');
    expect(settingsOverlay()).not.toBeNull();
    expect(gear.getAttribute('aria-expanded')).toBe('true');
    expect(location.pathname).toBe('/projects');

    // No secondary popover shortcuts remain in the DOM.
    expect(document.body.textContent).not.toContain('全部设置');
    expect(document.body.textContent).not.toContain('节点与连接');

    // Two-column modal layout: left search + category directory, right content + close button.
    expect(dialog!.querySelector('aside input[aria-label="搜索设置"]')).not.toBeNull();
    expect(dialog!.querySelector('aside nav[aria-label="设置分类"]')).not.toBeNull();
    expect(dialogHeading()).toBe('通用');
    expect(dialog!.querySelector('button[aria-label="关闭设置"]')).not.toBeNull();

    const tocButtons = () => [...dialog!.querySelectorAll<HTMLButtonElement>('nav[aria-label="设置分类"] button')];
    const labels = tocButtons().map(btn => btn.querySelector('span')?.textContent);
    expect(labels.slice(0, 2)).toEqual(['通用', '通知']);
    expect(labels).not.toContain('外观');
    const visibleRows = () => [...dialog!.querySelectorAll<HTMLElement>('[data-setting-id]')]
      .filter(row => !row.closest('section.hidden')).map(row => row.dataset.settingId);
    expect(visibleRows()).toEqual(['appearance.colorMode', 'appearance.zoom', 'appearance.motion']);
    const darkToggle = [...dialog!.querySelectorAll<HTMLButtonElement>('[data-setting-id="appearance.colorMode"] button')]
      .find(btn => btn.textContent === '深色')!;
    await click(darkToggle);
    expect((await shell.getPreferences()).appearance.colorMode).toBe('dark');

    await click(tocButtons()[1]!);
    expect(dialogHeading()).toBe('通知');
    expect(visibleRows()).toEqual(['notifications.enabled', 'notifications.botAlerts']);

    await click(tocButtons().find(btn => btn.textContent?.includes('连接'))!);
    expect(dialogHeading()).toBe('连接');
    expect(dialog!.querySelector('[data-setting-id="connection.nodes"]')).not.toBeNull();
  });

  it('opens appearance and notification search results in their current categories', async () => {
    await mount();
    await act(async () => { await navigate('settings'); });
    const dialog = settingsDialog()!;
    const input = dialog.querySelector<HTMLInputElement>('input[aria-label="搜索设置"]')!;
    for (const [term, category, titles] of [
      ['外观', '通用', ['颜色模式', '界面缩放', '动效']],
      ['深色', '通用', ['颜色模式']],
      ['缩放', '通用', ['界面缩放']],
      ['动效', '通用', ['动效']],
      ['通知', '通知', ['开启系统通知', 'Bot 主动提醒与巡检告警']],
    ] as const) {
      await searchSettings(input, term);
      const heading = [...dialog.querySelectorAll('section > h3')].find(node => node.textContent === category)!;
      const results = [...heading.parentElement!.querySelectorAll('button')];
      expect(results.map(button => button.firstElementChild?.textContent)).toEqual(titles);
      await click(results[0]!);
      expect(dialogHeading()).toBe(category);
    }
  });

  it('closes via close button, Escape, and backdrop click while preserving workspace selection and scroll position', async () => {
    const story = await api.ticket.create({ type: 'story', project: 'reports', title: 'Preserve workspace context' });
    await mount('/projects', 'regular');

    await click(host.querySelector<HTMLButtonElement>('button[aria-label="展开 reports 无 Epic"]')!);
    const tree = host.querySelector<HTMLElement>('ul[aria-label="项目页面"]')!;
    const scroller = tree.closest<HTMLElement>('[data-page-scroller]')!;
    await click(host.querySelector<HTMLButtonElement>(`button[aria-label="打开 ${story.key}"]`)!);
    scroller.scrollTop = 180;
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: story.key });

    const gear = host.querySelector<HTMLButtonElement>('[data-icon-rail] button[aria-label="设置"]')!;

    // 1. Close via top-right close button.
    await click(gear);
    expect(settingsDialog()).not.toBeNull();
    await click(settingsDialog()!.querySelector<HTMLButtonElement>('button[aria-label="关闭设置"]')!);
    await wait(() => expect(settingsDialog()).toBeNull());
    expect(location.pathname).toBe('/projects');
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: story.key });
    expect(host.querySelector('ul[aria-label="项目页面"]')).toBe(tree);
    expect(scroller.scrollTop).toBe(180);

    // 2. Close via Escape (and verify Escape clears non-empty search first without closing the background side panel).
    await click(gear);
    const searchInput = settingsDialog()!.querySelector<HTMLInputElement>('input[aria-label="搜索设置"]')!;
    await searchSettings(searchInput, '颜色');
    expect(searchInput.value).toBe('颜色');
    await pressEscape(searchInput);
    expect(searchInput.value).toBe('');
    expect(settingsDialog()).not.toBeNull();

    await pressEscape(searchInput);
    await wait(() => expect(settingsDialog()).toBeNull());
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: story.key });
    expect(scroller.scrollTop).toBe(180);

    // 3. Close via clicking the semi-transparent backdrop overlay.
    await click(gear);
    expect(settingsDialog()).not.toBeNull();
    await clickBackdrop();
    await wait(() => expect(settingsDialog()).toBeNull());
    expect(location.pathname).toBe('/projects');
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: story.key });
    expect(scroller.scrollTop).toBe(180);
  });

  it('opens the modal at the targeted category from navigate, commands, DM shortcut, and command palette', async () => {
    await mount('/projects', 'regular');

    // navigate('settings', { category: 'connection' })
    await act(async () => { await navigate('settings', { category: 'connection' }); });
    expect(settingsDialog()).not.toBeNull();
    expect(dialogHeading()).toBe('连接');
    expect(location.pathname).toBe('/projects');

    // Re-targeting while open: navigate('settings', { category: 'models' })
    await act(async () => { await navigate('settings', { category: 'models' }); });
    expect(dialogHeading()).toBe('模型');

    // Re-targeting with category + bot: navigate('settings', { category: 'bot', bot: 'designer' })
    await act(async () => { await navigate('settings', { category: 'bot', bot: 'designer' }); });
    expect(dialogHeading()).toBe('机器人');
    await wait(() => {
      const botSelect = settingsDialog()!.querySelector<HTMLButtonElement>('button[aria-label="选择机器人"]');
      expect(botSelect?.textContent).toContain('Designer');
    });

    await pressEscape();
    await wait(() => expect(settingsDialog()).toBeNull());

    // executeCommand('settings.open', 'models') and setting deep-link
    await act(async () => { expect(executeCommand('settings.open', 'models')).toBe(true); });
    expect(settingsDialog()).not.toBeNull();
    expect(dialogHeading()).toBe('模型');

    await act(async () => { await navigate('settings', { category: 'appearance' }); });
    expect(dialogHeading()).toBe('通用');

    await act(async () => { expect(executeCommand('settings.open', 'notifications.enabled')).toBe(true); });
    expect(dialogHeading()).toBe('通知');

    await act(async () => { expect(executeCommand('settings.open', 'appearance.colorMode')).toBe(true); });
    expect(dialogHeading()).toBe('通用');
    expect(settingsDialog()!.querySelector('[data-setting-id="appearance.colorMode"]')?.getAttribute('data-flash')).toBe('true');

    await pressEscape();
    await wait(() => expect(settingsDialog()).toBeNull());

    // executeCommand('quota.showPanel') and executeCommand('nav.page', 'settings')
    await act(async () => { expect(executeCommand('quota.showPanel')).toBe(true); });
    expect(settingsDialog()).not.toBeNull();
    await pressEscape();
    await wait(() => expect(settingsDialog()).toBeNull());

    await act(async () => { expect(executeCommand('nav.page', 'settings')).toBe(true); });
    expect(settingsDialog()).not.toBeNull();
    await pressEscape();
    await wait(() => expect(settingsDialog()).toBeNull());

    // Command palette (⌘K / Ctrl+K -> 设置) opens the modal without leaving /projects.
    const mac = shell.platform === 'darwin';
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true }));
    });
    const settingsOption = await vi.waitFor(() => {
      const option = document.querySelector<HTMLElement>('[role="option"][data-value="page:settings"]');
      expect(option).not.toBeNull();
      return option!;
    });
    await click(settingsOption);
    expect(settingsDialog()).not.toBeNull();
    expect(location.pathname).toBe('/projects');
    await pressEscape();
    await wait(() => expect(settingsDialog()).toBeNull());

    // Opening bot settings from a DM view preserves the DM behind the modal.
    await act(async () => { await navigate('dm', { id: 'designer', generation: String(generation) }); });
    expect(location.pathname).toBe('/dm');
    const dmSettingsButton = host.querySelector<HTMLButtonElement>('button[aria-label="打开 Designer 的设置"]')!;
    await click(dmSettingsButton);
    expect(settingsDialog()).not.toBeNull();
    expect(dialogHeading()).toBe('机器人');
    expect(location.pathname).toBe('/dm');
    await wait(() => {
      expect(settingsDialog()!.querySelector<HTMLButtonElement>('button[aria-label="选择机器人"]')?.textContent).toContain('Designer');
    });
    await pressEscape();
    await wait(() => expect(settingsDialog()).toBeNull());
    expect(location.pathname).toBe('/dm');
  });

  it('opens the floating window over Work on a direct /settings desktop load and keeps the workspace address', async () => {
    await mount('/settings', 'regular');
    expect(settingsDialog()).not.toBeNull();
    expect(host.querySelector('[data-shell-column="queue"]')).not.toBeNull();
    expect(location.pathname).toBe('/work');
    await pressEscape();
    await wait(() => expect(settingsDialog()).toBeNull());
    expect(location.pathname).toBe('/work');
  });

  it('keeps the existing mobile settings route stack unchanged on compact layout', async () => {
    await mount('/work', 'compact');
    const settingsButton = host.querySelector<HTMLButtonElement>('button[aria-label="设置"]')!;
    await click(settingsButton);

    expect(settingsDialog()).toBeNull();
    expect(location.pathname).toBe('/settings');
    const mobileDirectory = host.querySelector<HTMLElement>('nav[aria-label="设置分类"]')!;
    expect(mobileDirectory).not.toBeNull();

    const generalButton = [...mobileDirectory.querySelectorAll<HTMLButtonElement>('button')]
      .find(btn => btn.textContent === '通用')!;
    await click(generalButton);
    expect(settingsDialog()).toBeNull();
    expect(host.querySelector('[data-page="settings"]')).not.toBeNull();
  });
});
