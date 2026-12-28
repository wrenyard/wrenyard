// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://127.0.0.1:1/work"}
// Source: three-column workbench spec §§3.2, 4, 6.3 and 10; work queue recent completion spec.
import { recordMerge } from '../../../tests/spec/_ticket-delivery.ts';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  ChannelStore, ChannelTicketBridge, PiRuntimeService, RpcRouter, TicketBoard, TicketRouterService, fixedBudget,
  normalizeWrenyardServiceConfig, registerChannelHandlers, registerTicketHandlers, reviewIntentHash,
} from '../../../tests/spec/_web-daemon';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { AppShell } from '../src/renderer/app/AppShell';
import type { TicketQueueRow } from '@wrenyard/protocol/workspace';
import { WorkQueue } from '../src/renderer/pages/board/WorkQueue';
import { groupWork } from '../src/renderer/pages/board/model';
import { workspaceChannelsKey } from '../src/renderer/lib/channel-read';
import { ticketSummaryKey } from '../src/renderer/lib/ticket-queries';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { navigate } from '../src/renderer/lib/navigation';
import { getSidePanelState, restoreDetail } from '../src/renderer/lib/side-panel';
import { readRecentTicketKeys } from '../src/renderer/lib/ticket-quick-jump';

let rpc: RpcRouter;
let listFailure: Error | undefined;
vi.mock('../src/renderer/lib/web-transport', async original => ({
  ...await original<typeof import('../src/renderer/lib/web-transport')>(),
  webRpc: (method: string, params?: object) => method === 'ticket.summaries' && listFailure ? Promise.reject(listFailure) : rpc.invoke(method, params ?? {}),
}));

const api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
const generation = 1;
let dir: string, service: TicketRouterService, cache: QueryClient, host: HTMLDivElement, root: Root;
let channels: ChannelStore;
const ticketListKey = ticketSummaryKey(generation);
const recent = '最近完成';
const hour = 3_600_000;
const queue = () => host.querySelector<HTMLElement>('[aria-label="工作队列"]')!;
const canvas = () => host.querySelector<HTMLElement>('aside[data-side-panel]');
const heading = (group: string) => queue().querySelector(`section[aria-label="${group}"] h2`)!;
const list = (group: string) => queue().querySelector(`ul[aria-label="${group}"]`);
const rows = (group: string) => [...(list(group)?.querySelectorAll<HTMLButtonElement>('li > button') ?? [])];
const titles = (group: string) => rows(group).map(row => row.querySelector('[title]')?.getAttribute('title'));
const button = (label: string, scope: ParentNode = host) => scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const click = (element: HTMLElement) => act(() => element.click());
const groupButton = (group: string, text: string) => [...queue().querySelectorAll<HTMLButtonElement>(`section[aria-label="${group}"] button`)]
  .find(element => element.textContent === text)!;
const title = (scope: ParentNode | null = canvas()) => scope?.querySelector('h3')?.textContent;
const wait = (check: () => void) => vi.waitFor(async () => {
  await act(() => new Promise<void>(resolve => setTimeout(resolve, 1)));
  check();
});

function expectTicketLayout(row: HTMLButtonElement, layout: ShellLayout) {
  const compact = layout === 'compact';
  expect([...row.classList]).toEqual(expect.arrayContaining([
    'flex', 'items-center', 'gap-2',
    ...(compact ? ['min-h-11', 'px-4', 'py-3'] : ['rounded-lg', 'px-2.5', 'py-2.5']),
  ]));
  expect(row.children).toHaveLength(2);
  const [icon, text] = row.children;
  expect(icon.getAttribute('role')).toBe('img');
  expect(icon.classList).toContain('shrink-0');
  expect(text.classList).toContain('flex-col');
  expect(text.children).toHaveLength(2);
  expect(text.querySelector('svg, [role="img"]')).toBeNull();
  expect(row.querySelector('[data-working-agents], [title^="优先级"], .lucide-activity')).toBeNull();
  expect([...row.querySelector('[title]')!.classList]).toEqual(expect.arrayContaining([
    'font-medium', 'leading-snug', compact ? 'text-[15px]' : 'text-[13.5px]',
  ]));
  expect(row.closest('ul')!.classList).toContain('space-y-0.5');
  const section = row.closest('section')!;
  expect(section.classList).toContain('pt-4');
  expect(section.parentElement!.classList.contains('px-2')).toBe(!compact);
}

async function mount(path = '/work', layout: ShellLayout = 'regular') {
  await act(async () => {
    history.replaceState(null, '', path);
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    cache.setQueryData(ticketListKey, await api.ticket.summaries());
    cache.setQueryData(workspaceChannelsKey(generation), await api.channel.list({ includeDecisions: true }));
    root.render(<QueryClientProvider client={cache}><LayoutProvider value={layout}><AppShell /></LayoutProvider></QueryClientProvider>);
  });
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
  notifyManager.setScheduler(queueMicrotask);
  localStorage.clear();
  sessionStorage.clear();
  listFailure = undefined;
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  dir = await mkdtemp(join(tmpdir(), '.work-queue-'));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig: config });
  channels = new ChannelStore({ workspaceRoot: dir, stateRoot: dir });
  const bridge = new ChannelTicketBridge(dir, channels, error => { throw error; });
  service = new TicketRouterService(dir, config, await fixedBudget(), runtime, bridge);
  rpc = new RpcRouter();
  registerTicketHandlers(rpc, service, runtime, config);
  registerChannelHandlers(rpc, channels, bridge);
  cache.setQueryData(['shell', 'settings'], { service: { workspace: { generation } } });
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  restoreDetail();
  cache.clear();
  await service.stop();
  await rm(dir, { recursive: true, force: true });
  notifyManager.setScheduler(defaultScheduler);
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(['regular', 'compact'] as const)('keeps the %s work queue free of banners during a swap brake', async layout => {
  const status = await api.router.status();
  cache.setQueryData(['workspace', generation, 'router'], { ...status, resources: { ...status.resources,
    controller: { ...status.resources.controller, zone: 'brake', reason: 'swap' },
  } });
  await mount('/work', layout);
  expect(queue()).toBeTruthy();
  expect(host.querySelector('[data-page="work"] > :is([role="status"], [role="alert"])')).toBeNull();
});

