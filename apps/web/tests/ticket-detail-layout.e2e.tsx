// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Source: Branch delivery and ticket detail redesign spec D1-D4, BDC_5a and review follow-up.
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { canPlanTicket } from '@wrenyard/protocol/common';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PiRuntimeService,
  RpcRouter,
  TicketBoard,
  TicketRouterService,
  fixedBudget,
  normalizeWrenyardServiceConfig,
  registerProjectHandlers,
  registerTicketHandlers,
  reviewClipPath,
  reviewIntentHash,
  verifyAcceptanceArtifact,
} from '../../../tests/spec/_web-daemon';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { closeSidePanel, getSidePanelState } from '../src/renderer/lib/side-panel';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { LightboxHost } from '../src/renderer/components/lightbox';
import { setLightboxState } from '../src/renderer/components/lightbox-store';
import { TicketCiPanel } from '../src/renderer/pages/tickets/TicketDetailTabs';
import { apiFetch } from '../src/renderer/lib/web-transport';

vi.mock('../src/renderer/lib/web-transport', async importOriginal => ({
  ...await importOriginal<typeof import('../src/renderer/lib/web-transport')>(), apiFetch: vi.fn(),
}));

const { act } = React;
const generation = 7;
let workspace: string;
let rpc: RpcRouter;
let cache: QueryClient;
let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
let service: TicketRouterService;
let runtime: PiRuntimeService;
const api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
const mockFetch = vi.mocked(apiFetch);
const screenshot = join(import.meta.dirname, '../../../docs/images/agents.png');
const recording = reviewClipPath();

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'ticket-detail-layout-'));
  vi.stubEnv('WRENYARD_STATE_HOME', workspace);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mockFetch.mockReset();
  setLightboxState(null);
  const checkout = join(workspace, 'checkout');
  execFileSync('git', ['init', '-qb', 'main', checkout]);
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', 'chore: initialize fixture'], { cwd: checkout });
  await mkdir(join(workspace, 'projects', 'sample'), { recursive: true });
  await writeFile(join(workspace, 'projects', 'sample', 'sample.fmproj'), JSON.stringify({
    name: 'sample', description: 'Detail layout fixture', hosts: { [hostname()]: checkout, Atlas: checkout },
    git: { remote: checkout, default_branch: 'main' },
    delivery: { checks: [{ command: 'pnpm run verify:project', name: '项目全量检查' }] },
  }));
  await mkdir(join(workspace, 'docs'), { recursive: true });
  await writeFile(join(workspace, 'docs', 'detail.md'), '# Detail requirements\n\nThe preview remains readable.\n');
  const readConfig = () => normalizeWrenyardServiceConfig({ envName: 'Atlas', workspace: { root: workspace } }, { configDir: workspace });
  runtime = new PiRuntimeService({ readConfig });
  service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime);
  rpc = new RpcRouter();
  registerProjectHandlers(rpc, { workspaceRoot: workspace });
  registerTicketHandlers(rpc, service, runtime, readConfig);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  closeSidePanel();
});

afterEach(async () => {
  setLightboxState(null);
  await act(() => root.unmount());
  container.remove();
  cache.clear();
  closeSidePanel();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await service.stop();
  await runtime.shutdown();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(workspace, { recursive: true, force: true });
});

async function openTicket(key: string, layout: 'regular' | 'compact' = 'regular', warmSessions = true, wide = false) {
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      Object.defineProperty(target, 'clientWidth', { configurable: true, value: wide ? 1200 : 600 });
      this.callback([], this as unknown as ResizeObserver);
    }
    disconnect() {}
    unobserve() {}
  });
  const queryKey = ['workspace', generation, 'ticket', key];
  const detail = await cache.fetchQuery({ queryKey, queryFn: () => api.ticket.get({ key }) });
  const parentKey = detail.story_key ?? detail.parent;
  if (parentKey) await cache.fetchQuery({ queryKey: ['workspace', generation, 'ticket', parentKey], queryFn: () => api.ticket.get({ key: parentKey }) });
  if (!canPlanTicket(detail.type) && !detail.story_key) {
    await cache.fetchQuery({ queryKey: [...queryKey, 'chat'], queryFn: () => api.ticket.chat.list({ key }) });
    if (warmSessions) await cache.fetchQuery({ queryKey: [...queryKey, 'sessions'], queryFn: () => api.ticket.session.list({ key }) });
  }
  await act(() => root.render(<QueryClientProvider client={cache}><LayoutProvider value={layout}>
    {renderPanelContent({ view: 'ticket', generation, ticketKey: key }, api, null)}
  </LayoutProvider></QueryClientProvider>));
  return container.querySelector('article')!;
}

