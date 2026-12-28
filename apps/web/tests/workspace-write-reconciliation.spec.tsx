// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://app.wrenyard.com/"}
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { defaultScheduler, notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ChannelStore, PiRuntimeService, RpcRouter, TicketRouterService, fixedBudget, normalizeWrenyardServiceConfig,
  registerChannelHandlers, registerTicketHandlers } from '../../../tests/spec/_web-daemon';
import type { WorkspaceResult } from '../src/workspace-bridge';
import { first, second, workspaceNetwork } from './workspace-network';

async function setup(onTestFinished: (fn: () => Promise<void>) => void) {
  vi.resetModules();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  notifyManager.setScheduler(queueMicrotask);
  const dir = await mkdtemp(join(tmpdir(), '.write-reconciliation-'));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig: config });
  const service = new TicketRouterService(dir, config, await fixedBudget(), runtime);
  const store = new ChannelStore({ workspaceRoot: dir, stateRoot: dir });
  const rpc = new RpcRouter();
  registerTicketHandlers(rpc, service, runtime, config);
  registerChannelHandlers(rpc, store);
  const readHooks = new Map<string, () => unknown>();
  const writeHooks = new Map<string, Promise<void>>();
  const network = workspaceNetwork();
  network.device(first, 'Main', async (method, params) => {
    const read = readHooks.get(method);
    if (read) return read();
    await writeHooks.get(method);
    if (method === 'project.catalog' || method === 'project.deliverySettings') return [];
    return rpc.invoke(method, params);
  });
  const { transport } = await import('../src/renderer/lib/node-transport');
  const { queryClient } = await import('../src/renderer/app/query-client');
  const { shell } = await import('../src/renderer/lib/desktop');
  const { LayoutProvider } = await import('../src/renderer/lib/layout');
  const { restoreDetail } = await import('../src/renderer/lib/side-panel');
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  onTestFinished(async () => {
    await act(() => root.unmount());
    notifyManager.setScheduler(defaultScheduler);
    queryClient.clear();
    transport.stop();
    await service.stop();
    restoreDetail();
    document.body.replaceChildren();
    history.replaceState(null, '', '/');
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });
  await transport.refresh();
  const { generation } = await transport.workspaceStatus();
  const render = (view: React.ReactNode) => act(() => root.render(<QueryClientProvider client={queryClient}>
    <LayoutProvider value="regular">{view}</LayoutProvider>
  </QueryClientProvider>));
  return { rpc, store, shell, render, queryClient, transport, network, generation, readHooks, writeHooks };
}

const button = (label: string, scope: ParentNode = document) => Array.from(scope.querySelectorAll('button')).find(node =>
  (node.getAttribute('aria-label') ?? node.textContent?.trim()) === label);
const click = (element: HTMLElement) => act(async () => { element.click(); });
const submit = (form: HTMLFormElement) => act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
const wait = (check: () => void) => vi.waitFor(async () => { await act(async () => {}); check(); });
const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => act(() => {
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
});