// Source: work queue status spec, section 3.2.
const pause = { reason: 'upstream_paused', pause_kind: 'upstream_quota', pause_detail: 'HTTP 429', paused_at: '', resume_after: '', count: 1 } as const;
it.each<[string, Partial<TicketQueueRow>, boolean]>([
  ['等待决策', { status: 'blocked', decision: { channelId: 'channel', threadRootId: 'choice', messageId: 'choice', cardIndex: 0 } }, false],
  ['受阻', { status: 'blocked', reviewNeeded: true }, false],
  ['等待决策', { decision: { channelId: 'channel', messageId: 'choice', cardIndex: 0 } }, false],
  ['受阻', { status: 'blocked', activeKind: 'agent', activeSessions: 1 }, false],
  ['限流等待', { upstream_paused: pause, activeKind: 'ci' }, false],
  ['验收中', { activeKind: 'ci', activeSessions: 1 }, false],
  ['助手处理中', { activeKind: 'bot', activeSessions: 1, automation: true }, false],
  ['正在编码', { activeKind: 'agent', gateFailed: true }, false],
  ['工作中', {}, false],
  ['排队中', { status: 'todo' }, false],
  ['已完成', { status: 'done', activeKind: 'bot' }, false],
  ['正在编码', { activeSessions: 1 }, false],
  ['正在交付', { activeKind: 'preparing', automation: true }, false],
  ['正在交付', { activeKind: 'system_wait', automation: true }, false],
  ['工作中', { automation: true }, false],
  ['工作中', { activeKind: 'system_wait', activeStage: 'waiting_backoff' }, true],
  ['工作中', { activeKind: 'bot', upstream_paused: pause }, true],
  ['工作中', { activeKind: 'ci', automation: true }, true],
  ['排队中', { status: 'todo', activeKind: 'agent', activeSessions: 1 }, true],
])('shows only %s for %j (offline %s)', async (label, fields, offline) => {
  const tickets: TicketQueueRow[] = [{ key: 'DEMO-1', title: 'Export totals', type: 'task', project: 'demo', status: 'in_progress',
    env: 'alpha', labels: [], priority: 'highest', activeSessions: 0, updated_at: new Date().toISOString(), ...fields }];
  const devices = { settled: true, nodes: [{ name: 'alpha', online: !offline, isSelf: false }] };
  await act(() => root.render(<QueryClientProvider client={cache}><WorkQueue work={groupWork(tickets, [], devices)}
    tickets={tickets} generation={generation} devices={devices} api={api} /></QueryClientProvider>));
  const row = queue().querySelector<HTMLButtonElement>('li > button')!;
  expectTicketLayout(row, 'regular');
  expect(row.querySelectorAll('svg')).toHaveLength(1);
  expect(row.firstElementChild?.getAttribute('aria-label')).toBe(label);
  if (fields.status === 'done') {
    expect(row.firstElementChild?.querySelector('.lucide-circle-check.text-success')).toBeTruthy();
    const [titleLine, subtitle] = row.lastElementChild!.children;
    expect(titleLine.textContent).toBe(tickets[0].title);
    expect([...subtitle.children].map(item => item.textContent)).toEqual([tickets[0].key, tickets[0].env]);
  }
  if (offline) expect(row.textContent).toContain('alpha 离线 · 上次同步');
  if (fields.gateFailed) expect(row.textContent).not.toContain('门禁未通过');
});

// Source: upstream quota pause and auto-resume spec.
it('shows an upstream pause in the work queue and ticket detail until the worker resumes', async () => {
  const id = 'abcd1234';
  const branch = `wrenyard/${id}`;
  const key = TicketBoard.run(dir, false, board => {
    const ticket = board.create({ title: 'Export monthly totals', project: 'reports' });
    board.claim(ticket.key, { todo_id: id, worktree_id: id, branch });
    board.addSession(ticket.key, { sessionId: `router-${id}-1`, kind: 'router-worker', model: 'fixture/model', origin: { by: 'router' } }, 'router');
    return ticket.key;
  });
  const now = new Date().toISOString();
  const state = service.engine.state;
  state.writeTodo({ id, ticket_key: key, project: 'reports', status: 'in_progress', attempt: 1, worktree_id: id, worktree_path: dir,
    branch, base_sha: 'a'.repeat(40), candidate_commit: null, verified_commit: null, merged_commit: null, error: null, blocked_reason: null,
    created_at: now, updated_at: now, worker: { client: 'pi', model: 'fixture/model', reasoning_effort: 'low', pid: null,
      started_at: now, finished_at: now, exit_code: 1, result_file: join(dir, 'result.json') },
    paused: { reason: 'upstream_paused', phase: 'worker', pause_kind: 'upstream_quota', pause_detail: 'HTTP 429', count: 1,
      paused_at: now, resume_after: new Date(Date.now() + 60000).toISOString(), elapsed_ms: 0, forced: false, pi_session_id: 'private' } });
  await mount();
  const row = rows('工作中')[0];
  expect(row.textContent).toContain('限流等待 · 1 分钟后重试');
  expect(row.textContent).not.toContain('门禁未通过');
  await click(row);
  await wait(() => expect(canvas()?.querySelector('[data-property="live"]')?.textContent).toBe('限流等待 · 1 分钟后重试'));
  expect(canvas()?.textContent).toContain('HTTP 429');
  expect(canvas()?.textContent).toContain('自动重试');
  expect(canvas()?.textContent).not.toContain('门禁未通过');
  expect((await api.ticket.get({ key })).upstream_paused).not.toHaveProperty('pi_session_id');
  state.writeTodo({ ...state.readTodo(id), paused: undefined });
  expect((await api.ticket.get({ key })).upstream_paused).toBeUndefined();
});

