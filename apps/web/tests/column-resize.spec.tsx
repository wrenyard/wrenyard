// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://127.0.0.1:1/projects"}
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { KNOWN_SHORTCUTS } from '../src/shell-contract';
import { AppShell } from '../src/renderer/app/AppShell';
import { ShellColumns } from '../src/renderer/app/ShellColumns';
import { GLOBAL_COMMANDS } from '../src/renderer/lib/commands';
import { shell, useShellPage } from '../src/renderer/lib/desktop';
import { getCurrentLocation, navigate, useCurrentLocation, useNavLocation } from '../src/renderer/lib/navigation';
import { closeSidePanel, getSidePanelState, openSidePanel, pushSidePanel } from '../src/renderer/lib/side-panel';
import { ticketSummaryKey } from '../src/renderer/lib/ticket-queries';
import { ticketQueueRow } from '@wrenyard/protocol/workspace';
import { WorkQueue } from '../src/renderer/pages/board/WorkQueue';
import { groupWork, type BoardTicket } from '../src/renderer/pages/board/model';

vi.mock('../src/renderer/lib/web-transport', async original => ({
  ...await original<typeof import('../src/renderer/lib/web-transport')>(),
  followWebEvents: async () => {},
  webRpc: async () => { throw new Error('Unexpected network request'); },
}));

const ticket: BoardTicket = {
  key: 'TKT-1', type: 'task', title: 'Export CSV', status: 'todo', priority: 'medium', project: 'reports',
  acceptance: null, meta: null, labels: [], assignee: null, parent: null, blocks: [], blocked_by: [],
  blocked_reason: null, resolution: null, spec_paths: [], comment_count: 0, updated_at: '2026-01-01T00:00:00Z',
  spec_summary: { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 },
};
let host: HTMLDivElement;
let root: Root;
let cache: QueryClient;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  closeSidePanel();
  localStorage.clear();
  history.replaceState(null, '', '/projects');
  await navigate('projects');
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  cache = new QueryClient();
});

afterEach(async () => {
  await act(() => root.unmount());
  closeSidePanel();
  cache.clear();
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Source: left-column persistence specification. Channel and work widths must not share state.
it('remembers channel and work left-column widths independently across page switches and reloads', async () => {
  const available = 1200;
  const observers = new Map<Element, Set<ResizeObserverCallback>>();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(element: Element) {
      if (!observers.has(element)) observers.set(element, new Set());
      observers.get(element)!.add(this.callback);
    }
    disconnect() { for (const callbacks of observers.values()) callbacks.delete(this.callback); }
  });
  const bounds = (element: HTMLElement) => {
    const width = (available - 1) * Number(host.querySelector<HTMLElement>('#directory')?.style.flexGrow || 0) / 100;
    if (element.id === 'directory') return new DOMRect(0, 0, width, 600);
    if (element.id === 'directory-divider') return new DOMRect(width, 0, 1, 600);
    if (element.id === 'main') return new DOMRect(width + 1, 0, available - 1 - width, 600);
    return new DOMRect(0, 0, available, 600);
  };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) { return bounds(this); });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return bounds(this).width; });
  vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) { return bounds(this).left; });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return bounds(this).width; });

  localStorage.setItem('wrenyard.channel-directory-width', '280');
  localStorage.setItem('wrenyard.work-queue-width', '340');
  const renderColumns = async (page: 'channel' | 'work') => {
    await act(async () => { root.render(<ShellColumns page={page} open={false} fullscreen={false} directoryOpen
      directory={<div />} main={<div />} detail={() => null} workEmpty={<div />} parkedPage={<div />} />); });
    await act(async () => {});
  };
  const width = () => Math.round(bounds(host.querySelector<HTMLElement>('#directory')!).width);

  await renderColumns('channel');
  expect(width()).toBe(280);
  expect(localStorage.getItem('wrenyard.channel-directory-width')).toBe('280');
  expect(localStorage.getItem('wrenyard.work-queue-width')).toBe('340');
  await renderColumns('work');
  expect(width()).toBe(340);
  expect(localStorage.getItem('wrenyard.channel-directory-width')).toBe('280');
  expect(localStorage.getItem('wrenyard.work-queue-width')).toBe('340');
  await renderColumns('channel');
  expect(width()).toBe(280);
  expect(localStorage.getItem('wrenyard.channel-directory-width')).toBe('280');
  expect(localStorage.getItem('wrenyard.work-queue-width')).toBe('340');
  await act(() => root.unmount());
  root = createRoot(host);
  await renderColumns('work');
  expect(width()).toBe(340);
  expect(localStorage.getItem('wrenyard.channel-directory-width')).toBe('280');
  expect(localStorage.getItem('wrenyard.work-queue-width')).toBe('340');
});