async function bindWorktree(key: string) {
  const tree = await rpc.invoke('project.worktree.create', { project: 'sample' }) as { worktree_id: string; branch: string; path: string };
  await api.ticket.update({ key, worktree_id: tree.worktree_id });
  return tree;
}

async function addEvidence(key: string, todo = '1234abcd') {
  const directory = join(workspace, 'evidence', key, todo, 'ac', 'ac1');
  await mkdir(directory, { recursive: true });
  const image = join(directory, 'shot.png');
  const video = join(directory, 'clip.webm');
  const overviewImage = join(directory, '../../overview.png');
  await Promise.all([copyFile(screenshot, image), copyFile(recording, video),
    copyFile(join(import.meta.dirname, '../../../docs/images/mobile/390x844-light.png'), overviewImage)]);
  const now = Date.now();
  const captures = [[image, 'ac/ac1/shot.png'], [video, 'ac/ac1/clip.webm'], [overviewImage, 'overview.png']];
  await Promise.all(captures.map(([path], index) => {
    const time = new Date(now - index * 1000);
    return utimes(path, time, time);
  }));
  const artifacts = await Promise.all(captures.map(async ([path, relative]) => ({
    uri: `state://evidence/${key}/${todo}/${relative}`,
    ...await verifyAcceptanceArtifact(path, join(workspace, 'evidence', key, todo)),
  })));
  TicketBoard.run(workspace, false, board => {
    if (board.view(key).status !== 'in_progress') board.move(key, 'in_progress', 'local');
    board.handoff(key, 'a'.repeat(40), artifacts);
  });
  return artifacts;
}

async function richTicket() {
  const story = await api.ticket.create({ title: 'Readable detail', type: 'story', project: 'sample' });
  const upload = await api.ticket.attachment.upload({ name: 'notes.md', data: Buffer.from('# Uploaded notes\nFull text').toString('base64') });
  const created = await api.ticket.create({ title: 'Repair the detail layout', description: '## Goal\nKeep every action reachable.', project: 'sample', parent: story.key,
    priority: 'high', labels: ['v2', 'ui'], spec_paths: ['docs/detail.md'], uploads: [upload.token],
    ac: [{ title: 'Wide preview', description: 'The complete preview is visible.' }, { title: 'Empty state', description: 'No item shows the empty label.' }],
    spec_tests: [
      { id: 'ST-SECRET', feature: 'Hidden feature', rule: 'Hidden rule', example: 'Hidden example', kind: 'example', status: 'passed', command: 'printf "passed output\\n"' },
      { id: 'ST-FAILED', feature: 'Other feature', rule: 'Other rule', example: 'Other example', kind: 'example', status: 'passed', command: 'printf "stdout chunk\\n"; printf "stderr chunk\\n" >&2; exit 1' },
    ] });
  const tree = await bindWorktree(created.key);
  await writeFile(join(tree.path, 'detail.txt'), 'detail');
  execFileSync('git', ['add', 'detail.txt'], { cwd: tree.path });
  execFileSync('git', ['commit', '-qm', 'fix: adjust detail layout'], { cwd: tree.path });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tree.path, encoding: 'utf8' }).trim();
  TicketBoard.run(workspace, false, board => {
    board.claim(created.key, { todo_id: tree.worktree_id, worktree_id: tree.worktree_id, branch: tree.branch });
    const candidate = board.handoff(created.key, head);
    board.recordReview(created.key, head, reviewIntentHash(candidate),
      { whatChanged: 'Updated the detail layout.', whatVerified: 'Prepared the review.', decisionNeeded: true, reason: 'Confirm the change.' }, []);
  });
  await expect(rpc.invoke('ticket.deliver', { key: created.key }, { actor: 'bot:sample-bot' })).rejects.toMatchObject({ data: { code: 'failed_spec_tests' } });
  await addEvidence(created.key, tree.worktree_id);
  await api.ticket.create({ title: 'Confirm the details', type: 'subtask', parent: created.key, project: 'sample' });
  TicketBoard.run(workspace, false, board => {
    board.markAc(created.key, 'ac1', 'passed', 'Both media files are readable.', 'ticket-bot');
  });
  return { story, created, tree };
}

