// @vitest-environment happy-dom
// @vitest-environment-options {"url":"http://localhost/"}
// Source: 2026-12-03-wrenyard-v2-web-app-single-surface-and-feature-hierarchy.md, WAS_1a–WAS_1f.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, beforeEach, vi } from 'vitest';
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite';
import type { ChannelRecord } from '@wrenyard/protocol/channel';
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
} from '../../../tests/spec/_web-daemon';
import { createWorkspaceBridge, type WorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { useWorkspace } from '../src/renderer/app/useWorkspace';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { WorkspacePage } from '../src/renderer/app/WorkspacePage';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { closeSidePanel, useSidePanelState } from '../src/renderer/lib/side-panel';
import { registerColumnHeaderSlot, ColumnPageProvider } from '../src/renderer/lib/column-header';
import { BoardPage } from '../src/renderer/pages/board/BoardPage';
import { WorkQueue } from '../src/renderer/pages/board/WorkQueue';
import { groupWork } from '../src/renderer/pages/board/model';
import { ChannelConversation } from '../src/renderer/pages/channels/ChannelConversation';
import { ChannelDrawer } from '../src/renderer/pages/channels/ChannelDrawer';

const workList = 'ul[aria-label="排队中"]';
const intentTree = 'ul[aria-label="项目页面"]';
const scroller = '[data-page-scroller]';
const generation = 1;
const outline = /^(?:border|ring(?:-1)?|shadow(?:-.+)?)$/;
const scroll = /^overflow(?:-[xy])?-(?:auto|scroll)$/;

function classes(element: Element) {
  return Array.from(element.classList, token => token.split(':').at(-1)!);
}

function assertSingleSurface(root: Element, target: Element) {
  expect(root.matches('[data-page]')).toBe(true);
  expect(root.contains(target)).toBe(true);
  for (let element: Element | null = target; element; element = element.parentElement) {
    const tokens = classes(element);
    if (tokens.some(token => /^rounded(?:-[tblrse]{1,2})?-(?:lg|xl|2xl|3xl|\[.+\])$/.test(token))) {
      expect(tokens.some(token => outline.test(token))).toBe(false);
    }
    if (!element.matches(scroller)) {
      expect(tokens.some(token => scroll.test(token) || token.startsWith('max-h-'))).toBe(false);
    }
    if (element === root) break;
  }
}

let mount: (page: 'work' | 'projects', layout?: ShellLayout) => Promise<HTMLElement>;
let render: (content: ReactNode, layout?: ShellLayout) => Promise<HTMLElement>;
let storyKey: string;
let handoffs: string[];
let dir: string;
let rpc: RpcRouter;
let api: WorkspaceBridge;
let channel: ChannelRecord;

beforeEach(async ({ onTestFinished }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  dir = mkdtempSync(join(tmpdir(), '.surfaces-'));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  const cache = new QueryClient();
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: dir }, models: { planner: { model: 'fixture/planner' } } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig: config });
  const channels = new ChannelStore({ workspaceRoot: dir, stateRoot: dir });
  const channelBridge = new ChannelTicketBridge(dir, channels, error => { throw error; });
  handoffs = [];
  // Sync must not wake the owner.
  channelBridge.wakeOwner = async (_channel, message) => { handoffs.push(message.id); return true; };
  const service = new TicketRouterService(dir, config, await fixedBudget(), runtime, channelBridge);
  onTestFinished(async () => {
    await act(() => root.unmount());
    closeSidePanel();
    cache.clear();
    await service.stop();
    document.body.replaceChildren();
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  rpc = new RpcRouter();
  registerChannelHandlers(rpc, channels, channelBridge);
  registerTicketHandlers(rpc, service, runtime, config);
  await service.ticketSessions!.planners.pause();
  api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
  await channels.reconcileProjectChannels(['sample']);
  channel = (await channels.getChannelByRootProject('sample'))!;
  const epic = await api.ticket.create({ type: 'epic', title: 'Report export', project: 'sample' });
  const story = await api.ticket.create({ type: 'story', title: 'Export file formats', project: 'sample', parent: epic.key });
  storyKey = story.key;
  await api.ticket.create({ title: 'Export a CSV with an extended report title', project: 'sample', env: 'node-a', parent: story.key, labels: ['export'] });

  render = async (content, layout = 'regular') => {
    await act(() => root.render(<QueryClientProvider client={cache}><LayoutProvider value={layout}>{content}</LayoutProvider></QueryClientProvider>));
    return container;
  };
  mount = async (page, layout = 'regular') => {
    await render(<SurfacePage page={page} api={api} />, layout);
    await waitFor(() => expect(document.querySelector(page === 'projects' ? intentTree : workList)).toBeTruthy());
    return document.querySelector<HTMLElement>('[data-page]')!;
  };
});