it('puts each execution ticket in one group and reserves attention for blocked work and human decisions', async () => {
  await channels.reconcileProjectChannels(['reports']);
  const channel = (await channels.getChannelByRootProject('reports'))!;
  const story = await api.ticket.create({ type: 'story', project: 'reports', title: 'Report options' });
  await api.channel.card.post({ channelId: channel.id, authorId: channel.ownerBotId, authorKind: 'bot',
    card: { kind: 'decision', decisionId: 'totals', ticketKey: story.key, prompt: 'Add totals?', options: [{ id: 'yes', label: 'Yes' }] } });
  const prerequisite = TicketBoard.run(dir, false, board => {
    board.create({ type: 'epic', title: 'Routine planning' });
    const blocked = board.create({ title: 'Waiting for access' });
    board.move(blocked.key, 'blocked', 'local', 'Credentials are pending');
    const failed = board.create({ title: 'Repair gate failure', project: 'reports' });
    board.claim(failed.key, { todo_id: '1234abcd', worktree_id: '1234abcd', branch: 'wrenyard/fixture' });
    board.recordGateFailure(failed.key, { code: 'failed_spec_tests', detail: 'CSV test failed' });
    const reviewing = board.create({ title: 'Automatic review', project: 'reports' });
    board.claim(reviewing.key, { todo_id: '1234abce', worktree_id: '1234abce', branch: 'wrenyard/review' });
    const candidate = 'a'.repeat(40);
    board.handoff(reviewing.key, candidate);
    board.recordReview(reviewing.key, candidate, reviewIntentHash(board.view(reviewing.key)), {
      whatChanged: 'Updated the report', whatVerified: 'Verified the report', decisionNeeded: false, reason: 'Ready',
    }, []);
    board.create({ title: 'Lower priority', priority: 'low' });
    board.create({ title: 'Higher priority', priority: 'high', blocked_by: [failed.key] });
    const done = board.create({ title: 'Delivered report' });
    board.move(done.key, 'in_progress', 'local');
    recordMerge(board, done.key);
    return failed.key;
  });
  const cancelled = await api.ticket.create({ title: 'Cancelled report', project: 'reports' });
  await api.channel.card.post({ channelId: channel.id, authorId: channel.ownerBotId, authorKind: 'bot',
    card: { kind: 'decision', decisionId: 'obsolete', ticketKey: cancelled.key, prompt: 'Obsolete choice?', options: [{ id: 'yes', label: 'Yes' }] } });
  await api.ticket.transition({ key: cancelled.key, to: 'cancelled', reason: 'Report retired' });
  await mount('/');
  expect(location.pathname).toBe('/work');
  expect(titles('需要关注')).toEqual(expect.arrayContaining(['Report options', 'Waiting for access']));
  expect(rows('需要关注')).toHaveLength(2);
  expect(rows('需要关注').find(row => row.textContent?.includes('Report options'))?.firstElementChild?.getAttribute('aria-label')).toBe('等待决策');
  expect(titles('工作中')).toEqual(['Repair gate failure', 'Automatic review']);
  expect(list('工作中')?.textContent).toContain('门禁未通过');
  expect(titles('排队中')).toEqual(['Higher priority', 'Lower priority']);
  expect(list('排队中')?.textContent).not.toContain('等待');
  expect(rows('排队中')[0].firstElementChild?.getAttribute('aria-label')).toBe(`等待 ${prerequisite}`);
  expect(queue().textContent).not.toContain('Cancelled report');
  expect(titles(recent)).toEqual(['Delivered report']);
  expect(host.querySelector('section[aria-label="已归档"]')).toBeNull();
  expect(new Set(['需要关注', '工作中', '排队中', recent].flatMap(titles)).size).toBe(7);
  expect(queue().textContent).not.toContain('Routine planning');
});

// Source: unified ticket status and work queue spec, section 4.
it('ST-4 keeps every execution ticket in one group and shows the question of a queued ticket on its own', async () => {
  const now = Date.now();
  const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();
  const decision = (id: string) => ({ channelId: 'channel', threadRootId: id, messageId: id, cardIndex: 0, prompt: `Question ${id}` });
  const ticket = (key: string, fields: Partial<TicketQueueRow>): TicketQueueRow => ({ key, title: `Title ${key}`, type: 'task', project: 'demo',
    status: 'in_progress', labels: [], priority: 'medium', activeSessions: 0, updated_at: ago(3600), ...fields });
  const tickets = [
    ticket('DEMO-1', { decision: decision('one'), reviewNeeded: true, run_state: { phase: 'bot_working' } }),
    ticket('DEMO-2', { status: 'blocked', blockedReason: 'Target branch is missing' }),
    ticket('DEMO-3', { gateFailed: true, run_state: { phase: 'bot_working' } }),
    ticket('DEMO-4', { gateFailed: true, run_state: { idle_since: ago(61) } }),
    ticket('DEMO-5', { run_state: { idle_since: ago(59) } }),
    ticket('DEMO-6', { run_state: { idle_since: ago(61) } }),
    ticket('DEMO-7', { run_state: { phase: 'paused_recoverable', idle_since: ago(-300) } }),
    ticket('DEMO-8', { reviewNeeded: true, run_state: { phase: 'bot_working' } }),
    ticket('DEMO-9', { status: 'todo' }),
    ticket('DEMO-10', { status: 'todo', decision: decision('ten'), reviewNeeded: true }),
    ticket('DEMO-11', { status: 'done', completed_at: ago(60) }),
    ticket('DEMO-12', { status: 'done', completed_at: ago(25 * 3600) }),
    ticket('DEMO-13', { status: 'cancelled' }),
    ticket('DEMO-14', { status: 'backlog' }),
    ticket('DEMO-15', { type: 'story', status: 'in_progress', run_state: undefined }),
  ];
  const work = groupWork(tickets, [], undefined, undefined, now);
  const attention = work.attention.flatMap(item => 'ticket' in item ? [item.ticket.key] : []);
  const groups = { attention, working: work.working.map(row => row.key), queued: work.queued.map(row => row.key), completed: work.completed.map(row => row.key) };
  expect(groups.attention.sort()).toEqual(['DEMO-1', 'DEMO-2', 'DEMO-4', 'DEMO-6']);
  expect(groups.working).toEqual(['DEMO-3', 'DEMO-5', 'DEMO-7', 'DEMO-8']);
  expect(groups.queued).toEqual(['DEMO-9', 'DEMO-10']);
  expect(groups.completed).toEqual(['DEMO-11']);
  const all = Object.values(groups).flat();
  expect(new Set(all).size).toBe(all.length);
  expect(work.attention.flatMap(item => 'question' in item ? [item.question.key] : [])).toEqual(['DEMO-10']);

  await act(() => root.render(<QueryClientProvider client={cache}><WorkQueue work={work} tickets={tickets} generation={generation} api={api} /></QueryClientProvider>));
  const status = (group: string, text: string) => rows(group).find(row => row.textContent?.includes(text))?.firstElementChild?.getAttribute('aria-label');
  expect(status('需要关注', 'Question ten')).toBe('等待决策');
  expect(status('排队中', 'DEMO-10')).toBe('排队中');
  expect(status('需要关注', 'DEMO-4')).toBe('门禁未通过');
  expect(status('需要关注', 'DEMO-6')).toBe('等待处理');
  expect(status('工作中', 'DEMO-8')).toBe('助手处理中');
  await click(rows('需要关注').find(row => row.textContent?.includes('Question ten'))!);
  expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: 'DEMO-10' });
});