async function click(element: Element) {
  await act(() => { element.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
}

async function keydown(element: Element, key: string) {
  await act(() => { element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); });
}

async function selectTab(panel: HTMLElement, name: string) {
  const tab = Array.from(panel.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(button => button.textContent?.startsWith(name))!;
  await click(tab);
  return tab;
}

// Source: three-column workbench spec §7.
describe('Ticket detail properties and tabs', () => {
  it('opens the full canvas with the discussion below the description and ordered inspector sections', async () => {
    const { story, created, tree } = await richTicket();
    const panel = await openTicket(created.key, 'regular', true, true);
    expect(panel.querySelector('header')?.textContent).toContain(created.title);
    expect(panel.querySelector('[aria-label="属性"], [role="tablist"]')).toBeNull();
    expect(panel.querySelector('[data-property="env"]')?.textContent).toBe('Atlas');
    const delivery = panel.querySelector<HTMLButtonElement>('button[data-property="delivery"]')!;
    expect(delivery.textContent).toBe('交付到：main');
    expect(delivery.title).toContain(`工作分支 ${tree.branch} → main`);
    expect(panel.querySelector('[aria-label="讨论"]')?.textContent).toContain('Wide preview');
    const change = () => panel.querySelector<HTMLElement>('[data-section="变更"]');
    await act(async () => vi.waitFor(() => expect(change()?.textContent).toContain('detail.txt')));
    expect(change()?.querySelector('button')?.textContent).toBe('+1');
    expect(Array.from(panel.querySelectorAll('[role="complementary"] [data-section]'), section => section.getAttribute('aria-label'))).toEqual([
      '变更', '自动化测试', '附件', '相关单据',
    ]);
    expect(panel.querySelector('[role="complementary"]')?.textContent).toContain(story.key);
    expect(panel.querySelector('[aria-label="验收条目证据"] img[alt="overview.png"]')).toBeTruthy();
    const checks = panel.querySelector<HTMLDetailsElement>('[aria-label="自动化测试"]')!;
    expect(checks.open).toBe(true);
    expect(checks.querySelector('summary')?.textContent).toContain('1/3');
    const ci = checks.querySelector('[aria-label="CI 命令"]')!;
    expect(ci.querySelectorAll('details')).toHaveLength(3);
    expect(ci.querySelector('summary[title="pnpm run verify:project"] code')?.textContent).toBe('pnpm run verify:project');
    expect(ci.textContent).not.toContain('项目全量检查');
    expect(ci.textContent).not.toContain('合入时运行');
    expect(ci.textContent).toContain('退出 1');
    const sources = Array.from(ci.querySelectorAll('summary span'), node => node.textContent).filter(text => text === '单据' || text === '项目');
    expect(sources).toEqual(['单据', '单据', '项目']);
    for (const hidden of ['ST-SECRET', 'ST-FAILED', 'Hidden feature', 'Hidden rule', 'Hidden example', 'Other feature', 'Other rule', 'Other example']) {
      expect(ci.textContent).not.toContain(hidden);
    }
    expect(Array.from(ci.querySelectorAll('details'), row => row.open)).toEqual([true, false, false]);
    await act(async () => vi.waitFor(() => {
      expect(ci.querySelector('details:nth-of-type(1) pre')?.textContent).toContain('stdout chunk');
      expect(ci.querySelector('details:nth-of-type(1) pre')?.textContent).toContain('stderr chunk');
    }));
    const output = ci.querySelector('details:nth-of-type(1) pre')!;
    expect(output.querySelector('.text-red-800')?.textContent).toContain('stderr chunk');
    expect(output.querySelector('[class="text-foreground/85"]')?.textContent).toContain('stdout chunk');
  }, 30_000);

  it('renders compact AC rows without bordered cards', async () => {
    const { created } = await richTicket();
    const panel = await openTicket(created.key, 'regular', true, true);
    const cards = panel.querySelectorAll('[aria-label="验收条目"] article');
    expect(cards).toHaveLength(2);
    expect(cards[0].textContent).toContain('Wide preview');
    expect(cards[0].textContent).toContain('The complete preview is visible.');
    expect(cards[0].textContent).toContain('已通过');
    expect(cards[0].querySelector('[data-surface="card"]')).toBeNull();
    expect(cards[0].textContent).toContain('单据助手：Both media files are readable.');
    const description = cards[0].querySelector('header p')!;
    expect(description.textContent).toContain('The complete preview is visible.');
    expect(description.classList).not.toContain('line-clamp-2');
    expect(cards[0].querySelector('[data-lightbox-root] img')).toBeTruthy();
    expect(cards[0].querySelector('[data-lightbox-root] video')).toBeNull();
    expect(cards[0].querySelector('[data-lightbox-root] button[aria-label="播放视频 · clip.webm"]')).toBeTruthy();
    expect(cards[0].querySelectorAll('img[alt="shot.png"]')).toHaveLength(1);
    expect(cards[0].querySelector('[data-lightbox-root]')?.classList).toContain('grid-cols-4');
    expect(cards[1].textContent).toContain('待验收');
    expect(cards[0].textContent).not.toContain('ac1');
    expect(panel.querySelector('[aria-label="完整描述"]')).toBeNull();
  }, 30_000);

  it('lists specification, upload and evidence files and opens real Markdown content', async () => {
    const { created } = await richTicket();
    const panel = await openTicket(created.key, 'regular', true, true);
    const files = Array.from(panel.querySelectorAll('[aria-label="附件文件"] > li'));
    expect(files.map(file => file.textContent)).toEqual([
      expect.stringContaining('detail.md'), expect.stringContaining('notes.md'), expect.stringContaining('shot.png'),
      expect.stringContaining('clip.webm'), expect.stringContaining('overview.png'),
    ]);
    expect(files[0].textContent).toContain('B');
    expect(files[1].textContent).toContain('B');
    expect(files[2].textContent).toContain('KB');
    await click(files[0].querySelector('button')!);
    const active = getSidePanelState();
    expect(active).toMatchObject({ view: 'ticket-file', ticketKey: created.key });
    if (active.view !== 'ticket-file') throw new Error('Expected the attachment preview');
    const target = { view: 'ticket-file' as const, generation, ticketKey: active.ticketKey, fileId: active.fileId, name: active.name };
    await act(() => root.render(<QueryClientProvider client={cache}><LayoutProvider>
      {renderPanelContent(target, api, null)}
    </LayoutProvider></QueryClientProvider>));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('The preview remains readable.')));
  }, 30_000);

  it('uses four touch-friendly tabs on compact screens', async () => {
    const { created } = await richTicket();
    const compact = await openTicket(created.key, 'compact');
    expect(compact.className).toContain('[&_button]:min-h-11');
    expect(compact.querySelector('[role="complementary"]')).toBeNull();
    expect(Array.from(compact.querySelectorAll('[role="tab"]'), tab => tab.textContent)).toEqual([
      expect.stringMatching(/^讨论\d+$/), '会话0', '测试', '变更', '附件', '相关单据',
    ]);
    expect(compact.querySelectorAll('textarea')).toHaveLength(1);
    expect(compact.querySelector('[aria-label="更多属性"]')).toBeNull();
    await selectTab(compact, '测试');
    expect(compact.querySelector('[aria-label="自动化测试"] h3')?.textContent).toContain('1/3');
    expect(compact.querySelector('[aria-label="验收条目"] header')?.textContent).toContain('1/2');
    expect(compact.querySelector('[aria-label="验收条目证据"]')?.classList).toContain('grid-cols-4');
  }, 30_000);

  it('uses child progress for Stories without execution-only properties', async () => {
    const story = await api.ticket.create({ title: 'Plan readable details', type: 'story', description: '## 验收标准\n- Keep the details readable.',
      project: 'sample', labels: ['v2'], spec_paths: ['docs/detail.md'] });
    const first = await api.ticket.create({ title: 'First child', parent: story.key, project: 'sample' });
    await api.ticket.create({ title: 'Second child', parent: story.key, project: 'sample' });
    TicketBoard.run(workspace, false, board => {
      board.move(first.key, 'in_progress', 'local');
      board.completeDelivery(first.key, { actor: 'local' }, { commit: null, candidate: null, released: true, evidence: [] });
    });
    const panel = await openTicket(story.key, 'regular', true, true);
    expect(panel.querySelector('[aria-label="属性"], [role="tablist"], [aria-label="Thread"]')).toBeNull();
    expect(panel.querySelector('[data-property="progress"]')?.textContent).toContain('1/2');
    expect(panel.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('1');
    const description = panel.querySelector('[aria-label="描述"]')!;
    expect(description.textContent).toContain('Keep the details readable.');
    expect(panel.querySelector('[aria-label="附件文件"]')?.textContent).toContain('detail.md');
    expect(panel.textContent).not.toMatch(/交付到|独占工作树|技术细节/);
    expect(panel.querySelector('[data-property="commit"]')).toBeNull();
    expect(panel.querySelector('[aria-label="相关单据"]')?.textContent).toContain('First child');
    const compact = await openTicket(story.key, 'compact');
    expect(compact.querySelector('header button[aria-label="编辑标题"]')).toBeNull();
    expect(compact.textContent).not.toContain('进行中或已关闭的 Story 已锁定需求内容');
    expect(compact.textContent).not.toContain('需求已锁定');
    const lockedEdit = compact.querySelector<HTMLButtonElement>('button[aria-label="编辑"]')!;
    expect(lockedEdit).toBeTruthy();
    expect(lockedEdit.dataset.locked).toBe('true');
    await click(lockedEdit);
    await act(async () => vi.waitFor(() => expect(document.querySelector('[data-slot="popover-content"][data-open][aria-label="需求已锁定"]')?.textContent).toContain('supersedes')));
    expect(compact.querySelector('form[aria-label="编辑 Story"]')).toBeNull();
  });

  // Source: ticket detail discussion and sessions tabs spec, sections 1 and 4.
  it('opens an Epic on its subordinate tickets and skips the discussion and session requests', async () => {
    const epic = await api.ticket.create({ title: 'Plan report exports', type: 'epic', project: 'sample' });
    const story = await api.ticket.create({ title: 'Export reports', type: 'story', parent: epic.key, project: 'sample' });
    const chat = vi.spyOn(api.ticket.chat, 'list');
    const sessions = vi.spyOn(api.ticket.session, 'list');
    const panel = await openTicket(epic.key, 'regular', true, true);
    expect(panel.querySelector('[role="tablist"], [aria-label="Thread"], textarea')).toBeNull();
    expect(panel.querySelector('[aria-label="相关单据"]')?.textContent).toContain(story.title);
    expect(panel.querySelector('[aria-label="自动化测试"]')).toBeNull();
    expect(chat).not.toHaveBeenCalled();
    expect(sessions).not.toHaveBeenCalled();
  });

  // Source: ticket detail discussion and sessions tabs spec, section 3.
  it('opens distinct transcripts for the historical Worker and Reviewer of a Bug', async () => {
    const { key } = await api.ticket.create({ title: 'Repair report output', type: 'bug' });
    await api.ticket.create({ title: 'Update the CSV output', type: 'subtask', parent: key });
    vi.useFakeTimers({ toFake: ['Date'] });
    const workerTime = '2026-01-02T10:00:00.000Z';
    const reviewerTime = '2026-01-02T11:00:00.000Z';
    vi.setSystemTime(new Date(workerTime));
    await api.ticket.transition({ key, to: 'in_progress' });
    TicketBoard.run(workspace, false, board => board.addSession(key, { sessionId: 'worker-old', kind: 'worker', model: 'fixture/coder', status: 'completed' }, 'session'));
    vi.setSystemTime(new Date(reviewerTime));
    TicketBoard.run(workspace, false, board => board.addSession(key, { sessionId: 'review-new', kind: 'reviewer', focus: 'code', model: 'fixture/reviewer', status: 'running' }, 'session'));
    const panel = await openTicket(key);
    expect(Array.from(panel.querySelectorAll('[role="tab"]'), tab => tab.textContent)).toEqual([
      expect.stringMatching(/^讨论\d+$/), '会话2', '测试', '变更', '附件', '相关单据',
    ]);
    expect(panel.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toMatch(/^讨论/);
    await act(() => cache.invalidateQueries({ queryKey: ['workspace', generation, 'ticket', key], exact: true }));
    await act(async () => vi.waitFor(() => expect(panel.querySelector('[data-property="status"]')?.textContent).toContain('进行中')));
    expect(panel.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toMatch(/^讨论/);
    const discussion = panel.querySelector<HTMLElement>('[role="tabpanel"]')!;
    const form = panel.querySelector('form[data-composer]')!;
    const field = form.querySelector('textarea')!;
    const footer = form.parentElement!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, 'Review this draft.');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await selectTab(panel, '相关单据');
    expect(panel.querySelector('[aria-label="相关单据"]')?.textContent).toContain('Update the CSV output');
    await selectTab(panel, '会话');
    expect(discussion.style.display).toBe('none');
    expect(footer.style.display).toBe('none');
    const rows = Array.from(panel.querySelectorAll('[aria-label="会话记录"] button'));
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('代码评审');
    expect(rows[0].textContent).toContain('评审员');
    expect(rows[0].querySelector('[aria-label="运行中"]')).toBeTruthy();
    expect(rows[0].getAttribute('title')).toContain('Pi · Reviewer');
    expect(rows[1].textContent).toContain('执行员');
    expect(rows[1].querySelector('[aria-label="空闲"]')).toBeTruthy();
    expect(rows[1].querySelector('[aria-label="已完成"]')).toBeNull();
    for (const [index, sessionId] of ['review-new', 'worker-old'].entries()) {
      await click(rows[index]);
      expect(getSidePanelState()).toMatchObject({ view: 'transcript', ticketKey: key, sessionId, generation });
    }
    await selectTab(panel, '讨论');
    expect(discussion.style.display).not.toBe('none');
    expect(footer.style.display).not.toBe('none');
    expect(panel.querySelector<HTMLTextAreaElement>('form[data-composer] textarea')?.value).toBe('Review this draft.');

    const target = getSidePanelState();
    if (target.view !== 'transcript') throw new Error('Expected a transcript');
    const events = vi.spyOn(api.ticket.session, 'events');
    await act(() => root.render(<QueryClientProvider client={cache}>{renderPanelContent(target, api, null)}</QueryClientProvider>));
    await act(async () => vi.waitFor(() => expect(container.querySelector('[aria-label="Transcript"]')?.textContent).toContain('暂无会话消息')));
    expect(events).toHaveBeenCalledWith({ key, sessionId: 'worker-old', direction: 'backward', view: 'transcript' });
  });

  // Source: ticket detail discussion and sessions tabs spec, section 3.
  it('omits empty overview sections and keeps the Sessions empty state', async () => {
    const empty = await api.ticket.create({ title: 'Empty detail' });
    const panel = await openTicket(empty.key);
    expect(panel.querySelector('[aria-label="发送给单据助手"]')).toBeTruthy();
    await selectTab(panel, '会话');
    expect(panel.querySelector('#ticket-' + empty.key + '-sessions-panel')?.textContent).toBe('无');
  });

  // Source: ticket detail discussion and sessions tabs spec, section 3.
  it('shows a session list failure only in the Sessions tab', async ({ onTestFinished }) => {
    notifyManager.setScheduler(queueMicrotask);
    onTestFinished(() => notifyManager.setScheduler(defaultScheduler));
    const { key } = await api.ticket.create({ title: 'Open unavailable sessions' });
    vi.spyOn(api.ticket.session, 'list').mockRejectedValue(new Error('Connection lost'));
    const panel = await openTicket(key, 'regular', false);
    const queryKey = ['workspace', generation, 'ticket', key, 'sessions'];
    await act(async () => vi.waitFor(() => expect(cache.getQueryState(queryKey)?.status).toBe('error')));
    expect(panel.querySelector('#ticket-' + key + '-discussion-panel [role="alert"]')).toBeNull();
    await selectTab(panel, '会话');
    expect(panel.querySelector('[role="tabpanel"] [role="alert"]')?.textContent).toBe('读取会话列表失败：Connection lost');
  });

  it('keeps a blocked reason in its own property and recycles delivered worktree and commit metadata', async () => {
    const blocked = await api.ticket.create({ title: 'Blocked detail', project: 'sample' });
    const reason = 'Waiting for a product decision with a complete explanation';
    TicketBoard.run(workspace, false, board => {
      board.claim(blocked.key, { todo_id: '1234abcd', worktree_id: '1234abcd', branch: 'detail' });
      board.move(blocked.key, 'blocked', 'local', reason);
    });
    const blockedPanel = await openTicket(blocked.key);
    const property = blockedPanel.querySelector('[data-property="blocked"]')!;
    expect(property.textContent).toContain(reason);
    expect(property.getAttribute('title')).toBe(reason);
    expect(property.closest('details')).toBeNull();
    await selectTab(blockedPanel, '会话');
    expect(property.isConnected).toBe(true);

    const delivered = await api.ticket.create({ title: 'Delivered detail', project: 'sample' });
    const sha = 'b'.repeat(40);
    TicketBoard.run(workspace, false, board => {
      board.claim(delivered.key, { todo_id: '5678abcd', worktree_id: '5678abcd', branch: 'detail' });
      board.handoff(delivered.key, sha);
      board.completeDelivery(delivered.key, { actor: 'local' }, { commit: sha, candidate: sha, mergedBranch: 'main', released: true, evidence: [] });
    });
    const panel = await openTicket(delivered.key);
    expect(panel.querySelector('[data-property="delivery"]')?.textContent).toBe('已合入：main');
    expect(panel.querySelector('[aria-label="更多属性"]')).toBeNull();
  });

  it('formats integration and handoff CI summaries with 24-hour times', async () => {
    const created = await api.ticket.create({ title: 'CI summary', project: 'sample', spec_tests: [
      { feature: 'Check', rule: 'Run', example: 'Output', kind: 'example', status: 'passed', command: 'true' },
    ] });
    const detail = await api.ticket.get({ key: created.key });
    const renderLast = async (last: WorkspaceResult<'ticket.get'>['ci']['last']) => act(() => root.render(<QueryClientProvider client={cache}>
      <LayoutProvider><TicketCiPanel ticket={{ ...detail, ci: { ...detail.ci, last } }} api={api} generation={generation} /></LayoutProvider>
    </QueryClientProvider>));
    await renderLast(undefined);
    expect(container.querySelector('[aria-label="CI 命令"] p')?.textContent).toBe('尚未运行');
    expect(Array.from(container.querySelectorAll('[data-ci-command] summary'), row => row.textContent)).toEqual(['true单据未运行', 'pnpm run verify:project项目未运行']);
    await renderLast({ phase: 'integration', target: 'rsi@1a2b3c4', started_at: new Date(2026, 0, 2, 12, 3).toISOString() });
    expect(container.querySelector('[aria-label="CI 命令"] p')?.textContent).toBe('最近一次：rsi@1a2b3c4 · 12:03');
    await renderLast({ phase: 'handoff', started_at: new Date(2026, 0, 2, 11, 40).toISOString() });
    expect(container.querySelector('[aria-label="CI 命令"] p')?.textContent).toBe('最近一次：11:40');
  });

  it('rounds CI durations across the minute boundary and omits missing durations', async () => {
    const { key } = await api.ticket.create({ title: 'CI durations', project: 'sample' });
    const detail = await api.ticket.get({ key });
    const items = [undefined, 0, 59_949, 59_950, 119_500].map((duration_ms, index) => ({
      source: 'ticket' as const, state: 'passed' as const, command: `echo ${index}`, duration_ms,
    }));
    await act(() => root.render(<LayoutProvider>
      <TicketCiPanel ticket={{ ...detail, ci: { items, passed: items.length, total: items.length } }} api={api} generation={generation} />
    </LayoutProvider>));
    const rows = container.querySelectorAll('[data-ci-command]');
    expect(Array.from(rows, row => row.querySelector('summary span.font-mono')?.textContent)).toEqual([
      undefined, '0.0s', '59.9s', '1m 0s', '2m 0s',
    ]);
  });

  it('moves selection, tabIndex and focus with Arrow keys, Home and End', async () => {
    const created = await api.ticket.create({ title: 'Keyboard tabs' });
    const panel = await openTicket(created.key);
    const tabs = () => Array.from(panel.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const expectActive = (index: number) => {
      expect(tabs().map(tab => tab.getAttribute('aria-selected'))).toEqual(tabs().map((_, i) => String(i === index)));
      expect(tabs().map(tab => tab.tabIndex)).toEqual(tabs().map((_, i) => i === index ? 0 : -1));
      expect(document.activeElement).toBe(tabs()[index]);
    };
    const last = tabs().length - 1;
    tabs()[0].focus();
    await keydown(tabs()[0], 'ArrowRight');
    expectActive(1);
    await keydown(tabs()[1], 'ArrowLeft');
    expectActive(0);
    await keydown(tabs()[0], 'End');
    expectActive(last);
    await keydown(tabs()[last], 'Home');
    expectActive(0);
    await keydown(tabs()[0], 'ArrowLeft');
    expectActive(last);
  });

  it('closes video on backdrop after reporting errors and preserves image behavior', async () => {
    const trigger = document.body.appendChild(document.createElement('button'));
    await act(() => root.render(<LightboxHost />));
    await act(() => setLightboxState({ items: [{ name: 'clip.webm', src: '/clip.webm', mediaType: 'video' }], index: 0, trigger }));
    expect(container.querySelector('[role="dialog"] video')).toBeTruthy();
    await act(() => container.querySelector('video')!.dispatchEvent(new Event('error')));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('视频无法加载');
    await click(container.querySelector('[role="dialog"] .relative.min-h-0')!);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    await act(() => setLightboxState({ items: [{ name: 'preview.png', src: '/preview.png', mediaType: 'image' }], index: 0, trigger }));
    expect(container.querySelector('[role="dialog"] img')).toBeTruthy();
    expect(container.querySelector('[role="dialog"] video')).toBeNull();
    await click(container.querySelector('button[aria-label="关闭"]')!);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    trigger.remove();
  });

  it('downloads a real binary upload through the shared transport and revokes its object URL', async () => {
    const upload = await api.ticket.attachment.upload({ name: 'report.pdf', data: Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64') });
    const created = await api.ticket.create({ title: 'Download report', uploads: [upload.token] });
    const detail = await api.ticket.get({ key: created.key });
    const read = await api.ticket.file.read({ key: created.key, id: detail.files[0].id });
    const objectUrl = 'blob:app-download';
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue(objectUrl);
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    mockFetch.mockResolvedValueOnce(new Response(new Uint8Array([37, 80, 68, 70]), { status: 200 }));
    const panel = await openTicket(created.key, 'regular', true, true);
    const row = panel.querySelector('[aria-label="附件文件"] button')!;
    await click(row);
    await act(async () => vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(objectUrl)));
    expect(mockFetch).toHaveBeenCalledWith(read.url);
    expect(create).toHaveBeenCalledTimes(1);
    const anchor = anchorClick.mock.instances[0] as HTMLAnchorElement;
    expect(anchor.download).toBe('report.pdf');
    expect(anchor.href).toBe(objectUrl);
    expect(anchor.isConnected).toBe(false);
    expect(anchorClick).toHaveBeenCalledOnce();

    mockFetch.mockResolvedValueOnce(new Response('missing', { status: 404 }));
    await click(row);
    await act(async () => vi.waitFor(() => expect(panel.querySelector('[role="alert"]')?.textContent).toContain('HTTP 404')));
    expect(create).toHaveBeenCalledTimes(1);
  });
});
