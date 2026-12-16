// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://app.wrenyard.com/"}
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { ChannelListResult, ChannelRecord } from '@wrenyard/protocol/channel';
import type { TicketSummary } from '@wrenyard/protocol/workspace';
import { alternate, first, second, workspaceNetwork, workspaceVcs } from './workspace-network';

const general: ChannelRecord = { id: 'general', name: 'General', ownerBotId: 'bot', memberBotIds: [], createdAt: '' };
const remote: ChannelRecord = { ...general, id: 'project', name: 'Remote project', rootProject: 'sample' };
const dm: ChannelRecord = { ...general, id: 'direct', name: 'Direct message' };
const ticket = (key: string, env: string, status = 'todo', updated_at = '2026-01-01T00:00:00Z') => ({
  key, env, status, updated_at, title: env, type: 'task', project: 'sample', labels: ['sample'],
});

// Web optimistic and resilient merge spec: intermittent reads, offline routing, and authoritative removal.
it('keeps the current remote channel and owning ticket visible until their device confirms removal', async ({ onTestFinished }) => {
  vi.resetModules();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const network = workspaceNetwork();
  let localTickets = [ticket('EX-1', 'Main')];
  let remoteTickets = [ticket('EX-2', 'Peer')];
  let remoteChannels = [remote];
  let mainChannels = [general, dm];
  let failMain = false;
  let failPeer = false;
  const main = network.device(first, 'Main', (method, params) => {
    if (failMain && ['channel.list', 'ticket.list'].includes(method)) throw new Error('Main read failed');
    if (method === 'ticket.list') return localTickets;
    if (method === 'channel.list') return { channels: mainChannels, ...(params.includeDecisions && { decisions: [] }) };
    if (method === 'channel.message.post' || method === 'ticket.comment') throw new Error('Unexpected write to main');
    return [];
  }, workspaceVcs({ head: 'main-old', behind: 1 }));
  const peer = network.device(second, 'Peer', (method, params) => {
    if (failPeer && ['ticket.list', 'channel.list'].includes(method)) throw new Error('Peer read failed');
    if (method === 'ticket.list') return remoteTickets;
    if (method === 'channel.list') return { channels: [...remoteChannels, { ...general, id: 'other' }],
      unreadChannelIds: ['project', 'other'], ...(params.includeDecisions && { decisions: [] }) };
    if (method === 'project.catalog') return [{ hostVisible: true, name: 'sample' }];
    if (method === 'channel.message.post') return { message: { id: 'm1', channelId: 'project' } };
    if (method === 'ticket.comment') return { key: params.key, body: params.body };
    return [];
  }, workspaceVcs({ head: 'peer-ahead', branch: 'peer-work', upstream: 'mirror/main', ahead: 1 }));
  const { transport } = await import('../src/renderer/lib/node-transport');
  const { queryClient } = await import('../src/renderer/app/query-client');
  const { useWorkspace } = await import('../src/renderer/app/useWorkspace');
  const { selectedChannel } = await import('../src/renderer/pages/channels/ChannelsPage');
  const { LayoutProvider } = await import('../src/renderer/lib/layout');
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(() => root.unmount());
    host.remove();
    queryClient.clear();
    transport.stop();
    vi.unstubAllGlobals();
  });
  await transport.refresh();
  const { generation } = await transport.workspaceStatus();
  await transport.invoke('channel.list', { includeDecisions: true });
  await transport.invoke('ticket.list');
  history.replaceState(null, '', '/channel');
  let workspace: ReturnType<typeof useWorkspace>;
  function View() {
    workspace = useWorkspace(true);
    return selectedChannel(workspace)?.name;
  }
  await act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(LayoutProvider, { value: 'regular', children: createElement(View) }))));
  await act(async () => { await workspace!.select({ page: 'channel', id: 'project' }); });
  expect(host.textContent).toBe(remote.name);

  async function read() {
    await act(async () => {
      await Promise.all([transport.invoke('channel.list', { includeDecisions: true }), transport.invoke('ticket.list')]);
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    return { channels: queryClient.getQueryData<ChannelListResult>(['workspace', generation, 'channels'])!,
      tickets: queryClient.getQueryData<TicketSummary[]>(['workspace', generation, 'tickets'])! };
  }
  const write = () => transport.invoke('channel.message.post', { channelId: 'project', text: 'Hello' });
  const comment = () => transport.invoke('ticket.comment', { key: 'EX-2', body: 'Check the owner' });
  expect((await read()).tickets.filter(row => row.key === 'EX-2')).toMatchObject([{ env: 'Peer', status: 'todo' }]);
  const identityReads = () => network.calls.filter(call => ['daemon.status', 'workspace.vcs.status'].includes(call.method)).length;
  const checked = identityReads();
  failPeer = true;
  localTickets.push(ticket('EX-3', 'Main'), ticket('EX-2', 'Peer'));
  expect((await read()).tickets.map(row => row.key)).toEqual(['EX-1', 'EX-2', 'EX-3']);
  expect(transport.nodes().find(node => node.name === 'Peer')?.online).toBe(true);
  expect(host.textContent).toBe(remote.name);
  await write();
  await expect(comment()).resolves.toMatchObject({ key: 'EX-2' });
  expect(network.calls.filter(call => call.method === 'channel.message.post' || call.method === 'ticket.comment').map(call => call.base)).toEqual([second, second]);
  expect(identityReads()).toBe(checked);

  failMain = true;
  failPeer = false;
  expect((await read()).channels.channels.map(channel => channel.id).sort()).toEqual(['direct', 'general', 'project']);
  failPeer = true;
  expect((await read()).tickets.map(row => row.key)).toEqual(['EX-1', 'EX-2', 'EX-3']);
  failMain = false;
  peer.online = false;
  await act(async () => { await transport.refresh(); });
  expect(transport.nodes().find(node => node.name === 'Peer')?.online).toBe(true);
  await act(async () => { await transport.refresh(); });
  expect((await read()).tickets.find(row => row.key === 'EX-2')).toMatchObject({ status: 'todo' });
  expect(transport.nodes().find(node => node.name === 'Peer')?.online).toBe(false);
  expect(host.textContent).toBe(remote.name);
  await expect(write()).rejects.toMatchObject({ code: 'NODE_OFFLINE' });
  await expect(comment()).rejects.toMatchObject({ code: 'NODE_OFFLINE' });

  peer.online = true;
  failPeer = false;
  remoteTickets = [ticket('EX-2', 'Peer', 'in_progress', '2026-01-02T00:00:00Z')];
  await act(async () => { await transport.refresh(); });
  expect((await read()).tickets.filter(row => row.key === 'EX-2')).toMatchObject([{ status: 'in_progress' }]);
  expect(host.textContent).toBe(remote.name);
  expect(await transport.invoke<TicketSummary[]>('ticket.list', { project: 'elsewhere', status: ['in_progress'] })).toEqual([]);
  expect((await transport.invoke<TicketSummary[]>('ticket.list', { project: 'sample', status: ['todo'] })).map(row => row.key)).toEqual(['EX-1', 'EX-3']);

  const selection = history.state?.wyLocation;
  const address = window.location.href;
  main.online = false;
  await act(async () => { await transport.refresh(); await transport.refresh(); });
  expect(await transport.workspaceStatus()).toEqual({ generation, path: peer.path });
  expect((await read()).tickets.filter(row => row.key === 'EX-2')).toHaveLength(1);
  expect(host.textContent).toBe(remote.name);
  expect(workspace.generation).toBe(generation);
  expect(workspace.selectedId).toBe('project');
  expect(window.location.href).toBe(address);
  expect(history.state?.wyLocation).toEqual(selection);
  await write();
  await comment();
  expect(network.calls.filter(call => call.method === 'channel.message.post' || call.method === 'ticket.comment').map(call => call.base))
    .toEqual([second, second, second, second]);

  main.online = true;
  mainChannels.push(remote);
  await act(async () => { await transport.refresh(); });
  expect((await read()).tickets.filter(row => row.key === 'EX-2')).toMatchObject([{ status: 'in_progress' }]);
  expect(host.textContent).toBe(remote.name);

  remoteTickets = [];
  remoteChannels = [];
  const cleared = await read();
  expect(cleared.tickets.map(row => row.key)).toEqual(['EX-1', 'EX-3']);
  expect(cleared.channels.channels.map(row => row.id)).toEqual(['general', 'direct']);
  expect(host.textContent).not.toContain(remote.name);
  await expect(write()).rejects.toThrow('频道已移除');
  expect(network.calls.filter(call => call.method === 'channel.message.post')).toHaveLength(2);

  main.path = '/workspace/different';
  mainChannels = [{ ...remote, name: 'Channel with the same ID' }];
  await act(async () => { await transport.refreshWorkspace(); await transport.invoke('channel.list', { includeDecisions: true }); });
  await vi.waitFor(() => expect(workspace.generation).toBe(generation + 1));
  expect(workspace.selectedId).toBeUndefined();
  expect(host.textContent).not.toContain('Channel with the same ID');
});

