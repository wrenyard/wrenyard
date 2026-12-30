// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://app.wrenyard.com/tasks"}
// Source: on-demand ticket loading spec, idle refresh, multi-device reconciliation and selected details.
import { recordMerge } from '../../../tests/spec/_ticket-delivery.ts';
import type { WatchListener, WatchOptionsWithStringEncoding } from 'node:fs';
import { copyFile, mkdtemp, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import type { TicketSummaryResult } from '@wrenyard/protocol/workspace';
import { normalizeWrenyardServiceConfig } from '../../daemon/lib/config/normalize.mts';
import { TicketBoard } from '../../daemon/lib/core/ticket/store.mts';
import { AgentExecutor } from '../../daemon/lib/daemon/execution/index.mts';
import { TicketRouterService } from '../../daemon/lib/daemon/services/ticket-router-service.mts';
import { getWrenyardEventBus } from '../../daemon/lib/events/event-bus.mts';
import { registerTicketHandlers } from '../../daemon/lib/server/handlers/ticket.mts';
import { RpcRouter } from '../../daemon/lib/server/rpc-router.mts';
import { fixedBudget } from '../../daemon/tests/resource-fixtures.ts';

const generation = 1;
const local = 'http://127.0.0.1:47821';
const tunnel = 'https://beta.example';
const specClock = new Date('2026-01-03T00:00:00.000Z');
const watchedTicketDirs = new Set<string>();

// macOS can batch directory events for seconds. Watch existing ticket files via
// kqueue too, so listeners fire immediately under heavy FSEvents load.
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  if (process.platform !== 'darwin') return fs;
  const watch = ((path: string, options: WatchOptionsWithStringEncoding, listener: WatchListener<string>) => {
    const directory = fs.watch(path, options, listener);
    if (!watchedTicketDirs.has(path)) return directory;
    const files = fs.readdirSync(path).filter(name => name.endsWith('.json')).map(name => fs.watch(join(path, name), options, listener));
    if (files.length) directory.once('close', () => { for (const file of files) file.close(); });
    return directory;
  }) as typeof fs.watch;
  return { ...fs, default: { ...fs.default, watch }, watch };
});

