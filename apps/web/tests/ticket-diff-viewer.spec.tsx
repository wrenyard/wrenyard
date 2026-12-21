// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Source: 2026-12-12 ticket detail architecture and diff viewer spec, sections 5.6–5.7 and 6 (ST-1), and the
// 2026-12-13 Zed-style diff view and directory tree. The change section and the diff view on top of a scripted
// bridge: a wide container shows a directory tree of the files beside the diff and a narrow or phone container
// stacks collapsible file sections, the scope switches to one commit, and an oversized, a binary and an unread file
// each say so. happy-dom does not lay out, so `ResizeObserver` is replaced to choose the width and the panels of
// the split report their share of it.
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChangeFile, TicketChangesResult, TicketDiffOmission, TicketDiffParams, TicketDiffResult } from '@wrenyard/protocol/workspace';
import { SidePanel } from '../src/renderer/app/side-panel/SidePanel';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { LayoutProvider } from '../src/renderer/lib/layout';
import type { OfflineOwner } from '../src/renderer/lib/offline-owner';
import { closeSidePanel, getSidePanelState, openSidePanel } from '../src/renderer/lib/side-panel';
import { TicketWorkbench } from '../src/renderer/pages/tickets/TicketWorkbench';
import { createWorkspaceBridge, type WorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';

// The reachability of the owning device is replaced: nothing else decides whether a live read may leave the Web App.
let offline: OfflineOwner | undefined;
vi.mock('../src/renderer/lib/queries', async original => ({
  ...await original<typeof import('../src/renderer/lib/queries')>(),
  useOfflineOwner: () => offline,
  useTicketOffline: () => offline,
}));

type Detail = WorkspaceResult<'ticket.get'>;
type Changes = WorkspaceResult<'ticket.changes'>;
type FixtureFile = ChangeFile & { omitted?: TicketDiffOmission };
type Mock = ReturnType<typeof vi.fn>;

const key = 'DEM-7';
const at = new Date().toISOString();
const base = '0'.repeat(40);
const first = 'a'.repeat(40);
const second = 'b'.repeat(40);
const NOTICE = '该设备当前离线，恢复连接后可查看实时内容或操作';
const longLine = 'long '.repeat(60).trim();
/** One real shaped patch: a context line, a removed line, two added lines, and a missing newline at the end. */
const appPatch = [
  'diff --git a/apps/web/src/app.tsx b/apps/web/src/app.tsx',
  'index 83db48f..bf269f4 100644',
  '--- a/apps/web/src/app.tsx',
  '+++ b/apps/web/src/app.tsx',
  '@@ -41,7 +41,9 @@ export function Home() {',
  '   const count = 1;',
  '-  const total = count + 1;',
  '+  const total = count + 2;',
  `+  const label = "${longLine}";`,
  '   return total;',
  '\\ No newline at end of file',
].join('\n');
const patchOf = (path: string) => [`diff --git a/${path} b/${path}`, 'index 0d0d0d..1e1e1e 100644', `--- a/${path}`, `+++ b/${path}`,
  '@@ -1,2 +1,3 @@', ' first', '-old', '+new', '+added', ''].join('\n');
/** An untracked file: the daemon makes one hunk that adds every line, without a `diff --git` header. */
const untrackedPatch = '@@ -0,0 +1,2 @@\n+first\n+second\n\\ No newline at end of file\n';

const app: FixtureFile = { path: 'apps/web/src/app.tsx', status: 'modified', additions: 3, deletions: 1 };
const rename: FixtureFile = { path: 'apps/web/src/old.css', oldPath: 'apps/web/src/theme.css', status: 'renamed', additions: 0, deletions: 0 };
const logo: FixtureFile = { path: 'assets/logo.png', status: 'added', additions: 0, deletions: 0, binary: true, omitted: 'binary' };
const huge: FixtureFile = { path: 'docs/huge.md', status: 'modified', additions: 30_000, deletions: 3, omitted: 'too_large' };
const late: FixtureFile = { path: 'docs/late.md', status: 'modified', additions: 120, deletions: 0, omitted: 'budget' };
const scopes: Record<string, FixtureFile[]> = {
  all: [app, rename, logo, huge, late],
  uncommitted: [{ path: 'notes.txt', status: 'untracked', additions: 2, deletions: 0 }, late],
  [`commit:${first}`]: [rename, logo],
  [`commit:${second}`]: [app, huge, late],
};
let summary: Changes;
let detail: Detail;

function detailOf(fields: Partial<Detail> = {}): Detail {
  return { key, type: 'task', title: 'Review the ledger changes', status: 'in_progress', project: 'demo', env: 'local', priority: 'medium',
    parent: null, story_key: null, assignee: null, reporter: 'local', labels: [], blocks: [], blocked_by: [], blocked_reason: null, resolution: null,
    description: 'Read the changes.', spec_paths: [], spec_tests: [], e2e: [], attachments: [], comments: [], history: [], sessions: [],
    meta: { todo_id: '1234abcd', worktree_id: '1234abcd', branch: 'wrenyard/1234abcd', candidate_commit: null, commit: null, merged_branch: null, attempts: 1 },
    delivery_target: { branch: 'rsi', push: false, isDefault: true }, comment_count: 0,
    spec_summary: { pending: 0, passed: 0, failed: 0, skipped: 0, total: 0 }, created_at: at, updated_at: at, children: [],
    ci: { passed: 0, total: 0, items: [] }, files: [], ...fields } as Detail;
}

/** What `ticket.changes` returns. Only `ticket.diff` reports that a file was left out. */
function summaryOf(fields: Partial<Changes> = {}): Changes {
  const files = (scope: string) => scopes[scope].map(({ omitted: _omitted, ...file }) => file);
  return { source: 'worktree', base, head: second, target: 'rsi', branch: 'wrenyard/1234abcd',
    worktree: { state: 'dirty', uncommitted: 1, untracked: 1 }, totals: { files: 5, additions: 30_123, deletions: 4 },
    files: files('all'), uncommittedFiles: files('uncommitted'), fingerprint: 'f'.repeat(16),
    commits: [
      { sha: second, subject: 'feat(web): add the diff view', authoredAt: at, files: 3, additions: 30_123, deletions: 3, changedFiles: files(`commit:${second}`) },
      { sha: first, subject: 'refactor(web): share the diff lines', authoredAt: at, files: 2, additions: 0, deletions: 1, changedFiles: files(`commit:${first}`) },
    ], ...fields };
}

function diffFor({ scope = 'all', commit, paths }: TicketDiffParams): TicketDiffResult {
  const files = scope === 'commit' ? scopes[`commit:${commit}`] : scopes[scope];
  const result = (files ?? []).filter(file => !paths || paths.includes(file.path)).map((file): TicketDiffResult['files'][number] => {
    const { omitted, ...rest } = file;
    // A file asked for by its path is read on its own, so the budget no longer leaves it out.
    if (paths || !omitted) return { ...rest, patch: file.status === 'untracked' ? untrackedPatch : file.path === app.path ? appPatch : patchOf(file.path) };
    return { ...rest, omitted };
  });
  return { fingerprint: summary.fingerprint, files: result, omittedFiles: result.filter(file => file.omitted).length };
}

/** A daemon that answers the reads of a ticket and of its changes; a `'fail'` change read times out. */
type Read = TicketChangesResult | 'fail';
type Respond = (method: string, params: Record<string, never>) => Promise<unknown>;
function daemon(read: () => Read): Respond {
  return async (method, params) => {
    if (method === 'ticket.get') return detail;
    if (method === 'ticket.changes') {
      const answer = read();
      if (answer === 'fail') throw Object.assign(new Error('Reading the changes timed out. Try again.'), { code: 'vcs_error' });
      return answer;
    }
    if (method === 'ticket.diff') return diffFor(params as unknown as TicketDiffParams);
    if (method === 'ticket.session.list' || method === 'ticket.summaries' || method === 'project.deliverySettings') return [];
    if (method === 'ticket.chat.list') return { activeRuns: [], messages: [] };
    throw new Error(`Unexpected request ${method}`);
  };
}
function bridge(read: () => Read = () => summary) {
  const invoke = vi.fn(daemon(read));
  return { invoke, api: createWorkspaceBridge(invoke as never) };
}

let host: HTMLDivElement;
let root: Root;
let cache: QueryClient;
let resizeCanvas: (width: number) => void;
let resizeDiff: (width: number) => void;
/** How every observed element reports a new width, by element: the split reports its group this way. */
let observed: Map<Element, (width: number) => void>;
const changesKey = ['workspace', 1, 'ticket', key, 'changes'] as const;
const changeSection = () => host.querySelector<HTMLElement>('[data-section="变更"]');

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  notifyManager.setScheduler(queueMicrotask);
  // happy-dom only mocks animation frames; a timer keeps the scroll tracking of the file list testable.
  vi.stubGlobal('requestAnimationFrame', (callback: (time: number) => void) => setTimeout(() => callback(performance.now()), 0));
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => clearTimeout(handle));
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      const report = (width: number) => this.callback([{ target, contentRect: new DOMRect(0, 0, width, 800) } as ResizeObserverEntry], this as unknown as ResizeObserver);
      observed.set(target, report);
      if (target.hasAttribute('data-ticket-canvas')) resizeCanvas = report;
      if (target.hasAttribute('data-ticket-diff')) resizeDiff = report;
    }
    disconnect() {}
    unobserve() {}
  });
  localStorage.clear();
  observed = new Map();
  closeSidePanel();
  offline = undefined;
  scopes.all = [app, rename, logo, huge, late];
  summary = summaryOf();
  detail = detailOf();
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  cache.setQueryData(['workspace', 1, 'ticket', key], detail);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  // Let the reads still in flight land before the tree goes away.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  await act(() => root.unmount());
  host.remove(); cache.clear(); closeSidePanel();
  notifyManager.setScheduler(defaultScheduler);
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});

