// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://127.0.0.1:1/projects"}
// Source: three-column workbench spec §§3.2, 6 and 10.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PiRuntimeService, RpcRouter, TicketBoard, TicketRouterService, fixedBudget,
  normalizeWrenyardServiceConfig, registerTicketHandlers } from '../../../tests/spec/_web-daemon';
import { AppShell } from '../src/renderer/app/AppShell';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { openSidePanel, restoreDetail } from '../src/renderer/lib/side-panel';
import { setAllNodes, toggleNode } from '../src/renderer/pages/board/intent-tree-collapse';
import { ticketSummaryKey } from '../src/renderer/lib/ticket-queries';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';

let rpc: RpcRouter;
vi.mock('../src/renderer/lib/web-transport', async original => ({
  ...await original<typeof import('../src/renderer/lib/web-transport')>(),
  webRpc: (method: string, params?: object) => rpc.invoke(method, params ?? {}),
}));

let host: HTMLDivElement;
let root: Root;
let cache: QueryClient;
let dir: string;
let service: TicketRouterService;
let epic: string, story: string, sibling: string, task: string;
const generation = 1;
const api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
const aside = () => host.querySelector<HTMLElement>('aside[data-side-panel]');
const tree = () => host.querySelector<HTMLElement>('ul[aria-label="项目页面"]')!;
const button = (label: string, scope: ParentNode = host) => scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const click = (el: HTMLElement) => act(() => el.click());
const back = () => act(() => history.back());
const detailTitle = () => aside()?.querySelector('[aria-hidden="false"] > article h3')?.textContent;
const rendered = (text: string) => vi.waitFor(() => expect(detailTitle()).toBe(text));

async function mount(path?: string, compact = false) {
  if (path) {
    restoreDetail();
    history.replaceState(null, '', path);
  }
  await act(() => {
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    root.render(<QueryClientProvider client={cache}>
      <LayoutProvider value={compact ? 'compact' : 'regular'}><AppShell /></LayoutProvider>
    </QueryClientProvider>);
  });
}

beforeEach(async () => {
  setAllNodes(true);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
  notifyManager.setScheduler(queueMicrotask);
  localStorage.clear();
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  dir = await mkdtemp(join(tmpdir(), '.detail-'));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  const configuration = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig: configuration });
  service = new TicketRouterService(dir, configuration, await fixedBudget(), runtime);
  rpc = new RpcRouter();
  registerTicketHandlers(rpc, service, runtime, configuration);
  ({ epic, story, sibling, task } = TicketBoard.run(dir, false, board => {
    const epic = board.create({ type: 'epic', title: 'Report planning' }).key;
    const story = board.create({ type: 'story', parent: epic, title: 'Export report' }).key;
    const sibling = board.create({ type: 'story', parent: epic, title: 'Preview report' }).key;
    const task = board.create({ title: 'Write CSV' }).key;
    board.move(task, 'in_progress', 'router');
    board.addSession(task, { sessionId: 'first-run', kind: 'worker', model: 'example/test', status: 'completed' }, 'session');
    return { epic, story, sibling, task };
  }));
  const { token } = await api.ticket.attachment.upload({ name: 'notes.txt', data: Buffer.from('Report file content').toString('base64') });
  await api.ticket.update({ key: task, uploads: [token] });
  cache.setQueryData(['shell', 'settings'], { service: { workspace: { generation } } });
  await primeBoard();
});

