import React, { act, useSyncExternalStore, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SHELL_PAGE, isShellPage, type ShellPage } from '../src/shell-contract';
import { LayoutProvider, layoutOverrideFromSearch, resolveShellLayout } from '../src/renderer/lib/layout';
import { bootViewport, viewportMetrics } from '../src/renderer/lib/viewport';
import { EDGE_SWIPE_GUARD_PX, isLeftEdgeTouch, recordMobileDestination, stackHistoryPlan } from '../src/renderer/lib/mobile-stack';
import { backSidePanel, closeSidePanel, openSidePanel, pushSidePanel, getSidePanelState } from '../src/renderer/lib/side-panel';
import { isMobilePrimaryRoot } from '../src/renderer/app/mobile/MobileShell';
import { MobileTopBar } from '../src/renderer/app/mobile/MobileTopBar';
import { MobileTabBar, shouldRenderTabBar } from '../src/renderer/app/mobile/MobileTabBar';
import { MobileStackView } from '../src/renderer/app/mobile/MobileStackView';

// Test mobile navigation without starting the bridge's event stream.
const fakeBridge = vi.hoisted(() => {
  const off = () => () => {};
  const bridge = { platform: 'darwin', getDaemon: async () => ({}), navigate: async () => {},
    onViewChanged: (cb: (page: string) => void) => { cb('work'); return off(); },
    getActivityStatus: async () => ({ sampledAt: '', stale: false, tasks: [] }) };
  return () => ({ shell: bridge, onViewChanged: off, onAppearanceChanged: off, useShellPage: () => 'work' });
});
vi.mock('../src/renderer/lib/desktop', fakeBridge);
vi.mock('@/renderer/lib/desktop', fakeBridge);

const compact = (children: ReactNode) => renderToStaticMarkup(<LayoutProvider value="compact">{children}</LayoutProvider>);
const source = (file: string) => readFileSync(new URL(`../src/renderer/${file}`, import.meta.url), 'utf8');