// Web optimistic and resilient merge spec: use real ticket controls and daemon handlers while list and detail reads lag.
it('shows pending edits and receipts, then keeps a successful status when another edit is refused', async ({ onTestFinished }) => {
  const { rpc, shell, render, queryClient, generation, readHooks, writeHooks } = await setup(onTestFinished);
  const { CreateTicketButton } = await import('../src/renderer/pages/board/CreateTicketButton');
  const { TicketWorkbench } = await import('../src/renderer/pages/tickets/TicketWorkbench');
  const { useWorkspace } = await import('../src/renderer/app/useWorkspace');
  const { ticketSummaryKey } = await import('../src/renderer/lib/ticket-queries');
  const summaryKey = ticketSummaryKey(generation);
  const story = await rpc.invoke('ticket.create', { title: 'Existing story', type: 'story' }) as WorkspaceResult<'ticket.create'>;
  const originalRows = await rpc.invoke('ticket.summaries', { scope: 'workspace' });
  const originalDetail = await rpc.invoke('ticket.get', { key: story.key, scope: 'workspace' });
  function View() {
    const { tickets } = useWorkspace(true);
    return <><CreateTicketButton api={shell} generation={generation} defaultType="task" projects={[]} />
      <ul aria-label="Rows">{tickets.data?.map(row => <li key={row.key}>{row.title} {row.status}</li>)}</ul>
      <TicketWorkbench api={shell} generation={generation} ticketKey={story.key} /></>;
  }
  const rows = () => document.querySelector('[aria-label="Rows"]')!;
  await render(<View />);
  await wait(() => expect(rows().textContent).toContain(story.title));

  const oldList = Promise.withResolvers<unknown>();
  const listStarted = Promise.withResolvers<void>();
  readHooks.set('ticket.summaries', () => { listStarted.resolve(); return oldList.promise; });
  let stale: Promise<void>;
  await act(() => { stale = queryClient.refetchQueries({ queryKey: summaryKey, exact: true }); });
  await listStarted.promise;
  const finishCreate = Promise.withResolvers<void>();
  writeHooks.set('ticket.create', finishCreate.promise);
  await click(button('新建单据')!);
  const form = document.querySelector<HTMLFormElement>('[role="dialog"] form')!;
  await type(form.querySelector('textarea[name="human_input"]')!, 'Created during refresh');
  await submit(form);
  await wait(() => expect(button('创建中…', form)?.disabled).toBe(true));
  expect(rows().textContent).not.toContain('Created during refresh');
  await act(async () => { finishCreate.resolve(); });
  await wait(() => expect(rows().textContent).toContain('Created during refresh'));
  const created = (queryClient.getQueryData<WorkspaceResult<'ticket.summaries'>>(summaryKey) ?? []).find(row => row.title === 'Created during refresh')!;
  expect(queryClient.getQueryData(['workspace', generation, 'ticket', created.key])).toMatchObject({ title: created.title });
  await act(async () => { oldList.resolve(originalRows); await stale; });
  await wait(() => expect([...rows().querySelectorAll('li')].filter(row => row.textContent?.includes(created.title))).toHaveLength(1));

  readHooks.set('ticket.get', () => originalDetail);
  const refused = Promise.withResolvers<void>();
  writeHooks.set('ticket.update', refused.promise);
  await click(button('编辑标题')!);
  const title = document.querySelector<HTMLInputElement>('input[aria-label="单据标题"]')!;
  await type(title, 'Trial title');
  await submit(title.form!);
  await wait(() => expect(rows().textContent).toContain('Trial title'));

  const status = () => document.querySelector<HTMLButtonElement>(`button[aria-label^="状态 ${story.key}"]`)!;
  await click(status());
  await wait(() => expect(button('开始进行')).toBeTruthy());
  const start = Promise.withResolvers<void>();
  writeHooks.set('ticket.start', start.promise);
  await click(button('开始进行')!);
  await wait(() => expect(rows().textContent).toContain('in_progress'));
  await act(async () => { start.resolve(); });
  await wait(() => expect(queryClient.isMutating()).toBe(1));
  await act(async () => { refused.reject(new Error('Title change refused')); });
  await wait(() => {
    expect(rows().textContent).toContain('Existing story in_progress');
    expect(status().getAttribute('aria-label')).toContain('进行中');
    expect(status().getAttribute('aria-label')).not.toContain('规划中');
  });
  writeHooks.delete('ticket.update');
  readHooks.clear();
  await act(() => queryClient.refetchQueries({ queryKey: summaryKey, exact: true }));
  await expect(rpc.invoke('ticket.update', { key: story.key, title: 'Changed by the authority' })).rejects.toThrow('进行中或已关闭的 Story 不可修改内容');
  await act(() => queryClient.refetchQueries({ queryKey: summaryKey, exact: true }));
  await wait(() => expect(rows().textContent).toContain('Existing story in_progress'));

  const createRejected = Promise.withResolvers<void>();
  writeHooks.set('ticket.create', createRejected.promise);
  await click(button('新建单据')!);
  const retryForm = document.querySelector<HTMLFormElement>('[role="dialog"] form')!;
  const draft = retryForm.querySelector<HTMLTextAreaElement>('textarea[name="human_input"]')!;
  await type(draft, 'Retry this ticket');
  await submit(retryForm);
  await wait(() => expect(button('创建中…', retryForm)?.disabled).toBe(true));
  await act(async () => { createRejected.reject(new Error('Creation refused')); });
  await wait(() => expect(retryForm.querySelector('[role="alert"]')?.textContent).toContain('Creation refused'));
  expect(draft.value).toBe('Retry this ticket');
  expect(rows().textContent).not.toContain('Retry this ticket');
});

