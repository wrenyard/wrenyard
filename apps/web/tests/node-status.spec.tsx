// @vitest-environment happy-dom
// Source: 2026-12-09 unified peer view and layered transport spec, section 6 (2026-12-10 simplification): the bottom-left
// entry opens a status popover with the primary version and a dot and name for each device. Only the transport
// is simulated; this file sends no network request.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { NodeState } from '../src/renderer/lib/node-transport';

/** A simulated transport: the node list it reports changes only through `report`. */
const simulated = vi.hoisted(() => {
  let nodes: NodeState[] = [];
  let mesh = false;
  const listeners = new Set<() => void>();
  const transport = {
    nodes: () => nodes,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    primary: () => nodes.find(node => node.isSelf && node.online) ?? nodes.find(node => node.online),
    refresh: vi.fn(async () => nodes),
    meshEnabled: () => mesh,
    defaultBase: () => nodes.find(node => node.online)?.base ?? 'http://127.0.0.1:47821',
  };
  return { transport, report(next: NodeState[], meshEnabled = mesh) { nodes = next; mesh = meshEnabled; for (const listener of listeners) listener(); } };
});
vi.mock('../src/renderer/lib/node-transport', () => ({ ...simulated, NodeOfflineError: class NodeOfflineError extends Error {} }));
vi.mock('@/renderer/lib/desktop', () => ({ shell: undefined, onAppearanceChanged: vi.fn(), copyText: vi.fn() }));

import { ConnectionMenu } from '../src/renderer/app/ConnectionMenu';
import { readProfiles } from '../src/renderer/lib/connection-profiles';
import { settingsForCategory } from '../src/renderer/pages/settings/model/registry';
import { SettingRow } from '../src/renderer/pages/settings/components/SettingRow';

const local = 'http://127.0.0.1:47821';
const profileKey = 'wrenyard.connection.profiles';
const node = (name: string, extra: Partial<NodeState>): NodeState => ({ name, online: true, isSelf: false, ...extra });
/** An online node on `route`; the loopback route is this device's own daemon. */
const online = (name: string, route: NodeState['route'], extra: Partial<NodeState> = {}) => node(name, { online: true, route, isSelf: route === 'local', ...extra });
const offline = (name: string, extra: Partial<NodeState> = {}) => node(name, { online: false, isSelf: false, ...extra });

let host: HTMLDivElement;
let root: Root;
let cache: QueryClient;
let reload: ReturnType<typeof vi.spyOn>;
let assign: ReturnType<typeof vi.spyOn>;

const trigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="节点状态"]')!;
const panel = () => document.querySelector<HTMLElement>('[data-slot="popover-content"]');
const rows = () => [...panel()!.querySelectorAll<HTMLLIElement>('ul[aria-label="节点列表"] li')];
const entry = (name: string) => rows().find(row => row.getAttribute('aria-label')?.split(' · ')[0] === name)!;
const labels = () => rows().map(row => row.getAttribute('aria-label'));
const dotIs = (element: Element, onlineDot: boolean) =>
  element.querySelector('[data-device-dot]')?.classList.contains(onlineDot ? 'bg-success' : 'bg-muted-foreground/50') === true;

