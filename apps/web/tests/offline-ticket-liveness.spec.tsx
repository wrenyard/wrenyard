// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://app.wrenyard.com/"}
// Source: 2026-12-09 unified peer view and layered transport spec, section 5.2: a ticket of an offline device shows its
// last synced state and one friendly notice in place of a running indicator, live content and controls; a planning
// ticket is not affected. And the 2026-12-11 stable node identity spec, section 8.1: once the first probe round
// settled, a ticket of a device the Web no longer lists is that of an offline device.
// Only `fetch` is simulated: each daemon is a scripted set of health and RPC answers.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act, type Root, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceBridge, type WorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { ticketQueueRow } from '@wrenyard/protocol/workspace';
import type { NodeTransport } from '../src/renderer/lib/node-transport';
import { offlineOwner, offlineOwnerLabel, offlineOwnerShortLabel, type Devices } from '../src/renderer/lib/offline-owner';
import { WorkingAgents } from '../src/renderer/pages/board/WorkingAgents';

const self = 'http://127.0.0.1:47821';
const compat = 'https://api.wrenyard.com';
const tunnelB = 'https://b.example';
const meshKey = 'wrenyard.mesh.nodes';
/** The identity of a device in the scripted answers: a well-formed `nodeId` per name, so one name is one device. */
const nodeIdOf = (name: string) => {
  const hex = Array.from(name.toLowerCase()).map(char => char.charCodeAt(0).toString(16).padStart(2, '0')).join('').padEnd(12, '0');
  return `${hex.slice(0, 8)}-0000-4000-8000-${hex.slice(0, 12)}`;
};
/** The registry every daemon of these scenarios publishes: this device, and B behind its tunnel. */
const registry = { peers: [{ name: 'A' }, { name: 'B', tunnel: tunnelB }], relay: { enabled: false } };
const generation = 1;
const NOTICE = '该设备当前离线，恢复连接后可查看实时内容或操作';
const OFFLINE_LABEL = 'B 离线 · 上次同步 30 分钟前';
const offline = () => new TypeError('Failed to fetch');

type Handler = (params: Record<string, unknown>) => unknown;
type Row = WorkspaceResult<'ticket.list'>[number];
type Detail = WorkspaceResult<'ticket.get'>;

/**
 * Two scripted daemons: this device's own (`self`, the primary node) and device B behind its tunnel. A base that is
 * offline refuses every request, as a device that is down does.
 */
function network(a: Record<string, Handler>, b: Record<string, Handler>) {
  const online: Record<string, boolean> = { [self]: true, [compat]: false, [tunnelB]: false };
  const calls: { base: string; method: string }[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const base = [self, compat, tunnelB].find(candidate => url.startsWith(`${candidate}/`))!;
    if (url.endsWith('/api/health')) {
      if (!online[base]) throw offline();
      const envName = base === self ? 'A' : 'B';
      return Response.json({ ok: true, web: {}, nodeId: nodeIdOf(envName), envName, version: '2.0.0', nodes: registry });
    }
    if (!url.endsWith('/api/rpc')) return new Response('image', { headers: { 'content-type': 'image/png' } });
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown> };
    calls.push({ base, method });
    const handler = (base === tunnelB ? b : a)[method];
    if (!handler) throw new Error(`Unexpected RPC ${method} on ${base}`);
    return Response.json({ result: handler(params) });
  });
  return { fetchMock, calls, online, callsToB: () => calls.filter(call => call.base === tunnelB).map(call => call.method) };
}
type Network = ReturnType<typeof network>;

let syncedAt: string;
const session = { sessionId: 'router-0123abcd-1', kind: 'router-worker', model: 'fixture/worker', status: 'running' } as const;
const evidence = { kind: 'screenshot', uri: 'state://evidence/DEM-8/acceptance.png', sha256: 'a'.repeat(64), bytes: 1200 };

