// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Project page progress ring visual states, hover start action and top bar layout.
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
} from '../../../tests/spec/_web-daemon';
import { createWorkspaceBridge, type WorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { PageHeader, PageTitle } from '../src/renderer/components/page';
import { TooltipProvider } from '../src/renderer/components/ui/tooltip';
import { ColumnPageProvider } from '../src/renderer/lib/column-header';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { closeSidePanel, getSidePanelState } from '../src/renderer/lib/side-panel';
import { BoardPage } from '../src/renderer/pages/board/BoardPage';
import { CreateTicketHost } from '../src/renderer/pages/board/CreateTicketButton';
import { IntentProgressRing, resolveProgressRing } from '../src/renderer/pages/board/IntentProgressRing';
import { setAllNodes } from '../src/renderer/pages/board/intent-tree-collapse';

const generation = 1;
let dir: string, service: TicketRouterService, cache: QueryClient, root: Root, api: WorkspaceBridge;

function ProjectPageShell({ layout = 'regular' }: { layout?: ShellLayout }) {
  const tickets = useQuery({ queryKey: ['workspace', generation, 'tickets'], queryFn: () => api.ticket.list() });
  return <TooltipProvider>
    <LayoutProvider value={layout}>
      <ColumnPageProvider page="projects">
        <PageHeader tools><PageTitle>项目</PageTitle></PageHeader>
        <main>{tickets.data && <BoardPage tickets={tickets.data} generation={generation} api={api} />}</main>
      </ColumnPageProvider>
    </LayoutProvider>
  </TooltipProvider>;
}

beforeEach(async () => {
  setAllNodes(false);
  dir = mkdtempSync(join(tmpdir(), '.progress-ring-'));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  vi.stubGlobal('localStorage', new Storage());
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: dir }, models: { planner: { model: 'fixture/planner' } } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig: config });
  const channels = new ChannelStore({ workspaceRoot: dir, stateRoot: dir });
  const bridge = new ChannelTicketBridge(dir, channels, error => { throw error; });
  service = new TicketRouterService(dir, config, await fixedBudget(), runtime, bridge);
  const rpc = new RpcRouter();
  registerChannelHandlers(rpc, channels, bridge);
  registerProjectHandlers(rpc, { workspaceRoot: dir });
  registerTicketHandlers(rpc, service, runtime, config);
  await service.ticketSessions!.planners.pause();
  api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  root = createRoot(document.body.appendChild(document.createElement('div')));
});

