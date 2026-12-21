// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Source: V2 spec "频道单据富引用小卡片与 Telegram 按钮决策卡" §5.3, ST-1 to ST-3. A ticket key in message prose links to its
// ticket when the local board holds it, in the channel feed, a thread, an external read-only conversation and a Bot private
// chat; a ticket card shows the latest acceptance evidence as a thumbnail.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider, defaultScheduler, notifyManager } from '@tanstack/react-query';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelRecord, RichCardPayload } from '@wrenyard/protocol/channel';
import type { LedgerEvent } from '@wrenyard/protocol/session';
import type { TicketSummary } from '@wrenyard/protocol/workspace';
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
  registerProjectHandlers,
  registerTicketHandlers,
  renderTerminalPng,
} from '../../../tests/spec/_web-daemon';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import type { AgentBot } from '../src/shell-contract';
import type { Workspace } from '../src/renderer/app/useWorkspace';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { closeSidePanel, getSidePanelState } from '../src/renderer/lib/side-panel';
import { ticketMentions, ticketRefSegments } from '../src/renderer/lib/ticket-refs';
import { ChannelConversation } from '../src/renderer/pages/channels/ChannelConversation';
import { PrivateView } from '../src/renderer/pages/agents/AgentsPage';
import { SidePanel } from '../src/renderer/app/side-panel/SidePanel';

// The Bot private chat reads its ledger through the shell bridge; every other read goes through the in-process daemon below.
const { agentRequestMock, shellMock } = vi.hoisted(() => ({
  agentRequestMock: vi.fn(),
  shellMock: {
    ticket: undefined as unknown,
    getPreferences: vi.fn(async () => ({
      appearance: { colorMode: 'light', motion: 'system', zoom: 100 },
      session: { sendKey: 'enter' },
      notifications: { enabled: false },
    })),
    openExternal: vi.fn(async () => {}),
    navigate: vi.fn(async () => {}),
  },
}));

vi.mock('@/renderer/lib/desktop', () => ({
  agentRequest: agentRequestMock,
  shell: shellMock,
  onAppearanceChanged: () => () => {},
  onDaemonChanged: () => () => {},
  onPreferencesChanged: () => () => {},
  onViewChanged: () => () => {},
}));

const NOW = '2026-12-13T10:00:00.000Z';
const roster = [{ id: 'design-bot', name: '设计师' }];
/** The ST-1 text: a key the board holds, one it does not, and the held key inside inline code. */
const MENTION = 'WY-1 已完成，WY-999 不存在，`WY-1` 在代码里';

describe('ticket key mentions', () => {
  it('finds the keys in prose and skips fenced code, inline code and existing links', () => {
    expect(ticketMentions(MENTION)).toEqual(['WY-1', 'WY-999']);
    expect(ticketMentions('wy-2 和 WY-3：看 [WY-4](https://example.com/WY-5)、<https://example.com/WY-6> 与 www.example.com/WY-7')).toEqual(['WY-2', 'WY-3']);
    expect(ticketMentions('```\nWY-8\n```\n~~~\nWY-9\n~~~\nWY-10')).toEqual(['WY-10']);
    // A backtick string that never closes is literal text, not code.
    expect(ticketMentions('`WY-11 未闭合')).toEqual(['WY-11']);
    // The board key rule: a prefix of 2–10 characters, a sequence from 1, and no key inside a longer word.
    expect(ticketMentions('W-1 WY-0 WY-01 WY-12a xWY-13')).toEqual(['XWY-13']);
    expect(ticketMentions('')).toEqual([]);
  });

  it('splits plain text around the keys it mentions', () => {
    expect(ticketRefSegments('请看 wy-1 的结果')).toEqual([{ kind: 'text', text: '请看 ' }, { kind: 'ticket', ticketKey: 'WY-1' }, { kind: 'text', text: ' 的结果' }]);
    expect(ticketRefSegments('WY-1')).toEqual([{ kind: 'ticket', ticketKey: 'WY-1' }]);
    expect(ticketRefSegments('没有单号')).toEqual([{ kind: 'text', text: '没有单号' }]);
  });
});

