// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Source: V2 Spec 04, channel timeline, mentions, rich card actions and drawer targets.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { channelAttachmentUrl, type ChannelMessage, type ChannelMessageListResult, type ChannelRecord, type RichCardPayload } from '@wrenyard/protocol/channel';
import {
  ChannelStore,
  ChannelTicketBridge,
  PiRuntimeService,
  RpcRouter,
  TicketBoard,
  TicketRouterService,
  fixedBudget,
  normalizeWrenyardServiceConfig,
  registerChannelHandlers,
  registerTicketHandlers,
  renderTerminalPng,
  resolveWebEvidence,
  verifyAcceptanceArtifact,
} from '../../../tests/spec/_web-daemon';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { ChannelConversation, conversationQuery, loadOlderMessages, postChannelMessage, withOlderPage } from '../src/renderer/pages/channels/ChannelConversation';
import { ChannelComposer, channelMembers, insertMention, matchingMembers, mentionAt } from '../src/renderer/pages/channels/ChannelComposer';
import { TicketThreadComposer } from '../src/renderer/pages/tickets/TicketThreadComposer';
import { ChannelDrawer } from '../src/renderer/pages/channels/ChannelDrawer';
import type { Workspace } from '../src/renderer/app/useWorkspace';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { ChannelTimeline } from '../src/renderer/pages/channels/ChannelTimeline';
import { lightboxState, setLightboxState } from '../src/renderer/components/lightbox-store';
import { CardSummary, cardActions, cardTarget } from '../src/renderer/pages/channels/RichCard';
import { closeSidePanel, getSidePanelState, openChannelPanel, useSidePanelState } from '../src/renderer/lib/side-panel';

const roster = [{ id: 'owner', name: '设计师' }, { id: 'guest', name: 'Reviewer' }];
const decision = { kind: 'decision', decisionId: 'layout', prompt: 'Choose a layout', options: [{ id: 'grid', label: 'Grid' }, { id: 'list', label: 'List' }] } as const;
const cards = [
  { kind: 'ticket', ticketKey: 'TKT-1', title: 'Design export', project: null, status: 'backlog', specSummary: { passed: 1, total: 2 } },
  { kind: 'evidence', ticketKey: 'TKT-1', summary: 'Export recording', artifacts: [{ uri: 'state://evidence/example.mp4', mediaType: 'video' }] },
  { kind: 'live-run', runId: 'run', actor: 'owner', model: 'example/model', status: 'running', summary: 'Rendering export' },
  decision,
  { kind: 'diff', ticketKey: 'TKT-1', commitCount: 3, summary: 'Export changes' },
] as const satisfies readonly RichCardPayload[];

function DrawerState() {
  const { view, channelPanel } = useSidePanelState();
  return <output>{view} {channelPanel?.view === 'thread' ? channelPanel.threadRootId : channelPanel?.card.kind}</output>;
}

describe('Channel composer', () => {
  it('suggests only channel members by ID or display name and keeps unknown member IDs addressable', () => {
    const members = channelMembers({ id: 'design', name: 'Design', ownerBotId: 'owner', memberBotIds: ['owner', 'build'], createdAt: '' }, roster);
    expect(matchingMembers(members, '')).toEqual([roster[0], { id: 'build', name: 'build' }]);
    expect(matchingMembers(members, '设计')).toEqual([roster[0]]);
    expect(matchingMembers(members, 'review')).toEqual([]);
  });

  // Source: Branch delivery and ticket detail redesign spec D6. The ticket thread shares the channel composer shell.
  it('renders the channel composer and the ticket thread composer on one shell', () => {
    const channel = renderToStaticMarkup(<ChannelComposer label="发送到 #design" placeholder="发送到 #design" upload={async () => ({ token: 't' })} onSend={async () => {}} />);
    const ticket = renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><TicketThreadComposer send={async () => {}} /></QueryClientProvider>);
    const form = (html: string) => html.match(/<form[^>]*>/)?.[0] ?? '';
    const submit = (html: string) => html.match(/<button[^>]*type="submit"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? '';
    expect(form(channel)).toBe(form(ticket));
    expect(submit(channel)).toBe(submit(ticket));
    expect(channel).toMatch(/<textarea[^>]*aria-label="发送到 #design"/);
    expect(ticket).toMatch(/<textarea[^>]*aria-label="发送给单据助手"/);
    // Both composers take images and documents; only a channel takes archives.
    expect(channel).toMatch(/accept="[^"]*image\/png[^"]*application\/zip/);
    expect(ticket).toMatch(/accept="[^"]*application\/pdf/);
    expect(ticket).not.toMatch(/accept="[^"]*application\/zip/);
    expect(ticket).not.toContain('提及成员');
  });

  it('completes a mention at the caret using the routable ID and preserves the surrounding message', () => {
    const text = '请@owne，检查';
    expect(insertMention(text, mentionAt(text, 4)!, 'owner')).toEqual({ text: '请@owner ，检查', caret: 8 });
    expect(mentionAt('hello@owner', 11)).toBeNull();
    expect(mentionAt('hi @owner ', 10)).toBeNull();
    expect(mentionAt('hi\n@', 4)?.query).toBe('');
  });
});

