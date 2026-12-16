// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Source: Story/Epic intent lock and change proposals specification. Tasks hang under a Story or Epic and are
// reached from the detail page, never from the primary intent list; child tickets carry no intent lock.
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { Toaster } from 'sonner';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import {
  ChannelStore,
  ChannelTicketBridge,
  PiRuntimeService,
  RpcRouter,
  TicketRouterService,
  fixedBudget,
  normalizeWrenyardServiceConfig,
  registerChannelHandlers,
  registerTicketHandlers,
} from '../../../tests/spec/_web-daemon';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { setAllNodes } from '../src/renderer/pages/board/intent-tree-collapse';
import { BoardPage } from '../src/renderer/pages/board/BoardPage';
import { WorkQueue } from '../src/renderer/pages/board/WorkQueue';
import { groupWork } from '../src/renderer/pages/board/model';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { closeSidePanel, useSidePanelState } from '../src/renderer/lib/side-panel';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { ConfirmHost } from '../src/renderer/components/confirm-host';

let rpc: RpcRouter, service: TicketRouterService, dir: string, cache: QueryClient, root: Root;
const api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
const transport = vi.hoisted(() => ({ current: undefined as typeof api | undefined }));
transport.current = api;
vi.mock('../src/renderer/lib/desktop', async importOriginal => ({ ...await importOriginal<object>(),
  onViewChanged: vi.fn(), onCommandAction: vi.fn(), onNotificationShow: vi.fn(), get shell() { return transport.current; },
}));
const generation = 1;
const original = '导出报告';
const common = '验收标准：保留列名';
const spec = { id: 'CSV', feature: '报表导出', rule: '格式', example: '首行显示列名', kind: 'example' as const, status: 'pending' as const };
const beforeDescription = `${common}\n\n导出所有列`;
const afterDescription = `新增说明\n\n${common}\n\n按选择导出`;
const summary = '只导出用户选中的列';
const impact = ['将「原：导出所有列」→「改：按选择导出」', '减少导出后手动整理的时间'];
const reason = '保留用户选择的列。导出后无需再删除无关列。';
let key: string, epicKey: string;
async function propose(title: string, conclusion = summary) {
  await rpc.invoke('ticket.proposal.create', { key, actor: 'bot:demo-bot', summary: conclusion, impact, reason, changes: {
    title, description: afterDescription, spec_tests: [
      { ...spec, example: '首行显示所选列的列名', command: 'check-columns' },
      { ...spec, id: 'NEW', example: '只导出已选择的列' },
    ],
  } });
}

function WorkspaceViews() {
  const tickets = useQuery({ queryKey: ['workspace', generation, 'tickets'], queryFn: () => api.ticket.list() });
  const target = useSidePanelState();
  return <><ConfirmHost /><Toaster />
    <main>{tickets.data && <BoardPage tickets={tickets.data} generation={generation} />}</main>
    <aside>{target.view === 'ticket' && !target.channelPanel && renderPanelContent(target, api, null)}</aside>
    <WorkQueue work={groupWork(tickets.data ?? [])} tickets={tickets.data ?? []} generation={generation} />
  </>;
}
const board = () => document.querySelector('main')!;
const panel = () => document.querySelector('aside')!;
const attention = () => document.querySelector<HTMLButtonElement>('ul[aria-label="需要关注"] li button');
const button = (scope: ParentNode, name: string) => Array.from(scope.querySelectorAll('button')).find(el => (el.getAttribute('aria-label') ?? el.textContent) === name);
const click = (el: HTMLElement) => React.act(() => el.click());
async function wait(check: () => void) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    await React.act(() => new Promise<void>(resolve => setTimeout(resolve, 10)));
    try { check(); return; } catch { /* Wait for the next render. */ }
  }
  check();
}
async function mount(layout: ShellLayout = 'regular') {
  await React.act(() => root.render(<QueryClientProvider client={cache}>
    <LayoutProvider value={layout}><WorkspaceViews /></LayoutProvider>
  </QueryClientProvider>));
  const entry = () => button(board(), `打开 ${key}`);
  await wait(() => expect(entry(), board().textContent ?? '').toBeTruthy());
  await click(entry()!);
  await wait(() => expect(panel().querySelector('h3')?.textContent).toBe(original));
}
async function confirmLock(scope: ParentNode, action: string, target = key, cancel = false) {
  await click(button(scope, `${action} ${target}`)!);
  const dialog = document.querySelector('[role="alertdialog"]')!;
  expect(dialog.textContent).toContain(`${action} ${target}？`);
  await click(button(dialog, cancel ? '取消' : `确认${action}`)!);
}

