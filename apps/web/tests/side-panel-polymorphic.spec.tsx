// Source: Desktop V2 Spec 04, polymorphic context drawer.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EvidenceCardPayload } from '@wrenyard/protocol/channel';
import { ChannelStore, RpcRouter, TicketBoard, registerChannelHandlers } from '../../../tests/spec/_web-daemon';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { SidePanel } from '../src/renderer/app/side-panel/SidePanel';
import { backSidePanel, closeSidePanel, getSidePanelState, openSidePanel, pushSidePanel, toggleSidePanelFullscreen } from '../src/renderer/lib/side-panel';

const generation = 1;
const card: EvidenceCardPayload = { kind: 'evidence', ticketKey: 'TKT-1', summary: 'Playback', artifacts: [
  { uri: 'state://evidence/TKT-1/frame.png', mediaType: 'image' }, { uri: 'state://evidence/TKT-1/demo.mp4', mediaType: 'video' },
] };
let directory: string;
let rpc: RpcRouter;
let cache: QueryClient;
const api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
function renderPanel() {
  return renderToStaticMarkup(<QueryClientProvider client={cache}><SidePanel api={api} /></QueryClientProvider>);
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), '.drawer-'));
  rpc = new RpcRouter();
  registerChannelHandlers(rpc, new ChannelStore({ workspaceRoot: directory, stateRoot: directory }));
  cache = new QueryClient();
});
afterEach(async () => {
  closeSidePanel();
  cache.clear();
  await rm(directory, { recursive: true, force: true });
});

describe('Desktop context drawer', () => {
  it('shows the selected root and its replies while the feed contains only root messages', async () => {
    const { channel } = await api.channel.create({ name: 'review', ownerBotId: 'owner' });
    const author = { channelId: channel.id, authorId: 'user', authorKind: 'user' as const };
    const { message } = await api.channel.message.post({ ...author, text: 'Review this diagram' });
    await api.channel.message.post({ ...author, text: 'Other discussion' });
    const target = { channelId: channel.id, threadRootId: message.id };
    await api.channel.thread.reply({ ...author, ...target, text: 'Align the legend' });
    const data = await api.channel.thread.list(target);
    cache.setQueryData(['workspace', generation, 'messages', channel.id, message.id], {
      messages: [data.root, ...data.replies], threads: [], hasMore: data.hasMore, totalReplies: data.totalReplies,
    });
    openSidePanel({ view: 'thread', generation, ...target });
    const html = renderPanel();
    expect(html).toContain('Review this diagram');
    expect(html).toContain('Align the legend');
    expect(html).toContain('回复讨论串');
    expect(html).not.toContain('Other discussion');
    expect((await api.channel.message.list({ channelId: channel.id })).messages.map(m => m.text)).toEqual(['Review this diagram', 'Other discussion']);
  });

  it('renders ticket context and isolates it when another ticket or endpoint is selected', () => {
    const ticket = TicketBoard.run(directory, false, board => board.create({ title: 'Export a chart', description: 'Keep axis labels' }));
    cache.setQueryData(['workspace', generation, 'ticket', ticket.key], ticket);
    const target = { view: 'ticket' as const, generation, ticketKey: ticket.key };
    openSidePanel(target);
    const html = renderPanel();
    for (const text of [ticket.title, ticket.description]) expect(html).toContain(text);
    expect(html).toMatch(/aria-label="讨论"/);
    expect(html).not.toContain('流转状态');
    openSidePanel({ ...target, ticketKey: 'TKT-2' });
    expect(renderPanel()).not.toContain(ticket.title);
    openSidePanel({ ...target, generation: generation + 1 });
    expect(renderPanel()).not.toContain(ticket.title);
  });

  // Source: three-column workbench spec §6.2, nested inspection and stepwise return.
  it('returns from a transcript to the ticket, then closes the detail', () => {
    const ticket = TicketBoard.run(directory, false, board => board.create({ title: 'Export a chart' }));
    cache.setQueryData(['workspace', generation, 'ticket', ticket.key], ticket);
    openSidePanel({ view: 'ticket', ticketKey: ticket.key, generation });
    pushSidePanel({ view: 'transcript', ticketKey: ticket.key, generation, sessionId: 'pi-1', label: 'Worker transcript' });
    expect(renderPanel()).toContain('aria-label="Worker transcript"');
    expect(renderPanel()).toContain('aria-label="返回"');
    expect(renderPanel()).not.toContain('检视器标签页');
    backSidePanel();
    expect(renderPanel()).toContain(ticket.title);
    expect(renderPanel()).not.toContain('Worker transcript');
    backSidePanel();
    expect(renderPanel()).toBe('');
  });

  it('withholds local media until the selected ticket archive resolves its references', () => {
    openSidePanel({ view: 'evidence', generation, card });
    const html = renderPanel();
    expect(html).toContain('正在读取验收证据');
    expect(html).not.toContain('src="state:');
  });

  it('handles empty evidence and refuses local file references in channel cards', () => {
    openSidePanel({ view: 'evidence', generation, card: { ...card, artifacts: [] } });
    expect(renderPanel()).toContain('暂无证据附件');
    openSidePanel({ view: 'evidence', generation, card: { ...card, artifacts: [{ mediaType: 'image', uri: 'file:///example.png' }] } });
    const html = renderPanel();
    expect(html).toContain('无法加载预览');
    expect(html).not.toContain('file:');
  });

  it('resets fullscreen on close', () => {
    openSidePanel({ view: 'evidence', generation, card });
    toggleSidePanelFullscreen();
    closeSidePanel();
    toggleSidePanelFullscreen();
    expect(renderPanel()).toBe('');
    expect(getSidePanelState()).toMatchObject({ view: null, stack: [] });
    expect(renderPanel()).toBe('');
  });

});
