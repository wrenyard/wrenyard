// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Compact intent rows and regular metadata columns.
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
  registerTicketHandlers,
} from '../../../tests/spec/_web-daemon';
import { PageHeader, PageTitle } from '../src/renderer/components/page';
import { BoardPage } from '../src/renderer/pages/board/BoardPage';
import { setAllNodes } from '../src/renderer/pages/board/intent-tree-collapse';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { ColumnPageProvider } from '../src/renderer/lib/column-header';
import { transport, type NodeState } from '../src/renderer/lib/node-transport';
import { createWorkspaceBridge, type WorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';

const generation = 1;
let dir: string, service: TicketRouterService, cache: QueryClient, root: Root, api: WorkspaceBridge;
let tickets: Awaited<ReturnType<typeof seed>>;

function Board({ layout }: { layout: ShellLayout }) {
  const list = useQuery({ queryKey: ['workspace', generation, 'tickets'], queryFn: () => api.ticket.list() });
  return <LayoutProvider value={layout}>
    <ColumnPageProvider page="board">
      <PageHeader tools><PageTitle>项目</PageTitle></PageHeader>
      {list.data && <BoardPage tickets={list.data} generation={generation} api={api} />}
    </ColumnPageProvider>
  </LayoutProvider>;
}

async function seed() {
  const { ticket } = api;
  const project = 'demo';
  const epic = await ticket.create({ title: '报表导出', type: 'epic', project });
  const parent = await ticket.create({ title: '明细表', type: 'story', parent: epic.key, project });
  const long = await ticket.create({ title: '选择需要导出的明细列并保留原始列顺序和标题', type: 'story', parent: parent.key, project });
  const short = await ticket.create({ title: '汇总', type: 'story', parent: parent.key, project });
  const branch = await ticket.create({ title: '导出设置', type: 'story', parent: parent.key, project });
  const deep = await ticket.create({ title: '字段顺序', type: 'story', parent: branch.key, project });
  const deeper = await ticket.create({ title: '对齐选项', type: 'story', parent: deep.key, project });
  for (const story of [long, short]) {
    await ticket.create({ title: '导出样例', type: 'task', parent: story.key, project });
  }
  return { epic, parent, long, short, branch, deep, deeper };
}

const titleButton = (title: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('li > div button'))
  .find(el => el.lastElementChild?.textContent === title);
const row = (title: string) => titleButton(title)!.closest('li')!.firstElementChild!;
const metaRow = (title: string) => titleButton(title)!.nextElementSibling!;
const list = (title: string) => row(title).closest('ul')!;
const button = (scope: ParentNode, label: string) => scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

async function mount(layout: ShellLayout = 'compact') {
  await Promise.all([
    cache.fetchQuery({ queryKey: ['workspace', generation, 'tickets'], queryFn: () => api.ticket.list() }),
    cache.fetchQuery({ queryKey: ['workspace', generation, 'intent-tree', { includeArchived: false }],
      queryFn: () => api.ticket.tree({ includeArchived: false }) }),
  ]);
  await React.act(() => root.render(<QueryClientProvider client={cache}><Board layout={layout} /></QueryClientProvider>));
  expect(titleButton(tickets.deeper.title)).toBeTruthy();
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), '.intent-compact-'));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  vi.stubGlobal('localStorage', new Storage());
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setAllNodes(false);
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig: config });
  const channels = new ChannelStore({ workspaceRoot: dir, stateRoot: dir });
  const bridge = new ChannelTicketBridge(dir, channels, error => { throw error; });
  service = new TicketRouterService(dir, config, await fixedBudget(), runtime, bridge);
  const rpc = new RpcRouter();
  registerChannelHandlers(rpc, channels, bridge);
  registerTicketHandlers(rpc, service, runtime, config);
  api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
  cache = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  root = createRoot(document.body.appendChild(document.createElement('div')));
  tickets = await seed();
});

