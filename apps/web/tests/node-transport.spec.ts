// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://app.wrenyard.com/"}
// Source: 2026-12-09 unified peer view and layered transport spec, sections 3.4, 3.5, 4.2, 4.3, 4.5 and 4.6; and the
// 2026-12-11 stable node identity spec, section 8.1. Only `fetch` is simulated: every daemon is a scripted set of health,
// RPC and event answers.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ActivityReadState } from '@wrenyard/protocol/daemon';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { DEVICE_OFFLINE_NOTICE } from '../src/renderer/lib/offline-owner';
import type { NodeTransport } from '../src/renderer/lib/node-transport';

const hostedPage = 'https://app.wrenyard.com';
const hosted = 'https://api.wrenyard.com';
const local = 'http://127.0.0.1:47821';
const tunnelA = 'https://a.example';
const tunnelB = 'https://b.example';
const relay = 'https://relay.example';
const registryKey = 'wrenyard.nodes.registry';
const routesKey = 'wrenyard.nodes.routes';
const namesKey = 'wrenyard.devices.names';
const meshKey = 'wrenyard.mesh.nodes';
const profileKey = 'wrenyard.connection.profiles';
const day = 86_400_000;
const offline = () => new TypeError('Failed to fetch');
const peers = [{ name: 'A', tunnel: tunnelA }, { name: 'B', tunnel: tunnelB }];
const registry = (entries: { name: string; tunnel?: string }[], relayEnabled = false) =>
  ({ peers: entries, relay: relayEnabled ? { enabled: true, url: relay } : { enabled: false } });
/** The identity of a device in the scripted answers: a well-formed `nodeId` per name, whatever its case, so one name is one device. */
const nodeIdOf = (name: string) => {
  const hex = Array.from(name.toLowerCase()).map(char => char.charCodeAt(0).toString(16).padStart(2, '0')).join('').padEnd(12, '0');
  return `${hex.slice(0, 8)}-0000-4000-8000-${hex.slice(0, 12)}`;
};
const health = (envName: string, extra: object = {}): Reply => () => Response.json({ ok: true, web: {}, nodeId: nodeIdOf(envName), envName, version: '2.0.0', ...extra });
/** The answer of a daemon too old to publish its identity. */
const legacy = (envName: string): Reply => () => Response.json({ ok: true, web: {}, envName, version: '2.0.0' });
/** The answer of a device that publishes the registry of `entries`; `relayEnabled` adds the relay. Every node publishes the same list. */
const publishing = (envName: string, entries: { name: string; tunnel?: string }[] = peers, relayEnabled = false): Reply => health(envName, { nodes: registry(entries, relayEnabled) });
const meshCache = () => JSON.parse(localStorage.getItem(meshKey) ?? '{}') as Record<string, unknown>;

type Call = { url: string; init: RequestInit | undefined; method: string; params: unknown };
type Answer = Response | Error | { type: string };
type Reply = Answer | ((init?: RequestInit) => Answer | Promise<Answer>);

/** A scripted network: exact URLs answer with a reply; `/api/rpc` answers per method. */
function network() {
  const replies = new Map<string, Reply>();
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = init?.body ? JSON.parse(String(init.body)) as { method?: string; params?: unknown } : {};
    calls.push({ url, init, method: body.method ?? 'GET', params: body.params });
    const reply = replies.get(url);
    if (!reply) throw new Error(`Unexpected fetch ${url}`);
    const value = typeof reply === 'function' ? await reply(init) : reply;
    if (value instanceof Error) throw value;
    return value as Response;
  });
  const rpc = (base: string, handlers: Record<string, (params: Record<string, unknown>) => unknown>) => {
    replies.set(`${base}/api/rpc`, init => {
      const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown> };
      const handler = handlers[method];
      if (!handler) throw new Error(`Unexpected RPC ${method} on ${base}`);
      return Response.json({ result: handler(params) });
    });
  };
  return {
    fetchMock, calls, replies, rpc,
    healthReply: (base: string, reply: Reply) => replies.set(`${base}/api/health`, typeof reply === 'function' ? reply : () => reply),
    rpcCalls: () => calls.filter(call => call.url.endsWith('/api/rpc')),
    urls: (fragment: string) => calls.filter(call => call.url.includes(fragment)).map(call => call.url),
  };
}

type Network = ReturnType<typeof network>;
let transports: NodeTransport[] = [];
let assign: ReturnType<typeof vi.spyOn>;
let reload: ReturnType<typeof vi.spyOn>;

/**
 * A fresh transport per scenario: it reads the caches and starts probing when the module loads. `settle: false`
 * returns while the first round is in flight; `keepSession` keeps the Access bounce cooldowns of an earlier page load.
 */
async function setup(options: { net: Network; url?: string; cache?: Record<string, unknown>; settle?: boolean; keepSession?: boolean } = {}) {
  vi.resetModules();
  window.happyDOM.setURL(options.url ?? `${hostedPage}/`);
  localStorage.clear();
  if (!options.keepSession) sessionStorage.clear();
  for (const [key, value] of Object.entries(options.cache ?? {})) localStorage.setItem(key, JSON.stringify(value));
  vi.stubGlobal('fetch', options.net.fetchMock);
  assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
  reload = vi.spyOn(window.location, 'reload').mockImplementation(() => undefined);
  const { transport } = await import('../src/renderer/lib/node-transport');
  transports.push(transport);
  if (options.settle !== false) await transport.refresh();
  return transport;
}

// Source: 2026-12-10 fix of remote nodes dropping out on one slow probe (unified peer view and layered transport
// spec 4.2): the loopback probe fails fast and every tunnel and relay probe gets 5 s.
it('lets the loopback probe fail fast after 800 ms and gives every tunnel and relay probe 5 s', async () => {
  const timeouts = vi.spyOn(AbortSignal, 'timeout');
  const net = network();
  twoDevices(net, { local: publishing('A', peers, true), b: health('B'), relayEnabled: true });
  await setup({ net });
  // Each probe sets its timeout right before its request, so the n-th timeout belongs to the n-th health request.
  const timeoutOf = Object.fromEntries(net.urls('/api/health').map((url, index) => [url, timeouts.mock.calls[index]![0]]));
  expect(timeoutOf).toEqual(Object.fromEntries([local, tunnelA, tunnelB, hosted, `${relay}/n/A`, `${relay}/n/B`]
    .map(base => [`${base}/api/health`, base === local ? 800 : 5000])));
});

/**
 * Health answers for two registered devices: A is this device, B is remote; both have a tunnel. A's tunnel and the
 * compat entry (A's public address) answer and publish their registry, unless the scenario says otherwise.
 */
function twoDevices(net: Network, options: { local?: Reply; hosted?: Reply; a?: Reply; b?: Reply; relayEnabled?: boolean } = {}) {
  net.healthReply(local, options.local ?? offline());
  const a = options.a ?? publishing('A', peers, options.relayEnabled);
  net.healthReply(tunnelA, a);
  net.healthReply(tunnelB, options.b ?? offline());
  // The compat entry is A's public address, so it answers as A's tunnel does unless the scenario says otherwise.
  net.healthReply(hosted, options.hosted ?? a);
  if (options.relayEnabled) {
    net.healthReply(`${relay}/n/A`, options.a ?? health('A'));
    net.healthReply(`${relay}/n/B`, options.b ?? offline());
  }
}

beforeEach(() => { transports = []; });
afterEach(() => {
  for (const transport of transports) transport.stop();
  vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers();
});

it('routes Pi refresh and role selection to the selected node with only the model RPC payloads', async () => {
  const net = network();
  twoDevices(net, { local: publishing('A'), b: health('B') });
  net.rpc(local, { 'project.catalog': () => [] });
  const models = { worker: { model: 'example/worker' } };
  const snapshot = { piReady: true, piStatus: 'ready', availableModels: [{ id: 'example/worker', displayName: 'Worker' }], slots: {}, effective: {} };
  net.rpc(tunnelB, { 'project.catalog': () => [], 'config.models.get': () => snapshot, 'config.models.set': () => ({ ...snapshot, slots: models }) });
  const transport = await setup({ net });
  const { config } = createWorkspaceBridge((method, params) => transport.invoke<WorkspaceResult<typeof method>>(method, params));
  expect(Object.keys(config.models).sort()).toEqual(['get', 'set']);
  const nodeKey = nodeIdOf('B');
  await expect(config.models.get({ nodeKey, refresh: true })).resolves.toEqual(snapshot);
  await expect(config.models.set({ nodeKey, models })).resolves.toMatchObject({ slots: models });
  const calls = net.rpcCalls().filter(call => call.method.startsWith('config.models.'));
  expect(calls.map(({ url, method, params }) => ({ url, method, params }))).toEqual([
    { url: `${tunnelB}/api/rpc`, method: 'config.models.get', params: { refresh: true } },
    { url: `${tunnelB}/api/rpc`, method: 'config.models.set', params: { models } },
  ]);
});

it('never sends push credentials to a custom node over remote HTTP', async () => {
  const net = network();
  const remote = 'http://node.example';
  net.healthReply(local, offline());
  net.healthReply(hosted, offline());
  net.healthReply(remote, health('Remote'));
  net.rpc(remote, { 'project.catalog': () => [] });
  const transport = await setup({ net, cache: { [profileKey]: { remotes: [{ url: remote }] } } });
  for (const method of ['agent.alerts.set', 'agent.alerts.testBark']) {
    await expect(transport.invoke(method, { nodeKey: nodeIdOf('Remote'), url: 'https://models.example', token: 'example-credential' })).rejects.toThrow('HTTPS');
    expect(net.rpcCalls().some(call => call.method === method)).toBe(false);
  }
});

// Regression: health and RPC can have different access rules on the same route.
it.each(['network', 401, 403, 405] as const)('keeps a healthy peer retryable when RPC fails with %s', async failure => {
  const net = network();
  twoDevices(net, { local: publishing('A'), b: health('B') });
  net.rpc(local, { 'project.catalog': () => [], 'ticket.list': () => [] });
  net.rpc(tunnelB, { 'project.catalog': () => [] });
  const transport = await setup({ net });
  net.replies.set(`${tunnelB}/api/rpc`, () => failure === 'network' ? offline() : new Response(null, { status: failure }));
  await transport.invoke('ticket.list');
  await transport.refresh();
  await transport.invoke('ticket.list');
  expect(nodeB(transport)).toMatchObject({ online: true, rpcUnreachable: true });
  expect(transport.primary()?.rpcUnreachable).toBeFalsy();

  net.rpc(tunnelB, { 'ticket.list': () => [] });
  await transport.invoke('ticket.list');
  expect(nodeB(transport).rpcUnreachable).toBe(false);
});

it('ignores a late HTTP failure after a newer RPC succeeds', async () => {
  const net = network();
  twoDevices(net);
  net.rpc(tunnelA, { 'project.catalog': () => [] });
  const transport = await setup({ net });
  const older = Promise.withResolvers<Response>();
  net.replies.set(`${tunnelA}/api/rpc`, () => older.promise);
  const pending = transport.invoke('daemon.status');
  net.rpc(tunnelA, { 'daemon.status': () => ({}) });
  await transport.invoke('daemon.status');
  older.resolve(new Response(null, { status: 401 }));
  await expect(pending).rejects.toThrow('Daemon HTTP 401');
  expect(transport.primary()?.rpcUnreachable).toBeFalsy();
});

