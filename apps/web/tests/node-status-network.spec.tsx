// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://app.wrenyard.com/"}
// Source: 2026-12-09 unified peer view and layered transport spec, sections 4.2, 4.3 and 6 (2026-12-10 simplification), and the
// 2026-12-11 stable node identity spec, section 8.1: the bottom-left entry shows an online dot and the primary version, and
// its overlay lists the devices the transport knows, including the ones this browser remembers offline; there is no
// selected device and no reload.
// This is the former device switcher spec, rewritten without the switch: only `fetch` is simulated, so the entry, the
// overlay and the settings connection section run on the real transport. Plain rendering of the overlay is covered by
// node-status.spec.tsx.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/renderer/lib/desktop', () => ({ shell: undefined, onAppearanceChanged: vi.fn(), copyText: vi.fn() }));

type Reply = () => Response;

const hostedPage = 'https://app.wrenyard.com';
const hosted = 'https://api.wrenyard.com';
const local = 'http://127.0.0.1:47821';
const profileKey = 'wrenyard.connection.profiles';
const meshKey = 'wrenyard.mesh.nodes';
/** The identity of a device in the scripted answers: a well-formed `nodeId` per name, so one name is one device. */
const nodeIdOf = (name: string) => {
  const hex = Array.from(name.toLowerCase()).map(char => char.charCodeAt(0).toString(16).padStart(2, '0')).join('').padEnd(12, '0');
  return `${hex.slice(0, 8)}-0000-4000-8000-${hex.slice(0, 12)}`;
};
const health = (envName: string, version = '2.0.0', extra: object = {}): Reply => () =>
  Response.json({ ok: true, web: { enabled: true }, nodeId: nodeIdOf(envName), envName, version, ...extra });
const offline = (): Reply => () => { throw new Error('Connection refused'); };

let host: HTMLDivElement;
let root: Root;
let cache: QueryClient;
let reload: ReturnType<typeof vi.spyOn>;
let transports: { stop(): void }[] = [];

/** A fresh module graph per scenario: the caches are read and the first probe round starts when the module loads. */
async function setup(options: { url?: string; cache?: Record<string, unknown>; probes: Record<string, Reply>; tickets?: Record<string, Reply> }) {
  vi.resetModules();
  window.happyDOM.setURL(options.url ?? `${hostedPage}/`);
  localStorage.clear(); sessionStorage.clear();
  for (const [key, value] of Object.entries(options.cache ?? {})) localStorage.setItem(key, JSON.stringify(value));
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/api/rpc') && init?.method === 'POST') {
      const { method } = JSON.parse(String(init.body));
      if (method === 'project.catalog') return Response.json({ result: [] });
      const tickets = options.tickets?.[new URL(url).origin];
      if (method === 'ticket.list' && tickets) return tickets();
    }
    const base = Object.keys(options.probes).find(candidate => url === `${candidate}/api/health`);
    if (!base) throw new Error(`Unexpected fetch ${url}`);
    return options.probes[base]!();
  });
  vi.stubGlobal('fetch', fetchMock);
  reload = vi.spyOn(window.location, 'reload').mockImplementation(() => undefined);
  const { transport } = await import('../src/renderer/lib/node-transport');
  transports.push(transport);
  await transport.refresh();
  const profiles = await import('../src/renderer/lib/connection-profiles');
  const { ConnectionMenu } = await import('../src/renderer/app/ConnectionMenu');
  await act(() => root.render(<QueryClientProvider client={cache}><ConnectionMenu /></QueryClientProvider>));
  return { profiles, transport, fetchMock };
}

const trigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="节点状态"]')!;
const panel = () => document.querySelector<HTMLElement>('[data-slot="popover-content"]')!;
const entries = () => [...panel().querySelectorAll<HTMLLIElement>('ul[aria-label="节点列表"] li')];
const nameOf = (entry: HTMLElement) => entry.getAttribute('aria-label')?.split(' · ')[0];
const entry = (name: string) => entries().find(item => nameOf(item) === name);
const listedNames = () => entries().map(nameOf);