it('ST-5 moves an idle ticket to attention on the clock alone and opens its channel topic', async () => {
  const base = Date.parse('2026-06-01T12:00:30Z');
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: base });
  await channels.reconcileProjectChannels(['reports']);
  const channel = (await channels.getChannelByRootProject('reports'))!;
  const { id: threadRootId } = await channels.postMessage({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId, text: 'Export discussion' });
  const { key } = await api.ticket.create({ title: 'Export totals', project: 'reports', sourceChannelId: channel.id, sourceThreadId: threadRootId });
  await api.ticket.transition({ key, to: 'in_progress' });
  const local = await api.ticket.create({ title: 'Local cleanup' });
  await api.ticket.transition({ key: local.key, to: 'in_progress' });
  await channels.replyInThread({ channelId: channel.id, threadRootId, authorKind: 'bot', authorId: channel.ownerBotId, text: 'Totals look right to me.' });
  await mount();
  expect(titles('工作中')).toEqual(['Export totals', 'Local cleanup']);
  const read = vi.spyOn(rpc, 'invoke');
  vi.setSystemTime(base + 59_000);
  await act(async () => { vi.advanceTimersByTime(1000); });
  expect(titles('工作中')).toEqual(['Export totals', 'Local cleanup']);
  await act(async () => { vi.advanceTimersByTime(1000); });
  expect(list('工作中')).toBeNull();
  expect(titles('需要关注').sort()).toEqual(['Export totals', 'Local cleanup']);
  expect(read.mock.calls.filter(([method]) => method === 'ticket.summaries')).toEqual([]);
  const row = (title: string) => rows('需要关注').find(item => item.textContent?.includes(title))!;
  const icon = row('Export totals').firstElementChild!;
  expect(icon.getAttribute('aria-label')).toBe('等待处理');
  expect(icon.querySelector('.lucide-circle-pause.text-warning')).toBeTruthy();
  expect(host.querySelector('button[aria-label="工作"]')?.getAttribute('aria-description')).toBe('2 项未完成，含 2 项需关注');

  await click(row('Export totals'));
  await wait(() => expect(canvas()?.textContent).toContain('Totals look right to me.'));
  expect(getSidePanelState()).toMatchObject({ view: 'thread', channelPanel: { channelId: channel.id, threadRootId } });
  expect(row('Export totals').getAttribute('aria-current')).toBe('true');
  await click(row('Local cleanup'));
  await wait(() => expect(title()).toBe('Local cleanup'));
});

// Source: unified ticket status and work queue spec, section 5.
it('ST-2 counts down to the retry of a cooldown and shows only the pause without a retry time', async () => {
  const base = Date.parse('2026-06-01T12:00:00Z');
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: base });
  const at = (minutes: number) => new Date(base + minutes * 60_000).toISOString();
  const ticket = (key: string, fields: Partial<TicketQueueRow>): TicketQueueRow => ({ key, title: `Title ${key}`, type: 'task', project: 'demo',
    status: 'in_progress', labels: [], priority: 'medium', activeSessions: 0, updated_at: at(0), ...fields });
  const tickets = [
    ticket('DEMO-1', { upstream_paused: { ...pause, paused_at: at(0), resume_after: at(3) }, run_state: { phase: 'paused_recoverable', idle_since: at(3) } }),
    ticket('DEMO-2', { run_state: { phase: 'paused_recoverable', idle_since: at(3) } }),
    ticket('DEMO-3', { run_state: { phase: 'paused_recoverable' } }),
  ];
  await act(() => root.render(<QueryClientProvider client={cache}><WorkQueue work={groupWork(tickets, [], undefined, undefined, base)}
    tickets={tickets} generation={generation} api={api} /></QueryClientProvider>));
  const labels = () => rows('工作中').map(row => {
    const label = row.firstElementChild!.getAttribute('aria-label')!;
    expect(row.firstElementChild!.querySelector('.lucide-pause.text-muted-foreground')).toBeTruthy();
    expect(row.lastElementChild!.textContent).toContain(label);
    return label;
  });
  expect(labels()).toEqual(['限流等待 · 3 分钟后重试', '限流等待 · 3 分钟后重试', '限流等待']);
  expect(rows('工作中')[0].querySelector('[title*="HTTP 429"]')?.textContent).toBe('限流等待 · 3 分钟后重试');
  await act(async () => { vi.advanceTimersByTime(150_000); });
  expect(labels()).toEqual(['限流等待 · 1 分钟后重试', '限流等待 · 1 分钟后重试', '限流等待']);
  await act(async () => { vi.advanceTimersByTime(30_000); });
  expect(labels()).toEqual(['限流等待', '限流等待', '限流等待']);
});