async function primeBoard() {
  cache.setQueryData(ticketSummaryKey(generation), await api.ticket.summaries());
  cache.setQueryData(['workspace', generation, 'intent-tree', { includeArchived: false }], await api.ticket.tree({ includeArchived: false }));
}

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  restoreDetail();
  cache.clear();
  await service.stop();
  await rm(dir, { recursive: true, force: true });
  notifyManager.setScheduler(defaultScheduler);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('opens and expands a split link, returning to the same tree with its scroll anchor and focus', async () => {
  const BrowserObserver = ResizeObserver;
  let notifyScroller: (() => void) | undefined;
  vi.stubGlobal('ResizeObserver', class extends BrowserObserver {
    constructor(private readonly report: ResizeObserverCallback) { super(report); }
    override observe(target: Element, options?: ResizeObserverOptions) {
      if (target.hasAttribute('data-page-scroller')) notifyScroller = () => this.report([], this);
      super.observe(target, options);
    }
  });
  await mount('/projects?layout=regular');
  const originalTree = tree();
  await click(button(`展开 ${epic}`));
  const opener = button(`打开 ${story}`);
  const scroller = opener.closest<HTMLElement>('[data-page-scroller]')!;
  const row = opener.closest<HTMLElement>('[data-intent-row]')!;
  // Model the row moving down as the rows above it wrap in a narrower column.
  let width = 1000;
  scroller.scrollTop = 200;
  vi.spyOn(scroller, 'clientWidth', 'get').mockImplementation(() => width);
  vi.spyOn(scroller, 'offsetWidth', 'get').mockImplementation(() => width);
  vi.spyOn(scroller, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, width, 500));
  vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, (width < 672 ? 350 : 250) - scroller.scrollTop, width, 35));
  function reflow(next: number) {
    width = next;
    notifyScroller!();
    expect(row.getBoundingClientRect().top).toBe(50);
  }
  const start = history.length;
  await click(opener);
  await rendered('Export report');
  expect(location.search).toBe(`?layout=regular&ticket=${story}`);
  expect(history.length).toBe(start + 1);
  reflow(560);
  const detail = aside();
  await click(button('全屏展开'));
  expect(location.pathname + location.search).toBe(`/ticket/${story}?layout=regular`);
  expect(history.length).toBe(start + 2);
  expect(aside()).toBe(detail);
  expect(aside()?.hasAttribute('data-panel-fullscreen')).toBe(true);
  reflow(1000);
  await back();
  expect(location.pathname).toBe('/projects');
  expect(location.search).toBe(`?layout=regular&ticket=${story}`);
  expect(aside()?.hasAttribute('data-panel-fullscreen')).toBe(false);
  reflow(560);
  await click(button('全屏展开'));
  await click(button('还原宽度'));
  expect(location.search).toBe(`?layout=regular&ticket=${story}`);
  await click(button('全屏展开'));
  await click(button('关闭详情'));
  expect(aside()).toBeNull();
  reflow(1000);
  expect(scroller.scrollTop).toBe(200);
  expect(location.search).toBe('?layout=regular');
  expect(tree()).toBe(originalTree);
  expect(button(`折叠 ${epic}`).getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(opener);
});

it('replaces the split ticket when selecting three rows in succession', async () => {
  await mount('/projects');
  await click(button(`展开 ${epic}`));
  await click(button(`打开 ${epic}`));
  const length = history.length;
  await click(button(`打开 ${story}`));
  await click(button(`打开 ${sibling}`));
  await rendered('Preview report');
  expect(location.search).toBe(`?ticket=${sibling}`);
  expect(history.length).toBe(length);
  await back();
  expect(aside()).toBeNull();
  expect(location.search).toBe('');
});

it('closes an overlay before stepping back and ignores Escape during typing and composition', async () => {
  await mount('/projects');
  if (button(`展开 ${epic}`)) await click(button(`展开 ${epic}`));
  await click(button(`打开 ${story}`));
  await rendered('Export report');
  await click(button('编辑标题', aside()!));
  const editor = aside()!.querySelector<HTMLInputElement>('input[aria-label="单据标题"]')!;
  function escape(target: EventTarget, isComposing = false) {
    return act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing })); });
  }
  await act(() => editor.focus());
  await escape(editor);
  await act(() => editor.blur());
  await escape(document.body, true);
  expect(aside()).not.toBeNull();
  await click(button('新建单据'));
  const dialogSelector = '[role="dialog"][data-open]';
  const dialog = document.querySelector(dialogSelector)!;
  expect(dialog).not.toBeNull();
  await escape(dialog);
  expect(document.querySelector(dialogSelector)).toBeNull();
  expect(aside()).not.toBeNull();
  await click(button('全屏展开'));
  await escape(document.body);
  expect(location.pathname).toBe('/projects');
  expect(aside()).not.toBeNull();
  await escape(document.body);
  expect(aside()).toBeNull();
});

