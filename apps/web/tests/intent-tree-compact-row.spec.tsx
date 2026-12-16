// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Source: 2026-12-04-wrenyard-v2-mobile-intent-tree-layout-fix.md (MIT_1a–1f), the row layout decisions of
// 2026-12-10 in the Story lifecycle spec §3.2 (item 2.1), and 2026-12-12-wrenyard-v2-mobile-projects-tree-layout.md (MPT_2a–2g).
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
import { offlineOwnerLabel, offlineOwnerShortLabel } from '../src/renderer/lib/offline-owner';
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
  await ticket.lock({ key: long.key, locked: true });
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
  it('MIT_1a places a long title above its ordered metadata and independent actions', async () => {
    await mount();
    const { title, key } = tickets.long;
    const headline = titleButton(title)!;
    const meta = headline.nextElementSibling!;
    const keyLink = meta.firstElementChild!;
    const columns = meta.lastElementChild!;
    const progress = columns.querySelector('[role="progressbar"]');
    const lock = button(columns, `解锁 ${key}`);
    const sync = button(columns, `同步 ${key}`);
    // The title owns the first line and wraps there.
    expect(headline.classList).toContain('w-full');
    expect(headline.lastElementChild?.classList).toContain('break-words');
    expect(headline.textContent).toContain(title);
    expect(headline.textContent).not.toContain(key);
    expect(headline.querySelector('button')).toBeNull();
    // The key link starts the second line under the title text and opens the detail panel.
    expect(keyLink.textContent).toBe(key);
    expect(keyLink.getAttribute('aria-label')).toBe(`打开 ${key}`);
    expect([...keyLink.classList]).toEqual(expect.arrayContaining(['min-h-11', 'min-w-11', 'justify-start']));
    expect([...keyLink.classList]).not.toContain('ml-6');
    // The columns stay right-aligned in the order progress, Sync and lock.
    expect([...columns.classList]).toEqual(expect.arrayContaining(['ml-auto', 'shrink-0']));
    expect(progress?.getAttribute('aria-valuemax')).toBe('1');
    expect([progress?.parentElement, lock, sync].every(Boolean)).toBe(true);
    expect(Array.from(columns.children)).toEqual([progress?.parentElement, sync, lock]);
  });

  it('MIT_1b keeps the lock control in the last column for long and short titles and shows it without a hover', async () => {
    await mount();
    const { long, short } = tickets;
    for (const [story, action] of [[long, '解锁'], [short, '锁定']] as const) {
      const lock = button(row(story.title), `${action} ${story.key}`)!;
      const columns = metaRow(story.title).lastElementChild!;
      expect(lock.parentElement).toBe(columns);
      expect(lock.previousElementSibling).toBe(button(columns, `同步 ${story.key}`));
      expect(lock.nextElementSibling).toBeNull();
      expect(lock.className).not.toMatch(/opacity-0/);
      expect(lock.getAttribute('aria-pressed')).toBe(String(story === long));
    }
  });

  it('MIT_1c keeps the compact touch targets while reducing the space taken by controls', async () => {
    await mount();
    const { long, short, branch } = tickets;
    // Sync and lock are the same 44px square; the button itself is the whole touch target, with no overlap.
    const sync = button(row(long.title), `同步 ${long.key}`)!;
    const lock = button(row(long.title), `解锁 ${long.key}`)!;
    for (const control of [sync, lock]) {
      expect(control.className).not.toMatch(/(?:^|\s)border(?:-|\s|$)/);
      expect([...control.classList]).toEqual(expect.arrayContaining(['size-11']));
      expect(control.classList).not.toContain('before:-inset-2');
    }
    expect(sync.nextElementSibling).toBe(lock);
    const keyLink = metaRow(long.title).firstElementChild!;
    expect([...keyLink.classList]).toEqual(expect.arrayContaining(['min-h-11', 'min-w-11', 'justify-start']));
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

  it.each(['compact', 'regular'] as const)('MIT_1e shows the lock only on the Story in %s layout', async layout => {
    await mount(layout);
    const { epic, short } = tickets;
    for (const action of ['锁定', '解锁']) expect(button(row(epic.title), `${action} ${epic.key}`)).toBeNull();
    expect(button(row(short.title), `锁定 ${short.key}`)).toBeTruthy();
  });

  it('MIT_1f makes the regular row horizontal at the 42rem container breakpoint and keeps Sync an icon button', async () => {
    await mount('regular');
    const { title, key } = tickets.long;
    const headline = titleButton(title)!;
    const meta = headline.nextElementSibling!;
    expect([...headline.parentElement!.classList]).toEqual(expect.arrayContaining(['flex-wrap', '@2xl/main:flex-nowrap']));
    expect([...headline.classList]).toEqual(expect.arrayContaining(['w-full', '@2xl/main:w-auto']));
    expect([...headline.classList]).not.toContain('@2xl/main:flex-1');
    expect([...meta.classList]).toEqual(expect.arrayContaining(['flex-nowrap', 'pl-5.5', '@2xl/main:contents', '@2xl/main:pl-0']));
    expect([...meta.firstElementChild!.classList]).not.toContain('ml-6');
    // Sync is an icon button like lock: it shows no text, and a data attribute names its state.
    const sync = button(row(title), `同步 ${key}`)!;
    expect(sync.textContent).toBe('');
    expect(sync.getAttribute('data-sync-state')).toBe('idle');
    expect(sync.querySelector('svg')).toBeTruthy();
  });

  it('MPT_2a wraps all compact auxiliary items into one single non-wrapping sibling row after the title', async () => {
    const task = await api.ticket.create({ title: '后台执行任务', type: 'task', parent: tickets.short.key, project: 'demo' });
    TicketBoard.run(dir, false, board => {
      board.move(task.key, 'in_progress', 'local');
      board.addSession(task.key, { sessionId: 'worker-1', kind: 'router-worker', model: 'demo' }, 'local');
    });
    await mount('compact');
    // Plain row without status: [keyLink, columns].
    const plainHeadline = titleButton(tickets.long.title)!;
    expect(plainHeadline.parentElement!.children).toHaveLength(2);
    const plainMeta = plainHeadline.nextElementSibling!;
    expect(plainMeta.nextElementSibling).toBeNull();
    expect([...plainMeta.classList]).toEqual(expect.arrayContaining(['flex-nowrap', 'pl-5.5']));
    expect(plainMeta.children).toHaveLength(2);
    expect(plainMeta.children[0].textContent).toBe(tickets.long.key);
    expect([...plainMeta.children[1].classList]).toEqual(expect.arrayContaining(['ml-auto', 'shrink-0']));
    // Row with status: [keyLink, statusWrapper, columns].
    const activeHeadline = titleButton(tickets.short.title)!;
    expect(activeHeadline.parentElement!.children).toHaveLength(2);
    const activeMeta = activeHeadline.nextElementSibling!;
    expect([...activeMeta.classList]).toEqual(expect.arrayContaining(['flex-nowrap', 'pl-5.5']));
    expect(activeMeta.children).toHaveLength(3);
    expect(activeMeta.children[0].textContent).toBe(tickets.short.key);
    expect(activeMeta.children[1].querySelector('[data-working-agents]')).toBeTruthy();
    expect([...activeMeta.children[2].classList]).toEqual(expect.arrayContaining(['ml-auto', 'shrink-0']));
  });

  it('MPT_2b aligns compact key links to the start edge with 44px touch targets and no ml-6 or justify-center', async () => {
    await mount('compact');
    for (const story of [tickets.epic, tickets.long, tickets.short]) {
      const keyLink = metaRow(story.title).firstElementChild!;
      expect(keyLink.textContent).toBe(story.key);
      expect([...keyLink.classList]).toEqual(expect.arrayContaining(['min-h-11', 'min-w-11', 'justify-start']));
      expect([...keyLink.classList]).not.toContain('ml-6');
      expect([...keyLink.classList]).not.toContain('justify-center');
    }
  });

  it('MPT_2c renders compact offline status with WifiOff, short label, full aria-label, shrinkable wrapper and single running avatar', async () => {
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
    const stored = await api.ticket.get({ key: offlineTask.key });
    const owner = { device: 'peer-offline', updatedAt: stored.updated_at };
    const meta = metaRow(tickets.short.title);
    const badge = meta.querySelector<HTMLElement>('[data-device-offline]')!;
    expect(badge).toBeTruthy();
    expect(badge.querySelector('svg')).toBeTruthy();
    expect(badge.textContent).toBe(offlineOwnerShortLabel(owner, Date.now()));
    expect(badge.getAttribute('aria-label')).toBe(offlineOwnerLabel(owner, Date.now()));
    const wrapper = badge.parentElement!;
    expect([...wrapper.classList]).toEqual(expect.arrayContaining(['min-w-0', 'overflow-hidden']));
    // Running agents in compact mode keep 1 avatar + dot with no +n overflow badge and keep full aria-label.
    const running = metaRow(tickets.long.title).querySelector<HTMLElement>('[data-working-agents="4"]')!;
    expect(running).toBeTruthy();
    expect(running.getAttribute('aria-label')).toBe('4 个 Agent 正在工作');
    expect(running.querySelectorAll('[style*="mask-image"]')).toHaveLength(1);
    expect(running.textContent).toBe('');
    expect([...running.parentElement!.classList]).toEqual(expect.arrayContaining(['min-w-0', 'overflow-hidden']));
  });

  it('MPT_2d aligns compact root and nested rows and stops indenting at level 4', async () => {
    await mount('compact');
    const { epic, parent, long, deep, deeper } = tickets;
    expect([...row(epic.title).classList]).toEqual(expect.arrayContaining(['mx-2', 'px-2', 'pt-2', 'pb-0']));
    expect([...row(epic.title).classList]).not.toContain('py-1.5');
    for (const child of [parent, long, deep, deeper]) {
      expect([...row(child.title).classList]).toEqual(expect.arrayContaining(['ml-0', 'mr-2', 'pl-1', 'pr-2', 'pt-2', 'pb-0']));
      expect([...row(child.title).classList]).not.toContain('mx-2');
      expect([...row(child.title).classList]).not.toContain('px-2');
    }
    expect([...list(parent.title).classList]).toEqual(expect.arrayContaining(['ml-[27px]', 'border-l']));
    expect([...list(long.title).classList]).toEqual(expect.arrayContaining(['ml-[15px]', 'border-l']));
    expect([...list(deep.title).classList]).toEqual(expect.arrayContaining(['ml-[15px]', 'border-l']));
    expect([...list(deeper.title).classList]).not.toContain('ml-[15px]');
    expect([...list(deeper.title).classList]).not.toContain('ml-[27px]');
    expect([...list(deeper.title).classList]).not.toContain('border-l');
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

  it('MPT_2g renders the compact toolbar with pl-1.5 pr-4, right-aligned ghost Create button and Plus icon', async () => {
    await mount('compact');
    const toolsSlot = document.querySelector<HTMLElement>('[data-column-tools]')!;
    const toolbar = toolsSlot.parentElement!;
    expect([...toolbar.classList]).toEqual(expect.arrayContaining(['pl-1.5', 'pr-4']));
    expect([...toolbar.classList]).not.toContain('px-2');
    const filterRow = toolsSlot.firstElementChild!;
    expect([...filterRow.classList]).toContain('justify-between');
    const createButton = Array.from(toolsSlot.querySelectorAll('button')).find(el => el.textContent === '新建单据')!;
    expect(createButton).toBeTruthy();
    expect(createButton.getAttribute('data-variant')).toBe('ghost');
    expect([...createButton.classList]).toContain('min-h-11');
    expect(createButton.querySelector('svg')).toBeTruthy();
  });
});