afterEach(async () => {
  await React.act(() => root.unmount());
  cache.clear();
  document.body.replaceChildren();
  await service.stop();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('Responsive intent tree rows', () => {
  it('keeps only the type icon, full-width title and rightmost progress ring beside the compact disclosure slot', async () => {
    await mount();
    for (const { title, key, type } of Object.values(tickets)) {
      const item = row(title);
      const headline = titleButton(title)!;
      expect([...item.classList]).toEqual(expect.arrayContaining(['h-11', 'flex-nowrap', 'items-center']));
      expect(item.children).toHaveLength(3);
      expect(item.children[1]).toBe(headline);
      expect(item.lastElementChild?.querySelector('[data-progress-ring]')).toBeTruthy();
      expect([...headline.classList]).toEqual(expect.arrayContaining(['h-full', 'flex-1', 'min-w-0', 'after:inset-0',
        type === 'epic' ? 'font-semibold' : 'font-normal']));
      expect(headline.children).toHaveLength(2);
      expect(headline.querySelector('svg')?.getAttribute('aria-label')).toBe(type === 'epic' ? '史诗' : '故事');
      expect(headline.lastElementChild?.classList).toContain('truncate');
      expect(headline.lastElementChild?.textContent).toBe(title);
      expect(item.textContent).not.toContain(key);
      expect(item.querySelector('[role="progressbar"], [data-sync-state], [aria-label^="锁定"], [aria-label^="状态 "]')).toBeNull();
    }
  });

  it('keeps the 44px compact toggle and aligns leaf icons with branches', async () => {
    await mount();
    const { short, branch } = tickets;
    const toggle = button(row(branch.title), `折叠 ${branch.key}`)!;
    expect([...toggle.classList]).toEqual(expect.arrayContaining(['size-11', '-mx-2.5']));
    const placeholder = row(short.title).firstElementChild!;
    expect(placeholder.getAttribute('aria-hidden')).toBe('true');
    expect(placeholder.classList).toContain('w-6');
    expect(placeholder.classList).not.toContain('min-w-11');
  });

  it('MIT_1d retains the tree guides with 16px indentation for the first three compact levels', async () => {
    await mount();
    const { parent, long, deep, deeper } = tickets;
    expect([...list(parent.title).classList]).toEqual(expect.arrayContaining(['border-l', 'ml-[27px]', 'pl-0']));
    for (const story of [long, deep]) {
      const classes = list(story.title).classList;
      expect([...classes]).toEqual(expect.arrayContaining(['border-l', 'ml-[15px]', 'pl-0']));
      expect([...classes]).not.toContain('ml-3');
      expect([...classes]).not.toContain('pl-1');
    }
    const fourthLevel = list(deeper.title);
    expect(fourthLevel.parentElement?.firstElementChild).toBe(row(deep.title));
    expect([...fourthLevel.classList]).not.toContain('ml-[15px]');
    expect([...fourthLevel.classList]).not.toContain('ml-[27px]');
    expect([...fourthLevel.classList]).not.toContain('border-l');
  });

  it('MIT_1f makes the regular row horizontal at the 42rem container breakpoint with hover start button and rightmost progress ring', async () => {
    await mount('regular');
    const { title, key } = tickets.long;
    const headline = titleButton(title)!;
    const meta = headline.nextElementSibling!;
    expect([...headline.parentElement!.classList]).toEqual(expect.arrayContaining(['flex-wrap', '@2xl/main:flex-nowrap']));
    expect([...headline.classList]).toEqual(expect.arrayContaining(['w-full', '@2xl/main:w-auto']));
    expect([...headline.classList]).not.toContain('@2xl/main:flex-1');
    expect([...meta.classList]).toEqual(expect.arrayContaining(['flex-nowrap', 'pl-7', '@2xl/main:contents', '@2xl/main:pl-0']));
    expect([...meta.firstElementChild!.classList]).not.toContain('ml-6');
    expect(button(row(title), `状态 ${key}：未启动`)).toBeNull();
    expect(button(row(title), `在 ${key} 下新建子单`)).toBeNull();
    expect(button(row(title), `开工 ${key}`)).toBeTruthy();
    expect(button(row(tickets.epic.title), `开工 ${tickets.epic.key}`)).toBeNull();
    expect(row(title).lastElementChild?.querySelector('[data-progress-ring]')).toBeTruthy();
  });

  it('keeps the offline notice off regular rows and omits agent icons and horizontal bars in both layouts', async () => {
    const offlineTask = await api.ticket.create({ title: '离线设备任务', type: 'task', parent: tickets.short.key, project: 'demo', env: 'peer-offline' });
    const busyTask = await api.ticket.create({ title: '多路并行任务', type: 'task', parent: tickets.long.key, project: 'demo', env: 'local-host' });
    TicketBoard.run(dir, false, board => {
      board.move(offlineTask.key, 'in_progress', 'local');
      board.addSession(offlineTask.key, { sessionId: 'worker-offline', kind: 'router-worker', model: 'demo' }, 'local');
      board.move(busyTask.key, 'in_progress', 'local');
      for (const id of ['w1', 'w2', 'w3', 'w4']) {
        board.addSession(busyTask.key, { sessionId: id, kind: 'router-worker', model: 'demo' }, 'local');
      }
    });
    const nodes: NodeState[] = [
      { id: 'local', name: 'local-host', route: 'local', online: true },
      { id: 'peer', name: 'peer-offline', route: 'tunnel', online: false },
    ];
    vi.spyOn(transport, 'settled').mockReturnValue(true);
    vi.spyOn(transport, 'nodes').mockReturnValue(nodes);
    await mount('compact');
    expect(document.querySelector('[data-device-offline], [data-working-agents], [data-slot="hover-card-trigger"]')).toBeNull();
    const media = window.matchMedia.bind(window);
    vi.stubGlobal('matchMedia', (query: string) => query === '(hover: none)' ? { matches: true } : media(query));
    await mount('regular');
    expect(row(tickets.long.title).querySelector('[role="progressbar"]')).toBeNull();
    expect(row(tickets.long.title).querySelector('[data-progress-ring]')).toBeTruthy();
    expect(document.querySelector('[data-slot="hover-card-trigger"]')).toBeNull();
    expect(metaRow(tickets.short.title).querySelector('[data-device-offline]')).toBeNull();
    expect(metaRow(tickets.long.title).querySelector('[data-working-agents]')).toBeNull();
  });

  it('MPT_2e aligns the compact project group chevron with row chevrons using size-11 and -mx-2.5', async () => {
    await mount('compact');
    const groupHeader = button(document, '折叠 demo 项目')!;
    const chevronBox = groupHeader.firstElementChild!;
    expect([...chevronBox.classList]).toEqual(expect.arrayContaining(['size-11', '-mx-2.5']));
    expect([...chevronBox.classList]).not.toContain('min-w-11');
  });

  it('MPT_2f keeps the regular auxiliary row invisible at the wide breakpoint via @2xl/main:contents', async () => {
    await mount('regular');
    const meta = metaRow(tickets.long.title);
    expect([...meta.classList]).toEqual(expect.arrayContaining(['@2xl/main:contents', '@2xl/main:pl-0']));
  });

  it('MPT_2g keeps only archive and collapse controls in the compact project toolbar', async () => {
    await mount('compact');
    const toolsSlot = document.querySelector<HTMLElement>('[data-column-tools]')!;
    const toolbar = toolsSlot.parentElement!;
    expect([...toolbar.classList]).toEqual(expect.arrayContaining(['pl-1.5', 'pr-4']));
    expect([...toolbar.classList]).not.toContain('px-2');
    expect(Array.from(toolsSlot.querySelectorAll('button'), el => el.getAttribute('aria-label'))).toEqual(['显示全部', '全部收起']);
  });

  it.each(['compact', 'regular'] as const)('aligns project group, depth-0 Epic, and no-Epic icon slots and title columns in %s layout', async layout => {
    await api.ticket.create({ title: '独立故事', type: 'story', project: 'demo' });
    await mount(layout);

    const groupButton = button(document, '折叠 demo 项目')!;
    const projectIcon = groupButton.querySelector<HTMLElement>('[data-project-icon]')!;
    const projectIconGroup = projectIcon.parentElement!;
    const epicButton = titleButton(tickets.epic.title)!;
    const epicIconSlot = epicButton.querySelector<HTMLElement>('[data-icon-slot]')!;
    const noEpicRow = button(document, '折叠 demo 未分类')!.closest('li')!.firstElementChild as HTMLElement;
    const noEpicIconSlot = noEpicRow.querySelector<HTMLElement>('[data-icon-slot]')!;
    const noEpicIconContainer = noEpicIconSlot.parentElement!;

    // All three use a unified 20px centered icon slot (size-5) and gap-2 between icon and title.
    for (const slot of [projectIcon, epicIconSlot, noEpicIconSlot]) {
      expect([...slot.classList]).toEqual(expect.arrayContaining(['inline-flex', 'size-5', 'shrink-0', 'items-center', 'justify-center']));
    }
    for (const container of [projectIconGroup, epicButton, noEpicIconContainer]) {
      expect([...container.classList]).toContain('gap-2');
      expect([...container.classList]).not.toContain('gap-1.5');
    }

    // Starting left offsets and chevron-to-icon spacing match across all three rows.
    const epicRow = row(tickets.epic.title) as HTMLElement;
    if (layout === 'compact') {
      expect([...groupButton.classList]).toEqual(expect.arrayContaining(['pl-4', 'gap-2.5']));
      expect([...epicRow.classList]).toEqual(expect.arrayContaining(['pl-4', 'gap-2.5']));
      expect([...noEpicRow.classList]).toEqual(expect.arrayContaining(['pl-4', 'gap-2.5']));
    } else {
      expect([...groupButton.classList]).toEqual(expect.arrayContaining(['pl-4', 'gap-2']));
      expect([...epicRow.classList]).toEqual(expect.arrayContaining(['ml-2', 'pl-2', 'gap-2']));
      expect([...noEpicRow.classList]).toEqual(expect.arrayContaining(['ml-2', 'pl-2', 'gap-2']));
    }
  });

  it.each(['compact', 'regular'] as const)('matches no-Epic count typography and tone with project group counts in %s layout', async layout => {
    await api.ticket.create({ title: '独立故事 1', type: 'story', project: 'demo' });
    await api.ticket.create({ title: '独立故事 2', type: 'story', project: 'demo' });
    await mount(layout);

    const groupButton = button(document, '折叠 demo 项目')!;
    const projectCount = groupButton.lastElementChild as HTMLElement;
    const noEpicRow = button(document, '折叠 demo 未分类')!.closest('li')!.firstElementChild as HTMLElement;
    const noEpicButton = layout === 'compact'
      ? noEpicRow.querySelectorAll<HTMLButtonElement>('button')[1]!
      : button(document, '折叠 demo 未分类')!;
    const noEpicCount = noEpicButton.lastElementChild as HTMLElement;

    expect([...groupButton.classList]).toContain('text-xs');
    expect([...projectCount.classList]).toEqual(expect.arrayContaining(['shrink-0', 'font-normal', 'tabular-nums', 'text-muted-foreground/70']));
    expect(noEpicCount.textContent).toBe('2');
    expect([...noEpicCount.classList]).toEqual(expect.arrayContaining(['shrink-0', 'text-xs', 'font-normal', 'tabular-nums', 'text-muted-foreground/70']));
  });

  it.each(['compact', 'regular'] as const)('keeps sticky project headers clear of the right-edge overlay scrollbar lane in %s layout', async layout => {
    await mount(layout);
    const rootList = document.querySelector<HTMLUListElement>('ul[aria-label="项目页面"]')!;
    const header = rootList.querySelector<HTMLElement>('[data-project-header]')!;
    const epicRow = row(tickets.epic.title) as HTMLElement;

    expect([...rootList.classList]).toContain('pr-3.5');
    expect([...header.classList]).toEqual(expect.arrayContaining(['sticky', 'top-0', 'z-[1]', 'bg-surface-canvas']));
    expect([...header.classList]).not.toContain('z-10');
    expect([...epicRow.classList]).toContain('isolate');
  });
});