// Source: top bar and split layout unification specification (TSL_1).
it('keeps explicit page restoration after removing back and forward actions', async () => {
  const restore = vi.fn((state: Record<string, string>) => state.category === 'usage');
  function Target() {
    useNavLocation({ category: 'usage' }, restore);
    return null;
  }
  function Shell() {
    const page = useShellPage();
    const location = useCurrentLocation();
    return <>{page === 'settings' && <Target />}
      <output>{JSON.stringify(location)}</output></>;
  }
  await act(() => root.render(<Shell />));
  for (const label of ['后退', '前进']) {
    expect(KNOWN_SHORTCUTS.some(shortcut => shortcut.title === label)).toBe(false);
    expect(GLOBAL_COMMANDS.some(command => command.title === label)).toBe(false);
  }
  await act(() => navigate('settings', { category: 'usage' }));
  expect(restore).toHaveBeenLastCalledWith({ category: 'usage' });
  const current = { page: 'settings', state: { category: 'usage' } };
  expect(JSON.parse(host.querySelector('output')!.textContent!)).toEqual(current);
  await act(() => navigate('settings', { category: 'missing' }));
  expect(restore.mock.calls).toEqual([[{ category: 'usage' }], [{ category: 'missing' }]]);
  expect(getCurrentLocation()).toEqual(current);
  expect(JSON.parse(host.querySelector('output')!.textContent!)).toEqual(current);
});

// Source: three-column workbench spec §4.5.
it('places creation and collapse in the work queue header', async () => {
  await act(() => root.render(<QueryClientProvider client={cache}>
    <WorkQueue tickets={[ticket]} work={groupWork([ticket])} generation={1} onCollapse={() => {}} />
  </QueryClientProvider>));
  const controls = [...host.querySelectorAll('[data-page="work"] header button')];
  expect(controls.map(el => el.getAttribute('aria-label'))).toEqual(['新建单据', '收起工作队列']);
  await act(() => (controls[0] as HTMLButtonElement).click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('新建单据');
});

// Source: three-column workbench spec §§3.2 and 6, adjustable split and single detail header.
it('resizes the detail with mouse and arrow keys and remembers its width after switching to one pane', async () => {
  let available = 1200;
  let height = 600;
  const observers = new Map<Element, Set<ResizeObserverCallback>>();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(element: Element) {
      if (!observers.has(element)) observers.set(element, new Set());
      observers.get(element)!.add(this.callback);
    }
    unobserve(element: Element) { observers.get(element)?.delete(this.callback); }
    disconnect() { for (const callbacks of observers.values()) callbacks.delete(this.callback); }
  });
  // Happy DOM has no layout engine. Supply geometry while keeping the real splitter and event handlers.
  const group = () => host.querySelector<HTMLElement>('[data-slot="resizable-panel-group"]')!;
  const mainWidth = () => (available - 1) * (Number(group()?.querySelector<HTMLElement>('#main')?.style.flexGrow) || 56) / 100;
  function bounds(element: HTMLElement) {
    switch (element.id) {
      case 'main': return new DOMRect(0, 0, mainWidth(), 600);
      case 'detail-divider': return new DOMRect(mainWidth(), 0, 1, 600);
      case 'detail': return new DOMRect(mainWidth() + 1, 0, available - mainWidth() - 1, 600);
      default: return new DOMRect(0, 0, available, height);
    }
  }
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) { return bounds(this); });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return bounds(this).width; });
  vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) { return bounds(this).left; });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return bounds(this).width; });
  cache.setQueryData(ticketSummaryKey(0), [ticketQueueRow(ticket)]);
  await act(() => root.render(<QueryClientProvider client={cache}><AppShell /></QueryClientProvider>));
  const open = () => act(() => openSidePanel({ view: 'ticket', ticketKey: ticket.key, generation: 0 }));
  const detail = () => host.querySelector('aside[data-side-panel]');
  expect(detail()).toBeNull();
  await open();
  expect(group().contains(detail())).toBe(true);
  const separator = () => group().querySelector<HTMLElement>('[role="separator"][aria-label="调整详情宽度"]')!;
  const percentage = () => Number(group().querySelector<HTMLElement>('#detail')?.style.flexGrow);
  expect(separator()).not.toBeNull();
  expect(detail()?.querySelector('header button[aria-label="全屏展开"]')).not.toBeNull();
  expect(percentage()).toBe(44);
  await act(() => { separator().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true })); });
  expect(percentage()).toBe(49);
  // Happy DOM does not reflect ARIA attributes onto their IDL properties.
  Object.defineProperty(separator(), 'ariaDisabled', { get() { return this.getAttribute('aria-disabled'); } });
  const x = separator().getBoundingClientRect().left;
  const pointer = (type: string, clientX: number, buttons: number) => new PointerEvent(type, {
    clientX, clientY: 100, button: 0, buttons, pointerType: 'mouse', pointerId: 1, bubbles: true, cancelable: true,
  });
  const down = pointer('pointerdown', x + 0.5, 1);
  await act(() => { separator().dispatchEvent(down); });
  expect(down.defaultPrevented).toBe(true);
  await act(() => { separator().dispatchEvent(pointer('pointermove', x - 48, 1)); });
  await act(() => { separator().dispatchEvent(pointer('pointerup', x - 48, 0)); });
  const preferred = percentage();
  expect(preferred).toBeGreaterThan(49);
  const address = location.href;
  function resize(width: number, nextHeight = 600) {
    return act(() => {
      available = width;
      height = nextHeight;
      const entry = { target: group(), contentRect: bounds(group()), borderBoxSize: [] } as unknown as ResizeObserverEntry;
      for (const callback of [...observers.get(group())!]) callback([entry], {} as ResizeObserver);
    });
  }
  await resize(1024, 1800);
  expect(separator()).toBeNull();
  expect(detail()?.hasAttribute('data-panel-fullscreen')).toBe(true);
  expect(detail()?.querySelector('header button[aria-label="返回"]')).not.toBeNull();
  expect(detail()?.querySelector('header button[aria-label="全屏展开"]')).toBeNull();
  expect(location.href).toBe(address);
  await act(() => pushSidePanel({ view: 'transcript', ticketKey: ticket.key, generation: 0, sessionId: 'nested' }));
  expect(getSidePanelState().stack).toHaveLength(2);
  await act(() => detail()?.querySelector<HTMLButtonElement>('header button[aria-label="返回"]')?.click());
  expect(getSidePanelState().stack).toHaveLength(1);
  expect(detail()).not.toBeNull();
  await act(() => detail()?.querySelector<HTMLButtonElement>('header button[aria-label="返回"]')?.click());
  expect(detail()).toBeNull();
  await open();
  await resize(1200);
  expect(separator()).not.toBeNull();
  expect(detail()?.querySelector('header button[aria-label="全屏展开"]')).not.toBeNull();
  await act(() => detail()?.querySelector<HTMLButtonElement>('header button[aria-label="全屏展开"]')?.click());
  await resize(1024, 1800);
  expect(detail()?.querySelector('header button[aria-label="还原宽度"]')).toBeNull();
  await act(() => detail()?.querySelector<HTMLButtonElement>('header button[aria-label="返回"]')?.click());
  expect(detail()).toBeNull();
  await open();
  await resize(1200);
  expect(percentage()).toBeCloseTo(preferred);
  await act(() => closeSidePanel());
  expect(detail()).toBeNull();
  await act(() => root.unmount());
  root = createRoot(host);
  await act(() => root.render(<QueryClientProvider client={cache}><AppShell /></QueryClientProvider>));
  await open();
  expect(percentage()).toBeCloseTo(preferred);
});