it.each(['story', 'task', 'missing', 'story on a phone'] as const)('opens a copied fullscreen link for a %s and returns to its list', async kind => {
  const compact = kind === 'story on a phone';
  const planning = compact || kind === 'story';
  const key = planning ? story : kind === 'task' ? task : 'TKT-999';
  await mount(`/ticket/${key}`, compact);
  if (compact) {
    await vi.waitFor(() => expect(host.querySelector('.mobile-stack-layer[aria-hidden="false"] h3')?.textContent).toBe('Export report'));
    await back();
    expect(host.querySelector('.mobile-stack-layer[aria-hidden="false"]')).toBeNull();
  } else if (kind === 'missing') {
    await vi.waitFor(() => expect(aside()?.textContent).toContain(`未找到单据 ${key}`));
    await click([...aside()!.querySelectorAll('button')].find(el => el.textContent === '返回上一页')!);
  } else {
    await rendered(kind === 'story' ? 'Export report' : 'Write CSV');
    await click(button(kind === 'story' ? '还原宽度' : '关闭详情'));
  }
  expect(location.pathname).toBe(planning ? '/projects' : '/work');
  expect(aside()).toBeNull();
});

it('opens each breadcrumb ancestor and locates a nested Story from the work page', async () => {
  const nested = await api.ticket.create({ type: 'story', parent: story, title: 'Format report' });
  const bug = await api.ticket.create({ type: 'bug', project: 'reports/export', parent: nested.key, title: 'Fix header' });
  await primeBoard();
  for (const key of [epic, story, nested.key, bug.key]) {
    cache.setQueryData(['workspace', generation, 'ticket', key], await api.ticket.get({ key }));
  }
  toggleNode('project:', false);
  await mount(`/work?ticket=${bug.key}`);
  const path = () => aside()!.querySelector<HTMLElement>('nav[aria-label="单据路径"]')!;
  const parents = () => [...path().querySelectorAll<HTMLButtonElement>('[data-property="parent"]')];
  expect(path().textContent).toBe(`reports/export/${epic}/${story}/${nested.key}/${bug.key}`);
  expect(button('复制单号', path()).textContent).toBe(bug.key);
  expect(button('在项目页面中查看')).toBeNull();
  await click(parents()[0]);
  expect(detailTitle()).toBe('Report planning');
  expect(button('在项目页面中查看', aside()!.querySelector('header')!)).toBeTruthy();
  await back();
  await click(parents()[1]);
  expect(detailTitle()).toBe('Export report');
  expect(parents().map(el => el.textContent)).toEqual([epic]);
  await back();
  await click(parents()[2]);
  expect(detailTitle()).toBe(nested.title);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
  const locate = button('在项目页面中查看', aside()!);
  expect(locate.getAttribute('aria-description')).toBe('在项目页面中查看');
  await click(locate);
  expect(location.pathname + location.search).toBe('/projects');
  expect(aside()).toBeNull();
  for (const label of ['无项目 项目', epic, story]) expect(button(`折叠 ${label}`, tree()).getAttribute('aria-expanded')).toBe('true');
  const row = button(`打开 ${nested.key}`, tree()).closest<HTMLElement>('[data-intent-row]')!;
  expect(scroll.mock.calls[scroll.mock.contexts.indexOf(row)]).toEqual([{ block: 'center' }]);
  expect(row.dataset.highlighted).toBe('true');
  await act(() => { vi.advanceTimersByTime(2000); });
  expect(row.dataset.highlighted).toBeUndefined();
});