async function open() {
  await act(async () => {
    trigger().click();
    await new Promise(resolve => setTimeout(resolve, 10));
  });
  expect(panel()).toBeTruthy();
}
/** Wait until `name` is the primary node, or no node is, and the entry has re-rendered for it; the entry itself shows only a dot and a version. */
async function settle(transport: { primary(): { name: string } | undefined }, name: string | undefined) {
  await vi.waitFor(() => expect(transport.primary()?.name).toBe(name));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  transports = [];
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(async () => {
  await act(() => root.unmount());
  for (const transport of transports) transport.stop();
  host.remove();
  cache.clear();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('shows the hosted node as primary on a hosted page while the loopback node is offline', async () => {
  const { fetchMock, transport } = await setup({ probes: { [hosted]: health('office-mac'), [local]: offline() } });
  expect(fetchMock).toHaveBeenCalledWith(`${hosted}/api/health`, expect.objectContaining({ mode: 'cors', credentials: 'include' }));
  expect(fetchMock).toHaveBeenCalledWith(`${local}/api/health`, expect.objectContaining({ mode: 'cors', credentials: 'omit' }));
  await settle(transport, 'office-mac');
  expect(trigger().querySelector('[data-device-dot]')?.classList.contains('bg-success')).toBe(true);
  expect(trigger().textContent).toBe('v2.0.0');
  expect(trigger().getAttribute('aria-description')).toBe('在线 · v2.0.0');
});

it('takes the loopback node as primary once it answers, without saving a selection or reloading', async () => {
  const { profiles, transport } = await setup({ probes: { [hosted]: health('office-mac'), [local]: health('studio-pc') } });
  await settle(transport, 'studio-pc');
  expect(trigger().getAttribute('aria-description')).toBe('在线 · v2.0.0');
  await open();
  // The device is remembered under its identity, with the name it answers with.
  expect(JSON.parse(localStorage.getItem(meshKey)!)[nodeIdOf('studio-pc')]).toMatchObject({ name: 'studio-pc', route: 'local', base: local });
  // Both devices are listed online under their names; the entry no longer says which one is primary.
  expect(listedNames()).toEqual(['studio-pc', 'office-mac']);
  expect(entry('studio-pc')?.getAttribute('aria-label')).toBe('studio-pc · 在线');
  expect(entry('office-mac')?.getAttribute('aria-label')).toBe('office-mac · 在线');
  expect(localStorage.getItem(profileKey)).toBeNull();
  expect(reload).not.toHaveBeenCalled();
  expect(profiles.readProfiles()).toEqual({ remotes: [] });
});

// Regression: a successful health probe can hide a blocked RPC before the peer has any snapshot.
it('warns about a blocked peer while showing the local copy and clears the warning on RPC recovery', async () => {
  const copy = { key: 'EX-1', type: 'task', env: 'Peer', title: 'Local copy' };
  let blocked = true;
  const { transport } = await setup({ probes: { [local]: health('Main'), [hosted]: health('Peer') }, tickets: {
    [local]: () => Response.json({ result: [copy] }),
    [hosted]: () => blocked ? new Response(null, { status: 403 }) : Response.json({ result: [{ ...copy, title: 'Live' }] }),
  } });
  await act(async () => { expect(await transport.invoke('ticket.list')).toMatchObject([copy]); });
  expect(trigger().querySelector('[data-device-dot]')?.classList.contains('bg-warning')).toBe(true);
  expect(trigger().textContent).toContain('RPC 不可达');
  await open(); // Opening the menu probes health again.
  expect(entry('Peer')?.textContent).toContain('RPC 不可达');
  expect(entry('Peer')?.getAttribute('aria-label')).toBe('Peer · RPC 不可达');
  expect(entry('Peer')?.lastElementChild?.getAttribute('title')).toBe('公网直连');
  expect(entry('Peer')?.querySelector('[data-device-dot]')?.classList.contains('bg-warning')).toBe(true);
  expect(entry('Main')?.getAttribute('aria-label')).toBe('Main · 在线');

  blocked = false;
  await act(async () => { expect(await transport.invoke('ticket.list')).toMatchObject([{ title: 'Live' }]); });
  expect(entry('Peer')?.getAttribute('aria-label')).toBe('Peer · 在线');
  expect(panel().textContent).not.toContain('RPC 不可达');
  expect(trigger().querySelector('[data-device-dot]')?.classList.contains('bg-success')).toBe(true);
});

it('lists no unnamed node while the loopback node does not answer', async () => {
  const { transport } = await setup({ probes: { [hosted]: health('office-mac'), [local]: offline() } });
  await settle(transport, 'office-mac');
  await open();
  expect(listedNames()).toEqual(['office-mac']);
});

// The list keeps an offline node under its last name from the cache.
it('keeps an offline node listed under its last name and marks it offline', async () => {
  const seenAt = Date.now() - 2 * 3_600_000;
  const { transport } = await setup({ cache: { [meshKey]: { [nodeIdOf('studio-pc')]: { name: 'studio-pc', route: 'local', base: local, version: '2.0.13', seenAt } } },
    probes: { [hosted]: health('office-mac'), [local]: offline() } });
  await settle(transport, 'office-mac');
  await open();
  expect(listedNames()).toEqual(['office-mac', 'studio-pc']);
  const node = entry('studio-pc')!;
  expect(node.dataset.deviceOnline).toBe('false');
  expect(node.getAttribute('aria-label')).toBe('studio-pc · 离线');
  expect(node.textContent).toBe('studio-pc');
  expect(node.querySelector('[data-device-dot]')?.classList.contains('bg-muted-foreground/50')).toBe(true);
  expect(reload).not.toHaveBeenCalled();
});

it('counts the hosted node and the loopback node as one entry when they report the same identity', async () => {
  const { transport } = await setup({ probes: { [hosted]: health('office-mac'), [local]: health('office-mac') } });
  await settle(transport, 'office-mac');
  expect(trigger().getAttribute('aria-description')).toBe('在线 · v2.0.0');
  await open();
  expect(listedNames()).toEqual(['office-mac']);
  expect(entry('office-mac')?.getAttribute('aria-label')).toBe('office-mac · 在线');
});

it('ignores the selection an older Web App saved and keeps every custom node without one', async () => {
  const { profiles, transport } = await setup({ cache: { [profileKey]: { selected: 'https://gone.example.org', remotes: [] } },
    probes: { [hosted]: health('office-mac'), [local]: offline() } });
  expect(profiles.readProfiles()).toEqual({ remotes: [] });
  await settle(transport, 'office-mac');
  const loopback = await setup({ url: `${local}/`, cache: { [profileKey]: { selected: hosted, remotes: [] } }, probes: { [local]: health('studio-pc') } });
  expect(loopback.profiles.readProfiles()).toEqual({ remotes: [] });
  await settle(loopback.transport, 'studio-pc');
  expect(trigger().getAttribute('aria-description')).toBe('在线 · v2.0.0');
});

it('lists a custom node by its name and probes it using its saved token', async () => {
  const custom = 'https://pc.example.org';
  const { fetchMock, transport } = await setup({ cache: { [profileKey]: { remotes: [{ url: custom, token: 'secret' }] } },
    probes: { [hosted]: health('office-mac'), [local]: offline(), [custom]: health('studio-pc') } });
  await settle(transport, 'office-mac');
  await open();
  expect(listedNames()).toEqual(['office-mac', 'studio-pc']);
  const [, init] = fetchMock.mock.calls.find(([url]) => url === `${custom}/api/health`)!;
  expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer secret');
  expect(init).toMatchObject({ mode: 'cors', credentials: 'include' });
});

it('routes RPC, events, evidence and channel media through the node that owns them', async () => {
  const { transport } = await setup({ probes: { [hosted]: offline(), [local]: health('studio-pc') } });
  await settle(transport, 'studio-pc');
  const { webRpc } = await import('../src/renderer/lib/web-transport');
  const { useVerifiedMedia } = await import('../src/renderer/lib/use-evidence-source');
  const evidence = `/api/evidence/TEST-1/${'a'.repeat(64)}`;
  const media = `/api/channel-media/design/message/${'b'.repeat(64)}`;
  const fetched: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    fetched.push(url);
    if (url === `${local}/api/rpc`) return Response.json({ result: { key: JSON.parse(String(init?.body)).params.key, type: 'task', env: 'studio-pc' } });
    if (url === `${local}/api/events?lan=1`) return new Response('data: {"kind":"workspace.changed"}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    return new Response('image', { headers: { 'content-type': 'image/png' } });
  });
  const blobUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:device-test');
  expect(await webRpc('daemon.status')).toEqual({ key: undefined, type: 'task', env: 'studio-pc' });
  const events = new AbortController();
  const onEvent = vi.fn(() => events.abort());
  const unsubscribe = transport.events(onEvent, () => '/api/events');
  events.signal.addEventListener('abort', () => unsubscribe());
  await vi.waitFor(() => expect(onEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ data: '{"kind":"workspace.changed"}' })));
  function Media({ path }: { path: string }) {
    return <img src={useVerifiedMedia(path).src} alt="" />;
  }
  await act(() => root.render(<><Media path={evidence} /><Media path={media} /></>));
  // The ticket behind the evidence is resolved once through the primary node; media itself goes to the same node.
  expect([...new Set(fetched.filter(url => !url.endsWith('/api/rpc')))].sort()).toEqual([`${local}/api/events?lan=1`, `${local}${evidence}`, `${local}${media}`].sort());
  expect(fetched.filter(url => url.endsWith('/api/rpc'))).toEqual([`${local}/api/rpc`, `${local}/api/rpc`]);
  expect(blobUrl).toHaveBeenCalledTimes(2);
  expect([...host.querySelectorAll('img')].map(img => img.getAttribute('src'))).toEqual(['blob:device-test', 'blob:device-test']);
});

