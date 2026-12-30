// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TicketQueueRow } from '@wrenyard/protocol/workspace';
import { ticketElapsedLabel } from '@wrenyard/protocol/common';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TicketSubtitle } from '../src/renderer/pages/tickets/TicketSubtitle';
import { TicketWorkbench } from '../src/renderer/pages/tickets/TicketWorkbench';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { getSidePanelState, closeSidePanel } from '../src/renderer/lib/side-panel';

type Ticket = WorkspaceResult<'ticket.get'>;
const at = new Date().toISOString();
const base = Date.now();
const changes: WorkspaceResult<'ticket.changes'> = { source: 'worktree', base: '0'.repeat(40), head: 'b'.repeat(40), target: 'rsi', branch: 'wrenyard/1234abcd',
  worktree: { state: 'dirty', uncommitted: 1, untracked: 0 }, totals: { files: 1, additions: 2, deletions: 1 }, fingerprint: 'f'.repeat(16),
  files: [{ path: 'src/app.ts', status: 'modified', additions: 2, deletions: 1 }],
  uncommittedFiles: [{ path: 'src/app.ts', status: 'modified', additions: 2, deletions: 1 }], commits: [] };
const session = { sessionId: 'worker-1', kind: 'router-worker' as const, model: 'fixture/worker', status: 'running' as const,
  createdAt: new Date(base - 60_000).toISOString(), updatedAt: at, round: 2, toolCalls: 12 };
let detail: Ticket;
let cache: QueryClient;
let root: Root;
let host: HTMLDivElement;
let resize: (width: number) => void;
let width = 1200;

function ticket(fields: Partial<Ticket> = {}): Ticket {
  return { key: 'DEM-1', type: 'task', title: 'Build the canvas', status: 'in_progress', project: 'demo', env: 'local', priority: 'high',
    parent: 'DEM-0', story_key: null, assignee: null, reporter: 'local', labels: ['ui'], blocks: [], blocked_by: [], blocked_reason: null,
    resolution: null, description: Array.from({ length: 20 }, (_, index) => `Requirement ${index + 1}`).join('\n\n'), spec_paths: [], spec_tests: [],
    ac: [{ id: 'ac1', title: 'Wide canvas', description: 'Everything is visible', status: 'pending', evidence: [] }],
    attachments: [], comments: [{ id: 'c1', author: 'local', body: 'Please continue.', created_at: at }], history: [],
    sessions: [session], meta: { todo_id: '1234abcd', worktree_id: '1234abcd', candidate_commit: null, attempts: 2 },
    delivery_target: { branch: 'main', isDefault: true }, comment_count: 1,
    spec_summary: { pending: 1, passed: 0, failed: 1, skipped: 0, total: 2 }, created_at: at, updated_at: at, children: [],
    ci: { passed: 1, total: 2, items: [
      { source: 'ticket', command: 'pnpm test', state: 'passed', duration_ms: 1000 },
      { source: 'ticket', command: 'pnpm check', state: 'failed', exit: 1, log_uri: 'ci/failure.log' },
    ] },
    files: [{ id: 'f1', kind: 'upload', name: 'notes.md', uri: 'workspace://notes.md', mime: 'text/markdown', bytes: 100, added_by: 'local', added_at: at }],
    ...fields,
  } as Ticket;
}

function bridge() {
  const invoke = vi.fn(async (method: string) => {
    if (method === 'ticket.session.list') return [session];
    if (method === 'ticket.chat.list') return { activeRuns: [], messages: [
      { id: 'm1', authorId: 'local', authorKind: 'user', authorName: 'You', text: 'The body uses the full row.', createdAt: at },
      { id: 'failed', authorId: 'system', authorKind: 'system', text: 'CI failed', createdAt: at,
        event: { kind: 'ci', failed: { command: 'pnpm check', source: 'ticket', index: 1, exit: 1 } } },
      { id: 'round', authorId: 'system', authorKind: 'system', text: '系统开工', createdAt: at,
        event: { kind: 'round', round: 2, absorbed: [], session: { ...session, title: 'Worker' } } },
    ] };
    if (method === 'ticket.summaries') return [{ ...detail, description: undefined }];
    if (method === 'ticket.ci.log') return { chunks: [], nextCursor: null };
    if (method === 'ticket.update') return detail;
    if (method === 'ticket.changes') return changes;
    if (method === 'project.deliverySettings') return [];
    if (method === 'ticket.get') return detail;
    throw new Error(`Unexpected request ${method}`);
  });
  return createWorkspaceBridge(invoke as never);
}