it.each(['compact', 'narrow', 'fullscreen'] as const)('reveals the project tree from the %s ticket header', async layout => {
  const compact = layout === 'compact';
  if (layout === 'narrow') vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
  cache.setQueryData(['workspace', generation, 'ticket', story], await api.ticket.get({ key: story }));
  await mount(`/projects?ticket=${story}`, compact);
  if (layout === 'fullscreen') await click(button('全屏展开'));
  const layer = compact ? host.querySelector('.mobile-stack-layer[aria-hidden="false"]') : aside();
  await click(button('在项目页面中查看', layer!.querySelector('header')!));
  expect(location.pathname + location.search).toBe(layout === 'fullscreen' ? `/projects?ticket=${story}` : '/projects');
  expect(tree().closest('[hidden], [inert]')).toBeNull();
  expect(tree().querySelector('[data-highlighted="true"]')?.textContent).toContain('Export report');
});

it.each(['done', 'cancelled'] as const)('reveals an archived %s Story in the project tree', async to => {
  await api.ticket.transition({ key: story, to, reason: 'Archived report' });
  await primeBoard();
  cache.setQueryData(['workspace', generation, 'ticket', story], await api.ticket.get({ key: story }));
  await mount('/projects');
  await act(() => {
    openSidePanel({ view: 'ticket', generation, ticketKey: story });
  });
  expect(button(`打开 ${story}`, tree())).toBeNull();
  const detail = aside()!;
  await click(button('在项目页面中查看', detail));
  expect(aside()).toBe(detail);
  expect(location.search).toBe(`?ticket=${story}`);
  expect(button('显示已归档').getAttribute('aria-pressed')).toBe('true');
  await act(async () => { await cache.refetchQueries({ queryKey: ['workspace', generation, 'intent-tree', { includeArchived: true }] }, { cancelRefetch: false }); });
  expect(button(`打开 ${story}`, tree()).closest('[data-highlighted="true"]')).toBeTruthy();
});

it('keeps the outer ticket address while opening related tickets, sessions and attachments, including after a reload', async () => {
  await mount('/projects');
  await click(button(`打开 ${epic}`));
  await rendered('Report planning');
  await click([...aside()!.querySelectorAll<HTMLButtonElement>('li > button')].find(el => el.textContent?.includes(story))!);
  await rendered('Export report');
  expect(location.search).toBe(`?ticket=${epic}`);
  await vi.waitFor(() => expect(aside()?.querySelector('[aria-label="单据路径"]')).toBeTruthy());
  await click(aside()!.querySelector<HTMLButtonElement>('[data-property="parent"]')!);
  await rendered('Report planning');
  await click(button('返回', aside()!));
  await rendered('Export report');
  await back();
  await rendered('Report planning');

  await act(() => root.unmount());
  root = createRoot(host);
  await mount(`/work?ticket=${task}`);
  await rendered('Write CSV');
  expect(button('在项目页面中查看', aside()!)).toBeNull();
  const openSection = (label: string) => click([...aside()!.querySelectorAll<HTMLElement>('[role="tab"]')].find(el => el.textContent?.startsWith(label))!);
  await openSection('会话');
  await vi.waitFor(() => expect(aside()?.querySelector('[aria-label="会话记录"] button')).not.toBeNull());
  await click(aside()!.querySelector<HTMLButtonElement>('[aria-label="会话记录"] button')!);
  expect(aside()?.getAttribute('data-side-panel')).toBe('transcript');
  expect(aside()?.querySelector('header')?.textContent).toContain('编码 · Write CSV');
  await click(button('返回', aside()!));
  expect(aside()!.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toMatch(/^会话/);
  await openSection('附件');
  await click(aside()!.querySelector<HTMLButtonElement>('[aria-label="附件文件"] button')!);
  await rendered('notes.txt');
  expect(location.search).toBe(`?ticket=${task}`);

  await act(() => root.unmount());
  restoreDetail();
  root = createRoot(host);
  await mount();
  await rendered('notes.txt');
  await vi.waitFor(() => expect(aside()?.textContent).toContain('Report file content'));
  await back();
  await rendered('Write CSV');
  await back();
  expect(aside()).toBeNull();
  expect(location.pathname + location.search).toBe('/work');
});
