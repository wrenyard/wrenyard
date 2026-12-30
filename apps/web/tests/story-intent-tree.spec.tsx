// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Source: Story planning lifecycle spec §§2.3, 3.2–3.3.
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PiRuntimeService, RpcRouter, TicketBoard, TicketRouterService, fixedBudget,
  normalizeWrenyardServiceConfig, registerTicketHandlers,
} from '../../../tests/spec/_web-daemon';
import { ConfirmHost } from '../src/renderer/components/confirm-host';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { closeSidePanel, useSidePanelState } from '../src/renderer/lib/side-panel';
import { registerColumnHeaderSlot, ColumnPageProvider } from '../src/renderer/lib/column-header';
import { BoardPage } from '../src/renderer/pages/board/BoardPage';
import { setAllNodes } from '../src/renderer/pages/board/intent-tree-collapse';
import { createWorkspaceBridge, type WorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';

const generation = 1;
let dir: string, service: TicketRouterService, cache: QueryClient, root: Root, api: WorkspaceBridge;
type Ticket = WorkspaceResult<'ticket.get'>;

function Views({ layout, projectJump }: { layout: ShellLayout; projectJump?: { storyKey: string; archived: boolean } }) {
  const tickets = useQuery({ queryKey: ['workspace', generation, 'tickets'], queryFn: () => api.ticket.list() });
  const target = useSidePanelState();
  return <LayoutProvider value={layout}>
    <header ref={element => registerColumnHeaderSlot('projects', 'actions', element)} />
    <ColumnPageProvider page="projects"><main>{tickets.data && <BoardPage tickets={tickets.data} generation={generation} api={api} projectJump={projectJump} />}</main></ColumnPageProvider>
    <ConfirmHost />
    <aside>{target.view === 'ticket' && renderPanelContent(target, api, null)}</aside>
  </LayoutProvider>;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), '.story-lifecycle-'));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  vi.stubGlobal('localStorage', new Storage());
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setAllNodes(false);
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig: config });
  service = new TicketRouterService(dir, config, await fixedBudget(), runtime);
  const rpc = new RpcRouter();
  registerTicketHandlers(rpc, service, runtime, config);
  api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  root = createRoot(document.body.appendChild(document.createElement('div')));
});

