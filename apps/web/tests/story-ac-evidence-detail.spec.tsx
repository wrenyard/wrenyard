// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ticketEventText } from '@wrenyard/protocol/common';
import { ticketPreviewUrl } from '../src/ticket-evidence';
import { eventVisual } from '../src/renderer/pages/tickets/TicketThread';
import { lightboxState, setLightboxState } from '../src/renderer/components/lightbox-store';
import { closeSidePanel, backSidePanel, getSidePanelState, openSidePanel } from '../src/renderer/lib/side-panel';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { EvidencePreview } from '../src/renderer/pages/tickets/EvidenceGallery';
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
  mediaRouteOffline: () => false,
  isCrossOriginMedia: () => false,
  needsClickToStream: () => false,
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
    resolution: null, description: '', spec_paths: [], spec_tests: [], ac: [], attachments: [], comments: [], history: [], sessions: [],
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

function bridge(detail: Ticket, attachments = detail.files) {
  const invoke = vi.fn(async (method: string) => {
    if (method === 'ticket.get') return detail;
    if (method === 'ticket.attachments.list') return { key: detail.key, type: detail.type, env: detail.env, attachments };
    if (method === 'ticket.chat.list') return { activeRuns: [], messages: [], totalCount: 0, hasMore: false };
    if (method === 'ticket.session.list') return [];
    if (method === 'ticket.summaries') return detail.children ?? [];
    if (method === 'ticket.changes') return { source: 'unavailable', notice: 'not_owner' };
    if (method === 'project.deliverySettings') return [];
    throw new Error(`Unexpected request ${method}`);
  });
  return { api: createWorkspaceBridge(invoke as never), invoke };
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

  it('ST-2 renders read-only Story decisions including skipped criteria', async () => {
    const story = baseTicket();
    story.story_fields!.acceptance_criteria.push(
      { id: 'ac3', given: 'A', when: 'B', then: 'C', status: 'failed' },
      { id: 'ac4', given: 'A', when: 'B', then: 'D', status: 'skipped' },
    );
    await renderStructured(story, bridge(story).api);
    expect([...host.querySelectorAll('[data-acceptance-status]')].map(status => status.textContent)).toEqual([
      'AC 1 状态：已通过', 'AC 2 状态：待验收', 'AC 3 状态：未通过', 'AC 4 状态：已跳过',
    ]);
    expect(host.querySelector('button[data-acceptance-status], [role="menuitem"]')).toBeNull();
  });

  it('ST-3 renders execution acceptance entries in the body and keeps only automated testing in the inspector', async () => {
    const bug = baseTicket({ key: 'DEM-2', type: 'bug', title: 'Standalone bug', story_fields: undefined, description: '修复导出问题。',
      status: 'in_progress', open_descendant_count: 1,
      ac: [
        { id: 'ac1', title: '修复结果', description: '页面显示修复后的结果。', status: 'passed', evidence: [], note: '单据助手：已确认' },
        { id: 'ac2', title: '回归检查', description: '回归路径可用。', status: 'pending', evidence: [] },
        { id: 'ac3', title: '缩放', status: 'failed', evidence: [] },
        { id: 'ac4', title: '打印', status: 'skipped', evidence: [] },
      ], ci: { passed: 1, total: 1, items: [{ source: 'ticket', command: 'pnpm test', state: 'passed', duration_ms: 10 }] },
      meta: null });
    const { api, invoke } = bridge(bug, [{ id: 'f1', kind: 'evidence', ac_id: 'ac1', name: 'bug.png', uri: 'state://evidence/DEM-2/todo/bug.png',
      mime: 'image/png', sha256: imageA, bytes: 100, added_by: 'worker', added_at: at }]);
    const article = await renderWorkbench(bug, api, 1200);
    expect(invoke.mock.calls.filter(([method]) => method === 'ticket.attachments.list')).toHaveLength(1);
    const entries = article.querySelector('[aria-label="验收条目"]')!;
    expect(entries.textContent).toContain('1/4');
    expect([...entries.querySelectorAll('[data-acceptance-status]')].map(status => status.textContent)).toEqual(['已通过', '待验收', '未通过', '已跳过']);
    expect(article.querySelector('button[aria-label^="状态 "], button[data-acceptance-status], [role="menuitem"]')).toBeNull();
    expect(article.textContent).not.toMatch(/未完成|重试交付|批准交付|标记完成/);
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
      ac: [{ id: 'ac1', title: '完整验收标题', description: '这是完整的验收详情全文。', status: 'passed', evidence: files.map(file => file.id), note: '评审备注全文' }],
      ci: { passed: 1, total: 1, items: [{ source: 'ticket', command: 'pnpm test', state: 'passed', duration_ms: 10 }] } });
    const { api } = bridge(bug);
    openSidePanel({ view: 'ticket', ticketKey: bug.key, generation: 1 });
    const article = await renderWorkbench(bug, api, 390);
    const card = article.querySelector('[aria-label="验收条目"] article')!;
    await click(card.querySelector('h4')!);
    expect(getSidePanelState()).toMatchObject({ view: 'ticket-evidence-detail', ticketKey: bug.key, criterionId: 'ac1', generation: 1 });

    const target = { view: 'ticket-evidence-detail' as const, ticketKey: bug.key, criterionId: 'ac1', generation: 1 };
    await act(() => root.render(<QueryClientProvider client={cache}>{renderPanelContent(target, api)}</QueryClientProvider>));
    const detail = host.querySelector('[data-acceptance-evidence-detail]')!;
    expect(detail.querySelector('h1')?.textContent).toBe('完整验收标题');
    expect(detail.textContent).toContain('这是完整的验收详情全文。');
    expect(detail.textContent).toContain('评审备注全文');
    expect(detail.querySelectorAll('button[aria-label^="放大图片"]').length).toBe(5);
    backSidePanel();
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: bug.key });
  });

  it('shares the unified adaptive EvidenceMediaGrid across AC detail and delivery evidence without upscaling or cropping', async () => {
    const landscapeSha = '1'.repeat(64);
    const lowResSha = '2'.repeat(64);
    const portraitShaA = '3'.repeat(64);
    const portraitShaB = '4'.repeat(64);
    const portraitShaC = '5'.repeat(64);
    const expiredSha = '6'.repeat(64);

    const mixedFiles = [
      { id: 'f-land', kind: 'evidence' as const, name: 'desktop-landscape.png', uri: 'state://evidence/DEM-5/todo/desktop-landscape.png',
        mime: 'image/png', sha256: landscapeSha, width: 1440, height: 900, bytes: 200, added_by: 'worker', added_at: at },
      { id: 'f-low', kind: 'evidence' as const, name: 'low-res-badge.png', uri: 'state://evidence/DEM-5/todo/low-res-badge.png',
        mime: 'image/png', sha256: lowResSha, width: 360, height: 240, bytes: 80, added_by: 'worker', added_at: at },
      { id: 'f-exp', kind: 'evidence' as const, name: 'old-expired.png', uri: 'state://evidence/DEM-5/todo/old-expired.png',
        mime: 'image/png', sha256: expiredSha, width: 800, height: 600, bytes: 100, added_by: 'worker', added_at: at, expired: true },
    ];
    const portraitFiles = [
      { id: 'p1', kind: 'evidence' as const, name: 'mobile-1.png', uri: 'state://evidence/DEM-5/todo/mobile-1.png',
        mime: 'image/png', sha256: portraitShaA, width: 390, height: 844, bytes: 180, added_by: 'worker', added_at: at },
      { id: 'p2', kind: 'evidence' as const, name: 'mobile-2.png', uri: 'state://evidence/DEM-5/todo/mobile-2.png',
        mime: 'image/png', sha256: portraitShaB, width: 390, height: 844, bytes: 180, added_by: 'worker', added_at: at },
      { id: 'p3', kind: 'evidence' as const, name: 'mobile-3.png', uri: 'state://evidence/DEM-5/todo/mobile-3.png',
        mime: 'image/png', sha256: portraitShaC, width: 390, height: 1400, bytes: 180, added_by: 'worker', added_at: at },
    ];
    const allFiles = [...mixedFiles, ...portraitFiles];
    const bug = baseTicket({ key: 'DEM-5', type: 'bug', title: 'Unified evidence gallery', status: 'done', story_fields: undefined, files: allFiles,
      meta: { acceptance_evidence: allFiles.filter(f => !f.expired).map(f => ({ kind: 'screenshot' as const, uri: f.uri, sha256: f.sha256, width: f.width, height: f.height, bytes: f.bytes })) } as Ticket['meta'],
      ac: [
        { id: 'ac1', title: '横图与低分图', description: '检查横图分列与低分不放大', status: 'passed', evidence: mixedFiles.map(f => f.id) },
        { id: 'ac2', title: '竖图三列画廊', description: '检查竖图多列展示', status: 'passed', evidence: portraitFiles.map(f => f.id) },
      ] });
    const { api } = bridge(bug);
    cache.setQueryData(['workspace', 1, 'ticket', bug.key], bug);

    const loadImage = async (img: HTMLImageElement, naturalWidth: number, naturalHeight: number) => {
      Object.defineProperty(img, 'naturalWidth', { configurable: true, value: naturalWidth });
      Object.defineProperty(img, 'naturalHeight', { configurable: true, value: naturalHeight });
      img.decode = () => Promise.resolve();
      await act(async () => {
        img.dispatchEvent(new Event('load'));
        await Promise.resolve();
      });
    };

    const renderDetail = async (criterionId: string, layout: ShellLayout) => {
      const target = { view: 'ticket-evidence-detail' as const, ticketKey: bug.key, criterionId, generation: 1 };
      await act(() => root.render(<LayoutProvider value={layout}><QueryClientProvider client={cache}>{renderPanelContent(target, api)}</QueryClientProvider></LayoutProvider>));
      return host.querySelector<HTMLElement>('[data-acceptance-evidence-detail]')!;
    };

    // Desktop AC detail (landscape + low-res + expired): shared @container grid, 2-col on desktop, no <hr>, low-res capped at 360px.
    const desktopLandDetail = await renderDetail('ac1', 'regular');
    expect(desktopLandDetail.className).toContain('px-5');
    const landGrid = desktopLandDetail.querySelector<HTMLElement>('[data-evidence-gallery-grid="landscape"]')!;
    expect(landGrid).toBeTruthy();
    expect(landGrid.parentElement?.className).toContain('@container');
    expect(landGrid.className).toContain('@[560px]:grid-cols-2');
    expect(desktopLandDetail.querySelector('hr')).toBeNull();
    expect(desktopLandDetail.textContent).toContain('已过期');

    const landImgs = [...desktopLandDetail.querySelectorAll<HTMLImageElement>('img')];
    expect(landImgs.map(img => img.getAttribute('src'))).toEqual([
      `${ticketPreviewUrl(bug.key, { sha256: landscapeSha })}?w=1080`,
      `${ticketPreviewUrl(bug.key, { sha256: lowResSha })}?w=1080`,
    ]);
    await loadImage(landImgs[0], 1080, 675);
    await loadImage(landImgs[1], 360, 240);
    expect(landImgs[0].className).toContain('object-contain');
    expect(landImgs[0].className).toContain('max-h-[40vh]');
    expect(landImgs[0].className).not.toContain('object-cover');
    expect(landImgs[0].style.maxWidth).toBe('min(100%, 1080px)');
    expect(landImgs[1].className).toContain('object-contain');
    expect(landImgs[1].className).toContain('max-w-full');
    expect(landImgs[1].className).toContain('w-auto');
    expect(landImgs[1].style.maxWidth).toBe('min(100%, 360px)');

    // Single-line caption with filename + resolution and capturedAt in title tooltip.
    const captions = [...desktopLandDetail.querySelectorAll<HTMLElement>('figcaption')];
    expect(captions[0].textContent).toContain('desktop-landscape.png');
    expect(captions[0].textContent).toContain('1440 × 900');
    expect(captions[0].title).toContain(`采集时间 ${at}`);
    expect(captions[1].textContent).toContain('360 × 240');

    // Desktop AC detail (3 portraits): switches to portrait 2-3 col grid capped at 44vh.
    const desktopPortDetail = await renderDetail('ac2', 'regular');
    const portGrid = desktopPortDetail.querySelector<HTMLElement>('[data-evidence-gallery-grid="portrait"]')!;
    expect(portGrid).toBeTruthy();
    expect(portGrid.className).toContain('@[420px]:grid-cols-2');
    expect(portGrid.className).toContain('@[720px]:grid-cols-3');
    const portImgs = [...desktopPortDetail.querySelectorAll<HTMLImageElement>('img')];
    await loadImage(portImgs[0], 390, 844);
    await loadImage(portImgs[1], 390, 844);
    await loadImage(portImgs[2], 390, 1400);
    expect(portImgs.every(img => img.className.includes('max-h-[44vh]') && img.className.includes('object-contain') && !img.className.includes('object-cover'))).toBe(true);
    expect(portImgs[0].style.maxWidth).toBe('min(100%, 390px)');

    // Compact (mobile) AC detail: portrait uses 2-col compact grid, landscape uses 1-col, both capped at 45dvh, lightbox works.
    const mobilePortDetail = await renderDetail('ac2', 'compact');
    expect(mobilePortDetail.className).toContain('px-3');
    expect(mobilePortDetail.querySelector('[data-evidence-gallery-grid="portrait"]')?.className).toContain('grid-cols-2');
    const mobilePortImgs = [...mobilePortDetail.querySelectorAll<HTMLImageElement>('img')];
    await loadImage(mobilePortImgs[0], 390, 844);
    expect(mobilePortImgs[0].className).toContain('max-h-[45dvh]');
    expect(mobilePortImgs[0].className).toContain('object-contain');

    const mobileTrigger = mobilePortDetail.querySelector<HTMLButtonElement>('button[aria-label^="放大图片"]')!;
    await click(mobileTrigger);
    expect(lightboxState()).toMatchObject({ index: 0, items: [
      { originalPath: ticketPreviewUrl(bug.key, { sha256: portraitShaA }) },
      { originalPath: ticketPreviewUrl(bug.key, { sha256: portraitShaB }) },
      { originalPath: ticketPreviewUrl(bug.key, { sha256: portraitShaC }) },
    ] });
    setLightboxState(null);

    // Delivery EvidencePreview renders the exact same EvidenceMediaGrid (desktop portrait & compact landscape) + Lightbox.
    const portraitCard = { kind: 'evidence' as const, ticketKey: bug.key, summary: '竖图交付证据包', artifacts: portraitFiles.map(f => ({ uri: f.uri, mediaType: 'image' as const })) };
    await act(() => root.render(<LayoutProvider value="regular"><QueryClientProvider client={cache}><EvidencePreview api={api} generation={1} card={portraitCard} /></QueryClientProvider></LayoutProvider>));
    const previewPortGrid = host.querySelector<HTMLElement>('[data-evidence-gallery-grid="portrait"]')!;
    expect(previewPortGrid).toBeTruthy();
    expect(previewPortGrid.className).toContain('@[720px]:grid-cols-3');
    expect(host.querySelector('hr')).toBeNull();
    const previewImgs = [...host.querySelectorAll<HTMLImageElement>('img')];
    await loadImage(previewImgs[0], 390, 844);
    expect(previewImgs[0].style.maxWidth).toBe('min(100%, 390px)');
    expect(previewImgs[0].className).toContain('max-h-[44vh]');
    await click(host.querySelector<HTMLButtonElement>('button[aria-label^="放大图片"]')!);
    expect(lightboxState()).toMatchObject({ index: 0, items: [
      { originalPath: ticketPreviewUrl(bug.key, { sha256: portraitShaA }) },
      { originalPath: ticketPreviewUrl(bug.key, { sha256: portraitShaB }) },
      { originalPath: ticketPreviewUrl(bug.key, { sha256: portraitShaC }) },
    ] });
    setLightboxState(null);

    const landCard = { kind: 'evidence' as const, ticketKey: bug.key, summary: '横图交付证据包', artifacts: mixedFiles.slice(0, 2).map(f => ({ uri: f.uri, mediaType: 'image' as const })) };
    await act(() => root.render(<LayoutProvider value="compact"><QueryClientProvider client={cache}><EvidencePreview api={api} generation={1} card={landCard} /></QueryClientProvider></LayoutProvider>));
    const section = host.querySelector('section')!;
    expect(section.className).toContain('px-3');
    expect(section.querySelector('[data-evidence-gallery-grid="landscape"]')?.className).toContain('grid-cols-1');
    const galleryImgs = [...section.querySelectorAll<HTMLImageElement>('img')];
    await loadImage(galleryImgs[0], 1080, 675);
    await loadImage(galleryImgs[1], 360, 240);
    expect(galleryImgs[0].className).toContain('max-h-[45dvh]');
    expect(galleryImgs[0].className).toContain('object-contain');
    expect(galleryImgs[0].className).not.toContain('object-cover');
    expect(galleryImgs[1].style.maxWidth).toBe('min(100%, 360px)');
  });

  it('renders both ac and legacy e2e thread events identically as AC', () => {
    for (const status of ['pending', 'passed', 'failed', 'skipped'] as const) {
      const acEvent = { kind: 'ac', title: 'Caption is visible', status } as const;
      const legacyEvent = { kind: 'e2e', title: 'Caption is visible', status } as const;
      expect(ticketEventText(acEvent)).toBe(ticketEventText(legacyEvent));
      expect(ticketEventText(acEvent)).toMatch(/^AC「Caption is visible」/);
      expect(eventVisual(acEvent)).toEqual(eventVisual(legacyEvent));
    }
  });
});
