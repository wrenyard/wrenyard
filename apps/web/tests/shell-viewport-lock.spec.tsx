// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://app.wrenyard.com/work"}
// Source: the December 2026 decision that the browser never scrolls the app shell. A hidden box is
// still a scroll container, so a scrollIntoView() or a focused control inside a column could scroll
// html, body, #root or a panel wrapper and push the app up, with no way to scroll it back.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { AppShell } from '../src/renderer/app/AppShell';
import { closeSidePanel, openSidePanel, toggleSidePanelFullscreen } from '../src/renderer/lib/side-panel';

vi.hoisted(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // No network for the whole file: data requests stay pending and the health probe never leaves.
  vi.stubGlobal('fetch', () => new Promise<Response>(() => {}));
});

// Mount the real shell without the bridge's event stream.
const fakeBridge = vi.hoisted(() => {
  const off = () => () => {};
  const bridge = { platform: 'darwin', getDaemon: async () => ({}), navigate: async () => {},
    onViewChanged: (cb: (page: string) => void) => { cb('work'); return off(); },
    getActivityStatus: async () => ({ sampledAt: '', stale: false, tasks: [] }) };
  return () => ({ shell: bridge, onViewChanged: off, onAppearanceChanged: off, useShellPage: () => 'work' });
});
vi.mock('../src/renderer/lib/desktop', fakeBridge);
vi.mock('@/renderer/lib/desktop', fakeBridge);

// happy-dom replaces the global URL class, so resolve source files from the directory name.
const source = (file: string) => readFileSync(join(import.meta.dirname, '../src/renderer', file), 'utf8');
const scrollContainer = /^overflow-(?:[xy]-)?(?:auto|scroll|hidden)$/;

/** Declarations of the one `selector { … }` rule in a stylesheet. */
function rule(css: string, selector: string) {
  const pattern = selector.replace(/[.*+?^${}()|[\]\\#]/g, '\\$&');
  return new RegExp(`(?:^|\\n)\\s*${pattern}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? '';
}

/** Class tokens and inline values that turn a box into a scroll container. */
function scrollContainers(element: HTMLElement) {
  const tokens = [...element.classList].filter(token => scrollContainer.test(token));
  const inline = [element.style.overflow, element.style.overflowX, element.style.overflowY]
    .filter(value => /^(?:auto|scroll|hidden)$/.test(value));
  return [...tokens, ...inline.map(value => `overflow:${value}`)];
}

let root: HTMLElement;
let host: Root;

afterEach(async () => {
  if (host) await act(() => host!.unmount());
  closeSidePanel();
});

async function mountShell() {
  root = document.body.appendChild(document.createElement('div'));
  root.id = 'root';
  host = createRoot(root);
  await act(async () => { host!.render(<QueryClientProvider client={new QueryClient()}><AppShell /></QueryClientProvider>); });
  await act(async () => { openSidePanel({ view: 'ticket', ticketKey: 'TKT-1', generation: 1 }); });
}

/** Every box from `start` up to html. */
function* shellChain(start: HTMLElement) {
  for (let element: HTMLElement | null = start; element; element = element.parentElement) {
    yield element;
    if (element === document.documentElement) return;
  }
}

/** A browser may only scroll a box that is a scroll container; none may sit above a column scroller. */
function expectNoScrollContainer(start: HTMLElement) {
  for (const element of shellChain(start)) {
    expect(scrollContainers(element), `${element.tagName}.${element.className}`).toEqual([]);
  }
}

it('clips overflow on html, body and #root instead of hiding it', () => {
  const css = source('globals.css');
  for (const selector of ['html', 'body', '#root']) {
    const declarations = rule(css, selector);
    expect(declarations, selector).toMatch(/\boverflow:\s*clip;/);
    expect(declarations, selector).not.toMatch(/\boverflow(?:-[xy])?:\s*(?:auto|scroll|hidden)\b/);
  }
  // body is no longer a scroll container that ends scroll chains, so the viewport takes over on phones.
  expect(css).toContain('[data-layout="compact"] { overscroll-behavior: none; }');
});

it('offers no scroll container between a column scroller and the viewport', async () => {
  await mountShell();
  const shell = root.querySelector<HTMLElement>('[data-app-shell]')!;
  expect(shell.classList).toContain('overflow-clip');
  const detail = shell.querySelector<HTMLElement>('aside[data-side-panel]')!;
  expect(detail.classList).toContain('overflow-clip');
  // react-resizable-panels wraps each column and writes its own inline `overflow`; the wrapper is the
  // box that must clip, and so is the group around the columns.
  const columns = [...shell.querySelectorAll<HTMLElement>('[data-shell-column]')];
  expect(columns.length).toBeGreaterThan(0);
  for (const column of columns) {
    expect((column.firstElementChild as HTMLElement).style.overflow).toBe('clip');
    expect(column.parentElement!.style.overflow).toBe('clip');
  }
  for (const start of [detail, ...columns.map(column => column.firstElementChild as HTMLElement)]) expectNoScrollContainer(start);
});

it('starts the regular shell with a full-width opaque strip that only iOS standalone shows', async () => {
  await mountShell();
  const strip = root.querySelector<HTMLElement>('[data-app-shell]')!.firstElementChild!;
  expect(strip.hasAttribute('data-shell-top-edge')).toBe(true);
  for (const token of ['hidden', 'bg-surface-shell']) expect(strip.classList).toContain(token);
  expect(strip.nextElementSibling?.hasAttribute('data-shell-content')).toBe(true);
});

it('keeps the viewport roots in place when a column reveals or focuses a control', async () => {
  await mountShell();
  // The work canvas header carries no controls until the ticket loads; the fullscreen header does.
  await act(async () => { toggleSidePanelFullscreen(); });
  const shell = root.querySelector<HTMLElement>('[data-app-shell]')!;
  const detail = shell.querySelector<HTMLElement>('aside[data-side-panel]')!;
  const target = detail.querySelector<HTMLElement>('button')!;
  act(() => { target.scrollIntoView({ block: 'start' }); target.focus(); });
  expect(document.activeElement).toBe(target);
  // The reveal ends at the column: nothing from the detail frame up to html may scroll.
  expectNoScrollContainer(detail);
  // happy-dom lays nothing out, so these values rest on the structure checked above; they pin the
  // contract for a run in a real browser.
  for (const element of [document.documentElement, document.body, root, shell]) {
    expect(element.scrollTop).toBe(0);
  }
});