/** Waits until `check` holds, with every update it waits for inside one act scope. */
async function settle(check: () => void) { await act(async () => { await vi.waitFor(check); }); }
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 5));
/** Lets the reads a render or an interaction started answer, inside act, before a test continues. */
async function flushed() { await act(async () => { await tick(); }); }
async function work(run: () => void) { await act(async () => { run(); await tick(); }); }
async function fire(element: Element | null | undefined, event: Event) {
  if (!element) throw new Error('Missing element to use');
  await work(() => { element.dispatchEvent(event); });
}
const click = (element: Element | null | undefined) => fire(element, new MouseEvent('click', { bubbles: true }));
async function choose(select: HTMLSelectElement, value: string) {
  await work(() => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
}
/** The ticket with its sections, `nextWidth` wide. */
async function openTicket(api: WorkspaceBridge) {
  await work(() => root.render(<QueryClientProvider client={cache}><TicketWorkbench api={api} generation={1} ticketKey={key} /></QueryClientProvider>));
  await work(() => resizeCanvas(1200));
  return changeSection;
}
/** The diff view of the ticket, as pushing it from the section renders it. */
async function openDiff(api: WorkspaceBridge, selection: { scope?: 'uncommitted' | 'commit'; commit?: string; file?: string } = {}, nextWidth = 1200, shell: 'regular' | 'compact' = 'regular') {
  await work(() => root.render(<QueryClientProvider client={cache}><LayoutProvider value={shell}>
    {renderPanelContent({ view: 'ticket-diff', generation: 1, ticketKey: key, ...selection }, api)}
  </LayoutProvider></QueryClientProvider>));
  await work(() => resizeDiff(nextWidth));
  const view = () => host.querySelector<HTMLElement>('[data-ticket-diff]')!;
  await settle(() => expect(view().querySelector('[data-diff-file], [role="status"], [role="alert"]')).toBeTruthy());
  return view;
}
const filesOf = (view: HTMLElement) => Array.from(view.querySelectorAll<HTMLDetailsElement>('[data-diff-file]'));
const file = (view: HTMLElement, path: string) => view.querySelector<HTMLDetailsElement>(`[data-diff-file="${path}"]`)!;
/** The rows of the tree: its folders and its files, each as `kind depth text`. */
const treeRows = (view: HTMLElement) => Array.from(view.querySelectorAll<HTMLButtonElement>('[data-diff-file-list] [data-tree-row]'));
const treeFiles = (view: HTMLElement) => Array.from(view.querySelectorAll<HTMLButtonElement>('[data-diff-file-list] [data-kind="file"]'));
const diffCalls = (invoke: Mock) => invoke.mock.calls.filter(call => call[0] === 'ticket.diff').map(call => call[1]);
const methods = (invoke: Mock) => invoke.mock.calls.map(call => call[0]);

describe('Ticket change section', () => {
  it('opens the full diff from the ticket totals without expanding the collapsed section', async () => {
    const section = await openTicket(bridge().api);
    const heading = section()!.querySelector('summary')!;
    await click(heading);
    expect(section()!.hasAttribute('open')).toBe(false);
    const totals = heading.querySelector('button[aria-label="查看全部变更的 Diff"]');
    expect(totals?.textContent).toBe('+30123−4');
    await click(totals);
    expect(getSidePanelState().stack.at(-1)?.target).toEqual({ view: 'ticket-diff', ticketKey: key, generation: 1 });
    expect(section()!.hasAttribute('open')).toBe(false);
    await click(heading);
    expect(section()!.hasAttribute('open')).toBe(true);
  });

  it.each([
    { additions: 2, deletions: 0, expected: '+2' },
    { additions: 0, deletions: 3, expected: '−3' },
    { additions: 0, deletions: 0, expected: undefined },
  ])('shows only nonzero totals in the narrow header with $additions additions and $deletions deletions', async ({ additions, deletions, expected }) => {
    summary = summaryOf({ totals: { files: 5, additions, deletions } });
    const section = await openTicket(bridge().api);
    await work(() => resizeCanvas(600));
    await click(host.querySelector('[role="tab"][id$="-relations"]'));
    const header = section()!.querySelector('header')!;
    expect(header.querySelector('button')?.textContent).toBe(expected);
  });

  it('lists each aggregate file once and opens its full path in the ticket diff', async () => {
    const { api, invoke } = bridge();
    const section = await openTicket(api);
    await settle(() => expect(section()?.textContent).toContain('app.tsx+3−1'));
    expect(diffCalls(invoke)).toHaveLength(0);
    expect(section()!.querySelector('summary')?.textContent).toBe('变更5+30123−4');
    const buttons = Array.from(section()!.querySelectorAll('li button'));
    expect(buttons.map(button => button.textContent)).toEqual(['app.tsx+3−1', 'old.css', 'logo.png', 'huge.md+30000−3', 'late.md+120']);
    for (const commit of summary.commits) {
      expect(section()!.textContent).not.toContain(commit.subject);
      expect(section()!.textContent).not.toContain(commit.sha.slice(0, 7));
    }
    await click(buttons.at(-1));
    expect(getSidePanelState().stack.at(-1)?.target).toEqual({ view: 'ticket-diff', ticketKey: key, generation: 1, file: late.path });
  });

  it('falls back to uncommitted files when they are the only changes', async () => {
    summary = summaryOf({ files: [], commits: [], totals: { files: 0, additions: 122, deletions: 0 } });
    const section = await openTicket(bridge().api);
    await settle(() => expect(section()?.textContent).toContain('notes.txt+2'));
    expect(section()!.querySelector('summary')?.textContent).toBe('变更2+122');
    await click(section()!.querySelector('button[title="notes.txt"]'));
    expect(getSidePanelState().stack.at(-1)?.target).toEqual({ view: 'ticket-diff', ticketKey: key, generation: 1, file: 'notes.txt' });
  });

  it('shows ten files and opens the full diff from the remaining count including truncated files', async () => {
    const files = Array.from({ length: 12 }, (_, index) => ({ ...app, path: `src/${index}.ts` }));
    summary = summaryOf({ files, filesTruncated: 2, totals: { files: 14, additions: 42, deletions: 14 } });
    const section = await openTicket(bridge().api);
    await settle(() => expect(section()?.textContent).toContain('还有 4 个文件'));
    expect(section()!.querySelector('summary')?.textContent).toBe('变更14+42−14');
    const buttons = Array.from(section()!.querySelectorAll<HTMLButtonElement>('li button'));
    expect(buttons.slice(0, -1).map(button => button.title)).toEqual(files.slice(0, 10).map(file => file.path));
    await click(buttons.at(-1));
    expect(getSidePanelState().stack.at(-1)?.target).toEqual({ view: 'ticket-diff', ticketKey: key, generation: 1 });
  });

  it.each([
    { name: 'a project without Git', result: { source: 'none' } as Partial<Changes>, shown: '' },
    { name: 'a ticket without any change or worktree', result: { source: 'delivered', worktree: undefined, files: [], commits: [], totals: { files: 0, additions: 0, deletions: 0 } }, shown: '' },
    { name: 'a branch that was deleted', result: { source: 'unavailable', notice: 'branch_missing' }, shown: '变更已不在仓库中' },
    { name: 'a device that has no checkout', result: { source: 'unavailable', notice: 'not_owner' }, shown: '请在归属设备上查看变更' },
  ])('shows $name without a diff entry', async ({ result, shown }) => {
    const read = summaryOf(result);
    const { api, invoke } = bridge(() => read);
    const section = await openTicket(api);
    if (!shown) {
      // The read has answered, yet no section appeared.
      await settle(() => expect(methods(invoke)).toContain('ticket.changes'));
      await flushed();
      expect(section()).toBeNull();
      return;
    }
    await settle(() => expect(section()?.textContent).toContain(shown));
    expect(section()!.querySelector('button[aria-label="查看 Diff"], button[aria-label="查看全部变更的 Diff"]')).toBeNull();
  });

  it('opens aggregate files from older nodes, keeps delivery notices and skips reads for a subtask following its parent', async () => {
    const { api, invoke } = bridge(() => summaryOf({ source: 'delivered', notice: 'legacy_delivery', worktree: undefined, uncommittedFiles: undefined, commitsTruncated: 3,
      commits: [{ sha: second, subject: 'feat(web): add the diff view', authoredAt: at, files: 3, additions: 10, deletions: 2 }] }));
    const section = await openTicket(api);
    await settle(() => expect(section()?.textContent).toContain('app.tsx+3−1'));
    expect(section()!.textContent).toContain('此单据合入时没有记录基准，只显示最后一个提交。');
    expect(section()!.textContent).not.toContain('另有 3 个提交未列出');
    expect(section()!.textContent).not.toContain('还有');
    await click(section()!.querySelector(`button[title="${app.path}"]`));
    expect(getSidePanelState()).toMatchObject({ view: 'ticket-diff', file: app.path });
    expect(getSidePanelState()).not.toHaveProperty('scope');
    closeSidePanel();
    await act(() => root.render(null));
    detail = detailOf({ story_key: 'DEM-1', meta: null });
    await act(() => cache.setQueryData(['workspace', 1, 'ticket', key], detail));
    const before = invoke.mock.calls.length;
    const following = await openTicket(api);
    expect(following()?.textContent).toContain('随父单执行');
    await click(following()!.querySelector('button'));
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: 'DEM-1' });
    expect(methods(invoke).slice(before)).not.toContain('ticket.changes');
  });

  it('keeps the recorded branch and commit of an offline device without asking, and retries a failed read', async () => {
    offline = { device: 'workstation-a', updatedAt: at };
    detail = detailOf();
    detail.meta = { ...detail.meta!, commit: second };
    cache.setQueryData(['workspace', 1, 'ticket', key], detail);
    const { api, invoke } = bridge();
    const section = await openTicket(api);
    expect(section()!.textContent).toContain(NOTICE);
    expect(section()!.textContent).toContain(`wrenyard/1234abcd · ${'b'.repeat(7)}`);
    expect(methods(invoke)).not.toContain('ticket.changes');
    await act(() => root.render(null));
    offline = undefined;
    let fail = true;
    const { api: flaky } = bridge(() => fail ? 'fail' : summary);
    const retry = await openTicket(flaky);
    await settle(() => expect(retry()?.querySelector('[role="alert"]')?.textContent).toContain('读取变更超时，请重试'));
    fail = false;
    await click(retry()!.querySelector('[role="alert"] button'));
    await settle(() => expect(retry()?.textContent).toContain('app.tsx+3−1'));
  });
});