afterEach(async () => {
  closeSidePanel();
  await React.act(() => root.unmount());
  cache.clear();
  document.body.replaceChildren();
  await service.stop();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function wait(check: () => void) {
  await vi.waitFor(async () => {
    await React.act(() => new Promise<void>(resolve => setTimeout(resolve, 1)));
    check();
  }, { timeout: 2000 });
}

const rowByTitle = (title: string) => Array.from(document.querySelectorAll<HTMLElement>('[data-intent-row]'))
  .find(el => el.querySelector('button.text-left')?.textContent?.endsWith(title));

describe('IntentProgressRing state encoding', () => {
  it('maps every planning lifecycle state to its distinct ring state and tooltip summary', () => {
    expect(resolveProgressRing({ status: 'backlog' })).toEqual({ state: 'backlog', label: '未启动', ratio: 0 });
    expect(resolveProgressRing({ status: 'in_progress', syncing: true, progress: { completed: 0, total: 0 } }))
      .toEqual({ state: 'planning', label: '规划中', ratio: 0 });
    expect(resolveProgressRing({ status: 'in_progress', progress: { completed: 2, total: 4 }, ac: { passed: 1, total: 4 } }))
      .toEqual({ state: 'in_progress', label: '进行中 · 子单 2/4 · AC 1/4', ratio: 0.5 });
    expect(resolveProgressRing({ status: 'in_progress', progress: { completed: 1, total: 3 }, ac: { passed: 0, total: 2 } }, true))
      .toEqual({ state: 'blocked', label: '进行中（有受阻） · 子单 1/3 · AC 0/2', ratio: 1 / 3 });
    expect(resolveProgressRing({ status: 'in_progress', progress: { completed: 4, total: 4 }, ac: { passed: 3, total: 4 } }))
      .toEqual({ state: 'awaiting_ac', label: '待验收 · 子单 4/4 · AC 3/4', ratio: 1 });
    expect(resolveProgressRing({ status: 'done', progress: { completed: 4, total: 4 }, ac: { passed: 4, total: 4 } }))
      .toEqual({ state: 'done', label: '已完成 · AC 全部通过', ratio: 1 });
    expect(resolveProgressRing({ status: 'cancelled', cancelled_reason: '不再需要' }))
      .toEqual({ state: 'cancelled', label: '已取消 · 不再需要', ratio: 0 });
  });

  it('renders distinct 16x16 SVG primitives for each ring state', async () => {
    const cases = [
      { name: 'backlog', node: { status: 'backlog' as const }, hasBlocked: false },
      { name: 'planning', node: { status: 'in_progress' as const, syncing: true, progress: { completed: 0, total: 0 } }, hasBlocked: false },
      { name: 'in_progress', node: { status: 'in_progress' as const, progress: { completed: 2, total: 4 } }, hasBlocked: false },
      { name: 'blocked', node: { status: 'in_progress' as const, progress: { completed: 1, total: 4 } }, hasBlocked: true },
      { name: 'awaiting_ac', node: { status: 'in_progress' as const, progress: { completed: 4, total: 4 }, ac: { passed: 2, total: 4 } }, hasBlocked: false },
      { name: 'done', node: { status: 'done' as const, progress: { completed: 4, total: 4 }, ac: { passed: 4, total: 4 } }, hasBlocked: false },
      { name: 'cancelled', node: { status: 'cancelled' as const }, hasBlocked: false },
    ];
    await React.act(() => root.render(<TooltipProvider><LayoutProvider value="regular">
      <div>{cases.map(item => <div key={item.name} data-case={item.name}>
        <IntentProgressRing node={item.node} hasBlocked={item.hasBlocked} />
      </div>)}</div>
    </LayoutProvider></TooltipProvider>));

    const svgOf = (name: string) => document.querySelector(`[data-case="${name}"] svg`)!;
    expect(svgOf('backlog').querySelector('circle')?.getAttribute('stroke-dasharray')).toBeTruthy();
    expect(svgOf('planning').querySelectorAll('circle')[1]?.className).toContain('animate-');
    expect(svgOf('in_progress').querySelectorAll('circle')[1]?.getAttribute('stroke-dashoffset')).toBeTruthy();
    expect(svgOf('blocked').getAttribute('class')).toContain('text-warning');
    expect(svgOf('awaiting_ac').querySelectorAll('circle')).toHaveLength(2);
    expect(svgOf('awaiting_ac').querySelectorAll('circle')[1]?.getAttribute('class')).toContain('animate-pulse');
    expect(svgOf('done').querySelector('path')).toBeTruthy();
    expect(svgOf('cancelled').querySelector('line')).toBeTruthy();
  });
});

describe('Project page header and hover start action', () => {
  it('renders left title + count subtitle, right three equal-width single buttons, and starts backlog stories via hover action', async () => {
    const epic = await api.ticket.create({ title: '核心体验升级', type: 'epic', project: 'demo' });
    const backlogStory = await api.ticket.create({
      title: '未启动故事', type: 'story', parent: epic.key, project: 'demo',
      story_fields: {
        user_value: '验证一键开工',
        acceptance_criteria: [{ given: '页面就绪', when: '点击开工', then: '进入进行中' }],
      },
    });
    const inProgressStory = await api.ticket.create({
      title: '推进中故事', type: 'story', parent: epic.key, project: 'demo',
      story_fields: {
        user_value: '展示进度弧',
        acceptance_criteria: [
          { given: '任务 1 完成', when: '检查 AC', then: 'AC 1 通过' },
          { given: '任务 2 完成', when: '检查 AC', then: 'AC 2 通过' },
        ],
      },
    });
    const firstAc = (await api.ticket.get({ key: inProgressStory.key })).story_fields!.acceptance_criteria[0]!.id;
    const doneTask = await api.ticket.create({ title: '完成子单', type: 'task', parent: inProgressStory.key, project: 'demo', story_ac_ids: [firstAc] });
    await api.ticket.create({ title: '待办子单', type: 'task', parent: inProgressStory.key, project: 'demo' });
    TicketBoard.run(dir, false, board => {
      board.move(inProgressStory.key, 'in_progress', 'local');
      board.move(doneTask.key, 'in_progress', 'local');
      board.completeDelivery(doneTask.key, { actor: 'local' }, { commit: null, candidate: null, released: true, evidence: [] });
      board.markAc(inProgressStory.key, firstAc, 'passed', 'Checked', 'bot:demo-bot');
    }, undefined, id => id === 'demo-bot');

    await React.act(() => root.render(<QueryClientProvider client={cache}>
      <CreateTicketHost api={api} generation={generation} workspaceScope={dir}>
        <ProjectPageShell />
      </CreateTicketHost>
    </QueryClientProvider>));
    await wait(() => expect(rowByTitle(backlogStory.title)).toBeTruthy());

    // Header: left has only title + count subtitle, right has 3 equal-width buttons.
    const header = document.querySelector('[data-column-header]')!;
    const left = header.querySelector('header')!;
    expect(left.querySelector('h1')?.textContent).toBe('项目');
    expect(left.querySelector('[data-project-count]')?.textContent).toBe('3 张单据');
    expect(left.querySelector('button')).toBeNull();
    const toolbar = header.querySelector('[data-project-toolbar]')!;
    expect([...toolbar.classList]).toEqual(expect.arrayContaining(['grid', 'grid-cols-3']));
    const buttons = Array.from(toolbar.querySelectorAll('button'));
    expect(buttons.map(btn => btn.getAttribute('aria-label'))).toEqual(['显示全部', '全部收起', '新建单据']);
    for (const btn of buttons) expect(btn.classList).toContain('w-full');

    // Progress ring states & absence of bars/dropdowns.
    const progressRow = rowByTitle(inProgressStory.title)!;
    expect(progressRow.querySelector('[data-start-button]')).toBeNull();
    expect(progressRow.querySelector('[role="progressbar"], [aria-label^="状态 "]')).toBeNull();
    const progressRing = progressRow.querySelector('[data-progress-ring]')!;
    expect(progressRing.getAttribute('data-ring-state')).toBe('in_progress');
    expect(progressRing.getAttribute('aria-label')).toBe('进行中 · 子单 1/2 · AC 1/2');

    // Backlog row has hover start button directly after key; clicking transitions to in_progress and triggers planner.
    const backlogRow = rowByTitle(backlogStory.title)!;
    const startButton = backlogRow.querySelector<HTMLButtonElement>('[data-start-button]')!;
    expect(startButton.textContent).toContain('开工');
    expect(backlogRow.querySelector(`button[aria-label="打开 ${backlogStory.key}"]`)?.nextElementSibling).toBe(startButton);
    await React.act(() => startButton.click());
    await wait(() => expect(rowByTitle(backlogStory.title)?.querySelector('[data-start-button]')).toBeNull());
    const started = await api.ticket.get({ key: backlogStory.key });
    expect(started.status).toBe('in_progress');
    expect(started.sessions?.some(session => session.kind === 'planner')).toBe(true);
    expect(rowByTitle(backlogStory.title)?.querySelector('[data-progress-ring]')?.getAttribute('data-ring-state')).toBe('planning');
  });

  it('does not render a hover start button on backlog Epics', async () => {
    const backlogEpic = await api.ticket.create({ title: '待规划史诗', type: 'epic', project: 'demo' });
    const backlogStory = await api.ticket.create({ title: '待开工故事', type: 'story', parent: backlogEpic.key, project: 'demo' });

    await React.act(() => root.render(<QueryClientProvider client={cache}>
      <CreateTicketHost api={api} generation={generation} workspaceScope={dir}>
        <ProjectPageShell />
      </CreateTicketHost>
    </QueryClientProvider>));
    await wait(() => expect(rowByTitle(backlogStory.title)).toBeTruthy());

    const epicRow = rowByTitle(backlogEpic.title)!;
    expect(epicRow.querySelector('[data-progress-ring]')?.getAttribute('data-ring-state')).toBe('backlog');
    expect(epicRow.querySelector('[data-start-button]')).toBeNull();
    expect(epicRow.querySelector(`button[aria-label="开工 ${backlogEpic.key}"]`)).toBeNull();

    const storyRow = rowByTitle(backlogStory.title)!;
    expect(storyRow.querySelector('[data-progress-ring]')?.getAttribute('data-ring-state')).toBe('backlog');
    expect(storyRow.querySelector(`button[aria-label="开工 ${backlogStory.key}"]`)).toBeTruthy();
  });
});

describe('IntentProgressRing touch popover and desktop hover', () => {
  async function seedProgressStories() {
    const epic = await api.ticket.create({ title: '移动端体验', type: 'epic', project: 'demo' });
    const activeStory = await api.ticket.create({
      title: '触屏进度提示', type: 'story', parent: epic.key, project: 'demo',
      story_fields: {
        user_value: '在触屏上查看进度详情',
        acceptance_criteria: [
          { given: '列表已渲染', when: '点击进度环', then: '弹出浮层' },
          { given: '浮层已打开', when: '点击空白处', then: '浮层关闭' },
        ],
      },
    });
    const doneStory = await api.ticket.create({
      title: '已完成故事', type: 'story', parent: epic.key, project: 'demo',
      story_fields: {
        user_value: '查看已完成提示',
        acceptance_criteria: [{ given: '任务完成', when: '检查状态', then: '显示已完成' }],
      },
    });
    const firstAc = (await api.ticket.get({ key: activeStory.key })).story_fields!.acceptance_criteria[0]!.id;
    const doneAc = (await api.ticket.get({ key: doneStory.key })).story_fields!.acceptance_criteria[0]!.id;
    const doneTask = await api.ticket.create({ title: '已完成子任务', type: 'task', parent: activeStory.key, project: 'demo', story_ac_ids: [firstAc] });
    const pendingTask = await api.ticket.create({ title: '待推进子任务', type: 'task', parent: activeStory.key, project: 'demo' });
    const doneStoryTask = await api.ticket.create({ title: '收尾任务', type: 'task', parent: doneStory.key, project: 'demo', story_ac_ids: [doneAc] });
    TicketBoard.run(dir, false, board => {
      board.move(activeStory.key, 'in_progress', 'local');
      board.move(doneTask.key, 'in_progress', 'local');
      board.completeDelivery(doneTask.key, { actor: 'local' }, { commit: null, candidate: null, released: true, evidence: [] });
      board.markAc(activeStory.key, firstAc, 'passed', 'Checked', 'bot:demo-bot');
      board.move(doneStory.key, 'in_progress', 'local');
      board.move(doneStoryTask.key, 'in_progress', 'local');
      board.completeDelivery(doneStoryTask.key, { actor: 'local' }, { commit: null, candidate: null, released: true, evidence: [] });
      board.markAc(doneStory.key, doneAc, 'passed', 'Checked', 'bot:demo-bot');
      board.move(doneStory.key, 'done', 'local');
    }, undefined, id => id === 'demo-bot');
    return { epic, activeStory, doneStory, doneTask, pendingTask };
  }

  function clickOutside(target: Element = document.querySelector('h1') ?? document.body) {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      target.dispatchEvent(new PointerEvent(type, { pointerType: 'touch', bubbles: true, cancelable: true, composed: true }));
    }
  }

  it('opens and closes popover on compact rows without opening ticket details', async () => {
    const { activeStory, doneStory, pendingTask } = await seedProgressStories();

    await React.act(() => root.render(<QueryClientProvider client={cache}>
      <CreateTicketHost api={api} generation={generation} workspaceScope={dir}>
        <ProjectPageShell layout="compact" />
      </CreateTicketHost>
    </QueryClientProvider>));
    await wait(() => expect(rowByTitle(activeStory.title)).toBeTruthy());

    const activeRow = rowByTitle(activeStory.title)!;
    const ring = activeRow.querySelector<HTMLButtonElement>('button[data-progress-ring]')!;
    expect(ring).toBeTruthy();
    expect(ring.getAttribute('data-slot')).toBe('popover-trigger');
    expect([...ring.classList]).toEqual(expect.arrayContaining(['relative', 'z-1', '-mx-2.5', 'size-11']));
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();

    // Tap ring -> opens popover with label and sub-task preview, without opening row detail.
    await React.act(() => ring.click());
    await wait(() => {
      const popover = document.querySelector('[data-slot="popover-content"]');
      expect(popover).toBeTruthy();
      expect(popover?.textContent).toContain('进行中 · 子单 1/2 · AC 1/2');
      expect(popover?.textContent).toContain(pendingTask.title);
    });
    expect(getSidePanelState().stack).toHaveLength(0);

    // Tap ring again -> closes popover, still without opening row detail.
    await React.act(() => ring.click());
    await wait(() => expect(document.querySelector('[data-slot="popover-content"]')).toBeNull());
    expect(getSidePanelState().stack).toHaveLength(0);

    // Reopen then tap blank area -> closes popover.
    await React.act(() => ring.click());
    await wait(() => expect(document.querySelector('[data-slot="popover-content"]')).toBeTruthy());
    await React.act(() => clickOutside());
    await wait(() => expect(document.querySelector('[data-slot="popover-content"]')).toBeNull());
    expect(getSidePanelState().stack).toHaveLength(0);

    // Toggle "显示全部" to verify a completed row ring shows concise label without sub-task preview.
    const showAll = document.querySelector<HTMLButtonElement>('button[aria-label="显示全部"]')!;
    await React.act(() => showAll.click());
    await wait(() => expect(rowByTitle(doneStory.title)).toBeTruthy());
    const doneRing = rowByTitle(doneStory.title)!.querySelector<HTMLButtonElement>('button[data-progress-ring]')!;
    await React.act(() => doneRing.click());
    await wait(() => {
      const popover = document.querySelector('[data-slot="popover-content"]');
      expect(popover?.textContent).toBe('已完成 · AC 全部通过');
    });
    expect(getSidePanelState().stack).toHaveLength(0);
    await React.act(() => doneRing.click());
    await wait(() => expect(document.querySelector('[data-slot="popover-content"]')).toBeNull());

    // Tapping a preview sub-task opens that ticket and closes the popover.
    await React.act(() => ring.click());
    await wait(() => expect(document.querySelector('[data-slot="popover-content"]')).toBeTruthy());
    const previewButton = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button'))
      .find(btn => btn.textContent?.includes(pendingTask.title))!;
    expect(previewButton).toBeTruthy();
    await React.act(() => previewButton.click());
    await wait(() => expect(document.querySelector('[data-slot="popover-content"]')).toBeNull());
    expect(getSidePanelState().stack[0]?.target).toMatchObject({ view: 'ticket', ticketKey: pendingTask.key });
  });

  it('uses click popover on regular layout when pointer is coarse', async () => {
    const media = window.matchMedia.bind(window);
    vi.stubGlobal('matchMedia', (query: string) => query === '(pointer: coarse)' ? { matches: true } : media(query));
    const { activeStory, pendingTask } = await seedProgressStories();

    await React.act(() => root.render(<QueryClientProvider client={cache}>
      <CreateTicketHost api={api} generation={generation} workspaceScope={dir}>
        <ProjectPageShell layout="regular" />
      </CreateTicketHost>
    </QueryClientProvider>));
    await wait(() => expect(rowByTitle(activeStory.title)).toBeTruthy());

    const activeRow = rowByTitle(activeStory.title)!;
    const ring = activeRow.querySelector<HTMLButtonElement>('button[data-progress-ring]')!;
    expect(ring).toBeTruthy();
    expect(ring.getAttribute('data-slot')).toBe('popover-trigger');
    expect([...ring.classList]).toEqual(expect.arrayContaining(['relative', 'z-1', '-m-1', 'size-9']));
    expect(activeRow.querySelector('[data-slot="hover-card-trigger"]')).toBeNull();

    await React.act(() => ring.click());
    await wait(() => {
      const popover = document.querySelector('[data-slot="popover-content"]');
      expect(popover?.textContent).toContain('进行中 · 子单 1/2 · AC 1/2');
      expect(popover?.textContent).toContain(pendingTask.title);
    });
    expect(getSidePanelState().stack).toHaveLength(0);

    await React.act(() => clickOutside());
    await wait(() => expect(document.querySelector('[data-slot="popover-content"]')).toBeNull());
  });

  it('preserves desktop hover Tooltip and HoverCard triggers in regular mouse layout', async () => {
    const { activeStory, doneStory, pendingTask } = await seedProgressStories();

    await React.act(() => root.render(<QueryClientProvider client={cache}>
      <CreateTicketHost api={api} generation={generation} workspaceScope={dir}>
        <ProjectPageShell layout="regular" />
      </CreateTicketHost>
    </QueryClientProvider>));
    await wait(() => expect(rowByTitle(activeStory.title)).toBeTruthy());

    const activeRing = rowByTitle(activeStory.title)!.querySelector<HTMLElement>('[data-progress-ring]')!;
    expect(activeRing.tagName).toBe('SPAN');
    expect(activeRing.getAttribute('role')).toBe('img');
    expect(activeRing.getAttribute('data-slot')).toBe('hover-card-trigger');
    expect(activeRing.classList).toContain('size-7');
    expect(document.querySelector('[data-slot="popover-trigger"][data-progress-ring]')).toBeNull();

    await React.act(() => {
      activeRing.dispatchEvent(new MouseEvent('mouseenter'));
    });
    await wait(() => {
      const card = document.querySelector('[data-slot="hover-card-content"]');
      expect(card?.textContent).toContain('进行中 · 子单 1/2 · AC 1/2');
      expect(card?.textContent).toContain(pendingTask.title);
    });

    const showAll = document.querySelector<HTMLButtonElement>('button[aria-label="显示全部"]')!;
    await React.act(() => showAll.click());
    await wait(() => expect(rowByTitle(doneStory.title)).toBeTruthy());

    const doneRing = rowByTitle(doneStory.title)!.querySelector<HTMLElement>('[data-progress-ring]')!;
    expect(doneRing.tagName).toBe('SPAN');
    expect(doneRing.getAttribute('role')).toBe('img');
    expect(doneRing.getAttribute('data-slot')).toBe('tooltip-trigger');
    expect(doneRing.classList).toContain('size-7');

    await React.act(() => {
      for (const type of ['pointerover', 'mouseenter', 'mousemove']) {
        doneRing.dispatchEvent(new MouseEvent(type, { bubbles: type !== 'mouseenter' }));
      }
    });
    await wait(() => {
      const tooltip = document.querySelector('[data-slot="tooltip-content"]');
      expect(tooltip?.textContent).toContain('已完成 · AC 全部通过');
    });
  });
});
