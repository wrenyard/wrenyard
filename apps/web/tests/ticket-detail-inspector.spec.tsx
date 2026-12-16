// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TicketQueueRow } from '@wrenyard/protocol/workspace';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TicketWorkbench } from '../src/renderer/pages/tickets/TicketWorkbench';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { getSidePanelState, closeSidePanel } from '../src/renderer/lib/side-panel';

type Ticket = WorkspaceResult<'ticket.get'>;
const at = new Date().toISOString();
const changes: WorkspaceResult<'ticket.changes'> = { source: 'worktree', base: '0'.repeat(40), head: 'b'.repeat(40), target: 'rsi', branch: 'wrenyard/1234abcd',
  worktree: { state: 'dirty', uncommitted: 1, untracked: 0 }, totals: { files: 1, additions: 2, deletions: 1 }, fingerprint: 'f'.repeat(16),
  files: [{ path: 'src/app.ts', status: 'modified', additions: 2, deletions: 1 }],
  uncommittedFiles: [{ path: 'src/app.ts', status: 'modified', additions: 2, deletions: 1 }], commits: [] };
const session = { sessionId: 'worker-1', kind: 'router-worker' as const, model: 'fixture/worker', status: 'running' as const,
  createdAt: new Date(Date.now() - 60_000).toISOString(), updatedAt: at, round: 2, toolCalls: 12 };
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
    e2e: [{ id: 'e1', title: 'Wide canvas', description: 'Everything is visible', status: 'pending', evidence: [] }],
    attachments: [], comments: [{ id: 'c1', author: 'local', body: 'Please continue.', created_at: at }], history: [],
    sessions: [session], meta: { todo_id: '1234abcd', worktree_id: '1234abcd', candidate_commit: null, attempts: 2 },
    delivery_target: { branch: 'main', push: false, isDefault: true }, comment_count: 1,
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