// Web optimistic and resilient merge spec: delayed reads, uncached failure, and workspace isolation.
it('publishes a fast device first and discards answers from an old read, route or workspace', async ({ onTestFinished }) => {
  vi.resetModules();
  const network = workspaceNetwork();
  let delay: Promise<unknown> | undefined;
  let delayMain: Promise<unknown> | undefined;
  let fail = true;
  let mainRows = [ticket('EX-1', 'Main')];
  const main = network.device(first, 'Main', method => {
    if (fail) throw new Error('List unavailable');
    return method === 'ticket.list' ? delayMain ?? mainRows : { channels: [general] };
  });
  const peer = network.device(second, 'Peer', method => {
    if (fail) throw new Error('List unavailable');
    if (method === 'ticket.list') return delay ?? [ticket('EX-2', 'Peer')];
    return { channels: [remote] };
  });
  const { transport } = await import('../src/renderer/lib/node-transport');
  const published: string[][] = [];
  const observe = (event: Event) => {
    const { kind, data } = (event as CustomEvent).detail;
    if (kind === 'tickets') published.push(data.map((row: TicketSummary) => row.key));
  };
  window.addEventListener('web-workspace-list', observe);
  onTestFinished(() => { window.removeEventListener('web-workspace-list', observe); transport.stop(); vi.unstubAllGlobals(); });
  await transport.refresh();
  const { generation } = await transport.workspaceStatus();
  await expect(transport.invoke('ticket.list')).rejects.toThrow('List unavailable');
  await expect(transport.invoke('channel.list')).rejects.toThrow('List unavailable');
  fail = false;
  const old = Promise.withResolvers<unknown>();
  delay = old.promise;
  const slow = transport.invoke<TicketSummary[]>('ticket.list');
  await vi.waitFor(() => expect(published.at(-1)).toEqual(['EX-1']));
  delay = undefined;
  expect((await transport.invoke<TicketSummary[]>('ticket.list')).map(row => row.key)).toEqual(['EX-1', 'EX-2']);
  old.resolve([ticket('EX-9', 'Peer')]);
  expect((await slow).map(row => row.key)).toEqual(['EX-1', 'EX-2']);

  const previousRoute = Promise.withResolvers<unknown>();
  delay = previousRoute.promise;
  const count = network.calls.filter(call => call.base === second && call.method === 'ticket.list').length;
  const routed = transport.invoke<TicketSummary[]>('ticket.list');
  await vi.waitFor(() => expect(network.calls.filter(call => call.base === second && call.method === 'ticket.list')).toHaveLength(count + 1));
  peer.online = false;
  network.device(alternate, 'Peer', () => [ticket('EX-2', 'Peer', 'in_progress')]);
  await transport.refresh();
  expect((await transport.invoke<TicketSummary[]>('ticket.list')).find(row => row.key === 'EX-2')?.status).toBe('in_progress');
  previousRoute.resolve([ticket('EX-9', 'Peer')]);
  expect((await routed).map(row => row.key)).toEqual(['EX-1', 'EX-2']);

  await transport.invoke('channel.list');
  const previousWorkspace = Promise.withResolvers<unknown>();
  delayMain = previousWorkspace.promise;
  const beforeSwitch = network.calls.filter(call => call.base === first && call.method === 'ticket.list').length;
  const outOfScope = transport.invoke('ticket.list');
  await vi.waitFor(() => expect(network.calls.filter(call => call.base === first && call.method === 'ticket.list')).toHaveLength(beforeSwitch + 1));
  main.path = '/workspace/independent';
  main.vcs = workspaceVcs({ head: 'unrelated-revision' });
  mainRows = [ticket('EX-1', 'Main', 'done')];
  expect((await transport.workspaceStatus(true)).generation).toBe(generation + 1);
  previousWorkspace.resolve([ticket('EX-9', 'Main')]);
  await expect(outOfScope).rejects.toThrow('工作区已切换');
  delayMain = undefined;
  expect(await transport.invoke<TicketSummary[]>('ticket.list')).toMatchObject([{ key: 'EX-1', status: 'done' }]);
  expect((await transport.invoke<ChannelListResult>('channel.list')).channels).toEqual([general]);
});