// Channel ask_question and tiered Bot authority contract.
it('ST-4 reads a Story with an unanswered stored proposal and keeps it out of attention', async () => {
  await channels.reconcileProjectChannels(['reports']);
  const channel = (await channels.getChannelByRootProject('reports'))!;
  const { key } = await api.ticket.create({ type: 'story', project: 'reports', title: 'Report options' });
  const path = join(dir, 'tickets', `${key}.json`);
  const stored = JSON.parse(await readFile(path, 'utf8'));
  const id = `${key}-prop-1`;
  const createdAt = stored.created_at;
  const proposal = { id: 'prop-1', author: channel.ownerBotId, created_at: createdAt, summary: '在报表中增加合计', impact: ['在导出的表格中增加合计'],
    reason: '读者需要看到合计。', original: { title: 'Report options' }, changes: { title: 'Totals and options' }, base_intent_hash: 'hash',
    base_type: 'story', base_parent: null, status: 'pending', decision_id: id, channel_id: channel.id };
  await writeFile(path, JSON.stringify({ ...stored, proposals: [proposal] }));
  await mkdir(join(channels.dir, 'messages'), { recursive: true });
  await writeFile(join(channels.dir, 'messages', `${channel.id}.jsonl`), `${JSON.stringify({ id, channelId: channel.id, authorKind: 'bot',
    authorId: channel.ownerBotId, text: '', createdAt, cards: [{ kind: 'decision', decisionId: id, ticketKey: key, prompt: proposal.summary,
      options: [['accept', '同意修改'], ['reject', '保持原样']].map(([decision, label]) => ({ id: decision, label,
        action: { type: 'ticket.proposal.resolve', proposalId: 'prop-1', decision } })) }] })}\n`);
  const waiting = await api.ticket.create({ title: 'Waiting for access' });
  await api.ticket.transition({ key: waiting.key, to: 'blocked', reason: 'Credentials are pending' });

  const ticket = await api.ticket.get({ key });
  expect(ticket).toMatchObject({ title: 'Report options', description: stored.description, status: 'backlog', proposals: [proposal] });
  expect(ticket.needsHumanDecision).toBeFalsy();
  expect(ticket.decisionCard).toBeUndefined();
  expect((await api.ticket.summaries()).find(row => row.key === key)).not.toHaveProperty('reviewNeeded');
  expect((await api.channel.list({ includeDecisions: true })).decisions ?? []).toEqual([]);
  await mount();
  expect(titles('需要关注')).toEqual(['Waiting for access']);
  expect(groupWork([ticket]).attention).toEqual([]);
});