describe('Ticket diff view', () => {
  it('shows a directory tree of the files beside the diff on a wide container, jumps to a file and switches to a single commit', async () => {
    const { api, invoke } = bridge();
    const view = await openDiff(api, {}, 1100);
    // Folders come first and a chain of single folders is one row; a file is its name with its change, never its folder.
    const rows = treeRows(view());
    expect(rows.map(row => `${row.dataset.kind} ${row.dataset.depth} ${row.textContent}`)).toEqual([
      'dir 0 apps/web/src2', 'file 1 Mapp.tsx+3−1', 'file 1 Rold.css', 'dir 0 assets1', 'file 1 Alogo.png', 'dir 0 docs2', 'file 1 Mhuge.md+30000−3', 'file 1 Mlate.md+120',
    ]);
    expect(rows[2].title).toBe('apps/web/src/theme.css → apps/web/src/old.css');
    expect(rows[0].style.paddingLeft).toBe('6px');
    expect(rows[1].style.paddingLeft).toBe('18px');
    // A file of at most 400 changed lines opens by default; an oversized, a binary or an unread one stays folded and says why.
    expect(filesOf(view()).map(entry => [entry.dataset.diffFile, entry.open])).toEqual([
      ['apps/web/src/app.tsx', true], ['apps/web/src/old.css', true], ['assets/logo.png', false], ['docs/huge.md', false], ['docs/late.md', false],
    ]);
    const header = (path: string) => file(view(), path).querySelector('summary')!;
    // Every file header stays on top of the canvas, with the file's name in bold above its folder.
    for (const entry of filesOf(view())) expect(entry.querySelector('summary')?.className).toContain('sticky top-0');
    expect(header('apps/web/src/app.tsx').title).toBe('apps/web/src/app.tsx');
    expect(header('apps/web/src/app.tsx').querySelector('[data-diff-file-name]')?.textContent).toBe('app.tsx');
    expect(header('apps/web/src/app.tsx').querySelector('[data-diff-file-dir]')?.textContent).toBe('apps/web/src');
    expect(header('apps/web/src/old.css').title).toBe('apps/web/src/theme.css → apps/web/src/old.css');
    expect(header('apps/web/src/old.css').querySelector('[data-diff-file-name]')?.textContent).toBe('theme.css → old.css');
    expect(header('assets/logo.png').textContent).toContain('二进制');
    expect(header('docs/huge.md').textContent).toContain('过大');
    expect(header('docs/late.md').textContent).toContain('未读取');
    expect(view().querySelector('[data-diff-summary]')?.textContent).toBe('5 文件+30123−4');

    // The code keeps both line numbers, the old and the new file's, and scrolls sideways under them.
    const block = file(view(), 'apps/web/src/app.tsx');
    const lines = Array.from(block.querySelectorAll('[data-diff-line]'));
    const numbers = (line: Element) => Array.from(line.querySelectorAll('[data-diff-number]')).map(number => number.textContent).join('|');
    expect(lines.map(line => [line.dataset.diffLine, numbers(line), line.querySelector('code')?.textContent])).toEqual([
      ['context', '41|41', '  const count = 1;'], ['removed', '42|', '  const total = count + 1;'], ['added', '|42', '  const total = count + 2;'],
      ['added', '|43', `  const label = "${longLine}";`], ['context', '43|44', '  return total;'],
    ]);
    // The light red and green tints are the one approved exception to the monochrome palette.
    expect(lines[1].querySelector('code')?.className).toContain('bg-destructive/9');
    expect(lines[2].querySelector('code')?.className).toContain('bg-success/9');
    expect(block.querySelector('[data-diff-hunk]')?.textContent).toBe('@@ -41,7 +41,9 @@ export function Home() {');
    expect(block.querySelector('.overflow-x-auto [data-diff-line] > code.whitespace-pre')).toBeTruthy();
    expect(block.textContent).toContain('文件末尾没有换行');

    const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView');
    await click(treeFiles(view())[4]);
    expect(scrolled.mock.contexts.at(-1)).toBe(file(view(), 'docs/late.md'));
    expect(scrolled.mock.lastCall?.[0]).toMatchObject({ block: 'start' });
    expect(file(view(), 'docs/late.md').open).toBe(true);
    expect(treeFiles(view())[4].getAttribute('aria-current')).toBe('true');
    expect(treeFiles(view())[0].getAttribute('aria-current')).toBeNull();
    // The tree keeps naming the file it jumped to while the canvas settles. It follows the canvas again once the reader scrolls on.
    const area = view().querySelector<HTMLElement>('[data-diff-scroll]')!;
    filesOf(view()).forEach((entry, at) => Object.defineProperty(entry, 'offsetTop', { value: at * 1000, configurable: true }));
    await act(() => Object.defineProperty(area, 'scrollTop', { value: 900, configurable: true }));
    await act(async () => { area.dispatchEvent(new Event('scroll')); await new Promise(resolve => setTimeout(resolve, 30)); });
    expect(treeFiles(view())[4].getAttribute('aria-current')).toBe('true');
    await act(async () => { area.dispatchEvent(new Event('wheel', { bubbles: true })); area.dispatchEvent(new Event('scroll')); await new Promise(resolve => setTimeout(resolve, 30)); });
    expect(treeFiles(view())[0].getAttribute('aria-current')).toBe('true');
    expect(treeFiles(view())[4].getAttribute('aria-current')).toBeNull();

    await choose(view().querySelector<HTMLSelectElement>('select[aria-label="Diff 范围"]')!, `commit:${first}`);
    await settle(() => expect(filesOf(view()).map(entry => entry.dataset.diffFile)).toEqual(['apps/web/src/old.css', 'assets/logo.png']));
    expect(diffCalls(invoke).at(-1)).toEqual({ key, scope: 'commit', commit: first });
    expect(treeFiles(view()).map(row => row.dataset.treeRow)).toEqual(['apps/web/src/old.css', 'assets/logo.png']);
    expect(view().querySelector('[data-diff-summary]')?.textContent).toBe('2 文件');
    expect(view().textContent).not.toContain('apps/web/src/app.tsx');
  });

  it('selects, expands and scrolls to the requested commit file once, leaving subsequent navigation alone', async () => {
    const { api, invoke } = bridge();
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    const view = await openDiff(api, { scope: 'commit', commit: second, file: late.path });
    expect(diffCalls(invoke)[0]).toEqual({ key, scope: 'commit', commit: second });
    expect(treeFiles(view()).find(row => row.getAttribute('aria-current') === 'true')?.title).toBe(late.path);
    expect(file(view(), late.path).open).toBe(true);
    expect(scroll.mock.contexts.map(node => node.getAttribute('data-diff-file'))).toContain(late.path);
    await click(file(view(), late.path).querySelector('summary'));
    expect(file(view(), late.path).open).toBe(false);
    await choose(view().querySelector('select')!, 'uncommitted');
    await settle(() => expect(file(view(), 'notes.txt')).toBeTruthy());
    expect(file(view(), late.path).open).toBe(false);
  });

  it('leaves the default selection intact when the requested file no longer exists', async () => {
    const { api, invoke } = bridge();
    const view = await openDiff(api, { file: 'other/app.tsx' });
    expect(treeFiles(view())[0].getAttribute('aria-current')).toBe('true');
    expect(diffCalls(invoke)).toEqual([{ key, scope: 'all' }]);
  });

  it('folds a folder of the tree away and opens it again', async () => {
    const { api } = bridge();
    const view = await openDiff(api);
    const folder = () => view().querySelector<HTMLButtonElement>('[data-tree-row="docs"]')!;
    expect(folder().getAttribute('aria-expanded')).toBe('true');
    await click(folder());
    expect(folder().getAttribute('aria-expanded')).toBe('false');
    expect(view().querySelector('[data-tree-row="docs/huge.md"]')).toBeNull();
    // The canvas does not move with the tree.
    expect(filesOf(view()).map(entry => entry.dataset.diffFile)).toContain('docs/huge.md');
    await click(folder());
    expect(view().querySelector('[data-tree-row="docs/huge.md"]')).toBeTruthy();
  });

  it('expands every file from the toolbar, and folds them all again', async () => {
    const { api, invoke } = bridge();
    const view = await openDiff(api);
    const fold = () => view().querySelector<HTMLButtonElement>('button[aria-label="全部收起"]')!;
    const expand = () => view().querySelector<HTMLButtonElement>('button[aria-label="全部展开"]')!;
    expect(expand()).toBeNull();
    expect(fold().querySelector('.lucide-chevrons-down-up')).not.toBeNull();
    await click(fold());
    expect(filesOf(view()).map(entry => entry.open)).toEqual([false, false, false, false, false]);
    expect(fold()).toBeNull();
    expect(expand().querySelector('.lucide-chevrons-up-down')).not.toBeNull();
    await click(expand());
    expect(expand()).toBeNull();
    expect(fold()).not.toBeNull();
    expect(filesOf(view()).every(entry => entry.open)).toBe(true);
    // A file left out by the patch budget is read once it opens like any other.
    await settle(() => expect(file(view(), 'docs/late.md').querySelectorAll('[data-diff-line]').length).toBeGreaterThan(0));
    expect(diffCalls(invoke).at(-1)).toEqual({ key, scope: 'all', paths: ['docs/late.md'] });
  });

  it.each([['narrow', 600, 'regular'], ['phone', 390, 'compact']] as const)('stacks collapsible file sections without a tree on a %s container', async (_, nextWidth, shell) => {
    const { api, invoke } = bridge();
    const view = await openDiff(api, {}, nextWidth, shell);
    expect(view().querySelector('[data-diff-file-list], [role="separator"]')).toBeNull();
    const changed = file(view(), 'apps/web/src/app.tsx');
    expect(changed.tagName).toBe('DETAILS');
    // The header names the file in bold above its folder, and stays on top while the section scrolls.
    const header = changed.querySelector('summary')!;
    expect(header.textContent).toContain('app.tsx');
    expect(header.textContent).toContain('apps/web/src');
    expect(header.className).toContain('sticky top-0');
    // Long lines wrap inside their row instead of scrolling the page sideways.
    const code = Array.from(changed.querySelectorAll('[data-diff-line] code'));
    expect(code).toHaveLength(5);
    expect(code[3].textContent).toBe(`  const label = "${longLine}";`);
    expect(code[3].className).toContain('wrap-anywhere');
    expect(view().querySelector('.overflow-x-auto, .whitespace-pre')).toBeNull();
    // The light red and green tints are the one approved exception to the monochrome palette.
    const lines = Array.from(changed.querySelectorAll('[data-diff-line]'));
    expect(lines[1].className).toContain('bg-destructive/9');
    expect(lines[2].className).toContain('bg-success/9');
    expect(lines[1].textContent).toBe('42−  const total = count + 1;');
    const unread = file(view(), 'docs/late.md');
    expect(unread.open).toBe(false);
    expect(unread.querySelector('[data-diff-line]')).toBeNull();
    await click(unread.querySelector('summary'));
    await settle(() => expect(unread.querySelectorAll('[data-diff-line]').length).toBeGreaterThan(0));
    expect(unread.open).toBe(true);
    await click(unread.querySelector('summary'));
    expect(unread.open).toBe(false);
    // A phone gives every file header and button the 44px touch size.
    if (shell === 'compact') expect(view().className).toContain('[&_summary]:min-h-11');
    expect(diffCalls(invoke)[0]).toEqual({ key, scope: 'all' });
  });

/** happy-dom has no layout: the two panels of the split report their share of the 1099px group from the flex weights the splitter writes. */
function splitPanels(view: () => HTMLElement) {
  const group = () => view().querySelector<HTMLElement>('[data-slot="resizable-panel-group"]')!;
  const pixels = (panel: string) => Math.round(1099 * Number(group().querySelector<HTMLElement>(`#${panel}`)?.style.flexGrow) / 100);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    const panel = this.matches('[data-panel]') ? this : this.parentElement!;
    return panel.parentElement?.matches('[data-slot="resizable-panel-group"]') ? pixels(panel.id) : 0;
  });
  return { group, pixels, measure: () => act(() => observed.get(group())!(1100)) };
}