async function render(nextWidth = width, api = bridge()) {
  width = nextWidth;
  const key = ['workspace', 1, 'ticket', detail.key];
  cache.setQueryData(key, detail);
  if (detail.type === 'task') cache.setQueryData([...key, 'chat'], await api.ticket.chat.list({ key: detail.key }));
  await act(() => root.render(<QueryClientProvider client={cache}><TicketWorkbench api={api} generation={1} ticketKey={detail.key} /></QueryClientProvider>));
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

describe('Ticket detail canvas', () => {
  it('shows a full description, stacked discussion, ordered sections and remembered disclosure state', async () => {
    const { article } = await render(1200);
    expect(article.querySelectorAll('[aria-label="描述"] p')).toHaveLength(20);
    expect(article.querySelector('[aria-label="完整描述"], [aria-label="属性"], [role="tablist"]')).toBeNull();
    const message = article.querySelector('[data-message-id="m1"]')!;
    expect(message.className).toContain('flex-col');
    expect(message.querySelector('.channel-message-text')?.textContent).toBe('The body uses the full row.');
    await act(async () => vi.waitFor(() => expect(article.querySelector('[data-section="变更"] button[title="src/app.ts"]')?.textContent).toBe('app.ts+2−1')));
    expect(Array.from(article.querySelectorAll('[role="complementary"] [data-section]'), row => row.getAttribute('aria-label'))).toEqual([
      '变更', '自动化测试', '验收证据', '附件', '会话', '相关单据', '标签',
    ]);
    expect(article.querySelector('[role="complementary"]')?.className).not.toContain('border');
    const sessionRow = article.querySelector('[data-session-id="worker-1"]')!;
    expect(sessionRow.textContent).toContain('编码实施');
    expect(sessionRow.textContent).toContain('Worker · 第 2 轮 · 12 次工具调用');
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

  // Related tickets keep the work queue's icon slot and two-line layout as summaries arrive.
  it('aligns live work icons and keeps the key and relation below the full-width title', async () => {
    const base: TicketQueueRow = { key: 'DEM-0', title: 'Plan', type: 'epic', status: 'backlog', project: 'demo',
      env: 'local', priority: 'high', labels: [], updated_at: at, activeSessions: 0 };
    const rows: TicketQueueRow[] = [base,
      { ...base, key: 'DEM-2', title: 'Draw the canvas', type: 'task', status: 'in_progress', activeKind: 'agent' },
      { ...base, key: 'DEM-3', title: 'Verify', type: 'task', status: 'in_review', activeKind: 'ci' },
      { ...base, key: 'DEM-4', title: 'Save', type: 'task', status: 'done', activeKind: 'bot' },
      { ...base, key: 'DEM-5', title: 'Print', type: 'task', status: 'cancelled' },
      { ...base, key: 'DEM-6', title: 'Share', type: 'task', status: 'blocked' },
      { ...base, key: 'DEM-7', title: 'Export', type: 'task', status: 'todo' },
    ];
    detail = ticket({ type: 'story', story_tasks: rows.slice(1).map(row => ({ ...row, parent: 'DEM-1', description: '', status: 'todo' })) });
    const api = bridge();
    const pending = Promise.withResolvers<TicketQueueRow[]>();
    vi.spyOn(api.ticket, 'summaries').mockReturnValue(pending.promise);
    const { article } = await render(1200, api);
    const buttons = [...article.querySelectorAll('[aria-label="相关单据列表"] button')];
    expect(buttons).toHaveLength(rows.length);
    expect(buttons[1].textContent).toContain(rows[1].title);
    for (const button of buttons) expect(button.firstElementChild?.className).toContain('size-5 shrink-0');
    pending.resolve(rows);
    await act(async () => vi.waitFor(() => expect(buttons[0].querySelector('svg')).toBeTruthy()));
    expect(buttons.map(button => button.firstElementChild?.getAttribute('aria-label'))).toEqual([
      '未启动', 'Agent 正在干活', 'CI / 门禁执行中', '已完成', '已取消', '已受阻', '排队中',
    ]);
    buttons.forEach((button, index) => {
      expect(button.children).toHaveLength(2);
      const [icon, text] = button.children;
      expect(icon.className).toContain('grid size-5 shrink-0 place-items-center');
      expect(button.querySelectorAll('svg')).toHaveLength(1);
      expect(icon.querySelector('svg')?.getAttribute('width')).toBe('17');
      const [title, subtitle] = text.children;
      expect(title.getAttribute('title')).toBe(rows[index].title);
      expect(title.classList).toContain('truncate');
      expect([...subtitle.children].map(child => child.textContent)).toEqual([rows[index].key, index === 0 ? '父单' : '子单']);
    });
  });

  it('shows unfinished prerequisites from the open ticket and other summaries in the waiting icon', async () => {
    detail = ticket({ parent: null, blocks: ['DEM-2'] });
    const api = bridge();
    const row: TicketQueueRow = { key: 'DEM-2', title: 'Export', type: 'task', status: 'todo', project: 'demo',
      env: 'local', priority: 'high', labels: [], updated_at: at, activeSessions: 0, blockedBy: ['DEM-1', 'DEM-3'] };
    let other: TicketQueueRow = { ...row, key: 'DEM-3', status: 'in_progress', blockedBy: [] };
    vi.spyOn(api.ticket, 'summaries').mockImplementation(async filter => [row, other].filter(item => filter?.keys?.includes(item.key)));
    const { article } = await render(1200, api);
    const button = article.querySelector('[aria-label="相关单据列表"] button')!;
    await act(async () => vi.waitFor(() => expect(button.firstElementChild?.getAttribute('aria-label')).toBe('等待 DEM-1、DEM-3')));
    other = { ...other, status: 'done' };
    await act(async () => cache.invalidateQueries({ queryKey: ['workspace', 1, 'ticket-summaries'] }));
    await act(async () => vi.waitFor(() => expect(button.firstElementChild?.getAttribute('aria-label')).toBe('等待 DEM-1')));
    expect(button.textContent).toBe('ExportDEM-2阻塞');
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

  it('uses four narrow tabs and reveals failed checks and sessions from the discussion', async () => {
    const { article } = await render(600);
    expect(Array.from(article.querySelectorAll('[role="tab"]'), tab => tab.textContent)).toEqual(['讨论3', '会话1', '测试与证据1/3', '变更与关联']);
    expect(article.querySelector('[role="complementary"]')).toBeNull();
    const failed = Array.from(article.querySelectorAll('button')).find(button => button.textContent?.includes('CI failed'))!;
    await click(failed);
    expect(article.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('测试与证据1/3');
    expect(document.activeElement?.getAttribute('title')).toBe('pnpm check');
    expect(document.activeElement?.closest('details')?.open).toBe(true);
    await click(article.querySelector('[role="tab"][id$="-discussion"]')!);
    await click(article.querySelector('button[aria-label="Worker · 运行中"]')!);
    expect(article.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('会话1');
    expect(getSidePanelState()).toMatchObject({ view: 'transcript', sessionId: 'worker-1' });
  });

  it('keeps the draft, selected tab and disclosure state across the breakpoint', async () => {
    const { article } = await render(600);
    const textarea = article.querySelector('textarea')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'Unsent draft');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(article.querySelector('[role="tab"][id$="-verification"]')!);
    const checks = article.querySelector<HTMLDetailsElement>('[aria-label="自动化测试"]')!;
    await click(checks.querySelector('summary')!);
    await act(() => resize(880));
    expect(host.querySelector('[role="complementary"]')).toBeTruthy();
    expect(host.querySelector('textarea')).toBe(textarea);
    expect(textarea.value).toBe('Unsent draft');
    expect(host.querySelector<HTMLDetailsElement>('[aria-label="自动化测试"]')?.open).toBe(false);
    await act(() => resize(864));
    expect(host.querySelector('[role="tablist"]')).toBeNull();
    await act(() => resize(863));
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('测试与证据1/3');
    expect(host.querySelector('textarea')?.value).toBe('Unsent draft');
  });

  it('has no composer or tabs on Stories and shows a recorded comment as its discussion', async () => {
    detail = ticket({ type: 'story', status: 'backlog', sessions: [], comments: [], meta: null, story_key: null });
    const bare = await render(390);
    expect(bare.article.querySelector('[role="tablist"], [aria-label="Thread"], [data-section="会话"], textarea')).toBeNull();
    expect(Array.from(bare.article.querySelectorAll('[data-section]'), row => row.getAttribute('aria-label'))).toEqual(['附件', '相关单据', '标签']);
    detail = ticket({ type: 'story', status: 'backlog', sessions: [], meta: null, story_key: null });
    const { article } = await render(390);
    expect(article.querySelector('[role="tablist"], textarea')).toBeNull();
    expect(article.querySelector('[aria-label="Thread"]')?.textContent).toContain('Please continue.');
    expect(Array.from(article.querySelectorAll('[data-section]'), row => row.getAttribute('aria-label'))).toEqual(['附件', '相关单据', '标签']);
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
    detail = ticket({ type: 'story', status: 'in_progress', sessions: [recorded], comments: [], meta: null, story_key: null });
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
    expect(row.textContent).toContain('规划同步');
    expect(row.textContent).toContain('规划员 · 5 次工具调用');
    expect(row.textContent).not.toContain('Worker');
    expect(row.textContent).toMatch(/1 分 \d+ 秒$/);
    expect(row.querySelector('[data-session-running]')).toBeTruthy();
    await click(row.querySelector('button')!);
    expect(getSidePanelState()).toMatchObject({ view: 'transcript', sessionId: 'planner-1' });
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
});