it('shows unfinished prerequisites in the clock tooltip until they are completed or cancelled', async () => {
  const ticket: TicketQueueRow = { key: 'DEMO-4', title: 'Export totals', type: 'task', project: 'demo', status: 'todo',
    env: 'alpha', labels: [], priority: 'high', activeSessions: 0, updated_at: new Date().toISOString(), blockedBy: ['DEMO-1', 'DEMO-2', 'DEMO-3'] };
  const renderQueue = async (resolved: boolean) => {
    const tickets: TicketQueueRow[] = [ticket,
      { ...ticket, key: 'DEMO-1', blockedBy: [], status: resolved ? 'done' : 'in_progress' },
      { ...ticket, key: 'DEMO-2', blockedBy: [], status: 'done' },
      { ...ticket, key: 'DEMO-3', blockedBy: [], status: resolved ? 'cancelled' : 'blocked' },
    ];
    await act(() => root.render(<QueryClientProvider client={cache}><WorkQueue work={groupWork(tickets)}
      tickets={tickets} generation={generation} api={api} /></QueryClientProvider>));
    return rows('排队中')[0];
  };
  const row = await renderQueue(false);
  const icon = row.firstElementChild!;
  const label = '等待 DEMO-1、DEMO-3';
  expect(row.textContent).toContain('alpha');
  expect(row.textContent).not.toContain('等待');
  expect(icon.querySelector('.lucide-clock')?.getAttribute('width')).toBe('17');
  expect(icon.getAttribute('aria-label')).toBe(label);
  vi.useFakeTimers();
  await act(async () => {
    for (const type of ['pointerover', 'mouseenter', 'mousemove']) {
      icon.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse' }));
    }
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toBe(label);
  const queued = await renderQueue(true);
  expect(queued.firstElementChild?.getAttribute('aria-label')).toBe('排队中');
  expect(queued.querySelector('.lucide-circle')).toBeTruthy();
});

// Source: work queue recent completion spec.
it('lists only tickets completed in the last 24 hours, most recent completion first, and keeps the open ticket on the canvas', async () => {
  const base = Date.parse('2026-06-01T12:00:00Z');
  // The shared clock re-renders the queue once a minute between list refreshes; drive it by hand.
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  const complete = async (title: string) => {
    const { key } = await api.ticket.create({ title });
    await api.ticket.transition({ key, to: 'in_progress' });
    TicketBoard.run(dir, false, board => recordMerge(board, key));
    return key;
  };
  vi.setSystemTime(base - 25 * hour);
  await complete('Stale report');
  vi.setSystemTime(base - 2 * hour);
  const earlier = await complete('Earlier report');
  // A later update must not move the ticket ahead of a later completion.
  vi.setSystemTime(base - 30 * 60_000);
  await api.ticket.comment({ key: earlier, body: 'Thanks' });
  vi.setSystemTime(base - hour);
  await complete('Latest report');
  vi.setSystemTime(base);
  const cancelled = await api.ticket.create({ title: 'Cancelled report' });
  await api.ticket.transition({ key: cancelled.key, to: 'cancelled', reason: 'Report retired' });
  const running = await api.ticket.create({ title: 'Running report' });
  await api.ticket.transition({ key: running.key, to: 'in_progress' });
  expect((await api.ticket.summaries()).find(row => row.key === earlier)).toMatchObject({ completed_at: new Date(base - 2 * hour).toISOString() });
  await mount();
  expect(queue().textContent).not.toContain('Stale report');
  expect(queue().textContent).not.toContain('Cancelled report');
  expect(host.querySelector('section[aria-label="已归档"]')).toBeNull();
  expect(titles('工作中')).toEqual(['Running report']);
  expect(heading(recent).textContent).toBe('最近完成（2）');
  expect(titles(recent)).toEqual(['Latest report', 'Earlier report']);
  await click(rows('工作中')[0]);
  await wait(() => expect(title()).toBe('Running report'));
  vi.setSystemTime(base + hour);
  TicketBoard.run(dir, false, board => recordMerge(board, running.key));
  await act(() => cache.invalidateQueries({ queryKey: ticketListKey, exact: true }));
  await wait(() => expect(heading(recent).textContent).toBe('最近完成（3）'));
  expect(title()).toBe('Running report');
  vi.setSystemTime(base + 26 * hour);
  await act(async () => { vi.advanceTimersByTime(1000); });
  await wait(() => expect(host.querySelector(`section[aria-label="${recent}"]`)).toBeNull());
  expect(title()).toBe('Running report');
});

it('shows all recent completions under a static heading while active groups page by 20', async () => {
  TicketBoard.run(dir, false, board => {
    for (let index = 1; index <= 30; index++) {
      const row = board.create({ title: `Delivered report ${index}`, project: 'reports', type: 'bug' });
      board.move(row.key, 'in_progress', 'local');
      recordMerge(board, row.key);
    }
    for (let index = 1; index <= 25; index++) board.create({ title: `Queued report ${index}` });
  });
  await mount();
  expect(canvas()).toBeNull();
  expect(host.textContent).toContain('现在没有需要处理的任务');
  expect(host.textContent).toContain('排队中 25');
  expect(host.querySelector('#main button')?.textContent).toBe('新建单据');
  expect(rows('排队中')).toHaveLength(20);
  await click(groupButton('排队中', '加载更多（剩余 5 条）'));
  expect(rows('排队中')).toHaveLength(25);
  expect(groupButton('排队中', '加载更多（剩余 5 条）')).toBeUndefined();
  expect(heading(recent).textContent).toBe('最近完成（30）');
  expect(heading(recent).className).toBe(heading('排队中').className);
  expect(heading(recent).querySelector('button, [aria-expanded]')).toBeNull();
  expect(rows(recent)).toHaveLength(30);
  expect(queue().textContent).not.toContain('加载更多');
  expect(queue().querySelector('[aria-label="筛选单据"]')).toBeNull();
  await act(() => navigate('projects'));
  const active = await api.ticket.create({ title: 'Now in progress' });
  await api.ticket.transition({ key: active.key, to: 'in_progress' });
  await act(() => cache.invalidateQueries({ queryKey: ticketListKey, exact: true }));
  await act(() => navigate('work'));
  await wait(() => expect(title()).toBe('Now in progress'));
});

it('selects attention first, preserves the canvas during refresh, and restores the last ticket on re-entry', async () => {
  // Happy DOM does not measure layout. Supply geometry for the actual resize handle.
  let available = 1200;
  const observers = new Map<Element, Set<ResizeObserverCallback>>();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly report: ResizeObserverCallback) {}
    observe(target: Element) {
      if (!observers.has(target)) observers.set(target, new Set());
      observers.get(target)!.add(this.report);
    }
    unobserve(target: Element) { observers.get(target)?.delete(this.report); }
    disconnect() { for (const callbacks of observers.values()) callbacks.delete(this.report); }
  });
  function measureWork(width: number) {
    available = width;
    const target = host.querySelector('#main')!.parentElement!;
    const entry = { target, contentRect: new DOMRect(0, 0, width, 600), borderBoxSize: [] } as unknown as ResizeObserverEntry;
    for (const report of observers.get(target)!) report([entry], {} as ResizeObserver);
  }
  const bounds = (element: HTMLElement) => {
    const width = (available - 1) * Number(host.querySelector<HTMLElement>('#directory')?.style.flexGrow || 0) / 100;
    if (element.id === 'directory') return new DOMRect(0, 0, width, 600);
    if (element.id === 'directory-divider') return new DOMRect(width, 0, 1, 600);
    if (element.id === 'main') return new DOMRect(width + 1, 0, available - 1 - width, 600);
    return new DOMRect(0, 0, available, 600);
  };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) { return bounds(this); });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return bounds(this).width; });
  vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) { return bounds(this).left; });
  const { blocked, active } = TicketBoard.run(dir, false, board => {
    const active = board.create({ title: 'Running report' });
    board.move(active.key, 'in_progress', 'local');
    const blocked = board.create({ title: 'Blocked report' });
    board.move(blocked.key, 'blocked', 'local');
    return { active, blocked };
  });
  await mount();
  await wait(() => expect(title()).toBe('Blocked report'));
  expect(location.search).toBe(`?ticket=${blocked.key}`);
  expect(readRecentTicketKeys()).toEqual([]);
  expect(document.activeElement).toBe(document.body);
  const detail = canvas();
  const page = host.querySelector('[data-page="work"]')!;
  expect(page.closest('#directory')?.parentElement).toBe(detail?.closest('#main')?.parentElement);
  const separator = host.querySelector<HTMLElement>('[role="separator"][aria-label="调整左栏宽度"]')!;
  const width = () => Math.round(bounds(host.querySelector<HTMLElement>('#directory')!).width);
  expect(width()).toBe(260);
  await act(() => { separator.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })); });
  expect(width()).toBeGreaterThan(260);
  Object.defineProperty(separator, 'ariaDisabled', { get: () => separator.getAttribute('aria-disabled') });
  const beforeDrag = width();
  const pointer = (type: string, x: number, buttons: number) => new PointerEvent(type, {
    clientX: x, clientY: 100, button: 0, buttons, pointerType: 'mouse', pointerId: 1, bubbles: true, cancelable: true,
  });
  await act(() => { separator.dispatchEvent(pointer('pointerdown', beforeDrag, 1)); });
  await act(() => { separator.dispatchEvent(pointer('pointermove', beforeDrag - 40, 1)); });
  await act(() => { separator.dispatchEvent(pointer('pointerup', beforeDrag - 40, 0)); });
  const resized = width();
  expect(resized).toBeLessThan(beforeDrag);
  await click(button('收起工作队列'));
  expect(page.closest('[hidden]')).not.toBeNull();
  expect(canvas()).toBe(detail);
  await click(button('展开工作队列'));
  expect(page.closest('[hidden]')).toBeNull();
  expect(width()).toBe(resized);
  const address = location.href;
  await act(() => measureWork(850));
  expect(canvas()).toBe(detail);
  expect(canvas()?.hasAttribute('data-panel-fullscreen')).toBe(true);
  expect(location.href).toBe(address);
  await act(() => measureWork(1200));
  expect(canvas()?.hasAttribute('data-panel-fullscreen')).toBe(false);
  await api.ticket.transition({ key: blocked.key, to: 'todo' });
  await act(() => cache.invalidateQueries({ queryKey: ticketListKey, exact: true }));
  await wait(() => expect(list('需要关注')).toBeNull());
  expect(title()).toBe('Blocked report');
  listFailure = new Error('Device unavailable');
  await act(() => cache.invalidateQueries({ queryKey: ticketListKey, exact: true }));
  expect(cache.getQueryState(ticketListKey)?.error).toBe(listFailure);
  expect(queue().querySelector('[role="status"]')).toBeNull();
  expect(titles('工作中')).toEqual(['Running report']);
  expect(canvas()).toBe(detail);
  listFailure = undefined;
  const running = rows('工作中')[0];
  expectTicketLayout(running, 'regular');
  expect(running.hasAttribute('aria-current')).toBe(false);
  await click(running);
  await wait(() => expect(title()).toBe('Running report'));
  expect(running.getAttribute('aria-current')).toBe('true');
  expect(location.search).toBe(`?ticket=${active.key}`);
  await act(() => navigate('projects'));
  await api.ticket.transition({ key: blocked.key, to: 'blocked' });
  await act(() => cache.invalidateQueries({ queryKey: ticketListKey, exact: true }));
  await act(() => navigate('work'));
  await wait(() => expect(title()).toBe('Running report'));
  expect(list('需要关注')?.textContent).toContain('Blocked report');
  expect(width()).toBe(resized);
  await act(() => root.unmount());
  restoreDetail();
  root = createRoot(host);
  await mount();
  await wait(() => expect(title()).toBe('Running report'));
  expect(width()).toBe(resized);
});