it.each([
  { name: 'landscape tablet work', page: 'work', width: 1120, height: 820, split: true },
  { name: 'landscape tablet projects', page: 'projects', width: 1120, height: 820, split: true },
  { name: 'portrait display work', page: 'work', width: 1024, height: 1800, split: true },
  { name: 'portrait display projects', page: 'projects', width: 1024, height: 1800, split: false },
  { name: 'wide portrait display projects', page: 'projects', width: 1200, height: 1800, split: true },
  { name: 'minimum landscape work', page: 'work', width: 860, height: 600, split: true },
  { name: 'minimum landscape projects', page: 'projects', width: 860, height: 600, split: true },
  { name: 'narrow work', page: 'work', width: 859, height: 600, split: false },
  { name: 'narrow projects', page: 'projects', width: 859, height: 600, split: false },
] as const)('opens a ticket with the right columns: $name', async ({ page, width, height, split }) => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(height);
  cache.setQueryData(ticketSummaryKey(0), [ticketQueueRow(ticket)]);
  await navigate(page);
  await act(() => root.render(<QueryClientProvider client={cache}><AppShell /></QueryClientProvider>));
  await act(() => openSidePanel({ view: 'ticket', ticketKey: ticket.key, generation: 0 }));
  const list = () => host.querySelector(`[data-shell-column="${page === 'work' ? 'queue' : 'projects'}"]`);
  const detail = () => host.querySelector('aside[data-side-panel="ticket"]');
  const back = () => detail()?.querySelector<HTMLButtonElement>('header button[aria-label="返回"]');
  expect(detail()).not.toBeNull();
  expect(detail()?.hasAttribute('data-panel-fullscreen')).toBe(!split);
  expect(list() !== null).toBe(split);
  if (split) return expect(back()).toBeFalsy();
  await act(() => back()!.click());
  expect(detail()).toBeNull();
  expect(list()).not.toBeNull();
});