/** An execution ticket of device B. */
function ticket(key: string, fields: Partial<Row>): Row {
  return { key, type: 'task', env: 'B', title: '', status: 'todo', priority: 'medium', labels: [], project: 'demo', parent: null, assignee: null,
    reporter: 'anonymous', blocks: [], blocked_by: [], blocked_reason: null, resolution: null, spec_paths: [], spec_tests: [], e2e: [], attachments: [],
    comments: [], history: [], sessions: [], meta: null, delivery_target: null, comment_count: 0,
    spec_summary: { pending: 0, passed: 0, failed: 0, skipped: 0, total: 0 }, created_at: syncedAt, updated_at: syncedAt, ...fields } as Row;
}
/** DEM-7 runs a Worker on B; DEM-8 waits for a review on B. */
const rows = (): Row[] => [
  ticket('DEM-7', { title: 'Export the caption', status: 'in_progress', sessions: [session], meta: { todo_id: '0123abcd', candidate_commit: null } }),
  ticket('DEM-8', { title: 'Verify the caption', status: 'in_progress', meta: { todo_id: null, candidate_commit: null, acceptance_evidence: [evidence] } }),
];
const story = (): Row => ticket('DEM-1', { type: 'story', env: undefined, title: 'Export as CSV' });

/** What the workspace Git copy of each ticket holds, as any reachable node answers `ticket.get`. */
function detail(row: Row): Detail {
  return { ...row, description: `Description of ${row.key}.`, children: [],
    comments: [{ id: 'c1', author: 'local', body: '请先补上测试。', created_at: syncedAt }],
    history: [{ id: 'h1', timestamp: syncedAt, actor: 'router', action: 'transition', summary: 'Moved', from_status: 'todo', to_status: 'in_progress' }],
    ci: { passed: 1, total: 2, items: [
      { source: 'project', command: 'pnpm test', name: '单元测试', state: 'passed', duration_ms: 1200, log_uri: 'ci/1.log' },
      { source: 'ticket', command: 'pnpm check', name: '类型检查', state: 'running', log_uri: 'ci/2.log' },
    ] },
    files: [{ id: 'f1', kind: 'upload', name: 'notes.md', uri: 'workspace://docs/notes.md', mime: 'text/markdown', added_by: 'local', added_at: syncedAt }] } as Detail;
}
/** The thread B serves while it is online: a person's message and the round that started the Worker. */
const thread = () => ({ messages: [
  { id: 'm1', authorId: 'user', authorKind: 'user', authorName: '你', text: 'Caption export please.', createdAt: syncedAt },
  { id: `round:${session.sessionId}`, authorId: 'system', authorKind: 'system', text: '系统开工', createdAt: syncedAt,
    event: { kind: 'round', round: 1, session: { sessionId: session.sessionId, title: 'Worker', status: 'running', model: 'fixture/worker' }, absorbed: [] } },
], activeRuns: [] });
/** Epics and Stories of the board; DEM-7 hangs under its Epic, the Story has no running work. */
const tree = () => ({ roots: [
  { key: 'DEM-0', type: 'epic', title: 'Report export', status: 'in_progress', children: [{ key: 'DEM-1', type: 'story', title: 'Export as CSV', status: 'todo', children: [] }] },
  { key: 'DEM-2', type: 'epic', title: 'Billing', status: 'in_progress', children: [{ key: 'DEM-7', type: 'task', title: 'Export the caption', status: 'in_progress', children: [] }] },
] });

let host: HTMLDivElement;
let root: Root;
let cache: QueryClient;
let net: Network;
let transport: NodeTransport;
let api: WorkspaceBridge;
let lib: typeof import('../src/renderer/lib/web-transport');
let layout: typeof import('../src/renderer/lib/layout');
let titlebar: typeof import('../src/renderer/lib/column-header');
let sidePanel: typeof import('../src/renderer/lib/side-panel');
let views: typeof import('../src/renderer/app/side-panel/views');
let board: typeof import('../src/renderer/pages/board/WorkQueue');
let workModel: typeof import('../src/renderer/pages/board/model');
let queries: typeof import('../src/renderer/lib/queries');
let boardPage: typeof import('../src/renderer/pages/board/BoardPage');

/**
 * A fresh Web per scenario, as a page load is: it reads the cached registry and starts probing at once. This browser
 * knows devices A and B; B is online or down as asked. `hold` keeps the probe round pending until `answer` lets it through.
 * `own` and `peer` override what this device's daemon and B answer, for a scenario with other tickets or another tree.
 */