it('does not mark the node unreachable for a cancelled request or a method error', async () => {
  const net = network();
  twoDevices(net);
  net.rpc(tunnelA, { 'project.catalog': () => [] });
  const transport = await setup({ net });
  const controller = new AbortController();
  net.replies.set(`${tunnelA}/api/rpc`, () => { controller.abort(); throw controller.signal.reason; });
  await expect(transport.invoke('daemon.status', {}, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(transport.primary()?.rpcUnreachable).toBeFalsy();
  net.replies.set(`${tunnelA}/api/rpc`, Response.json({ error: { message: 'Unknown method' } }));
  await expect(transport.invoke('daemon.status')).rejects.toThrow('Unknown method');
  expect(transport.primary()?.rpcUnreachable).toBeFalsy();
});

it('uses the legacy relay as a mesh route when a device has no working direct route', async () => {
  const net = network();
  twoDevices(net, { local: publishing('A', peers, true), relayEnabled: true });
  // B answers on neither its tunnel nor the loopback; only its relay address answers.
  net.healthReply(`${relay}/n/B`, health('B'));
  const transport = await setup({ net });
  expect(transport.nodes().map(node => [node.name, node.route])).toEqual([['A', 'local'], ['B', 'mesh']]);
  expect(transport.primary()).toMatchObject({ name: 'A', route: 'local', base: local, isSelf: true });
  expect([...new Set(net.urls('/api/health'))].sort()).toEqual([`${hosted}`, `${local}`, `${relay}/n/A`, `${relay}/n/B`, `${tunnelA}`, `${tunnelB}`]
    .map(base => `${base}/api/health`).sort());
  expect(net.calls.find(call => call.url === `${local}/api/health`)?.init).toMatchObject({ credentials: 'omit', cache: 'no-store', redirect: 'error' });
  expect(net.calls.find(call => call.url === `${tunnelA}/api/health`)?.init).toMatchObject({ credentials: 'include', cache: 'no-store', redirect: 'error' });
  net.healthReply(tunnelB, health('B'));
  await transport.refresh();
  expect(nodeB(transport)).toMatchObject({ route: 'direct', base: tunnelB });
});

it('downgrades a node to its tunnel when the loopback daemon stops and upgrades it back once it answers again', async () => {
  const net = network();
  twoDevices(net, { local: publishing('A') });
  const transport = await setup({ net });
  expect(transport.primary()).toMatchObject({ name: 'A', route: 'local', base: local });
  net.healthReply(local, offline());
  await transport.refresh();
  expect(transport.primary()).toMatchObject({ name: 'A', route: 'direct', base: tunnelA });
  net.healthReply(local, publishing('A'));
  await transport.refresh();
  expect(transport.primary()).toMatchObject({ name: 'A', route: 'local', base: local });
  expect(reload).not.toHaveBeenCalled();
});

it('counts every base that reports the same identity as one node', async () => {
  const net = network();
  twoDevices(net, { local: publishing('A'), a: health('a'), b: health('B') });
  net.healthReply(hosted, health('A'));
  const transport = await setup({ net });
  // The compat entry, the tunnel and the loopback daemon all report device A, whatever the case of its name.
  expect(transport.nodes().map(node => node.name)).toEqual(['A', 'B']);
  expect(transport.nodes()[0]).toMatchObject({ nodeId: nodeIdOf('A'), route: 'local', isSelf: true });
});

it('chooses the primary node by route and then by name', async () => {
  const localUp = network();
  twoDevices(localUp, { local: publishing('A'), b: health('B') });
  expect((await setup({ net: localUp })).primary()).toMatchObject({ name: 'A', isSelf: true });

  // The hosted entry is probed before the custom node, and both answer directly.
  const remoteOnly = network();
  twoDevices(remoteOnly, { a: offline(), hosted: health('Z'), b: health('B') });
  const saved = { [profileKey]: { remotes: [{ url: tunnelB }] } };
  const transport = await setup({ net: remoteOnly, cache: saved });
  expect(transport.nodes().map(node => node.name)).toEqual(['Z', 'B']);
  expect(transport.primary()).toMatchObject({ name: 'B', isSelf: false, base: tunnelB });

  // Nothing answers and nothing is remembered: the registry alone names no device, so no node is listed.
  const allDown = network();
  twoDevices(allDown, { a: offline() });
  const empty = await setup({ net: allDown });
  await empty.refresh();
  expect(empty.primary()).toBeUndefined();
  expect(empty.nodes()).toEqual([]);
  expect(reload).not.toHaveBeenCalled();
});

// Source: 2026-12-11 stable node identity spec, section 8.1.
const nodeAId = nodeIdOf('A');
const nodeBId = nodeIdOf('B');

// Source: 2026-12-11 mesh LAN and tracker spec, section 8.2.
const meshEntry = (envName: string, fields: { publicUrl?: string; reach?: 'lan' | 'mesh' } = {}) =>
  ({ nodeId: nodeIdOf(envName), envName, version: '2.0.0', ageMs: 0, ...fields });
const meshHealth = (name: string, ...nodes: ReturnType<typeof meshEntry>[]) => health(name, { mesh: { nodes } });
const forwarded = (base: string, name: string) => `${base}/n/${nodeIdOf(name)}`;

it('uses the best route, keeps a working gateway during failover, and receives LAN events through loopback', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const net = network();
  const gatewayB = 'https://gateway-b.example';
  const directC = 'https://node-c.example';
  const lanC = forwarded(local, 'node-c');
  const viaA = forwarded(hosted, 'node-c');
  const viaB = forwarded(gatewayB, 'node-c');
  const localHealth = meshHealth('local', meshEntry('gateway-b', { publicUrl: gatewayB }), meshEntry('node-c', { reach: 'lan' }),
    meshEntry('ignored-mesh', { reach: 'mesh' }));
  const gatewayAHealth = meshHealth('gateway-a', meshEntry('node-c', { reach: 'mesh' }), meshEntry('skipped-lan', { reach: 'lan' }));
  net.healthReply(local, localHealth);
  net.healthReply(lanC, health('node-c'));
  net.healthReply(hosted, gatewayAHealth);
  net.healthReply(gatewayB, meshHealth('gateway-b', meshEntry('node-c', { reach: 'mesh' })));
  net.healthReply(viaA, meshHealth('node-c', meshEntry('nested-mesh', { reach: 'mesh' })));
  net.healthReply(viaB, async () => {
    await new Promise(resolve => setTimeout(resolve, 15));
    return health('node-c')();
  });
  for (const base of [lanC, viaA, viaB, directC]) net.rpc(base, { 'ticket.create': () => base });
  const localEvents = `${local}/api/events?device=browser&lan=1`;
  for (const url of [localEvents, ...[hosted, gatewayB, viaA, viaB, directC].map(base => `${base}/api/events?device=browser`)]) {
    net.replies.set(url, init => new Response(new ReadableStream<Uint8Array>({ start(controller) {
      if (url === localEvents) controller.enqueue(new TextEncoder().encode('data: {"node":"node-c"}\n\n'));
      init?.signal?.addEventListener('abort', () => controller.close(), { once: true });
    } }), { headers: { 'content-type': 'text/event-stream' } }));
  }

  const timeouts = vi.spyOn(AbortSignal, 'timeout');
  const transport = await setup({ net });
  const nodeC = () => transport.nodes().find(node => node.name === 'node-c');
  const create = () => transport.invoke('ticket.create', { type: 'task', env: 'node-c' });
  const onEvent = vi.fn();
  const unsubscribe = transport.events(onEvent, () => '/api/events?device=browser');
  try {
    expect(nodeC()).toMatchObject({ route: 'lan', base: lanC });
    expect(await create()).toBe(lanC);
    expect(net.rpcCalls().find(call => call.method === 'ticket.create')?.init?.credentials).toBe('omit');
    const healthCalls = net.calls.filter(call => call.url.endsWith('/api/health'));
    const lanProbe = healthCalls.findIndex(call => call.url === `${lanC}/api/health`);
    expect(timeouts.mock.calls[lanProbe]?.[0]).toBe(2000);
    expect(healthCalls[lanProbe]?.init?.credentials).toBe('omit');
    for (const name of ['ignored-mesh', 'skipped-lan', 'nested-mesh']) {
      expect(healthCalls.some(call => call.url.includes(nodeIdOf(name)))).toBe(false);
    }
    await vi.waitFor(() => expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ data: '{"node":"node-c"}' })));

    net.healthReply(lanC, offline());
    await transport.refresh();
    expect(nodeC()).toMatchObject({ route: 'mesh', base: viaA });
    expect(await create()).toBe(viaA);

    net.healthReply(hosted, offline());
    await transport.refresh();
    expect(nodeC()).toMatchObject({ route: 'mesh', base: viaB });
    expect(await create()).toBe(viaB);

    net.healthReply(hosted, gatewayAHealth);
    await transport.refresh();
    expect(nodeC()).toMatchObject({ route: 'mesh', base: viaB });
    expect(await create()).toBe(viaB);

    net.healthReply(lanC, health('node-c'));
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(nodeC()).toMatchObject({ route: 'lan', base: lanC }));
    expect(await create()).toBe(lanC);
    expect(net.urls('/api/events').filter(url => url.startsWith(local))).toEqual([localEvents]);

    net.healthReply(local, meshHealth('local', meshEntry('node-c', { reach: 'lan', publicUrl: directC })));
    net.healthReply(directC, health('node-c'));
    await transport.refresh();
    expect(nodeC()).toMatchObject({ route: 'lan', base: lanC });
    net.healthReply(lanC, offline());
    await transport.refresh();
    expect(nodeC()).toMatchObject({ route: 'direct', base: directC });
    expect(await create()).toBe(directC);
  } finally { unsubscribe(); }
});

// Source: 2026-12-11 mesh LAN and tracker spec, section 8.2.
it('drops a forwarding route as soon as its target returns another identity', async () => {
  const net = network();
  const lanC = forwarded(local, 'node-c');
  const meshC = forwarded(hosted, 'node-c');
  net.healthReply(local, meshHealth('local', meshEntry('node-c', { reach: 'lan' })));
  net.healthReply(hosted, meshHealth('gateway', meshEntry('node-c', { reach: 'mesh' })));
  net.healthReply(lanC, health('node-c'));
  net.healthReply(meshC, legacy('node-c'));
  const transport = await setup({ net });
  expect(transport.nodes().find(node => node.name === 'node-c')).toMatchObject({ online: true, base: lanC });
  net.healthReply(lanC, health('node-c', { nodeId: nodeIdOf('wrong') }));
  await transport.refresh();
  expect(transport.nodes().filter(node => node.name === 'node-c')).toMatchObject([{ nodeId: nodeIdOf('node-c'), online: false }]);
  await expect(transport.invoke('ticket.create', { type: 'task', env: 'node-c' })).rejects.toMatchObject({ code: 'NODE_OFFLINE' });
  expect(net.rpcCalls().filter(call => call.method === 'ticket.create')).toEqual([]);
});

// Source: 2026-12-11 mesh LAN and tracker spec, sections 5.5 and 8.2.
it('uses one gateway login for all its forwarded devices without checking their paths for login', async () => {
  const net = network();
  let signedIn = false;
  const needsLogin = (init?: RequestInit): Answer => init?.redirect === 'manual' ? { type: 'opaqueredirect' } : offline();
  const gateway = meshHealth('gateway', ...['C', 'D', 'E'].map(name => meshEntry(name, { reach: 'mesh' })));
  net.healthReply(hosted, init => signedIn ? gateway() : needsLogin(init));
  for (const name of ['C', 'D']) {
    const base = forwarded(hosted, name);
    net.healthReply(base, init => signedIn && init?.credentials === 'include' ? health(name)() : needsLogin(init));
    net.rpc(base, { 'ticket.create': () => name });
  }
  net.healthReply(forwarded(hosted, 'E'), needsLogin);
  await setup({ net });
  expect(assign.mock.calls.map(call => call[0])).toEqual([`${hosted}/api/auth-return?to=${encodeURIComponent(`${hostedPage}/`)}`]);

  signedIn = true;
  const transport = await setup({ net, keepSession: true });
  expect(transport.nodes().filter(node => node.route === 'mesh').map(node => node.name)).toEqual(['C', 'D']);
  for (const env of ['C', 'D']) expect(await transport.invoke('ticket.create', { type: 'task', env })).toBe(env);
  const creates = net.rpcCalls().filter(call => call.method === 'ticket.create');
  expect(creates.map(call => call.init?.credentials)).toEqual(['include', 'include']);
  expect(net.calls.filter(call => call.init?.redirect === 'manual').map(call => call.url)).toEqual([`${hosted}/api/health`]);
  expect(assign).toHaveBeenCalledTimes(1);
});

