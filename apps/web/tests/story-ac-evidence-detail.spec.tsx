// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ticketPreviewUrl } from '../src/ticket-evidence';
import { lightboxState, setLightboxState } from '../src/renderer/components/lightbox-store';
import { closeSidePanel, backSidePanel, getSidePanelState, openSidePanel } from '../src/renderer/lib/side-panel';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { StructuredTicketDescription } from '../src/renderer/pages/tickets/StructuredTicketDescription';
import { TicketWorkbench } from '../src/renderer/pages/tickets/TicketWorkbench';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';

const transportMock = vi.hoisted(() => {
  const target = { name: 'Local', base: 'app://localhost', route: 'local' as const, token: '' };
  const nodes: never[] = [];
  const patch = {};
  const listeners = new Set<() => void>();
  return {
    transport: {
      mediaTarget: () => ({ target, pending: false, offline: false }),
      events: () => {},
      workspaceGeneration: () => 1,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
      nodes: () => nodes, settled: () => true,
      ticketRef: () => undefined,
      pendingVersion: () => 0, pendingPatch: () => patch,
    },
  };
});
vi.mock('../src/renderer/lib/node-transport', () => transportMock);
vi.mock('../src/renderer/lib/use-evidence-source', () => ({
  useVerifiedMedia: (source?: string, width?: number) => ({
    src: source && width && /[a-f0-9]{64}$/.test(source) ? `${source}?w=${width}` : source,
    originalPath: source, localUrl: source, loading: false, failed: false, offline: false,
  }),
  useEvidenceSource: (source?: string) => source,
  localMediaUrl: (source?: string) => source,
  prefetchEvidenceImage: () => {},
}));

const { act } = React;
type Ticket = WorkspaceResult<'ticket.get'>;
const at = '2026-12-22T00:00:00.000Z';
const imageA = 'a'.repeat(64);
const imageB = 'b'.repeat(64);
const taskKey = 'DEM-9';
let host: HTMLDivElement;
let root: Root;
let cache: QueryClient;
let resize: (width: number) => void = () => {};

function baseTicket(fields: Partial<Ticket> = {}): Ticket {
  return {
    key: 'DEM-1', type: 'story', title: 'Inline acceptance evidence', status: 'in_progress', project: 'demo', env: 'local', priority: 'medium',
    parent: null, story_key: null, assignee: null, reporter: 'local', labels: [], blocks: [], blocked_by: [], blocked_reason: null,
    resolution: null, description: '', spec_paths: [], spec_tests: [], e2e: [], attachments: [], comments: [], history: [], sessions: [],
    meta: null, delivery_target: null, comment_count: 0, spec_summary: { pending: 0, passed: 0, failed: 0, skipped: 0, total: 0 },
    created_at: at, updated_at: at, children: [], ci: { passed: 0, total: 0, items: [] }, files: [],
    story_fields: { user_value: '作为审阅者，我想在正文查看验收结果，以便快速判断交付质量。', acceptance_criteria: [
      { id: 'ac1', given: '页面已打开', when: '查看第一条标准', then: '显示证据', status: 'passed', checked_by: 'story-bot:DEM-1', note: '已由交付证据确认', evidence: [
        { ticket_key: taskKey, kind: 'screenshot', uri: `state://evidence/${taskKey}/todo/first.png`, sha256: imageA, bytes: 100, captured_at: at },
        { ticket_key: taskKey, kind: 'screenshot', uri: `state://evidence/${taskKey}/todo/second.png`, sha256: imageB, bytes: 100, captured_at: at },
      ] },
      { id: 'ac2', given: '页面已打开', when: '查看第二条标准', then: '等待判断', status: 'pending' },
    ] },
    ...fields,
  } as Ticket;
}

function bridge(detail: Ticket, mark: ReturnType<typeof vi.fn> = vi.fn(async () => detail)) {
  const invoke = vi.fn(async (method: string, params: unknown) => {
    if (method === 'ticket.get') return detail;
    if (method === 'ticket.storyAc.mark') return mark(params);
    if (method === 'ticket.chat.list') return { activeRuns: [], messages: [], totalCount: 0, hasMore: false };
    if (method === 'ticket.session.list') return [];
    if (method === 'ticket.summaries') return detail.children ?? [];
    if (method === 'ticket.changes') return { source: 'unavailable', notice: 'not_owner' };
    if (method === 'project.deliverySettings') return [];
    throw new Error(`Unexpected request ${method}`);
  });
  return { api: createWorkspaceBridge(invoke as never), invoke, mark };
}

async function renderStructured(ticket: Ticket, api: ReturnType<typeof createWorkspaceBridge>) {
  await act(() => root.render(<QueryClientProvider client={cache}><StructuredTicketDescription ticket={ticket} api={api} generation={1} offline={false} pending={false} /></QueryClientProvider>));
}