beforeEach(async () => {
  setAllNodes(false);
  dir = mkdtempSync(join(tmpdir(), 'intent-ui-'));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig: config });
  const channels = new ChannelStore({ workspaceRoot: dir, stateRoot: dir });
  const bridge = new ChannelTicketBridge(dir, channels, error => { throw error; });
  service = new TicketRouterService(dir, config, await fixedBudget(), runtime, bridge);
  rpc = new RpcRouter();
  registerChannelHandlers(rpc, channels, bridge);
  registerTicketHandlers(rpc, service, runtime, config);
  await channels.reconcileProjectChannels(['demo']);
  epicKey = (await api.ticket.create({ project: 'demo', title: '报告', type: 'epic' })).key;
  key = (await api.ticket.create({ project: 'demo', title: original, type: 'story', parent: epicKey,
    description: beforeDescription, spec_tests: [spec, { ...spec, id: 'OLD', example: '导出报告的全部列' }] })).key;
  cache = new QueryClient();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await React.act(() => root.unmount());
  cache.clear(); closeSidePanel(); document.body.replaceChildren();
  await service.stop(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true });
});

it('confirms Story toggles and synchronizes lock markers and expired proposals', async () => {
  const children = [];
  for (const type of ['task', 'subtask', 'bug'] as const) children.push(await api.ticket.create({ title: type, type, parent: key }));
  await propose('导出选中的列');
  await mount();
  await confirmLock(board(), '锁定', key, true);
  expect((await api.ticket.get({ key })).lock).toBeFalsy();
  await confirmLock(board(), '锁定');
  await wait(() => {
    expect(button(board(), `解锁 ${key}`)?.getAttribute('aria-pressed')).toBe('true');
    expect(button(panel(), `解锁 ${key}`)?.textContent).toBe('🔒');
    expect(attention()).toBeNull();
  });
  expect((await api.ticket.get({ key })).proposals).toMatchObject([{ status: 'stale' }]);
  await confirmLock(panel(), '解锁');
  await wait(() => expect(button(board(), `锁定 ${key}`)).toBeTruthy());
  expect(button(board(), `锁定 ${epicKey}`)).toBeUndefined();
  expect(button(board(), `解锁 ${epicKey}`)).toBeUndefined();
  // Reopen the Story detail for each of its work items.
  const storyEntry = () => button(board(), `打开 ${key}`)!;
  for (const child of children) {
    expect(button(board(), `锁定 ${child.key}`)).toBeUndefined();
    await click(storyEntry());
    const entry = () => {
      return Array.from(panel().querySelectorAll<HTMLButtonElement>('button')).find(el => el.textContent?.includes(child.key) && el.textContent.includes(child.title));
    };
    await wait(() => expect(entry()).toBeTruthy());
    await click(entry()!);
    await wait(() => expect(panel().querySelector('h3')?.textContent).toBe(child.title));
    expect(button(panel(), `锁定 ${child.key}`)).toBeUndefined();
  }
});

// Source: Plain-language proposal decision card specification, PDC_1d through PDC_1i.
const card = (scope: ParentNode = panel().querySelector('section[aria-label="待处理"]')!) => scope.querySelector('article')!;
const originalText = (scope: ParentNode) => Array.from(scope.querySelectorAll('details')).find(details =>
  details.querySelector('summary')?.textContent === '查看修改前后原文')!;
async function expand(details: HTMLDetailsElement) {
  await React.act(() => { details.open = true; details.dispatchEvent(new Event('toggle')); });
}