function SurfacePage({ page, api }: { page: 'work' | 'projects'; api: WorkspaceBridge }) {
  const workspace = useWorkspace(false);
  const tickets = useQuery({ queryKey: ['workspace', generation, 'tickets'], queryFn: () => api.ticket.list() });
  if (page === 'work') return <WorkQueue work={groupWork(tickets.data ?? [])} tickets={tickets.data ?? []} generation={generation} api={api} />;
  return <ColumnPageProvider page={page}>
    <header ref={element => registerColumnHeaderSlot(page, 'actions', element)} />
    <WorkspacePage page={page} workspace={{ ...workspace, tickets }}>
      {tickets.data && <BoardPage tickets={tickets.data} generation={generation} api={api} />}
    </WorkspacePage>
  </ColumnPageProvider>;
}

const attentionList = 'ul[aria-label="需要关注"]';
const frame = /^(?:border(?:-[248]|-\[.+\])?|ring(?:-[1248]|-\[.+\])?|shadow(?:-(?!none$).+)?)$/;
const rounded = /^rounded(?:$|-)/;
const decision = { kind: 'decision', decisionId: 'export', prompt: 'Choose an export format',
  options: [{ id: 'csv', label: 'CSV' }, { id: 'json', label: 'JSON' }] } as const;

function assertNoFramedDescendants(parent: Element, composer?: Element | null, cards?: string) {
  const framed = [...parent.querySelectorAll('[class]')].filter(element => {
    if (element === composer || (cards && element.matches(cards))) return false;
    const tokens = [...element.classList].filter(token => !/^focus(?:-visible|-within)?:/.test(token)).map(token => token.split(':').at(-1)!);
    return tokens.some(token => rounded.test(token)) && tokens.some(token => frame.test(token));
  });
  expect(framed.map(element => element.outerHTML.slice(0, 220))).toEqual([]);
}

function assertCard(card: Element) {
  expect(card.getAttribute('data-surface')).toBe('card');
  expect(classes(card)).toContain('border');
  expect(classes(card).some(token => rounded.test(token))).toBe(true);
  expect(card.querySelector('[data-surface="card"]')).toBeNull();
  assertNoFramedDescendants(card);
}

function assertInset(inset: Element, tone = 'bg-surface-container-low') {
  expect(inset.getAttribute('data-surface')).toBe('inset');
  expect(classes(inset)).toContain(tone);
  expect(classes(inset).some(token => /^(?:border|ring|shadow)(?:$|-)/.test(token))).toBe(false);
}

function WorkSurface() {
  const panel = useSidePanelState();
  const tickets = useQuery({ queryKey: ['workspace', generation, 'tickets'], queryFn: () => api.ticket.list() });
  const rows = tickets.data ?? [];
  return <>
    <WorkQueue work={groupWork(rows)} tickets={rows} generation={generation} api={api} />
    <div id="work-canvas">{panel.view === 'ticket' && !panel.channelPanel && renderPanelContent(panel, api)}</div>
  </>;
}

function ChannelSurface() {
  const workspace = useWorkspace(false);
  const { channelPanel } = useSidePanelState();
  return <>
    <ChannelConversation api={api.channel} generation={generation} channel={channel} members={[]} ticketsByKey={new Map()} />
    {channelPanel && <aside><ChannelDrawer api={api} panel={channelPanel} workspace={{ ...workspace, generation }} /></aside>}
  </>;
}

function postAddress() {
  return { channelId: channel.id, authorKind: 'bot' as const, authorId: channel.ownerBotId };
}