it('lists a device by its identity under its newest name only, and deletes the caches of the older Web App at startup', async () => {
  const net = network();
  const custom = 'https://custom.example';
  // The registry still names the device by its former name, next to a device that never answers.
  const stale = [{ name: 'node-a-old', tunnel: tunnelA }, { name: 'node-x', tunnel: 'https://x.example' }];
  const id = nodeIdOf('node-a');
  net.healthReply(local, publishing('node-a', stale));
  net.healthReply(custom, offline());
  const transport = await setup({ net, cache: {
    [registryKey]: registry(stale),
    [routesKey]: { 'node-a-old': { name: 'node-a-old', route: 'tunnel', base: tunnelA, version: '2.0.0', seenAt: Date.now() } },
    [namesKey]: { [tunnelA]: 'node-a-old' },
    [profileKey]: { remotes: [{ url: custom, token: 'secret' }] },
  } });
  // Both addresses of the registry are tried; neither answer becomes a device, so the list holds the device once, under its new name.
  expect(transport.nodes().map(node => [node.nodeId, node.name])).toEqual([[id, 'node-a']]);
  expect([...new Set(net.urls('/api/health'))].sort()).toEqual([local, hosted, custom, tunnelA, 'https://x.example'].map(base => `${base}/api/health`).sort());
  for (const key of [registryKey, routesKey, namesKey]) expect(localStorage.getItem(key)).toBeNull();
  expect(meshCache()).toEqual({ [id]: { name: 'node-a', version: '2.0.0', route: 'local', base: local, seenAt: expect.any(Number) } });
  const { readProfiles } = await import('../src/renderer/lib/connection-profiles');
  expect(readProfiles()).toEqual({ remotes: [{ url: custom, token: 'secret' }] });
  // The renamed device keeps its identity, so its next answer replaces the former entry in the list and in the cache.
  net.healthReply(local, health('node-a-new', { nodeId: id, nodes: registry(stale) }));
  await transport.refresh();
  expect(transport.nodes().map(node => node.name)).toEqual(['node-a-new']);
  expect(meshCache()).toEqual({ [id]: { name: 'node-a-new', version: '2.0.0', route: 'local', base: local, seenAt: expect.any(Number) } });
});

it('forgets a device unseen for seven days, lists it again while a node saw it within seven days, and at once when it answers', async () => {
  const now = Date.now();
  const net = network();
  twoDevices(net, { local: publishing('A'), b: offline() });
  const transport = await setup({ net, cache: { [meshKey]: {
    [nodeBId]: { name: 'B', version: '2.0.0', route: 'tunnel', base: tunnelB, seenAt: now - 8 * day },
    [nodeIdOf('node-c')]: { name: 'C', version: '2.0.0', publicUrl: 'https://c.example', seenAt: now - 6 * day },
  } } });
  // B was last seen eight days ago: it left the list and the cache. C was seen six days ago and stays, offline.
  expect(transport.nodes().map(node => node.name)).toEqual(['A', 'C']);
  expect(Object.keys(meshCache()).sort()).toEqual([nodeIdOf('node-c'), nodeIdOf('A')].sort());
  // The directory of this device's daemon says it saw B a day ago: B is back, dated by that sighting, with the address the directory gives.
  const directory = { mesh: { nodes: [{ nodeId: nodeBId, envName: 'B', version: '2.0.1', publicUrl: 'https://b.example.org', ageMs: day }] } };
  net.healthReply(local, health('A', { nodes: registry(peers), ...directory }));
  await transport.refresh();
  const b = transport.nodes().find(node => node.name === 'B')!;
  expect(transport.nodes().map(node => node.name)).toEqual(['A', 'C', 'B']);
  expect(b).toMatchObject({ nodeId: nodeBId, online: false, version: '2.0.1' });
  expect(Math.abs(b.seenAt! - (now - day))).toBeLessThan(5_000);
  expect(meshCache()[nodeBId]).toEqual({ name: 'B', version: '2.0.1', publicUrl: 'https://b.example.org', seenAt: expect.any(Number) });
  // B's tunnel answers: it is online at once, and the cache knows how it was reached.
  net.healthReply(tunnelB, health('B'));
  await transport.refresh();
  expect(transport.nodes().find(node => node.name === 'B')).toMatchObject({ nodeId: nodeBId, online: true, route: 'direct', base: tunnelB });
  expect(meshCache()[nodeBId]).toMatchObject({ route: 'direct', base: tunnelB });
});

// Source: duplicate offline ghost nodes of one device. A public address belongs to one device: under one address the
// device seen there last stays, the one answering there above all; a cached device seen there earlier was a temporary
// process of it and leaves the cache and the list.
it('forgets a cached offline device whose public address answers for another device, or lists another device seen later, and keeps one whose address is its own', async () => {
  const now = Date.now();
  const net = network();
  const silent = 'https://silent.example';
  // Four devices of one name are remembered: two under addresses that answer for A, one under an address a directory
  // names A under, and one under an address of its own.
  twoDevices(net, { local: offline(), a: health('A') });
  net.healthReply(silent, offline());
  const ghosts = { [nodeIdOf('gh1')]: { name: 'A', version: '2.0.0', publicUrl: tunnelA, seenAt: now - 3 * day },
    [nodeIdOf('gh2')]: { name: 'A', version: '2.0.0', publicUrl: hosted, seenAt: now - 3 * day },
    [nodeIdOf('gh3')]: { name: 'A', version: '2.0.0', publicUrl: 'https://listed.example', seenAt: now - 3 * day } };
  net.healthReply('https://listed.example', offline());
  net.healthReply(tunnelA, health('A', { mesh: { nodes: [{ nodeId: nodeAId, envName: 'A', version: '2.0.0', publicUrl: 'https://listed.example', ageMs: 0 }] } }));
  const transport = await setup({ net, cache: { [meshKey]: { ...ghosts,
    [nodeIdOf('silent')]: { name: 'A', version: '2.0.0', publicUrl: silent, seenAt: now - 3 * day } } } });
  expect(transport.nodes().map(node => [node.nodeId, node.online])).toEqual([[nodeAId, true], [nodeIdOf('silent'), false]]);
  expect(Object.keys(meshCache()).sort()).toEqual([nodeAId, nodeIdOf('silent')].sort());
});

it('knows a daemon that publishes no identity by its name for this page only, and by its identity without a duplicate once it publishes one', async () => {
  const net = network();
  // B runs an older daemon that answers without a `nodeId`.
  twoDevices(net, { local: publishing('A'), b: legacy('B') });
  const transition = (params: Record<string, unknown>) => ({ key: params.key, status: params.to });
  net.rpc(local, { 'ticket.get': (params) => ({ key: params.key, type: 'task', env: 'B', status: 'todo' }), 'ticket.transition': transition });
  net.rpc(tunnelB, { 'ticket.list': () => [], 'ticket.transition': transition });
  const transport = await setup({ net });
  const deviceB = () => transport.nodes().filter(node => node.name === 'B');
  expect(deviceB()).toHaveLength(1);
  expect(deviceB()[0]).toMatchObject({ online: true, route: 'direct', base: tunnelB });
  expect(deviceB()[0]!.nodeId).toBeUndefined();
  // It is used like any node, but nothing of it is kept for the next page load.
  expect(await transport.invoke('ticket.transition', { key: 'T2', to: 'done' })).toEqual({ key: 'T2', status: 'done' });
  expect(net.rpcCalls().find(call => call.method === 'ticket.transition')?.url).toBe(`${tunnelB}/api/rpc`);
  expect(Object.keys(meshCache())).toEqual([nodeAId]);
  // The daemon is upgraded and publishes its identity: the entry by name yields, so there is still one B, and it is still used.
  net.healthReply(tunnelB, health('B'));
  await transport.refresh();
  expect(deviceB()).toMatchObject([{ nodeId: nodeBId, online: true, route: 'direct', base: tunnelB }]);
  expect(Object.keys(meshCache()).sort()).toEqual([nodeAId, nodeBId].sort());
  expect(await transport.invoke('ticket.transition', { key: 'T2', to: 'done' })).toEqual({ key: 'T2', status: 'done' });
  expect(net.rpcCalls().filter(call => call.method === 'ticket.transition').map(call => call.url)).toEqual([`${tunnelB}/api/rpc`, `${tunnelB}/api/rpc`]);
});

it('routes the tickets of two devices with the same name to the online one', async () => {
  const net = network();
  const twin = 'https://twin.example';
  // B is remembered offline; another device of the same name answers at an address saved as a custom node.
  twoDevices(net, { local: publishing('A'), b: offline() });
  net.healthReply(twin, health('B', { nodeId: nodeIdOf('twin') }));
  net.rpc(local, { 'ticket.get': (params) => ({ key: params.key, type: 'task', env: 'b', status: 'todo' }), 'ticket.transition': () => ({ refused: true }) });
  net.rpc(twin, { 'ticket.transition': (params) => ({ key: params.key, status: params.to, device: 'twin' }) });
  const transport = await setup({ net, cache: { [profileKey]: { remotes: [{ url: twin }] },
    [meshKey]: { [nodeBId]: { name: 'B', version: '2.0.0', route: 'tunnel', base: tunnelB, seenAt: Date.now() - 3_600_000 } } } });
  expect(transport.nodes().filter(node => node.name === 'B').map(node => [node.nodeId, node.online])).toEqual([[nodeIdOf('twin'), true], [nodeBId, false]]);
  // The ticket names its device by name, whatever the case; the online device of that name is taken.
  expect(await transport.invoke('ticket.transition', { key: 'T2', to: 'done' })).toEqual({ key: 'T2', status: 'done', device: 'twin' });
  expect(net.rpcCalls().filter(call => call.method === 'ticket.transition').map(call => call.url)).toEqual([`${twin}/api/rpc`]);
  // Once that device is offline too, the ticket's device is offline: the other device of that name does not stand in.
  net.healthReply(twin, offline());
  await transport.refresh(); await transport.refresh();
  const error = await transport.invoke('ticket.transition', { key: 'T2', to: 'done' }).catch((reason: unknown) => reason);
  expect(error).toMatchObject({ name: 'NodeOfflineError', node: 'b' });
});

it('sends no request to any relay address until a reachable node publishes an enabled relay', async () => {
  const net = network();
  // This device's daemon publishes the registry, B answers behind its tunnel, and neither publishes an enabled relay.
  twoDevices(net, { local: publishing('A'), b: health('B', { nodes: registry(peers) }) });
  net.rpc(local, { 'ticket.list': () => [], 'channel.list': () => ({ channels: [] }) });
  const transport = await setup({ net });
  await transport.invoke('ticket.list');
  await transport.invoke('channel.list');
  expect(net.calls.length).toBeGreaterThan(5);
  expect(net.calls.filter(call => call.url.includes(relay))).toHaveLength(0);
  expect(net.calls.every(call => [local, hosted, tunnelA, tunnelB].some(base => call.url.startsWith(base)))).toBe(true);
});

function ticketRows() {
  return {
    listA: [
      { key: 'T1', type: 'task', env: 'A', status: 'todo', title: 'Own', updated_at: '2026-12-09T10:00:00Z' },
      { key: 'T2', type: 'task', env: 'B', status: 'in_progress', title: 'Remote', updated_at: '2026-12-09T09:00:00Z' },
      { key: 'S1', type: 'story', env: undefined, status: 'todo', title: 'Plan', updated_at: '2026-12-09T08:00:00Z' },
    ],
    listB: [
      { key: 'T2', type: 'task', env: 'B', status: 'done', title: 'Remote', updated_at: '2026-12-09T11:00:00Z' },
      { key: 'T3', type: 'task', env: 'B', status: 'todo', title: 'Unsynced', updated_at: '2026-12-09T11:30:00Z' },
    ],
  };
}
const listKeys = (rows: { key: string; status?: string }[]) => rows.map(row => [row.key, row.status]);