// Source: 2026-12-11 mesh LAN and tracker spec, section 8.3.
it('shows route icons for online nodes in the popover and route labels and mesh status in settings', async () => {
  const entryOf = (envName: string, reach?: 'lan' | 'mesh') => ({ nodeId: nodeIdOf(envName), envName, reach, version: '2.0.0', ageMs: 0 });
  const { transport } = await setup({ probes: {
    [local]: health('local', '2.0.0', { mesh: { nodes: [entryOf('lan', 'lan')] } }),
    [hosted]: health('direct', '2.0.0', { mesh: { nodes: [entryOf('mesh', 'mesh'), entryOf('offline')] } }),
    [`${local}/n/${nodeIdOf('lan')}`]: health('lan'),
    [`${hosted}/n/${nodeIdOf('mesh')}`]: health('mesh'),
  } });
  await settle(transport, 'local');
  await open();
  expect(listedNames().sort()).toEqual(['direct', 'lan', 'local', 'mesh', 'offline']);
  for (const row of entries()) {
    expect(row.textContent).toBe(nameOf(row));
    expect(row.querySelector('[data-device-dot]')?.classList.contains(nameOf(row) === 'offline' ? 'bg-muted-foreground/50' : 'bg-success')).toBe(true);
  }
  for (const [name, icon, label] of [
    ['local', 'laptop', '本机直连'],
    ['lan', 'network', '局域网直连'],
    ['direct', 'globe', '公网直连'],
    ['mesh', 'waypoints', 'Mesh 转发'],
  ] as const) {
    const route = entry(name)!.querySelector('[role="img"]');
    expect(route?.getAttribute('title')).toBe(label);
    expect(route?.getAttribute('aria-label')).toBe(label);
    expect(route?.querySelector(`svg.lucide-${icon}`)).toBeTruthy();
  }
  expect(entry('offline')!.querySelector('svg')).toBeNull();
  expect(trigger().textContent).toBe('v2.0.0');
  const { settingsForCategory } = await import('../src/renderer/pages/settings/model/registry');
  const { SettingRow } = await import('../src/renderer/pages/settings/components/SettingRow');
  await act(() => root.render(<QueryClientProvider client={cache}>
    {settingsForCategory('connection').map(definition => <SettingRow key={definition.id} definition={definition} />)}
  </QueryClientProvider>));
  const section = host.querySelector('[data-setting-id="connection.nodes"]')!;
  const labels = [...section.querySelectorAll('tbody tr')].map(row => [...row.querySelectorAll('td')].slice(0, 2).map(cell => cell.textContent));
  expect(Object.fromEntries(labels)).toEqual({ local: '本机直连', lan: '局域网直连', direct: '公网直连', mesh: '节点转发', offline: '离线' });
  expect(section.textContent).toContain('自组网：已开启');
});