describe('Ticket diff tree width', () => {
  it('widens the tree when the divider is moved and keeps that width', async () => {
    localStorage.setItem('wrenyard.diff-tree-width', '380');
    const { api } = bridge();
    const view = await openDiff(api, {}, 1100);
    const { group, pixels, measure } = splitPanels(view);
    await measure();
    expect([pixels('diff-tree'), pixels('diff-canvas')]).toEqual([380, 719]);
    const divider = group().querySelector<HTMLElement>('[role="separator"][aria-label="调整目录树宽度"]')!;
    await act(() => { divider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })); });
    await flushed();
    expect([pixels('diff-tree'), pixels('diff-canvas')]).toEqual([435, 664]);
    expect(localStorage.getItem('wrenyard.diff-tree-width')).toBe('435');
  });

  it('opens the tree at the width an earlier drag left it', async () => {
    localStorage.setItem('wrenyard.diff-tree-width', '435');
    const { api } = bridge();
    const view = await openDiff(api, {}, 1100);
    const { pixels, measure } = splitPanels(view);
    await measure();
    expect(pixels('diff-tree')).toBe(435);
  });
});

  it('reads a file left out by the patch budget once it is expanded, and explains a binary and an oversized file', async () => {
    const { api, invoke } = bridge();
    const view = await openDiff(api);
    expect(diffCalls(invoke)).toHaveLength(1);
    expect(file(view(), 'docs/late.md').querySelector('summary')?.textContent).toContain('未读取');
    await click(file(view(), 'docs/late.md').querySelector('summary'));
    await settle(() => expect(file(view(), 'docs/late.md').querySelectorAll('[data-diff-line]')).toHaveLength(4));
    expect(diffCalls(invoke).at(-1)).toEqual({ key, scope: 'all', paths: ['docs/late.md'] });
    expect(file(view(), 'docs/late.md').querySelector('summary')?.textContent).not.toContain('未读取');
    await click(file(view(), 'assets/logo.png').querySelector('summary'));
    await click(file(view(), 'docs/huge.md').querySelector('summary'));
    expect(file(view(), 'assets/logo.png').textContent).toContain('二进制文件，不显示内容');
    expect(file(view(), 'docs/huge.md').textContent).toContain('文件过大（30003 行），不显示内容');
    expect(diffCalls(invoke)).toHaveLength(2);
  });

  it('announces new changes in the worktree and replaces the open diff only when the reader refreshes', async () => {
    const { api, invoke } = bridge();
    const view = await openDiff(api);
    expect(view().querySelector('[data-diff-stale]')).toBeNull();
    // The summary is read again, as the 10 second poll does, and the worktree has moved on.
    scopes.all!.push({ path: 'docs/new.md', status: 'added', additions: 1, deletions: 0 });
    summary = summaryOf({ fingerprint: 'e'.repeat(16), totals: { files: 6, additions: 30_124, deletions: 4 } });
    await work(() => cache.setQueryData(changesKey, summary));
    await work(() => { void cache.invalidateQueries({ queryKey: changesKey }); });
    await settle(() => expect(view().querySelector('[data-diff-stale]')?.textContent).toContain('有新的改动'));
    expect(diffCalls(invoke)).toHaveLength(1);
    expect(filesOf(view())).toHaveLength(5);
    await click(view().querySelector('[data-diff-stale] button'));
    await settle(() => expect(view().querySelector('[data-diff-stale]')).toBeNull());
    expect(diffCalls(invoke)).toHaveLength(2);
    expect(filesOf(view())).toHaveLength(6);
    await flushed();
  });

  it('reads the scope the entry names and falls back to all changes once that scope is gone', async () => {
    const { api, invoke } = bridge();
    const committed = await openDiff(api, { scope: 'commit', commit: second });
    expect(diffCalls(invoke)[0]).toEqual({ key, scope: 'commit', commit: second });
    expect(committed().querySelector<HTMLSelectElement>('select')!.value).toBe(`commit:${second}`);
    await act(() => root.render(null));
    const uncommitted = await openDiff(api, { scope: 'uncommitted' });
    expect(diffCalls(invoke).at(-1)).toEqual({ key, scope: 'uncommitted' });
    expect(filesOf(uncommitted()).map(entry => entry.dataset.diffFile)).toEqual(['notes.txt', 'docs/late.md']);
    const added = Array.from(file(uncommitted(), 'notes.txt').querySelectorAll('[data-diff-line]'));
    expect(added.map(line => [line.dataset.diffLine, line.textContent])).toEqual([['added', '1+first'], ['added', '2+second']]);
    expect(file(uncommitted(), 'notes.txt').textContent).toContain('文件末尾没有换行');
    // The uncommitted changes were committed while the reader was looking at them.
    summary = summaryOf({ worktree: { state: 'clean', uncommitted: 0, untracked: 0 } });
    await work(() => cache.setQueryData(changesKey, summary));
    await work(() => { void cache.invalidateQueries({ queryKey: changesKey }); });
    await settle(() => expect(uncommitted().querySelector<HTMLSelectElement>('select')!.value).toBe('all'));
    expect(diffCalls(invoke).at(-1)).toEqual({ key, scope: 'all' });
    await flushed();
  });

  it('shows only the offline notice and sends nothing while the owning device is offline', async () => {
    offline = { device: 'workstation-a', updatedAt: at };
    const { api, invoke } = bridge();
    const view = await openDiff(api);
    expect(view().querySelectorAll('[data-device-offline]')).toHaveLength(1);
    expect(view().textContent).toContain(NOTICE);
    expect(view().querySelector('[data-diff-file], select')).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'a device that has no checkout', result: { source: 'unavailable', notice: 'not_owner' } as Partial<Changes>, shown: '请在归属设备上查看变更' },
    { name: 'changes that left the repository', result: { source: 'unavailable', notice: 'objects_missing' }, shown: '变更已不在仓库中' },
  ])('explains $name', async ({ result, shown }) => {
    const read = summaryOf(result);
    const { api, invoke } = bridge(() => read);
    const view = await openDiff(api);
    expect(view().querySelector('[role="status"]')?.textContent).toContain(shown);
    expect(diffCalls(invoke)).toHaveLength(0);
  });

  it('says how many files the list leaves out', async () => {
    const read = summaryOf({ filesTruncated: 3 });
    const { api } = bridge(() => read);
    const view = await openDiff(api);
    expect(view().textContent).toContain('另有 3 个文件未列出');
  });
});