async function renderWorkbench(ticket: Ticket, api: ReturnType<typeof createWorkspaceBridge>, width = 390) {
  cache.setQueryData(['workspace', 1, 'ticket', ticket.key], ticket);
  await act(() => root.render(<QueryClientProvider client={cache}><TicketWorkbench api={api} generation={1} ticketKey={ticket.key} /></QueryClientProvider>));
  await act(() => resize(width));
  return host.querySelector('article')!;
}

async function click(element: Element) {
  await act(() => element.dispatchEvent(new MouseEvent('click', { bubbles: true })));
}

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
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  closeSidePanel();
});

afterEach(async () => {
  await act(() => root.unmount());
  setLightboxState(null);
  host.remove();
  cache.clear();
  closeSidePanel();
  vi.restoreAllMocks();
});

describe('inline acceptance evidence', () => {
  it('ST-1 renders Story AC status, note, task-key evidence thumbnails and the lightbox', async () => {
    const story = baseTicket();
    const { api } = bridge(story);
    await renderStructured(story, api);
    const ac1 = host.querySelector('[data-acceptance-criterion="ac1"]')!;
    const ac2 = host.querySelector('[data-acceptance-criterion="ac2"]')!;
    expect(ac1.querySelector('[aria-label="AC 1 状态：已通过"]')).toBeTruthy();
    expect(ac1.textContent).toContain('单据助手：已由交付证据确认');
    await vi.waitFor(() => expect(ac1.querySelectorAll('button[aria-label^="放大图片"]')).toHaveLength(2));
    const thumbnails = [...ac1.querySelectorAll<HTMLButtonElement>('button[aria-label^="放大图片"]')];
    expect(thumbnails).toHaveLength(2);
    expect(thumbnails.every(button => button.getAttribute('aria-label')?.includes(taskKey))).toBe(true);
    expect(thumbnails.map(button => button.querySelector('img')?.getAttribute('src'))).toEqual([
      `${ticketPreviewUrl(taskKey, { sha256: imageA })}?w=320`,
      `${ticketPreviewUrl(taskKey, { sha256: imageB })}?w=320`,
    ]);
    await click(thumbnails[0]);
    expect(lightboxState()).toMatchObject({ index: 0, items: [{ originalPath: ticketPreviewUrl(taskKey, { sha256: imageA }) }, { originalPath: ticketPreviewUrl(taskKey, { sha256: imageB }) }] });
    expect(ac2.querySelector('img, video')).toBeNull();
    expect(ac2.textContent).not.toMatch(/暂无证据|等待证据|已过期/);
  });

  it('ST-2 marks an AC as a human, reports Chinese failures, and disables the menu offline or after cancellation', async () => {
    const story = baseTicket();
    const mark = vi.fn(async () => story);
    const { api } = bridge(story, mark);
    await renderStructured(story, api);
    const ac2 = host.querySelector('[data-acceptance-criterion="ac2"]')!;
    await click(ac2.querySelector<HTMLButtonElement>('[aria-label="AC 2 状态：待验收"]')!);
    await click(ac2.querySelector<HTMLButtonElement>('[role="menuitem"]')!);
    expect(mark).toHaveBeenCalledOnce();
    expect(mark).toHaveBeenCalledWith({ key: story.key, id: 'ac2', status: 'passed', actor: 'local' });

    const failure = new Error('验收状态保存失败');
    const rejected = vi.fn(async () => { throw failure; });
    const failed = bridge(story, rejected);
    await renderStructured(story, failed.api);
    const failedAc2 = host.querySelector('[data-acceptance-criterion="ac2"]')!;
    await click(failedAc2.querySelector<HTMLButtonElement>('[aria-label="AC 2 状态：待验收"]')!);
    await click(failedAc2.querySelector<HTMLButtonElement>('[role="menuitem"]')!);
    await vi.waitFor(() => expect(failedAc2.querySelector('[role="alert"]')?.textContent).toContain('验收状态保存失败'));

    await act(async () => root.render(<QueryClientProvider client={cache}><StructuredTicketDescription ticket={story} api={failed.api} generation={1} offline pending={false} /></QueryClientProvider>));
    const offlineButton = host.querySelector<HTMLButtonElement>('[aria-label="AC 2 状态：待验收"]')!;
    expect(offlineButton.disabled).toBe(true);
    expect(offlineButton.getAttribute('aria-expanded')).toBe('false');
    const cancelled = baseTicket({ status: 'cancelled' });
    await renderStructured(cancelled, failed.api);
    const cancelledButton = host.querySelector<HTMLButtonElement>('[aria-label="AC 2 状态：待验收"]')!;
    expect(cancelledButton.disabled).toBe(true);
    expect(cancelledButton.getAttribute('aria-expanded')).toBe('false');
  });

  it('ST-3 renders execution acceptance entries in the body and keeps only automated testing in the inspector', async () => {
    const bug = baseTicket({ key: 'DEM-2', type: 'bug', title: 'Standalone bug', story_fields: undefined, description: '修复导出问题。',
      status: 'done', files: [{ id: 'f1', kind: 'evidence', name: 'bug.png', uri: 'state://evidence/DEM-2/todo/bug.png', mime: 'image/png', sha256: imageA, bytes: 100, added_by: 'worker', added_at: at }],
      e2e: [
        { id: 'e1', title: '修复结果', description: '页面显示修复后的结果。', status: 'passed', evidence: ['f1'], note: '单据助手：已确认' },
        { id: 'e2', title: '回归检查', description: '回归路径可用。', status: 'pending', evidence: [] },
      ], ci: { passed: 1, total: 1, items: [{ source: 'ticket', command: 'pnpm test', state: 'passed', duration_ms: 10 }] },
      meta: null });
    const { api } = bridge(bug);
    const article = await renderWorkbench(bug, api, 1200);
    const entries = article.querySelector('[aria-label="验收条目"]')!;
    expect(entries.textContent).toContain('1/2');
    await vi.waitFor(() => expect(entries.querySelector('img')).toBeTruthy());
    expect(entries.querySelector('img')).toBeTruthy();
    expect(article.querySelector('[role="complementary"]')?.textContent).not.toContain('验收证据');
    expect(article.querySelector('[role="complementary"] [aria-label="验收证据"]')).toBeNull();

    await act(() => resize(390));
    const tab = article.querySelector<HTMLButtonElement>('[role="tab"][id$="-verification"]')!;
    expect(tab.textContent).toContain('测试');
    expect(article.querySelectorAll('[role="tab"]')).toHaveLength(6);
    await click(tab);
    const panel = article.querySelector('[role="tabpanel"][id$="-verification-panel"]')!;
    expect(panel.querySelector('[aria-label="自动化测试"]')).toBeTruthy();
    expect(panel.textContent).not.toContain('验收证据');

    const noCi = { ...bug, key: 'DEM-3', ci: { passed: 0, total: 0, items: [] } };
    const noCiApi = bridge(noCi).api;
    const noCiArticle = await renderWorkbench(noCi, noCiApi, 390);
    await click(noCiArticle.querySelector<HTMLButtonElement>('[role="tab"][id$="-verification"]')!);
    expect(noCiArticle.querySelector('[role="tabpanel"][id$="-verification-panel"]')?.textContent).toContain('无');
  });

  it('ST-4 opens a related task detail without selecting a tab', async () => {
    const task = { ...baseTicket({ key: 'DEM-9', type: 'task', title: 'Completed task', status: 'done', story_fields: undefined, parent: 'DEM-1', story_key: 'DEM-1', description: '完成任务。', meta: null }) };
    const story = baseTicket({ children: [task], story_tasks: [task] });
    const { api } = bridge(story);
    const article = await renderWorkbench(story, api, 1200);
    const button = article.querySelector<HTMLButtonElement>('[aria-label="查看 DEM-9 的验收证据"]')!;
    expect(button).toBeTruthy();
    await click(button);
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: 'DEM-9', generation: 1 });
    expect(getSidePanelState().stack.at(-1)?.target).not.toHaveProperty('tab');
  });

  it('ST-5 opens a full acceptance evidence detail and keeps every linked media item', async () => {
    const files = Array.from({ length: 5 }, (_, index) => ({
      id: `evidence-${index}`, kind: 'evidence' as const, name: `shot-${index}.png`, uri: `state://evidence/DEM-4/todo/shot-${index}.png`,
      mime: 'image/png', sha256: String(index).repeat(64), bytes: 100, added_by: 'worker', added_at: at,
    }));
    const bug = baseTicket({ key: 'DEM-4', type: 'bug', title: 'Evidence detail ticket', status: 'done', story_fields: undefined, meta: null, files,
      e2e: [{ id: 'e1', title: '完整验收标题', description: '这是完整的验收详情全文。', status: 'passed', evidence: files.map(file => file.id), note: '评审备注全文' }],
      ci: { passed: 1, total: 1, items: [{ source: 'ticket', command: 'pnpm test', state: 'passed', duration_ms: 10 }] } });
    const { api } = bridge(bug);
    openSidePanel({ view: 'ticket', ticketKey: bug.key, generation: 1 });
    const article = await renderWorkbench(bug, api, 390);
    const card = article.querySelector('[aria-label="验收条目"] article')!;
    await click(card.querySelector('h4')!);
    expect(getSidePanelState()).toMatchObject({ view: 'ticket-evidence-detail', ticketKey: bug.key, criterionId: 'e1', generation: 1 });

    const target = { view: 'ticket-evidence-detail' as const, ticketKey: bug.key, criterionId: 'e1', generation: 1 };
    await act(() => root.render(<QueryClientProvider client={cache}>{renderPanelContent(target, api)}</QueryClientProvider>));
    const detail = host.querySelector('[data-acceptance-evidence-detail]')!;
    expect(detail.querySelector('h1')?.textContent).toBe('完整验收标题');
    expect(detail.textContent).toContain('这是完整的验收详情全文。');
    expect(detail.textContent).toContain('评审备注全文');
    expect(detail.querySelectorAll('button[aria-label^="放大图片"]').length).toBe(5);
    backSidePanel();
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: bug.key });
  });
});