it('shows the read-only node table and saves and removes custom addresses and tokens, probing a saved node at once without reloading', async () => {
  const oldDevice = 'https://old.example.org';
  const newDevice = 'https://new.example.org';
  const { profiles, fetchMock } = await setup({ cache: { [profileKey]: { remotes: [{ url: oldDevice, token: 'old-test-token' }] } },
    probes: { [hosted]: health('office-mac'), [local]: offline(), [oldDevice]: health('studio-pc') } });
  const { settingsForCategory } = await import('../src/renderer/pages/settings/model/registry');
  const { SettingRow } = await import('../src/renderer/pages/settings/components/SettingRow');
  await act(() => root.render(<QueryClientProvider client={cache}>
    {settingsForCategory('connection').map(definition => <SettingRow key={definition.id} definition={definition} />)}
  </QueryClientProvider>));
  const table = host.querySelector('[data-setting-id="connection.nodes"] table')!;
  expect([...table.querySelectorAll('th')].map(head => head.textContent)).toEqual(['名称', '线路', '地址', '版本', '延迟']);
  const cells = () => [...table.querySelectorAll('tbody tr')].map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent));
  expect(cells()).toEqual([
    ['office-mac', '公网直连', hosted, 'v2.0.0', expect.stringMatching(/^\d+ ms$/)],
    ['studio-pc', '公网直连', oldDevice, 'v2.0.0', expect.stringMatching(/^\d+ ms$/)],
  ]);
  expect(host.querySelector('[data-setting-id="connection.nodes"]')!.textContent).toContain('自组网：未开启');
  expect(host.querySelector('[data-setting-id="connection.nodes"] input')).toBeNull();
  expect(host.textContent).not.toContain('old-test-token');
  const form = host.querySelector('[data-setting-id="connection.custom"] form')!;
  function enter(label: string, value: string) {
    const input = form.querySelector(`[aria-label="${label}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  await act(() => { enter('地址', newDevice); enter('令牌', 'new-test-token'); });
  fetchMock.mockClear();
  await act(() => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  expect(profiles.readProfiles()).toEqual({ remotes: [
    { url: oldDevice, token: 'old-test-token' }, { url: newDevice, token: 'new-test-token' },
  ] });
  expect([...host.querySelectorAll('[data-setting-id="connection.custom"] ul code')].map(code => code.textContent)).toEqual([oldDevice, newDevice]);
  // The saved node joins the candidates and is probed right away, with its token; the page stays where it is.
  await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === `${newDevice}/api/health`)).toBe(true));
  const [, init] = fetchMock.mock.calls.find(([url]) => url === `${newDevice}/api/health`)!;
  expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer new-test-token');
  await act(() => host.querySelector<HTMLButtonElement>(`[aria-label="删除 ${oldDevice}"]`)!.click());
  expect(profiles.readProfiles()).toEqual({ remotes: [{ url: newDevice, token: 'new-test-token' }] });
  expect([...host.querySelectorAll('[data-setting-id="connection.custom"] ul code')].map(code => code.textContent)).toEqual([newDevice]);
  expect(reload).not.toHaveBeenCalled();
});