// Source: Self-contained minimal decision card spec §3.1–6.
it('shows one full title and explanation with original quotes before the actions', async () => {
  await propose('选列导出');
  await mount();
  const review = card();
  const title = review.querySelector('h3')!;
  const description = review.querySelector('[aria-label="提案说明"]')!;
  expect(title.textContent).toBe(summary);
  expect(description.textContent).toBe(impact.join('；'));
  expect(review.querySelectorAll('h3')).toHaveLength(1);
  expect(review.querySelector('header button')).toBeNull();
  expect(review.querySelector('ul, table, details, img, .truncate, [class*="line-clamp"]')).toBeNull();
  expect(title.compareDocumentPosition(description) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const actions = ['同意修改', '保持原样', '同意并锁定'].map(label => button(review, label)!);
  for (const action of actions) expect(description.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(review.querySelector<HTMLInputElement>('form input[type="text"]')?.placeholder).toBe('回复项目 Bot…');
  expect(review.textContent).not.toMatch(/查看修改前后原文|diff --git|@@/);
  for (const text of [beforeDescription, afterDescription, reason]) expect(review.textContent).not.toContain(text);
});

// Source: three-column workbench spec §4.5.
it('opens a pending Story proposal from the compact work queue', async () => {
  await propose('选列导出');
  await mount('compact');
  await click(attention()!);
  expect((await api.ticket.get({ key })).proposals?.[0].status).toBe('pending');
  expect(button(panel(), '同意修改')).toBeTruthy();
  expect(button(panel(), '稍后')).toBeUndefined();
});

// Source: Self-contained minimal decision card spec §3.4.
it('opens the full original text from the ticket workbench outside the decision card', async () => {
  await propose('选列导出');
  await mount();
  const details = originalText(panel());
  expect(card(panel().querySelector('section[aria-label="待处理"]')!).contains(details)).toBe(false);
  expect(details.open).toBe(false);
  expect(details.textContent).not.toContain(reason);
  await expand(details);
  expect(Array.from(details.querySelectorAll('.whitespace-pre-wrap'), node => node.textContent)).toEqual([
    original, '选列导出', beforeDescription, afterDescription, reason,
  ]);
  expect(details.textContent).toContain('修改前');
  expect(details.textContent).toContain('修改后');
  expect(details.textContent).toContain('验收项新增 1 条、修改 1 条、删除 1 条');
  expect(Array.from(details.querySelectorAll('ul li'), node => node.textContent)).toEqual([
    '报表导出 · 只导出已选择的列', '报表导出 · 首行显示所选列的列名原为：首行显示列名', '报表导出 · 导出报告的全部列',
  ]);
  expect(details.textContent).not.toContain('check-columns');
  expect(details.querySelector('table')).toBeNull();
  await React.act(() => { details.open = false; details.dispatchEvent(new Event('toggle')); });
  expect(details.textContent).not.toContain(reason);
});

it.each([
  ['同意修改', 'accepted', false], ['同意并锁定', 'accepted', true], ['保持原样', 'rejected', false],
] as const)('PDC_1f resolves a proposal using %s', async (label, status, locked) => {
  await propose('选列导出');
  await mount();
  const pending = panel().querySelector('section[aria-label="待处理"]')!;
  await click(button(card(pending), label)!);
  await wait(() => {
    expect(attention()).toBeNull();
    expect(panel().querySelector('section[aria-label="待处理"]')).toBeNull();
    expect(Boolean(button(board(), `解锁 ${key}`))).toBe(locked);
  });
  const ticket = await api.ticket.get({ key });
  expect(ticket.title).toBe(status === 'accepted' ? '选列导出' : original);
  expect(ticket.description).toBe(status === 'accepted' ? afterDescription : beforeDescription);
  expect(ticket.proposals?.[0]).toMatchObject({ status, resolution: label === '保持原样' ? 'reject' : locked ? 'accept_and_lock' : 'accept' });
});

it('PDC_1f sends the reply to the project Bot and clears the input', async () => {
  await propose('选列导出');
  await mount();
  const review = card();
  const input = review.querySelector<HTMLInputElement>('input')!;
  const send = button(review, '发送')!;
  expect(send.disabled).toBe(true);
  const reply = '请保留列的原有顺序。';
  await React.act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, reply);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(send);
  await wait(() => {
    expect(input.value).toBe('');
    expect(review.querySelector('[role="status"]')?.textContent).toBe('已发送');
    expect(send.disabled).toBe(true);
  });
  const proposal = (await api.ticket.get({ key })).proposals![0];
  const thread = await api.channel.thread.list({ channelId: proposal.channel_id, threadRootId: proposal.decision_id });
  expect(thread.root.authorId).toBe('demo-bot');
  expect(thread.replies).toMatchObject([{ authorKind: 'user', text: `关于 ${key}「${original}」：${reply}` }]);
  expect(proposal.status).toBe('pending');
});

it.each([
  ['保留用户选择的列。第二句话留在原文。', '保留用户选择的列'],
  [`${'说'.repeat(42)}！第二句话`, `${'说'.repeat(40)}…`],
  ['', `建议修改 Story：${original}`],
])('PDC_1g displays a stored legacy proposal with reason %j', async (oldReason, fallback) => {
  await propose('选列导出');
  const path = join(dir, 'tickets', `${key}.json`);
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  const { summary: _summary, impact: _impact, ...legacy } = stored.proposals[0];
  stored.proposals[0] = { ...legacy, reason: oldReason };
  writeFileSync(path, JSON.stringify(stored));
  await mount();
  const review = card();
  expect(review.querySelector('h3')?.textContent).toBe(fallback);
  expect(review.querySelector('[aria-label="提案说明"]')?.textContent).toBe('改了标题；改了描述；验收项新增 1 条、修改 1 条、删除 1 条');
});

it('PDC_1h shows the pending proposal in the Story sidebar until it is resolved', async () => {
  await propose('早期建议', '调整导出的默认列');
  await propose('选列导出');
  await mount();
  const pending = panel().querySelector('section[aria-label="待处理"]')!;
  const sidebarCard = card(pending);
  expect(sidebarCard.querySelector('header button')).toBeNull();
  expect(sidebarCard.querySelector('h3')?.textContent).toBe(summary);
  expect(sidebarCard.querySelector('[aria-label="提案说明"]')?.textContent).toBe(impact.join('；'));
  expect(button(sidebarCard, '同意修改')).toBeTruthy();
  expect(originalText(sidebarCard)).toBeUndefined();
  expect(sidebarCard.textContent).not.toContain(reason);
  // Source: ticket detail discussion and sessions tabs spec, section 4.
  expect((await api.ticket.get({ key })).proposals).toMatchObject([{ status: 'stale' }, { status: 'pending' }]);
  await click(button(sidebarCard, '同意修改')!);
  await wait(() => expect(panel().querySelector('section[aria-label="待处理"]')).toBeNull());
  expect((await api.ticket.get({ key })).proposals).toMatchObject([{ status: 'stale' }, { status: 'accepted' }]);
});

it('PDC_1i gives both main actions half-width touch targets and keeps the lock action on its own row', async () => {
  await propose('选列导出');
  await mount('compact');
  const review = card();
  const accept = button(review, '同意修改')!;
  const reject = button(review, '保持原样')!;
  const lock = button(review, '同意并锁定')!;
  const actions = accept.parentElement!;
  expect(Array.from(actions.children)).toEqual([accept, reject]);
  expect(actions.classList.contains('grid-cols-2')).toBe(true);
  expect([accept, reject].every(action => action.classList.contains('min-h-11'))).toBe(true);
  expect(actions.nextElementSibling).toBe(lock);
  expect(lock.classList.contains('ml-auto')).toBe(true);
  expect(review.classList.contains('min-w-0')).toBe(true);
  expect(review.querySelector('input')?.classList.contains('min-w-0')).toBe(true);
  expect(review.querySelector('table, [data-scroll-x], .overflow-x-auto')).toBeNull();
  expect(review.querySelector('h3')?.classList).toContain('wrap-anywhere');
});

it('retains the original text and reports stale acceptance after the proposal leaves attention', async () => {
  await propose('建议标题');
  await api.ticket.update({ key, description: '验收标准：保留手动编辑' });
  await mount();
  const details = originalText(panel());
  await expand(details);
  expect(details.textContent).toContain('导出所有列');
  await click(button(card(), '同意修改')!);
  await wait(() => {
    expect(attention()).toBeNull();
    expect(document.querySelector('[data-sonner-toast]')?.textContent).toContain('提案已过期');
  });
  expect(await api.ticket.get({ key })).toMatchObject({ title: original, description: '验收标准：保留手动编辑', proposals: [{ status: 'stale' }] });
});
