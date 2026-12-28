// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://127.0.0.1:1/projects"}
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '../src/renderer/app/AppShell';
import { workspaceChannelsKey } from '../src/renderer/lib/channel-read';
import { shell } from '../src/renderer/lib/desktop';
import { LayoutContext, type ShellLayout } from '../src/renderer/lib/layout';
import { navigate } from '../src/renderer/lib/navigation';
import { settingsQueryKey } from '../src/renderer/lib/queries';
import { ticketSummaryKey } from '../src/renderer/lib/ticket-queries';
import { closeSidePanel, getSidePanelState, openSidePanel, toggleSidePanelFullscreen } from '../src/renderer/lib/side-panel';
import { closeTicketQuickJump, parseCandidateTicketKey, rankQuickJumpTickets, readRecentTicketKeys, recordRecentTicketKey } from '../src/renderer/lib/ticket-quick-jump';
import { webPreferencesKey } from '../src/renderer/lib/web-notifications';
import { agentKeys } from '../src/renderer/pages/agents/queries';
import { setAllNodes } from '../src/renderer/pages/board/intent-tree-collapse';
import type { BoardTicket } from '../src/renderer/pages/board/model';
import type { WorkspaceResult } from '../src/workspace-bridge';

const { getTicket, getSummaries } = vi.hoisted(() => ({
  getTicket: vi.fn<(params: { key: string }) => Promise<WorkspaceResult<'ticket.get'>>>(),
  getSummaries: vi.fn<(params: { keys?: string[] }) => Promise<WorkspaceResult<'ticket.summaries'>>>(),
}));
const generation = 1;
vi.mock('../src/renderer/lib/web-transport', async original => ({
  ...await original<typeof import('../src/renderer/lib/web-transport')>(),
  followWebEvents: async () => {},
  webRpc: async (method: string, params: { key: string }) => {
    if (method === 'ticket.get') return getTicket(params);
    if (method === 'ticket.summaries') return getSummaries(params as { keys?: string[] });
    if (method === 'ticket.chat.list') return { messages: [], activeRuns: [] };
    if (method === 'ticket.session.list') return [];
    if (method === 'project.catalog') return [{ name: 'reports', displayName: 'Reports' },
      { name: 'reports/ingest', displayName: 'Data Intake' }, { name: 'archive', displayName: csv.key }];
    if (method === 'channel.message.list') return { messages: [] };
    if (method === 'agent.group.events') return { messages: [], latestSeq: 0, firstSeq: 0, earliestSeq: 0, lastSeq: 0, hasMoreAfter: false };
    if (method === 'project.deliverySettings') return [];
    throw new Error(`Unexpected RPC ${method}`);
  },
}));

function ticket(key: string, title: string, changes: Partial<BoardTicket> = {}): BoardTicket {
  return {
    key, title, type: 'task', status: 'todo', priority: 'medium', project: 'reports', delivery_target: null,
    acceptance: null, meta: null, labels: [], assignee: null, parent: null, blocks: [], blocked_by: [],
    blocked_reason: null, resolution: null, spec_paths: [], comment_count: 0, updated_at: '2026-01-01T00:00:00Z',
    spec_summary: { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 }, ...changes,
  };
}

function summary({ key, title, type, status, priority, project, labels, updated_at }: BoardTicket): WorkspaceResult<'ticket.summaries'>[number] {
  return { key, title, type, status, priority, project, labels, updated_at, activeSessions: 0 };
}

function detail(row: BoardTicket): WorkspaceResult<'ticket.get'> {
  return { ...row, description: '', reporter: 'test', created_at: row.updated_at, comments: [], history: [], spec_tests: [],
    children: [], files: [], ci: { items: [], passed: 0, total: 0 } };
}

const csv = ticket('TKT-308', 'Export CSV', { status: 'in_progress' });
const preview = ticket('TKT-309', 'Export Preview', { status: 'in_progress' });
const archived = ticket('ARC-42', 'Historical report', { type: 'epic', status: 'done', project: 'archive' });