it.each([['needs-review', 'work'], ['tasks', 'work'], ['board', 'projects']])('keeps the ticket from an old /%s link in /%s', async (path, page) => {
  const linked = await api.ticket.create({ title: 'Linked ticket' });
  const other = await api.ticket.create({ title: 'Other attention item' });
  await api.ticket.transition({ key: other.key, to: 'blocked' });
  await mount(`/${path}?ticket=${linked.key}&layout=regular#details`);
  await wait(() => expect(title()).toBe('Linked ticket'));
  expect(location.pathname + location.search + location.hash).toBe(`/${page}?layout=regular&ticket=${linked.key}#details`);
});

it('opens the queue first on a phone, returns to it from detail, and keeps the channel directory accessible', async () => {
  await channels.reconcileProjectChannels(['reports']);
  const active = await api.ticket.create({ title: 'Open this report' });
  await api.ticket.transition({ key: active.key, to: 'in_progress' });
  await mount('/work?layout=compact', 'compact');
  const overlay = () => host.querySelector('.mobile-stack-layer[aria-hidden="false"]');
  expect(overlay()).toBeNull();
  expect(location.search).toBe('?layout=compact');
  const running = rows('工作中')[0];
  expectTicketLayout(running, 'compact');
  await click(running);
  await wait(() => expect(title(overlay())).toBe('Open this report'));
  expect(location.search).toBe(`?layout=compact&ticket=${active.key}`);
  await click(button('返回', overlay()!));
  await wait(() => expect(overlay()).toBeNull());
  expect(titles('工作中')).toEqual(['Open this report']);
  const channelOption = [...host.querySelectorAll<HTMLButtonElement>('nav[aria-label="主导航"] button')].find(element => element.textContent === '频道')!;
  await click(channelOption);
  await wait(() => expect(location.pathname).toBe('/channel'));
  expect(host.textContent).toContain('reports');
});

it('uses the phone activity screen and the system back stack to return to the ticket’s list', async () => {
  const task = await api.ticket.create({ title: 'Completed export' });
  await api.ticket.transition({ key: task.key, to: 'in_progress' });
  TicketBoard.run(dir, false, board => recordMerge(board, task.key));
  await mount('/projects?layout=compact', 'compact');
  expect(button('设置').classList).toContain('size-11');
  expect(button('搜索与跳转').classList).toContain('size-11');
  await click(button('动态'));
  const feed = () => host.querySelector<HTMLElement>('section[aria-label="动态"]');
  const notification = () => [...(feed()?.querySelectorAll('button') ?? [])].find(item => item.textContent?.includes(task.title));
  await wait(() => expect(notification()).toBeTruthy());
  await click(notification()!);
  const overlay = () => host.querySelector('.mobile-stack-layer[aria-hidden="false"]');
  await wait(() => expect(title(overlay())).toBe(task.title));
  expect(feed()).toBeNull();
  expect(location.pathname + location.search).toBe(`/work?layout=compact&ticket=${task.key}`);
  await act(() => history.back());
  expect(overlay()).toBeNull();
  expect(feed()).toBeNull();
  expect(location.pathname + location.search).toBe('/work?layout=compact');
  expect(queue()).toBeTruthy();
  // Wait behind the activity click's asynchronous read mark before removing its workspace.
  await service.activityRead.read();
});