describe('channel ticket links', () => {
  let dir: string;
  let store: ChannelStore;
  let channel: ChannelRecord;
  let external: ChannelRecord;
  let api: ReturnType<typeof createWorkspaceBridge>['channel'];
  let workspaceApi: ReturnType<typeof createWorkspaceBridge>;
  let cache: QueryClient;
  let root: Root | undefined;
  let container: HTMLDivElement;
  let service: TicketRouterService;
  let runtime: PiRuntimeService;
  const generation = 1;
  const workspace = { generation, channels: { data: { channels: [] as ChannelRecord[] } } } as Workspace;
  const evidenceTitle = '导出频道报表截图';
  const plainTitle = '修复频道输入框换行';
  let ticketCards: readonly RichCardPayload[];

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    notifyManager.setScheduler(queueMicrotask);
    dir = await mkdtemp(join(tmpdir(), '.channel-ticket-links-'));
    vi.stubEnv('WRENYARD_STATE_HOME', dir);
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
    runtime = new PiRuntimeService({ readConfig });
    service = new TicketRouterService(dir, readConfig, await fixedBudget(), runtime);
    const rpc = new RpcRouter();
    registerProjectHandlers(rpc, { workspaceRoot: dir });
    registerTicketHandlers(rpc, service, runtime, readConfig);
    store = new ChannelStore({ workspaceRoot: dir, stateRoot: dir });
    registerChannelHandlers(rpc, store, new ChannelTicketBridge(dir, store, error => { throw error; }));
    workspaceApi = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
    api = workspaceApi.channel;
    shellMock.ticket = workspaceApi.ticket;
    agentRequestMock.mockReset();
    await store.reconcileProjectChannels(['design']);
    channel = (await store.getChannelByRootProject('design'))!;
    workspace.channels.data.channels.push(channel);
    external = await store.ensureExternalChannel({ connectorId: 'mock-main', platform: 'mock', chatType: 'dm', chatId: 'dm-alice', botId: 'design-bot', name: 'Alice' });
    // One ticket delivered with two screenshots, the latest of which is its card thumbnail; one without any evidence.
    const { key: withEvidence } = await workspaceApi.ticket.create({ title: evidenceTitle, prefix: 'WY' });
    const { key: withoutEvidence } = await workspaceApi.ticket.create({ title: plainTitle, type: 'bug', prefix: 'WY' });
    const folder = join(dir, 'evidence', withEvidence);
    await mkdir(folder, { recursive: true });
    const shots = [join(folder, 'export-first.png'), join(folder, 'export-latest.png')];
    await writeFile(shots[0]!, await renderTerminalPng(['first']));
    await writeFile(shots[1]!, await renderTerminalPng(['latest']));
    for (const key of [withEvidence, withoutEvidence]) {
      await workspaceApi.ticket.transition({ key, to: 'in_progress' });
      await workspaceApi.ticket.transition({ key, to: 'in_review' });
    }
    await workspaceApi.ticket.deliver({ key: withEvidence, evidence: shots });
    ticketCards = TicketBoard.run(dir, true, board => board.list()).map((row: TicketSummary) => ({ kind: 'ticket', ticketKey: row.key,
      title: row.title, status: row.status, project: row.project, specSummary: { passed: row.spec_summary.passed, total: row.spec_summary.total } }));
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) await React.act(() => root!.unmount());
    root = undefined;
    closeSidePanel();
    container.remove();
    cache.clear();
    await service.stop();
    await runtime.shutdown();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    notifyManager.setScheduler(defaultScheduler);
    await rm(dir, { recursive: true, force: true });
  });

  /** A Bot reply in `target`, in its main feed or in the thread of `threadRootId`. */
  async function post(text: string, target = channel, threadRootId?: string, cards?: readonly RichCardPayload[]) {
    const reply = { channelId: target.id, authorId: target.ownerBotId, authorKind: 'bot' as const, ...(text && { text }), ...(cards && { cards }) };
    return threadRootId ? (await api.thread.reply({ ...reply, threadRootId })).message : (await api.message.post(reply)).message;
  }
  async function mount(node: React.ReactNode) {
    await React.act(async () => {
      root!.render(<QueryClientProvider client={cache}><LayoutProvider value="regular">{node}</LayoutProvider></QueryClientProvider>);
      await Promise.resolve();
    });
  }
  async function settle<T>(read: () => T, assert: (value: T) => void) {
    await React.act(async () => { await vi.waitFor(() => assert(read())); });
  }
  const links = (key = 'WY-1') => [...container.querySelectorAll<HTMLAnchorElement>(`a[data-ticket-link="${key}"]`)];
  /** Mounts a conversation beside the side panel and waits for the board summaries to turn the mentioned key into a link. */
  async function mounted(target: ChannelRecord, threadRootId?: string) {
    await mount(<>
      <ChannelConversation api={api} ticketApi={workspaceApi.ticket} generation={generation} channel={target} members={roster} threadRootId={threadRootId} />
      <SidePanel api={workspaceApi} workspace={workspace} />
    </>);
    await settle(() => links().length, count => expect(count).toBeGreaterThan(0));
  }
  const workbench = () => container.querySelector<HTMLElement>('[aria-label="单据工作台"]')?.textContent;
  async function expectWorkbenchOpen() {
    await settle(workbench, value => { expect(value).toContain(evidenceTitle); expect(value).toContain('WY-1'); });
  }

  // ST-1: only a key the local board holds renders as a link, with a status dot and the title on hover.
  it('links only the keys the local board holds, leaving unknown keys, code and existing links as text', async () => {
    const summaries = vi.spyOn(workspaceApi.ticket, 'summaries');
    await post(MENTION, channel, undefined, ticketCards);
    await post('```\nWY-1\n```\nsee [WY-1](https://example.com/WY-1) and <https://example.com/WY-2>', channel);
    await mounted(channel);
    await settle(() => container.querySelectorAll('[data-card-kind="ticket"]').length, count => expect(count).toBe(2));
    // The keys the cards name and the keys the prose mentions are read in one batched request, however many messages there are.
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(summaries.mock.calls[0]![0]).toEqual({ keys: ['WY-1', 'WY-2', 'WY-999'] });
    const [reference] = links();
    expect(links()).toHaveLength(1);
    expect(reference!.getAttribute('title')).toBe(evidenceTitle);
    expect(reference!.textContent).toBe('WY-1');
    expect(reference!.querySelector('[data-status-dot]')).toBeTruthy();
    expect(links('WY-999')).toEqual([]);
    expect(links('WY-2')).toEqual([]);
    const text = container.querySelector('[data-message-id] .channel-message-text')!;
    expect(text.textContent).toContain('WY-999 不存在');
    // Inline code keeps its key as code, outside any link.
    const code = text.querySelector('code')!;
    expect(code.textContent).toBe('WY-1');
    expect(code.closest('a')).toBeNull();
    // Fenced code and existing links stay as they are, even for a key the board holds; the link keeps its own address.
    const second = [...container.querySelectorAll('[data-message-id] .channel-message-text')].find(body => body.textContent?.includes('see'))!;
    expect(second.querySelector('pre')?.textContent).toContain('WY-1');
    expect(second.querySelector('[data-ticket-link]')).toBeNull();
    expect([...second.querySelectorAll('a')].map(anchor => anchor.getAttribute('href'))).toEqual(['https://example.com/WY-1', 'https://example.com/WY-2']);
    // A ticket card of a mentioned ticket is still a card, not a prose link.
    expect(container.querySelector('[data-card-kind="ticket"] [data-ticket-link]')).toBeNull();
  });

  // ST-2: the feed, a thread, an external read-only conversation and the Bot private chat all open the ticket detail of the key.
  it('opens the ticket detail from a link in the channel feed', async () => {
    await post(MENTION);
    await mounted(channel);
    await React.act(() => links()[0]!.click());
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', channelPanel: { view: 'ticket', channelId: channel.id, generation, card: { kind: 'ticket', ticketKey: 'WY-1', title: evidenceTitle } } });
    await expectWorkbenchOpen();
  });

  it('opens the ticket detail from a link in a thread', async () => {
    const { message: rootMessage } = await api.message.post({ channelId: channel.id, authorId: 'user', authorKind: 'user', text: 'Review the export' });
    await post(MENTION, channel, rootMessage.id);
    await mounted(channel, rootMessage.id);
    await settle(() => container.querySelector('textarea')?.getAttribute('aria-label'), value => expect(value).toBe('回复 Thread'));
    await React.act(() => links()[0]!.click());
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', channelPanel: { view: 'ticket', channelId: channel.id, generation, card: { kind: 'ticket', ticketKey: 'WY-1' } } });
    await expectWorkbenchOpen();
  });

  it('opens the ticket detail from a link in an external read-only conversation', async () => {
    await store.postExternalMessage({ channelId: external.id, authorId: external.ownerBotId, authorKind: 'bot', text: MENTION }, 'ext-1');
    await mount(<>
      <ChannelConversation api={api} ticketApi={workspaceApi.ticket} generation={generation} channel={external} members={roster} />
      <SidePanel api={workspaceApi} workspace={workspace} />
    </>);
    await settle(() => links().length, count => expect(count).toBeGreaterThan(0));
    expect(container.querySelector('[data-readonly-notice]')?.textContent).toContain('仅支持只读查看');
    await React.act(() => links()[0]!.click());
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', channelPanel: { view: 'ticket', channelId: external.id, generation, card: { kind: 'ticket', ticketKey: 'WY-1' } } });
    await expectWorkbenchOpen();
  });

  it('opens the ticket detail from a link in the Bot private chat, for the Bot reply and the user message alike', async () => {
    // The ledger poll of the private chat runs on a timer; fake timers keep every poll inside an act.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const bot: AgentBot = { id: 'design-bot', name: '设计师', enabled: true, status: 'idle', location: 'workspace', primary: true, directory: '/bots/design-bot', tools: [], queued: 0 };
    const events: LedgerEvent[] = [
      { seq: 1, at: NOW, type: 'turn.started', turn: 1, id: 'w1', text: '请看 WY-1', model: { provider: 'magpie', model: 'bot' } },
      { seq: 2, at: NOW, type: 'reply.sent', turn: 1, text: 'WY-1 已经完成，WY-999 查不到。', kind: 'final', source: 'agent-text' },
      { seq: 3, at: NOW, type: 'turn.finished', turn: 1, id: 'w1', status: 'completed' },
    ] as unknown as LedgerEvent[];
    agentRequestMock.mockImplementation(async (method: string, params?: { afterSeq?: number }) => {
      if (method === 'agent.events') {
        const afterSeq = params?.afterSeq ?? 0;
        const page = events.filter(event => event.seq > afterSeq);
        return { events: page, lastSeq: page.at(-1)?.seq ?? afterSeq, activeRuns: [] };
      }
      throw new Error(`Unexpected method ${method}`);
    });
    const summaries = vi.spyOn(workspaceApi.ticket, 'summaries');
    await mount(<>
      <PrivateView bot={bot} column generation={generation} botNames={new Map([[bot.id, bot.name]])} draft="" onDraftChange={() => {}} />
      <SidePanel api={workspaceApi} workspace={workspace} />
    </>);
    await settle(() => links().length, count => expect(count).toBe(2));
    // The user message and the Bot reply are read in one batched request.
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(summaries.mock.calls[0]![0]).toEqual({ keys: ['WY-1', 'WY-999'] });
    const [userLink, botLink] = links() as [HTMLAnchorElement, HTMLAnchorElement];
    for (const reference of [userLink, botLink]) {
      expect(reference.textContent).toBe('WY-1');
      expect(reference.getAttribute('title')).toBe(evidenceTitle);
      expect(reference.querySelector('[data-status-dot]')).toBeTruthy();
    }
    expect(links('WY-999')).toEqual([]);
    expect(container.textContent).toContain('WY-999 查不到');
    await React.act(() => userLink.click());
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: 'WY-1', generation });
    await expectWorkbenchOpen();
  });

  // ST-3: a ticket with screenshot evidence shows the latest one as its card thumbnail; a ticket without evidence shows none.
  it('shows the latest acceptance screenshot as the thumbnail of its ticket card and nothing without evidence', async () => {
    const delivered = await workspaceApi.ticket.get({ key: 'WY-1' });
    expect(delivered.meta?.acceptance_evidence.map(artifact => artifact.uri.split('/').at(-1))).toEqual(['export-first.png', 'export-latest.png']);
    const latest = delivered.meta!.acceptance_evidence.at(-1)!;
    expect((await workspaceApi.ticket.get({ key: 'WY-2' })).meta?.acceptance_evidence ?? []).toEqual([]);
    await post('', channel, undefined, ticketCards);
    await mount(<ChannelConversation api={api} ticketApi={workspaceApi.ticket} generation={generation} channel={channel} members={roster} />);
    const cards = () => [...container.querySelectorAll<HTMLElement>('[data-card-kind="ticket"]')];
    await settle(cards, value => expect(value).toHaveLength(2));
    const [withThumbnail, withoutThumbnail] = cards() as [HTMLElement, HTMLElement];
    await settle(() => withThumbnail.querySelector('[data-card-thumbnail] img')?.getAttribute('src'), value => expect(value).toBe(`/api/evidence/${delivered.key}/${latest.sha256}?w=320`));
    expect(withThumbnail.querySelector('[data-card-thumbnail] img')?.className).toContain('h-12 w-16');
    expect(withThumbnail.querySelector('[data-card-thumbnail] video')).toBeNull();
    expect(withoutThumbnail.querySelector('[data-card-thumbnail]')).toBeNull();
    for (const [card, key, title] of [[withThumbnail, 'WY-1', evidenceTitle], [withoutThumbnail, 'WY-2', plainTitle]] as const) {
      const text = card.textContent!;
      expect(card.querySelector('svg.lucide[role="img"]')).toBeTruthy();
      expect(text).toContain(key);
      expect(text).toContain(title);
      expect(card.querySelector('[data-status-dot]')).toBeTruthy();
      expect(text).toContain('无项目 · 测试 0/0');
    }
    // Cards of one message stay a compact list, each one row.
    expect(cards()[0]!.parentElement!.className).toContain('gap-2');
    expect(withThumbnail.querySelectorAll('[data-card-thumbnail]')).toHaveLength(1);
  });
});