// Source: global ticket quick jump specification §2.
describe('Quick jump search ranking', () => {
  it('normalizes full keys and resolves the longest known compact prefix', () => {
    for (const query of ['TKT-308', 'tkt-308', '#tkt-308', ' tkt 308 ', 'tkt308', '#tkt308']) {
      expect(parseCandidateTicketKey(query)).toBe('TKT-308');
    }
    expect(parseCandidateTicketKey('app212', new Set(['APP', 'APP2']))).toBe('APP2-12');
    for (const query of ['308', 'TKT-0', 'tkt 0308', 'tkt 308 export']) {
      expect(parseCandidateTicketKey(query)).toBeNull();
    }
  });

  it('ranks exact keys, sequences, prefixes, titles and other fields in that order', () => {
    const rows = [
      ticket('APP-7', 'Other report', { labels: ['308', 'tkt-308', 'export'] }),
      ticket('APP-108', 'Find 308 in prior exports'), ticket('APP-109', '308 exports'),
      ticket('TKT-3088', 'Export the archive'), csv, ticket('APP-308', 'Done', { status: 'done' }),
    ];
    const rank = (query: string) => rankQuickJumpTickets(rows, query, []).matches?.map(row => row.key);
    expect(rank('#tkt-308')).toEqual(['TKT-308', 'TKT-3088']);
    expect(rank('tkt308')).toEqual(['TKT-308', 'TKT-3088']);
    expect(rank('tkt 308')?.[0]).toBe('TKT-308');
    expect(rank('308')).toEqual(['TKT-308', 'APP-308', 'TKT-3088', 'APP-109', 'APP-108', 'APP-7']);
    expect(rank('export')).toEqual(['TKT-308', 'TKT-3088', 'APP-108', 'APP-109', 'APP-7']);
  });

  it('matches natural terms across fields and applies explicit filters to their own dimensions', () => {
    const story = ticket('TKT-4', 'Status reference', { type: 'story' });
    const blocked = ticket('TKT-6', 'Old export', { project: null, type: 'subtask', status: 'blocked' });
    const rows = [csv, preview, story, blocked, ticket('TKT-7', 'status:blocked'), ticket('TKT-8', 'Idle', { type: 'task' })];
    const rank = (query: string) => rankQuickJumpTickets(rows, query, []).matches?.map(row => row.key);
    expect(rank('reports 进行中')).toEqual([csv.key, preview.key]);
    expect(rank('进行中 preview')).toEqual([preview.key]);
    expect(rank('project:reports 类型:故事')).toEqual([story.key]);
    expect(rank('状态:已同步')).toEqual([]);
    expect(rank('状态:未同步')).toEqual([]);
    expect(rank('p:none status:blocked')).toEqual([blocked.key]);
    expect(rank('status:blocked')).toEqual([blocked.key]);
    expect(rank('type:task')).not.toContain(blocked.key);
  });

  it('prioritizes running work and filters recent keys to the visible list', () => {
    const running = ticket('TKT-9', 'Running', { sessions: [{ sessionId: 'run', kind: 'worker', status: 'running', model: 'test/model', createdAt: '', updatedAt: '' }] });
    const blocked = ticket('TKT-4', 'Blocked', { status: 'blocked' });
    const todo = ticket('TKT-5', 'Todo');
    const backlog = ticket('TKT-6', 'Backlog', { status: 'backlog' });
    const rows = [backlog, archived, todo, preview, csv, blocked, running];
    expect(rankQuickJumpTickets(rows, ' ', ['OTHER-1', archived.key, preview.key, archived.key])).toEqual({
      recent: [archived, preview], active: [running, csv, blocked, todo, backlog],
    });
    expect(rankQuickJumpTickets([archived], '', [])).toMatchObject({ recent: [], active: [], history: [archived] });
  });

  it('stores only the ten most recent distinct visits in recency order', () => {
    for (let i = 1; i <= 11; i++) recordRecentTicketKey(`TKT-${i}`);
    recordRecentTicketKey('tkt-8');
    expect(readRecentTicketKeys()).toEqual(['TKT-8', 'TKT-11', 'TKT-10', 'TKT-9', 'TKT-7', 'TKT-6', 'TKT-5', 'TKT-4', 'TKT-3', 'TKT-2']);
    localStorage.removeItem('wrenyard.quickJump.recent');
  });
});

