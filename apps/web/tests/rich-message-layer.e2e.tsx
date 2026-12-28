// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Rich Message layer rendering coverage.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider, defaultScheduler, notifyManager } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelBotActivity, ChannelMessage, ChannelRecord, RichCardPayload } from '@wrenyard/protocol/channel';
import {
  ChannelStore,
  ChannelTicketBridge,
  PiRuntimeService,
  RpcRouter,
  TicketBoard,
  TicketRouterService,
  fixedBudget,
  normalizeWrenyardServiceConfig,
  recordTestDelivery,
  registerChannelHandlers,
  registerProjectHandlers,
  registerTicketHandlers,
  renderTerminalPng,
  verifyAcceptanceArtifact,
} from '../../../tests/spec/_web-daemon';
import { createWorkspaceBridge, type WorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import type { Workspace } from '../src/renderer/app/useWorkspace';
import { ChannelMessageBody } from '../src/renderer/app/ChannelMessageBody';
import { SidePanel } from '../src/renderer/app/side-panel/SidePanel';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { closeSidePanel, getSidePanelState } from '../src/renderer/lib/side-panel';
import { ChannelConversation } from '../src/renderer/pages/channels/ChannelConversation';
import { BotActivityRow } from '../src/renderer/pages/channels/ChannelReplyStatus';
import { ChannelTimeline } from '../src/renderer/pages/channels/ChannelTimeline';
import { RichCard, type LegacyDiffTbdCardPayload } from '../src/renderer/pages/channels/RichCard';
import { TicketWorkbench } from '../src/renderer/pages/tickets/TicketWorkbench';

const generation = 1;
const roster = [{ id: 'sample-bot', name: '项目助手' }];

describe('Rich Message layer rendering', () => {
  let dir: string;
  let checkout: string;
  let store: ChannelStore;
  let channel: ChannelRecord;
  let api: WorkspaceBridge;
  let service: TicketRouterService;
  let runtime: PiRuntimeService;
  let cache: QueryClient;
  let container: HTMLDivElement;
  let root: Root | undefined;
  let workspace: Workspace;
  let activeRuns: ChannelBotActivity[];

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    notifyManager.setScheduler(queueMicrotask);
    dir = await mkdtemp(join(tmpdir(), '.rich-msg-'));
    vi.stubEnv('WRENYARD_STATE_HOME', dir);

    checkout = join(dir, 'checkout');
    execFileSync('git', ['init', '-qb', 'main', checkout]);
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', 'chore: init'], { cwd: checkout });
    await mkdir(join(dir, 'projects', 'sample'), { recursive: true });
    await writeFile(join(dir, 'projects', 'sample', 'sample.fmproj'), JSON.stringify({
      name: 'sample',
      description: 'Rich message fixture',
      hosts: { [hostname()]: checkout },
      git: { remote: checkout, default_branch: 'main' },
    }));

    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
    runtime = new PiRuntimeService({ readConfig });
    store = new ChannelStore({ workspaceRoot: dir, stateRoot: dir });
    const bridge = new ChannelTicketBridge(dir, store, error => { throw error; });
    bridge.wakeOwner = async () => true;
    service = new TicketRouterService(dir, readConfig, await fixedBudget(), runtime, bridge);
    const rpc = new RpcRouter();
    activeRuns = [];
    registerProjectHandlers(rpc, { workspaceRoot: dir });
    registerTicketHandlers(rpc, service, runtime, readConfig);
    registerChannelHandlers(rpc, store, bridge, id => (id === channel?.id ? activeRuns : []));
    api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);

    await store.reconcileProjectChannels(['sample']);
    channel = (await store.getChannelByRootProject('sample'))!;
    workspace = { generation, channels: { data: { channels: [channel] } }, bots: { data: { bots: [] } }, tickets: {} } as unknown as Workspace;
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) await act(() => root!.unmount());
    root = undefined;
    closeSidePanel();
    container.remove();
    cache.clear();
    await service.stop();
    await runtime.shutdown();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    notifyManager.setScheduler(defaultScheduler);
    await rm(dir, { recursive: true, force: true });
  });

  async function mount(node: React.ReactNode, layout: ShellLayout = 'regular') {
    await act(async () => {
      root!.render(
        <QueryClientProvider client={cache}>
          <LayoutProvider value={layout}>{node}</LayoutProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
  }

  async function settle<T>(read: () => T, assert: (value: T) => void) {
    await act(async () => {
      await vi.waitFor(() => assert(read()));
    });
  }

  // e1 & ST-1: Markdown prose + multi-ticket inline badges + inline decision card rendered together and settled in place.
  it('e1: renders Markdown prose, multi-ticket inline badges with live status dots, and an inline decision card in one message and settles in place', async () => {
    const t1 = await api.ticket.create({ title: '升级消息工具与校验', project: 'sample', prefix: 'WY', status: 'todo' });
    const t2 = await api.ticket.create({ title: '升级 Web 端正文与卡片渲染', project: 'sample', prefix: 'WY', status: 'todo' });
    const t3 = await api.ticket.create({ title: '同步外部连接器降级渲染', project: 'sample', prefix: 'WY', status: 'todo' });
    await api.ticket.transition({ key: t2.key, to: 'in_progress' });
    await api.ticket.transition({ key: t3.key, to: 'in_progress' });
    await recordTestDelivery(dir, t3.key, []);

    const prose = [
      '已按架构拆分为以下 3 张执行单，请确认是否启动：',
      `- **${t1.key}** 升级消息工具与校验`,
      `- **${t2.key}** 升级 Web 端正文与卡片渲染`,
      `- **${t3.key}** 同步外部连接器降级渲染`,
      `说明：\`${t1.key}\` 在代码片段中不转徽章，${'WY-999'} 未入板保持纯文本。`,
    ].join('\n');

    await api.channel.message.post({
      channelId: channel.id,
      authorId: channel.ownerBotId,
      authorKind: 'bot',
      text: prose,
      cards: [{
        kind: 'decision',
        decisionId: 'split-confirm',
        ticketKey: t2.key,
        prompt: '确认按以上拆单方案开始推进？',
        summary: '确认后将依次启动这 3 张执行单。',
        options: [
          { id: 'start', label: '确认启动' },
          { id: 'revise', label: '调整方案' },
        ],
      }],
    });

    await mount(<>
      <ChannelConversation api={api.channel} ticketApi={api.ticket} generation={generation} channel={channel} members={roster} />
      <SidePanel api={api} workspace={workspace} />
    </>);

    await settle(
      () => container.querySelectorAll('a[data-ticket-link]').length,
      count => expect(count).toBe(3),
    );

    const row = container.querySelector<HTMLElement>('[data-message-id]')!;
    const body = row.querySelector<HTMLElement>('.channel-message-text')!;
    const card = row.querySelector<HTMLElement>('[data-card-kind="decision"]')!;
    expect(body).toBeTruthy();
    expect(card).toBeTruthy();
    // Prose and decision card appear in the same message row, with prose above the card.
    expect(body.textContent).toContain('已按架构拆分为以下 3 张执行单');
    expect(card.textContent).toContain('确认按以上拆单方案开始推进？');
    expect(card.textContent).not.toContain('已按架构拆分为以下 3 张执行单');

    // Multi-ticket inline badges carry live status dots matching each ticket's real status.
    const link1 = body.querySelector<HTMLAnchorElement>(`a[data-ticket-link="${t1.key}"]`)!;
    const link2 = body.querySelector<HTMLAnchorElement>(`a[data-ticket-link="${t2.key}"]`)!;
    const link3 = body.querySelector<HTMLAnchorElement>(`a[data-ticket-link="${t3.key}"]`)!;
    expect(link1.title).toBe('升级消息工具与校验');
    expect(link1.querySelector('[data-status-dot]')?.className).toContain('outline-muted-foreground');
    expect(link2.querySelector('[data-status-dot]')?.className).toContain('bg-success');
    expect(link3.querySelector('[data-status-dot] .lucide-check')).toBeTruthy();
    expect(body.querySelector('a[data-ticket-link="WY-999"]')).toBeNull();
    expect(body.querySelector('code')?.textContent).toBe(t1.key);
    expect(body.querySelector('code')?.closest('a')).toBeNull();

    // Clicking an inline ticket badge opens the ticket detail in the right Side Panel.
    await act(() => link2.click());
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', channelPanel: { view: 'ticket', card: { kind: 'ticket', ticketKey: t2.key } } });
    await settle(() => container.querySelector('[data-side-panel="ticket"]')?.textContent, text => expect(text).toContain('升级 Web 端正文与卡片渲染'));

    // Clicking an option settles the decision card in place while keeping the prose & inline ticket badges visible.
    const startButton = [...card.querySelectorAll('button')].find(button => button.textContent === '确认启动')!;
    await act(() => startButton.click());
    await settle(() => card.textContent, text => expect(text).toContain('已决定：确认启动'));
    expect(card.querySelectorAll('button')).toHaveLength(0);
    expect(card.querySelector('input')).toBeNull();
    expect(body.textContent).toContain('已按架构拆分为以下 3 张执行单');
    expect(body.querySelectorAll('a[data-ticket-link]')).toHaveLength(3);
  });

  // e2 & ST-1: minimal summary cards in chat feed (ticket, evidence with single thumbnail badge, diff) open right Side Panel views.
  it('e2: renders compact ticket, evidence (with single thumbnail badge) and diff cards and opens Ticket, Evidence Gallery and Ticket Diff in the Side Panel', async () => {
    const { key } = await api.ticket.create({
      title: '导出报表视图',
      description: '支持按月份导出报表并预览。',
      project: 'sample',
      prefix: 'WY',
      status: 'todo',
    });

    // Record a real commit on the ticket's branch so TicketDiffView loads a real patch.
    const todoId = '1234abcd';
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim();
    execFileSync('git', ['checkout', '-qb', `wrenyard/${todoId}`], { cwd: checkout });
    await writeFile(join(checkout, 'report.ts'), 'export const format = "csv";\n');
    execFileSync('git', ['add', 'report.ts'], { cwd: checkout });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '-qm', 'feat: add report format'], { cwd: checkout });
    const candidateSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim();
    execFileSync('git', ['checkout', '-q', 'main'], { cwd: checkout });

    const evidenceDir = join(dir, 'evidence', key);
    await mkdir(evidenceDir, { recursive: true });
    const shot1 = join(evidenceDir, 'shot-1.png');
    const shot2 = join(evidenceDir, 'shot-2.png');
    await writeFile(shot1, await renderTerminalPng(['Screen 1']));
    await writeFile(shot2, await renderTerminalPng(['Screen 2']));
    const verified = await Promise.all([shot1, shot2].map(async file => ({
      uri: `state://evidence/${key}/${file.split('/').at(-1)!}`,
      ...await verifyAcceptanceArtifact(file, evidenceDir),
    })));

    TicketBoard.run(dir, false, board => {
      board.claim(key, { todo_id: todoId, worktree_id: todoId, branch: `wrenyard/${todoId}` });
      board.handoff(key, candidateSha, verified);
    });

    const delivered = await api.ticket.get({ key });
    const [firstArtifact, secondArtifact] = delivered.meta!.acceptance_evidence;
    expect(baseSha).not.toBe(candidateSha);

    await api.channel.message.post({
      channelId: channel.id,
      authorId: channel.ownerBotId,
      authorKind: 'bot',
      text: `${key} 交付就绪，请查阅摘要卡。`,
      cards: [
        {
          kind: 'ticket',
          ticketKey: key,
          title: delivered.title,
          status: delivered.status,
          project: 'sample',
          specSummary: { passed: 1, total: 1 },
        },
        {
          kind: 'evidence',
          ticketKey: key,
          summary: '验收截图集',
          artifacts: [
            { uri: firstArtifact!.uri, mediaType: 'image' },
            { uri: secondArtifact!.uri, mediaType: 'image' },
          ],
        },
        {
          kind: 'diff',
          ticketKey: key,
          commitCount: 1,
          summary: 'feat: add report format',
          filesChanged: 1,
          additions: 1,
          deletions: 0,
        },
      ],
    });

    await mount(<>
      <ChannelConversation api={api.channel} ticketApi={api.ticket} generation={generation} channel={channel} members={roster} />
      <SidePanel api={api} workspace={workspace} />
    </>);

    const evidenceCard = () => container.querySelector<HTMLElement>('[data-card-kind="evidence"]')!;
    const ticketCard = () => container.querySelector<HTMLElement>('[data-card-kind="ticket"]')!;
    const diffCard = () => container.querySelector<HTMLElement>('[data-card-kind="diff"]')!;

    await settle(
      () => evidenceCard()?.querySelector('[data-card-thumbnail] img')?.getAttribute('src'),
      src => expect(src).toBe(`/api/evidence/${key}/${firstArtifact!.sha256}?w=320`),
    );

    // Chat stream stays minimal: no expanded gallery figures, no inline diff lines, and evidence card shows only 1 thumbnail + overflow badge.
    const timeline = container.querySelector('ol[aria-label="频道消息"]')!;
    expect(timeline.querySelector('figure, [data-ticket-diff], pre')).toBeNull();
    expect(evidenceCard().querySelectorAll('[data-card-thumbnail]')).toHaveLength(1);
    expect(evidenceCard().querySelectorAll('img')).toHaveLength(1);
    expect(evidenceCard().querySelector('[data-thumbnail-count="2"]')?.textContent).toBe('+1');
    expect(evidenceCard().textContent).toContain('2 个附件 · 点击查看画廊');
    expect(diffCard().textContent).toContain('1 次提交 · 1 个文件 · +1/-0');

    // 1) Click ticket card -> opens TicketWorkbench in Side Panel.
    await act(() => ticketCard().querySelector('button')!.click());
    expect(getSidePanelState().view).toBe('ticket');
    await settle(() => container.querySelector('[data-side-panel="ticket"]')?.textContent, text => {
      expect(text).toContain('导出报表视图');
      expect(text).toContain('支持按月份导出报表并预览。');
    });

    // 2) Click evidence card -> opens Evidence Gallery in Side Panel with both full-resolution artifacts.
    await act(() => evidenceCard().querySelector('button')!.click());
    expect(getSidePanelState().view).toBe('evidence');
    await settle(() => container.querySelectorAll('[data-side-panel="evidence"] figure').length, count => expect(count).toBe(2));
    const galleryImgs = [...container.querySelectorAll<HTMLImageElement>('[data-side-panel="evidence"] figure img')].map(img => img.getAttribute('src'));
    expect(galleryImgs).toEqual([
      `/api/evidence/${key}/${firstArtifact!.sha256}?w=1080`,
      `/api/evidence/${key}/${secondArtifact!.sha256}?w=1080`,
    ]);

    // 3) Click diff card -> opens TicketDiffView directly in Side Panel.
    await act(() => diffCard().querySelector('button')!.click());
    expect(getSidePanelState()).toMatchObject({ view: 'ticket-diff', channelPanel: { view: 'ticket-diff', ticketKey: key } });
    await settle(() => container.querySelector('[data-side-panel="ticket-diff"] [data-diff-file]')?.getAttribute('data-diff-file'), path => expect(path).toBe('report.ts'));
    expect(container.querySelector('[data-side-panel="ticket-diff"] header')?.textContent).toContain(`${key}/变更`);
    expect(container.querySelector('[data-side-panel="ticket-diff"]')?.textContent).toContain('export const format = "csv";');
  });

  // Boundary: historical diff-tbd cards remain compatible and open ticket-diff in Side Panel.
  it('compatibly renders historical diff-tbd cards as diff cards and routes them to ticket-diff', async () => {
    const legacyCard: LegacyDiffTbdCardPayload = {
      kind: 'diff-tbd',
      ticketKey: 'WY-77',
      commitCount: 3,
      summary: 'Historical diff card',
    };
    const opened: unknown[] = [];
    const message: ChannelMessage = {
      id: 'legacy-msg',
      channelId: channel.id,
      authorId: channel.ownerBotId,
      authorKind: 'bot',
      text: '历史变更摘要',
      cards: [legacyCard as unknown as RichCardPayload],
      createdAt: '2026-12-20T08:00:00Z',
    };

    await mount(<>
      <ChannelTimeline messages={[message]} members={roster} ticketsByKey={new Map()} onOpen={target => opened.push(target)} onAction={async () => {}} />
      <ul><ChannelMessageBody message={message} generation={generation} /></ul>
    </>);

    const card = container.querySelector<HTMLElement>('[data-card-kind="diff"]')!;
    expect(card).toBeTruthy();
    expect(card.textContent).toContain('Diff');
    expect(card.textContent).toContain('WY-77');
    expect(card.textContent).toContain('Historical diff card');
    expect(card.textContent).toContain('3 次提交');
    await act(() => card.querySelector('button')!.click());
    expect(opened).toEqual([{ view: 'ticket-diff', ticketKey: 'WY-77', card: { ...legacyCard, kind: 'diff' } }]);

    // Detached thread ChannelMessageBody also opens ticket-diff for legacy diff-tbd.
    const detachedButton = container.querySelector<HTMLButtonElement>('ul [data-message-id="legacy-msg"] button')!;
    expect(detachedButton.disabled).toBe(false);
    await act(() => detachedButton.click());
    expect(getSidePanelState()).toMatchObject({ view: 'ticket-diff', ticketKey: 'WY-77', generation });
  });

  // ST-1: project channel hides project Bot agent tool details; live-run card updates live state in place; ticket thread renders inline ticket badges.
  it('hides project Bot tool details in channel, refreshes live-run status in place, and links inline ticket badges inside ticket threads', async () => {
    activeRuns = [{
      botId: channel.ownerBotId,
      status: 'typing',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }];

    await mount(<ChannelConversation api={api.channel} ticketApi={api.ticket} generation={generation} channel={channel} members={roster} />);
    await settle(() => container.querySelector('[data-bot-activity]')?.textContent, text => expect(text).toContain('正在输入…'));
    const activityText = container.querySelector('[data-bot-activity]')!.textContent!;
    expect(activityText).toContain('#sample');
    expect(activityText).not.toMatch(/tool|read|正在查阅|正在思考|\d+\s*秒/);

    // Even legacy peer activity payloads containing tool phases render only "正在输入…" with no tool details.
    await mount(<ol><BotActivityRow run={{ botId: channel.ownerBotId, status: 'tool', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }} name="#sample" /></ol>);
    expect(container.querySelector('[data-bot-activity]')?.textContent).toContain('正在输入…');
    expect(container.querySelector('[data-bot-activity]')?.textContent).not.toMatch(/tool|正在查阅|正在思考|\d+\s*秒/);

    // Live-run card shows live pulsing dot while running and settles in place when updated to done.
    const runningCard: RichCardPayload = {
      kind: 'live-run',
      runId: 'run-1',
      ticketKey: 'WY-1',
      actor: 'worker',
      model: 'fixture/model',
      status: 'running',
      summary: 'Executing task',
      elapsedMs: 12_000,
    };
    await mount(<RichCard card={runningCard} channelId={channel.id} messageId="m1" cardIndex={0} onOpen={() => {}} onAction={async () => {}} />);
    expect(container.querySelector('[data-card-kind="live-run"] [data-status-dot]')?.getAttribute('data-live')).toBe('true');
    expect(container.querySelector('[data-card-kind="live-run"]')?.textContent).toContain('运行中');

    await mount(<RichCard card={{ ...runningCard, status: 'done', summary: 'Task finished', elapsedMs: 18_000 }} channelId={channel.id} messageId="m1" cardIndex={0} onOpen={() => {}} onAction={async () => {}} />);
    expect(container.querySelector('[data-card-kind="live-run"] [data-status-dot]')?.hasAttribute('data-live')).toBe(false);
    expect(container.querySelector('[data-card-kind="live-run"] .lucide-check')).toBeTruthy();

    // Ticket thread prose also resolves inline ticket badges and navigates to them in the Side Panel.
    const parentTicket = await api.ticket.create({ title: '父任务单据', project: 'sample', prefix: 'WY', status: 'todo' });
    const siblingTicket = await api.ticket.create({ title: '关联子单据', project: 'sample', prefix: 'WY', status: 'todo' });
    await api.ticket.transition({ key: siblingTicket.key, to: 'in_progress' });
    await api.ticket.comment({ key: parentTicket.key, body: `请同步参考 ${siblingTicket.key} 的实现。` });

    await mount(<>
      <TicketWorkbench api={api} generation={generation} ticketKey={parentTicket.key} />
      <SidePanel api={api} workspace={workspace} />
    </>);
    await settle(
      () => container.querySelector<HTMLAnchorElement>(`a[data-ticket-link="${siblingTicket.key}"]`),
      link => expect(link?.title).toBe('关联子单据'),
    );
    const badge = container.querySelector<HTMLAnchorElement>(`a[data-ticket-link="${siblingTicket.key}"]`)!;
    expect(badge.querySelector('[data-status-dot]')?.className).toContain('bg-success');
    await act(() => badge.click());
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: siblingTicket.key, generation });
  });
});
