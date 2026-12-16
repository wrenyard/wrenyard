// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Source: Channel unread dots, D3–D4 (CUD_1a–CUD_1f).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import type { ChannelListResult } from '@wrenyard/protocol/channel';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChannelStore, RpcRouter, registerChannelHandlers } from '../../../tests/spec/_web-daemon';
import { createWorkspaceBridge, type WorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { ChannelDirectory } from '../src/renderer/app/ChannelDirectory';
import { MobileChannelList } from '../src/renderer/app/mobile/MobileChannelList';
import { MobileShell, useShellStack } from '../src/renderer/app/mobile/MobileShell';
import { useChannelReadMarker, workspaceChannelsKey } from '../src/renderer/lib/channel-read';
import type { Workspace } from '../src/renderer/app/useWorkspace';

// The browser-to-daemon transport is replaced with the same RPC pipeline in-process.
const bridge = vi.hoisted(() => ({ channel: undefined as unknown as WorkspaceBridge['channel'] }));
vi.mock('../src/renderer/lib/desktop', async importOriginal => ({
  ...await importOriginal<typeof import('../src/renderer/lib/desktop')>(), shell: bridge, onViewChanged: () => () => {},
}));

const generation = 1;
const queryKey = workspaceChannelsKey(generation);
const channels = ['design', 'planning'].map(id => ({ id, name: id, ownerBotId: 'owner', memberBotIds: ['owner'], createdAt: '' }));
const select = () => Promise.resolve();
let cache: QueryClient, container: HTMLDivElement, root: ReturnType<typeof createRoot>, visibility: DocumentVisibilityState;
let dir: string | undefined;

beforeEach(() => {
  cache = new QueryClient();
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  notifyManager.setScheduler(queueMicrotask);
});
afterEach(async () => {
  await act(() => root.unmount());
  cache.clear();
  container.remove();
  history.replaceState(null, '');
  notifyManager.setScheduler(defaultScheduler);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

const render = (children: ReactNode) => act(async () => root.render(<QueryClientProvider client={cache}>{children}</QueryClientProvider>));
const row = (name: string, parent: ParentNode = container) => [...parent.querySelectorAll('button')].find(button =>
  [...button.querySelectorAll('span, strong')].some(label => label.textContent === name))!;
const dot = (element: Element) => element.querySelector('.bg-destructive');
const nav = (page: 'channel' | 'projects', selectedId?: string, onSelect = select) => <ChannelDirectory page={page} selectedId={selectedId}
  channels={channels} unreadChannelIds={['design']} channelsFailed={false} botsFailed={false} onSelect={onSelect} />;

it('CUD_1a shows a red dot, stronger text and an accessible label on unread sidebar rows', async () => {
  await render(nav('projects'));
  const unread = row('design');
  expect(unread.getAttribute('data-unread')).toBe('true');
  expect(dot(unread)?.getAttribute('aria-hidden')).toBe('true');
  expect(unread.querySelector('.font-semibold.text-foreground')?.textContent).toBe('design');
  expect(unread.getAttribute('aria-label')).toBe('design，有新消息');
  expect(unread.title).toBe('design');
  expect(unread.textContent).toBe('design');
  const read = row('planning');
  expect(read.getAttribute('aria-label')).toBe('planning');
  expect(read.title).toBe('planning');
  expect(read.textContent).toBe('planning');
  expect(read.hasAttribute('data-unread')).toBe(false);
  expect(dot(read)).toBeNull();
});

it('CUD_1b suppresses the active channel indicator while its read update is pending', async () => {
  const onSelect = vi.fn(select);
  await render(nav('channel', 'design', onSelect));
  const active = row('design');
  expect(active.getAttribute('aria-current')).toBe('page');
  expect(active.getAttribute('aria-label')).toBe('design');
  expect(active.hasAttribute('data-unread')).toBe(false);
  expect(dot(active)).toBeNull();
  await act(() => row('planning').click());
  expect(onSelect).toHaveBeenCalledExactlyOnceWith({ page: 'channel', id: 'planning' });
});

it('CUD_1c shows unread on the collapsed section heading and restores the row indicator on expansion', async () => {
  await render(nav('projects'));
  const toggle = container.querySelector<HTMLButtonElement>('section[aria-label="Channels"] button[aria-expanded]')!;
  expect(dot(toggle)).toBeNull();
  await act(() => toggle.click());
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(dot(toggle)?.getAttribute('aria-label')).toBe('有未读频道');
  await act(() => toggle.click());
  expect(dot(toggle)).toBeNull();
  expect(dot(row('design'))).not.toBeNull();
});

it('CUD_1d shows an unread channel in the compact directory and leaves private conversations alone', async () => {
  await render(<MobileChannelList channels={channels} bots={[{ id: 'design', name: 'Designer' }]}
    selectedId="design" selectedPage="channel" unreadChannelIds={['design']} onSelect={select} />);
  const unread = row('design');
  expect(unread.getAttribute('data-unread')).toBe('true');
  expect(dot(unread)?.getAttribute('aria-hidden')).toBe('true');
  expect(unread.querySelector('strong.font-bold.text-foreground')?.textContent).toBe('design');
  expect(unread.querySelector('.sr-only')?.textContent).toBe('，有新消息');
  expect(dot(row('planning'))).toBeNull();
  expect(row('Designer').hasAttribute('data-unread')).toBe(false);
  expect(dot(row('Designer'))).toBeNull();
});

async function connect() {
  dir = await mkdtemp(join(tmpdir(), 'channel-unread-ui-'));
  const store = new ChannelStore({ stateRoot: dir, workspaceRoot: dir });
  const rpc = new RpcRouter();
  registerChannelHandlers(rpc, store);
  bridge.channel = createWorkspaceBridge((method, params) => rpc.invoke(method, params) as Promise<WorkspaceResult<typeof method>>).channel;
  const marks = vi.spyOn(bridge.channel.read, 'mark');
  const { channel } = await bridge.channel.create({ name: 'design', ownerBotId: 'owner' });
  const post = () => bridge.channel.message.post({ channelId: channel.id, authorKind: 'bot', authorId: 'owner', text: 'The layout is ready' });
  const readIds = () => cache.getQueryData<ChannelListResult>(queryKey)?.unreadChannelIds;
  const poll = async () => {
    const list = await bridge.channel.list();
    await act(async () => { cache.setQueryData(queryKey, list); });
    return list.unreadChannelIds;
  };
  const finishMark = () => act(async () => { await marks.mock.results.at(-1)?.value; });
  return { channel, marks, post, readIds, poll, finishMark };
}

function useChannels() {
  return useQuery({ queryKey, queryFn: () => bridge.channel.list(), enabled: false });
}

it('CUD_1e marks a channel on entry and while visible, and updates the cached unread state on success', async () => {
  const { channel, marks, post, readIds, poll, finishMark } = await connect();
  function Marker({ channelId }: { channelId?: string }) {
    useChannelReadMarker(channelId, { generation, channels: useChannels() });
    return null;
  }
  await poll();
  await render(<Marker />);
  expect(marks).not.toHaveBeenCalled();
  await render(<Marker channelId={channel.id} />);
  await finishMark();
  expect(marks).toHaveBeenCalledExactlyOnceWith({ channelId: channel.id });

  await post();
  expect(await poll()).toEqual([channel.id]);
  await finishMark();
  expect(marks).toHaveBeenCalledTimes(2);
  expect(readIds()).toEqual([]);
  expect((await bridge.channel.list()).unreadChannelIds).toEqual([]);

  const show = (state: DocumentVisibilityState) => act(async () => {
    visibility = state;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await show('hidden');
  await post();
  expect(await poll()).toEqual([channel.id]);
  expect(marks).toHaveBeenCalledTimes(2);
  expect(readIds()).toEqual([channel.id]);
  await show('visible');
  await finishMark();
  expect(marks).toHaveBeenCalledTimes(3);
  expect(readIds()).toEqual([]);
  expect((await bridge.channel.list()).unreadChannelIds).toEqual([]);
});

it('CUD_1f leaves new messages unread after going back to the compact directory with a retained selection', async () => {
  const { channel, marks, post, poll, finishMark } = await connect();
  history.replaceState(null, '', '/channel');
  function Phone() {
    const data = useChannels();
    const workspace = { enabled: true, generation, channels: data, bots: { data: { bots: [] } }, selectedId: channel.id,
      location: { page: 'channel' }, select } as unknown as Workspace;
    const navigation = useShellStack('channel', workspace, true);
    return <MobileShell page="channel" workspace={workspace} navigation={navigation}><p>{channel.name} conversation</p></MobileShell>;
  }
  await poll();
  await render(<Phone />);
  await finishMark();
  expect(marks).toHaveBeenCalledExactlyOnceWith({ channelId: channel.id });
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!.click());
  expect(row(channel.name)).toBeDefined();
  marks.mockClear();
  await post();
  expect(await poll()).toEqual([channel.id]);
  expect(row(channel.name).getAttribute('data-unread')).toBe('true');
  expect(marks).not.toHaveBeenCalled();
  expect((await bridge.channel.list()).unreadChannelIds).toEqual([channel.id]);
  await act(async () => row(channel.name).click());
  await finishMark();
  expect(marks).toHaveBeenCalledExactlyOnceWith({ channelId: channel.id });
  expect((await bridge.channel.list()).unreadChannelIds).toEqual([]);
});