// Source: global ticket quick jump specification §§1, 2.4 and 3.
describe('Quick jump in the Web shell', () => {
  let host: HTMLDivElement;
  let root: Root;
  let cache: QueryClient;
  const originalPlatform = shell.platform;
  const popup = () => document.querySelector<HTMLElement>('[role="dialog"][data-slot="dialog-content"][data-open]:not([data-settings-dialog])');
  const settingsDialog = () => document.querySelector<HTMLElement>('[data-settings-dialog][data-open]');
  const search = () => popup()?.querySelector<HTMLInputElement>('[role="combobox"]');
  const options = () => [...(popup()?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
  const selected = () => options().find(option => option.getAttribute('aria-selected') === 'true');

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
    notifyManager.setScheduler(queueMicrotask);
    sessionStorage.removeItem(`wrenyard.work.selection:${generation}`);
    localStorage.removeItem('wrenyard.quickJump.recent');
    localStorage.removeItem(webPreferencesKey);
    getTicket.mockReset();
    getSummaries.mockReset();
    getSummaries.mockImplementation(async ({ keys }) => [csv, preview, archived].filter(row => keys?.includes(row.key)).map(summary));
    getTicket.mockImplementation(async ({ key }) => {
      const row = [csv, preview, archived].find(item => item.key === key);
      if (row) return detail(row);
      throw Object.assign(new Error('Ticket does not exist'), { code: 'ticket_not_found' });
    });
    history.replaceState(null, '', '/projects');
    await navigate('projects');
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    cache.setQueryData(settingsQueryKey, { service: { workspace: { generation }, status: 'connected' }, about: {} });
    cache.setQueryData(ticketSummaryKey(generation), [summary(csv), summary(preview)]);
    cache.setQueryData(workspaceChannelsKey(generation), { channels: ['Reports Room', 'Release Room'].map(name => ({
      id: name.toLowerCase().replace(' ', '-'), name, ownerBotId: 'designer', memberBotIds: ['designer'], createdAt: csv.updated_at,
    })) });
    cache.setQueryData(agentKeys.list, { bots: [{ id: 'designer', name: 'Designer', location: 'workspace', status: 'idle', primary: true,
      enabled: true, directory: 'bots/designer', queued: 0, tools: [] }] });
  });

  afterEach(async () => {
    await act(() => root.unmount());
    setAllNodes(true);
    closeTicketQuickJump();
    closeSidePanel();
    cache.clear();
    host.remove();
    shell.platform = originalPlatform;
    notifyManager.setScheduler(callback => setTimeout(callback, 0));
    vi.unstubAllGlobals();
  });

  async function renderShell(layout: ShellLayout = 'regular') {
    await act(() => root.render(<QueryClientProvider client={cache}>
      <LayoutContext.Provider value={layout}><AppShell /></LayoutContext.Provider>
      <input aria-label="Test input" /><textarea aria-label="Test composer" /><div contentEditable suppressContentEditableWarning aria-label="Test editor" />
    </QueryClientProvider>));
  }

  async function press(target: EventTarget, key: string, init: KeyboardEventInit = {}, keyCode?: number) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    if (keyCode) Object.defineProperty(event, 'keyCode', { value: keyCode });
    await act(() => { target.dispatchEvent(event); });
    return event;
  }

  async function shortcut(target: EventTarget = document.activeElement!, init: KeyboardEventInit = {}) {
    const mac = shell.platform === 'darwin';
    return press(target, 'k', { metaKey: mac, ctrlKey: !mac, ...init });
  }

  async function type(input: HTMLInputElement, value: string) {
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function typeQuery(value: string) {
    return type(search()!, value);
  }

  async function choose(query: string, value: string) {
    await shortcut();
    await expectOpen();
    await typeQuery(query);
    await vi.waitFor(() => expect(options().some(option => option.dataset.value === value)).toBe(true));
    await act(async () => { options().find(option => option.dataset.value === value)!.click(); });
    expect(search()).toBeFalsy();
  }

  async function expectOpen() {
    await vi.waitFor(() => expect(search()).toBeDefined());
  }

  async function expectClosed() {
    await vi.waitFor(() => expect(popup()).toBeNull());
  }

  it('selects desktop entries in rail order with Ctrl+number and closes detail on reselection', async () => {
    await renderShell();
    for (const [key, path] of [['1', '/work'], ['2', '/projects'], ['3', '/channel'], ['4', '/automation']]) {
      expect((await press(window, key, { ctrlKey: true })).defaultPrevented).toBe(true);
      expect(location.pathname).toBe(path);
    }
    await act(() => openSidePanel({ view: 'ticket', generation, ticketKey: csv.key }));
    expect(getSidePanelState().stack).toHaveLength(1);
    expect((await press(window, '4', { ctrlKey: true })).defaultPrevented).toBe(true);
    expect(getSidePanelState().stack).toHaveLength(0);
  });

  it('leaves unmapped numbers, other modifiers, repeats and IME input alone', async () => {
    await renderShell();
    for (const key of ['0', '5', '6', '7', '8', '9']) {
      expect((await press(window, key, { ctrlKey: true })).defaultPrevented).toBe(false);
    }
    for (const init of [{ ctrlKey: false }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { repeat: true }, { isComposing: true }]) {
      expect((await press(window, '1', { ctrlKey: true, ...init })).defaultPrevented).toBe(false);
    }
    expect((await press(window, '1', { ctrlKey: true }, 229)).defaultPrevented).toBe(false);
    expect(location.pathname).toBe('/projects');
  });

  it('leaves Ctrl+number alone in settings and quick jump', async () => {
    await renderShell();
    await act(() => navigate('settings'));
    expect((await press(settingsDialog()!, '1', { ctrlKey: true })).defaultPrevented).toBe(false);
    expect(location.pathname).toBe('/projects');
    await shortcut();
    await expectOpen();
    expect((await press(search()!, '3', { ctrlKey: true })).defaultPrevented).toBe(false);
    expect(location.pathname).toBe('/projects');
  });

  it('leaves Ctrl+number alone in the compact layout', async () => {
    await renderShell('compact');
    expect((await press(window, '1', { ctrlKey: true })).defaultPrevented).toBe(false);
    expect(location.pathname).toBe('/projects');
  });

  it.each(['darwin', 'win32', 'linux'] as const)('toggles from the page and focused editors on %s', async platform => {
    shell.platform = platform;
    await renderShell();
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Test input"]')!;
    const textarea = host.querySelector('textarea[aria-label="Test composer"]')!;
    const editor = host.querySelector<HTMLElement>('[contenteditable]')!;
    for (const target of [document.body, input, textarea, editor]) {
      target.focus();
      expect((await shortcut(target, { isComposing: true })).defaultPrevented).toBe(false);
      expect((await shortcut(target, { shiftKey: true })).defaultPrevented).toBe(false);
      expect((await shortcut(target, { altKey: true })).defaultPrevented).toBe(false);
      if (platform === 'darwin') expect((await press(target, 'k', { ctrlKey: true })).defaultPrevented).toBe(false);
      expect(popup()).toBeNull();
      const propagated = vi.fn();
      target.addEventListener('keydown', propagated, { once: true });
      expect((await shortcut(target, { code: 'KeyK', key: 'κ' })).defaultPrevented).toBe(true);
      expect(propagated).not.toHaveBeenCalled();
      target.removeEventListener('keydown', propagated);
      await expectOpen();
      await vi.waitFor(() => expect(document.activeElement).toBe(search()));
      expect(search()?.value).toBe('');
      await typeQuery('export');
      expect((await shortcut(search()!, { repeat: true })).defaultPrevented).toBe(true);
      expect(search()?.value).toBe('export');
      expect((await shortcut(search()!)).defaultPrevented).toBe(true);
      await expectClosed();
    }
  });

  it.each([['darwin', '⌘K'], ['linux', 'Ctrl+K']] as const)('shows the icon rail entry and settings shortcut on %s', async (platform, keys) => {
    shell.platform = platform;
    await renderShell();
    const entry = host.querySelector<HTMLButtonElement>('[data-icon-rail] button[aria-label="搜索与跳转"]')!;
    expect(entry.title).toContain(keys);
    await act(() => entry.click());
    await expectOpen();
    const overlay = document.querySelector('[data-slot="dialog-overlay"][data-open]')!;
    await act(() => {
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        overlay.dispatchEvent(new PointerEvent(type, { pointerType: 'mouse', bubbles: true, composed: true }));
      }
    });
    await expectClosed();
    await act(() => navigate('settings', { category: 'shortcuts' }));
    const dialog = settingsDialog()!;
    expect(dialog).not.toBeNull();
    const row = [...dialog.querySelectorAll('tr')].find(element => element.textContent?.includes('搜索与跳转'));
    expect(row?.querySelector('kbd')?.textContent).toBe(keys);
    expect(row?.textContent).toContain('全局');
    await shortcut();
    await expectOpen();
    await press(search()!, 'Escape');
    await expectClosed();
  });

  // Source: three-column workbench specification §9.
  it('selects an exact entry ahead of ticket text and an exact ticket ahead of a project name', async () => {
    cache.setQueryData(ticketSummaryKey(generation), [summary(csv), summary(ticket('TKT-310', '项目计划'))]);
    await renderShell();
    await shortcut();
    await expectOpen();
    await typeQuery('项目');
    expect(options().map(option => option.dataset.value)).toEqual(['page:projects', 'TKT-310']);
    expect(selected()?.dataset.value).toBe('page:projects');
    await typeQuery(csv.key);
    await vi.waitFor(() => expect(options().map(option => option.dataset.value)).toEqual([csv.key, 'project:archive']));
    expect(selected()?.dataset.value).toBe(csv.key);
  });

  it.each([false, true])('reveals a Story once on quick jump and again on request, starting fullscreen: %s', async fullscreen => {
    const epic = ticket('TKT-3', 'Planning', { type: 'epic', status: 'backlog' });
    const story = ticket('TKT-4', 'Report planning', { type: 'story', parent: epic.key, status: 'backlog' });
    const response = Promise.withResolvers<WorkspaceResult<'ticket.get'>>();
    getTicket.mockReturnValue(response.promise);
    cache.setQueryData(ticketSummaryKey(generation), [summary(epic), summary(story)]);
    cache.setQueryData(['workspace', generation, 'intent-tree', { includeArchived: false }], {
      roots: [{ ...epic, children: [{ ...story, children: [] }] }], bugs: [],
    });
    cache.setQueryData(['workspace', generation, 'ticket', epic.key], detail(epic));
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
    try {
      await renderShell();
      if (fullscreen) {
        await act(() => openSidePanel({ view: 'ticket', generation, ticketKey: epic.key }));
        await act(() => toggleSidePanelFullscreen());
      }
      const row = () => host.querySelector(`[data-intent-row] [title="${story.title}"]`)?.closest('[data-intent-row]');
      expect(row()).toBeUndefined();
      await choose(story.key, story.key);
      expect(getSidePanelState()).toMatchObject({ ticketKey: story.key, fullscreen: false });
      const panel = host.querySelector('aside[data-side-panel]')!;
      const locate = () => panel.querySelector<HTMLButtonElement>('header button[aria-label="在项目页面中查看"]')!;
      expect(locate()?.querySelector('svg')).toBeTruthy();
      expect(row()?.getAttribute('data-highlighted')).toBe('true');
      await act(() => response.resolve(detail(story)));
      expect(scroll.mock.contexts.filter(el => el === row())).toHaveLength(1);
      await act(() => locate().click());
      expect(scroll.mock.contexts.filter(el => el === row())).toHaveLength(2);
      expect(panel.isConnected).toBe(true);
      expect(location.pathname + location.search).toBe(`/projects?ticket=${story.key}`);
    } finally {
      scroll.mockRestore();
    }
  });

  it('keeps a quick jump on the work page until the Epic header action is clicked', async () => {
    const pendingDetail = Promise.withResolvers<WorkspaceResult<'ticket.get'>>();
    getTicket.mockReturnValue(pendingDetail.promise);
    await navigate('work');
    await renderShell();
    await choose(archived.key, archived.key);
    expect(location.pathname).toBe('/work');
    const locate = host.querySelector<HTMLButtonElement>('aside header button[aria-label="在项目页面中查看"]');
    expect(locate).toBeTruthy();
    await act(() => locate!.click());
    expect(location.pathname).toBe('/projects');
    expect(host.querySelector('[aria-label="显示全部"]')?.getAttribute('aria-pressed')).toBe('true');
  });

  it('expands and scrolls to the root group for a subproject', async () => {
    const story = ticket('TKT-4', 'Report planning', { type: 'story', project: 'reports/ingest', status: 'backlog' });
    cache.setQueryData(ticketSummaryKey(generation), [summary(csv), summary(story)]);
    cache.setQueryData(['workspace', generation, 'intent-tree', { includeArchived: false }], {
      roots: [{ key: story.key, title: story.title, type: story.type, status: story.status, children: [] }], bugs: [],
    });
    const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
    try {
      await renderShell();
      const group = () => host.querySelector<HTMLButtonElement>('button[aria-label$=" reports 项目"]')!;
      await act(() => group().click());
      expect(group().getAttribute('aria-expanded')).toBe('false');
      await choose('工作', 'page:work');
      expect(location.pathname).toBe('/work');
      await choose('data intake', 'project:reports/ingest');
      expect(location.pathname).toBe('/projects');
      expect(group().getAttribute('aria-expanded')).toBe('true');
      await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="展开 reports 未分类"]')!.click());
      const groupItem = group().closest('li');
      expect(groupItem?.textContent).toContain(story.title);
      expect(scrolled.mock.contexts).toContain(groupItem);
    } finally {
      scrolled.mockRestore();
    }
  });

  it('opens the channel entry, switches to a named channel with detail open and opens a bot DM', async () => {
    await renderShell();
    await choose('频道', 'page:channel');
    await vi.waitFor(() => expect(location.pathname + location.search).toBe('/channel?id=reports-room'));
    await choose('308', csv.key);
    expect(location.pathname + location.search).toBe(`/channel?id=reports-room&ticket=${csv.key}`);
    await choose('#release room', 'channel:release-room');
    await vi.waitFor(() => expect(location.pathname + location.search).toBe('/channel?id=release-room'));
    expect(getSidePanelState().stack).toHaveLength(0);
    await choose('designer', 'dm:designer');
    expect(location.pathname + location.search).toBe('/dm?id=designer');
    expect(host.querySelector('[data-page="dm"] [data-column-header]')?.textContent).toContain('Designer');
  });

  it('anchors compact creation to the moving visual viewport with actions outside the scroller', async ({ onTestFinished }) => {
    const viewport = Object.assign(new EventTarget(), { height: 800, offsetTop: 0 });
    vi.stubGlobal('visualViewport', viewport);
    const story = ticket('TKT-30', 'Export formats', { type: 'story', status: 'backlog' });
    const other = ticket('TKT-2', 'Other work', { type: 'story', status: 'backlog' });
    cache.setQueryData(ticketSummaryKey(generation), [other, story, csv].map(summary));
    cache.setQueryData(['workspace', generation, 'intent-tree', { includeArchived: false }], {
      roots: [{ ...story, children: [{ ...csv, children: [] }] }, { ...other, children: [] }], bugs: [],
    });
    await navigate('work');
    await renderShell('compact');
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="新建单据"]')!.click());
    const dialog = popup()!;
    expect(dialog.querySelector<HTMLInputElement>('input[name="project"]')?.value).toBe('reports');
    expect([...dialog.querySelectorAll('input[name="parent"] + datalist option')].map(row => row.textContent)).toEqual([story.title, other.title]);
    expect(dialog.className).toContain('var(--vv-top,0px)');
    expect(dialog.className).toContain('var(--vv-height,100dvh)');
    expect(dialog.className).not.toMatch(/top-1\/2|-translate-y-1\/2/);
    const scroller = dialog.querySelector('.overflow-y-auto')!;
    expect(scroller.contains(dialog.querySelector('textarea'))).toBe(true);
    const submit = dialog.querySelector('button[type="submit"]');
    expect(submit?.closest('[data-slot="dialog-footer"]')).toBeTruthy();
    expect(scroller.contains(submit)).toBe(false);
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    onTestFinished(() => vi.useRealTimers());
    const update = (event: string) => act(() => {
      viewport.dispatchEvent(new Event(event));
      vi.advanceTimersToNextFrame();
    });
    viewport.height = 328;
    await update('resize');
    expect(document.documentElement.style.getPropertyValue('--vv-height')).toBe('328px');
    viewport.offsetTop = 37;
    await update('scroll');
    expect(document.documentElement.style.getPropertyValue('--vv-top')).toBe('37px');
    const input = dialog.querySelector<HTMLInputElement>('input[name="parent"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, story.key);
      input.dispatchEvent(new InputEvent('input', { bubbles: true, data: '0' }));
    });
    expect(input.isConnected).toBe(true);
    await type(input, csv.key);
    expect(dialog.textContent).toContain(`父单 ${csv.key}`);
    const select = dialog.querySelector('select')!;
    await act(() => {
      select.value = 'story';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(dialog.querySelector('input[name="parent"]')).toBeTruthy();
  });

  it('opens the settings dialog, toggles theme and the left column, and opens creation globally', async () => {
    await shell.setPreference('appearance.colorMode', 'light');
    await renderShell();
    const createButton = host.querySelector<HTMLButtonElement>('button[aria-label="新建单据"]')!;
    await act(() => createButton.click());
    expect(popup()?.querySelector<HTMLSelectElement>('select')?.value).toBe('story');
    expect(popup()?.querySelector<HTMLInputElement>('input[name="project"]')?.value).toBe('');
    expect(popup()?.className).toContain('-translate-y-1/2');
    expect(popup()?.querySelector('datalist option[value="reports"]')).not.toBeNull();
    const cancel = () => act(() => [...popup()!.querySelectorAll('button')].find(button => button.textContent === '取消')!.click());
    await cancel();
    await expectClosed();
    await choose('设置', 'page:settings');
    expect(location.pathname).toBe('/projects');
    expect(settingsDialog()).not.toBeNull();
    expect(settingsDialog()?.querySelector('nav[aria-label="设置分类"]')).toBeTruthy();
    await choose('工作', 'page:work');
    expect(location.pathname).toBe('/work');
    expect(settingsDialog()).toBeNull();
    const queue = () => host.querySelector('[data-shell-column="queue"]');
    expect(queue()).toBeTruthy();
    await choose('收起左栏', 'view.toggleSidebar');
    expect(queue()).toBeNull();
    await choose('展开左栏', 'view.toggleSidebar');
    expect(queue()).toBeTruthy();
    await choose('切换深色', 'view.toggleColorMode');
    expect((await shell.getPreferences()).appearance.colorMode).toBe('dark');
    await choose('切换浅色', 'view.toggleColorMode');
    expect((await shell.getPreferences()).appearance.colorMode).toBe('light');
    await choose('新建单据', 'ticket.create');
    const words = popup()?.querySelector('textarea[name="human_input"]');
    expect(words).toBeTruthy();
    await vi.waitFor(() => expect(document.activeElement).toBe(words));
    expect(popup()?.querySelector<HTMLSelectElement>('select')?.value).toBe('task');
    expect(popup()?.querySelector<HTMLInputElement>('input[name="project"]')?.value).toBe(csv.project);
    expect(location.pathname).toBe('/work');
    await cancel();
    await expectClosed();
    await choose(csv.key, csv.key);
    expect(location.pathname).toBe('/work');
    expect(location.search).toBe(`?ticket=${csv.key}`);
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: csv.key });
  });

  it('cycles selection, preserves IME Enter and jumps without changing the page', async () => {
    await renderShell();
    await shortcut();
    await expectOpen();
    await typeQuery('export');
    expect(options().map(option => option.getAttribute('data-value'))).toEqual([csv.key, preview.key]);
    expect(selected()?.textContent).toContain(csv.title);
    await press(search()!, 'ArrowUp');
    expect(selected()?.textContent).toContain(preview.title);
    await press(search()!, 'ArrowDown');
    expect(selected()?.textContent).toContain(csv.title);
    await press(search()!, 'ArrowDown');
    expect(selected()?.textContent).toContain(preview.title);
    await press(search()!, 'Enter', { isComposing: true });
    await press(search()!, 'Enter', {}, 229);
    expect(getSidePanelState().stack).toHaveLength(0);
    expect(search()?.value).toBe('export');
    await press(search()!, 'Enter');
    await expectClosed();
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: preview.key });
    expect(location.pathname).toBe('/projects');
    expect(readRecentTicketKeys()).toEqual([preview.key]);
    await vi.waitFor(() => expect(host.querySelector('aside[data-side-panel] h3')?.textContent).toBe(preview.title));
  });

  it('opens the same search and ticket workbench from the mobile search button', async () => {
    await renderShell('compact');
    expect(host.querySelector('[data-icon-rail]')).toBeNull();
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="搜索与跳转"]')!.click());
    await expectOpen();
    await typeQuery('308');
    await press(search()!, 'Enter');
    await expectClosed();
    const workbench = host.querySelector(`section[aria-label="单据工作台 · ${csv.key}"]`);
    expect(workbench?.querySelector('button[aria-label="返回"]')).toBeTruthy();
    await vi.waitFor(() => expect(workbench?.querySelector('h3')?.textContent).toBe(csv.title));
    expect(location.pathname).toBe('/projects');
  });

  it('records workbench visits and reopens with recent and active results in fullscreen', async () => {
    await renderShell();
    recordRecentTicketKey('OTHER-1');
    await act(() => openSidePanel({ view: 'ticket', generation, ticketKey: preview.key }));
    await act(() => toggleSidePanelFullscreen());
    expect(readRecentTicketKeys()).toEqual([preview.key, 'OTHER-1']);
    await shortcut();
    await expectOpen();
    expect(popup()?.textContent).toContain('最近访问');
    expect(popup()?.textContent).toContain('活跃单据');
    expect(options().map(option => option.dataset.value)).toEqual([preview.key, csv.key, 'page:work', 'page:projects', 'page:channel', 'page:automation', 'page:settings']);
    const headings = [...popup()!.querySelectorAll('[cmdk-group-heading]')].map(heading => heading.textContent);
    expect(headings).toEqual(['最近访问', '活跃单据', '前往']);
    await typeQuery('nothing matches');
    await vi.waitFor(() => expect(popup()?.textContent).toContain('没有匹配的结果'));
    await press(search()!, 'Escape');
    await expectClosed();
    await shortcut();
    await expectOpen();
    expect(search()?.value).toBe('');
    expect(selected()?.textContent).toContain(preview.title);
  });

  it.each([false, true])('opens an exact result outside the list when Enter is pressed before the response: %s', async early => {
    const response = Promise.withResolvers<WorkspaceResult<'ticket.summaries'>>();
    getSummaries.mockReturnValue(response.promise);
    cache.setQueryData(['workspace', generation, 'intent-tree', { includeArchived: true }], {
      roots: [{ ...archived, children: [] }], bugs: [],
    });
    await renderShell();
    await shortcut();
    await expectOpen();
    await typeQuery('#arc42');
    expect(getSummaries).toHaveBeenCalledExactlyOnceWith({ keys: [archived.key] });
    expect(getTicket).not.toHaveBeenCalled();
    expect(selected()?.textContent).toContain('打开单据 ARC-42');
    if (early) {
      await press(search()!, 'Enter');
      expect(getSidePanelState().stack).toHaveLength(0);
    }
    await act(() => response.resolve([summary(archived)]));
    if (!early) {
      await vi.waitFor(() => expect(selected()?.textContent).toContain(archived.title));
      expect(selected()?.textContent).toContain('archive');
      expect(selected()?.textContent).toContain('已完成');
      await press(search()!, 'Enter');
    }
    await expectClosed();
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: archived.key });
    expect(readRecentTicketKeys()).toEqual([archived.key]);
    expect(host.querySelector('[aria-label="显示全部"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelector('[data-highlighted="true"]')?.textContent).toContain(archived.title);
    expect(getTicket).toHaveBeenCalledExactlyOnceWith({ key: archived.key });
    expect(cache.getQueryData(['workspace', generation, 'ticket', archived.key])).toMatchObject({ title: archived.title });
    await vi.waitFor(() => expect(host.querySelector('aside[data-side-panel] h3')?.textContent).toBe(archived.title));
  });

  it('keeps the dialog open and the inspector closed when a queued exact lookup finds no ticket', async () => {
    const response = Promise.withResolvers<WorkspaceResult<'ticket.summaries'>>();
    getSummaries.mockReturnValue(response.promise);
    await renderShell();
    await shortcut();
    await expectOpen();
    await typeQuery('arc-999');
    await press(search()!, 'Enter');
    await act(() => response.resolve([]));
    await vi.waitFor(() => expect(popup()?.textContent).toContain('未找到单据 ARC-999'));
    expect(options()).toHaveLength(0);
    await press(search()!, 'Enter');
    expect(getSidePanelState().stack).toHaveLength(0);
    expect(readRecentTicketKeys()).toEqual([]);
    expect(getSummaries).toHaveBeenCalledExactlyOnceWith({ keys: ['ARC-999'] });
    expect(getTicket).not.toHaveBeenCalled();
  });

  it('drops a pending jump when the search changes or the dialog is dismissed', async () => {
    await renderShell();
    for (const changed of [true, false]) {
      const response = Promise.withResolvers<WorkspaceResult<'ticket.summaries'>>();
      getSummaries.mockReturnValue(response.promise);
      await shortcut();
      await expectOpen();
      await typeQuery('ARC-42');
      await press(search()!, 'Enter');
      if (changed) await typeQuery('export');
      else await press(search()!, 'Escape');
      await act(() => response.resolve([summary(archived)]));
      expect(getTicket).not.toHaveBeenCalled();
      expect(getSidePanelState().stack).toHaveLength(0);
      if (changed) {
        expect(search()?.value).toBe('export');
        await press(search()!, 'Escape');
      }
      await expectClosed();
      cache.removeQueries({ queryKey: ticketSummaryKey(generation, { keys: [archived.key] }) });
    }
  });
});