// Source: 2026-12-10 fix of remote nodes dropping out on one slow probe (unified peer view and layered transport
// spec 4.2): a round that leaves an online node silent holds it on its route and asks again 3 s later; only a second
// silent round in a row takes it offline, and one answering round brings an offline node back.
/** This device's daemon is down, so A is reached through its tunnel; B answers behind its own and serves its rows and writes. */
function tunnelsUp(net: Network) {
  twoDevices(net, { b: health('B') });
  const { listA, listB } = ticketRows();
  net.rpc(tunnelA, { 'ticket.list': () => listA, 'ticket.get': ({ key }) => listA.find(ticket => ticket.key === key) });
  net.rpc(tunnelB, { 'ticket.list': () => listB, 'ticket.transition': (params) => ({ key: params.key, status: params.to }) });
}
const nodeB = (transport: NodeTransport) => transport.nodes().find(node => node.name === 'B')!;
const healthAsks = (net: Network, base: string) => net.calls.filter(call => call.url === `${base}/api/health`).length;

it('keeps an online node on its route through one silent round without telling anyone, and asks again 3 s later', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const net = network();
  tunnelsUp(net);
  const transport = await setup({ net });
  await transport.invoke('ticket.list');
  const changed = vi.fn();
  window.addEventListener('web-nodes-changed', changed);
  const state = nodeB(transport);

  // The tunnel is silent once: B keeps its very state and route, nothing hears a change, and its tickets are still written there.
  net.healthReply(tunnelB, offline());
  await transport.refresh();
  expect(nodeB(transport)).toBe(state);
  expect(changed).not.toHaveBeenCalled();
  expect(await transport.invoke('ticket.transition', { key: 'T2', to: 'done' })).toEqual({ key: 'T2', status: 'done' });
  expect(net.rpcCalls().find(call => call.method === 'ticket.transition')?.url).toBe(`${tunnelB}/api/rpc`);

  // Nothing is asked for 3 s; then B is asked again, and one answer settles it without a change.
  const asks = healthAsks(net, tunnelB);
  await vi.advanceTimersByTimeAsync(2_999);
  expect(healthAsks(net, tunnelB)).toBe(asks);
  net.healthReply(tunnelB, health('B'));
  await vi.advanceTimersByTimeAsync(1);
  expect(healthAsks(net, tunnelB)).toBe(asks + 1);
  expect(nodeB(transport)).toMatchObject({ online: true, route: 'direct', base: tunnelB });
  expect(changed).not.toHaveBeenCalled();
  // The answer ended the doubt: the next silent round is a first one again.
  net.healthReply(tunnelB, offline());
  await transport.refresh();
  expect(nodeB(transport)).toMatchObject({ online: true, route: 'direct', base: tunnelB });
  expect(changed).not.toHaveBeenCalled();
  window.removeEventListener('web-nodes-changed', changed);
});

it('takes a node offline only after a second silent round in a row, and clears its routing then', async () => {
  const net = network();
  tunnelsUp(net);
  const transport = await setup({ net });
  // The resilient workspace list includes the owning copy of T2 and the unsynced ticket T3.
  expect(listKeys(await transport.invoke('ticket.list'))).toEqual([['S1', 'todo'], ['T1', 'todo'], ['T2', 'done'], ['T3', 'todo']]);
  const changed = vi.fn();
  window.addEventListener('web-nodes-changed', changed);
  net.healthReply(tunnelB, offline());

  await transport.refresh();
  expect(nodeB(transport)).toMatchObject({ online: true, route: 'direct', base: tunnelB });
  await transport.refresh();
  expect(nodeB(transport)).toMatchObject({ online: false, version: '2.0.0' });
  expect(nodeB(transport).base).toBeUndefined();
  expect(changed).toHaveBeenCalledTimes(1);
  // The last owning snapshot stays visible while writes to that owner are refused.
  const error = await transport.invoke('ticket.transition', { key: 'T2', to: 'done' }).catch((reason: unknown) => reason);
  expect(error).toMatchObject({ name: 'NodeOfflineError', node: 'B' });
  expect(net.rpcCalls().filter(call => call.method === 'ticket.transition')).toHaveLength(0);
  expect(listKeys(await transport.invoke('ticket.list'))).toEqual([['S1', 'todo'], ['T1', 'todo'], ['T2', 'done'], ['T3', 'todo']]);
  window.removeEventListener('web-nodes-changed', changed);
});

it('counts a round that discovers additional candidates as one silent round', async () => {
  const net = network();
  tunnelsUp(net);
  const transport = await setup({ net });
  // A starts publishing an enabled relay while B is silent, so the round also probes the relay addresses.
  net.healthReply(tunnelA, health('A', { nodes: registry(peers, true) }));
  net.healthReply(hosted, health('A', { nodes: registry(peers, true) }));
  net.healthReply(tunnelB, offline());
  await transport.refresh();
  expect(net.urls('/api/health').filter(url => url.startsWith(relay))).toHaveLength(2);
  expect(nodeB(transport)).toMatchObject({ online: true, route: 'direct', base: tunnelB });
  await transport.refresh();
  expect(nodeB(transport)).toMatchObject({ online: false });
});

it('brings an offline node back on the first round that answers, without waiting for a second', async () => {
  const net = network();
  tunnelsUp(net);
  const transport = await setup({ net });
  net.healthReply(tunnelB, offline());
  await transport.refresh(); await transport.refresh();
  expect(nodeB(transport)).toMatchObject({ online: false });

  const changed = vi.fn();
  window.addEventListener('web-nodes-changed', changed);
  net.healthReply(tunnelB, health('B'));
  await transport.refresh();
  expect(nodeB(transport)).toMatchObject({ online: true, route: 'direct', base: tunnelB });
  expect(changed).toHaveBeenCalledTimes(1);
  expect(net.rpcCalls().filter(call => call.method === 'ticket.list')).toHaveLength(0);
  expect(await transport.invoke('ticket.transition', { key: 'T2', to: 'done' })).toEqual({ key: 'T2', status: 'done' });
  expect(net.rpcCalls().filter(call => call.method === 'ticket.transition').map(call => call.url)).toEqual([`${tunnelB}/api/rpc`]);
  window.removeEventListener('web-nodes-changed', changed);
});

it('merges the primary workspace list with each online node and lets the owning node win for execution tickets', async () => {
  const net = network();
  twoDevices(net, { b: health('B') });
  const { listA, listB } = ticketRows();
  net.rpc(tunnelA, { 'ticket.list': () => listA });
  net.rpc(tunnelB, { 'ticket.list': () => listB });
  const transport = await setup({ net });
  // The owning node supplies the newer T2 and also contributes T3 before it is synced to the primary.
  expect(listKeys(await transport.invoke('ticket.list'))).toEqual([['S1', 'todo'], ['T1', 'todo'], ['T2', 'done'], ['T3', 'todo']]);
  const lists = net.rpcCalls().filter(call => call.method === 'ticket.list');
  expect(lists.map(call => call.url)).toContain(`${tunnelB}/api/rpc`);
  // Every list read is workspace scoped on every node.
  expect(lists.every(call => (call.params as { scope: string }).scope === 'workspace')).toBe(true);
});

// Source: on-demand ticket loading spec, discard late summary responses.
it('keeps the newer revision when an earlier summary request finishes last', async () => {
  const net = network();
  twoDevices(net);
  const older = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const row = { key: 'TEST-1', type: 'task', env: 'A', status: 'todo', activeSessions: 0 };
  let reads = 0;
  net.replies.set(`${tunnelA}/api/rpc`, init => {
    const { method, params } = JSON.parse(String(init?.body));
    if (method === 'project.catalog') return Response.json({ result: [] });
    expect(method).toBe('ticket.summaries');
    if (++reads === 1) { started.resolve(); return older.promise; }
    if (reads === 2) return Response.json({ result: { revision: 'instance:2', rows: [{ ...row, status: 'done' }] } });
    expect(params.revision).toBe('instance:2');
    return Response.json({ result: { revision: 'instance:2' } });
  });
  const transport = await setup({ net });
  const first = transport.invoke('ticket.summaries').catch((error: unknown) => error);
  await started.promise;
  expect(await transport.invoke('ticket.summaries')).toMatchObject([{ status: 'done' }]);
  older.resolve(Response.json({ result: { revision: 'instance:1', rows: [row] } }));
  expect(await first).toMatchObject({ name: 'AbortError' });
  expect(await transport.invoke('ticket.summaries')).toMatchObject([{ status: 'done' }]);
});

it('rejects a write to an execution ticket whose device is offline, then routes it there once the device is back', async () => {
  const net = network();
  twoDevices(net);
  const { listA, listB } = ticketRows();
  net.rpc(tunnelA, { 'ticket.list': () => listA, 'ticket.get': (params) => ({ key: params.key, type: 'task', env: 'B', status: 'todo', children: [] }),
    'ticket.update': (params) => params, 'router.status': () => ({ draining: false }) });
  net.rpc(tunnelB, { 'ticket.list': () => listB, 'ticket.transition': (params) => ({ key: params.key, status: params.to }) });
  const transport = await setup({ net });
  await transport.invoke('ticket.list');
  const error = await transport.invoke('ticket.transition', { key: 'T2', to: 'done' }).catch((reason: unknown) => reason);
  expect(error).toMatchObject({ name: 'NodeOfflineError', code: 'NODE_OFFLINE', node: 'B', message: DEVICE_OFFLINE_NOTICE });
  // The write never falls back to the primary node.
  expect(net.rpcCalls().filter(call => call.method === 'ticket.transition')).toHaveLength(0);
  // An execution ticket the list does not hold yet is looked up through the primary node first.
  const unknown = await transport.invoke('ticket.transition', { key: 'T9', to: 'done' }).catch((reason: unknown) => reason);
  expect(unknown).toMatchObject({ name: 'NodeOfflineError', node: 'B' });
  expect(net.rpcCalls().some(call => call.method === 'ticket.get' && (call.params as { key: string }).key === 'T9')).toBe(true);

  net.healthReply(tunnelB, health('B'));
  await transport.refresh();
  // Once B is online its own row replaces the primary's copy and its tickets are written there.
  expect(listKeys(await transport.invoke('ticket.list'))).toEqual([['S1', 'todo'], ['T1', 'todo'], ['T2', 'done'], ['T3', 'todo']]);
  expect(await transport.invoke('ticket.transition', { key: 'T2', to: 'done' })).toEqual({ key: 'T2', status: 'done' });
  expect(net.rpcCalls().filter(call => call.method === 'ticket.transition').map(call => call.url)).toEqual([`${tunnelB}/api/rpc`]);
  // Planning tickets and primary-only settings stay on the primary node.
  await transport.invoke('ticket.update', { key: 'S1', title: 'Renamed' });
  await transport.invoke('router.status');
  expect(net.rpcCalls().filter(call => ['ticket.update', 'router.status'].includes(call.method)).map(call => call.url)).toEqual([`${tunnelA}/api/rpc`, `${tunnelA}/api/rpc`]);
});

// Source: 2026-12-12 ticket detail architecture and diff viewer spec 5.5: the changes of a ticket live on its owning device.
it('sends ticket.changes and ticket.diff to the device that owns the ticket, and sends nothing while it is offline', async () => {
  const net = network();
  twoDevices(net, { b: health('B') });
  const { listA, listB } = ticketRows();
  const changes = { source: 'worktree', totals: { files: 1, additions: 1, deletions: 0 }, files: [], commits: [], fingerprint: 'f1' };
  net.rpc(tunnelA, { 'ticket.list': () => listA });
  net.rpc(tunnelB, { 'ticket.list': () => listB, 'ticket.changes': (params) => ({ ...changes, key: params.key }),
    'ticket.diff': (params) => ({ fingerprint: 'f1', files: [], omittedFiles: 0, commit: params.commit }) });
  const transport = await setup({ net });
  await transport.invoke('ticket.list');
  expect(await transport.invoke('ticket.changes', { key: 'T2' })).toMatchObject({ source: 'worktree', key: 'T2' });
  expect(await transport.invoke('ticket.diff', { key: 'T2', scope: 'commit', commit: 'abc1234' })).toMatchObject({ fingerprint: 'f1', commit: 'abc1234' });
  const sent = net.rpcCalls().filter(call => call.method === 'ticket.changes' || call.method === 'ticket.diff');
  expect(sent.map(call => [call.method, call.url])).toEqual([['ticket.changes', `${tunnelB}/api/rpc`], ['ticket.diff', `${tunnelB}/api/rpc`]]);
  // The owning device goes offline: neither request leaves the browser, and the primary node is not asked instead.
  net.healthReply(tunnelB, offline());
  await transport.refresh();
  await transport.refresh();
  for (const method of ['ticket.changes', 'ticket.diff']) {
    const error = await transport.invoke(method, { key: 'T2' }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ name: 'NodeOfflineError', code: 'NODE_OFFLINE', node: 'B', message: DEVICE_OFFLINE_NOTICE });
  }
  expect(net.rpcCalls().filter(call => call.method === 'ticket.changes' || call.method === 'ticket.diff')).toHaveLength(2);
});