// Source: 2026-12-02-wrenyard-v2-mobile-iphone-responsive-ui.md §6.
describe('MOB_1a safe areas and the keyboard viewport', () => {
  it('starts edge to edge with a zoomable device-width viewport that resizes for the keyboard', () => {
    const viewport = source('index.html').match(/<meta name="viewport"[^>]+>/)![0];
    for (const token of ['width=device-width', 'viewport-fit=cover', 'interactive-widget=resizes-content']) expect(viewport).toContain(token);
    expect(viewport).not.toMatch(/maximum-scale|user-scalable=no/);
  });
  afterEach(() => vi.unstubAllGlobals());
  it.each([
    { standalone: true, displayStandalone: false, iosStandalone: true },
    { standalone: false, displayStandalone: true, iosStandalone: true },
    { standalone: false, displayStandalone: false, iosStandalone: false },
    { standalone: undefined, displayStandalone: true, iosStandalone: false },
    { standalone: undefined, displayStandalone: false, iosStandalone: false },
  ])('keeps cover and sets the iOS marker for navigator.standalone=$standalone and display-mode standalone=$displayStandalone', ({ standalone, displayStandalone, iosStandalone }) => {
    const { document } = new Window();
    document.head.innerHTML = source('index.html').match(/<meta name="viewport"[^>]+>/)![0];
    const viewport = document.querySelector('meta')!;
    const initial = viewport.content;
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', { navigator: { standalone }, matchMedia: (query: string) => ({ matches: query === '(display-mode: standalone)' && displayStandalone }) });
    bootViewport();
    expect(viewport.content).toBe(initial);
    expect(document.documentElement.hasAttribute('data-ios-standalone')).toBe(iosStandalone);
  });
  it('sizes the root to the visible height and uses safe insets and accessible input sizes', () => {
    const css = source('globals.css');
    expect(css).toMatch(/#root\s*\{[^}]*var\(--app-height, 100dvh\)/);
    expect(css).not.toMatch(/#root\s*\{[^}]*(?:--app-height\s*:|100s?vh)/);
    for (const edge of ['top', 'bottom', 'left', 'right']) expect(css).toContain(`env(safe-area-inset-${edge}`);
    expect(css).toMatch(/\[data-layout="compact"\] :is\(input, textarea, select\)\s*\{ font-size: 16px/);
    expect(css).toMatch(/@media \(hover: none\)\s*\{ \[data-hover-reveal\]/);
  });
  it('excludes address bar changes and accounts for an offset visual viewport', () => {
    const metrics = (height: number, offsetTop = 0) => viewportMetrics({ innerHeight: 844, visualViewport: { height, offsetTop } });
    expect(metrics(508)).toEqual({ appHeight: 508, keyboardInset: 336, keyboardOpen: true });
    expect(metrics(800)).toEqual({ appHeight: 800, keyboardInset: 44, keyboardOpen: false });
    expect(metrics(700, 25).keyboardOpen).toBe(false);
    expect(metrics(700, 24).keyboardOpen).toBe(true);
    expect(viewportMetrics({ innerHeight: 844, visualViewport: null })).toEqual({ appHeight: 844, keyboardInset: 0, keyboardOpen: false });
  });
});

it.each([false, true])('MTB_1a keeps title and actions together below the safe inset (scrolled=%s)', scrolled => {
  const document = new Window().document;
  document.body.innerHTML = compact(<MobileTopBar canBack title="频道" action={<button>新建频道</button>} scrolled={scrolled} />);
  const header = document.querySelector('header')!;
  const row = header.querySelector('[data-mobile-title]')!.parentElement!;
  expect(header.classList.contains('mobile-top-bar')).toBe(true);
  expect(header.classList.contains('pt-(--safe-top)')).toBe(true);
  expect(header.classList.contains('bg-surface-shell')).toBe(true);
  expect(header.className).not.toMatch(/backdrop-|gradient/);
  expect(row.parentElement).toBe(header);
  expect(row.classList.contains('min-h-(--mobile-topbar-height)')).toBe(true);
  expect(Array.from(row.querySelectorAll('button'), button => button.getAttribute('aria-label') ?? button.textContent)).toEqual(['返回', '新建频道']);
});

it('keeps the opaque header at the iOS standalone viewport edge even with a zero top inset', () => {
  const header = source('globals.css').match(/html\[data-ios-standalone\]\[data-layout="compact"\] \.mobile-top-bar\s*\{([^}]*)\}/)?.[1];
  expect(header).toContain('position: sticky');
  expect(header).toContain('top: 0');
});

it('keeps an opaque strip thick enough for WebKit to sample above the regular iOS standalone shell', () => {
  const css = source('globals.css');
  const regular = (selector: string) => css.split(`html[data-ios-standalone][data-layout="regular"] ${selector} {`)[1]?.split('}')[0];
  const strip = regular('[data-shell-top-edge]');
  for (const style of ['display: block', 'position: sticky', 'top: 0']) expect(strip).toContain(style);
  // WebKit skips surfaces up to 10px thick, and the top inset can be zero.
  expect(Number(strip?.match(/height: calc\(env\(safe-area-inset-top, 0px\) \+ (\d+)px\)/)?.[1])).toBeGreaterThan(10);
  expect(regular('[data-shell-content] > *')).toContain('padding-block: 0 max(8px, env(safe-area-inset-bottom, 0px))');
});

// Source: 2026-12-02-wrenyard-v2-mobile-iphone-responsive-ui.md §§5, 7.
describe('MOB_1b compact layout and navigation', () => {
  it('resolves the first frame from the width, with overrides only for a full browser shell', () => {
    for (const width of [375, 430, 767]) expect(resolveShellLayout({ width })).toBe('compact');
    expect(resolveShellLayout({ width: 768 })).toBe('regular');
    expect(resolveShellLayout({ width: 1280, override: 'compact' })).toBe('compact');
    expect(resolveShellLayout({ width: 375, override: 'regular' })).toBe('regular');
    expect(layoutOverrideFromSearch('?layout=compact')).toBe('compact');
    expect(layoutOverrideFromSearch('?layout=small')).toBeNull();
  });
  it('renders four ordered touch targets, one current page and a capped unfinished count badge', () => {
    const html = compact(<MobileTabBar page="work" unfinishedWorkCount={5} reviewCount={3} unreadChannels={2} />);
    expect(html).toContain('<nav aria-label="主导航"');
    expect(html).toContain('grid-cols-4');
    const buttons = html.match(/<button\b[^]*?<\/button>/g)!;
    expect(buttons).toHaveLength(4);
    ['工作', '项目', '频道', '自动化'].forEach((label, i) => {
      expect(buttons[i]).toContain(label); expect(buttons[i]).toContain('min-h-11');
      expect(buttons[i].includes('aria-current="page"')).toBe(i === 0);
    });
    expect(buttons[0]).toContain('>5<');
    expect(buttons[0]).toContain('bg-warning');
    expect(buttons[0]).toContain('aria-description="5 项未完成，含 3 项需关注"');
    expect(buttons[2]).toContain('aria-description="2 个未读频道"');
    expect(buttons[2]).toContain('data-entry-dot="channel"');
    expect(compact(<MobileTabBar page="projects" unfinishedWorkCount={120} />)).toContain('>99+<');
    expect(compact(<MobileTabBar page="projects" unfinishedWorkCount={0} />)).not.toContain('data-entry-badge');

  });
  it('only shows bottom navigation on a compact root with the keyboard closed', () => {
    const root = { layout: 'compact', keyboardOpen: false, stackDepth: 0, conversationOpen: false } as const;
    expect(shouldRenderTabBar(root)).toBe(true);
    for (const change of [{ layout: 'regular' }, { keyboardOpen: true }, { stackDepth: 1 }, { conversationOpen: true }] as const) expect(shouldRenderTabBar({ ...root, ...change })).toBe(false);
  });
  it('provides a large back button only when there is a parent page', () => {
    const html = compact(<MobileTopBar canBack page="projects" />);
    expect(html).toMatch(/<button[^>]*aria-label="返回"[^>]*size-11/);
    expect(html).not.toContain('app-region');
    expect(compact(<MobileTopBar canBack={false} page="projects" />)).not.toContain('<button');
  });
});

// Source: 2026-12-02-wrenyard-v2-mobile-iphone-responsive-ui.md §8.
describe('MOB_1c full-screen stack and back gestures', () => {
  it('renders the title of the newest detail and returns to the parent one level at a time', () => {
    closeSidePanel();
    openSidePanel({ view: 'ticket', generation: 1, ticketKey: 'TEST-1' });
    pushSidePanel({ view: 'ticket', generation: 1, ticketKey: 'TEST-2' });
    const { stack } = getSidePanelState();
    const html = compact(<MobileStackView stack={stack} renderEntry={entry => entry.id} />);
    expect(html).toContain('<section aria-label="单据工作台 · TEST-2"');
    expect(html).toContain('aria-label="返回"'); expect(html).not.toContain('role="tablist"');
    backSidePanel(); expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: 'TEST-1' });
    backSidePanel(); expect(getSidePanelState().view).toBeNull(); expect(backSidePanel).not.toThrow();
  });
  it('plans exactly the depth difference for pushes and programmatic closes', () => {
    expect(stackHistoryPlan(0, 2)).toEqual({ kind: 'push', count: 2 });
    expect(stackHistoryPlan(2, 1)).toEqual({ kind: 'pop', count: 1 }); expect(stackHistoryPlan(1, 1)).toEqual({ kind: 'none' });
  });
  it.each([
    { label: 'work root', state: { page: 'work' as const, conversationOpen: false, categoryOpen: false, stackDepth: 0, activityOpen: false }, expected: true },
    { label: 'projects root', state: { page: 'projects' as const, conversationOpen: false, categoryOpen: false, stackDepth: 0, activityOpen: false }, expected: true },
    { label: 'channel directory root', state: { page: 'channel' as const, conversationOpen: false, categoryOpen: false, stackDepth: 0, activityOpen: false }, expected: true },
    { label: 'channel conversation', state: { page: 'channel' as const, conversationOpen: true, categoryOpen: false, stackDepth: 0, activityOpen: false }, expected: false },
    { label: 'dm conversation', state: { page: 'dm' as const, conversationOpen: true, categoryOpen: false, stackDepth: 0, activityOpen: false }, expected: false },
    { label: 'ticket detail stack', state: { page: 'work' as const, conversationOpen: false, categoryOpen: false, stackDepth: 1, activityOpen: false }, expected: false },
    { label: 'activity overlay', state: { page: 'projects' as const, conversationOpen: false, categoryOpen: false, stackDepth: 0, activityOpen: true }, expected: false },
    { label: 'settings directory', state: { page: 'settings' as const, conversationOpen: false, categoryOpen: false, stackDepth: 0, activityOpen: false }, expected: false },
    { label: 'settings category', state: { page: 'settings' as const, conversationOpen: false, categoryOpen: true, stackDepth: 0, activityOpen: false }, expected: false },
    { label: 'agents page', state: { page: 'agents' as const, conversationOpen: false, categoryOpen: false, stackDepth: 0, activityOpen: false }, expected: false },
  ])('classifies primary root edge-swipe guard eligibility for $label', ({ state, expected }) => {
    expect(isMobilePrimaryRoot(state)).toBe(expected);
  });
  it('detects left-edge touches within the guard zone and sets overscroll-behavior-x: none for primary roots', () => {
    expect(EDGE_SWIPE_GUARD_PX).toBe(24);
    for (const x of [0, 12, 24]) expect(isLeftEdgeTouch(x)).toBe(true);
    for (const x of [-1, 25, 120]) expect(isLeftEdgeTouch(x)).toBe(false);
    const css = source('globals.css');
    expect(css).toContain('[data-layout="compact"][data-mobile-primary-root]');
    expect(css).toContain('overscroll-behavior-x: none;');
  });
  it('does not append history entries from recordMobileDestination on primary root pages', () => {
    const win = new Window({ url: 'https://app.wrenyard.com/work' });
    vi.stubGlobal('window', win);
    vi.stubGlobal('history', win.history);
    const pushSpy = vi.spyOn(win.history, 'pushState');
    const replaceSpy = vi.spyOn(win.history, 'replaceState');
    try {
      recordMobileDestination(1, 'work');
      recordMobileDestination(1, 'projects');
      recordMobileDestination(1, 'channel');
      recordMobileDestination(1, 'work', { page: 'channel', id: 'ch-1' }, 'appearance');
      expect(pushSpy).not.toHaveBeenCalled();
      expect(replaceSpy).not.toHaveBeenCalled();
      expect(win.history.length).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// Source: 2026-12-03-wrenyard-v2-fix-mobile-back-scroll-lock-and-swipe-route.md §验收与形式化单测 (MNR_1a, MNR_1b).
describe('MNR_1 returning from a Story or Epic detail', () => {
  afterEach(() => { vi.useRealTimers(); closeSidePanel(); });

  it('MNR_1a contains overscroll per axis so a sideways or content-sized box hands a vertical drag to the list behind it', () => {
    const css = source('globals.css');
    expect(css).toContain('[data-layout="compact"] .overflow-auto { overscroll-behavior: contain; }');
    expect(css).toContain('[data-layout="compact"] .overflow-x-auto { overscroll-behavior-x: contain; }');
    expect(css).toContain('[data-layout="compact"] .overflow-y-auto { overscroll-behavior-y: contain; }');
    expect(css).not.toContain(':is(.overflow-auto, .overflow-y-auto, .overflow-x-auto) { overscroll-behavior: contain; }');
    // The intent tree grows with its rows; only the page scroller carries it vertically.
    const tree = source('pages/board/IntentTree.tsx');
    expect(tree).not.toMatch(/\bmax-h-/);
    expect(tree).not.toMatch(/\boverflow-(?:[xy]-)?(?:auto|scroll)\b/);
    // WAS_1e keeps the tree on the page surface. Only compact titles always truncate.
    expect(tree).toMatch(/<span className=\{cn\([^}]*\bcompact\s*\?\s*'truncate'\s*:\s*'break-words @2xl\/main:truncate'\)\}>\{node\.title\}<\/span>/);
    expect(source('app/mobile/MobileStackView.tsx')).not.toContain('history.back'); expect(source('app/mobile/MobileShell.tsx')).not.toContain('onTouch');
  });

  /** The page routing of `lib/web-bridge.ts`: the URL names the page, a page-level popstate re-reads it. */
  function phone(url = 'https://app.wrenyard.com/') {
    const win = new Window({ url });
    for (const key of ['window', 'document', 'navigator', 'history', 'location', 'HTMLElement', 'Element', 'Node', 'Event', 'PopStateEvent',
      'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'MutationObserver']) {
      Object.defineProperty(globalThis, key, { value: key === 'window' ? win : (win as unknown as Record<string, unknown>)[key], configurable: true, writable: true });
    }
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    function pageFromUrl(): ShellPage {
      const page = win.location.pathname.slice(1);
      return isShellPage(page) ? page : DEFAULT_SHELL_PAGE;
    }
    let page = pageFromUrl();
    const listeners = new Set<() => void>();
    const publish = () => { for (const listener of listeners) listener(); };
    win.addEventListener('popstate', event => { if (event.state?.wyStack !== undefined) return; page = pageFromUrl(); publish(); });
    return { win, pageStore: { get: () => page, subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; } },
      /** `shell.navigate`: a page switch is one URL entry. */
      go(next: ShellPage) { if (next !== page) win.history.pushState(null, '', `/${next}`); page = next; publish(); } };
  }

  it.each((['projects', 'work'] as const).flatMap(source => (['button', 'edge swipe'] as const).map(exit => [source, exit] as const)))(
    'MNR_1a/1b leaves %s through the %s with one traversal: source page, unlocked list at its scroll position, no leftover layer', async (source, exit) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { win, pageStore, go } = phone();
      const { createRoot } = await import('react-dom/client');
      const { MobileShell, useShellStack } = await import('../src/renderer/app/mobile/MobileShell');
      const { MobileStackView } = await import('../src/renderer/app/mobile/MobileStackView');
      const { openSidePanel, useSidePanelState } = await import('../src/renderer/lib/side-panel');
      const workspace = { location: undefined, selectedId: undefined, generation: 1, reviewCount: 0, channels: { isError: false }, bots: { isError: false }, select: async () => {} } as unknown as Parameters<typeof MobileShell>[0]['workspace'];
      function Frame() {
        const page = useSyncExternalStore(pageStore.subscribe, pageStore.get, pageStore.get);
        const panel = useSidePanelState();
        const navigation = useShellStack(page, workspace, true);
        return <>
          <MobileStackView stack={panel.stack} renderEntry={entry => <p>{entry.id}</p>} />
          <MobileShell page={page} workspace={workspace} navigation={navigation}><ol id="list">{Array.from({ length: 40 }, (_, index) => <li key={index}>{index}</li>)}</ol></MobileShell>
        </>;
      }
      go('channel'); go(source);
      const container = win.document.createElement('div');
      win.document.body.append(container);
      const root = createRoot(container);
      const cache = new QueryClient();
      await act(async () => { root.render(<QueryClientProvider client={cache}><LayoutProvider value="compact"><Frame /></LayoutProvider></QueryClientProvider>); });
      const list = container.querySelector<HTMLElement>('#list')!;
      const shell = () => container.querySelector<HTMLElement>('.h-full.bg-surface-canvas')!;
      const layers = () => container.querySelectorAll('.mobile-stack-layer');
      list.scrollTop = 240;
      expect(shell().hasAttribute('inert')).toBe(false); expect(layers()).toHaveLength(0);
      // A channel tab sits one entry further back: the detail is a stack layer recorded above the source page,
      // so leaving it must consume exactly one traversal and never reach that channel entry.
      await act(async () => { openSidePanel({ view: 'ticket', generation: 1, ticketKey: 'TEST-7' }); });
      expect(win.history.length).toBe(4); expect(win.history.state).toMatchObject({ wyStack: 1, wyLocation: { page: source } });
      expect(shell().hasAttribute('inert')).toBe(true); expect(layers()).toHaveLength(1);
      expect(container.querySelector<HTMLButtonElement>('.mobile-stack-layer button[aria-label="返回"]')).not.toBeNull();
      if (exit === 'edge swipe') {
        await act(() => pushSidePanel({ view: 'transcript', generation: 1, ticketKey: 'TEST-7', sessionId: 'worker' }));
        expect(win.history.state).toMatchObject({ wyStack: 2 });
        await act(() => win.history.back());
        expect(win.history.state).toMatchObject({ wyStack: 1 });
        expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: 'TEST-7' });
      }
      const length = win.history.length;
      // The top bar and the system edge swipe traverse the same browser history.
      await act(async () => { if (exit === 'button') container.querySelector<HTMLButtonElement>('.mobile-stack-layer button[aria-label="返回"]')!.click(); else win.history.back(); });
      expect(pageStore.get()).toBe(source); expect(win.location.pathname).toBe(`/${source}`);
      expect(win.history.state).toBeNull(); expect(win.history.length).toBe(length);
      expect(getSidePanelState().stack).toEqual([]); expect(getSidePanelState().view).toBeNull();
      expect(shell().hasAttribute('inert')).toBe(false);
      expect(container.querySelector('#list')).toBe(list); expect(list.scrollTop).toBe(240);
      await act(async () => { vi.advanceTimersByTime(400); });
      expect(layers()).toHaveLength(0); expect(container.querySelector('.fixed.inset-0')).toBeNull();
      expect(win.history.length).toBe(length); expect(win.history.state).toBeNull();
      await act(async () => { root.unmount(); });
      cache.clear();
  });
});