// The resilient workspace list accepts peers whose revision or repository status is unavailable.
it.each([
  ['Git status temporarily unavailable', new Error('Git status timed out')],
  ['a non-Git workspace', new Error('workspace_not_repository')],
] as const)('merges and routes to a device with %s, including when it becomes primary', async (_description, vcs) => {
  vi.resetModules();
  const network = workspaceNetwork();
  const main = network.device(first, 'Main', method => {
    if (method === 'ticket.list') return [ticket('EX-1', 'Main')];
    if (method === 'channel.list') return { channels: [general] };
    return [];
  });
  const peer = network.device(second, 'Peer', (method, params) => {
    if (method === 'ticket.list') return [ticket('EX-2', 'Peer')];
    if (method === 'channel.list') return { channels: [remote] };
    if (method === 'channel.message.post') return { channelId: params.channelId };
    return [];
  }, vcs);
  const { transport } = await import('../src/renderer/lib/node-transport');
  onTestFinished(() => { transport.stop(); vi.unstubAllGlobals(); });
  await transport.refresh();
  const { generation } = await transport.workspaceStatus();
  expect((await transport.invoke<TicketSummary[]>('ticket.list')).map(row => row.key)).toEqual(['EX-1', 'EX-2']);
  expect((await transport.invoke<ChannelListResult>('channel.list')).channels).toContainEqual(remote);

  main.online = false;
  await transport.refresh();
  await transport.refresh();
  expect(await transport.workspaceStatus()).toEqual({ generation, path: peer.path });
  expect((await transport.invoke<ChannelListResult>('channel.list')).channels).toContainEqual(remote);
  await transport.invoke('channel.message.post', { channelId: remote.id, text: 'Still connected' });
  expect(network.calls.filter(call => call.method === 'channel.message.post').map(call => call.base)).toEqual([second]);
});