describe('Ticket header', () => {
  const entry = () => host.querySelector<HTMLButtonElement>('header button[aria-label="查看 Diff"]');
  async function openInPanel(api: WorkspaceBridge, shell: 'regular' | 'compact' = 'regular') {
    await work(() => root.render(<QueryClientProvider client={cache}><LayoutProvider value={shell}><SidePanel api={api} /></LayoutProvider></QueryClientProvider>));
    expect(entry()).toBeNull();
    await work(() => openSidePanel({ view: 'ticket', generation: 1, ticketKey: key }));
    await work(() => resizeCanvas(1200));
  }

  it.each(['regular', 'compact'] as const)('omits the diff button from the %s ticket header even with changes', async shell => {
    const { api } = bridge();
    cache.setQueryData(changesKey, summary);
    await openInPanel(api, shell);
    await settle(() => expect(host.querySelector(shell === 'compact' ? '[data-mobile-title]' : 'aside > header')?.textContent).toContain(key));
    expect(entry()).toBeNull();
  });

  it('offers nothing and asks nothing for a ticket that has not started', async () => {
    detail = detailOf({ status: 'todo', meta: null });
    await act(() => cache.setQueryData(['workspace', 1, 'ticket', key], detail));
    const { api, invoke } = bridge();
    await openInPanel(api);
    await settle(() => expect(host.querySelector('article h3')?.textContent).toBe(detail.title));
    await flushed();
    expect(changeSection()).toBeNull();
    expect(entry()).toBeNull();
    expect(methods(invoke)).not.toContain('ticket.changes');
  });

  it('names the ticket above its diff view and returns to it', async () => {
    const { api } = bridge();
    await openInPanel(api);
    await settle(() => expect(changeSection()?.textContent).toContain('app.tsx'));
    await click(changeSection()?.querySelector(`button[title="${app.path}"]`));
    expect(getSidePanelState().stack.at(-1)?.target).toEqual({ view: 'ticket-diff', ticketKey: key, generation: 1, file: app.path });
    const header = host.querySelector('aside > header')!;
    expect(header.className).not.toContain('border-b');
    expect(header.textContent).toContain(`${key}/变更`);
    expect(header.querySelector('button[aria-label="返回"]')).toBeTruthy();
    expect(entry()).toBeNull();
  });
});