async function renderMenu(rail = true) {
  await act(() => root.render(<QueryClientProvider client={cache}><ConnectionMenu rail={rail} /></QueryClientProvider>));
}
async function open() {
  await act(async () => {
    trigger().click();
    await new Promise(resolve => setTimeout(resolve, 10));
  });
  expect(panel()).toBeTruthy();
}
/** The pointer comes to rest on the entry: Base UI opens a hover popover once the pointer has rested on it. */
async function hover() {
  await act(async () => {
    for (const type of ['pointerover', 'mouseenter', 'mousemove']) {
      trigger().dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse' }));
    }
    await new Promise(resolve => setTimeout(resolve, 400));
  });
  expect(panel()).toBeTruthy();
}
async function leave() {
  await act(async () => {
    for (const type of ['pointerout', 'mouseleave']) {
      trigger().dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse', relatedTarget: document.body }));
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  });
  expect(panel()).toBeNull();
}
async function renderConnectionSettings() {
  await act(() => root.render(<QueryClientProvider client={cache}>
    {settingsForCategory('connection').map(definition => <SettingRow key={definition.id} definition={definition} />)}
  </QueryClientProvider>));
}
function enter(input: Element, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
/** Change what the simulated transport reports after the first render. */
async function report(next: NodeState[], meshEnabled?: boolean) {
  await act(async () => { simulated.report(next, meshEnabled); });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // The transport is simulated: nothing in this file may reach the network.
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected fetch'); }));
  localStorage.clear(); sessionStorage.clear();
  reload = vi.spyOn(window.location, 'reload').mockImplementation(() => undefined);
  assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  cache.clear();
  document.body.innerHTML = '';
  simulated.transport.refresh.mockClear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('shows the online dot on the rail and the primary version inside the popover', async () => {
  simulated.report([online('A', 'local', { version: '2.0.30', latencyMs: 12, base: local }), offline('B', { seenAt: Date.now() - 3_600_000 })]);
  await renderMenu();
  const entry = trigger();
  expect(dotIs(entry, true)).toBe(true);
  expect(entry.textContent).toBe('');
  await open();
  expect(panel()?.textContent).toContain('v2.0.30');
  expect(entry.querySelector('strong, svg')).toBeNull();
  expect(entry.getAttribute('aria-description')).toBe('在线 · v2.0.30');
});

it('turns the dot grey and keeps it green while any node is online, whatever node is primary', async () => {
  simulated.report([offline('A'), offline('B')]);
  await renderMenu();
  expect(dotIs(trigger(), false)).toBe(true);
  expect(trigger().textContent).toBe('');
  expect(trigger().getAttribute('aria-description')).toBe('离线');
  // Only another device online: the dot is green and its version is the one shown.
  await report([offline('A'), online('B', 'direct', { version: 'v2.0.31' })]);
  expect(dotIs(trigger(), true)).toBe(true);
  expect(trigger().textContent).toBe('');
  expect(trigger().getAttribute('aria-description')).toBe('在线 · v2.0.31');
});

it('keeps the node name as the only row text and hides stale or missing routes', async () => {
  simulated.report([
    online('A', 'local', { version: '2.0.30', latencyMs: 12, base: local }),
    online('C', 'direct', { version: 'v2.0.31', latencyMs: 240, base: 'https://c.example' }),
    online('D', 'mesh', { version: '2.0.29', latencyMs: 410, base: 'https://relay.example/n/D' }),
    offline('B', { route: 'lan', version: '2.0.28', seenAt: Date.now() - 2 * 3_600_000 }),
  ]);
  await renderMenu();
  await open();
  expect(labels()).toEqual(['A · 在线', 'C · 在线', 'D · 在线', 'B · 离线']);
  for (const name of ['A', 'C', 'D']) expect(dotIs(entry(name), true)).toBe(true);
  expect(dotIs(entry('B'), false)).toBe(true);
  for (const row of rows()) {
    expect(row.textContent).toBe(row.getAttribute('aria-label')!.split(' · ')[0]);
  }
  expect(panel()!.querySelector('[data-slot="popover-title"], [data-slot="badge"]')).toBeNull();
  expect(panel()!.textContent).toBe('v2.0.30ACDB');
  expect(entry('B').querySelector('svg')).toBeNull();
  await report([online('A', undefined)]);
  expect(entry('A').querySelector('svg')).toBeNull();
});

it('opens on hover, closes when the pointer leaves, and probes the nodes again each time it opens', async () => {
  simulated.report([online('A', 'local', { version: '2.0.30' }), offline('B')]);
  await renderMenu();
  expect(panel()).toBeNull();
  await hover();
  expect(labels()).toEqual(['A · 在线', 'B · 离线']);
  await leave();
  expect(panel()).toBeNull();
  await hover();
  expect(labels()).toEqual(['A · 在线', 'B · 离线']);
  expect(simulated.transport.refresh).toHaveBeenCalledTimes(2);
});

it('opens and closes on tap or click without any switch, address or token control, and a node row click changes no connection', async () => {
  simulated.report([online('A', 'local', { version: '2.0.30', base: local }), online('B', 'direct', { version: '2.0.30', base: 'https://b.example' })]);
  await renderMenu();
  expect(trigger().getAttribute('aria-expanded')).toBe('false');
  await open();
  expect(trigger().getAttribute('aria-expanded')).toBe('true');
  expect(panel()!.querySelectorAll('button, input, textarea, select, a, [aria-pressed]')).toHaveLength(0);
  const primary = simulated.transport.primary();
  const refreshes = simulated.transport.refresh.mock.calls.length;
  await act(async () => { entry('B').click(); entry('A').click(); });
  expect(entry('A').tagName).toBe('LI');
  expect(panel()).toBeTruthy();
  expect(simulated.transport.primary()).toBe(primary);
  expect(simulated.transport.refresh).toHaveBeenCalledTimes(refreshes);
  expect(trigger().getAttribute('aria-description')).toBe('在线 · v2.0.30');
  await act(async () => { trigger().click(); await new Promise(resolve => setTimeout(resolve, 10)); });
  expect(trigger().getAttribute('aria-expanded')).toBe('false');
  expect(panel()).toBeNull();
  expect(localStorage.getItem(profileKey)).toBeNull();
  expect(reload).not.toHaveBeenCalled();
  expect(assign).not.toHaveBeenCalled();
});

// The loopback base, its registered tunnel and the compat entry all answer for A; the transport reports one node.
it('lists a node once however many routes reach it', async () => {
  simulated.report([online('A', 'local', { version: '2.0.30' }), online('B', 'direct', { version: '2.0.30' })]);
  await renderMenu();
  await open();
  expect(labels()).toEqual(['A · 在线', 'B · 在线']);
  expect(dotIs(entry('A'), true)).toBe(true);
});

it('shows the empty state while no node is known, keeping offline nodes listed while the entry reads offline', async () => {
  simulated.report([offline('A'), offline('B')]);
  await renderMenu();
  expect(trigger().getAttribute('aria-description')).toBe('离线');
  await open();
  expect(panel()!.querySelector('[data-node-empty]')).toBeNull();
  expect(labels()).toEqual(['A · 离线', 'B · 离线']);
  await report([]);
  expect(labels()).toEqual([]);
  expect(panel()!.querySelector('[data-node-empty]')?.textContent).toBe('暂无可用节点');
});

// Kept from the former device switcher spec: the entry keeps showing the version; an older node may report none.
it('retains the version in the mobile settings entry and omits it when the primary node did not report one', async () => {
  simulated.report([online('studio-pc', 'local', { version: '2.0.13', latencyMs: 5 }), online('office-mac', 'direct', { version: 'v2.0.14', latencyMs: 80 }),
    online('older-pc', 'direct', { latencyMs: 30 })]);
  await renderMenu(false);
  expect(trigger().getAttribute('aria-description')).toBe('在线 · v2.0.13');
  expect(trigger().textContent).toBe('v2.0.13');
  await open();
  expect(labels()).toEqual(['studio-pc · 在线', 'office-mac · 在线', 'older-pc · 在线']);
  expect(panel()!.textContent).toContain('v2.0.13');
  expect(panel()!.textContent).not.toContain('v2.0.14');
  // A node without a version can still be the primary: the entry is then a bare green dot.
  await report([online('older-pc', 'local', { latencyMs: 2 })]);
  expect(trigger().getAttribute('aria-description')).toBe('在线');
  expect(trigger().textContent).toBe('');
  expect(dotIs(trigger(), true)).toBe(true);
});

it('shows a read-only node table and the mesh status in the settings connection section', async () => {
  const nodes = [online('A', 'local', { version: '2.0.30', latencyMs: 12, base: local }), offline('B', { version: '2.0.29', seenAt: Date.now() - 2 * 3_600_000 })];
  simulated.report(nodes, true);
  await renderConnectionSettings();
  const section = host.querySelector<HTMLElement>('[data-setting-id="connection.nodes"]')!;
  const cells = () => [...section.querySelectorAll('tbody tr')].map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent));
  expect([...section.querySelectorAll('th')].map(head => head.textContent)).toEqual(['名称', '线路', '地址', '版本', '延迟']);
  expect(cells()).toEqual([['A', '本机直连', local, 'v2.0.30', '12 ms'], ['B', '离线', '—', 'v2.0.29', '—']]);
  expect(section.textContent).toContain('自组网：已开启');
  expect(section.querySelector('input, button, select')).toBeNull();
  await report(nodes, false);
  expect(section.textContent).toContain('自组网：未开启');
  await report([online('B', 'direct', { version: '2.0.30', latencyMs: 300, base: 'https://b.example' })]);
  expect(cells()).toEqual([['B', '公网直连', 'https://b.example', 'v2.0.30', '300 ms']]);
  await report([]);
  expect(section.textContent).toContain('暂无可用节点');
  expect(section.querySelector('table')).toBeNull();
});

// Source: 2026-12-11 stable node identity spec, section 8.1: two devices may share a name, and the settings table then tells them apart.
it('tells two devices of the same name apart in the settings node table by the first eight characters of their identity', async () => {
  const first = '01234567-89ab-4cde-8f01-23456789abcd';
  const second = 'fedcba98-7654-4321-8fed-cba987654321';
  simulated.report([online('studio', 'local', { nodeId: first, base: local }), offline('studio', { nodeId: second }), online('office', 'direct', { nodeId: '11111111-2222-4333-8444-555555555555' })]);
  await renderConnectionSettings();
  const names = () => [...host.querySelectorAll('[data-setting-id="connection.nodes"] tbody tr td:first-child')].map(cell => cell.textContent);
  expect(names()).toEqual(['studio01234567', 'studiofedcba98', 'office']);
});

it('adds and removes custom nodes in the settings form, announcing each save without reloading the page', async () => {
  const oldNode = 'https://old.example.org';
  const newNode = 'https://new.example.org';
  localStorage.setItem(profileKey, JSON.stringify({ remotes: [{ url: oldNode, token: 'old-test-token' }] }));
  await renderConnectionSettings();
  const section = host.querySelector<HTMLElement>('[data-setting-id="connection.custom"]')!;
  const listed = () => [...section.querySelectorAll('ul[aria-label="自定义节点"] code')].map(code => code.textContent);
  const announced = vi.fn();
  window.addEventListener('web-profiles-changed', announced);
  try {
    expect(listed()).toEqual([oldNode]);
    expect(section.textContent).not.toContain('old-test-token');
    const form = section.querySelector('form')!;
    await act(() => { enter(form.querySelector('[aria-label="地址"]')!, newNode); enter(form.querySelector('[aria-label="令牌"]')!, 'new-test-token'); });
    await act(() => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    expect(listed()).toEqual([oldNode, newNode]);
    expect(readProfiles()).toEqual({ remotes: [{ url: oldNode, token: 'old-test-token' }, { url: newNode, token: 'new-test-token' }] });
    expect(announced).toHaveBeenCalledTimes(1);
    expect(section.querySelector<HTMLInputElement>('[aria-label="令牌"]')!.value).toBe('');
    await act(() => section.querySelector<HTMLButtonElement>(`[aria-label="删除 ${oldNode}"]`)!.click());
    expect(listed()).toEqual([newNode]);
    expect(readProfiles()).toEqual({ remotes: [{ url: newNode, token: 'new-test-token' }] });
    expect(announced).toHaveBeenCalledTimes(2);
    // An address with a query is a valid URL the form accepts, and the node check refuses it with a reason; the next save clears the notice.
    const form2 = section.querySelector('form')!;
    await act(() => { enter(form2.querySelector('[aria-label="地址"]')!, 'https://node.example.org/?token=inline'); });
    await act(() => form2.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    expect(section.querySelector('[role="alert"]')?.textContent).toContain('请输入有效的 HTTP(S) 地址');
    await act(() => section.querySelector<HTMLButtonElement>(`[aria-label="删除 ${newNode}"]`)!.click());
    expect(section.querySelector('[role="alert"]')).toBeNull();
    expect(listed()).toEqual([]);
  } finally { window.removeEventListener('web-profiles-changed', announced); }
  expect(reload).not.toHaveBeenCalled();
  expect(assign).not.toHaveBeenCalled();
});