async function render(nextWidth = width, api = bridge(), layout: ShellLayout = 'regular') {
  width = nextWidth;
  const key = ['workspace', 1, 'ticket', detail.key];
  cache.setQueryData(key, detail);
  if (detail.type === 'task') cache.setQueryData([...key, 'chat'], await api.ticket.chat.list({ key: detail.key }));
  await act(() => root.render(
    <QueryClientProvider client={cache}>
      <LayoutProvider value={layout}>
        <TicketWorkbench api={api} generation={1} ticketKey={detail.key} />
      </LayoutProvider>
    </QueryClientProvider>,
  ));
  await act(() => resize(width));
  return { api, article: host.querySelector('article')! };
}
async function click(element: Element) { await act(() => element.dispatchEvent(new MouseEvent('click', { bubbles: true }))); }

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      if (target.hasAttribute('data-ticket-canvas')) resize = width => this.callback([{ target, contentRect: new DOMRect(0, 0, width, 800) } as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    disconnect() {}
    unobserve() {}
  });
  localStorage.clear();
  closeSidePanel();
  detail = ticket();
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove(); cache.clear(); closeSidePanel();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe('Ticket subtitle', () => {
  it.each([false, true])('copies the full destination of a long branch with merged=%s', async merged => {
    const target = `release/${'long-name-'.repeat(6)}stable`;
    const record = ticket({
      status: merged ? 'done' : 'in_progress',
      delivery_target: { branch: merged ? 'main' : target, isDefault: false },
      meta: { ...detail.meta!, branch: 'wrenyard/preview', merged_branch: merged ? target : null },
    });
    await act(() => root.render(<QueryClientProvider client={cache}><TicketSubtitle ticket={record} api={bridge()} generation={1} /></QueryClientProvider>));
    const delivery = host.querySelector<HTMLButtonElement>('button[data-property="delivery"]')!;
    expect(delivery.textContent).toBe(`${merged ? '已合入' : '交付到'}：${target}`);
    expect(delivery.title).toContain(`工作分支 wrenyard/preview → ${target}`);
    expect(delivery.querySelector(merged ? '.lucide-git-merge' : '.lucide-git-branch')).toBeTruthy();
    expect(delivery.querySelector('.truncate')?.textContent).toBe(target);
    const copy = vi.spyOn(navigator.clipboard, 'writeText');
    await click(delivery);
    await vi.waitFor(() => expect(copy).toHaveBeenCalledExactlyOnceWith(target));
  });

  it('shows a non-interactive badge without a delivery target', async () => {
    await act(() => root.render(<QueryClientProvider client={cache}><TicketSubtitle ticket={ticket({ delivery_target: null })} api={bridge()} generation={1} /></QueryClientProvider>));
    expect(host.querySelector('[data-property="delivery"]')?.textContent).toBe('交付到：无');
    expect(host.querySelector('button[data-property="delivery"]')).toBeNull();
  });

  it('distinguishes yellow warning and red error severity on blocked ticket subtitles with auto-resume hint', async () => {
    const dirtyTarget = ticket({
      status: 'blocked',
      blocked_kind: 'dirty_target',
      blocked_severity: 'warning',
      blocked_reason: '主目录冲突 · main 改动重叠',
      auto_resume: { kind: 'checkout_ready', branch: 'main', paths: ['src/app.ts'] },
    });
    await act(() => root.render(<QueryClientProvider client={cache}><TicketSubtitle ticket={dirtyTarget} api={bridge()} generation={1} /></QueryClientProvider>));
    expect(host.querySelector('[data-property="status"]')?.getAttribute('data-severity')).toBe('warning');
    expect(host.querySelector('[data-property="live"]')?.getAttribute('data-severity')).toBe('warning');
    expect(host.querySelector('[data-property="live"]')?.textContent).toContain('主目录冲突');
    const warnReason = host.querySelector('[data-property="blocked"]')!;
    expect(warnReason.getAttribute('data-severity')).toBe('warning');
    expect(warnReason.className).toContain('text-warning');
    expect(warnReason.textContent).toContain('清理 main 重叠改动（src/app.ts）后自动继续');

    const worktreeError = ticket({
      status: 'blocked',
      blocked_kind: 'worktree_damaged',
      blocked_severity: 'error',
      blocked_reason: '工作树异常 · 目录丢失',
    });
    await act(() => root.render(<QueryClientProvider client={cache}><TicketSubtitle ticket={worktreeError} api={bridge()} generation={1} /></QueryClientProvider>));
    expect(host.querySelector('[data-property="status"]')?.getAttribute('data-severity')).toBe('error');
    expect(host.querySelector('[data-property="live"]')?.getAttribute('data-severity')).toBe('error');
    expect(host.querySelector('[data-property="live"]')?.textContent).toContain('工作树异常');
    const errReason = host.querySelector('[data-property="blocked"]')!;
    expect(errReason.getAttribute('data-severity')).toBe('error');
    expect(errReason.className).toContain('text-destructive');
  });

  it.each([
    { type: 'task' as const, project: 'wrenyard', expectedText: 'WRENYARD', iconName: 'bird', iconClass: '.lucide-bird' },
    { type: 'bug' as const, project: 'gol', expectedText: 'GOL', iconName: 'gamepad-2', iconClass: '.lucide-gamepad-2' },
    { type: 'subtask' as const, project: 'saa', expectedText: 'SAA', iconName: 'compass', iconClass: '.lucide-compass' },
    { type: 'story' as const, project: 'wrenyard', expectedText: 'WRENYARD', iconName: 'bird', iconClass: '.lucide-bird' },
    { type: 'epic' as const, project: '  demo  ', expectedText: 'DEMO', iconName: undefined, iconClass: 'svg' },
  ])('renders uppercase project badge with resolved 12px icon for $type ticket ($project)', async ({ type, project, expectedText, iconName, iconClass }) => {
    const record = ticket({ type, project });
    await act(() => root.render(<QueryClientProvider client={cache}><TicketSubtitle ticket={record} api={bridge()} generation={1} /></QueryClientProvider>));
    const badge = host.querySelector<HTMLElement>('[data-property="project"]')!;
    expect(badge).toBeTruthy();
    expect(badge.getAttribute('data-slot')).toBe('badge');
    expect(badge.textContent).toBe(expectedText);
    expect(badge.getAttribute('title')).toBe(expectedText);
    if (iconName) expect(badge.getAttribute('data-project-icon')).toBe(iconName);
    const svg = badge.querySelector(iconClass)!;
    expect(svg).toBeTruthy();
    expect(svg.getAttribute('width')).toBe('12');
    expect(svg.getAttribute('height')).toBe('12');
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    const label = badge.querySelector('.font-mono')!;
    expect(label.textContent).toBe(expectedText);
    const status = host.querySelector('[data-property="status"]')!;
    const priority = host.querySelector('[data-property="priority"]')!;
    expect(status.compareDocumentPosition(badge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(badge.compareDocumentPosition(priority) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    { type: 'task' as const, project: null },
    { type: 'task' as const, project: '' },
    { type: 'task' as const, project: '   ' },
    { type: 'story' as const, project: null },
    { type: 'epic' as const, project: '' },
  ])('omits project badge when project is empty for $type ticket', async ({ type, project }) => {
    const record = ticket({ type, project });
    await act(() => root.render(<QueryClientProvider client={cache}><TicketSubtitle ticket={record} api={bridge()} generation={1} /></QueryClientProvider>));
    expect(host.querySelector('[data-property="project"]')).toBeNull();
  });
});

describe('Ticket detail canvas', () => {
  it('opens the exact live CI command, follows its output and stops both polls on completion', async ({ onTestFinished }) => {
    vi.useFakeTimers();
    notifyManager.setScheduler(queueMicrotask);
    onTestFinished(() => { vi.useRealTimers(); notifyManager.setScheduler(defaultScheduler); });
    const api = bridge();
    const get = vi.spyOn(api.ticket, 'get');
    const log = vi.spyOn(api.ticket.ci, 'log');
    const command = 'pnpm check';
    const started_at = new Date(Date.now() - 5000).toISOString();
    const log_uri = 'ci/current.log';
    const items: Ticket['ci']['items'] = Array.from({ length: 6 }, () => ({ source: 'ticket', command, state: 'passed' }));
    items.push({ source: 'project', state: 'running', command, started_at, log_uri });
    detail = ticket({ live_stage: { kind: 'project_ci', label: '正在运行项目 CI', started_at, detail: command,
      inspect: { kind: 'ci', index: 6, log_uri } }, ci: { items, passed: 6, total: 7 } });
    const { article } = await render(390, api);
    expect(article.querySelector('ol[aria-label="讨论串消息"] [data-event="live"]')).toBeNull();
    const form = article.querySelector('[data-composer]')!;
    const event = form.parentElement!.querySelector('[data-event="live"]')!;
    const tab = article.querySelector('[role="tab"][id$="-verification"]')!;
    expect(article.querySelector('section[aria-label="当前活动"]')).toBeNull();
    expect(form.parentElement?.classList).toContain('sticky');
    expect(event.nextElementSibling).toBe(form);
    expect(event.querySelector('[data-live]')).toBeTruthy();
    expect(event.textContent).toContain('正在运行项目 CI · pnpm check');
    expect(event.textContent).toContain('5 秒');
    expect(event.querySelector('button')?.textContent).toBe('查看日志');
    expect(tab.querySelector('[data-live]')).toBeTruthy();
    await click(event.querySelector('button')!);
    expect(tab.getAttribute('aria-selected')).toBe('true');
    const row = article.querySelector<HTMLDetailsElement>('[data-ci-index="6"]')!;
    expect(row.open).toBe(true);
    expect(row.textContent).toContain('等待命令输出');
    expect(log).toHaveBeenCalledWith({ key: detail.key, uri: log_uri, cursor: 0 });
    log.mockResolvedValue({ chunks: [{ s: 'out', t: 1, d: 'building' }, { s: 'err', t: 2, d: 'warning' }], expired: false, nextCursor: null });
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await advance(2000);
    expect(row.textContent).toContain('运行中 · 7 秒');
    expect(row.querySelector('pre')?.textContent).toBe('buildingwarning');
    expect(get).toHaveBeenCalledTimes(1);
    const reads = log.mock.calls.length;
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await advance(4000);
    expect(get).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(reads);
    visibility.mockRestore();
    detail = ticket({ ci: { passed: 7, total: 7, items: [...items.slice(0, 6), { source: 'project', command, state: 'passed', duration_ms: 8100, log_uri }] } });
    log.mockResolvedValue({ chunks: [{ s: 'out', t: 3, d: 'finished' }], expired: false, nextCursor: null });
    await advance(2000);
    expect(article.querySelector('[aria-label="当前活动"]')).toBeNull();
    expect(tab.querySelector('[data-live]')).toBeNull();
    expect(row.textContent).toContain('8.1s');
    expect(row.querySelector('pre')?.textContent).toBe('finished');
    get.mockClear(); log.mockClear();
    await advance(6000);
    expect(get).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('counts down above the composer, omits dead discussion buttons and opens valid targets', async ({ onTestFinished }) => {
    vi.useFakeTimers({ now: base });
    onTestFinished(() => vi.useRealTimers());
    detail = ticket({ live_stage: { kind: 'waiting_backoff', label: '等待重试', retry_at: new Date(Date.now() + 9000).toISOString(), inspect: { kind: 'discussion' } } });
    const { article, api } = await render(1200);
    expect(article.querySelector('ol[aria-label="讨论串消息"] [data-event="live"]')).toBeNull();
    const event = article.querySelector('[data-event="live"]')!;
    expect(event.querySelector('svg[data-status-icon="waiting"]')).toBeTruthy();
    expect(event.textContent).toContain('9 秒后重试');
    expect(event.querySelector('button')).toBeNull();
    expect(event.textContent).not.toContain('查看记录');
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(event.textContent).toContain('8 秒后重试');

    // Syncing target branch to worktree shows clear target phrasing without any dead button.
    detail = ticket({ live_stage: { kind: 'rebase', label: '正在同步目标分支到工作树', detail: 'main', inspect: { kind: 'discussion' } } });
    await render(1200, api);
    const rebaseEvent = article.querySelector('[data-event="live"]')!;
    expect(rebaseEvent.textContent).toContain('正在同步目标分支到工作树 · main');
    expect(rebaseEvent.querySelector('button')).toBeNull();

    // Missing CI target index also omits the action button so no dead link is rendered.
    detail = ticket({ live_stage: { kind: 'project_ci', label: '正在运行项目 CI', detail: 'pnpm check', inspect: { kind: 'ci', index: 99, log_uri: 'ci/missing.log' } } });
    await render(1200, api);
    expect(article.querySelector('[data-event="live"] button')).toBeNull();

    // Legacy infrastructure-backoff jargon is replaced with human-friendly copy while quota pauses show exact cause.
    detail = ticket({
      live_stage: { kind: 'waiting_backoff', phase: 'waiting', label: '基础设施退避等待', detail: 'board_locked', retry_at: new Date(Date.now() + 15_000).toISOString() },
    });
    await render(1200, api);
    const sanitized = article.querySelector('[data-event="live"]')!;
    expect(sanitized.textContent).toContain('等待继续');
    expect(sanitized.textContent).not.toContain('基础设施退避');
    expect(sanitized.textContent).not.toContain('board_locked');

    detail = ticket({
      upstream_paused: { reason: 'upstream_paused', pause_kind: 'upstream_quota', pause_detail: 'HTTP 429', paused_at: at, resume_after: new Date(Date.now() + 30_000).toISOString(), count: 1 },
      live_stage: { kind: 'waiting_backoff', phase: 'waiting', label: '模型限流', detail: 'HTTP 429', retry_at: new Date(Date.now() + 30_000).toISOString() },
    });
    await render(1200, api);
    const quotaEvent = article.querySelector('[data-event="live"]')!;
    expect(quotaEvent.querySelector('svg[data-status-icon="waiting"]')).toBeTruthy();
    expect(quotaEvent.textContent).toContain('模型限流 · HTTP 429');
    expect(quotaEvent.textContent).toContain('30 秒后重试');
    const started_at = new Date(Date.now() - 5000).toISOString();
    // The running card ticks from the session's start like the sessions tab; the persistent composer bar opens the live session.
    detail = ticket({ live_stage: { kind: 'worker', label: 'Worker 正在执行', started_at, inspect: { kind: 'session', sessionId: session.sessionId } } });
    await render(1200, api);
    expect(article.querySelector('ol > li[data-event="live"]')).toBeNull();
    const liveBar = article.querySelector('[data-event="live"]')!;
    expect(liveBar.textContent).toContain('执行员正在执行');
    expect(liveBar.querySelector('button')?.textContent).toBe('查看会话');
    const card = article.querySelector<HTMLButtonElement>('ol button[aria-label="编码实施 · 运行中"]')!;
    // Measured from the session's start, never from the later stage start.
    expect(card.textContent).toContain(ticketElapsedLabel(Date.now() - (base - 60_000)));
    expect(card.textContent).not.toContain('5 秒');
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(card.textContent).toContain(ticketElapsedLabel(Date.now() - (base - 60_000)));
    await click(liveBar.querySelector('button')!);
    expect(getSidePanelState()).toMatchObject({ view: 'transcript', sessionId: session.sessionId });
  });
  it('unifies router live stage and ticket Bot status directly above the sticky composer', async () => {
    detail = ticket({ live_stage: { kind: 'ticket_bot', label: '单据助手正在处理' } });
    const { article, api } = await render(390);
    const form = article.querySelector('[data-composer]')!;
    expect(form.parentElement?.classList).toContain('sticky');
    expect(form.previousElementSibling?.textContent).toBe('单据助手 · 正在思考…');
    expect(article.querySelector('[data-event="live"], [aria-label="Thread"] [data-bot-activity]')).toBeNull();
    const chat = await api.ticket.chat.list({ key: detail.key });
    const list = vi.spyOn(api.ticket.chat, 'list').mockResolvedValue({ ...chat, activeRuns: [
      { botId: 'ticket-bot', status: 'typing', startedAt: at, updatedAt: at },
    ] });
    await render(390, api);
    expect(article.querySelectorAll('[data-bot-activity]')).toHaveLength(1);
    expect(form.previousElementSibling?.textContent).toBe('单据助手 · 正在输入…');
    expect(form.previousElementSibling?.querySelector('[data-live]')).toBeTruthy();
    expect(form.previousElementSibling?.className).toContain('overflow-hidden');
    expect(form.previousElementSibling?.querySelector('span.truncate')?.getAttribute('title')).toBe('单据助手 · 正在输入…');

    // Dynamic activity detail renders live tool progress above the composer on mobile and desktop.
    list.mockResolvedValue({ ...chat, activeRuns: [
      { botId: 'ticket-bot', status: 'typing', detail: '正在查看单据…', startedAt: at, updatedAt: at },
    ] });
    await render(390, api);
    expect(form.previousElementSibling?.textContent).toBe('单据助手 · 正在查看单据…');
    expect(form.previousElementSibling?.querySelector('span.truncate')?.getAttribute('title')).toBe('单据助手 · 正在查看单据…');

    detail = ticket({ live_stage: { kind: 'preflight', label: '正在准备工作树', detail: 'main' } });
    list.mockResolvedValue({ ...chat, activeRuns: [
      { botId: 'ticket-bot', status: 'typing', detail: '正在阅读文档…', startedAt: at, updatedAt: at },
    ] });
    await render(1200, api);
    expect(article.querySelector('ol [data-event="live"]')).toBeNull();
    const stickyFooter = form.parentElement!;
    expect(stickyFooter.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(stickyFooter.querySelector('[data-event="live"]')?.textContent).toBe('正在准备工作树 · main');
    expect(article.querySelector('[data-bot-activity]')).toBeNull();
    expect(form.previousElementSibling?.getAttribute('data-event')).toBe('live');

    detail = ticket({
      live_stage: { kind: 'project_ci', phase: 'merging', label: '正在运行交付校验', detail: 'pnpm check', inspect: { kind: 'ci', index: 0 } },
      ci: {
        items: [{ command: 'pnpm check', source: 'project', state: 'running', started_at: at }],
        passed: 0,
        total: 1,
      },
    });
    list.mockResolvedValue({ ...chat, activeRuns: [
      { botId: 'ticket-bot', status: 'typing', detail: '正在交付单据…', startedAt: at, updatedAt: at },
    ] });
    await render(1200, api);
    expect(stickyFooter.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(stickyFooter.querySelector('[data-event="live"]')?.textContent).toContain('正在运行交付校验 · pnpm check');
    expect(stickyFooter.querySelector('[data-event="live"] button')?.textContent).toBe('查看日志');
    expect(article.querySelector('[data-bot-activity]')).toBeNull();

    list.mockResolvedValue(chat);
    await render(1200, api);
    expect(article.querySelector('[data-bot-activity]')).toBeNull();
    expect(form.previousElementSibling?.getAttribute('data-event')).toBe('live');
  });

  it('shows a full description, stacked discussion, ordered sections and remembered disclosure state', async () => {
    const { article } = await render(1200);
    expect(article.querySelectorAll('[aria-label="描述"] p')).toHaveLength(20);
    expect(article.querySelector('[aria-label="完整描述"], [aria-label="属性"], [role="tablist"]')).toBeNull();
    const message = article.querySelector('[data-message-id="m1"]')!;
    expect(message.className).toContain('flex-col');
    expect(message.querySelector('.channel-message-text')?.textContent).toBe('The body uses the full row.');
    await act(async () => vi.waitFor(() => expect(article.querySelector('[data-section="变更"] button[title="src/app.ts"]')?.textContent).toBe('app.ts+2−1')));
    expect(Array.from(article.querySelectorAll('[role="complementary"] details[data-section]'), row => row.getAttribute('aria-label'))).toEqual([
      '变更', '自动化测试', '附件', '会话', '相关单据',
    ]);
    expect(article.querySelector('[role="complementary"]')?.className).not.toContain('border');
    const sessionRow = article.querySelector('[data-session-id="worker-1"]')!;
    expect(sessionRow.textContent).toContain('编码实施');
    const sessionIdentity = sessionRow.querySelector('[data-slot="session-identity"]')!;
    expect(sessionIdentity.querySelector('[data-client-icon="pi"]')?.getAttribute('aria-label')).toBe('Pi');
    expect(sessionIdentity.querySelector('[data-slot="session-model"]')?.textContent).toBe('Worker');
    expect(sessionIdentity.querySelector('[data-slot="session-model"]')?.getAttribute('title')).toBe('Pi · Worker');
    expect(sessionIdentity.textContent).not.toContain('次工具');
    const workerTools = sessionRow.querySelector('[data-slot="session-tool-calls"]')!;
    expect(workerTools.textContent).toBe('12');
    expect(workerTools.getAttribute('aria-label')).toBe('12 次工具调用');
    expect(workerTools.getAttribute('title')).toBe('12 次工具调用');
    expect(sessionRow.textContent).not.toContain('第 2 轮');
    expect(sessionRow.querySelector('[data-session-running]')).toBeTruthy();
    const failed = article.querySelectorAll<HTMLDetailsElement>('[data-ci-command]')[0];
    expect(failed.querySelector('summary')?.textContent).toContain('pnpm check');
    expect(failed.open).toBe(true);
    const section = article.querySelector<HTMLDetailsElement>('[role="complementary"] [aria-label="会话"]')!;
    await click(section.querySelector('summary')!);
    expect(localStorage.getItem('wrenyard.ticket.section.会话')).toBe('closed');
    await act(() => root.render(null));
    await render(1200);
    expect(host.querySelector<HTMLDetailsElement>('[role="complementary"] [aria-label="会话"]')?.open).toBe(false);
  });

  it('reduces every non-running session state to an idle indicator', async () => {
    const rows = [session, ...(['queued', 'completed', 'failed', 'interrupted'] as const).map((status, index) => ({
      ...session, sessionId: `worker-${status}-${index}`, status,
    }))];
    detail = ticket({ sessions: rows });
    const api = bridge();
    vi.spyOn(api.ticket.session, 'list').mockResolvedValue(rows);
    const { article } = await render(1200, api);
    const records = article.querySelector('[aria-label="会话记录"]')!;
    expect(records.querySelectorAll('[data-session-running]')).toHaveLength(1);
    expect(records.querySelectorAll('[aria-label="空闲"]')).toHaveLength(4);
    expect(records.querySelector('[aria-label="已完成"], [aria-label="失败"], [aria-label="排队中"], [aria-label="未完成"], [aria-label="任务暂停"]')).toBeNull();
  });
  it('groups unique children by role and reorders execution tickets when live summaries arrive', async () => {
    const base: TicketQueueRow = { key: 'DEM-0', title: 'Plan', type: 'epic', status: 'backlog', project: 'demo',
      env: 'local', priority: 'high', labels: [], updated_at: at, activeSessions: 0 };
    const rows: TicketQueueRow[] = [base,
      { ...base, key: 'DEM-2', title: 'Draw the canvas', type: 'task', status: 'in_progress', activeKind: 'agent' },
      { ...base, key: 'DEM-3', title: 'Verify', type: 'bug', status: 'in_progress', activeKind: 'ci' },
      { ...base, key: 'DEM-4', title: 'Save', type: 'subtask', status: 'done', activeKind: 'bot' },
      { ...base, key: 'DEM-5', title: 'Print', type: 'task', status: 'cancelled' },
      { ...base, key: 'DEM-6', title: 'Share', type: 'task', status: 'blocked' },
      { ...base, key: 'DEM-7', title: 'Export', type: 'task', status: 'todo' },
      { ...base, key: 'DEM-8', title: 'Approve', type: 'task', status: 'in_progress', reviewNeeded: true,
        decision: { channelId: 'channel', threadRootId: 'choice', messageId: 'choice', cardIndex: 0 } },
      { ...base, key: 'DEM-9', title: 'More formats', type: 'story', status: 'done' },
      { ...base, key: 'DEM-10', title: 'Prepare', type: 'task', status: 'done' },
    ];
    const [epic, draw, verify, save, print, share, exportTask, approve, formats, prepare] = rows;
    const story = ticket(formats);
    detail = ticket({ type: 'story', blocked_by: [prepare.key], children: [story, ticket(draw), story, ticket(approve)],
      story_tasks: [draw, verify, save, print, share, exportTask].map(row => ({ ...row, parent: 'DEM-1', description: '', status: 'todo' })) });
    const api = bridge();
    const pending = Promise.withResolvers<TicketQueueRow[]>();
    vi.spyOn(api.ticket, 'summaries').mockReturnValue(pending.promise);
    const { article } = await render(1200, api);
    const related = article.querySelector('[data-section="相关单据"]')!;
    const buttons = () => [...related.querySelectorAll('li > button:first-child')];
    expect([...related.querySelectorAll('h4')].map(el => el.textContent)).toEqual(['执行任务7', '子 Story1', '父单与依赖2']);
    expect(related.querySelector('details')).toBeNull();
    expect(buttons()).toHaveLength(rows.length);
    expect(buttons()[0].textContent).toContain(draw.title);
    expect(buttons()[0].querySelector('svg[aria-label="任务"]')).toBeTruthy();
    for (const button of buttons()) {
      expect(button.firstElementChild?.classList).toContain('size-6');
      expect(button.firstElementChild?.classList).toContain('shrink-0');
    }
    pending.resolve(rows);
    await act(async () => vi.waitFor(() => expect(buttons()[0].textContent).toContain('待验收')));
    expect(buttons().map(button => button.firstElementChild?.getAttribute('aria-label'))).toEqual([
      '等待决策', '编码中', '交付中', '受阻', '已完成', '排队中', '已取消', '已完成', '未启动', '已完成',
    ]);
    const ordered = [approve, draw, verify, share, save, exportTask, print, formats, epic, prepare];
    const labels = { epic: '史诗', story: 'Story', task: '任务', bug: '缺陷', subtask: '子任务' };
    buttons().forEach((button, index) => {
      const row = ordered[index];
      expect(button.children).toHaveLength(2);
      const [icon, text] = button.children;
      expect(icon.classList).toContain('grid');
      expect(icon.classList).toContain('size-6');
      expect(icon.classList).toContain('shrink-0');
      expect(icon.classList).toContain('place-items-center');
      expect(icon.querySelector('svg')?.getAttribute('width')).toBe('17');
      const [title, subtitle] = text.children;
      expect(title.getAttribute('title')).toBe(row.title);
      expect(title.classList).toContain('truncate');
      expect(subtitle.querySelector('svg')?.getAttribute('aria-label')).toBe(row.type === 'story' ? '故事' : labels[row.type]);
      expect(subtitle.children[1].textContent).toBe(labels[row.type]);
      expect(subtitle.textContent).toContain(`${labels[row.type]}·${row.key}`);
      expect(subtitle.textContent).not.toContain('子单');
    });
    expect(related.querySelector('[aria-label="父单与依赖"]')?.textContent).toMatch(/父单.*被阻塞/);
    expect([...related.querySelectorAll('li > button[aria-label]')].map(button => button.getAttribute('aria-label'))).toEqual([
      '查看 DEM-8 的验收证据', '查看 DEM-4 的验收证据',
    ]);
  });

  it('aligns attachment rows with related ticket group headings and rows on a shared inset and icon slot', async () => {
    const parentRow: TicketQueueRow = { key: 'DEM-0', title: 'Parent epic', type: 'epic', status: 'in_progress', project: 'demo',
      env: 'local', priority: 'high', labels: [], updated_at: at, activeSessions: 0 };
    const api = bridge();
    vi.spyOn(api.ticket, 'summaries').mockResolvedValue([parentRow]);
    const { article } = await render(1200, api);
    const attachmentButton = article.querySelector<HTMLButtonElement>('[data-section="附件"] [aria-label="附件文件"] li > button')!;
    const relatedSection = article.querySelector('[data-section="相关单据"]')!;
    const relatedHeading = relatedSection.querySelector<HTMLHeadingElement>('h4')!;
    const relatedButton = relatedSection.querySelector<HTMLButtonElement>('li > button:first-child')!;

    await act(async () => vi.waitFor(() => expect(relatedButton.firstElementChild?.getAttribute('aria-label')).toBeTruthy()));

    for (const element of [attachmentButton, relatedHeading, relatedButton]) {
      expect(element.classList).toContain('px-1');
      expect(element.classList).not.toContain('px-2');
    }
    for (const button of [attachmentButton, relatedButton]) {
      expect(button.classList).toContain('gap-2');
      const iconSlot = button.firstElementChild!;
      expect(iconSlot.classList).toContain('grid');
      expect(iconSlot.classList).toContain('size-6');
      expect(iconSlot.classList).toContain('shrink-0');
      expect(iconSlot.classList).toContain('place-items-center');
    }
  });

  it.each([false, true])('opens a related task on the requested narrow tab with shortcut=%s', async shortcut => {
    const task = ticket({ key: 'DEM-2', status: 'done', title: 'Export' });
    detail = ticket({ type: 'story', parent: null, children: [task] });
    const { article, api } = await render(390);
    const related = article.querySelector('[data-section="相关单据"]')!;
    expect(related.querySelectorAll('h4')).toHaveLength(1);
    const evidence = related.querySelector('[aria-label="查看 DEM-2 的验收证据"]')!;
    expect(evidence.classList).toContain('size-11');
    await click(shortcut ? evidence : related.querySelector('li > button')!);
    const target = getSidePanelState().stack.at(-1)!.target!;
    expect(target).toMatchObject({ view: 'ticket', ticketKey: task.key, generation: 1 });
    cache.setQueryData(['workspace', 1, 'ticket', task.key], task);
    await act(() => root.render(<QueryClientProvider client={cache}>{renderPanelContent(target, api)}</QueryClientProvider>));
    await act(() => resize(390));
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toMatch(/^讨论/);
    if (shortcut) expect(host.querySelector('[role="tabpanel"][id$="-verification-panel"]')).toBeNull();
  });

  it('shows unfinished prerequisites from the open ticket and other summaries in the waiting icon', async () => {
    detail = ticket({ parent: null, blocks: ['DEM-2'] });
    const api = bridge();
    const row: TicketQueueRow = { key: 'DEM-2', title: 'Export', type: 'task', status: 'todo', project: 'demo',
      env: 'local', priority: 'high', labels: [], updated_at: at, activeSessions: 0, blockedBy: ['DEM-1', 'DEM-3'] };
    let other: TicketQueueRow = { ...row, key: 'DEM-3', status: 'in_progress', blockedBy: [] };
    vi.spyOn(api.ticket, 'summaries').mockImplementation(async filter => [row, other].filter(item => filter?.keys?.includes(item.key)));
    const { article } = await render(1200, api);
    const button = article.querySelector('[aria-label="父单与依赖"] button')!;
    await act(async () => vi.waitFor(() => expect(button.firstElementChild?.getAttribute('aria-label')).toBe('等待 DEM-1、DEM-3')));
    other = { ...other, status: 'done' };
    await act(async () => cache.invalidateQueries({ queryKey: ['workspace', 1, 'ticket-summaries'] }));
    await act(async () => vi.waitFor(() => expect(button.firstElementChild?.getAttribute('aria-label')).toBe('等待 DEM-1')));
    expect(button.textContent).toContain('任务·DEM-2· 阻塞');
    await click(button);
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: row.key });
  });

  it('omits an empty attachments section when upload is unavailable', async () => {
    detail = ticket({ files: [], attachments: [], project: null, labels: [] });
    const api = bridge();
    Reflect.deleteProperty(api.ticket.attachment, 'upload');
    const { article } = await render(1200, api);
    expect(article.querySelector('[data-section="附件"]')).toBeNull();
  });

  it('keeps all six narrow tabs flat and only stretches the discussion column', async () => {
    detail = ticket({ description: '' });
    cache.setQueryData(['workspace', 1, 'ticket', detail.key, 'changes'], changes);
    const { article } = await render(600);
    const column = article.querySelector('[aria-label="单据详情分页"]')!.parentElement!;
    expect(article.querySelector('[id$="-discussion-panel"] details')).toBeNull();
    for (const tab of ['sessions', 'verification', 'changes', 'attachments', 'related']) {
      await click(article.querySelector(`[role="tab"][id$="-${tab}"]`)!);
      const panel = column.nextElementSibling!;
      expect(panel.id).toBe(`ticket-${detail.key}-${tab}-panel`);
      expect(panel.querySelector('details:not([data-ci-command])')).toBeNull();
      if (tab === 'changes') expect(panel.querySelector('[data-section="变更"]')).toBeTruthy();
      if (tab === 'attachments') expect(panel.querySelector('[data-section="附件"]')).toBeTruthy();
      if (tab === 'related') {
        expect(panel.querySelector('[data-section="相关单据"]')).toBeTruthy();
        expect(panel.querySelector('[data-section="标签"]')).toBeNull();
      }
    }
    expect(article.querySelector('[data-label-row]')).toBeTruthy();
    await click(article.querySelector('[role="tab"][id$="-discussion"]')!);
    expect(column.classList).toContain('flex-1');
  });

  it('shows concise empty states on each split tab', async () => {
    detail = ticket({ description: '', parent: null, meta: null, files: [], labels: [], children: [], sessions: [], ci: { items: [], passed: 0, total: 0 } });
    const api = bridge();
    Reflect.deleteProperty(api.ticket.attachment, 'upload');
    vi.spyOn(api.ticket.session, 'list').mockResolvedValue([]);
    const { article } = await render(390, api);
    const cases = [['sessions', '无'], ['verification', '无'], ['changes', '暂无变更'], ['attachments', '暂无附件'], ['related', '暂无相关单据']] as const;
    for (const [tab, empty] of cases) {
      await click(article.querySelector(`[role="tab"][id$="-${tab}"]`)!);
      expect(article.querySelector(`[id$="-${tab}-panel"]`)?.textContent).toContain(empty);
    }
  });
  it('uses six narrow tabs and reveals failed checks and sessions from the discussion', async () => {
    const { article } = await render(600);
    expect(Array.from(article.querySelectorAll('[role="tab"]'), tab => tab.textContent)).toEqual(['讨论3', '会话1', '测试', '变更', '附件', '相关单据']);
    expect(article.querySelector('[role="complementary"]')).toBeNull();
    const failed = Array.from(article.querySelectorAll('button')).find(button => button.textContent?.includes('CI failed'))!;
    await click(failed);
    expect(article.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('测试');
    expect(document.activeElement?.getAttribute('title')).toBe('pnpm check');
    expect(document.activeElement?.closest('details')?.open).toBe(true);
    await click(article.querySelector('[role="tab"][id$="-discussion"]')!);
    await click(article.querySelector('button[aria-label="编码实施 · 运行中"]')!);
    expect(article.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('会话1');
    const panel = article.querySelector('[role="tabpanel"][id$="-sessions-panel"]')!;
    expect(panel.querySelector('[data-session-id="worker-1"]')).toBeTruthy();
    expect(panel.querySelector('summary')).toBeNull();
    expect(getSidePanelState()).toMatchObject({ view: 'transcript', sessionId: 'worker-1' });
  });

  it('constrains long commands and wraps full evidence descriptions in the narrow verification tab', async () => {
    const command = `node -e "console.log('${'x'.repeat(300)}')"`;
    const description = `Check the screenshot at ${'a'.repeat(240)}.png and verify the right edge.`;
    detail.ci.items[0].command = command;
    detail.ac![0].description = description;
    const { article } = await render(320);
    await click(article.querySelector('[role="tab"][id$="-verification"]')!);
    const panel = article.querySelector('[id$="-verification-panel"]')!;
    expect(panel.querySelector('details[data-section]')).toBeNull();
    const sections = [...panel.querySelectorAll('section[data-section]')];
    expect(sections.map(section => section.querySelector('h3')?.textContent)).toEqual(['自动化测试1/2']);
    for (const section of sections) expect(section.classList).toContain('contain-inline-size');
    const row = panel.querySelector('[data-ci-index="0"]')!;
    expect(row.classList).toContain('min-w-0');
    expect(row.querySelector('summary')?.classList).toContain('w-full');
    const code = row.querySelector('code')!;
    expect(code.textContent).toBe(command);
    expect(code.classList).toContain('truncate');
    expect(code.classList).toContain('min-w-0');
    const text = article.querySelector('[aria-label="验收条目"] article header p')!;
    expect(text.textContent).toBe(description);
    expect(text.classList).toContain('wrap-anywhere');
    expect(text.className).not.toMatch(/line-clamp|truncate/);
  });

  it('uses one unified page scroller across breakpoints and clears unread messages only after scrolling', async ({ onTestFinished }) => {
    notifyManager.setScheduler(queueMicrotask);
    onTestFinished(() => notifyManager.setScheduler(defaultScheduler));
    cache.setDefaultOptions({ queries: { staleTime: Infinity } });
    // happy-dom does not load utility styles or measure the overflowing discussion.
    const style = document.head.appendChild(document.createElement('style'));
    onTestFinished(() => style.remove());
    style.textContent = '.overflow-y-auto { overflow-y: auto }';
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('overflow-y-auto') ? 1200 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    const { article } = await render(600);
    const thread = article.querySelector<HTMLElement>('[aria-label="Thread"]')!;
    const scroller = () => thread.closest<HTMLElement>('.overflow-y-auto')!;
    const outer = scroller();
    const chatKey = ['workspace', 1, 'ticket', detail.key, 'chat'];
    const unread = () => [...thread.querySelectorAll('button')].find(button => button.textContent?.includes('条新消息'));
    async function receive(id: string) {
      const chat = cache.getQueryData<WorkspaceResult<'ticket.chat.list'>>(chatKey)!;
      await act(async () => {
        cache.setQueryData(chatKey, { ...chat, messages: [...chat.messages, { ...chat.messages[0], id }] });
      });
    }
    await receive('m2');
    expect(unread()?.textContent).toContain('1 条新消息');
    await act(() => resize(1200));
    expect(scroller()).toBe(outer);
    expect(article.querySelectorAll('.overflow-y-auto')).toHaveLength(1);
    const blocked = vi.spyOn(outer, 'scrollTop', 'set').mockImplementation(() => {});
    await click(unread()!);
    expect(blocked).toHaveBeenCalledWith(outer.scrollHeight);
    expect(unread()).toBeTruthy();
    blocked.mockRestore();
    await click(unread()!);
    expect(outer.scrollTop).toBeGreaterThanOrEqual(800);
    expect(unread()).toBeUndefined();

    await act(() => resize(600));
    expect(scroller()).toBe(outer);
    outer.scrollTop = 0;
    await act(() => outer.dispatchEvent(new Event('scroll')));
    await receive('m3');
    expect(unread()?.textContent).toContain('1 条新消息');
    outer.scrollTop = 800;
    await act(() => outer.dispatchEvent(new Event('scroll')));
    expect(unread()).toBeUndefined();
  });

  it('keeps the draft, selected tab and disclosure state across the breakpoint', async () => {
    const { article } = await render(600);
    const textarea = article.querySelector('textarea')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'Unsent draft');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(article.querySelector('[role="tab"][id$="-verification"]')!);
    await act(() => resize(880));
    const checks = article.querySelector<HTMLDetailsElement>('details[aria-label="自动化测试"]')!;
    await click(checks.querySelector('summary')!);
    expect(article.querySelector('details[aria-label="验收证据"]')).toBeNull();
    expect(host.querySelector('[role="complementary"]')).toBeTruthy();
    expect(host.querySelector('textarea')).toBe(textarea);
    expect(textarea.value).toBe('Unsent draft');
    expect(host.querySelector<HTMLDetailsElement>('[aria-label="自动化测试"]')?.open).toBe(false);
    await act(() => resize(864));
    expect(host.querySelector('[role="tablist"]')).toBeNull();
    await act(() => resize(863));
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('测试');
    expect(host.querySelector('section[aria-label="自动化测试"] [data-ci-command]')).toBeTruthy();
    await act(() => resize(880));
    expect(host.querySelector<HTMLDetailsElement>('details[aria-label="自动化测试"]')?.open).toBe(false);
    expect(host.querySelector('textarea')?.value).toBe('Unsent draft');
  });

  it.each((['backlog', 'in_progress', 'done'] as const).flatMap(status => [390, 1200].map(size => [status, size] as const)))(
    'has no discussion, composer or tabs on a %s Story with comments at %ipx', async (status, size) => {
      detail = ticket({ type: 'story', status, meta: null, story_key: null });
      const api = bridge();
      const list = vi.spyOn(api.ticket.chat, 'list');
      const { article } = await render(size, api);
      expect(article.querySelector('[role="tablist"], [aria-label="讨论"], [aria-label="Thread"], [data-composer], textarea')).toBeNull();
      expect(article.textContent).not.toMatch(/讨论|Please continue\./);
      expect(Array.from(article.querySelectorAll('[data-section]'), row => row.getAttribute('aria-label'))).toEqual(['附件', '会话', '相关单据']);
      expect(list).not.toHaveBeenCalled();
    });

  it('reads the first prompt for a manual session title from the beginning, without fetching worker logs', async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const manual = { ...session, kind: 'manual' as const, sessionId: 'manual' };
    detail = ticket({ sessions: [session, manual] });
    const api = bridge();
    vi.spyOn(api.ticket.session, 'list').mockResolvedValue([session, manual]);
    const events = vi.spyOn(api.ticket.session, 'events').mockResolvedValue({
      events: ['Check the layout', 'Follow up'].map(content => ({ type: 'message_end', message: { role: 'user', content } })),
      offsets: [0, 100], startCursor: 0, nextCursor: 200, atStart: true,
    });
    const { article } = await render(1200, api);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(events).toHaveBeenCalledOnce();
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'manual', direction: 'forward', cursor: 0 }));
    expect(article.querySelector('[data-session-id="manual"]')?.textContent).toContain('Check the layout');
  });

  // Source: planner slot and durable Story sync spec, part 3. A Story lists its planner session under the planner role.
  it('lists the running planner session of a Story with its tool calls and opens its transcript', async () => {
    const recorded = { sessionId: 'planner-1', kind: 'planner' as const, model: 'fixture/planner', status: 'running' as const,
      createdAt: new Date(Date.now() - 60_000).toISOString(), updatedAt: at };
    detail = ticket({ type: 'story', status: 'in_progress', sessions: [recorded], comments: [], meta: null, story_key: null,
      live_stage: { kind: 'planner', label: '规划员正在拆解任务', inspect: { kind: 'session', sessionId: recorded.sessionId } } });
    const invoke = vi.fn(async (method: string) => {
      if (method === 'ticket.session.list') return [{ ...recorded, toolCalls: 5 }];
      if (method === 'ticket.get') return detail;
      if (method === 'project.deliverySettings') return [];
      if (method === 'ticket.summaries') return [{ ...detail, description: undefined }];
      throw new Error(`Unexpected request ${method}`);
    });
    const { article } = await render(1200, createWorkspaceBridge(invoke as never));
    expect(invoke.mock.calls.map(call => call[0])).toContain('ticket.session.list');
    expect(invoke.mock.calls.map(call => call[0])).not.toContain('ticket.chat.list');
    const row = article.querySelector('[data-session-id="planner-1"]')!;
    expect(row.textContent).toContain('规划拆单');
    const plannerIdentity = row.querySelector('[data-slot="session-identity"]')!;
    expect(plannerIdentity.querySelector('[data-client-icon="pi"]')?.getAttribute('aria-label')).toBe('Pi');
    expect(plannerIdentity.querySelector('[data-slot="session-model"]')?.textContent).toBe('Planner');
    expect(plannerIdentity.querySelector('[data-slot="session-model"]')?.getAttribute('title')).toBe('Pi · Planner');
    expect(row.querySelector('[data-slot="session-metrics"]')?.textContent).toMatch(/1 分 \d+ 秒/);
    expect(row.querySelector('[data-slot="session-tool-calls"]')?.textContent).toBe('5');
    expect(row.querySelector('[data-slot="session-tool-calls"]')?.getAttribute('aria-label')).toBe('5 次工具调用');
    expect(row.textContent).not.toContain('Worker');
    expect(row.querySelector('[data-session-running]')).toBeTruthy();
    expect(article.querySelector('[aria-label="讨论"], [data-event="live"]')).toBeNull();
    expect(article.querySelector('[data-composer]')).toBeNull();
    await click(row.querySelector('button')!);
    expect(getSidePanelState()).toMatchObject({ view: 'transcript', sessionId: 'planner-1' });
  });

  it.each(['epic', 'story', 'task', 'bug', 'subtask'] as Ticket['type'][])('renders the editable label row for %s', async type => {
    detail = ticket({ type, labels: ['ui'], ...(type === 'story' ? { status: 'backlog' } : {}) });
    const { article } = await render(390);
    const row = article.querySelector<HTMLElement>('[data-label-row]')!;
    expect(row.firstElementChild?.getAttribute('aria-label')).toBe('添加标签');
    expect(row.querySelector('[data-slot="badge"]')?.textContent).toContain('ui');
    expect(article.querySelector('[data-section="标签"]')).toBeNull();
  });
  it('adds and removes labels with the existing ticket update operation', async () => {
    const { api, article } = await render(1200);
    const spy = vi.spyOn(api.ticket, 'update');
    await click(article.querySelector('button[aria-label="添加标签"]')!);
    const input = article.querySelector<HTMLInputElement>('input[aria-label="新标签"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'canvas');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(() => input.closest('form')!.requestSubmit());
    expect(spy).toHaveBeenCalledWith({ key: 'DEM-1', addLabels: ['canvas'] });
    await click(article.querySelector('button[aria-label="删除标签 ui"]')!);
    expect(spy).toHaveBeenCalledWith({ key: 'DEM-1', removeLabels: ['ui'] });
  });

  // Gate h19: a label change keeps its refresh in flight; the next edit must not wait for it.
  it('removes a label while the refresh of an earlier label change is still in flight', async () => {
    const api = bridge();
    const read = api.ticket.get;
    let slow = false;
    vi.spyOn(api.ticket, 'get').mockImplementation(async (params, signal) => {
      if (slow) await new Promise(resolve => setTimeout(resolve, 40));
      return read(params, signal);
    });
    const { article } = await render(1200, api);
    const update = vi.spyOn(api.ticket, 'update');
    slow = true;
    await click(article.querySelector('button[aria-label="添加标签"]')!);
    const input = article.querySelector<HTMLInputElement>('input[aria-label="新标签"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'canvas');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(() => input.closest('form')!.requestSubmit());
    expect(update).toHaveBeenCalledWith({ key: 'DEM-1', addLabels: ['canvas'] });
    const remove = article.querySelector<HTMLButtonElement>('button[aria-label="删除标签 ui"]')!;
    expect(remove.disabled).toBe(false);
    await click(remove);
    await vi.waitFor(() => expect(update).toHaveBeenCalledWith({ key: 'DEM-1', removeLabels: ['ui'] }));
  });

  it('displays compact icon metrics, todo hover preview on desktop, and omits todos for plain Pi sessions', async () => {
    const steps = [
      { title: '盘点会话摘要缓存', status: 'done' as const },
      { title: '图标化待办与工具数', status: 'done' as const },
      { title: '实现悬停待办清单卡片', status: 'in_progress' as const },
      { title: '补充失败态示例', status: 'failed' as const },
      { title: '跳过旧版兼容路径', status: 'skipped' as const },
      { title: '补充端到端验收截图', status: 'pending' as const },
    ];
    const withPlan = {
      ...session,
      sessionId: 'worker-plan',
      model: 'acp:agy/gemini-helium',
      toolCalls: 14,
      plan: { completed: 2, total: 6, current: '实现悬停待办清单卡片', steps },
    };
    const withoutPlan = {
      ...session,
      sessionId: 'reviewer-no-plan',
      kind: 'reviewer' as const,
      focus: 'code' as const,
      model: 'magpie/group/astra-6.3',
      status: 'completed' as const,
      elapsedMs: 42_000,
      toolCalls: 6,
    };
    detail = ticket({
      sessions: [withPlan, withoutPlan],
      live_stage: {
        kind: 'worker',
        label: 'Worker 正在执行',
        detail: 'acp:agy/gemini-helium',
        plan: withPlan.plan,
        started_at: new Date(base - 30_000).toISOString(),
        inspect: { kind: 'session', sessionId: withPlan.sessionId },
      },
    });
    const api = bridge();
    vi.spyOn(api.ticket.session, 'list').mockResolvedValue([withPlan, withoutPlan]);
    const { article } = await render(1200, api);

    const planRow = article.querySelector('[data-session-id="worker-plan"]')!;
    const planIdentity = planRow.querySelector('[data-slot="session-identity"]')!;
    expect(planIdentity.textContent).toBe('编码实施执行员·Helium');
    expect(planIdentity.querySelector('[data-client-icon="agy"]')?.getAttribute('aria-label')).toBe('Antigravity');
    expect(planIdentity.querySelector('[data-slot="session-model"]')?.getAttribute('title')).toBe('Antigravity · Helium');
    const planMetrics = planRow.querySelector('[data-slot="session-metrics"]')!;
    expect(planMetrics.textContent).not.toContain('步');
    expect(planMetrics.textContent).not.toContain('次工具');
    const todoTrigger = planRow.querySelector<HTMLElement>('[data-session-todo]')!;
    expect(todoTrigger.textContent).toBe('2/6');
    expect(todoTrigger.getAttribute('aria-label')).toBe('待办 2/6');
    expect(todoTrigger.getAttribute('title')).toBe('待办 2/6');
    expect(todoTrigger.getAttribute('data-slot')).toBe('hover-card-trigger');
    expect(todoTrigger.querySelector('svg')).toBeTruthy();
    const planTools = planRow.querySelector('[data-slot="session-tool-calls"]')!;
    expect(planTools.textContent).toBe('14');
    expect(planTools.getAttribute('aria-label')).toBe('14 次工具调用');
    expect(planTools.getAttribute('title')).toBe('14 次工具调用');
    expect(planTools.querySelector('svg')).toBeTruthy();

    // Hovering desktop todo indicator opens HoverCard with all statuses.
    await act(() => {
      todoTrigger.dispatchEvent(new MouseEvent('mouseenter'));
    });
    await vi.waitFor(() => {
      const card = document.querySelector('[data-slot="hover-card-content"]');
      expect(card).toBeTruthy();
      expect(card?.textContent).toContain('待办清单');
      expect(card?.textContent).toContain('2/6');
      const items = [...(card?.querySelectorAll('ol[aria-label="待办清单"] > li') ?? [])];
      expect(items).toHaveLength(6);
      expect(items.map(item => item.getAttribute('data-step-status'))).toEqual(['done', 'done', 'in_progress', 'failed', 'skipped', 'pending']);
      expect(card?.textContent).toContain('实现悬停待办清单卡片');
      expect(card?.textContent).toContain('补充端到端验收截图');
    });

    const plainRow = article.querySelector('[data-session-id="reviewer-no-plan"]')!;
    const plainIdentity = plainRow.querySelector('[data-slot="session-identity"]')!;
    expect(plainIdentity.textContent).toBe('代码评审评审员·Astra 6.3');
    expect(plainIdentity.querySelector('[data-client-icon="pi"]')?.getAttribute('aria-label')).toBe('Pi');
    expect(plainIdentity.querySelector('[data-slot="session-model"]')?.getAttribute('title')).toBe('Pi · Astra 6.3');
    const plainMetrics = plainRow.querySelector('[data-slot="session-metrics"]')!;
    expect(plainMetrics.textContent).toContain('42 秒');
    expect(plainRow.querySelector('[data-session-todo]')).toBeNull();
    expect(plainRow.querySelector('[data-slot="session-tool-calls"]')?.textContent).toBe('6');
    expect(plainRow.querySelector('[data-slot="session-tool-calls"]')?.getAttribute('aria-label')).toBe('6 次工具调用');
    expect(plainMetrics.textContent).not.toContain('步');

    expect(article.querySelector('ol[aria-label="讨论串消息"] [data-event="live"]')).toBeNull();
    const liveRow = article.querySelector('[data-event="live"]')!;
    expect(liveRow.querySelector('[data-slot="live-plan-count"]')?.textContent).toBe('2/6');
    expect(liveRow.querySelector('[data-slot="live-plan-current"]')?.textContent).toBe('实现悬停待办清单卡片');
  });

  it('opens touch Popover for session todos on compact layout without opening the transcript', async () => {
    const withPlan = {
      ...session,
      sessionId: 'worker-touch',
      model: 'acp:agy/gemini-helium',
      toolCalls: 18,
      plan: {
        completed: 1,
        total: 3,
        current: '编写触屏交互测试',
        steps: [
          { title: '透出待办条目列表', status: 'done' as const },
          { title: '编写触屏交互测试', status: 'in_progress' as const },
          { title: '采集验收截图', status: 'pending' as const },
        ],
      },
    };
    detail = ticket({ sessions: [withPlan] });
    const api = bridge();
    vi.spyOn(api.ticket.session, 'list').mockResolvedValue([withPlan]);
    const { article } = await render(390, api, 'compact');

    // Switch to the sessions tab on compact layout.
    await click(article.querySelector<HTMLButtonElement>('[role="tab"]#ticket-DEM-1-sessions')!);
    const row = article.querySelector('[data-session-id="worker-touch"]')!;
    const trigger = row.querySelector<HTMLButtonElement>('button[data-session-todo]')!;
    expect(trigger).toBeTruthy();
    expect(trigger.getAttribute('data-slot')).toBe('popover-trigger');
    expect(trigger.getAttribute('aria-label')).toBe('待办 1/3');
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();

    // Tap todo metric -> opens Popover without opening Transcript side panel.
    await click(trigger);
    await vi.waitFor(() => {
      const popover = document.querySelector('[data-slot="popover-content"]');
      expect(popover).toBeTruthy();
      expect(popover?.textContent).toContain('待办清单');
      expect(popover?.textContent).toContain('透出待办条目列表');
      expect(popover?.textContent).toContain('编写触屏交互测试');
      expect(popover?.textContent).toContain('采集验收截图');
    });
    expect(getSidePanelState().stack).toHaveLength(0);

    // Tap todo metric again -> closes Popover, still without opening Transcript.
    await click(trigger);
    await vi.waitFor(() => expect(document.querySelector('[data-slot="popover-content"]')).toBeNull());
    expect(getSidePanelState().stack).toHaveLength(0);

    // Tapping the session row button opens Transcript as expected.
    await click(row.querySelector<HTMLButtonElement>('button:not([data-session-todo])')!);
    expect(getSidePanelState()).toMatchObject({ view: 'transcript', sessionId: 'worker-touch' });
  });

  it('uses click Popover on regular layout when pointer is coarse without opening the transcript', async () => {
    const media = window.matchMedia.bind(window);
    vi.stubGlobal('matchMedia', (query: string) => query === '(pointer: coarse)' ? { matches: true } : media(query));
    const withPlan = {
      ...session,
      sessionId: 'worker-coarse',
      model: 'acp:agy/gemini-helium',
      toolCalls: 9,
      plan: {
        completed: 1,
        total: 2,
        current: '核对触屏弹窗',
        steps: [
          { title: '图标化待办指标', status: 'done' as const },
          { title: '核对触屏弹窗', status: 'in_progress' as const },
        ],
      },
    };
    detail = ticket({ sessions: [withPlan] });
    const api = bridge();
    vi.spyOn(api.ticket.session, 'list').mockResolvedValue([withPlan]);
    const { article } = await render(1200, api, 'regular');

    const row = article.querySelector('[data-session-id="worker-coarse"]')!;
    const trigger = row.querySelector<HTMLButtonElement>('button[data-session-todo]')!;
    expect(trigger).toBeTruthy();
    expect(trigger.getAttribute('data-slot')).toBe('popover-trigger');
    expect(row.querySelector('[data-slot="hover-card-trigger"]')).toBeNull();

    await click(trigger);
    await vi.waitFor(() => {
      const popover = document.querySelector('[data-slot="popover-content"]');
      expect(popover?.textContent).toContain('待办清单');
      expect(popover?.textContent).toContain('核对触屏弹窗');
    });
    expect(getSidePanelState().stack).toHaveLength(0);
  });

  it.each(['in_progress', 'done', 'cancelled'] as const)('converges locked Story (%s) lock notices into a dimmed edit button Popover', async status => {
    detail = ticket({
      key: 'DEM-8', type: 'story', status, title: 'Locked story', labels: ['ipad', 'ui'],
      progress: { completed: 2, total: 2 },
      story_fields: {
        user_value: '保持页面清爽。',
        acceptance_criteria: [{ id: 'ac1', given: 'G', when: 'W', then: 'T', status: 'passed' }],
      },
    });
    const { article } = await render(1200, bridge(), 'regular');
    expect(article.textContent).not.toContain('进行中或已关闭的 Story 已锁定需求内容');
    expect(article.textContent).not.toContain('需求已锁定');
    expect(article.textContent).not.toContain('待确认关闭');
    const progress = article.querySelector('[data-property="progress"]')!;
    expect(progress.getAttribute('data-slot')).toBe('badge');
    expect(progress.textContent).toContain('2/2');
    const statusTrigger = article.querySelector<HTMLButtonElement>('button[aria-label^="状态 DEM-8"]');
    if (statusTrigger) expect(statusTrigger.classList).not.toContain('px-2');
    const createChild = article.querySelector<HTMLButtonElement>('header button[aria-label="在 DEM-8 下新建子单"]');
    if (status !== 'cancelled') {
      expect(createChild).toBeTruthy();
      expect(createChild!.className).toContain('[@media(hover:none)]:-my-2');
      expect(createChild!.className).toContain('[@media(hover:none)]:-mr-2');
    }
    const edit = article.querySelector<HTMLButtonElement>('button[aria-label="编辑"]')!;
    expect(edit).toBeTruthy();
    expect(edit.dataset.locked).toBe('true');
    expect(edit.classList).toContain('opacity-50');
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
    await click(edit);
    await vi.waitFor(() => {
      const popover = document.querySelector('[data-slot="popover-content"][data-open][aria-label="需求已锁定"]');
      expect(popover).toBeTruthy();
      expect(popover?.textContent).toContain('进行中或已关闭的 Story 已锁定需求内容');
      expect(popover?.textContent).toContain('supersedes');
    });
    expect(article.querySelector('form[aria-label="编辑 Story"]')).toBeNull();
  });

  it('opens Story editor normally when Story is in backlog', async () => {
    detail = ticket({
      key: 'DEM-9', type: 'story', status: 'backlog', title: 'Editable backlog story', labels: ['ui'],
      story_fields: {
        user_value: '允许未启动时编辑。',
        acceptance_criteria: [{ id: 'ac1', given: 'G', when: 'W', then: 'T', status: 'pending' }],
      },
    });
    const { article } = await render(1200, bridge(), 'regular');
    const edit = article.querySelector<HTMLButtonElement>('button[aria-label="编辑"]')!;
    expect(edit).toBeTruthy();
    expect(edit.dataset.locked).toBeUndefined();
    await click(edit);
    expect(article.querySelector('form[aria-label="编辑 Story"]')).toBeTruthy();
    expect(document.querySelector('[data-slot="popover-content"][aria-label="需求已锁定"]')).toBeNull();
  });
});