// Project host routing: Story transitions that start planning prefer the registered project host.
it('routes Story start transitions to the online project host and preserves the owner fallback', async () => {
  const net = network();
  twoDevices(net, { b: health('B') });
  const story = { key: 'RP-1', type: 'story', project: 'reports/app', status: 'backlog' };
  const shared = { key: 'RP-2', type: 'story', project: 'reports/ci', status: 'backlog' };
  net.rpc(tunnelA, {
    'ticket.get': () => story, 'ticket.list': () => [story, shared],
    'project.catalog': () => [{ name: 'reports', hostVisible: true }, { name: story.project, hostVisible: false }, { name: shared.project, hostVisible: true }],
    'ticket.start': (params) => ({ ...story, ...params, status: 'in_progress' }),
  });
  net.rpc(tunnelB, {
    'project.catalog': () => [{ name: story.project, hostVisible: true }, { name: shared.project, hostVisible: true }],
    'workspace.doc.list': () => ({ documents: [] }),
    'ticket.start': (params) => ({ ...story, ...params, status: 'in_progress' }),
  });
  const transport = await setup({ net });
  await transport.invoke('workspace.doc.list', { project: story.project });
  expect(net.rpcCalls().filter(call => call.method === 'workspace.doc.list').map(call => call.url)).toEqual([`${tunnelB}/api/rpc`]);
  const request = { key: story.key, reason: 'Include totals' };
  await expect(transport.invoke('ticket.start', request)).resolves.toMatchObject({ status: 'in_progress' });
  await transport.invoke('ticket.list');
  await expect(transport.invoke('ticket.start', { key: shared.key })).resolves.toMatchObject({ status: 'in_progress' });
  expect(net.rpcCalls().filter(call => call.method === 'ticket.start').map(call => [call.url, call.params]))
    .toEqual([[`${tunnelB}/api/rpc`, request], [`${tunnelA}/api/rpc`, { key: shared.key }]]);
});

it.each(['story', 'epic'])('reads the %s activity transcript on its planner device and leaves other sessions on their owners', async type => {
  const net = network();
  twoDevices(net, { b: health('B') });
  const key = 'RP-1';
  const session = { kind: 'planner', sessionId: 'remote', planner: { env: 'B' }, status: 'running' };
  const previous = { ...session, sessionId: 'previous', planner: { env: 'A' }, status: 'completed' };
  const detail = { key, type, project: 'reports/app', updated_at: '2026-01-01T00:00:00.000Z', comments: [], sessions: [previous, session],
    live_stage: { kind: 'planner', inspect: { kind: 'session', sessionId: session.sessionId } } };
  const task = { key: 'RP-2', type: 'task', env: 'B' };
  net.rpc(tunnelA, {
    'ticket.get': params => params.key === task.key ? task : type === 'story' ? { key, type, project: detail.project, sessions: [previous] } : detail,
    'project.catalog': () => [{ name: detail.project, hostVisible: type === 'epic' }],
    'ticket.session.events': () => ({ events: ['primary history'] }),
    'ticket.session.list': () => [previous],
  });
  net.rpc(tunnelB, {
    'project.catalog': () => [{ name: detail.project, hostVisible: true }],
  // Existing planner sessions are routed by their recorded planner device.
    'ticket.transition': () => detail,
    'ticket.get': () => detail,
    'ticket.session.list': () => detail.sessions,
    'ticket.session.events': params => ({ events: [params.key, params.sessionId, params.direction] }),
  });
  const transport = await setup({ net });
  if (type === 'story') await transport.invoke('ticket.transition', { key, to: 'in_progress' });
  const sessionId = session.sessionId;
  await expect(transport.invoke('ticket.session.list', { key })).resolves.toEqual(detail.sessions);
  for (const direction of ['backward', 'forward']) {
    await expect(transport.invoke('ticket.session.events', { key, sessionId, direction, view: 'transcript' }))
      .resolves.toEqual({ events: [key, sessionId, direction] });
  }
  await expect(transport.invoke('ticket.session.events', { key, sessionId: previous.sessionId })).resolves.toEqual({ events: ['primary history'] });
  await expect(transport.invoke('ticket.session.events', { key: task.key, sessionId: 'worker', direction: 'forward' }))
    .resolves.toEqual({ events: [task.key, 'worker', 'forward'] });
  net.healthReply(tunnelB, offline());
  await transport.refresh();
  await transport.refresh();
  await expect(transport.invoke('ticket.session.events', { key, sessionId })).rejects.toMatchObject({ code: 'NODE_OFFLINE', node: 'B' });
});

it('keeps a locally launched planner on the loopback node when its display name omits .local', async () => {
  const net = network();
  twoDevices(net, { local: publishing('laptop.local'), b: health('B') });
  const key = 'RP-3';
  const sessionId = 'local-plan';
  net.rpc(local, {
    'ticket.get': () => ({ key, type: 'story', sessions: [{ kind: 'planner', sessionId, status: 'running', planner: { env: 'laptop' } }] }),
    'ticket.session.events': () => ({ events: ['local plan'] }),
  });
  const transport = await setup({ net });
  await transport.invoke('ticket.get', { key });
  await expect(transport.invoke('ticket.session.events', { key, sessionId })).resolves.toEqual({ events: ['local plan'] });
});

it('creates an execution ticket on the node that registers its project, and refuses while that node is offline', async () => {
  const net = network();
  twoDevices(net, { b: health('B') });
  net.rpc(tunnelA, { 'project.catalog': () => [{ name: 'P', hostVisible: false }], 'ticket.create': (params) => ({ key: 'T-NEW', ...params }) });
  net.rpc(tunnelB, { 'project.catalog': () => [{ name: 'P', hostVisible: true }], 'ticket.create': (params) => ({ key: 'T-NEW', ...params }),
    'ticket.attachment.upload': () => ({ token: 'real', id: 'sha' }) });
  const transport = await setup({ net });
  expect(await transport.invoke<{ key: string }>('ticket.create', { type: 'task', project: 'P', title: 'Work' })).toMatchObject({ key: 'T-NEW' });
  expect(net.rpcCalls().filter(call => call.method === 'ticket.create').map(call => call.url)).toEqual([`${tunnelB}/api/rpc`]);
  // A staged upload follows the ticket to the same node.
  const { token } = await transport.invoke<{ token: string }>('ticket.attachment.upload', { name: 'a.png', data: 'YQ==' });
  expect(net.rpcCalls().filter(call => call.method === 'ticket.attachment.upload')).toHaveLength(0);
  await transport.invoke('ticket.create', { type: 'task', project: 'P', title: 'With file', uploads: [token] });
  expect(net.rpcCalls().filter(call => call.method === 'ticket.attachment.upload').map(call => call.url)).toEqual([`${tunnelB}/api/rpc`]);

  net.healthReply(tunnelB, offline());
  // One silent round holds B online; a second in a row takes it offline.
  await transport.refresh(); await transport.refresh();
  const { token: staged } = await transport.invoke<{ token: string }>('ticket.attachment.upload', { name: 'b.png', data: 'YQ==' });
  const error = await transport.invoke('ticket.create', { type: 'task', project: 'P', title: 'Offline', uploads: [staged] }).catch((reason: unknown) => reason);
  expect(error).toMatchObject({ name: 'NodeOfflineError' });
  // Nothing was written anywhere, least of all to the primary node.
  expect(net.rpcCalls().filter(call => ['ticket.create', 'ticket.attachment.upload'].includes(call.method)).map(call => call.url))
    .toEqual([`${tunnelB}/api/rpc`, `${tunnelB}/api/rpc`, `${tunnelB}/api/rpc`]);
  // Planning tickets go to the primary node.
  await transport.invoke('ticket.create', { type: 'story', title: 'Plan' });
  expect(net.rpcCalls().filter(call => call.method === 'ticket.create').at(-1)?.url).toBe(`${tunnelA}/api/rpc`);
});

it('sends channel operations to the node that returned the channel and merges the activity of every node', async () => {
  const net = network();
  twoDevices(net, { b: health('B') });
  const general = { id: 'general', name: 'general', ownerBotId: 'bot', memberBotIds: ['bot'], createdAt: '2026-12-09T00:00:00Z' };
  const projectChannel = { id: 'proj-p', name: 'p', rootProject: 'P', ownerBotId: 'bot', memberBotIds: ['bot'], createdAt: '2026-12-09T00:00:00Z' };
  net.rpc(tunnelA, { 'channel.list': () => ({ channels: [general, projectChannel], unreadChannelIds: ['general'] }),
    'channel.read.mark': (params) => ({ channelId: params.channelId }),
    'ticket.activity': () => ({ items: [{ id: 'T1:1', kind: 'done', ticketKey: 'T1', ticketType: 'task', title: 'Own', at: '2026-12-09T10:00:00Z' }] }) });
  net.rpc(tunnelB, { 'channel.list': () => ({ channels: [general, projectChannel], unreadChannelIds: ['proj-p'] }),
    'channel.message.post': (params) => ({ id: 'm1', channelId: params.channelId }), 'project.catalog': () => [{ name: 'P', hostVisible: true }],
    'ticket.activity': () => ({ items: [{ id: 'T1:1', kind: 'done', ticketKey: 'T1', ticketType: 'task', title: 'Own', at: '2026-12-09T10:00:00Z' },
      { id: 'T2:review:x', kind: 'review', ticketKey: 'T2', ticketType: 'task', title: 'Remote', at: '2026-12-09T11:00:00Z' }] }) });
  const transport = await setup({ net });
  const channels = await transport.invoke<{ channels: { id: string }[]; unreadChannelIds?: string[] }>('channel.list');
  // General channels come from the primary node only; project channels from the node that runs the project.
  expect(channels.channels.map(channel => channel.id)).toEqual(['general', 'proj-p']);
  expect([...channels.unreadChannelIds ?? []].sort()).toEqual(['general', 'proj-p']);
  await vi.waitFor(() => expect(net.rpcCalls().some(call => call.method === 'project.catalog' && call.url === `${tunnelB}/api/rpc`)).toBe(true));
  await transport.invoke('channel.list');
  expect(await transport.invoke('channel.message.post', { channelId: 'proj-p', text: 'hi' })).toEqual({ id: 'm1', channelId: 'proj-p' });
  expect(net.rpcCalls().find(call => call.method === 'channel.message.post')?.url).toBe(`${tunnelB}/api/rpc`);
  await transport.invoke('channel.read.mark', { channelId: 'general' });
  expect(net.rpcCalls().find(call => call.method === 'channel.read.mark')?.url).toBe(`${tunnelA}/api/rpc`);
  const activity = await transport.invoke<{ items: { id: string }[] }>('ticket.activity');
  expect(activity.items.map(item => item.id)).toEqual(['T2:review:x', 'T1:1']);
});

const cachedReadState = (lastReadAt: string, readIds: string[]) => ({ 'wrenyard.feed.readState': { lastReadAt, readIds } });
const readMarks = (net: Network) => net.rpcCalls().filter(call => call.method === 'ticket.activity.markRead');