describe('Channel timeline and drawer', () => {
  let dir: string, channel: ChannelRecord, api: ReturnType<typeof createWorkspaceBridge>['channel'];
  let workspaceApi: ReturnType<typeof createWorkspaceBridge>;
  let cache: QueryClient;
  let root: Root | undefined;
  let rpc: RpcRouter;
  let bridge: ChannelTicketBridge;
  let store: ChannelStore;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), '.channel-ui-'));
    store = new ChannelStore({ workspaceRoot: dir, stateRoot: dir });
    rpc = new RpcRouter();
    bridge = new ChannelTicketBridge(dir, store, error => { throw error; });
    registerChannelHandlers(rpc, store, bridge);
    workspaceApi = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
    api = workspaceApi.channel;
    await store.reconcileProjectChannels(['design']);
    channel = (await store.getChannelByRootProject('design'))!;
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });
  afterEach(async () => {
    if (root) await React.act(() => root!.unmount());
    root = undefined;
    setLightboxState(null);
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    cache.clear();
    closeSidePanel();
    await rm(dir, { recursive: true, force: true });
  });
  async function renderConversation(threadRootId?: string) {
    const tickets = TicketBoard.run(dir, true, board => board.list());
    await cache.fetchQuery(conversationQuery(api, 1, channel.id, threadRootId));
    return renderToStaticMarkup(<QueryClientProvider client={cache}><ChannelConversation api={api} generation={1}
      channel={channel} members={roster} ticketsByKey={new Map(tickets.map(ticket => [ticket.key, ticket]))} threadRootId={threadRootId} /></QueryClientProvider>);
  }

  it('renders persisted text and all five cards and confines replies to the selected thread', async () => {
    expect(await renderConversation()).toContain('暂无消息');
    const { message } = await postChannelMessage(api, channel.id, 'Review the export');
    const post = { channelId: channel.id, authorId: channel.ownerBotId, authorKind: 'bot' as const, cards: [...cards] };
    await api.message.post(post);
    await postChannelMessage(api, channel.id, 'Thread reply only', message.id);
    const main = await renderConversation();
    expect(main).toMatch(/<strong[^>]*>#design<\/strong>/);
    expect(main).toContain('lucide-hash');
    expect(main).not.toContain('<span role="img"');
    expect(main).toContain('data-client-icon="pi"');
    expect(main).toContain('aria-label="Pi"');
    const typedCard = renderToStaticMarkup(<CardSummary card={{ ...cards[0], ticketType: 'epic' }} />);
    expect(typedCard).toContain('lucide-zap');
    expect(main).toContain('查看 Thread · 1 条回复');
    expect(main).not.toContain('Thread reply only');
    expect(main.match(/data-card-kind="([\w-]+)"/g)).toEqual(cards.map(card => `data-card-kind="${card.kind}"`));
    for (const label of ['Design export', '1 个附件', 'title="Pi · Model"', 'Choose a layout', 'Grid', 'Diff', '3 次提交']) expect(main).toContain(label);
    expect(main).toMatch(/测试 <span class="font-mono tabular-nums">1\/2<\/span>/);
    expect(main).not.toMatch(/批准开干|打回返工/);
    const thread = await renderConversation(message.id);
    expect(thread.indexOf('Review the export')).toBeLessThan(thread.indexOf('Thread reply only'));
    expect(thread).toContain('aria-label="回复 Thread"');
    expect(thread).not.toContain('data-card-kind');
    await expect(postChannelMessage(api, channel.id, ' ', message.id)).rejects.toThrow();
    await expect(postChannelMessage(api, channel.id, 'Reply', 'missing')).rejects.toThrow();
  });

  // Source: Channel image uploads, mobile composer and inline preview acceptance.
  it.each(['feed', 'thread'] as const)('selects, removes and sends images from the %s composer', async surface => {
    const workspace = { generation: 1, channels: { data: { channels: [channel] } }, bots: {}, tickets: {} } as Workspace;
    const threadRootId = surface === 'thread' ? (await postChannelMessage(api, channel.id, 'Export feedback')).message.id : undefined;
    const container = document.body.appendChild(document.createElement('div'));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(container);
    await cache.fetchQuery(conversationQuery(api, 1, channel.id, threadRootId));
    await React.act(() => root!.render(<QueryClientProvider client={cache}><LayoutProvider value="compact">
      {threadRootId ? <ChannelDrawer api={workspaceApi} workspace={workspace} panel={{ view: 'thread', channelId: channel.id, generation: 1, threadRootId }} />
        : <ChannelConversation api={api} generation={1} channel={channel} members={roster} ticketsByKey={new Map()} />}
    </LayoutProvider></QueryClientProvider>));
    const picker = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(picker.accept).toContain('image/png');
    expect(picker.accept).toContain('application/pdf');
    expect(picker.multiple).toBe(true);
    expect(picker.closest('label')?.className).toContain('size-11');
    expect(picker.closest('label')?.textContent).toBe('');
    const file = async (name: string) => new File([new Uint8Array(await renderTerminalPng([name]))], name, { type: 'image/png' });
    const files = new DataTransfer();
    files.items.add(await file('capture.png'));
    files.items.add(await file('remove.png'));
    await React.act(() => {
      picker.files = files.files;
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const tray = () => container.querySelector('[aria-label="待发送附件"]');
    expect(tray()?.querySelectorAll('img')).toHaveLength(2);
    await React.act(() => container.querySelector<HTMLButtonElement>('button[aria-label="移除 remove.png"]')!.click());
    expect(tray()?.querySelectorAll('img')).toHaveLength(1);
    const text = threadRootId ? 'The export menu clips this label.' : '';
    if (text) {
      const field = container.querySelector('textarea')!;
      await React.act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submit.disabled).toBe(false);
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const stage = api.attachment.upload;
    const staging = vi.spyOn(api.attachment, 'upload').mockImplementation(async image => { await waiting; return stage(image); });
    const newestMessage = async () => threadRootId ? (await api.thread.list({ channelId: channel.id, threadRootId })).replies.at(-1)
      : (await api.message.list({ channelId: channel.id })).messages.at(-1);
    try {
      await React.act(() => submit.click());
      expect(container.textContent).toContain('正在上传附件…');
      expect(submit.disabled).toBe(true);
      await React.act(async () => { await vi.waitFor(() => expect(staging).toHaveBeenCalledTimes(1)); });
    } finally {
      await React.act(async () => {
        release();
        await vi.waitFor(async () => expect((await newestMessage())?.attachments).toHaveLength(1));
      });
    }
    const thumbnail = () => container.querySelector<HTMLButtonElement>('button[aria-label="放大图片 · capture.png"]');
    await vi.waitFor(async () => {
      await React.act(() => new Promise<void>(resolve => setTimeout(resolve, 0)));
      expect(thumbnail()).toBeTruthy();
      expect(tray()).toBeNull();
    });
    const message = (await newestMessage())!;
    expect(message.text).toBe(text);
    expect(message.attachments?.map(image => image.name)).toEqual(['capture.png']);
    await React.act(() => thumbnail()!.click());
    const src = channelAttachmentUrl(channel.id, message.id, message.attachments![0].sha256);
    expect(lightboxState()?.items).toEqual([{ name: 'capture.png', src: `${src}?w=320`, originalPath: src, localUrl: src }]);
  });

  // Source: Channel image uploads, desktop paste and drop acceptance.
  it('keeps pasted text, previews pasted and dropped images and rejects unsupported files', async () => {
    const container = document.body.appendChild(document.createElement('div'));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(container);
    await cache.fetchQuery(conversationQuery(api, 1, channel.id));
    await React.act(() => root!.render(<QueryClientProvider client={cache}><ChannelConversation api={api} generation={1}
      channel={channel} members={roster} ticketsByKey={new Map()} /></QueryClientProvider>));
    async function transfer(name: string, type = 'image/png') {
      const data = new DataTransfer();
      data.items.add(new File([new Uint8Array(await renderTerminalPng([name]))], name, { type }));
      return data;
    }
    const paste = await transfer('pasted.png');
    paste.setData('text/plain', 'Export feedback');
    const field = container.querySelector('textarea')!;
    await React.act(() => expect(field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: paste, bubbles: true, cancelable: true }))).toBe(true));
    const composer = container.querySelector('form[data-composer]')!;
    function drop(data: DataTransfer) {
      const event = new DragEvent('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: data });
      composer.dispatchEvent(event);
    }
    await React.act(async () => drop(await transfer('dropped.png')));
    await React.act(async () => drop(await transfer('installer.exe', 'application/x-msdownload')));
    expect(composer.querySelector('[role="alert"]')?.textContent).toContain('请选择图片、视频、Markdown');
    expect([...composer.querySelectorAll('img')].map(image => image.alt)).toEqual(['pasted.png', 'dropped.png']);
  });

  // Source: Channel and Bot media and file attachments spec, section 3. One renderer serves every author and layout.
  it.each(['regular', 'compact'] as const)('renders the image, video and file attachments of a Bot and a user message in the %s layout', layout => {
    const createdAt = '2026-01-01T00:00:00Z';
    const shot = { name: 'capture.png', mime: 'image/png', width: 8, height: 8, bytes: 70, sha256: 'b'.repeat(64) };
    const clip = { name: 'demo.mp4', mime: 'video/mp4', bytes: 50_000, sha256: 'c'.repeat(64) };
    const report = { name: 'quarterly-report-with-a-very-long-file-name.pdf', mime: 'application/pdf', bytes: 3 * 1024 * 1024 + 300, sha256: 'a'.repeat(64) };
    const base = { channelId: channel.id, createdAt };
    const messages: ChannelMessage[] = [
      { ...base, id: 'bot', authorId: channel.ownerBotId, authorKind: 'bot', text: 'Report', attachments: [shot, clip, report] },
      { ...base, id: 'me', authorId: 'user', authorKind: 'user', text: 'Mine', attachments: [shot, clip, report] },
    ];
    const html = renderToStaticMarkup(<LayoutProvider value={layout}><ChannelTimeline messages={messages} members={roster} ticketsByKey={new Map()}
      onOpen={vi.fn()} onAction={async () => {}} /></LayoutProvider>);
    const rows = html.split('<li data-lightbox-root="" data-message-id="').slice(1);
    expect(rows).toHaveLength(2);
    for (const [id, row] of [['bot', rows[0]], ['me', rows[1]]] as const) {
      expect(row).toContain('aria-label="附件"');
      const media = `/api/channel-media/${channel.id}/${id}`;
      expect(row).toMatch(new RegExp(`<button type="button" aria-label="放大图片 · capture.png"[^>]*><img src="${media}/${shot.sha256}\\?w=320"`));
      const video = row.match(/<video[^>]*>/)![0];
      expect(video).toContain('controls');
      expect(video).toContain(`src="${media}/${clip.sha256}"`);
      expect(video).not.toContain('autoplay');
      expect(video).toContain('max-w-[min(100%,28rem)]');
      const card = row.match(/<a [^>]*>[\s\S]*?<\/a>/)![0];
      expect(card).toContain(`href="${media}/${report.sha256}"`);
      expect(card).toContain('download="quarterly-report-with-a-very-long-file-name.pdf"');
      expect(card).toContain('quarterly-report-with-a-very-long-file-name.pdf</span><span class="block truncate text-[11px] text-muted-foreground tabular-nums">3 MB');
      expect(card).toContain('lucide-file-text');
      // A 390 px phone keeps the card inside the message row: the name ends in an ellipsis.
      expect(card).toContain('max-w-full');
      expect(card).toContain('min-w-0');
      expect(card).toContain('truncate');
    }
  });

  // Source: Channel and Bot media and file attachments spec, section 3. A document takes the image upload path and comes back as a download.
  it('sends a document beside an image and renders the stored document as a download', async () => {
    const container = document.body.appendChild(document.createElement('div'));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(container);
    await cache.fetchQuery(conversationQuery(api, 1, channel.id));
    await React.act(() => root!.render(<QueryClientProvider client={cache}><ChannelConversation api={api} generation={1}
      channel={channel} members={roster} ticketsByKey={new Map()} /></QueryClientProvider>));
    const notes = '# Release notes\n';
    const files = new DataTransfer();
    files.items.add(new File([new Uint8Array(await renderTerminalPng(['capture']))], 'capture.png', { type: 'image/png' }));
    files.items.add(new File([notes], 'release-notes.md', { type: 'text/markdown' }));
    const picker = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    await React.act(() => { picker.files = files.files; picker.dispatchEvent(new Event('change', { bubbles: true })); });
    const tray = container.querySelector('[aria-label="待发送附件"]')!;
    expect(tray.querySelectorAll('img')).toHaveLength(1);
    expect(tray.textContent).toContain('release-notes.md16 B');
    const newest = async () => (await api.message.list({ channelId: channel.id })).messages.at(-1);
    await React.act(async () => {
      container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      await vi.waitFor(async () => expect((await newest())?.attachments).toHaveLength(2));
    });
    const message = (await newest())!;
    expect(message.attachments?.map(file => [file.name, file.mime])).toEqual([['capture.png', 'image/png'], ['release-notes.md', 'text/markdown']]);
    const [image, stored] = message.attachments!;
    const link = () => container.querySelector<HTMLAnchorElement>('a[download="release-notes.md"]');
    await React.act(async () => { await vi.waitFor(() => expect(link()?.textContent).toContain('16 B')); });
    expect(link()!.getAttribute('href')).toBe(channelAttachmentUrl(channel.id, message.id, stored.sha256));
    expect(container.querySelector('button[aria-label="放大图片 · capture.png"] img')?.getAttribute('src')).toBe(`${channelAttachmentUrl(channel.id, message.id, image.sha256)}?w=320`);
    expect(tray.isConnected).toBe(false);
    // The daemon serves the document as an attachment that keeps its name.
    const served = await store.resolveAttachment(channel.id, message.id, stored.sha256);
    expect(served).toMatchObject({ mime: 'text/markdown', downloadName: 'release-notes.md', bytes: 16 });
    expect(await readFile(served!.path, 'utf8')).toBe(notes);
  });

  // Regression: removing the longer timestamp from layout on hover made the button shrink away from the pointer.
  it.each(['2026-01-01T22:55:00Z', 'invalid'])('reserves the thread hint width across hover with lastReplyAt=%s', lastReplyAt => {
    const message: ChannelMessage = { id: 'root', channelId: channel.id, authorId: 'user', authorKind: 'user', text: 'Update', createdAt: '2026-01-01T00:00:00Z' };
    const feed = document.createElement('div');
    feed.innerHTML = renderToStaticMarkup(<ChannelTimeline messages={[message]} threads={[{ threadRootId: message.id, replyCount: 2, lastReplyAt }]}
      members={roster} ticketsByKey={new Map()} onOpen={vi.fn()} onAction={async () => {}} />);
    const entry = [...feed.querySelectorAll('button')].find(button => button.textContent?.includes('查看 Thread · 2 条回复'))!;
    expect(entry.classList).toContain('group/thread');
    const grid = entry.querySelector('.inline-grid')!;
    expect(grid.querySelector('.hidden, [class~="group-hover/thread:hidden"]')).toBeNull();
    const hints = grid.querySelectorAll(':scope > .col-start-1.row-start-1');
    expect(hints).toHaveLength(lastReplyAt === 'invalid' ? 1 : 2);
    if (lastReplyAt !== 'invalid') {
      expect(hints[0].textContent).toContain('最后回复');
      expect(hints[0].classList).toContain('group-hover/thread:invisible');
    }
    const open = hints[hints.length - 1];
    expect(open.textContent).toBe('打开 →');
    expect(open.classList).toContain('invisible');
    expect(open.classList).toContain('group-hover/thread:visible');
  });

  // Channel authors and local ticket rework spec, ST-1. Thread activity and system timeline redesign spec, section 4.5 (2026-12-08):
  // a plain system notice is a capsule of the timeline; a system message with a card or a Thread is an event row without avatar or sender.
  it('names ticket-specific authors, including persisted sender formats, and never shows a system sender', async () => {
    const base = { channelId: channel.id, text: 'Update', createdAt: '2026-01-01T00:00:00Z' };
    const messages: ChannelMessage[] = [
      { ...base, id: 'root', authorId: 'system', authorKind: 'system', cards: [cards[0]] },
      { ...base, id: 'first', authorId: 'ticket-bot', authorKind: 'bot', ticketKey: 'TKT-1' },
      { ...base, id: 'second', authorId: 'ticket-bot', authorKind: 'bot', cards: [{ ...cards[0], ticketKey: 'TKT-2' }] },
      { ...base, id: 'third', authorId: 'ticket-bot:TKT-3', authorKind: 'bot' },
      { ...base, id: 'old-system', authorId: 'ticket-bot', authorKind: 'system', text: '同步失败\n完整说明' },
      { ...base, id: 'old-reply', threadRootId: 'root', authorId: 'ticket-bot', authorKind: 'system' },
      { ...base, id: 'new-reply', threadRootId: 'root', authorId: 'ticket-bot:TKT-3', authorKind: 'bot' },
      { ...base, id: 'sync-failed', threadRootId: 'root', authorId: 'system', authorKind: 'system', text: '同步失败' },
    ];
    const threads = [{ threadRootId: 'root', replyCount: 3, lastReplyAt: '2026-01-01T01:00:00Z' }];
    const render = (threadRootId?: string) => <ChannelTimeline messages={messages} threads={threads} threadRootId={threadRootId} members={roster}
      ticketsByKey={new Map()} onOpen={onOpen} onAction={async () => {}} />;
    const onOpen = vi.fn();
    const authors = (container: HTMLElement) => [...container.querySelectorAll('[data-message-id] > .flex-1 > div > strong')].map(element => element.textContent);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const feed = document.body.appendChild(document.createElement('div'));
    root = createRoot(feed);
    await React.act(() => root!.render(render()));
    expect(authors(feed)).toEqual(['TKT-1 Bot', 'TKT-2 Bot', 'TKT-3 Bot']);
    expect(feed.textContent).not.toContain('system');
    // The system root keeps its card and its Thread entry; the plain notices are capsules, in the feed and in the Thread.
    const source = feed.querySelector('[data-message-id="root"]')!;
    expect(source.querySelector(':scope > .w-8 > span')).toBeNull();
    expect(source.querySelector(':scope > .w-8 > time')?.className).toContain('opacity-0');
    expect(source.querySelector('[data-card-kind="ticket"]')).toBeTruthy();
    const entry = [...source.querySelectorAll('button')].find(button => button.textContent?.includes('查看 Thread · 3 条回复'))!;
    await React.act(() => entry.click());
    expect(onOpen).toHaveBeenCalledWith({ view: 'thread', threadRootId: 'root' });
    const notice = feed.querySelector('[data-message-id="old-system"][data-capsule="notice"]')!;
    expect(notice.className).toContain('justify-center');
    expect(notice.textContent).toContain('同步失败');
    expect(notice.textContent).not.toContain('完整说明');
    await React.act(() => notice.querySelector('button')!.click());
    expect(notice.textContent).toContain('完整说明');
    await React.act(() => root!.render(render('root')));
    expect(authors(feed)).toEqual(['TKT-3 Bot']);
    expect([...feed.querySelectorAll('[data-capsule="notice"]')].map(node => node.getAttribute('title'))).toEqual(['Update', '同步失败']);
  });

  /** `count` main-feed messages, `m1` first unless `from` says otherwise, in one channel. */
  async function postHistory(count: number, from = 1) {
    const posted: ChannelMessage[] = [];
    for (let index = from; index < from + count; index++) posted.push((await api.message.post({ channelId: channel.id, authorId: 'user', authorKind: 'user', text: `m${index}` })).message);
    return posted;
  }

  // Source: channel feed lazy paging. Entering a channel reads one page; scrolling up reads the page before the oldest message shown.
  it('reads one page on entry, then pages back on scrolling up without moving the row the reader sees', async () => {
    const posted = await postHistory(120);
    const gate = Promise.withResolvers<void>();
    const read = api.message.list;
    const list = vi.spyOn(api.message, 'list').mockImplementation(async params => { if (params.before) await gate.promise; return read(params); });
    const container = document.body.appendChild(document.createElement('div'));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(container);
    await React.act(() => root!.render(<QueryClientProvider client={cache}><ChannelConversation api={api} generation={1} channel={channel} members={roster} ticketsByKey={new Map()} /></QueryClientProvider>));
    const scroller = container.querySelector<HTMLElement>('[data-page-scroller]')!;
    const rowHeight = 40;
    const rows = () => [...scroller.querySelectorAll('[data-message-id]')];
    const textOf = new Map(posted.map(message => [message.id, message.text]));
    const shown = () => rows().map(row => textOf.get(row.getAttribute('data-message-id')!));
    // Ten rows fit the viewport. A row's distance from the top of the scroller follows its place in the list.
    Object.defineProperty(scroller, 'clientHeight', { get: () => rowHeight * 10 });
    Object.defineProperty(scroller, 'scrollHeight', { get: () => rows().length * rowHeight });
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      return { top: rows().indexOf(this) * rowHeight } as DOMRect;
    });
    onTestFinished(() => rect.mockRestore());
    const settle = async (count: number) => { await React.act(async () => { await vi.waitFor(() => expect(rows()).toHaveLength(count)); }); };
    // Both scroll events of one gesture reach the feed before any render.
    const scroll = new Event('scroll', { bubbles: true });
    const scrollToTop = () => React.act(() => {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(scroll);
      scroller.dispatchEvent(scroll);
    });
    await settle(50);
    expect(list.mock.calls).toEqual([[{ channelId: channel.id }]]);
    expect(shown()).toEqual(posted.slice(70).map(message => message.text));
    const firstRow = rows()[0];
    await scrollToTop();
    // One page is read at a time, however many scroll events the gesture produced.
    expect(list.mock.calls).toEqual([[{ channelId: channel.id }], [{ channelId: channel.id, before: posted[70].id }]]);
    expect(container.textContent).toContain('正在读取更早的消息…');
    await React.act(async () => { gate.resolve(); });
    await settle(100);
    expect(shown()).toEqual(posted.slice(20).map(message => message.text));
    // The row at the top of the viewport keeps its place: the rows added above it moved the scroll offset by their height.
    expect(rows().indexOf(firstRow)).toBe(50);
    expect(scroller.scrollTop).toBe(50 * rowHeight);
    expect(container.textContent).not.toContain('正在读取更早的消息…');
    await scrollToTop();
    await settle(120);
    expect(list.mock.calls[2]).toEqual([{ channelId: channel.id, before: posted[20].id }]);
    expect(shown()).toEqual(posted.map(message => message.text));
    expect(scroller.scrollTop).toBe(20 * rowHeight);
    // The first message is reached: scrolling up again asks for nothing.
    await scrollToTop();
    expect(list).toHaveBeenCalledTimes(3);
    // A newer message narrows the newest page. The messages already read stay, so none is lost or repeated, and the reader's place does not move.
    scroller.scrollTop = 300;
    const { message: reply } = await api.message.post({ channelId: channel.id, authorId: 'owner', authorKind: 'bot', text: 'Bot reply' });
    textOf.set(reply.id, reply.text);
    await React.act(() => cache.refetchQueries({ queryKey: ['workspace', 1, 'messages', channel.id] }));
    await settle(121);
    expect(list.mock.calls[3]).toEqual([{ channelId: channel.id }]);
    expect(shown()).toEqual([...posted.map(message => message.text), 'Bot reply']);
    expect(scroller.scrollTop).toBe(300);
  });

  // Source: channel feed lazy paging, review round. A newest-page read that began before the reader paged up commits over that history.
  it('keeps the history paged in while a newest-page read is in flight, including whether earlier messages remain', async () => {
    const posted = await postHistory(120);
    const read = api.message.list;
    const newest = await read({ channelId: channel.id });
    const flight = Promise.withResolvers<ChannelMessageListResult>();
    let reads = 0;
    // The first read answers. The poll that follows waits, and hands its promise straight to the query function.
    vi.spyOn(api.message, 'list').mockImplementation(params => params.before || ++reads === 1 ? read(params) : flight.promise);
    const query = conversationQuery(api, 1, channel.id);
    await cache.fetchQuery(query);
    expect(cache.getQueryData(query.queryKey)).toMatchObject({ messages: posted.slice(70), hasMore: true });
    const earlier = await read({ channelId: channel.id, before: posted[70].id });
    const oldest = await read({ channelId: channel.id, before: posted[20].id });
    // A poll is in flight when the reader reaches the first message. The poll answers, and the earlier pages land in the
    // same turn after its query function has returned and before the answer is committed.
    const reading = cache.fetchQuery(query);
    flight.resolve(newest);
    queueMicrotask(() => cache.setQueryData<ChannelMessageListResult>(query.queryKey, feed => feed && withOlderPage(withOlderPage(feed, earlier), oldest)));
    await reading;
    // The newest page alone says hasMore; the history in front of it keeps the answer that the first message is reached.
    expect(cache.getQueryData(query.queryKey)).toMatchObject({ messages: posted, hasMore: false });
  });

  // Source: channel feed lazy paging, review round. More than a page can arrive between two reads of the newest page.
  it('drops the history a newest page cannot reach back to, so paging up from it stays continuous', async () => {
    const posted = await postHistory(120);
    const query = conversationQuery(api, 1, channel.id);
    await cache.fetchQuery(query);
    await loadOlderMessages(api, cache, 1, channel.id);
    await loadOlderMessages(api, cache, 1, channel.id);
    expect(cache.getQueryData(query.queryKey)).toMatchObject({ messages: posted, hasMore: false });
    const added = await postHistory(60, 121);
    await cache.fetchQuery(query);
    // The page starts beyond the history shown, so none of that history can stay: the feed is the newest page, as on a first entry.
    expect(cache.getQueryData(query.queryKey)).toMatchObject({ messages: added.slice(10), hasMore: true });
    await loadOlderMessages(api, cache, 1, channel.id);
    expect(cache.getQueryData(query.queryKey)).toMatchObject({ messages: [...posted, ...added].slice(80), hasMore: true });
  });

  // Source: channel feed lazy paging, review round. A sent message can be recorded for a feed that has not been read yet.
  it('keeps a message recorded before the first read and lets the newest page say whether earlier messages remain', async () => {
    const posted = await postHistory(120);
    const read = api.message.list;
    // A read that started before the reply was posted answers with this page, which has no reply in it.
    const newest = await read({ channelId: channel.id });
    const { message: reply } = await api.message.post({ channelId: channel.id, authorId: 'owner', authorKind: 'bot', text: 'Bot reply' });
    const query = conversationQuery(api, 1, channel.id);
    // As the write listener does for a feed that has not been read, the reply is recorded on its own.
    cache.setQueryData(query.queryKey, { messages: [reply], threads: [], hasMore: false });
    vi.spyOn(api.message, 'list').mockImplementation(async params => params.before ? read(params) : newest);
    await cache.fetchQuery(query);
    expect(cache.getQueryData(query.queryKey)).toMatchObject({ messages: [...posted.slice(70), reply], hasMore: true });
  });

  it('sorts unsorted messages by instant and keeps a reply out of the main conversation', () => {
    const common = { authorId: 'user', authorKind: 'user' as const, channelId: channel.id };
    const messages = [
      { ...common, id: 'later', text: 'Second message', createdAt: '2026-01-01T00:01:00Z' },
      { ...common, id: 'early', text: 'First message', createdAt: '2026-01-01T08:00:00+08:00' },
      { ...common, id: 'reply', threadRootId: 'early', text: 'Detached reply', createdAt: '2026-01-01T01:00:00Z' },
    ];
    const html = renderToStaticMarkup(<ChannelTimeline messages={messages} members={roster} ticketsByKey={new Map()}
      onOpen={target => openChannelPanel({ ...target, generation: 1, channelId: channel.id })} onAction={async params => { await api.card.action(params); }} />);
    expect(html).toMatch(/First message[\s\S]+Second message/);
    expect(html).not.toContain('Detached reply');
  });

  it('opens every detail target including unbound runs and decisions, and closes the current detail', () => {
    const scope = { channelId: channel.id, generation: 2 };
    for (const card of cards) {
      openChannelPanel({ ...cardTarget(card), ...scope });
      const expectedView = card.kind === 'evidence' ? 'evidence' : card.kind === 'diff' ? 'ticket-diff' : 'ticket';
      expect(renderToStaticMarkup(<DrawerState />)).toContain(`${expectedView} ${card.kind}`);
    }
    openChannelPanel({ ...cardTarget({ kind: 'diff-tbd', ticketKey: 'TKT-1', commitCount: 2, summary: 'Legacy diff' }), ...scope });
    expect(renderToStaticMarkup(<DrawerState />)).toContain('ticket-diff diff');
    openChannelPanel({ ...scope, view: 'thread', threadRootId: 'root' });
    expect(renderToStaticMarkup(<DrawerState />)).toContain('thread root');
    closeSidePanel();
    expect(renderToStaticMarkup(<DrawerState />)).not.toContain('root');
  });

  it('sends indexed actions to the stored card, enforces ticket transitions and renders the persisted decision', async () => {
    const ticket = TicketBoard.run(dir, false, board => board.create({ title: 'Design export', type: 'bug' }));
    const ticketCard = { ...cards[0], ticketKey: ticket.key, status: ticket.status };
    const { message } = await api.message.post({ channelId: channel.id, authorId: channel.ownerBotId, authorKind: 'bot', cards: [ticketCard, decision] });
    expect(await renderConversation()).toContain('lucide-bug');
    const address = { channelId: channel.id, messageId: message.id, cardIndex: 0 };
    expect(cardActions(ticketCard, address)).toEqual([]);
    TicketBoard.run(dir, false, board => board.move(ticket.key, 'blocked', 'user', 'Needs input'));
    expect(cardActions({ ...ticketCard, status: 'blocked' }, address)).toEqual([]);
    const options = cardActions(decision, { ...address, cardIndex: 1 });
    await api.card.action(options[1].action);
    await expect(api.card.action(options[0].action)).rejects.toThrow();
    const resolved = await renderConversation();
    expect(resolved).toContain('已决定：List');
    expect(resolved).not.toMatch(/Choose a layout|补充回复|>Grid<|>List</);
    expect(resolved).toContain('查看详情');
  });

  // Source: Compact inline channel decision card spec, ST-2.
  it.each(['regular', 'compact'] as const)('shows the compact card in %s and closes it after submitting a reply', async layout => {
    const prompt = 'Choose which export layout customers will see first when they open the reporting dashboard on a phone';
    const summary = 'Grid shows more reports at once, while List leaves room for the status and last export date beside every report.';
    const text = 'Full technical context for the decision.';
    const { message } = await api.card.post({ channelId: channel.id, authorId: channel.ownerBotId, authorKind: 'bot', card: { ...decision, prompt, summary }, text });
    const request = vi.spyOn(api.card, 'action');
    const container = document.body.appendChild(document.createElement('div'));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(container);
    function Details() {
      const { channelPanel } = useSidePanelState();
      return channelPanel && <aside><ChannelDrawer api={workspaceApi} workspace={{ generation: 1 } as Workspace} panel={channelPanel} /></aside>;
    }
    await cache.fetchQuery(conversationQuery(api, 1, channel.id));
    await React.act(() => root!.render(<QueryClientProvider client={cache}><LayoutProvider value={layout}>
      <ChannelConversation api={api} generation={1} channel={channel} members={roster} ticketsByKey={new Map()} />
      <Details />
    </LayoutProvider></QueryClientProvider>));
    const card = container.querySelector<HTMLElement>('[data-card-kind="decision"]')!;
    expect(card.querySelector('h3')?.textContent).toBe(prompt);
    expect(card.querySelector('p')?.textContent).toBe(summary);
    expect(card.querySelector('table, details, .truncate, [class*="line-clamp"], [aria-label="验收证据"], img')).toBeNull();
    expect(card.textContent).not.toContain('待拍板');
    // Rich Message layer: prose renders together with the inline decision card, outside the card itself.
    expect(container.querySelector('.channel-message-text')?.textContent).toContain(text);
    expect(card.textContent).not.toContain(text);
    const options = [...card.querySelectorAll('button')];
    expect(options.map(button => button.textContent)).toEqual(['Grid', 'List']);
    if (layout === 'compact') {
      expect(options[0].parentElement!.classList.contains('flex-col')).toBe(true);
      expect(options.every(button => button.classList.contains('min-h-11'))).toBe(true);
      expect(card.classList).toContain('min-w-0');
      expect(card.querySelector('h3')?.classList).toContain('wrap-anywhere');
      expect(card.querySelector('input')?.classList).toContain('min-w-0');
      expect(card.querySelector('[data-scroll-x], .overflow-x-auto')).toBeNull();
    }
    expect(card.querySelector('p')!.closest('button, a')).toBeNull();
    await React.act(() => card.querySelector('a')!.click());
    expect(container.querySelector('aside')?.textContent).toContain(text);
    const input = card.querySelector('input')!;
    await React.act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Put totals first');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await React.act(async () => { options[0].click(); await request.mock.results[0].value; });
    await vi.waitFor(async () => {
      await React.act(() => new Promise<void>(resolve => setTimeout(resolve, 0)));
      expect(card.textContent).toBe('已决定：Grid查看详情');
    });
    expect(card.querySelector('input, button')).toBeNull();
    expect(request).toHaveBeenCalledWith({ channelId: channel.id, messageId: message.id, cardIndex: 0, action: 'resolve_decision', optionId: 'grid', reply: 'Put totals first' });
  });

  // Source: Self-contained minimal decision card spec §3.5.
  it.each(['current', 'stale', 'another ticket'] as const)('uses only current ticket evidence when the stored verification is %s', async verification => {
    vi.stubEnv('WRENYARD_STATE_HOME', dir);
    const config = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
    const runtime = new PiRuntimeService({ readConfig: config });
    const service = new TicketRouterService(dir, config, await fixedBudget(), runtime, bridge);
    registerTicketHandlers(rpc, service, runtime, config);
    onTestFinished(async () => { await service.stop(); await runtime.shutdown(); vi.unstubAllEnvs(); });
    const { key } = await workspaceApi.ticket.create({ title: 'Review the export', project: 'design' });
    const todoId = await service.engine.state.newTodoId();
    const candidate = 'a'.repeat(40);
    const directory = join(dir, 'evidence', key, todoId);
    const screenshot = join(directory, 'preview.png');
    const bytes = await renderTerminalPng(['Export preview']);
    await mkdir(directory, { recursive: true });
    await writeFile(screenshot, bytes);
    const artifact = await verifyAcceptanceArtifact(screenshot, directory);
    TicketBoard.run(dir, false, board => {
      board.claim(key, { todo_id: todoId, worktree_id: todoId, branch: 'preview' });
      board.handoff(key, candidate);
    });
    const now = new Date().toISOString();
    service.engine.state.writeTodo({ id: todoId, ticket_key: verification === 'another ticket' ? 'OTHER-1' : key, project: 'design',
      status: 'ready', attempt: 1, worktree_id: todoId, worktree_path: null, branch: 'preview', base_sha: 'b'.repeat(40),
      candidate_commit: candidate, verified_commit: verification === 'stale' ? 'c'.repeat(40) : candidate, verified_evidence: [
        { ...artifact, uri: `state://evidence/${key}/${todoId}/preview.png` },
        { ...artifact, uri: `state://evidence/${key}/${todoId}/git-log.png` },
        { kind: 'video', uri: `state://evidence/${key}/${todoId}/preview.mp4`, sha256: 'd'.repeat(64), bytes: 2048 },
      ], merged_commit: null, worker: { client: 'pi', model: 'sample/model', reasoning_effort: 'low', pid: null, started_at: null,
        finished_at: null, exit_code: null, events_log: 'events.jsonl', result_file: 'result.json' },
      error: null, blocked_reason: null, created_at: now, updated_at: now });
    const [ticket] = await workspaceApi.ticket.list();
    expect(ticket.meta?.acceptance_evidence).toEqual([]);
    await api.card.post({ channelId: channel.id, authorId: channel.ownerBotId, authorKind: 'bot', card: { ...decision, ticketKey: key } });
    const container = document.body.appendChild(document.createElement('div'));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(container);
    await cache.fetchQuery(conversationQuery(api, 1, channel.id));
    await React.act(() => root!.render(<QueryClientProvider client={cache}><LayoutProvider value="compact">
      <ChannelConversation api={api} ticketApi={workspaceApi.ticket} generation={1} channel={channel} members={roster} ticketsByKey={new Map([[ticket.key, ticket]])} />
    </LayoutProvider></QueryClientProvider>));
    await React.act(async () => {
      await expect.poll(() => cache.getQueryState(['workspace', 1, 'ticket-evidence-record', key])?.status).toBe('success');
    });
    const review = container.querySelector('[data-card-kind="decision"]')!;
    const src = `/api/evidence/${key}/${artifact.sha256}`;
    let served: Buffer | null = null;
    await React.act(async () => {
      const media = await resolveWebEvidence(src, () => dir);
      if (media) served = await readFile(media.path);
    });
    if (verification !== 'current') {
      expect(served).toBeNull();
      expect(review.querySelector('[aria-label="验收证据"], img, video')).toBeNull();
      return;
    }
    expect(served).toEqual(bytes);
    expect(review.querySelectorAll('img')).toHaveLength(1);
    expect(review.querySelector('video')).toBeNull();
    const preview = review.querySelector<HTMLButtonElement>('button[aria-label="放大图片 · preview.png"]')!;
    expect(preview.querySelector('img')?.getAttribute('src')).toBe(`${src}?w=320`);
    await React.act(() => preview.click());
    expect(lightboxState()?.items).toMatchObject([{ name: 'preview.png', originalPath: src }]);
  });

  // Source: Compact inline channel decision card spec, ST-2.
  it('uses the escalation summary as a truncated subtitle without turning suggestions into buttons', () => {
    const summary = 'Review is needed before publishing.'.repeat(20);
    const markup = renderToStaticMarkup(<CardSummary card={{ ...cards[0], escalation: { reason: 'review', summary, suggestedOptions: ['Publish'] } }} />);
    expect(markup).toMatch(/class="[^"]*truncate[^"]*">Review is needed/);
    expect(markup).not.toMatch(/测试 1\/2|<button|Publish/);
  });

  // Returning from a Thread after unmount/remount or browser scroll reset must preserve scrollTop.
  it('restores saved channel scrollTop after unmounting into a Thread and returning to the channel', async () => {
    const posted = await postHistory(60);
    const target = posted[35]!;
    await postChannelMessage(api, channel.id, 'Thread reply', target.id);
    const workspace = { generation: 1, channels: { data: { channels: [channel] } }, bots: { data: { bots: roster } }, tickets: {} } as unknown as Workspace;
    const container = document.body.appendChild(document.createElement('div'));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(container);
    await cache.fetchQuery(conversationQuery(api, 1, channel.id));
    await cache.fetchQuery(conversationQuery(api, 1, channel.id, target.id));

    function SwappedView() {
      const { channelPanel } = useSidePanelState();
      if (channelPanel?.view === 'thread') {
        return <ChannelDrawer api={workspaceApi} workspace={workspace} panel={channelPanel} />;
      }
      return <ChannelConversation api={api} generation={1} channel={channel} members={roster} ticketsByKey={new Map()} />;
    }

    await React.act(() => root!.render(<QueryClientProvider client={cache}><SwappedView /></QueryClientProvider>));
    const initialScroller = container.querySelector<HTMLElement>('[data-page-scroller]')!;
    Object.defineProperty(initialScroller, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(initialScroller, 'scrollHeight', { value: 2400, configurable: true });

    // Scroll to a middle position (not top, not bottom), then open the Thread.
    await React.act(() => {
      initialScroller.scrollTop = 760;
      initialScroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    const openThreadButton = [...container.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.includes('查看 Thread'))!;
    await React.act(() => openThreadButton.click());
    expect(container.textContent).toContain('Thread reply');
    expect(initialScroller.isConnected).toBe(false);

    // Return to the main channel (brand-new scroller element mounted) and verify scrollTop is restored.
    await React.act(() => closeSidePanel());
    const returnedScroller = container.querySelector<HTMLElement>('[data-page-scroller]')!;
    expect(returnedScroller).not.toBe(initialScroller);
    expect(returnedScroller.scrollTop).toBe(760);

    // Also verify scrolling all the way to the top (scrollTop = 0, atEnd = false) stays at 0 on return rather than jumping to bottom.
    Object.defineProperty(returnedScroller, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(returnedScroller, 'scrollHeight', { value: 2400, configurable: true });
    await React.act(() => {
      returnedScroller.scrollTop = 0;
      returnedScroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    const reopen = [...container.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.includes('查看 Thread'))!;
    await React.act(() => reopen.click());
    await React.act(() => closeSidePanel());
    const topReturnedScroller = container.querySelector<HTMLElement>('[data-page-scroller]')!;
    expect(topReturnedScroller.scrollTop).toBe(0);
  });

  it('WY-885 AC2: clicking a Bot avatar in channel feed or thread opens bot-profile while user and ticket-bot avatars stay non-interactive', async () => {
    const { message: userMsg } = await postChannelMessage(api, channel.id, '请各位看下进展');
    await api.message.post({ channelId: channel.id, authorId: 'owner', authorKind: 'bot', text: '设计师已收到' });
    await api.message.post({ channelId: channel.id, authorId: channel.ownerBotId, authorKind: 'bot', text: '项目频道机器人播报' });
    await api.message.post({ channelId: channel.id, authorId: 'ticket-bot:TKT-1', authorKind: 'bot', text: '单据机器人状态' });
    await api.thread.reply({ channelId: channel.id, threadRootId: userMsg.id, authorId: 'guest', authorKind: 'bot', text: 'Thread 中的 Reviewer 回复' });

    const container = document.body.appendChild(document.createElement('div'));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(container);
    await cache.fetchQuery(conversationQuery(api, 1, channel.id));
    await React.act(() => root!.render(
      <QueryClientProvider client={cache}>
        <ChannelConversation api={api} generation={1} channel={channel} members={roster} ticketsByKey={new Map()} />
      </QueryClientProvider>,
    ));

    // User and ticket-bot rows must not have clickable bot-profile avatar triggers.
    const userRow = container.querySelector<HTMLElement>(`[data-message-id="${userMsg.id}"]`)!;
    expect(userRow.querySelector('[data-bot-avatar-trigger]')).toBeNull();
    expect(container.querySelector('[data-bot-avatar-trigger="ticket-bot:TKT-1"]')).toBeNull();

    // Clicking regular bot avatar opens bot-profile with that botId and display name.
    const ownerAvatarBtn = container.querySelector<HTMLButtonElement>('[data-bot-avatar-trigger="owner"]')!;
    expect(ownerAvatarBtn).not.toBeNull();
    await React.act(() => ownerAvatarBtn.click());
    expect(getSidePanelState()).toMatchObject({
      view: 'bot-profile',
      botId: 'owner',
      botName: '设计师',
      generation: 1,
    });

    // Clicking built-in project channel bot avatar (#design) also opens bot-profile.
    const projectBotAvatarBtn = container.querySelector<HTMLButtonElement>(`[data-bot-avatar-trigger="${channel.ownerBotId}"]`)!;
    expect(projectBotAvatarBtn).not.toBeNull();
    await React.act(() => projectBotAvatarBtn.click());
    expect(getSidePanelState()).toMatchObject({
      view: 'bot-profile',
      botId: channel.ownerBotId,
      botName: '#design',
      generation: 1,
    });

    // Inside a Thread drawer, clicking a Bot avatar pushes bot-profile onto the side panel stack.
    await React.act(() => {
      openChannelPanel({ view: 'thread', channelId: channel.id, threadRootId: userMsg.id, generation: 1 });
    });
    await cache.fetchQuery(conversationQuery(api, 1, channel.id, userMsg.id));
    await React.act(() => root!.render(
      <QueryClientProvider client={cache}>
        <ChannelConversation api={api} generation={1} channel={channel} threadRootId={userMsg.id} members={roster} ticketsByKey={new Map()} />
      </QueryClientProvider>,
    ));
    const guestAvatarBtn = container.querySelector<HTMLButtonElement>('[data-bot-avatar-trigger="guest"]')!;
    expect(guestAvatarBtn).not.toBeNull();
    await React.act(() => guestAvatarBtn.click());
    expect(getSidePanelState()).toMatchObject({
      view: 'bot-profile',
      botId: 'guest',
      botName: 'Reviewer',
      generation: 1,
    });
    expect(getSidePanelState().stack).toHaveLength(2);
  });
});
