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

function Views({ layout }: { layout: ShellLayout }) {
  const tickets = useQuery({ queryKey: ['workspace', generation, 'tickets'], queryFn: () => api.ticket.list() });
  const target = useSidePanelState();
  return <LayoutProvider value={layout}>
    <header ref={element => registerColumnHeaderSlot('projects', 'actions', element)} />
    <ColumnPageProvider page="projects"><main>{tickets.data && <BoardPage tickets={tickets.data} generation={generation} api={api} />}</main></ColumnPageProvider>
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

async function mount(layout: ShellLayout = 'regular') {
  await React.act(() => root.render(<QueryClientProvider client={cache}><Views layout={layout} /></QueryClientProvider>));
  await wait(() => expect(main().querySelector('[aria-label="项目页面"]')).toBeTruthy());
}

async function openDetail(ticket: Ticket) {
  await click(button(main(), `打开 ${ticket.key}`)!);
  await wait(() => expect(panel().querySelector('h3')?.textContent).toBe(ticket.title));
}

/** Full bars stay green after closure. Only the detail page shows a hint beside the bar. */
function expectProgress(scope: ParentNode, completed: number, total: number, awaitingClose = false) {
  const bar = scope.querySelector('[role="progressbar"]')!;
  expect(bar.getAttribute('aria-valuemin')).toBe('0');
  expect(bar.getAttribute('aria-valuemax')).toBe(String(total));
  expect(bar.getAttribute('aria-valuenow')).toBe(String(completed));
  expect(bar.parentElement?.textContent).toContain(`${completed}/${total}`);
  const text = `执行单已完成 ${completed}/${total}${awaitingClose ? ' · 可在详情页确认关闭' : ''}`;
  expect(bar.getAttribute('aria-label')).toBe('执行单进度');
  expect(bar.getAttribute('aria-valuetext')).toBe(text);
  expect(bar.parentElement?.title).toBe(text);
  expect([...bar.firstElementChild!.classList]).toContain(total > 0 && completed === total ? 'bg-success' : 'bg-foreground');
  if (bar.closest('ul[aria-label="项目页面"]')) expect(bar.closest('li')!.textContent).not.toContain('待确认关闭');
  else expect(bar.parentElement?.textContent?.includes('待确认关闭')).toBe(awaitingClose);
}

/** The fixed progress and Sync columns at the right edge of a row, inside its auxiliary row. */
const columns = (ticket: Ticket) => row(ticket)!.lastElementChild!.lastElementChild!.lastElementChild!;

async function action(scope: ParentNode, ticket: Ticket, label: string, command: string) {
  await click(status(scope, ticket, label));
  await wait(() => expect(button(popup('流转状态')!, command)).toBeTruthy());
  await click(button(popup('流转状态')!, command)!);
}

function finishWork(ticket: Ticket) {
  TicketBoard.run(dir, false, board => {
    board.move(ticket.key, 'in_progress', 'local');
    board.move(ticket.key, 'in_review', 'local');
    board.completeDelivery(ticket.key, { actor: 'local' }, { commit: null, candidate: null, pushed: false, released: true, evidence: [] });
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
    expectProgress(row(story)!, 2, 3);
    expectProgress(row(epic)!, 2, 3);
    await openDetail(story);
    expectProgress(panel(), 2, 3);
    await action(panel(), story, '进行中', '标记完成');
    await wait(() => expect(popup('流转状态')?.querySelector('[role="alert"]')?.textContent).toContain(pending.key));
    expect(status(panel(), story, '进行中')).toBeTruthy();
    await click(status(panel(), story, '进行中'));
    finishWork(pending);
    // Wait for both mounted projections to pick up the externally completed task.
    await React.act(() => cache.invalidateQueries({ queryKey: ['workspace', generation] }));
    await wait(() => expectProgress(panel(), 3, 3, true));
    expectProgress(row(story)!, 3, 3, true);
    expectProgress(row(epic)!, 3, 3, true);
    await action(panel(), story, '进行中', '标记完成');
    await wait(() => expect(row(story)).toBeUndefined());
    expect(status(panel(), story, '已完成')).toBeTruthy();
    expectProgress(panel(), 3, 3);
    expectProgress(row(epic)!, 3, 3, true);
    expect(button(row(epic)!, `展开 ${epic.key}`)).toBeUndefined();
    expect(button(row(epic)!, `折叠 ${epic.key}`)).toBeUndefined();
    await openDetail(epic);
    expectProgress(panel(), 3, 3, true);
    await action(panel(), epic, '进行中', '标记完成');
    await wait(() => expect(row(epic)).toBeUndefined());
    // An archived row keeps its key link; its lifecycle is edited on the detail page like every other row.
    await click(button(document, '显示已归档')!);
    await wait(() => expect(row(story)).toBeTruthy());
    await openDetail(story);
    expect(status(panel(), story, '已完成')).toBeTruthy();
    await action(panel(), story, '已完成', '重新打开');
    await wait(() => expect(status(panel(), story, '进行中')).toBeTruthy());
    await click(button(document, '显示已归档')!);
    expect(row(story)?.closest('ul')?.parentElement?.firstElementChild).toBe(row(epic));
    expect(row(done)).toBeUndefined();
  });

  it('requires a cancellation reason and reopens from the detail page', async () => {
    const story = await api.ticket.create({ title: 'Optional export', type: 'story' });
    await mount();
    expect(button(document, '显示已归档')?.getAttribute('aria-pressed')).toBe('false');
    // A Story without effective children shows no bar or 0/0 and keeps its Sync button.
    expect(row(story)!.querySelector('[role="progressbar"]')).toBeNull();
    expect(row(story)!.textContent).not.toContain('0/0');
    expect(button(row(story)!, `同步 ${story.key}`)).toBeTruthy();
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
    await click(button(document, '显示已归档')!);
    await wait(() => expect(row(story)?.textContent).toContain('超出本期范围'));
    // Cancelled rows reserve both action columns to keep progress aligned.
    expect(status(panel(), story, '已取消')).toBeTruthy();
    expect(columns(story).children).toHaveLength(3);
    const [, sync, create] = Array.from(columns(story).children);
    expect(sync?.getAttribute('aria-hidden')).toBe('true');
    expect(create?.getAttribute('aria-hidden')).toBe('true');
    expect(button(document, `在 ${story.key} 下新建子单`)).toBeUndefined();
    expect(button(row(story)!, `同步 ${story.key}`)).toBeUndefined();
    await action(panel(), story, '已取消', '重新打开');
    await wait(() => expect(status(panel(), story, '进行中')).toBeTruthy());
    await click(button(document, '显示已归档')!);
    await wait(() => expect(row(story)!.textContent).not.toContain('超出本期范围'));
    expect(panel().querySelector('[data-property="cancelled"]')).toBeNull();
  });
});