// Section 4.6: the read cursor is merged across the nodes and the browser cache, and every node ends up on it.
it('merges the read cursor of every online node with the browser cache and hands the merged cursor to each node', async () => {
  const net = network();
  twoDevices(net, { b: health('B') });
  const cursor = (state: ActivityReadState) => ({ 'ticket.activity': () => ({ items: [], readState: state }), 'ticket.activity.markRead': (params: ActivityReadState) => params });
  net.rpc(tunnelA, cursor({ lastReadAt: '2026-12-09T10:00:00Z', readIds: ['T1:h1'] }));
  net.rpc(tunnelB, cursor({ lastReadAt: '2026-12-09T11:00:00Z', readIds: ['T2:h1'] }));
  const transport = await setup({ net, cache: { ...cachedReadState('2026-12-09T09:00:00Z', ['T3:h1']) } });
  const merged: ActivityReadState = { lastReadAt: '2026-12-09T11:00:00Z', readIds: ['T3:h1', 'T1:h1', 'T2:h1'] };
  // The latest cutoff and the union of the read ids apply, in the order this browser and the nodes contributed them.
  expect(await transport.invoke<{ readState: ActivityReadState }>('ticket.activity')).toEqual({ items: [], readState: merged });
  expect(JSON.parse(localStorage.getItem('wrenyard.feed.readState')!)).toEqual(merged);
  // Each node lacks something the merged cursor holds and receives the whole cursor, which its own merge makes idempotent.
  await vi.waitFor(() => expect(readMarks(net).map(call => call.url).sort()).toEqual([`${tunnelA}/api/rpc`, `${tunnelB}/api/rpc`]));
  expect(readMarks(net).map(call => call.params)).toEqual([merged, merged]);
});

// Section 4.6: a node may hold read ids without any cutoff. Caching that cursor here must not drop the last-day starting baseline of a browser that reloads.
it('keeps the last-day starting baseline when the nodes return read ids without a cutoff', async () => {
  const net = network();
  twoDevices(net);
  const withoutCutoff: ActivityReadState = { lastReadAt: new Date(0).toISOString(), readIds: ['T1:h1'] };
  net.rpc(tunnelA, { 'ticket.activity': () => ({ items: [], readState: withoutCutoff }) });
  const transport = await setup({ net });
  expect((await transport.invoke<{ readState: ActivityReadState }>('ticket.activity')).readState).toEqual(withoutCutoff);
  // The cache holds exactly what the nodes hold: the ids and no cutoff.
  expect(JSON.parse(localStorage.getItem('wrenyard.feed.readState')!)).toEqual(withoutCutoff);
  // A browser that reloads reads the cursor through `loadReadState` and still counts only the last day as unread.
  const { loadReadState } = await import('../src/renderer/lib/activity-read-state');
  const now = Date.parse('2026-01-03T00:00:00.000Z');
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const reloaded = loadReadState();
  expect(reloaded.readIds).toEqual(['T1:h1']);
  expect(Date.parse(reloaded.lastReadAt)).toBe(now - day);
});

// Section 4.6: a mark is written to every online node, so every browser connected to one of them drops its dots.
it('sends a read mark to every online node with the merged cursor', async () => {
  const net = network();
  twoDevices(net, { b: health('B') });
  const cursor = (state: ActivityReadState) => ({ 'ticket.activity.markRead': (params: ActivityReadState) => params, 'ticket.activity': () => ({ items: [], readState: state }) });
  net.rpc(tunnelA, cursor({ lastReadAt: '2026-12-09T10:00:00Z', readIds: ['T1:h1'] }));
  net.rpc(tunnelB, cursor({ lastReadAt: '2026-12-09T10:00:00Z', readIds: ['T1:h1'] }));
  const transport = await setup({ net, cache: { ...cachedReadState('2026-12-09T10:00:00Z', ['T1:h1']) } });
  // A single item marked read carries the cached cursor along, so each node merges one complete cursor.
  expect(await transport.invoke<ActivityReadState>('ticket.activity.markRead', { readIds: ['T2:h1'] }))
    .toEqual({ lastReadAt: '2026-12-09T10:00:00Z', readIds: ['T1:h1', 'T2:h1'] });
  expect(readMarks(net).map(call => call.url).sort()).toEqual([`${tunnelA}/api/rpc`, `${tunnelB}/api/rpc`]);
  expect(readMarks(net).map(call => call.params)).toEqual([
    { lastReadAt: '2026-12-09T10:00:00Z', readIds: ['T1:h1', 'T2:h1'] }, { lastReadAt: '2026-12-09T10:00:00Z', readIds: ['T1:h1', 'T2:h1'] },
  ]);
  expect(JSON.parse(localStorage.getItem('wrenyard.feed.readState')!)).toEqual({ lastReadAt: '2026-12-09T10:00:00Z', readIds: ['T1:h1', 'T2:h1'] });
});

// Section 4.6: a node that was offline while activity was marked read elsewhere is caught up once it answers again.
it('catches a node up once when it comes back online behind the merged read cursor', async () => {
  const net = network();
  twoDevices(net);
  net.rpc(tunnelA, { 'ticket.activity': () => ({ items: [], readState: { lastReadAt: '2026-12-09T10:00:00Z', readIds: ['T1:h1'] } }), 'ticket.activity.markRead': (params: ActivityReadState) => params });
  // B still holds the cursor from before it went offline, which has an older cutoff and lacks the newer read ids.
  let cursorB: ActivityReadState = { lastReadAt: '2026-12-09T08:00:00Z', readIds: ['T9:h1'] };
  net.rpc(tunnelB, { 'ticket.activity': () => ({ items: [], readState: cursorB }), 'ticket.activity.markRead': (params: ActivityReadState) => { cursorB = params; return params; } });
  const transport = await setup({ net, cache: { ...cachedReadState('2026-12-09T09:00:00Z', ['T3:h1']) } });
  const merged: ActivityReadState = { lastReadAt: '2026-12-09T10:00:00Z', readIds: ['T3:h1', 'T1:h1'] };
  expect((await transport.invoke<{ readState: ActivityReadState }>('ticket.activity')).readState).toEqual(merged);
  // An offline node receives nothing; only this device's node, which lacks the cached read id, is caught up.
  await vi.waitFor(() => expect(readMarks(net).map(call => call.url)).toEqual([`${tunnelA}/api/rpc`]));
  expect(readMarks(net)[0]!.params).toEqual(merged);

  net.healthReply(tunnelB, health('B'));
  await transport.refresh();
  expect(transport.nodes().find(node => node.name === 'B')).toMatchObject({ online: true });
  // The first activity read that sees B merges its cursor and hands it the merged cursor exactly once.
  expect((await transport.invoke<{ readState: ActivityReadState }>('ticket.activity')).readState).toEqual({ ...merged, readIds: ['T3:h1', 'T1:h1', 'T9:h1'] });
  await vi.waitFor(() => expect(readMarks(net).filter(call => call.url === `${tunnelB}/api/rpc`)).toHaveLength(1));
  expect(readMarks(net).find(call => call.url === `${tunnelB}/api/rpc`)!.params).toEqual({ lastReadAt: '2026-12-09T10:00:00Z', readIds: ['T3:h1', 'T1:h1', 'T9:h1'] });
  await transport.invoke('ticket.activity');
  expect(readMarks(net).filter(call => call.url === `${tunnelB}/api/rpc`)).toHaveLength(1);
});

it('follows the event stream of every online node and drops a node that goes offline', async () => {
  const net = network();
  twoDevices(net, { b: health('B') });
  const signals: AbortSignal[] = [];
  const frames = (text: string) => new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(`data: ${text}\n\n`)); } }),
    { headers: { 'content-type': 'text/event-stream' } });
  net.replies.set(`${tunnelA}/api/events`, init => { signals.push(init!.signal!); return frames('{"kind":"workspace.changed","data":{"node":"A"}}'); });
  net.replies.set(`${tunnelB}/api/events`, init => { signals.push(init!.signal!); return frames('{"kind":"workspace.changed","data":{"node":"B"}}'); });
  const transport = await setup({ net });
  const seen: unknown[] = [];
  const unsubscribe = transport.events(event => seen.push((JSON.parse(event.data) as { data: { node: string } }).data.node), () => '/api/events');
  await vi.waitFor(() => expect(seen).toEqual(['A', 'B']));
  expect(net.urls('/api/events').sort()).toEqual([`${tunnelA}/api/events`, `${tunnelB}/api/events`]);
  // B stays followed through one silent round; the second in a row drops it.
  net.healthReply(tunnelB, offline());
  await transport.refresh();
  expect(signals[1]?.aborted).toBe(false);
  await transport.refresh();
  await vi.waitFor(() => expect(signals[1]?.aborted).toBe(true));
  expect(signals[0]?.aborted).toBe(false);
  unsubscribe();
  expect(signals[0]?.aborted).toBe(true);
});

it('bounces to the Access login of one public node at a time only while no node is online, each on a 30 second cooldown', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-09T12:00:00Z'));
  const needsLogin = (init?: RequestInit) => init?.redirect === 'manual' ? { type: 'opaqueredirect' } as unknown as Response : offline();
  const net = network();
  // No node is online yet; the compat entry and custom remote tunnels all need Access login.
  net.healthReply(local, offline());
  net.healthReply(hosted, needsLogin);
  net.healthReply(tunnelA, needsLogin);
  net.healthReply(tunnelB, needsLogin);
  const cache = { [profileKey]: { remotes: [{ url: tunnelA, token: '' }, { url: tunnelB, token: '' }] } };
  const to = `?to=${encodeURIComponent(`${hostedPage}/`)}`;
  const compatReturn = `${hosted}/api/auth-return${to}`;
  const tunnelReturn = (base: string) => `${base}/api/auth-return${to}`;
  const transport = await setup({ net, cache });
  // The compat entry comes before custom remotes, and only the first node redirects; the loopback candidate never does.
  expect(assign.mock.calls.map(call => call[0])).toEqual([compatReturn]);
  // The same document never redirects twice, whatever further probe rounds find.
  await transport.refresh(); await transport.refresh();
  expect(assign).toHaveBeenCalledTimes(1);
  // Back from the login: the first node is in cooldown, so the next public node takes its turn.
  await setup({ net, cache, keepSession: true });
  expect(assign.mock.calls.map(call => call[0])).toEqual([compatReturn, tunnelReturn(tunnelA)]);
  await setup({ net, cache, keepSession: true });
  expect(assign.mock.calls.map(call => call[0])).toEqual([compatReturn, tunnelReturn(tunnelA), tunnelReturn(tunnelB)]);
  // Thirty seconds later the cooldown is over and the first node is tried again.
  vi.setSystemTime(new Date('2026-12-09T12:00:31Z'));
  await setup({ net, cache, keepSession: true });
  expect(assign.mock.calls[3]![0]).toBe(compatReturn);
});