// A known different tracked branch opens a different workspace even when ticket keys and channel names repeat.
it('isolates cached rows and routes when the new primary tracks a different branch', async ({ onTestFinished }) => {
  vi.resetModules();
  const network = workspaceNetwork();
  const main = network.device(first, 'Main', method => {
    if (method === 'ticket.list') return [ticket('EX-1', 'Main')];
    if (method === 'ticket.summaries') return { revision: 'first:1', rows: [ticket('EX-1', 'Main')] };
    if (method === 'channel.list') return { channels: [general] };
    return [];
  });
  network.device(second, 'Peer', method => {
    if (method === 'ticket.list') return [ticket('EX-1', 'Peer')];
    if (method === 'ticket.summaries') return { revision: 'second:1', rows: [ticket('EX-1', 'Peer')] };
    if (method === 'channel.list') return { channels: [{ ...general, topic: 'Separate workspace' }] };
    if (method === 'channel.message.post') return { channelId: general.id };
    return [];
  }, workspaceVcs({ head: 'same-commit', upstream: 'origin/separate-workspace' }));
  const { transport } = await import('../src/renderer/lib/node-transport');
  onTestFinished(() => { transport.stop(); vi.unstubAllGlobals(); });
  await transport.refresh();
  const { generation } = await transport.workspaceStatus();
  expect(await transport.invoke('ticket.list')).toMatchObject([{ key: 'EX-1', env: 'Main' }]);
  expect(await transport.invoke('ticket.summaries')).toMatchObject([{ key: 'EX-1', env: 'Main' }]);
  expect(network.calls.filter(call => call.method === 'ticket.summaries').map(call => call.base)).toEqual([first]);
  expect((await transport.invoke<ChannelListResult>('channel.list')).channels).toEqual([general]);

  main.online = false;
  await transport.refresh();
  await transport.refresh();
  expect((await transport.workspaceStatus()).generation).toBe(generation + 1);
  expect(await transport.invoke('ticket.list')).toMatchObject([{ key: 'EX-1', env: 'Peer' }]);
  expect(await transport.invoke('ticket.summaries')).toMatchObject([{ key: 'EX-1', env: 'Peer' }]);
  expect(network.calls.filter(call => call.method === 'ticket.summaries').at(-1)).toMatchObject({ base: second, params: { ownerOnly: false } });
  expect((await transport.invoke<ChannelListResult>('channel.list')).channels).toMatchObject([{ id: general.id, topic: 'Separate workspace' }]);
  await transport.invoke('channel.message.post', { channelId: general.id, text: 'New workspace' });
  expect(network.calls.filter(call => call.method === 'channel.message.post').map(call => call.base)).toEqual([second]);
});