async function postReviewCards() {
  const { key } = await api.ticket.create({ title: 'Review the export', project: 'sample', status: 'todo' });
  await api.ticket.transition({ key, to: 'blocked', reason: 'Choose the export format' });
  const preview = await renderTerminalPng(['Rows exported']);
  await api.channel.message.post({ ...postAddress(), cards: [
    { ...decision, ticketKey: key },
    { kind: 'evidence', ticketKey: key, summary: 'Export preview', artifacts: [{ uri: `data:image/png;base64,${preview.toString('base64')}`, mediaType: 'image' }] },
    { kind: 'diff-tbd', ticketKey: key, commitCount: 1, summary: 'Export changes' },
  ] });
  await rpc.invoke('ticket.proposal.create', { key: storyKey, actor: `bot:${channel.ownerBotId}`, summary: '只导出选中的列',
    impact: ['报告保留用户选中的列'], reason: '导出之后无需手动删列', changes: { title: '按选择导出报告' } });
}

async function waitFor(check: () => void) {
  await vi.waitFor(async () => {
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 1)));
    check();
  });
}

defineSpecSuite({ name: 'Web App single surface', requireItemIds: true, features: [feature('Single surface', [
  rule('WAS_1', 'Place work and intent rows on one scrolling surface', [
    example('WAS_1a', 'The desktop work queue uses one page scroller'),
    example('WAS_1b', 'A work row keeps its title, status and environment readable'),
    example('WAS_1c', 'Queue controls sit above the scrolling rows'),
    example('WAS_1d', 'An empty compact work queue shows an unframed empty state'),
    example('WAS_1e', 'The intent tree and sync notice use the page surface'),
    example('WAS_1f', 'Compact work and intent lists use the page surface without tables'),
  ]),
  // Source: 2026-12-03-wrenyard-v2-web-app-single-surface-and-feature-hierarchy.md, WAS_2a–WAS_2d.
  rule('WAS_2', 'Use a single surface for cards and ticket details', [
    example('WAS_2a', 'Standalone cards have one outline and embedded evidence is unframed'),
    example('WAS_2b', 'Technical detail sections omit dividers and blocked notices keep their semantic color'),
    example('WAS_2c', 'The first-screen decision and channel drawer summary use tonal inset surfaces'),
    example('WAS_2d', 'Regular and compact work queues open one decision in the canvas'),
  ]),
])] }, {
  // Work queue surface and header, three-column workbench spec §4.
  async verify_WAS_1a() {
    const page = await mount('work');
    assertSingleSurface(page, page.querySelector(workList)!);
    expect(page.querySelectorAll(scroller)).toHaveLength(1);
    expect(page.querySelector('table')).toBeNull();
  },
  async verify_WAS_1b() {
    const row = (await mount('work')).querySelector(`${workList} li`)!;
    expect(row.querySelector('[role="img"][aria-label="排队中"]')).not.toBeNull();
    expect(row.querySelector('[title="Export a CSV with an extended report title"]')?.classList).toContain('truncate');
    expect(row.textContent).toContain('node-a');
    expect(row.textContent).not.toContain('sample');
  },
  async verify_WAS_1c() {
    const page = await mount('work');
    const header = page.querySelector('header')!;
    expect(header.querySelector('[aria-label="筛选单据"]')).toBeNull();
    expect(header.querySelector('[aria-label="新建单据"]')).not.toBeNull();
    expect(header.nextElementSibling).toBe(page.querySelector(scroller));
  },
  async verify_WAS_1d() {
    const page = await render(<WorkQueue work={groupWork([])} tickets={[]} generation={generation} api={api} />, 'compact');
    expect(page.querySelector(workList)).toBeNull();
    const empty = page.querySelector(scroller)!.firstElementChild!;
    expect(empty.textContent).toBe('现在没有需要处理的任务');
    expect(classes(empty).some(token => outline.test(token) || token.startsWith('border-') || token.startsWith('rounded-'))).toBe(false);
  },
  async verify_WAS_1e() {
    const page = await mount('projects');
    assertSingleSurface(page, page.querySelector(intentTree)!);
    await act(() => document.querySelector<HTMLButtonElement>('header button[aria-label="全部展开"]')!.click());
    await act(() => page.querySelector<HTMLButtonElement>(`button[aria-label="同步 ${storyKey}"]`)!.click());
    expect(page.querySelector('[role="status"]')).toBeNull();
    await act(() => document.querySelector<HTMLButtonElement>('[role="dialog"] button[type="submit"]')!.click());
    await waitFor(() => expect(page.querySelector('[role="status"]')?.textContent).toContain(`规划员已开始同步 ${storyKey}`));
    const notice = page.querySelector('[role="status"]')!;
    expect(handoffs).toHaveLength(0);
    expect(notice.parentElement).toBe(page.querySelector(scroller));
    expect(classes(notice).some(token => outline.test(token))).toBe(false);
  },
  async verify_WAS_1f() {
    for (const [view, selector] of [['work', workList], ['projects', intentTree]] as const) {
      const page = await mount(view, 'compact');
      const list = page.querySelector(selector)!;
      assertSingleSurface(page, list);
      expect(list.closest(scroller)).toBe(page.querySelector(scroller));
      expect(page.querySelector('table')).toBeNull();
    }
  },
  async verify_WAS_2a() {
    await postReviewCards();
    const page = await render(<><WorkSurface /><ChannelSurface /></>);
    await waitFor(() => {
      expect(page.querySelectorAll(`${attentionList} > li`)).toHaveLength(2);
      expect(page.querySelectorAll('[data-card-kind]')).toHaveLength(4);
    });
    const ticketRow = [...page.querySelectorAll<HTMLButtonElement>(`${attentionList} li button`)].find(row => row.textContent?.includes('Review the export'))!;
    await act(() => ticketRow.click());
    await waitFor(() => expect(page.querySelector('#work-canvas [aria-label="决策请求"]')).not.toBeNull());
    const review = page.querySelector('#work-canvas [aria-label="决策请求"]')!;
    assertInset(review);
    assertInset(review.querySelector('figure')!);
    for (const card of page.querySelectorAll('[data-card-kind]')) assertCard(card);

    await act(() => page.querySelector<HTMLButtonElement>('[data-card-kind="evidence"] button')!.click());
    await waitFor(() => expect(page.querySelector('aside figure')).toBeTruthy());
    const figure = page.querySelector('aside figure')!;
    assertCard(figure);
    expect(figure.querySelector('img')?.getAttribute('alt')).toContain('Export preview');
  },
  async verify_WAS_2b() {
    const { key } = await api.ticket.create({ title: 'Export the report', project: 'sample', status: 'todo', spec_tests: [
      { id: 'FORMAT', feature: 'Export', rule: 'Format', example: 'Preserve columns', kind: 'example', status: 'pending', command: 'pnpm test -- format' },
      { id: 'TOTAL', feature: 'Export', rule: 'Total', example: 'Include the total', kind: 'example', status: 'pending', command: 'pnpm test -- total' },
    ] });
    const sha = 'ab'.repeat(20);
    const reason = 'Waiting for the column mapping';
    TicketBoard.run(dir, false, board => {
      board.claim(key, { todo_id: '0123abcd', worktree_id: 'sample-tree', branch: 'report' });
      board.addSession(key, { sessionId: 'export-session', kind: 'router-worker', model: 'reviewer', origin: { by: 'router' } }, 'router');
      board.handoff(key, sha);
      board.move(key, 'blocked', 'local', reason);
    });
    const page = await render(renderPanelContent({ view: 'ticket', generation, ticketKey: key }, api, null));
    await waitFor(() => expect(page.querySelector('[aria-label="Thread"] button[aria-label="编码实施 · 运行中"]')).toBeTruthy());
    const inspector = page.querySelector('article')!;
    const notice = inspector.querySelector(`[title="${reason}"]`)!;
    expect(notice.classList).toContain('text-destructive');
    expect(notice.textContent).toContain(reason);
    expect(notice.closest('[data-property="blocked"]')).toBeTruthy();
    const properties = inspector.querySelector('[aria-label="单据摘要"]')!;
    const badges = properties.querySelectorAll('[data-slot="badge"]');
    expect(badges).toHaveLength(4);
    for (const badge of badges) expect(badge.classList).toContain('border');
    expect(properties.querySelector('[data-property="status"]')?.classList).toContain('bg-destructive/10');
    expect(properties.querySelector('time')?.closest('[data-slot="badge"]')).toBeNull();
    expect(properties.textContent).not.toContain('wrenyard/sample-tree');
    expect(properties.querySelector('[data-property="delivery"]')?.getAttribute('title')).toContain('工作分支 report → main');
    expect(properties.textContent).not.toContain(sha);
    expect(inspector.textContent).not.toContain('技术细节');
    expect(inspector.querySelector('[aria-label="交付记录"]')).toBeNull();
    expect(inspector.querySelector('[aria-label="Thread"] button[aria-label="编码实施 · 运行中"]')?.getAttribute('title')).toContain('Worker · 运行中 · reviewer');
    // Source: three-column workbench spec §7.2.
    await act(() => inspector.querySelector<HTMLButtonElement>('[role="tab"][id$="-verification"]')!.click());
    expect(inspector.querySelector('section[aria-label="自动化测试"] h3')).toBeTruthy();
    const acceptance = inspector.querySelector('[aria-label="CI 命令"]')!;
    const tests = acceptance.querySelectorAll('details');
    expect(tests).toHaveLength(2);
    expect(tests[0].parentElement?.classList).not.toContain('divide-y');
    expect(tests[0].parentElement).toBe(tests[1].parentElement);
    await act(() => { tests[0].open = true; tests[0].dispatchEvent(new Event('toggle')); });
    expect(tests[0].textContent).not.toContain('Preserve columns');
    expect(tests[0].textContent).toContain('pnpm test -- format');
    assertNoFramedDescendants(inspector, inspector.querySelector('form[data-composer]'),
      '[aria-label="单据摘要"] [data-slot="badge"], [aria-label="Thread"] *, form[data-composer] *');
  },
  async verify_WAS_2c() {
    const { key } = await api.ticket.create({ title: 'Approve the export', status: 'todo' });
    await api.ticket.transition({ key, to: 'in_progress' });
    await api.ticket.transition({ key, to: 'in_review' });
    const { message } = await api.channel.card.post({ ...postAddress(), card: decision });
    const inspector = renderPanelContent({ view: 'ticket', generation, ticketKey: key }, api, null);
    const page = await render(<><div id="inspector">{inspector}</div><ChannelSurface /></>, 'compact');
    await waitFor(() => {
      expect(page.querySelector('#inspector [aria-label="单据决策"]')).toBeTruthy();
      expect(page.querySelector('[data-card-kind="decision"] a')).toBeTruthy();
    });
    const ticketDecision = page.querySelector('#inspector [aria-label="单据决策"]')!;
    assertInset(ticketDecision);
    assertNoFramedDescendants(ticketDecision);
    const overview = page.querySelector('#inspector [aria-label="单据详情分页"]')!;
    expect(ticketDecision.compareDocumentPosition(overview) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(page.querySelector('#inspector [data-surface="card"]')).toBeNull();

    await act(() => page.querySelector<HTMLAnchorElement>('[data-card-kind="decision"] a')!.click());
    const summary = page.querySelector('aside [data-surface]')!;
    assertInset(summary);
    expect(summary.textContent).toContain(decision.prompt);
    expect(page.querySelector('aside [data-surface="card"]')).toBeNull();
    assertNoFramedDescendants(page.querySelector('aside')!);

    // Another reviewer can resolve the decision while this conversation still shows its options.
    await act(() => api.channel.card.action({ channelId: channel.id, messageId: message.id, cardIndex: 0, action: 'resolve_decision', optionId: 'json' }));
    const inline = page.querySelector('[data-card-kind="decision"]')!;
    await act(() => inline.querySelector('button')!.click());
    await waitFor(() => expect(inline.querySelector('[role="alert"]')?.textContent).toContain('操作失败'));
    const error = inline.querySelector('[role="alert"]')!;
    assertInset(error, 'bg-surface-container-low');
    expect(error.classList).toContain('text-destructive');
  },
  async verify_WAS_2d() {
    const page = await render(<WorkSurface />);
    await waitFor(() => expect(page.querySelector(workList)).not.toBeNull());
    expect(page.querySelector(attentionList)).toBeNull();
    await postReviewCards();
    for (const layout of ['regular', 'compact'] as const) {
      await render(<WorkSurface key={layout} />, layout);
      await waitFor(() => expect(page.querySelectorAll(`${attentionList} > li`)).toHaveLength(2));
      const list = page.querySelector(attentionList)!;
      assertSingleSurface(page.querySelector('[data-page="work"]')!, list);
      for (const item of list.children) {
        expect(classes(item).some(token => frame.test(token))).toBe(false);
        expect(item.querySelectorAll('button')).toHaveLength(1);
        expect(item.querySelector('article')).toBeNull();
      }
      await act(() => list.querySelector('button')!.click());
      await waitFor(() => expect(page.querySelectorAll('#work-canvas [data-surface="inset"] article, #work-canvas article[data-surface="inset"]')).toHaveLength(1));
    }
  },
});