async function setup(bOnline: boolean, hold = false, own: Record<string, Handler> = {}, peer: Record<string, Handler> = {}) {
  vi.resetModules();
  net = network({
    'ticket.list': () => [...rows(), story()],
    'ticket.get': ({ key }) => detail([...rows(), story()].find(row => row.key === key)!),
    'ticket.tree': () => tree(),
    'project.catalog': () => [],
    ...own,
  }, {
    'ticket.list': () => [], 'ticket.get': ({ key }) => ({ ...detail(rows().find(row => row.key === key)!),
      live_stage: { kind: 'spec_tests', label: '正在运行自动化测试', detail: 'pnpm check', inspect: { kind: 'ci', index: 1, log_uri: 'ci/2.log' } } }),
    'project.catalog': () => [],
    'ticket.session.list': () => [session], 'ticket.chat.list': () => thread(),
    'ticket.ci.log': () => ({ expired: false, chunks: [{ s: 'out', d: 'checked\n' }], nextCursor: null }),
    ...peer,
  });
  net.online[tunnelB] = bOnline;
  let answer = () => {};
  const gate = new Promise<void>(resolve => { answer = resolve; });
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => { if (hold) await gate; return net.fetchMock(input, init); });
  ({ transport } = await import('../src/renderer/lib/node-transport'));
  lib = await import('../src/renderer/lib/web-transport');
  layout = await import('../src/renderer/lib/layout');
  titlebar = await import('../src/renderer/lib/column-header');
  sidePanel = await import('../src/renderer/lib/side-panel');
  views = await import('../src/renderer/app/side-panel/views');
  board = await import('../src/renderer/pages/board/WorkQueue');
  workModel = await import('../src/renderer/pages/board/model');
  queries = await import('../src/renderer/lib/queries');
  boardPage = await import('../src/renderer/pages/board/BoardPage');
  api = createWorkspaceBridge(lib.webRpc);
  if (!hold) await act(() => transport.refresh());
  /** Lets the pending probe round finish. */
  return { answer: async () => { answer(); await act(() => transport.refresh()); } };
}
/** Device B answers again, or goes down; the node list change reaches every view. */
async function deviceB(online: boolean) {
  net.online[tunnelB] = online;
  await act(() => transport.refresh());
  // A device that goes down stays online through one silent probe round; a second in a row takes it offline.
  if (!online) await act(() => transport.refresh());
}

const liveDots = (scope: ParentNode) => scope.querySelectorAll('[data-live]');
const badges = (scope: ParentNode) => [...scope.querySelectorAll<HTMLElement>('[data-device-offline]')];
const byText = <T extends Element>(scope: ParentNode, selector: string, text: string) =>
  [...scope.querySelectorAll<T>(selector)].find(element => element.textContent?.includes(text));
async function settle(check: () => void) {
  await vi.waitFor(async () => { await act(() => new Promise<void>(done => setTimeout(done, 1))); check(); }, { timeout: 3000 });
}
async function mount(node: ReactNode, shell: 'regular' | 'compact' = 'regular') {
  await act(() => root.render(<QueryClientProvider client={cache}><layout.LayoutProvider value={shell}>{node}</layout.LayoutProvider></QueryClientProvider>));
}
/** Opens a ticket in the workbench and waits for its record; the panel is the article it renders. */
async function openTicket(key: string, shell: 'regular' | 'compact' = 'regular') {
  await mount(views.renderPanelContent({ view: 'ticket', generation, ticketKey: key }, api, null), shell);
  await settle(() => expect(host.querySelector('article [data-property="status"]')).toBeTruthy());
  return host.querySelector('article')!;
}
const tab = (panel: ParentNode, id: string) => panel.querySelector<HTMLButtonElement>(`[role="tab"][id$="-${id}"]`)!;
async function click(element: Element) { await act(() => { element.dispatchEvent(new MouseEvent('click', { bubbles: true })); }); }
const rowOf = (title: string) => byText<HTMLElement>(host, '[aria-label="工作队列"] li', title)!;
const subtitle = (title: string) => rowOf(title).querySelector('button')!.lastElementChild!.lastElementChild!;
const queueStatus = (row: HTMLElement) => row.querySelector('[role="img"]')?.getAttribute('aria-label');