it('never redirects the page when a local or LAN primary route is online, on RPC failure, or on media fetch errors', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T12:00:00Z'));
  const needsLogin = (init?: RequestInit) => init?.redirect === 'manual' ? { type: 'opaqueredirect' } as unknown as Response : offline();
  const untunneled = [{ name: 'A', tunnel: tunnelA }, { name: 'B' }];

  // 1. Local primary online while hosted, peer tunnels and legacy relay all have expired Access cookies.
  const multiRoute = network();
  twoDevices(multiRoute, { local: publishing('A', untunneled, true), a: needsLogin, b: needsLogin, relayEnabled: true });
  multiRoute.healthReply(hosted, needsLogin);
  multiRoute.healthReply(`${relay}/n/A`, needsLogin);
  multiRoute.healthReply(`${relay}/n/B`, needsLogin);
  const localPrimary = await setup({ net: multiRoute });
  expect(localPrimary.primary()?.route).toBe('local');
  expect(assign).not.toHaveBeenCalled();

  // Subsequent background probe rounds after cooldown still must not navigate the page away.
  vi.setSystemTime(new Date('2026-12-10T12:01:00Z'));
  await localPrimary.refresh();
  expect(assign).not.toHaveBeenCalled();

  // 2. Peer online over LAN (`route: 'lan'`) while its backup direct tunnel and hosted gateway have expired Access cookies:
  // probes, background refreshes, and a failing RPC routed to that LAN peer must never redirect.
  const lanNet = network();
  const lanPeer = forwarded(local, 'studio-lan');
  lanNet.healthReply(local, meshHealth('local-host', meshEntry('studio-lan', { reach: 'lan', publicUrl: tunnelA })));
  lanNet.healthReply(lanPeer, health('studio-lan'));
  lanNet.healthReply(hosted, needsLogin);
  lanNet.healthReply(tunnelA, needsLogin);
  lanNet.rpc(local, { 'ticket.get': () => ({ key: 'TEST-2', type: 'task', env: 'studio-lan' }) });
  lanNet.replies.set(`${lanPeer}/api/rpc`, () => offline());
  const lanTransport = await setup({ net: lanNet });
  expect(lanTransport.nodes().find(node => node.name === 'studio-lan')).toMatchObject({ online: true, route: 'lan', base: lanPeer });
  expect(assign).not.toHaveBeenCalled();
  vi.setSystemTime(new Date('2026-12-10T12:02:00Z'));
  await lanTransport.refresh();
  expect(assign).not.toHaveBeenCalled();
  await expect(lanTransport.invoke('ticket.runtime.get', { key: 'TEST-2' })).rejects.toThrow();
  expect(assign).not.toHaveBeenCalled();

  // 3. Independent RPC failure while primary is online must never redirect.
  const rpcNet = network();
  rpcNet.healthReply(local, offline());
  rpcNet.healthReply(hosted, health('remote-primary'));
  rpcNet.healthReply(tunnelB, needsLogin);
  rpcNet.replies.set(`${hosted}/api/rpc`, () => offline());
  const rpcTransport = await setup({ net: rpcNet });
  expect(rpcTransport.primary()?.route).toBe('direct');
  expect(assign).not.toHaveBeenCalled();
  // Even if hosted starts returning opaqueredirect on health when RPC fails, the active session stays intact.
  rpcNet.healthReply(hosted, needsLogin);
  await expect(rpcTransport.invoke('daemon.status')).rejects.toThrow();
  expect(assign).not.toHaveBeenCalled();

  // 4. Clean media fetch failure test (never polluted by a startup bounce): primary online, media endpoint fails.
  const mediaPath = `/api/evidence/TEST-1/${'a'.repeat(64)}`;
  const mediaNet = network();
  mediaNet.healthReply(local, health('local-primary'));
  mediaNet.healthReply(hosted, needsLogin);
  mediaNet.rpc(local, { 'ticket.get': () => ({ key: 'TEST-1', type: 'task', env: 'local-primary' }) });
  mediaNet.replies.set(`${local}${mediaPath}`, () => offline());
  const mediaTransport = await setup({ net: mediaNet });
  expect(assign).not.toHaveBeenCalled();
  await expect(mediaTransport.fetch(mediaPath)).rejects.toThrow();
  expect(assign).not.toHaveBeenCalled();

  // 5. Once a remote primary node has been online in this document, later Access expiry on background probes
  // and subsequent media failures must not kick the user out of their current page.
  const expiring = network();
  let expired = false;
  expiring.healthReply(local, offline());
  expiring.healthReply(hosted, init => expired ? needsLogin(init) : health('remote')());
  const remoteSession = await setup({ net: expiring });
  expect(remoteSession.primary()?.route).toBe('direct');
  expect(assign).not.toHaveBeenCalled();
  expired = true;
  await remoteSession.refresh();
  await remoteSession.refresh();
  expect(remoteSession.primary()).toBeUndefined();
  expect(assign).not.toHaveBeenCalled();
  expiring.replies.set(`${hosted}${mediaPath}`, () => offline());
  await expect(remoteSession.fetch(mediaPath)).rejects.toThrow();
  expect(assign).not.toHaveBeenCalled();

  // 6. With no reachable node publishing an enabled relay, no request names a relay address at all.
  const closed = network();
  twoDevices(closed, { a: publishing('A'), b: health('B') });
  await setup({ net: closed });
  expect(closed.calls.filter(call => call.url.includes(relay))).toHaveLength(0);
});

it('verifies workspace identity in resolveMedia just like fetchPath before exposing a cross-origin media URL', async () => {
  const net = network();
  const evidencePath = `/api/evidence/TEST-1/${'c'.repeat(64)}`;
  let remoteRoot = '/workspace/shared';
  net.healthReply(local, health('A'));
  net.healthReply(tunnelB, health('B'));
  net.rpc(local, {
    'daemon.status': () => ({ workspaceConfigured: true, workspaceRoot: '/workspace/shared' }),
    'workspace.vcs.status': () => ({ upstream: 'origin/main' }),
    'ticket.get': () => ({ key: 'TEST-1', type: 'task', env: 'B' }),
  });
  net.rpc(tunnelB, {
    'daemon.status': () => ({ workspaceConfigured: true, workspaceRoot: remoteRoot }),
    'workspace.vcs.status': () => ({ upstream: remoteRoot === '/workspace/shared' ? 'origin/main' : 'origin/other' }),
  });
  const transport = await setup({ net, cache: { [profileKey]: { remotes: [{ url: tunnelB, token: '' }] } } });
  await transport.workspaceStatus(true);
  // While node B shares the active workspace, resolveMedia returns node B.
  expect(await transport.resolveMedia(evidencePath)).toMatchObject({ name: 'B', base: tunnelB });
  // Once node B switches to another workspace, resolveMedia refuses to expose its URL.
  remoteRoot = '/workspace/other';
  await transport.refreshWorkspace();
  await expect(transport.resolveMedia(evidencePath)).rejects.toThrow('设备已切换到其他工作区');
});

it('lists the devices of the cache as offline with their last version and time until a round answers, and keeps them so once they stop answering', async () => {
  const net = network();
  const seenAt = Date.now() - 3_600_000;
  net.healthReply(hosted, offline()); net.healthReply(tunnelB, offline());
  let answerA!: () => void;
  const waiting = new Promise<void>(resolve => { answerA = resolve; });
  net.healthReply(local, async () => { await waiting; return publishing('A')(); });
  // An older Web App left a selection behind.
  const transport = await setup({ net, settle: false, cache: { [meshKey]: {
    [nodeAId]: { name: 'A', route: 'local', base: local, version: '1.9.0', seenAt },
    [nodeBId]: { name: 'B', route: 'tunnel', base: tunnelB, version: '1.9.0', seenAt },
  }, [profileKey]: { selected: hosted, remotes: [] } } });
  // Until the first round settles, the cached devices show offline with their last version and time.
  expect(transport.nodes()).toMatchObject([{ name: 'A', online: false, version: '1.9.0', seenAt }, { name: 'B', online: false, version: '1.9.0', seenAt }]);
  answerA();
  await transport.refresh();
  expect(transport.primary()).toMatchObject({ name: 'A', route: 'local', version: '2.0.0' });
  // A node that goes offline keeps its last version and online time, and the endpoint falls back to the compat entry.
  net.healthReply(local, offline()); net.healthReply(tunnelA, offline());
  await transport.refresh(); await transport.refresh();
  expect(transport.nodes()).toMatchObject([{ name: 'A', online: false, version: '2.0.0' }, { name: 'B', online: false, version: '1.9.0' }]);
  expect(meshCache()[nodeAId]).toMatchObject({ route: 'local', base: local, version: '2.0.0' });
  expect(transport.defaultBase()).toBe(hosted);
  const { readProfiles } = await import('../src/renderer/lib/connection-profiles');
  expect(readProfiles()).toEqual({ remotes: [] });
});

// ST-6: unified ticket status spec, section 3.4. A device on an older version still answers with the retired review status.
it('maps the retired review status of an older device to in progress in every ticket read', async () => {
  const net = network();
  twoDevices(net, { local: publishing('A'), b: offline() });
  const row = { key: 'T1', type: 'task', env: 'A', status: 'in_review' };
  const moves = [
    { id: 'm1', text: '状态：进行中 → 待审核', event: { kind: 'status', from: 'in_progress', to: 'in_review' } },
    { id: 'm2', text: '状态：待审核 → 已完成', event: { kind: 'status', from: 'in_review', to: 'done' } },
  ];
  const summaries = vi.fn((_params: Record<string, unknown>) => ({ revision: 'r1', rows: [row], removed: [] }));
  net.rpc(local, {
    'project.catalog': () => [], 'ticket.list': () => [row], 'ticket.summaries': summaries,
    'ticket.get': () => ({ ...row, meta: { todo_id: '0123abcd' }, children: [row], story_tasks: [row] }),
    'ticket.tree': () => ({ roots: [{ ...row, type: 'story', children: [row].map(child => ({ ...child, children: [] })) }], bugs: [{ ...row, affects: [] }] }),
    'ticket.chat.list': () => ({ messages: moves }),
  });
  const transport = await setup({ net });
  expect(await transport.invoke('ticket.list', { status: ['in_progress'] })).toMatchObject([{ key: 'T1', status: 'in_progress' }]);
  const working = await transport.invoke('ticket.summaries', { status: ['in_progress'] });
  expect(working).toMatchObject([{ key: 'T1', status: 'in_progress' }]);
  // An older device lists these tickets only when the filter names their recorded status.
  expect(summaries).toHaveBeenLastCalledWith(expect.objectContaining({ status: ['in_progress', 'in_review'] }));
  const detail = await transport.invoke('ticket.get', { key: 'T1' });
  expect(detail).toMatchObject({ status: 'in_progress', meta: { awaiting_decision: {} } });
  const answers = [detail, working, await transport.invoke('ticket.tree', {}),
    await transport.invoke('ticket.chat.list', { key: 'T1' })];
  expect(answers.at(-1)).toMatchObject({ messages: [{ id: 'm2', text: '状态：进行中 → 已完成' }] });
  expect(JSON.stringify(answers)).toContain('in_progress');
  expect(JSON.stringify(answers)).not.toMatch(/in_review|待审核/);
});

// WY-886: Cross-node fan-out & attribution for connector.list and agent.list, plus nodeKey routing for connector mutations.
it('fans out connector.list across online nodes in the workspace, annotates host nodeKey/nodeName, tolerates partial failure, and isolates other workspaces', async () => {
  const net = network();
  const tunnelC = 'https://c.example';
  const pc3Id = nodeIdOf('OFFICE-PC3');
  const macId = nodeIdOf('Mac-Studio');
  const otherId = nodeIdOf('Other-WS');
  net.healthReply(local, offline());
  net.healthReply(hosted, publishing('Mac-Studio', [
    { name: 'Mac-Studio', tunnel: tunnelA },
    { name: 'OFFICE-PC3', tunnel: tunnelB },
    { name: 'Other-WS', tunnel: tunnelC },
  ]));
  net.healthReply(tunnelA, health('Mac-Studio'));
  net.healthReply(tunnelB, health('OFFICE-PC3'));
  net.healthReply(tunnelC, health('Other-WS'));

  const wecom = {
    id: 'wecom-pc3-01',
    platform: 'wecom',
    botId: 'ops-bot',
    members: [{ id: 'wx-u1', displayName: '张三' }],
    enabled: true,
    credentialsConfigured: { botId: true, secret: true },
    credentialsHint: { botId: '••••7a9b', secret: '••••4321' },
    status: 'connected',
    account: '企微值班助手',
  };
  const otherConn = {
    id: 'tg-other-01',
    platform: 'telegram',
    botId: 'ops-bot',
    members: [],
    enabled: true,
    credentialsConfigured: { token: true },
    status: 'connected',
  };

  net.rpc(tunnelA, {
    'daemon.status': () => ({ workspaceConfigured: true, workspaceRoot: '/ws/main' }),
    'workspace.vcs.status': () => ({ upstream: 'origin/main' }),
    'connector.list': () => ({ connectors: [] }),
  });
  net.rpc(tunnelB, {
    'daemon.status': () => ({ workspaceConfigured: true, workspaceRoot: '/ws/main' }),
    'workspace.vcs.status': () => ({ upstream: 'origin/main' }),
    'connector.list': () => ({ connectors: [wecom] }),
  });
  net.rpc(tunnelC, {
    'daemon.status': () => ({ workspaceConfigured: true, workspaceRoot: '/ws/other' }),
    'workspace.vcs.status': () => ({ upstream: 'origin/other' }),
    'connector.list': () => ({ connectors: [otherConn] }),
  });

  const transport = await setup({ net });
  await transport.workspaceStatus(true);
  expect(transport.primary()?.name).toBe('Mac-Studio'); // direct routes tie-break alphabetically

  // Also upgrade Mac-Studio to local route so OFFICE-PC3 is unambiguously a non-primary remote node.
  net.healthReply(local, publishing('Mac-Studio', [
    { name: 'Mac-Studio', tunnel: tunnelA },
    { name: 'OFFICE-PC3', tunnel: tunnelB },
    { name: 'Other-WS', tunnel: tunnelC },
  ]));
  net.rpc(local, {
    'daemon.status': () => ({ workspaceConfigured: true, workspaceRoot: '/ws/main' }),
    'workspace.vcs.status': () => ({ upstream: 'origin/main' }),
    'connector.list': () => ({ connectors: [] }),
  });
  await transport.refresh();
  await transport.workspaceStatus(true);
  expect(transport.primary()).toMatchObject({ name: 'Mac-Studio', nodeId: macId, route: 'local' });

  const listed = await transport.invoke<{ connectors: Array<Record<string, unknown>> }>('connector.list');
  expect(listed.connectors).toEqual([
    { ...wecom, nodeKey: pc3Id, nodeName: 'OFFICE-PC3' },
  ]);
  expect(listed.connectors.some(entry => entry.id === 'tg-other-01')).toBe(false);

  // Partial failure on primary must not hide connectors on OFFICE-PC3.
  net.replies.set(`${local}/api/rpc`, init => {
    const { method } = JSON.parse(String(init?.body)) as { method: string };
    if (method === 'connector.list') return new Response(null, { status: 500 });
    return Response.json({ result: { workspaceConfigured: true, workspaceRoot: '/ws/main' } });
  });
  const resilient = await transport.invoke<{ connectors: Array<Record<string, unknown>> }>('connector.list');
  expect(resilient.connectors).toEqual([
    { ...wecom, nodeKey: pc3Id, nodeName: 'OFFICE-PC3' },
  ]);
  expect(transport.nodes().some(node => node.nodeId === otherId)).toBe(true);
});