it('resolves a standalone channel decision from the canvas without switching to another task', async () => {
  await channels.reconcileProjectChannels(['reports']);
  const channel = (await channels.getChannelByRootProject('reports'))!;
  const { message } = await api.channel.card.post({ channelId: channel.id, authorId: channel.ownerBotId, authorKind: 'bot',
    card: { kind: 'decision', decisionId: 'format', prompt: 'Choose the format', options: [{ id: 'csv', label: 'CSV' }] } });
  const another = await api.ticket.create({ title: 'Another work item' });
  await api.ticket.transition({ key: another.key, to: 'in_progress' });
  await mount();
  await wait(() => expect(title()).toBe('Choose the format'));
  const decision = rows('需要关注')[0];
  expectTicketLayout(decision, 'regular');
  expect(decision.firstElementChild?.getAttribute('aria-label')).toBe('等待决策');
  const detail = canvas()!;
  const channelLink = detail.querySelector('a')!;
  expect(channelLink.textContent).toBe('在频道中查看');
  expect(channelLink.getAttribute('href')).toBe(`/channel?id=${channel.id}&thread=${message.id}&message=${message.id}`);
  await click([...detail.querySelectorAll('button')].find(element => element.textContent === 'CSV')!);
  await wait(() => expect(list('需要关注')).toBeNull());
  const thread = await api.channel.thread.list({ channelId: channel.id, threadRootId: message.id });
  expect(thread.root.cards?.[0]).toMatchObject({ resolvedOptionId: 'csv' });
  expect(title()).toBe('Choose the format');
  expect(detail.textContent).toContain('此决策当前不可操作');
  await act(() => root.unmount());
  restoreDetail();
  root = createRoot(host);
  await mount(channelLink.getAttribute('href')!);
  await wait(() => expect(canvas()?.textContent).toContain('已决定：CSV'));
  expect(location.search).toBe(`?id=${channel.id}&thread=${message.id}&message=${message.id}`);
});

it('ST-1 shows clock icon, 等待磁盘空间 copy, and GB comparison tooltip for disk-waiting todo tickets in queued group', async () => {
  const gib = 1024 ** 3;
  const waitingDetail = { availableBytes: Math.round(3.2 * gib), requiredBytes: 6 * gib };
  const baseTicket: TicketQueueRow = {
    key: 'DEMO-4', title: 'Export totals', type: 'task', project: 'demo', status: 'todo',
    env: 'alpha', labels: [], priority: 'high', activeSessions: 0, updated_at: new Date().toISOString(),
    waitingReason: 'disk_space', waitingDetail,
  };
  const renderQueue = async (tickets: TicketQueueRow[], offline = false) => {
    const devices = { settled: true, nodes: [{ name: 'alpha', online: !offline, isSelf: false }] };
    await act(() => root.render(<QueryClientProvider client={cache}><WorkQueue work={groupWork(tickets, [], devices)}
      tickets={tickets} generation={generation} devices={devices} api={api} /></QueryClientProvider>));
    return rows('排队中')[0];
  };

  // Unfinished prerequisite takes precedence over disk wait.
  const blockedRow = await renderQueue([
    { ...baseTicket, blockedBy: ['DEMO-1'] },
    { ...baseTicket, key: 'DEMO-1', status: 'in_progress', waitingReason: undefined, waitingDetail: undefined },
  ]);
  expect(blockedRow.firstElementChild?.getAttribute('aria-label')).toBe('等待 DEMO-1');
  expect(blockedRow.textContent).not.toContain('等待磁盘空间');

  // Once prerequisite is archived (or absent), queued row shows disk wait icon, short copy, and tooltip.
  const waitingRow = await renderQueue([
    { ...baseTicket, blockedBy: ['DEMO-1'] },
    { ...baseTicket, key: 'DEMO-1', status: 'done', waitingReason: undefined, waitingDetail: undefined },
  ]);
  expectTicketLayout(waitingRow, 'regular');
  const icon = waitingRow.firstElementChild!;
  expect(icon.querySelector('.lucide-clock.text-muted-foreground')?.getAttribute('width')).toBe('17');
  expect(icon.getAttribute('aria-label')).toBe('等待磁盘空间');
  expect(waitingRow.textContent).toContain('等待磁盘空间');

  const statusText = [...waitingRow.querySelectorAll('span')].find(node => node.textContent === '等待磁盘空间')!;
  expect(statusText).toBeTruthy();

  vi.useFakeTimers();
  await act(async () => {
    for (const type of ['pointerover', 'mouseenter', 'mousemove']) {
      icon.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse' }));
    }
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toBe('等待磁盘空间 · 可用 3.2 GB / 需预留 6.0 GB');
  await act(async () => {
    icon.dispatchEvent(new PointerEvent('pointerleave', { bubbles: true, pointerType: 'mouse' }));
    icon.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(1000);
  });

  await act(async () => {
    for (const type of ['pointerover', 'mouseenter', 'mousemove']) {
      statusText.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse' }));
    }
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toBe('可用 3.2 GB / 需预留 6.0 GB');
  vi.useRealTimers();

  // Offline device hides live disk wait state.
  const offlineRow = await renderQueue([baseTicket], true);
  expect(offlineRow.firstElementChild?.getAttribute('aria-label')).toBe('排队中');
  expect(offlineRow.textContent).not.toContain('等待磁盘空间');

  // Clearing waitingReason returns to ordinary queued circle icon.
  const recoveredRow = await renderQueue([{ ...baseTicket, waitingReason: undefined, waitingDetail: undefined }]);
  expect(recoveredRow.firstElementChild?.getAttribute('aria-label')).toBe('排队中');
  expect(recoveredRow.querySelector('.lucide-circle')).toBeTruthy();
  expect(recoveredRow.textContent).not.toContain('等待磁盘空间');
});