function Queue({ tickets }: { tickets: WorkspaceResult<'ticket.list'> }) {
  const devices = queries.useDevices();
  return <board.WorkQueue tickets={tickets} work={workModel.groupWork(tickets, [], devices)} devices={devices} generation={generation} />;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  window.happyDOM.setURL('https://app.wrenyard.com/');
  localStorage.clear(); sessionStorage.clear();
  // The ticket was last synced half an hour ago.
  syncedAt = new Date(Date.now() - 30 * 60_000).toISOString();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(async () => {
  await act(() => root.unmount());
  sidePanel?.closeSidePanel();
  transport?.stop();
  host.remove();
  cache.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('shows the last synced state of a ticket of an offline device in place of its running indicator, and the indicator again once the device is back', async () => {
  await setup(false);
  const tickets = [...rows(), { ...story(), status: 'backlog' as const, needsHumanDecision: true }];
  const storyRow = () => rowOf('Export as CSV').outerHTML;
  for (const shell of ['regular', 'compact'] as const) {
    const before = net.calls.length;
    await mount(<Queue tickets={tickets} />, shell);
    const running = rowOf('Export the caption');
    expect(liveDots(running)).toHaveLength(0);
    expect(running.querySelector('[data-working-agents]')).toBeNull();
    expect(subtitle('Export the caption').textContent).toBe(`DEM-7${OFFLINE_LABEL}`);
    expect(queueStatus(running)).toBe('工作中');
    expect(badges(running)).toHaveLength(0);
    expect(subtitle('Export the caption').querySelector('svg, [role="img"]')).toBeNull();
    expect(badges(rowOf('Verify the caption'))).toHaveLength(0);
    expect(liveDots(rowOf('Verify the caption'))).toHaveLength(0);
    expect(badges(rowOf('Export as CSV'))).toHaveLength(0);
    const storyBefore = storyRow();
    // Nothing was asked from the offline device.
    expect(net.calls.length).toBe(before);
    await deviceB(true);
    await settle(() => expect(queueStatus(rowOf('Export the caption'))).toBe('正在编码'));
    expect(badges(rowOf('Export the caption'))).toHaveLength(0);
    expect(subtitle('Export the caption').textContent).toBe('DEM-7B正在编码');
    expect(storyRow()).toBe(storyBefore);
    await act(() => root.render(null));
    await deviceB(false);
  }
});

// Source: unified ticket status and work queue spec, section 4.2.
it('ST-6 keeps an idle ticket of an offline device in progress and shows the device instead', async () => {
  // B reported the ticket as idle half an hour ago, well past the grace period, before it went offline.
  const idle = { ...rows()[1], run_state: { idle_since: syncedAt, topic: { channelId: 'channel', threadRootId: 'topic' } } };
  await setup(true);
  const page = (tickets: WorkspaceResult<'ticket.list'>) => mount(<Queue tickets={tickets} />);
  const group = () => rowOf('Verify the caption').closest('ul')!.getAttribute('aria-label');
  await page([idle]);
  await settle(() => expect(group()).toBe('需要关注'));
  expect(queueStatus(rowOf('Verify the caption'))).toBe('等待处理');
  await deviceB(false);
  await settle(() => expect(group()).toBe('工作中'));
  expect(queueStatus(rowOf('Verify the caption'))).toBe('工作中');
  expect(subtitle('Verify the caption').textContent).toBe(`DEM-8${OFFLINE_LABEL}`);
  expect(host.textContent).not.toContain('等待处理');
});

it('ST-6 drops the progress signal from the summaries of a device that went offline', async () => {
  const idle = ticketQueueRow({ ...rows()[1], run_state: { idle_since: syncedAt } });
  const plain = { ...idle, run_state: undefined };
  await setup(true, false, { 'ticket.summaries': () => ({ revision: 'a:1', rows: [plain] }) }, { 'ticket.summaries': () => ({ revision: 'b:1', rows: [idle] }) });
  expect(await api.ticket.summaries()).toMatchObject([{ key: 'DEM-8', run_state: { idle_since: syncedAt } }]);
  await deviceB(false);
  const [row] = await api.ticket.summaries();
  expect(row).toMatchObject({ key: 'DEM-8', status: 'in_progress' });
  expect(row.run_state).toBeUndefined();
});

it('shows the trimmed environment after the queue key and omits the field when unassigned', async () => {
  await setup(true);
  const tickets = [
    ticket('DEM-1', { title: 'Assigned', env: '  A  ' }),
    ticket('DEM-2', { title: 'Unassigned', env: undefined }),
    ticket('DEM-3', { title: 'Blank', env: '   ' }),
  ].map(ticketQueueRow);
  await mount(<board.WorkQueue tickets={tickets} work={workModel.groupWork(tickets)} generation={generation} />);
  const fields = (title: string) => [...subtitle(title).children].map(child => child.textContent);
  expect(fields('Assigned')).toEqual(['DEM-1', 'A']);
  expect(fields('Unassigned')).toEqual(['DEM-2']);
  expect(fields('Blank')).toEqual(['DEM-3']);
});

it('keeps the running indicator until the first probe round settles, so a device still being probed never reads as offline', async () => {
  // The cache lists both devices from an earlier page load; a slow probe round must not turn them offline.
  const seenAt = Date.now();
  localStorage.setItem(meshKey, JSON.stringify({
    [nodeIdOf('A')]: { name: 'A', route: 'local', base: self, seenAt },
    [nodeIdOf('B')]: { name: 'B', route: 'tunnel', base: tunnelB, seenAt },
  }));
  const probing = await setup(false, true);
  await mount(<Queue tickets={[...rows(), story()]} />);
  const running = () => rowOf('Export the caption');
  await settle(() => expect(queueStatus(running())).toBe('正在编码'));
  expect(running().textContent).not.toContain('离线');
  await probing.answer();
  await settle(() => expect(running().textContent).toContain(OFFLINE_LABEL));
  expect(queueStatus(running())).toBe('工作中');
  expect(running().querySelector('[data-working-agents]')).toBeNull();
});

// Section 8.1: a device that faded out of the list must not bring its unfinished tickets back as running work.
it('shows a ticket of a device that is no longer listed as offline once the first probe round settles, and leaves planning tickets alone', async () => {
  const probing = await setup(false, true);
  const gone = ticket('DEM-9', { title: 'Worked on elsewhere', env: 'node-gone', status: 'in_progress', sessions: [session], meta: { todo_id: 'goneabcd', candidate_commit: null } });
  const plan = ticket('DEM-10', { type: 'story', env: 'node-gone', title: 'Planned for elsewhere', status: 'in_progress', needsHumanDecision: true });
  await mount(<Queue tickets={[gone, plan]} />);
  const running = () => rowOf('Worked on elsewhere');
  // Before the first round settles nothing is judged offline: the ticket still shows the running state it was synced with.
  await settle(() => expect(queueStatus(running())).toBe('正在编码'));
  expect(running().textContent).not.toContain('离线');
  await probing.answer();
  await settle(() => expect(running().textContent).toContain('node-gone 离线 · 上次同步 30 分钟前'));
  expect(queueStatus(running())).toBe('工作中');
  expect(running().querySelector('[data-working-agents]')).toBeNull();
  expect(liveDots(running())).toHaveLength(0);
  // A planning ticket of the same device is not affected.
  const planned = rowOf('Planned for elsewhere');
  expect(badges(planned)).toHaveLength(0);
  expect(planned.textContent).not.toContain('离线');
  expect(net.callsToB()).toEqual([]);
});

// Section 8.1, the other way round: a Web that sees no device at all cannot say that one faded out, so it judges nothing
// and the page stays usable through the daemon serving it.
it('judges no device offline while the Web sees no device at all', async () => {
  const blind = await setup(false, true);
  net.online[self] = false;
  await mount(<Queue tickets={rows()} />);
  const running = () => rowOf('Export the caption');
  await blind.answer();
  await settle(() => expect(queueStatus(running())).toBe('正在编码'));
  expect(transport.nodes()).toEqual([]);
  expect(running().textContent).not.toContain('离线');
});

it('rolls the offline device of a task up into its Epic on the intent tree and leaves a Story without running work alone', async () => {
  await setup(false);
  const tickets = [...rows(), story()];
  const page = (tickets: WorkspaceResult<'ticket.list'>) => <titlebar.ColumnPageProvider page="projects"><main>
    <boardPage.BoardPage tickets={tickets} generation={generation} api={api} /></main></titlebar.ColumnPageProvider>;
  await mount(<><header ref={element => { if (element) titlebar.registerColumnHeaderSlot('projects', 'actions', element); }} />{page(tickets)}</>);
  const row = (title: string) => byText<HTMLElement>(host, 'ul[aria-label="项目页面"] li > div', title)!;
  await settle(() => expect(row('Billing')).toBeTruthy());
  expect(badges(row('Billing'))).toHaveLength(0);
  expect(liveDots(row('Billing'))).toHaveLength(0);
  expect(row('Billing').querySelector('[data-working-agents]')).toBeNull();
  // The Story under the other Epic has no running work and reads the same whatever B does.
  await click(host.querySelector<HTMLButtonElement>('button[aria-label="展开 DEM-0"]')!);
  await settle(() => expect(row('Export as CSV')).toBeTruthy());
  const storyBefore = row('Export as CSV').outerHTML;
  expect(badges(row('Export as CSV'))).toHaveLength(0);
  await deviceB(true);
  await settle(() => expect(badges(row('Billing'))).toHaveLength(0));
  expect(row('Billing').querySelector('[data-working-agents]')).toBeNull();
  expect(row('Export as CSV').outerHTML).toBe(storyBefore);
});

// Regression from the 2026-12-12 report: queue rows retain the device name used before a rename.
it('keeps old device names off a Story and its Epic until a finished task reopens', async () => {
  const finished = [
    ticket('DEM-11', { env: 'node-gone', status: 'done' }),
    ticket('DEM-12', { env: 'node-gone', status: 'cancelled' }),
  ].map(ticketQueueRow);
  const children = finished.map(({ key, type, title, status }) => ({ key, type, title, status, children: [] }));
  await setup(false, false, { 'ticket.tree': () => ({ roots: [
    { key: 'DEM-0', type: 'epic', title: 'Report export', status: 'in_progress', children: [{ ...story(), children }] },
  ] }) });
  const page = (tickets: typeof finished) => <titlebar.ColumnPageProvider page="projects">
    <boardPage.BoardPage tickets={tickets} generation={generation} api={api} /></titlebar.ColumnPageProvider>;
  await mount(page(finished));
  await settle(() => expect(host.querySelector('button[aria-label="展开 DEM-0"]')).toBeTruthy());
  await click(host.querySelector('button[aria-label="展开 DEM-0"]')!);
  const row = (title: string) => byText<HTMLElement>(host, '[data-intent-row]', title)!;
  expect(badges(row('Report export'))).toHaveLength(0);
  expect(badges(row('Export as CSV'))).toHaveLength(0);

  await mount(page([{ ...finished[0], status: 'todo' }, finished[1]]));
  for (const title of ['Report export', 'Export as CSV']) {
    expect(row(title).textContent).not.toContain('node-gone 离线');
  }
});

it('keeps synced comments readable without an offline badge on a finished ticket or its transcript', async () => {
  const finished = ticket('DEM-11', { title: 'Exported already', env: 'node-gone', status: 'done' });
  await setup(false, false, { 'ticket.get': () => detail(finished) });
  const panel = await openTicket('DEM-11');
  expect(badges(panel)).toHaveLength(0);
  expect(panel.textContent).not.toContain('离线 · 上次同步');
  await click(tab(panel, 'discussion'));
  const discussion = () => panel.querySelector('#ticket-DEM-11-discussion-panel')!.textContent!;
  await settle(() => expect(discussion()).toContain('请先补上测试。'));
  expect(discussion()).toContain('状态：待处理 → 进行中');
  expect(discussion()).toContain(NOTICE);
  expect(discussion()).not.toContain('读取讨论串失败');
  expect(net.callsToB()).toEqual([]);

  // The transcript only knows the ticket key and gets the status from the transport index.
  await mount(views.renderPanelContent({ view: 'transcript', api, generation, ticketKey: 'DEM-11', sessionId: session.sessionId }, api, null));
  await settle(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain(NOTICE));
  expect(badges(host)).toHaveLength(0);
  expect(host.textContent).not.toContain('离线 · 上次同步');
});

it('greys out the live session, CI log, evidence, files and controls of a ticket whose device is offline and shows the one notice', async () => {
  await setup(false);
  const panel = await openTicket('DEM-7');
  const notice = () => badges(panel).filter(badge => badge.textContent?.includes(NOTICE));
  await settle(() => expect(notice()).toHaveLength(1));
  expect(notice()[0]!.textContent).toContain(OFFLINE_LABEL);
  // Status, discussion and session history come from the workspace copy and read as usual.
  expect(panel.querySelector('[data-property="status"]')?.textContent).toContain('进行中');
  expect(panel.textContent).toContain('请先补上测试。');
  expect(panel.textContent).toContain('状态：待处理 → 进行中');
  expect(panel.querySelector('[aria-label="讨论串消息"]')?.textContent).not.toContain('Caption export please.');
  // The conversation with the ticket Bot waits for the device.
  const composer = panel.querySelector<HTMLTextAreaElement>('textarea[aria-label="发送给单据助手"]')!;
  expect(composer.disabled).toBe(true);
  expect(composer.placeholder).toBe(NOTICE);
  expect(composer.title).toBe(NOTICE);
  expect(panel.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.disabled).toBe(true);
  // The session history lists the Worker; opening its live transcript waits for the device.
  await click(tab(panel, 'sessions'));
  const sessions = panel.querySelector('[id$="-sessions-panel"]')!;
  const worker = byText<HTMLButtonElement>(sessions, 'li button', 'Worker')!;
  expect(sessions.querySelector('[aria-label="空闲"]')).toBeTruthy();
  expect(worker.disabled).toBe(true);
  expect(worker.title).toBe(NOTICE);
  // The CI summary stays; a running command does not spin and its live log waits for the device.
  await click(tab(panel, 'verification'));
  const checks = panel.querySelector('section[aria-label="自动化测试"]')!;
  expect(checks.querySelector('h3')?.textContent).toContain('1/2');
  expect(liveDots(checks)).toHaveLength(0);
  const ci = checks.querySelector<HTMLDetailsElement>('details:nth-of-type(2)')!;
  expect(ci.querySelector('summary code')?.textContent).toBe('pnpm check');
  expect(liveDots(ci)).toHaveLength(0);
  expect(ci.textContent).toContain(NOTICE);
  expect(ci.textContent).not.toContain('正在读取日志');
  // Opening an attachment reads it from the device.
  await click(tab(panel, 'attachments'));
  const file = panel.querySelector<HTMLButtonElement>('[aria-label="附件文件"] li button')!;
  expect(file.textContent).toContain('notes.md');
  expect(file.disabled).toBe(true);
  expect(file.title).toBe(NOTICE);
  // No request reached for the device, and nothing shows a raw error.
  expect(net.callsToB()).toEqual([]);
  for (const raw of ['Daemon HTTP', 'Failed to fetch', 'NodeOfflineError', '读取会话列表失败', '读取讨论串失败', '无法读取']) expect(panel.textContent).not.toContain(raw);

  // A ticket waiting for a review on the offline device shows its case; the delivery decision and instructions wait.
  const review = await openTicket('DEM-8');
  await settle(() => expect(badges(review).some(badge => badge.textContent?.includes(NOTICE))).toBe(true));
  const options = review.querySelector('[aria-label="Bot 选项"]')!;
  expect(options.textContent).toContain('批准交付');
  expect(options.textContent).toContain('打回返工');
  for (const button of options.querySelectorAll<HTMLButtonElement>('button')) { expect(button.disabled).toBe(true); expect(button.title).toBe(NOTICE); }
  const instruction = review.querySelector<HTMLInputElement>('input[aria-label="给单据 Bot 发指令"]')!;
  expect(instruction.disabled).toBe(true);
  expect(instruction.placeholder).toBe(NOTICE);
  expect(review.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.disabled).toBe(true);
  expect(review.textContent).not.toContain('单据 Bot 处理中');
  // The delivered evidence is the device's own record; its frame says so instead of showing a broken image.
  const figure = review.querySelector('figure')!;
  expect(figure.querySelector('img')).toBeNull();
  expect(figure.textContent).toContain(NOTICE);
  expect(net.callsToB()).toEqual([]);

  // A view that only knows the ticket key reads the same: the live transcript waits instead of loading forever.
  await mount(views.renderPanelContent({ view: 'transcript', api, generation, ticketKey: 'DEM-7', sessionId: session.sessionId }, api, null));
  await settle(() => expect(badges(host).some(badge => badge.textContent?.includes(NOTICE))).toBe(true));
  expect(host.querySelector('[aria-label="正在读取会话"]')).toBeNull();
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).not.toContain('正在运行');
});

it('shows only the device-offline notice when a request fails because the device of the ticket is offline', async () => {
  await setup(false);
  await mount(views.renderPanelContent({ view: 'ticket-file', api, generation, ticketKey: 'DEM-7', fileId: 'f1', name: 'notes.md' }, api, null));
  await settle(() => expect(host.querySelector('[role="alert"]')).toBeTruthy());
  const alert = host.querySelector('[role="alert"]')!;
  expect(alert.textContent).toBe(NOTICE);
  expect(host.querySelector('article')?.textContent).toContain('notes.md');
  expect(host.textContent).not.toMatch(/Daemon HTTP|Failed to fetch|NodeOfflineError|无法读取/);
  expect(net.callsToB()).toEqual([]);
});

it('shows the running indicator and the live controls while the device is online, and freezes what it showed when the device drops', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:evidence');
  await setup(true);
  const panel = await openTicket('DEM-7');
  /** The chip of the running Worker in the thread of the given panel. */
  const chip = (scope: ParentNode) => scope.querySelector<HTMLButtonElement>('button[aria-label="编码实施 · 运行中"]')!;
  await settle(() => expect(chip(panel)).toBeTruthy());
  expect(chip(panel).disabled).toBe(false);
  expect(liveDots(chip(panel))).toHaveLength(1);
  expect(panel.querySelector('textarea[aria-label="发送给单据助手"]')!.disabled).toBe(false);
  expect(badges(panel)).toHaveLength(0);
  expect(panel.textContent).toContain('Caption export please.');
  expect(panel.querySelector('[aria-label="当前活动"]')?.textContent).toContain('正在运行自动化测试');
  await click(panel.querySelector<HTMLButtonElement>('[aria-label="当前活动"] button')!);
  await settle(() => expect(panel.querySelector('[data-ci-index="1"] pre')?.textContent).toContain('checked'));
  expect(net.callsToB()).toContain('ticket.ci.log');
  expect(liveDots(panel.querySelector('[aria-label="自动化测试"] h3')!)).toHaveLength(1);
  const review = await openTicket('DEM-8');
  await settle(() => expect(review.querySelector('figure img')).toBeTruthy());
  expect([...review.querySelectorAll<HTMLButtonElement>('[aria-label="Bot 选项"] button')].every(button => !button.disabled)).toBe(true);
  expect(review.querySelector<HTMLInputElement>('input[aria-label="给单据 Bot 发指令"]')!.disabled).toBe(false);
  expect(net.callsToB()).toEqual(expect.arrayContaining(['ticket.get', 'ticket.session.list', 'ticket.chat.list']));

  // Device B goes down while the ticket is open: the thread last read stays, as a record; nothing in it claims to run.
  await deviceB(false);
  const open = await openTicket('DEM-7');
  await settle(() => expect(chip(open).disabled).toBe(true));
  expect(chip(open).title).toBe(NOTICE);
  expect(liveDots(chip(open))).toHaveLength(0);
  expect(open.querySelector('[aria-label="当前活动"]')).toBeNull();
  expect(open.textContent).toContain('Caption export please.');
  expect(open.textContent).toContain(OFFLINE_LABEL);
  expect(open.querySelector<HTMLTextAreaElement>('textarea[aria-label="发送给单据助手"]')!.disabled).toBe(true);
  await click(tab(open, 'verification'));
  const checks = open.querySelector('[aria-label="自动化测试"]')!;
  expect(liveDots(checks)).toHaveLength(0);
  expect(checks.textContent).toContain(NOTICE);
  expect(open.querySelector('[role="alert"]')).toBeNull();

  // Back online: the same views turn live again.
  await deviceB(true);
  const back = await openTicket('DEM-7');
  await settle(() => expect(chip(back).disabled).toBe(false));
  expect(liveDots(chip(back))).toHaveLength(1);
  expect(back.querySelector<HTMLTextAreaElement>('textarea[aria-label="发送给单据助手"]')!.disabled).toBe(false);
  expect(badges(back)).toHaveLength(0);
});

it.each(['done', 'cancelled'])('ignores an unlisted device for a %s task', status => {
  const devices: Devices = { settled: true, nodes: [{ name: 'A', online: true, isSelf: true }] };
  expect(offlineOwner({ type: 'task', env: 'node-gone', status }, devices)).toBeUndefined();
});

// Source: 2026-12-12-wrenyard-v2-mobile-projects-tree-layout.md (§4.3, MPT_1a).
describe('MPT_1a compact offline owner label', () => {
  const now = Date.parse('2026-12-12T12:00:00Z');
  it.each([
    { name: 'relative time when updatedAt is present', owner: { device: 'B', updatedAt: '2026-12-12T11:30:00Z' }, short: '30 分钟前', full: 'B 离线 · 上次同步 30 分钟前' },
    { name: 'day relative time when synced days ago', owner: { device: 'B', updatedAt: '2026-12-08T12:00:00Z' }, short: '4 天前', full: 'B 离线 · 上次同步 4 天前' },
    { name: '离线 when updatedAt is missing', owner: { device: 'B' }, short: '离线', full: 'B 离线 · 上次同步 时间未知' },
  ])('returns $name and keeps full aria-label on compact badge', async ({ owner, short, full }) => {
    expect(offlineOwnerShortLabel(owner, now)).toBe(short);
    expect(offlineOwnerLabel(owner, now)).toBe(full);
    vi.useFakeTimers({ now });
    try {
      await act(() => root.render(<WorkingAgents agents={[]} offline={owner} compact />));
      const badge = host.querySelector<HTMLElement>('[data-device-offline]')!;
      expect(badge).toBeTruthy();
      expect(badge.querySelector('svg')).toBeTruthy();
      expect(badge.textContent).toBe(short);
      expect(badge.getAttribute('aria-label')).toBe(full);
    } finally {
      vi.useRealTimers();
    }
  });
});