// Web optimistic and resilient merge spec: an owning receipt survives an older Git copy and yields to later owning changes.
it('keeps the owning receipt when only an old Git copy responds and accepts a later reversal and deletion', async ({ onTestFinished }) => {
  const { rpc, shell, transport, network, readHooks } = await setup(onTestFinished);
  const task = await rpc.invoke('ticket.create', { title: 'Remote work', type: 'task', env: 'Peer' }) as WorkspaceResult<'ticket.create'>;
  const replica = await rpc.invoke('ticket.list', { scope: 'workspace' });
  readHooks.set('ticket.list', () => replica);
  let removed = false;
  const closing = Promise.withResolvers<void>();
  const peer = network.device(second, 'Peer', async (method, params) => {
    if (method === 'ticket.close') await closing.promise;
    if (method === 'project.catalog') return [];
    if (removed && method === 'ticket.list') return [];
    return rpc.invoke(method, params);
  });
  await transport.refresh();
  expect(await shell.ticket.list()).toMatchObject([{ key: task.key, status: 'todo' }]);
  const close = shell.ticket.close({ key: task.key, reason: 'Scope changed' });
  await wait(() => expect(transport.pendingPatch(task.key)).toMatchObject({ status: 'cancelled' }));
  closing.resolve();
  await close;
  expect(network.calls.filter(call => call.method === 'ticket.close').map(call => call.base)).toEqual([second]);
  peer.online = false;
  await transport.refresh();
  await transport.refresh();
  expect(await shell.ticket.list()).toMatchObject([{ key: task.key, status: 'cancelled' }]);
  expect(await shell.ticket.list({ status: ['todo'] })).toEqual([]);

  peer.online = true;
  await transport.refresh();
  expect(await shell.ticket.list()).toMatchObject([{ key: task.key, status: 'cancelled' }]);
  await shell.ticket.reopen({ key: task.key });
  expect(network.calls.filter(call => call.method === 'ticket.reopen').map(call => call.base)).toEqual([second]);
  expect(await shell.ticket.list()).toMatchObject([{ key: task.key, status: 'todo' }]);
  removed = true;
  expect(await shell.ticket.list()).toEqual([]);
});

// Web optimistic and resilient merge spec: real post and reply RPCs with an old conversation read outstanding.
it('keeps a sent message and thread reply visible once each and preserves a rejected draft', async ({ onTestFinished }) => {
  const { rpc, store, shell, render, queryClient, generation, readHooks, writeHooks } = await setup(onTestFinished);
  const { ChannelConversation } = await import('../src/renderer/pages/channels/ChannelConversation');
  const channel = await store.createChannel({ name: 'review', ownerBotId: 'owner' });
  const parent = await store.postMessage({ channelId: channel.id, authorId: 'user', authorKind: 'user', text: 'Root' });
  await shell.channel.list();
  const feedKey = ['workspace', generation, 'messages', channel.id];
  for (const method of ['channel.message.list', 'channel.thread.list']) {
    const old = await rpc.invoke(method, { channelId: channel.id, ...(method === 'channel.thread.list' && { threadRootId: parent.id }) });
    readHooks.set(method, () => old);
  }
  await render(<><section aria-label="Feed"><ChannelConversation api={shell.channel} channel={channel} generation={generation} members={[]} ticketsByKey={new Map()} /></section>
    <section aria-label="Thread"><ChannelConversation api={shell.channel} channel={channel} generation={generation} threadRootId={parent.id} members={[]} ticketsByKey={new Map()} /></section></>);
  const feed = document.querySelector('[aria-label="Feed"]')!;
  const thread = document.querySelector('[aria-label="Thread"]')!;
  await wait(() => expect(thread.textContent).toContain('Root'));
  const lateFeed = Promise.withResolvers<unknown>();
  const started = Promise.withResolvers<void>();
  const previous = readHooks.get('channel.message.list')!();
  readHooks.set('channel.message.list', () => { started.resolve(); return lateFeed.promise; });
  let oldRead: Promise<void>;
  await act(() => { oldRead = queryClient.refetchQueries({ queryKey: feedKey, exact: true }); });
  await started.promise;

  const send = async (scope: Element, text: string) => {
    await type(scope.querySelector('textarea')!, text);
    await submit(scope.querySelector('form')!);
  };
  const done = Promise.withResolvers<void>();
  writeHooks.set('channel.message.post', done.promise);
  await send(feed, 'New message');
  expect(button('发送', feed)?.disabled).toBe(true);
  const count = (scope: Element, text: string) => [...scope.querySelectorAll('[data-message-id]')].filter(node => node.textContent?.includes(text)).length;
  expect(feed.querySelector('textarea')?.readOnly).toBe(true);
  expect(count(feed, 'New message')).toBe(0);
  await act(async () => { done.resolve(); });
  await wait(() => expect(count(feed, 'New message')).toBe(1));
  await send(thread, 'New reply');
  await wait(() => expect(count(thread, 'New reply')).toBe(1));
  expect(count(feed, 'New reply')).toBe(0);
  await act(async () => { lateFeed.resolve(previous); await oldRead; });
  expect(count(feed, 'New message')).toBe(1);
  expect(count(thread, 'New reply')).toBe(1);

  readHooks.clear();
  await act(() => queryClient.refetchQueries({ queryKey: feedKey }));
  expect(count(feed, 'New message')).toBe(1);
  expect(count(thread, 'New reply')).toBe(1);
  const refused = Promise.withResolvers<void>();
  writeHooks.set('channel.message.post', refused.promise);
  await send(feed, 'Retry this draft');
  await act(async () => { refused.reject(new Error('Post refused')); });
  await wait(() => expect(feed.querySelector('[role="alert"]')?.textContent).toContain('Post refused'));
  expect(feed.querySelector('textarea')?.value).toBe('Retry this draft');
  expect(count(feed, 'Retry this draft')).toBe(0);
});