it('opens details on selection and reconciles only changed summaries across the two devices', async () => {
  const base = await mkdtemp(join(tmpdir(), 'ticket-demand-'));
  const roots = [join(base, 'alpha'), join(base, 'beta')];
  for (const dir of roots) watchedTicketDirs.add(join(dir, 'tickets'));
  vi.stubEnv('WRENYARD_STATE_HOME', join(base, 'state'));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ now: specClock, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  notifyManager.setScheduler(queueMicrotask);
  const budget = await fixedBudget();
  const errors: unknown[] = [];
  const services = roots.map((workspace, index) => {
    const name = index === 0 ? 'alpha' : 'beta';
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, envName: name }, { configDir: workspace });
    const runtime = new AgentExecutor({ readConfig });
    const service = new TicketRouterService(workspace, readConfig, budget, runtime);
    const router = new RpcRouter();
    registerTicketHandlers(router, service, runtime, readConfig);
    return { router, service, workspace, name, online: true, base: index === 0 ? local : tunnel,
      nodeId: `0000000${index}-0000-4000-8000-00000000000${index}`, streams: new Set<ReadableStreamDefaultController<Uint8Array>>() };
  });
  const [alpha, beta] = services;
  const transferred: { node: string; method: string; params: { revision?: string; ownerOnly?: boolean; key?: string }; result: unknown }[] = [];
  const summaries = () => transferred.filter(call => call.method === 'ticket.summaries');
  const details = () => transferred.filter(call => call.method === 'ticket.get');
  const encode = new TextEncoder();
  const unsubscribe = getWrenyardEventBus().subscribe({ handle(event) {
    for (const node of services) if (event.data?.workspace === node.workspace) {
      for (const stream of node.streams) stream.enqueue(encode.encode(`data: ${JSON.stringify(event)}\n\n`));
    }
  } });
  const host = document.body.appendChild(document.createElement('main'));
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const cleanup: (() => void)[] = [];
  function group(label: string) { return host.querySelector<HTMLElement>(`section[aria-label="${label}"]`)!; }
  const recent = '最近完成';
  function button(label: string, within: ParentNode = host) {
    const match = [...within.querySelectorAll('button')].find(item => item.textContent?.includes(label));
    if (!match) throw new Error(`Missing button ${label}`);
    return match;
  }
  const completedCount = () => group(recent).querySelectorAll('li').length;
  async function click(label: string, within?: ParentNode) { await act(() => { button(label, within).click(); }); }
  async function flush() { await act(async () => { await vi.advanceTimersByTimeAsync(50); }); }
  async function until(check: () => void) { await vi.waitFor(async () => { await flush(); check(); }, { timeout: 10_000 }); }
  try {
    const seed = TicketBoard.run(alpha.workspace, false, board => {
      const archived = Array.from({ length: 45 }, (_, index) => {
        const { key } = board.create({ prefix: 'TEST', title: `Archived ${index + 1}`, description: `Complete archive ${index + 1}`,
          type: 'task', env: index < 2 ? 'beta' : 'alpha' });
        if (index === 44) board.move(key, 'cancelled', 'local', 'Cancelled by request');
        else {
          board.move(key, 'in_progress', 'local');
          recordMerge(board, key);
        }
        return key;
      });
      const attention = board.create({ prefix: 'TEST', title: 'Needs input', description: 'Full attention details', env: 'alpha' });
      board.move(attention.key, 'blocked', 'local', 'Missing input');
      const working = board.create({ prefix: 'TEST', title: 'Working copy', description: 'Live worker details', env: 'beta' });
      board.move(working.key, 'in_progress', 'local');
      const queued = board.create({ prefix: 'TEST', title: 'Queued', env: 'alpha' });
      return { archived, attention, working, queued };
    });
    // Beta holds the live copies of tickets replicated through workspace Git.
    TicketBoard.run(beta.workspace, false, () => undefined);
    for (const key of [...seed.archived.slice(0, 2), seed.working.key]) {
      await copyFile(join(alpha.workspace, 'tickets', `${key}.json`), join(beta.workspace, 'tickets', `${key}.json`));
    }
    TicketBoard.run(beta.workspace, false, board => {
      board.update(seed.working.key, { title: 'Working on owner' }, 'local');
      board.addSession(seed.working.key, { sessionId: 'worker-session', kind: 'worker', model: 'test/model' }, 'local');
    });

    // The network is scripted. The body of every ticket RPC comes from the real workspace service.
    vi.stubGlobal('fetch', async (address: string | URL, init?: RequestInit) => {
      const url = new URL(address);
      const node = services.find(device => device.base === url.origin);
      if (!node?.online) throw new TypeError('Device unavailable');
      if (url.pathname === '/api/health') return Response.json({ ok: true, envName: node.name, nodeId: node.nodeId,
        nodes: { peers: [{ name: beta.name, tunnel }], relay: { enabled: false } } });
      if (url.pathname === '/api/events') {
        const stream = new ReadableStream<Uint8Array>({ start(controller) {
          node.streams.add(controller);
          init?.signal?.addEventListener('abort', () => { if (node.streams.delete(controller)) controller.close(); }, { once: true });
        } });
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.pathname !== '/api/rpc') throw new Error(`Unexpected URL ${url.pathname}`);
      const { method, params } = JSON.parse(String(init?.body));
      try {
        const result = await node.router.invoke(method, params);
        transferred.push({ node: node.name, method, params, result });
        return Response.json({ result });
      } catch (reason) {
        const error = reason as { message: string; code?: number; data?: object };
        transferred.push({ node: node.name, method, params, result: error });
        return Response.json({ error: { message: error.message, code: error.code, data: error.data } });
      }
    });
    const { shell } = await import('../src/renderer/lib/desktop');
    const { transport } = await import('../src/renderer/lib/node-transport');
    cleanup.push(transport.stop);
    const { closeSidePanel, useSidePanelState } = await import('../src/renderer/lib/side-panel');
    const { installTicketRefresh, ticketSummaryKey, useTicketSummaries } = await import('../src/renderer/lib/ticket-queries');
    const { WorkQueue } = await import('../src/renderer/pages/board/WorkQueue');
    const { groupWork } = await import('../src/renderer/pages/board/model');
    const { useDevices } = await import('../src/renderer/lib/queries');
    const { TicketWorkbench } = await import('../src/renderer/pages/tickets/TicketWorkbench');
    const { openWorkspaceDeepLink } = await import('../src/renderer/app/useWorkspace');
    const { TicketQuickJump } = await import('../src/renderer/app/TicketQuickJump');
    const { navigate } = await import('../src/renderer/lib/navigation');
    const { toggleTicketQuickJump } = await import('../src/renderer/lib/ticket-quick-jump');
    cleanup.push(closeSidePanel);
    await transport.refresh();
    await until(() => expect(transport.ticketStreamsReady()).toBe(true));
    // Start observing refreshes after the initial connections, before mounting the queue.
    cleanup.push(installTicketRefresh(client, transport.ticketStreamsReady));
    function QueueAndDetails() {
      const queue = useTicketSummaries(shell.ticket, generation, {});
      const state = useSidePanelState();
      const devices = useDevices();
      return createElement('div', {},
        queue.data && createElement(WorkQueue, { work: groupWork(queue.data, [], devices), tickets: queue.data,
          generation, devices, selected: state.stack[0]?.id }),
        createElement(TicketQuickJump, { generation, dark: false, onPage: navigate,
          onProject: project => void navigate('projects', { project }),
          onConversation: ({ page, id }) => void navigate(page, { id, generation: String(generation) }) }),
        state.view === 'ticket' && !state.channelPanel && createElement('aside', {},
          createElement(TicketWorkbench, { api: shell, generation, ticketKey: state.ticketKey })));
    }
    await act(() => { root.render(createElement(QueryClientProvider, { client }, createElement(QueueAndDetails))); });
    await until(() => expect(group(recent)?.textContent).toContain(`${recent}（44）`));
    expect(group('需要关注').textContent).toContain('需要关注（1）');
    expect(group('工作中').textContent).toContain('工作中（1）');
    expect(group('排队中').textContent).toContain('排队中（1）');
    expect(group('工作中').textContent).toContain('Working on owner');
    expect(group('工作中').textContent).not.toContain('Working copy');
    expect(completedCount()).toBe(44);
    expect(details()).toHaveLength(0);
    const warmed = summaries().length;
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(summaries()).toHaveLength(warmed);
    expect(transferred.some(call => call.method === 'ticket.list')).toBe(false);

    // Start the board watchers for the changed-data scenario and let their initial refresh settle.
    for (const node of services) node.service.start(() => false, error => errors.push(error));
    await until(() => {
      const settled = new Set(summaries().slice(warmed).map(call => call.node));
      expect(settled).toEqual(new Set(['alpha', 'beta']));
      expect(client.isFetching({ queryKey: ticketSummaryKey(generation) })).toBe(0);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    const beforeChange = summaries().length;
    const long = 'Additional verification notes. '.repeat(2000);
    TicketBoard.run(beta.workspace, false, board => {
      board.update(seed.working.key, { title: 'Updated once', description: long }, 'local');
      board.update(seed.working.key, { title: 'Working after update' }, 'local');
    });
    await until(() => {
      expect(group('工作中').textContent).toContain('Working after update');
      expect(client.isFetching({ queryKey: ticketSummaryKey(generation) })).toBe(0);
    });
    const batch = summaries().slice(beforeChange);
    expect(batch.map(call => call.node).sort()).toEqual(['alpha', 'beta']);
    expect(batch.find(call => call.node === 'alpha')?.result).toEqual({ revision: batch.find(call => call.node === 'alpha')?.params.revision });
    expect(batch.find(call => call.node === 'beta')?.result).toMatchObject({ rows: [{ key: seed.working.key, title: 'Working after update' }], removed: [] });
    expect(JSON.stringify(batch)).not.toContain('Additional verification notes');
    expect(details()).toHaveLength(0);

    await click('Archived 1', group(recent));
    await until(() => expect(host.querySelector('aside')?.textContent).toContain('Complete archive 1'));
    expect(details().map(call => [call.node, call.params.key])).toEqual([['beta', seed.archived[0]]]);

    beta.online = false;
    for (const stream of beta.streams) stream.close();
    beta.streams.clear();
    await act(async () => { await transport.refresh(); await transport.refresh(); });
    await until(() => expect(group('工作中').textContent).toContain('beta 离线'));
    expect(host.querySelector('aside')?.textContent).toContain('Complete archive 1');
    TicketBoard.run(beta.workspace, false, board => { board.reopen(seed.archived[0], 'todo', 'local'); });
    await unlink(join(beta.workspace, 'tickets', `${seed.archived[1]}.json`));
    beta.online = true;
    const beforeReconnect = summaries().length;
    await act(async () => { await transport.refresh(); });
    await until(() => expect(group(recent).textContent).toContain(`${recent}（42）`));
    expect(group('排队中').textContent).toContain('排队中（2）');
    expect(group('排队中').querySelector('[aria-current]')?.textContent).toContain('Archived 1');
    expect(completedCount()).toBe(42);
    expect(host.querySelector('aside')?.textContent).toContain('Complete archive 1');
    const catchUp = summaries().slice(beforeReconnect).find(call => call.node === 'beta')!;
    expect(catchUp.params).toMatchObject({ revision: expect.any(String), ownerOnly: true });
    expect(catchUp.result as TicketSummaryResult).toMatchObject({ rows: [{ key: seed.archived[0], status: 'todo' }], removed: [seed.archived[1]] });

    await act(() => closeSidePanel());
    // The reopened ticket refreshed the open panel. That read ends on real file I/O, so let it settle before counting.
    await until(() => expect(client.isFetching()).toBe(0));
    const closed = details().length;
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(details()).toHaveLength(closed);
    await act(() => { toggleTicketQuickJump(); });
    await until(() => expect(document.querySelector('[role="combobox"]')).toBeTruthy());
    const input = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
    await act(() => { input.value = 'Needs input'; input.dispatchEvent(new Event('input', { bubbles: true })); });
    const result = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent?.includes('Needs input'))!;
    await until(() => expect(result()).toBeTruthy());
    expect(details()).toHaveLength(closed);
    await act(() => result().click());
    await until(() => expect(host.querySelector('aside')?.textContent).toContain('Full attention details'));
    expect(details().at(-1)?.params.key).toBe(seed.attention.key);

    await act(() => closeSidePanel());
    history.replaceState(null, '', `/needs-review?id=${seed.working.key}`);
    await act(() => openWorkspaceDeepLink(generation));
    await until(() => expect(host.querySelector('aside')?.textContent).toContain('Working after update'));
    await click('相关单据', host.querySelector('aside')!);
    expect(host.querySelector('aside')?.textContent).toContain('Additional verification notes.');
    expect(details().at(-1)).toMatchObject({ node: 'beta', params: { key: seed.working.key } });
    expect(errors).toEqual([]);
  } finally {
    await act(() => root.unmount());
    for (const dispose of cleanup.reverse()) dispose();
    client.clear();
    unsubscribe();
    for (const node of services) for (const stream of node.streams) stream.close();
    await Promise.all(services.map(node => node.service.stop()));
    watchedTicketDirs.clear();
    host.remove();
    notifyManager.setScheduler(callback => setTimeout(callback, 0));
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(base, { recursive: true, force: true });
  }
}, 20_000);