it('routes connector.save, setEnabled, delete, and test to the owning nodeKey, strips nodeKey on the wire, and refuses when offline', async () => {
  const net = network();
  const pc3Id = nodeIdOf('OFFICE-PC3');
  const pc3Peers = [{ name: 'Mac-Studio', tunnel: tunnelA }, { name: 'OFFICE-PC3', tunnel: tunnelB }];
  net.healthReply(local, publishing('Mac-Studio', pc3Peers));
  net.healthReply(hosted, publishing('Mac-Studio', pc3Peers));
  net.healthReply(tunnelA, health('Mac-Studio'));
  net.healthReply(tunnelB, health('OFFICE-PC3'));

  let stored = {
    id: 'wecom-pc3-01',
    platform: 'wecom',
    botId: 'ops-bot',
    members: [{ id: 'wx-u1', displayName: '张三' }],
    enabled: true,
    credentialsConfigured: { botId: true, secret: true },
    credentialsHint: { botId: '••••7a9b', secret: '••••4321' },
    status: 'connected',
    account: '企微值班助手',
  };

  net.rpc(local, {
    'connector.list': () => ({ connectors: [] }),
  });
  net.rpc(tunnelB, {
    'connector.list': () => ({ connectors: [stored] }),
    'connector.setEnabled': params => {
      expect(params).not.toHaveProperty('nodeKey');
      stored = { ...stored, enabled: Boolean(params.enabled), status: params.enabled ? 'connecting' : 'disconnected' };
      return { connector: stored };
    },
    'connector.save': params => {
      expect(params).not.toHaveProperty('nodeKey');
      stored = { ...stored, members: params.members as typeof stored.members };
      return { connector: stored };
    },
    'connector.test': params => {
      expect(params).not.toHaveProperty('nodeKey');
      return { ok: true, account: '企微值班助手' };
    },
    'connector.delete': params => {
      expect(params).not.toHaveProperty('nodeKey');
      return { deleted: true };
    },
  });

  const transport = await setup({ net });
  expect(transport.primary()?.name).toBe('Mac-Studio');

  // Populate ownership index from fan-out.
  const listed = await transport.invoke<{ connectors: Array<{ id: string; nodeKey?: string; nodeName?: string }> }>('connector.list');
  expect(listed.connectors).toMatchObject([{ id: 'wecom-pc3-01', nodeKey: pc3Id, nodeName: 'OFFICE-PC3' }]);

  // 1. Explicit nodeKey routes connector.setEnabled to OFFICE-PC3 and preserves node attribution in response.
  const toggled = await transport.invoke<{ connector: { id: string; enabled: boolean; nodeKey?: string; nodeName?: string } }>(
    'connector.setEnabled',
    { id: 'wecom-pc3-01', enabled: false, nodeKey: pc3Id },
  );
  expect(toggled.connector).toMatchObject({ id: 'wecom-pc3-01', enabled: false, nodeKey: pc3Id, nodeName: 'OFFICE-PC3' });

  // 2. Implicit routing (no nodeKey passed) still resolves OFFICE-PC3 from indexed connector ownership.
  const saved = await transport.invoke<{ connector: { id: string; nodeKey?: string; nodeName?: string } }>(
    'connector.save',
    { id: 'wecom-pc3-01', platform: 'wecom', botId: 'ops-bot', members: [{ id: 'wx-u2', displayName: '李四' }], enabled: true },
  );
  expect(saved.connector).toMatchObject({ id: 'wecom-pc3-01', nodeKey: pc3Id, nodeName: 'OFFICE-PC3' });

  // 3. Explicit nodeKey routes connector.test to OFFICE-PC3 without leaking nodeKey in RPC payload.
  const tested = await transport.invoke<{ ok: boolean; account?: string }>(
    'connector.test',
    { id: 'wecom-pc3-01', platform: 'wecom', nodeKey: pc3Id },
  );
  expect(tested).toEqual({ ok: true, account: '企微值班助手' });

  // 4. Explicit nodeKey routes connector.delete to OFFICE-PC3.
  const deleted = await transport.invoke<{ deleted: true }>(
    'connector.delete',
    { id: 'wecom-pc3-01', nodeKey: pc3Id },
  );
  expect(deleted).toEqual({ deleted: true });

  const connectorWriteCalls = net.rpcCalls().filter(call =>
    ['connector.setEnabled', 'connector.save', 'connector.test', 'connector.delete'].includes(call.method),
  );
  expect(connectorWriteCalls.map(call => [call.url, call.method])).toEqual([
    [`${tunnelB}/api/rpc`, 'connector.setEnabled'],
    [`${tunnelB}/api/rpc`, 'connector.save'],
    [`${tunnelB}/api/rpc`, 'connector.test'],
    [`${tunnelB}/api/rpc`, 'connector.delete'],
  ]);
  for (const call of connectorWriteCalls) {
    expect(call.params).not.toHaveProperty('nodeKey');
  }

  // 5. Offline target rejects with NodeOfflineError and never falls back to primary.
  net.healthReply(tunnelB, offline());
  await transport.refresh();
  await transport.refresh();
  await expect(
    transport.invoke('connector.setEnabled', { id: 'wecom-pc3-01', enabled: true, nodeKey: pc3Id }),
  ).rejects.toMatchObject({ name: 'NodeOfflineError', code: 'NODE_OFFLINE', node: 'OFFICE-PC3' });
  expect(net.rpcCalls().filter(call => call.url === `${local}/api/rpc` && call.method === 'connector.setEnabled')).toHaveLength(0);
});

it('fans out agent.list across online nodes with runtime attribution and routes agent.get / new connector.save for remote-only bots', async () => {
  const net = network();
  const macId = nodeIdOf('Mac-Studio');
  const pc3Id = nodeIdOf('OFFICE-PC3');
  const pc3Peers = [{ name: 'Mac-Studio', tunnel: tunnelA }, { name: 'OFFICE-PC3', tunnel: tunnelB }];
  net.healthReply(local, publishing('Mac-Studio', pc3Peers));
  net.healthReply(hosted, publishing('Mac-Studio', pc3Peers));
  net.healthReply(tunnelA, health('Mac-Studio'));
  net.healthReply(tunnelB, health('OFFICE-PC3'));

  const makeBot = (overrides: Record<string, unknown>) => ({
    id: 'shared-bot',
    name: '巡检助手',
    enabled: true,
    notifications: true,
    status: 'idle',
    location: 'workspace',
    primary: false,
    pinned: false,
    directory: '/ws/bots/shared-bot',
    tools: ['message'],
    queued: 0,
    ...overrides,
  });

  const sharedIdle = makeBot({ id: 'shared-bot', name: '共享助手', primary: true, status: 'idle' });
  const sharedRunningOnPc3 = makeBot({
    id: 'shared-bot',
    name: '共享助手',
    primary: true,
    status: 'running',
    lastWakeAt: '2026-12-27T11:30:00.000Z',
  });
  const pc3OnlyBot = makeBot({
    id: 'pc3-wecom-bot',
    name: 'PC3 企微助手',
    location: 'device',
    directory: '/pc3/bots/pc3-wecom-bot',
  });

  net.rpc(local, {
    'agent.list': () => ({ bots: [sharedIdle] }),
  });
  net.rpc(tunnelB, {
    'agent.list': () => ({ bots: [sharedRunningOnPc3, pc3OnlyBot] }),
    'agent.get': params => ({ bot: pc3OnlyBot, config: '{}', identity: 'PC3 bot', memory: [] }),
    'connector.save': params => ({
      connector: {
        id: 'wecom-created',
        platform: params.platform,
        botId: params.botId,
        members: params.members,
        enabled: true,
        credentialsConfigured: { botId: true, secret: true },
        status: 'connecting',
      },
    }),
  });

  const transport = await setup({ net });
  const listed = await transport.invoke<{ bots: Array<Record<string, unknown>> }>('agent.list');
  expect(listed.bots.map(bot => bot.id)).toEqual(['shared-bot', 'pc3-wecom-bot']);

  // Shared workspace bot prefers active running runtime on OFFICE-PC3 while listing both online nodes.
  expect(listed.bots[0]).toMatchObject({
    id: 'shared-bot',
    status: 'running',
    nodeKey: pc3Id,
    nodeName: 'OFFICE-PC3',
    runtimeNodes: [
      { nodeKey: pc3Id, nodeName: 'OFFICE-PC3', status: 'running', isSelf: false },
      { nodeKey: macId, nodeName: 'Mac-Studio', status: 'idle', isSelf: true },
    ],
  });

  // Device-local bot on OFFICE-PC3 surfaces with its host node attribution.
  expect(listed.bots[1]).toMatchObject({
    id: 'pc3-wecom-bot',
    nodeKey: pc3Id,
    nodeName: 'OFFICE-PC3',
    runtimeNodes: [
      { nodeKey: pc3Id, nodeName: 'OFFICE-PC3', status: 'idle', isSelf: false },
    ],
  });

  // agent.get for the PC3-only bot routes to OFFICE-PC3.
  const detail = await transport.invoke<{ bot: { id: string; nodeKey?: string; nodeName?: string } }>('agent.get', { id: 'pc3-wecom-bot' });
  expect(detail.bot).toMatchObject({ id: 'pc3-wecom-bot', nodeKey: pc3Id, nodeName: 'OFFICE-PC3' });
  expect(net.rpcCalls().find(call => call.method === 'agent.get')?.url).toBe(`${tunnelB}/api/rpc`);

  // Creating a new connector for the PC3-only bot without explicit nodeKey routes to its host node OFFICE-PC3.
  const created = await transport.invoke<{ connector: { id: string; nodeKey?: string; nodeName?: string } }>('connector.save', {
    platform: 'wecom',
    botId: 'pc3-wecom-bot',
    members: [],
    credentials: { botId: 'bot-1', secret: 'sec-1234567890' },
  });
  expect(created.connector).toMatchObject({ id: 'wecom-created', nodeKey: pc3Id, nodeName: 'OFFICE-PC3' });
  expect(net.rpcCalls().find(call => call.method === 'connector.save')?.url).toBe(`${tunnelB}/api/rpc`);
});