afterEach(async () => {
  await React.act(() => root.unmount());
  cache.clear();
  closeSidePanel();
  document.body.replaceChildren();
  await service.stop();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const button = (scope: ParentNode, label: string) => Array.from(scope.querySelectorAll('button'))
  .find(element => (element.getAttribute('aria-label') ?? element.textContent?.trim()) === label);
const main = () => document.querySelector('main')!;
const panel = () => document.querySelector('aside')!;
const titleButton = (ticket: Ticket) => Array.from(main().querySelectorAll<HTMLButtonElement>('li > div button.text-left'))
  .find(element => element.lastElementChild?.textContent === ticket.title);
const row = (ticket: Ticket) => titleButton(ticket)?.closest('li')?.firstElementChild;
const popup = (label: string) => document.querySelector<HTMLElement>(`[data-slot="popover-content"][data-open][aria-label="${label}"]`);
const status = (scope: ParentNode, ticket: Ticket, label: string) => button(scope, `状态 ${ticket.key}：${label}`)!;
const click = (element: HTMLElement) => React.act(() => element.click());
const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => React.act(() => {
  const proto = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
});

async function wait(check: () => void) {
  await vi.waitFor(async () => { await React.act(() => new Promise<void>(done => setTimeout(done, 1))); check(); });
}

async function mount(layout: ShellLayout = 'regular', projectJump?: { storyKey: string; archived: boolean }) {
  await React.act(() => root.render(<QueryClientProvider client={cache}><Views layout={layout} projectJump={projectJump} /></QueryClientProvider>));
  await wait(() => expect(main().querySelector('[aria-label="项目页面"]')).toBeTruthy());
}

async function openDetail(ticket: Ticket) {
  await click(button(main(), `打开 ${ticket.key}`)!);
  await wait(() => expect(panel().querySelector('h3')?.textContent).toBe(ticket.title));
}

/** Full bars stay green after closure. Neither the tree nor the detail page renders inline "待确认关闭" text. */
function expectProgress(scope: ParentNode, completed: number, total: number, awaitingClose = false) {
  const bar = scope.querySelector('[role="progressbar"]')!;
  expect(bar.getAttribute('aria-valuemin')).toBe('0');
  expect(bar.getAttribute('aria-valuemax')).toBe(String(total));
  expect(bar.getAttribute('aria-valuenow')).toBe(String(completed));
  expect(bar.parentElement?.textContent).toContain(`${completed}/${total}`);
  const text = `执行单已完成 ${completed}/${total}${awaitingClose ? ' · 可在详情页确认关闭' : ''}`;
  expect(bar.getAttribute('aria-label')).toBe('执行单进度');
  expect(bar.getAttribute('aria-valuetext')).toBe(text);
  if (!bar.closest('ul[aria-label="项目页面"]')) {
    expect(bar.parentElement?.title).toBe(text);
    const badge = bar.closest('[data-property="progress"]')!;
    expect(badge.getAttribute('data-slot')).toBe('badge');
    expect(badge.classList).toContain('border');
  }
  expect([...bar.firstElementChild!.classList]).toContain(total > 0 && completed === total ? 'bg-success' : 'bg-foreground');
  expect(bar.closest('li')?.textContent ?? bar.parentElement?.textContent ?? '').not.toContain('待确认关闭');
}

/** The trailing progress ring column at the right edge of a row. */
const ringColumn = (ticket: Ticket) => row(ticket)!.querySelector<HTMLElement>('[data-intent-ring-column]')!;
const ringOf = (ticket: Ticket) => row(ticket)!.querySelector<HTMLElement>('[data-progress-ring]')!;

async function action(scope: ParentNode, ticket: Ticket, label: string, command: string) {
  await click(status(scope, ticket, label));
  await wait(() => expect(button(popup('流转状态')!, command)).toBeTruthy());
  await click(button(popup('流转状态')!, command)!);
}

function finishWork(ticket: Ticket) {
  TicketBoard.run(dir, false, board => {
    board.move(ticket.key, 'in_progress', 'local');
    board.completeDelivery(ticket.key, { actor: 'local' }, { commit: null, candidate: null, released: true, evidence: [] });
  });
}

describe('Story and Epic planning lifecycle', () => {
  // Source: Story lifecycle spec §3.2 item 3. Details show progress only when the total is positive.
  it.each(['story', 'epic'] as const)('hides the detail progress row for an empty %s', async type => {
    const ticket = await api.ticket.create({ title: 'Empty plan', type });
    await mount();
    await openDetail(ticket);
    expect(panel().querySelector('[aria-label="单据摘要"]')).toBeTruthy();
    expect(button(panel().querySelector('[aria-label="相关单据"]')!, `在 ${ticket.key} 下新建子单`)).toBeTruthy();
    expect(panel().querySelector('[role="progressbar"]')).toBeNull();
    for (const text of ['完成进度', '0/0', '执行单已完成', '待确认关闭']) {
      expect(panel().textContent).not.toContain(text);
    }
  });

  it('shows the same execution progress on an Epic before and after closing its Story', async () => {
    const { ticket } = api;
    const epic = await ticket.create({ title: 'Reporting plan', type: 'epic' });
    const story = await ticket.create({ title: 'Excel export', type: 'story', parent: epic.key });
    const done = await ticket.create({ title: 'CSV export', type: 'story', parent: epic.key });
    const dropped = await ticket.create({ title: 'PDF export', type: 'story', parent: epic.key });
    const ready = await ticket.create({ title: 'Write headers', type: 'task', parent: story.key });
    const formatting = await ticket.create({ title: 'Format cells', type: 'task', parent: story.key });
    const pending = await ticket.create({ title: 'Validate output', type: 'bug', parent: story.key });
    await ticket.transition({ key: done.key, to: 'done' });
    await ticket.transition({ key: dropped.key, to: 'cancelled', reason: 'No PDF use case' });
    finishWork(ready);
    finishWork(formatting);
    await mount();
    expect(row(done)).toBeUndefined();
    expect(row(dropped)).toBeUndefined();
    expect(row(story)!.querySelector('[role="progressbar"]')).toBeNull();
    expect(row(epic)!.querySelector('[role="progressbar"]')).toBeNull();
    expect(ringOf(story).getAttribute('data-ring-state')).toBe('in_progress');
    expect(ringOf(story).getAttribute('aria-label')).toBe('进行中 · 子单 2/3');
    expect(ringOf(epic).getAttribute('data-ring-state')).toBe('in_progress');
    expect(ringOf(epic).getAttribute('aria-label')).toBe('进行中 · 子单 2/3');
    await openDetail(story);
    expectProgress(panel(), 2, 3);
    await action(panel(), story, '进行中', '标记完成');
    await wait(() => expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('1 个未完结的子单'));
    await click(button(document.querySelector('[role="alertdialog"]')!, '取消')!);
    await wait(() => expect(popup('流转状态')).toBeNull());
    expect((await ticket.get({ key: pending.key })).status).toBe('todo');
    expect(status(panel(), story, '进行中')).toBeTruthy();
    finishWork(pending);
    // Wait for both mounted projections to pick up the externally completed task.
    await React.act(() => cache.invalidateQueries({ queryKey: ['workspace', generation] }));
    await wait(() => expectProgress(panel(), 3, 3, true));
    expect(ringOf(story).getAttribute('data-ring-state')).toBe('awaiting_ac');
    expect(ringOf(story).getAttribute('aria-label')).toBe('待验收 · 子单 3/3');
    expect(ringOf(epic).getAttribute('data-ring-state')).toBe('awaiting_ac');
    expect(ringOf(epic).getAttribute('aria-label')).toBe('待验收 · 子单 3/3');
    await action(panel(), story, '进行中', '标记完成');
    await wait(() => expect(row(story)).toBeUndefined());
    expect(panel().querySelector('[data-property="status"]')?.textContent).toContain('已完成')
    expect(button(panel(), `状态 ${story.key}：已完成`)).toBeUndefined()
  });

  it('confirms all open descendants from the detail panel and refreshes the selected Story', async () => {
    const { ticket } = api;
    const epic = await ticket.create({ title: 'Reports', type: 'epic' });
    const story = await ticket.create({ title: 'Export', type: 'story', parent: epic.key });
    const task = await ticket.create({ title: 'Headers', type: 'task', parent: story.key });
    finishWork(task);
    await mount();
    await openDetail(epic);
    await action(panel(), epic, '进行中', '标记完成');
    await wait(() => expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('1 个未完结的子单'));
    await click(button(document.querySelector('[role="alertdialog"]')!, '一并完成')!);
    await wait(() => expect(row(epic)).toBeUndefined());
    await wait(() => expect(panel().querySelector('[data-property="status"]')?.textContent).toContain('已完成'));
    expectProgress(panel(), 1, 1);
    expect((await ticket.get({ key: story.key })).status).toBe('done');
    expect((await ticket.get({ key: task.key })).status).toBe('done');
  });

  it('groups visible independent Stories under the project no-Epic row', async () => {
    const epic = await api.ticket.create({ title: 'Epic E', type: 'epic', project: 'alpha' });
    await api.ticket.create({ title: 'Epic child', type: 'story', parent: epic.key, project: 'alpha' });
    const s1 = await api.ticket.create({ title: 'S1', type: 'story', project: 'alpha' });
    const s2 = await api.ticket.create({ title: 'S2', type: 'story', project: 'alpha' });
    await mount();
    await wait(() => expect(row(s1)).toBeTruthy());

    const projectList = main().querySelector<HTMLElement>('[aria-label="alpha 项目意图"]')!;
    const noEpic = button(projectList, '折叠 alpha 未分类')!;
    expect([...projectList.children].map(item => item.firstElementChild)).toEqual([
      row(epic), noEpic.parentElement,
    ]);
    expect(noEpic.getAttribute('aria-expanded')).toBe('true');
    expect(noEpic.textContent).toContain('2');
    expect([...noEpic.lastElementChild!.classList]).toEqual(expect.arrayContaining(['shrink-0', 'text-xs', 'font-normal', 'tabular-nums', 'text-muted-foreground/70']));
    expect(noEpic.classList).toContain('font-semibold');
    expect(noEpic.querySelector('svg.lucide-inbox')).toBeTruthy();
    expect(noEpic.querySelector('span.truncate')?.classList).toContain('text-sm');
    expect(noEpic.closest('[data-intent-row]')).toBeNull();
    expect(noEpic.parentElement?.textContent).not.toContain(s1.key);
    expect(noEpic.parentElement?.querySelector('[aria-label^="状态 "]')).toBeNull();
    const independent = main().querySelector<HTMLElement>('[aria-label="alpha 未分类"]')!;
    expect(independent.classList).toContain('border-l');
    expect(independent.querySelectorAll('[data-intent-row]')).toHaveLength(2);
    for (const story of [s1, s2]) {
      expect(ringOf(story).getAttribute('data-ring-state')).toBe('backlog');
      expect(button(independent, `开工 ${story.key}`)).toBeTruthy();
    }
  });

  it('hides the no-Epic row until an archived independent Story is included', async () => {
    await api.ticket.create({ title: 'Epic E', type: 'epic', project: 'alpha' });
    const archived = await api.ticket.create({ title: 'Archived S', type: 'story', project: 'alpha' });
    await api.ticket.transition({ key: archived.key, to: 'done' });
    await mount();
    await wait(() => expect(row(archived)).toBeUndefined());
    expect(main().textContent).not.toContain('未分类');

    await click(button(document, '显示全部')!);
    await wait(() => expect(button(main(), '折叠 alpha 未分类')).toBeTruthy());
    expect(button(main(), '折叠 alpha 未分类')?.textContent).toContain('1');
    expect(row(archived)).toBeTruthy();
  });

  it('persists the no-Epic collapse choice across remounts', async () => {
    const story = await api.ticket.create({ title: 'S1', type: 'story', project: 'alpha' });
    await mount();
    await wait(() => expect(row(story)).toBeTruthy());
    await click(button(main(), '折叠 alpha 未分类')!);
    expect(row(story)).toBeUndefined();
    expect(JSON.parse(localStorage.getItem('wrenyard.intent-tree-collapse:default')!)).toMatchObject({
      overrides: { 'no-epic:alpha': true },
    });

    await React.act(() => root.render(null));
    await mount();
    await wait(() => expect(button(main(), '展开 alpha 未分类')).toBeTruthy());
    expect(row(story)).toBeUndefined();
  });

  it('expands and highlights an independent Story reached by project jump', async () => {
    const s1 = await api.ticket.create({ title: 'S1', type: 'story', project: 'alpha' });
    const s2 = await api.ticket.create({ title: 'S2', type: 'story', project: 'alpha' });
    await mount();
    await wait(() => expect(row(s1)).toBeTruthy());
    await click(button(main(), '折叠 alpha 未分类')!);
    expect(row(s2)).toBeUndefined();

    await React.act(() => root.render(null));
    await mount('regular', { storyKey: s2.key, archived: false });
    await wait(() => expect(row(s2)?.getAttribute('data-highlighted')).toBe('true'));
    expect(button(main(), '折叠 alpha 未分类')?.getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps nested Stories under an independent Story', async () => {
    const s1 = await api.ticket.create({ title: 'S1', type: 'story', project: 'alpha' });
    const child = await api.ticket.create({ title: 'Historical child', type: 'story', project: 'alpha', parent: s1.key });
    await mount();
    await wait(() => expect(row(child)).toBeTruthy());
    const nestedList = row(child)!.closest('ul')!;
    expect(nestedList.classList).toContain('border-l');
    expect(nestedList.parentElement?.firstElementChild).toBe(row(s1));
    expect(button(main(), '折叠 alpha 未分类')?.textContent).toContain('1');
  });
  it('requires a cancellation reason and reopens from the detail page', async () => {
    const story = await api.ticket.create({ title: 'Optional export', type: 'story' });
    await mount();
    expect(button(document, '显示全部')?.getAttribute('aria-pressed')).toBe('false');
    // A Story row shows no horizontal bar, no status dropdown, and keeps the hover start button and rightmost ring.
    expect(row(story)!.querySelector('[role="progressbar"]')).toBeNull();
    expect(row(story)!.textContent).not.toContain('0/0');
    expect(button(row(story)!, `状态 ${story.key}：未启动`)).toBeUndefined();
    expect(button(row(story)!, `在 ${story.key} 下新建子单`)).toBeUndefined();
    expect(button(row(story)!, `开工 ${story.key}`)).toBeTruthy();
    expect(ringOf(story).getAttribute('data-ring-state')).toBe('backlog');
    await openDetail(story);
    expect(panel().querySelector('[data-property="status"]')?.textContent).not.toMatch(/未同步|已同步/);
    await action(panel(), story, '未启动', '开始进行');
    await wait(() => expect(status(panel(), story, '进行中')).toBeTruthy());
    await action(panel(), story, '进行中', '取消…');
    const menu = popup('流转状态')!;
    const confirm = button(menu, '确认取消')!;
    expect(confirm.disabled).toBe(true);
    await type(menu.querySelector('textarea')!, '   ');
    expect(confirm.disabled).toBe(true);
    await type(menu.querySelector('textarea')!, '  超出本期范围  ');
    expect(confirm.disabled).toBe(false);
    await click(confirm);
    await wait(() => expect(row(story)).toBeUndefined());
    expect(panel().querySelector('[data-property="cancelled"]')?.textContent).toBe('超出本期范围');
    await click(button(document, '显示全部')!);
    await wait(() => expect(row(story)?.textContent).toContain('超出本期范围'));
    // Cancelled rows show only the cancelled progress ring in the rightmost column and no start button.
    expect(panel().querySelector('[data-property="status"]')?.textContent).toContain('已取消')
    expect(button(panel(), `状态 ${story.key}：已取消`)).toBeUndefined()
    expect(ringColumn(story).children).toHaveLength(1);
    expect(ringOf(story).getAttribute('data-ring-state')).toBe('cancelled');
    expect(button(row(story)!, `开工 ${story.key}`)).toBeUndefined();
    expect(button(document, `在 ${story.key} 下新建子单`)).toBeUndefined();
    expect(button(row(story)!, `在 ${story.key} 下新建子单`)).toBeUndefined();
    expect(panel().querySelector('[data-property="cancelled"]')?.textContent).toBe('超出本期范围');
  });
});
