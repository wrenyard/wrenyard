// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Intent tree hierarchy, filtering, collapse state and sync handoff.
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from 'happy-dom';
import { workspaceHash } from '@wrenyard/paths';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite';
import {
  ChannelStore,
  ChannelTicketBridge,
  PiRuntimeService,
  RpcRouter,
  TicketBoard,
  TicketRouterService,
  fixedBudget,
  normalizeWrenyardServiceConfig,
  registerChannelHandlers,
  registerProjectHandlers,
  registerTicketHandlers,
} from '../../../tests/spec/_web-daemon';
import { createWorkspaceBridge, type WorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { ColumnPageProvider, registerColumnHeaderSlot } from '../src/renderer/lib/column-header';
import { BoardPage } from '../src/renderer/pages/board/BoardPage';
import { setAllNodes } from '../src/renderer/pages/board/intent-tree-collapse';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { backSidePanel, closeSidePanel, getSidePanelState, useSidePanelState } from '../src/renderer/lib/side-panel';
import { Toaster } from '../src/renderer/components/ui/sonner';
import { webRpc } from '../src/renderer/lib/web-transport';

const generation = 1;
let dir: string, service: TicketRouterService, channels: ChannelStore, bridge: ChannelTicketBridge, cache: QueryClient, root: Root, api: WorkspaceBridge;

function Views({ layout }: { layout: ShellLayout }) {
  const tickets = useQuery({ queryKey: ['workspace', generation, 'tickets'], queryFn: () => api.ticket.list() });
  const target = useSidePanelState();
  return <LayoutProvider value={layout}>
    <header ref={el => registerColumnHeaderSlot('projects', 'actions', el)} />
    <ColumnPageProvider page="projects"><main>{tickets.data && <BoardPage tickets={tickets.data} generation={generation} api={api} />}</main></ColumnPageProvider>
    <aside>{target.view === 'ticket' && !target.channelPanel && renderPanelContent(target, api, null)}</aside>
  </LayoutProvider>;
}

/** Epic "Report export" (task, Story "Export as CSV" with a task and a grandchild subtask, Story "Review totals"),
 * Epic "Billing" with Story "Invoice PDF", and a parentless task. */
async function seed() {
  const { ticket } = api;
  const project = 'demo';
  const epic = await ticket.create({ title: 'Report export', type: 'epic', project });
  const outline = await ticket.create({ title: 'Draft outline', type: 'task', parent: epic.key, project });
  const csv = await ticket.create({ title: 'Export as CSV', type: 'story', parent: epic.key, project, status: 'todo' });
  const header = await ticket.create({ title: 'Format CSV header', type: 'task', parent: csv.key, project });
  const verify = await ticket.create({ title: 'Verify header', type: 'subtask', parent: header.key, project });
  const totals = await ticket.create({ title: 'Review totals', type: 'story', parent: epic.key, project, status: 'todo' });
  const billing = await ticket.create({ title: 'Billing', type: 'epic', project });
  const invoice = await ticket.create({ title: 'Invoice PDF', type: 'story', parent: billing.key, project, status: 'todo' });
  const chore = await ticket.create({ title: 'Loose chore', type: 'task', project });
  return { epic, outline, csv, header, verify, totals, billing, invoice, chore };
}

/** The planner at work while its launcher stays paused: the session runs and pi has stored two tool calls. */
function plannerAtWork(key: string, sessionId: string) {
  const root = join(dir, 'ticket-sessions', workspaceHash(dir));
  const piDir = join(root, key, createHash('sha256').update(JSON.stringify([root, key, sessionId])).digest('hex'), 'pi');
  const stored = (message: object) => `${JSON.stringify({ type: 'message', id: randomUUID(), parentId: null, timestamp: new Date().toISOString(), message })}\n`;
  mkdirSync(piDir, { recursive: true });
  writeFileSync(join(piDir, '2026-01-01T00-00-00-000Z_pi-1.jsonl'), `${JSON.stringify({ type: 'session', version: 3, id: 'pi-1', timestamp: '2026-01-01T00:00:00.000Z', cwd: dir })}\n` +
    stored({ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'AGENTS.md' } }] }) +
    stored({ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c2', name: 'grep', arguments: { pattern: 'export' } }] }));
  TicketBoard.run(dir, false, board => board.updateSession(key, { sessionId, status: 'running' }, 'session'));
}

async function seedProjects() {
  const { ticket } = api;
  const wrenyard = await ticket.create({ title: 'Release plan', type: 'epic', project: 'wrenyard' });
  const project = await ticket.create({ title: 'Catalog plan', type: 'epic', project: 'gol/project' });
  const arts = await ticket.create({ title: 'Gallery notes', type: 'story', project: 'gol/arts' });
  const story = await ticket.create({ title: 'Catalog export', type: 'story', project: 'wrenyard', parent: project.key });
  const nested = await ticket.create({ title: 'Export field mapping', type: 'story', project: 'gol/project', parent: story.key });
  const unassigned = await ticket.create({ title: 'Unassigned notes', type: 'story' });
  return { wrenyard, project, arts, story, nested, unassigned };
}

const board = () => document.querySelector('main')!;
const panel = () => document.querySelector('aside')!;
const tree = () => board().querySelector<HTMLElement>('ul[aria-label="意图树"]')!;
const groupHeaders = () => Array.from(tree().querySelectorAll<HTMLButtonElement>('button[aria-label$=" 项目"]'));
const projectGroup = (name: string) => tree().querySelector(`ul[aria-label="${name} 项目意图"]`);
const toolbarCount = () => document.querySelector('header .tabular-nums')?.textContent;
const button = (scope: ParentNode, name: string) => Array.from(scope.querySelectorAll('button')).find(el => (el.getAttribute('aria-label') ?? el.textContent) === name);
const row = (title: string) => Array.from(board().querySelectorAll('li > div')).find(div => div.querySelector('button.text-left')?.textContent?.endsWith(title));
const titleButton = (title: string) => row(title)!.querySelector<HTMLButtonElement>('button.text-left')!;
const progress = (title: string) => row(title)!.querySelector<HTMLElement>('[role="progressbar"]')!;
const keyLink = (key: string) => button(board(), `打开 ${key}`)!;
// The fixed progress, Sync and lock columns at the right edge of a row, inside its auxiliary row.
const columns = (title: string) => row(title)!.lastElementChild!.lastElementChild!.lastElementChild!;
// The type icon contributes its title to textContent, so match the key anywhere in the row.
const detailRow = (key: string) => Array.from(panel().querySelectorAll<HTMLButtonElement>('li > button')).find(el => el.textContent?.includes(key))!;
const chevron = (key: string) => button(board(), `折叠 ${key}`) ?? button(board(), `展开 ${key}`)!;
const click = (el: HTMLElement) => React.act(() => el.click());
async function wait(check: () => void | Promise<void>) {
  await vi.waitFor(async () => { await React.act(() => new Promise<void>(done => setTimeout(done, 1))); await check(); }, { timeout: 2000 });
}
async function mount(layout: ShellLayout = 'regular') {
  await React.act(() => root.render(<QueryClientProvider client={cache}><Views layout={layout} /><Toaster /></QueryClientProvider>));
}
// Without the daemon event stream of the shell, a test refetches what the stream would.
const refresh = () => React.act(() => cache.invalidateQueries({ queryKey: ['workspace', generation] }));
function enterSearch(text: string) {
  const input = document.querySelector<HTMLInputElement>('header input[aria-label="搜索单据"]')!;
  return React.act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(async () => {
  setAllNodes(false);
  dir = mkdtempSync(join(tmpdir(), '.intent-'));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  vi.stubGlobal('localStorage', new Storage());
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: dir }, models: { planner: { model: 'fixture/planner' } } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig: config });
  channels = new ChannelStore({ workspaceRoot: dir, stateRoot: dir });
  bridge = new ChannelTicketBridge(dir, channels, error => { throw error; });
  service = new TicketRouterService(dir, config, await fixedBudget(), runtime, bridge);
  const rpc = new RpcRouter();
  registerChannelHandlers(rpc, channels, bridge);
  registerProjectHandlers(rpc, { workspaceRoot: dir });
  registerTicketHandlers(rpc, service, runtime, config);
  await service.ticketSessions!.planners.pause();
  api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
  cache = new QueryClient();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  vi.useRealTimers();
  await React.act(() => root.unmount());
  cache.clear(); closeSidePanel(); document.body.replaceChildren();
  document.documentElement.classList.remove('dark');
  await service.stop(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true });
});

// Sources: Web single-surface spec WAS_4a and Story lifecycle spec §4.2.
defineSpecSuite({ name: 'Intent tree row metadata', features: [feature('Intent tree', [
  rule('WAS_4', 'Keep objective progress and Story lock in row metadata', [
    example('WAS_4a', 'Show execution progress beside independent Story controls'),
  ]),
])] }, {
  async verify_WAS_4a() {
    const { epic, csv } = await seed();
    await api.ticket.lock({ key: csv.key, locked: true });
    await mount();
    await wait(() => expect(row(csv.title)).toBeTruthy());
    for (const [ticket, count] of [[epic, 3], [csv, 2]] as const) {
      const bar = progress(ticket.title);
      expect(bar.getAttribute('aria-valuemax')).toBe(String(count));
      expect(bar.getAttribute('aria-valuenow')).toBe('0');
      expect(bar.parentElement?.textContent).toBe(`0/${count}`);
      expect(bar.parentElement?.title).toBe(`执行单已完成 0/${count}`);
    }
    expect(button(row(csv.title)!, `解锁 ${csv.key}`)?.getAttribute('aria-pressed')).toBe('true');
    await click(progress(epic.title));
    expect(chevron(epic.key).getAttribute('aria-expanded')).toBe('true');
    expect(getSidePanelState().view).toBeNull();
  },
});

describe('Intent tree', () => {
  // Source: Branch delivery spec A2.
  it('displays the default target for execution tickets and omits delivery for plans', async () => {
    const epic = await api.ticket.create({ title: 'Reporting plan', type: 'epic' });
    const story = await api.ticket.create({ title: 'Export scope', type: 'story', parent: epic.key });
    await mount();
    await wait(() => expect(button(document, '新建单据')).toBeTruthy());
    await click(button(document, '新建单据')!);
    const dialog = document.querySelector('[role="dialog"]')!;
    const select = (scope: ParentNode, label: string) => Array.from(scope.querySelectorAll('label'))
      .find(el => el.firstChild?.textContent === label)?.querySelector('select');
    const change = (element: HTMLSelectElement, value: string) => React.act(() => {
      element.value = value;
      element.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const type = select(dialog, '类型')!;
    for (const value of ['story', 'epic', 'task', 'subtask', 'bug']) {
      await change(type, value);
      const initial = select(dialog, '初始状态')!;
      const expected = ['story', 'epic'].includes(value) ? 'backlog' : 'todo';
      expect(Array.from(initial.options, option => option.value)).toEqual([expected]);
      expect(initial.value).toBe(expected);
      expect(select(dialog, '交付到')).toBeUndefined();
      expect(dialog.textContent?.includes('交付到 · 无')).toBe(!['story', 'epic'].includes(value));
    }
    await React.act(async () => {
      const title = dialog.querySelector<HTMLInputElement>('input[name="title"]')!;
      title.value = 'Fix export totals';
      const project = dialog.querySelector<HTMLInputElement>('input[name="project"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(project, 'demo');
      project.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await wait(() => expect(dialog.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false));
    await React.act(async () => {
      dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await wait(() => expect(panel().querySelector('[data-property="delivery"] button.font-mono')?.textContent).toBe('main'));
    const bug = (await api.ticket.list({ type: ['bug'] }))[0];
    expect(bug.delivery_target).toEqual({ branch: 'main', push: false, isDefault: true });
    expect(bug).not.toHaveProperty('deliver_to');
    await wait(() => expect(chevron(epic.key)).toBeTruthy());
    await click(keyLink(epic.key));
    await wait(() => expect(panel().textContent).toContain(epic.title));
    expect(panel().textContent).not.toContain('交付到');
    await click(detailRow(story.key));
    await wait(() => expect(panel().querySelector('h3')?.textContent).toBe(story.title));
    expect(panel().textContent).not.toContain('交付到');
  });

  // Source: intent tree project grouping specification (IPG_1a).
  it('groups intent roots by project and counts each descendant in its root group', async () => {
    const { wrenyard, project, arts, story, nested, unassigned } = await seedProjects();
    await mount();
    await wait(() => expect(row(nested.title)).toBeTruthy());
    const headings = groupHeaders();
    expect(headings.map(el => el.getAttribute('aria-label'))).toEqual(['折叠 gol 项目', '折叠 wrenyard 项目', '折叠 无项目 项目']);
    expect(headings.map(el => el.lastElementChild?.textContent)).toEqual(['4', '1', '1']);
    expect(toolbarCount()).toBe(`${headings.reduce((sum, el) => sum + Number(el.lastElementChild?.textContent), 0)} 张单据`);
    const gol = projectGroup('gol')!;
    // Roots stay in ticket order even when their full project IDs differ.
    expect([...gol.children].map(el => el.firstElementChild)).toEqual([row(arts.title), row(project.title)]);
    expect(gol.contains(row(story.title))).toBe(true);
    expect(gol.contains(row(nested.title))).toBe(true);
    expect(Array.from(tree().querySelectorAll('button.text-left')).filter(el => el.textContent?.endsWith(story.title))).toHaveLength(1);
    expect(projectGroup('wrenyard')?.contains(row(wrenyard.title))).toBe(true);
    expect(projectGroup('无项目')?.contains(row(unassigned.title))).toBe(true);
  });

  // Source: three-column workbench spec §5.
  it.each(['project:wrenyard', 'none'])('keeps the project heading for project selection %s', async selection => {
    const { wrenyard, project, arts, story, nested, unassigned } = await seedProjects();
    await mount();
    await wait(() => expect(row(nested.title)).toBeTruthy());
    const select = document.querySelector<HTMLSelectElement>('header select[aria-label="项目"]')!;
    await React.act(() => {
      select.value = selection;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(groupHeaders().map(el => el.getAttribute('aria-label'))).toEqual(selection === 'none' ? ['折叠 无项目 项目'] : ['折叠 gol 项目', '折叠 wrenyard 项目']);
    const titles = selection === 'none' ? [unassigned.title] : [wrenyard.title, project.title, story.title];
    for (const title of titles) expect(row(title)).toBeTruthy();
    for (const ticket of [wrenyard, project, arts, story, nested, unassigned]) {
      if (!titles.includes(ticket.title)) expect(row(ticket.title)).toBeUndefined();
    }
    expect(toolbarCount()).toBe(`${titles.length} 张单据`);
  });

  // Source: intent tree project grouping specification (IPG_1c).
  it('toggles only the clicked group and preserves the expansion of its Epic', async () => {
    setAllNodes(true);
    const { wrenyard, project, story } = await seedProjects();
    await mount();
    await wait(() => expect(row(project.title)).toBeTruthy());
    expect(row(story.title)).toBeUndefined();
    await click(chevron(project.key));
    expect(row(story.title)).toBeTruthy();
    const header = button(tree(), '折叠 gol 项目')!;
    expect(header.querySelector('button')).toBeNull();
    await click(header);
    expect(row(project.title)).toBeUndefined();
    expect(row(wrenyard.title)).toBeTruthy();
    expect(projectGroup('gol')).toBeNull();
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(header.lastElementChild?.textContent).toBe('4');
    expect(toolbarCount()).toBe('6 张单据');
    expect(getSidePanelState().view).toBeNull();
    await click(button(tree(), '展开 gol 项目')!);
    expect(chevron(project.key).getAttribute('aria-expanded')).toBe('true');
    expect(row(story.title)).toBeTruthy();
    expect(getSidePanelState().view).toBeNull();
  });

  // Source: intent tree project grouping specification (IPG_1d).
  it('reopens every group on both toolbar actions and changes only which tree levels are visible', async () => {
    const { wrenyard, project, arts, story, nested, unassigned } = await seedProjects();
    await mount();
    await wait(() => expect(row(nested.title)).toBeTruthy());
    await click(button(tree(), '折叠 gol 项目')!);
    const header = document.querySelector('header')!;
    await click(button(header, '全部收起')!);
    expect(groupHeaders().map(el => el.getAttribute('aria-expanded'))).toEqual(['true', 'true', 'true']);
    for (const ticket of [wrenyard, project, arts, unassigned]) expect(row(ticket.title)).toBeTruthy();
    for (const ticket of [story, nested]) expect(row(ticket.title)).toBeUndefined();
    expect(toolbarCount()).toBe('6 张单据');
    await click(button(tree(), '折叠 无项目 项目')!);
    await click(button(header, '全部展开')!);
    expect(groupHeaders().map(el => el.getAttribute('aria-expanded'))).toEqual(['true', 'true', 'true']);
    for (const ticket of [wrenyard, project, arts, story, nested, unassigned]) expect(row(ticket.title)).toBeTruthy();
  });

  // Source: intent tree project grouping specification, search and empty states.
  it('reveals a search hit in a collapsed group and restores the group after clearing the search', async () => {
    const { project, nested } = await seedProjects();
    await mount();
    await wait(() => expect(row(nested.title)).toBeTruthy());
    await click(button(tree(), '折叠 gol 项目')!);
    expect(row(project.title)).toBeUndefined();
    await enterSearch(nested.title);
    await wait(() => expect(projectGroup('gol')?.contains(row(nested.title))).toBe(true));
    expect(groupHeaders().map(el => el.getAttribute('aria-label'))).toEqual(['折叠 gol 项目']);
    expect(groupHeaders()[0].lastElementChild?.textContent).toBe('3');
    expect(toolbarCount()).toBe('3 张单据');
    await enterSearch('draft with no matching ticket');
    expect(groupHeaders()).toEqual([]);
    expect(board().textContent).toContain('没有匹配的意图');
    expect(toolbarCount()).toBe('0 张单据');
    await enterSearch('');
    expect(button(tree(), '展开 gol 项目')?.getAttribute('aria-expanded')).toBe('false');
    expect(row(project.title)).toBeUndefined();
  });

  it('lists Epics with their indented Stories and leaves tasks to the detail page', async () => {
    const { epic, outline, csv, header, verify, totals, chore } = await seed();
    await mount();
    await wait(() => expect(row(csv.title)).toBeTruthy());
    for (const title of [epic.title, csv.title, totals.title]) expect(row(title), title).toBeTruthy();
    for (const title of [outline.title, header.title, verify.title, chore.title]) expect(tree()!.textContent).not.toContain(title);
    // The Story list hangs under the Epic row behind a vertical guide line.
    const stories = row(csv.title)!.closest('li')!.parentElement!;
    expect(stories.tagName).toBe('UL');
    expect(stories.classList.contains('border-l')).toBe(true);
    expect(stories.parentElement!.contains(row(epic.title))).toBe(true);
    // Tasks open from the detail page: a Story lists every task of its execution unit, an Epic its direct children.
    await click(keyLink(csv.key));
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: csv.key });
    await wait(() => expect(panel().textContent).toContain(header.title));
    expect(panel().textContent).toContain(verify.title);
    await click(keyLink(epic.key));
    await wait(() => expect(panel().textContent).toContain(outline.title));
    expect(panel().textContent).toContain('相关单据');
    await click(detailRow(outline.key));
    expect(getSidePanelState()).toMatchObject({ ticketKey: outline.key });
  });

  // Source: intent tree hierarchy and collapse specification. The Epic detail page lists the direct children it
  // hides from the primary list also while the Epic waits for an owner decision, and a row opens that ticket.
  it('lists the direct children of an Epic with a decision request and opens the one clicked', async () => {
    const { epic, outline, csv, totals, header } = await seed();
    await channels.reconcileProjectChannels(['demo']);
    const channel = (await channels.getChannelByRootProject('demo'))!;
    await api.ticket.transition({ key: epic.key, to: 'in_progress' });
    await api.channel.card.post({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
      card: { kind: 'decision', decisionId: 'accept', ticketKey: epic.key, prompt: 'Accept the export?', options: [{ id: 'yes', label: 'Yes' }] } });
    expect(await api.ticket.get({ key: epic.key })).toMatchObject({ needsHumanDecision: true });
    await mount();
    await wait(() => expect(row(csv.title)).toBeTruthy());
    await click(keyLink(epic.key));
    await wait(() => expect(panel().querySelector('[aria-label="决策请求"]')).toBeTruthy());
    expect(panel().querySelector('[aria-label="单据决策"]')).toBeNull();
    const children = panel().querySelector('[aria-label="相关单据"]')!;
    for (const child of [outline, csv, totals]) expect(children.textContent).toContain(child.title);
    expect(children.textContent).not.toContain(header.title);
    expect(children.querySelectorAll('li')).toHaveLength(3);
    await click(detailRow(outline.key));
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: outline.key });
  });

  // Source: 2026-12-12 decision to prevent accidental renames on desktop and touch screens.
  it.each(['regular', 'compact'] as const)('opens ticket details without an inline editor on title click in %s layout', async layout => {
    const { epic, csv } = await seed();
    await mount(layout);
    await wait(() => expect(row(csv.title)).toBeTruthy());
    for (const ticket of [epic, csv]) {
      await click(titleButton(ticket.title));
      expect(tree().querySelector('input')).toBeNull();
      expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: ticket.key });
      await wait(() => expect(panel().querySelector('h3')?.textContent).toBe(ticket.title));
    }
  });

  // Source: Story lifecycle spec §3.2, row layout decisions of 2026-12-10 and item 2.1. Progress, Sync and lock are
  // fixed columns at the right edge of a row that line up down the tree, stay visible without a hover and hold no
  // status picker.
  it.each(['compact', 'regular'] as const)('ends every row with aligned progress, Sync and lock columns in %s layout', async layout => {
    const { epic, csv, totals, billing, invoice } = await seed();
    await mount(layout);
    await wait(() => expect(row(csv.title)).toBeTruthy());
    // [intent, has a lock, execution tickets]
    const intents = [[epic, false, 3], [csv, true, 2], [totals, true, 0], [billing, false, 0], [invoice, true, 0]] as const;
    // A finger needs 44px buttons, so the compact layout trades the 4px gaps and part of the progress column for them.
    const progressWidth = layout === 'compact' ? 'w-20' : 'w-24';
    const buttonSize = layout === 'compact' ? 'size-11' : 'size-7';
    const columnGap = layout === 'compact' ? 'gap-0' : 'gap-1';
    for (const [ticket, story, total] of intents) {
      const target = row(ticket.title)!;
      const group = columns(ticket.title);
      expect([...group.classList]).toEqual(expect.arrayContaining(['ml-auto', 'shrink-0', columnGap]));
      const [bar, sync, lock] = Array.from(group.children);
      // Every row keeps one fixed width per column, also when the column is empty.
      expect(bar?.className).toContain(progressWidth);
      // Rows without execution tickets keep an empty progress column.
      expect(Boolean(bar?.querySelector('[role="progressbar"]'))).toBe(total > 0);
      expect(bar?.getAttribute('aria-hidden')).toBe(total ? null : 'true');
      expect(target.textContent?.includes('0/0')).toBe(false);
      expect(target.textContent?.includes(`0/${total}`)).toBe(total > 0);
      expect(sync?.getAttribute('aria-label')).toBe(`同步 ${ticket.key}`);
      expect(sync?.className).toContain(buttonSize);
      expect(sync?.className).not.toMatch(/opacity-0/);
      expect(sync?.textContent).toBe('');
      expect([...lock!.classList]).toContain(buttonSize);
      expect(lock?.getAttribute('aria-label')).toBe(story ? `锁定 ${ticket.key}` : null);
      expect(lock?.className).not.toMatch(/opacity-0/);
      expect(target.querySelector('[aria-label^="状态 "]')).toBeNull();
    }
  });

  // Source: two-line task rows and working agent indicators specification (WAI_1a).
  it('updates ancestor avatars for running workers on hidden tasks and excludes other sessions', async () => {
    const { epic, csv, header, totals } = await seed();
    const indicator = (title: string) => row(title)?.querySelector('[data-working-agents]');
    TicketBoard.run(dir, false, board => {
      board.move(header.key, 'in_progress', 'local');
      for (const kind of ['router-worker', 'manual', 'story-bot'] as const) {
        board.addSession(header.key, { sessionId: kind, kind, model: 'demo' }, 'local');
      }
    });
    await mount();
    await wait(() => expect(row(csv.title)).toBeTruthy());
    expect(row(header.title)).toBeUndefined();
    for (const { title } of [epic, csv]) {
      expect(indicator(title)?.getAttribute('data-working-agents')).toBe('1');
      expect(indicator(title)?.getAttribute('aria-label')).toBe('Pi 正在工作');
    }
    expect(indicator(totals.title)).toBeNull();
    await click(chevron(epic.key));
    expect(row(csv.title)).toBeUndefined();
    expect(indicator(epic.title)?.getAttribute('data-working-agents')).toBe('1');
    await click(chevron(epic.key));

    TicketBoard.run(dir, false, board => board.updateSession(header.key, { sessionId: 'router-worker', status: 'completed' }, 'local'));
    await React.act(() => cache.invalidateQueries({ queryKey: ['workspace', generation, 'tickets'] }));
    await wait(() => {
      expect(indicator(epic.title)).toBeNull();
      expect(indicator(csv.title)).toBeNull();
    });
  });

  it('collapses and expands one Epic from its chevron without opening the ticket', async () => {
    const { epic, csv, totals, invoice } = await seed();
    await mount();
    await wait(() => expect(row(csv.title)).toBeTruthy());
    const toggle = chevron(epic.key);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.classList.contains('size-7')).toBe(true);
    await click(toggle);
    expect(tree()!.textContent).not.toContain(csv.title);
    expect(tree()!.textContent).not.toContain(totals.title);
    expect(row(invoice.title)).toBeTruthy();
    expect(getSidePanelState().view).toBeNull();
    expect(chevron(epic.key).getAttribute('aria-expanded')).toBe('false');
    await click(chevron(epic.key));
    expect(row(csv.title)).toBeTruthy();
    expect(getSidePanelState().view).toBeNull();
  });

  // Source: title bar layout redesign (TLR_1, TLR_2).
  it('collapses and expands every Epic from its title bar', async () => {
    const { csv, totals, invoice, epic } = await seed();
    await mount();
    await wait(() => expect(row(csv.title)).toBeTruthy());
    const titlebar = document.querySelector('header')!;
    const collapse = button(titlebar, '全部收起')!;
    const expand = button(titlebar, '全部展开')!;
    for (const control of [collapse, expand]) {
      expect(control.textContent).toBe('');
      expect(control.querySelector('svg')).not.toBeNull();
      expect(control.classList).toContain('size-7');
      expect(control.classList).toContain('rounded-md');
      expect(control.classList).not.toContain('border-border/80');
      expect(control.classList).not.toContain('bg-surface-canvas');
    }
    await click(collapse);
    for (const title of [csv.title, totals.title, invoice.title]) expect(tree()!.textContent).not.toContain(title);
    expect(chevron(epic.key).getAttribute('aria-expanded')).toBe('false');
    await click(chevron(epic.key));
    expect(row(csv.title)).toBeTruthy();
    await click(collapse);
    expect(row(csv.title)).toBeUndefined();
    await click(expand);
    for (const title of [csv.title, totals.title, invoice.title]) expect(row(title), title).toBeTruthy();
  });

  it('reveals a collapsed Story while a search matches it and collapses it again once the search clears', async () => {
    const { epic, csv, totals } = await seed();
    await mount();
    await wait(() => expect(row(csv.title)).toBeTruthy());
    await click(chevron(epic.key));
    expect(row(totals.title)).toBeUndefined();
    await enterSearch(totals.title);
    await wait(() => expect(row(totals.title)).toBeTruthy());
    expect(row(csv.title)).toBeUndefined();
    await enterSearch('');
    await wait(() => expect(row(totals.title)).toBeUndefined());
    expect(chevron(epic.key).getAttribute('aria-expanded')).toBe('false');
  });

  // Source: intent tree hierarchy and collapse specification. A search that matches an Epic but none of its
  // Stories leaves that Epic nothing to expand: it offers no toggle, so the stored collapse choice stays as it was.
  it.each([['an expanded', true], ['a collapsed', false]] as const)(
    'offers no toggle on %s Epic whose Stories a search filters out and keeps its collapse choice', async (_, expanded) => {
      const { epic, csv, totals, billing } = await seed();
      await mount();
      await wait(() => expect(row(csv.title)).toBeTruthy());
      if (!expanded) await click(chevron(epic.key));
      expect(chevron(epic.key).getAttribute('aria-expanded')).toBe(String(expanded));
      await enterSearch(epic.title);
      await wait(() => expect(row(billing.title)).toBeUndefined());
      for (const title of [csv.title, totals.title]) expect(row(title)).toBeUndefined();
      const epicRow = row(epic.title)!;
      for (const label of [`折叠 ${epic.key}`, `展开 ${epic.key}`]) expect(button(board(), label)).toBeUndefined();
      expect(epicRow.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
      await enterSearch('');
      await wait(() => expect(chevron(epic.key)).toBeTruthy());
      expect(chevron(epic.key).getAttribute('aria-expanded')).toBe(String(expanded));
      expect(Boolean(row(csv.title))).toBe(expanded);
    });

  // Source: intent tree project grouping specification (IPG_1e), intent tree hierarchy specification, and
  // 2026-12-12-wrenyard-v2-mobile-projects-tree-layout.md (§4.4, §4.5).
  it('keeps 44px controls and limits nested indentation in compact project groups', async () => {
    const { epic, csv } = await seed();
    const formats = await api.ticket.create({ type: 'story', title: 'Column formats', parent: csv.key });
    const currency = await api.ticket.create({ type: 'story', title: 'Currency format', parent: formats.key });
    const rounding = await api.ticket.create({ type: 'story', title: 'Rounding mode', parent: currency.key });
    await mount('compact');
    await wait(() => expect(row(rounding.title)).toBeTruthy());
    const group = button(tree(), '折叠 demo 项目')!;
    expect(group.classList.contains('min-h-11')).toBe(true);
    expect(group.classList.contains('w-full')).toBe(true);
    expect(group.firstElementChild?.classList.contains('size-11')).toBe(true);
    expect(group.firstElementChild?.classList.contains('-mx-2.5')).toBe(true);
    const toggle = chevron(epic.key);
    expect(toggle.classList.contains('size-11')).toBe(true);
    const stories = row(csv.title)!.closest('li')!.parentElement!;
    expect(stories.classList.contains('border-l')).toBe(true);
    expect(stories.classList.contains('ml-[27px]')).toBe(true);
    const formatsList = row(formats.title)!.closest('ul')!;
    const currencyList = row(currency.title)!.closest('ul')!;
    const roundingList = row(rounding.title)!.closest('ul')!;
    expect(formatsList.classList.contains('ml-[15px]')).toBe(true);
    expect(currencyList.classList.contains('ml-[15px]')).toBe(true);
    expect(roundingList.parentElement?.firstElementChild).toBe(row(currency.title));
    expect(roundingList.classList.contains('ml-[15px]')).toBe(false);
    expect(roundingList.classList.contains('border-l')).toBe(false);
    const filters = button(document.querySelector('header')!, '筛选单据')!;
    expect(filters.classList.contains('min-h-11')).toBe(true);
    await click(filters);
    await wait(() => expect(button(document, '全部展开')).toBeTruthy());
    await click(toggle);
    expect(row(csv.title)).toBeUndefined();
  });

  it('reveals a matching task through multiple collapsed Stories and restores each override', async () => {
    setAllNodes(true);
    const { epic, csv } = await seed();
    const sub = await api.ticket.create({ type: 'story', title: 'Column formats', parent: csv.key });
    const leaf = await api.ticket.create({ type: 'story', title: 'Currency format', parent: sub.key });
    await api.ticket.create({ type: 'task', title: 'Handle negative amounts', parent: leaf.key });
    await mount();
    await wait(() => expect(chevron(epic.key)).toBeTruthy());
    expect(row(csv.title)).toBeUndefined();
    await click(chevron(epic.key));
    expect(row(sub.title)).toBeUndefined();
    await enterSearch('negative amounts');
    await wait(() => expect(row(leaf.title)).toBeTruthy());
    expect(row(leaf.title)!.closest('ul')!.parentElement!.firstElementChild).toBe(row(sub.title));
    for (const [ticket, total] of [[epic, 4], [csv, 3], [sub, 1], [leaf, 1]] as const) {
      expect(progress(ticket.title).getAttribute('aria-valuemax')).toBe(String(total));
    }
    expect(button(row(leaf.title)!, `同步 ${leaf.key}`)).toBeTruthy();
    expect(button(row(leaf.title)!, `锁定 ${leaf.key}`)).toBeTruthy();
    await click(chevron(sub.key));
    expect(row(leaf.title)).toBeUndefined();
    await click(button(document.querySelector('header')!, '全部展开')!);
    expect(row(leaf.title)).toBeTruthy();
    expect(board().querySelector('input')).toBeNull();
    await enterSearch('');
    expect(row(csv.title)).toBeTruthy();
    expect(row(sub.title)).toBeUndefined();
    await click(chevron(csv.key));
    expect(row(sub.title)).toBeTruthy();
    expect(row(leaf.title)).toBeUndefined();
  });

  // Story rows use sync state and the detail panel leaves review to execution tickets.
  it('shows Story sync in the tree, filters and sidebar and dispatches from each right-aligned Sync button', async () => {
    const { ticket } = api;
    await channels.reconcileProjectChannels(['demo']);
    const prompts: string[] = [];
    bridge.botRunnable = () => true;
    bridge.wakeOwner = async (_channel, _message, text) => { prompts.push(text); return true; };
    const epic = await ticket.create({ title: 'Report export', type: 'epic', project: 'demo' });
    async function story(title: string) {
      return ticket.create({ title, type: 'story', project: 'demo', parent: epic.key, status: 'todo', spec_tests: [
        { feature: 'Export', rule: 'CSV', example: 'Header row', kind: 'example', status: 'passed' },
      ] });
    }
    const ready = await story('Export as CSV'), delivered = await story('Review totals');
    const task = await ticket.create({ title: 'Format CSV header', type: 'subtask', parent: ready.key });
    TicketBoard.run(dir, false, board => {
      const sessionId = 'planner-delivered';
      board.sync(delivered.key, 'local', undefined, undefined, { sessionId, model: 'fixture/model', entry: 'ui' });
      board.updateSession(delivered.key, { sessionId, status: 'running' }, 'session');
      board.syncPlanned(delivered.key, '合计已对齐。', `planner:${delivered.key}`);
      board.updateSession(delivered.key, { sessionId, status: 'completed' }, 'session');
    });
    const bug = await ticket.create({ title: 'Truncated totals', type: 'bug', parent: delivered.key });
    await mount();
    await wait(() => expect(row(ready.title)).toBeTruthy());
    const filter = document.querySelector<HTMLSelectElement>('header select[aria-label="同步状态"]')!;
    expect(Array.from(filter.options, option => option.value)).toEqual(['all', 'unsynced', 'syncing', 'synced', 'failed', 'timed_out']);
    await React.act(() => { filter.value = 'synced'; filter.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(row(ready.title)).toBeUndefined();
    expect(row(delivered.title)).toBeTruthy();
    await React.act(() => { filter.value = 'all'; filter.dispatchEvent(new Event('change', { bubbles: true })); });
    await click(keyLink(delivered.key));
    await wait(() => expect(panel().textContent).toContain('已同步'));
    expect(panel().textContent).not.toMatch(/待审核|批准交付/);
    expect(tree()!.textContent).not.toContain(task.title);
    expect(tree()!.textContent).not.toContain(bug.title);
    // Every Epic and Story row ends with its own Sync button in the fixed columns pushed to the right edge. The button
    // is an icon without text; a data attribute names its state.
    for (const item of [epic, ready, delivered]) {
      const sync = button(row(item.title)!, `同步 ${item.key}`)!;
      expect(sync.textContent).toBe('');
      expect(sync.getAttribute('data-sync-state')).toBe(item.key === delivered.key ? 'synced' : 'idle');
      expect([...columns(item.title).classList]).toEqual(expect.arrayContaining(['ml-auto', 'shrink-0']));
      expect(sync.parentElement).toBe(columns(item.title));
      expect(sync.previousElementSibling?.querySelector('[role="progressbar"]')).toBe(progress(item.title));
      expect(sync.className).not.toMatch(/opacity-0/);
    }
    expect(board().querySelector('section[aria-label="缺陷偏差"]')).toBeNull();
    await click(button(row(ready.title)!, `同步 ${ready.key}`)!);
    await wait(() => expect(board().textContent).toContain(`规划员已开始同步 ${ready.key}`));
    await wait(() => expect(button(row(ready.title)!, `同步 ${ready.key}`)!.getAttribute('data-sync-state')).toBe('syncing'));
    const id = (await ticket.get({ key: ready.key })).sessions![0].sessionId;
    await click(button(row(ready.title)!, `同步 ${ready.key}`)!);
    await wait(() => expect(board().textContent).toContain(id));
    expect((await ticket.get({ key: ready.key })).sessions).toHaveLength(1);
    await service.ticketSessions!.interrupt(ready.key, id);
    await click(button(row(epic.title)!, `同步 ${epic.key}`)!);
    await wait(() => expect(board().textContent).toContain(`规划员已开始同步 ${epic.key}`));
    expect((await ticket.get({ key: epic.key })).sessions![0].planner?.stories).toEqual([ready.key, delivered.key]);
    expect(prompts).toEqual([]);
  });

  // Source: planner slot and durable Story sync spec, part 3. Sync hands a Story to a planner session. The Story detail lists
  // that session under the planner role while it runs, and its discussion shows the summary once the planner is done.
  it('lists the running planner session of a synced Story and shows the sync summary in the discussion', async () => {
    const { ticket } = api;
    const epic = await ticket.create({ title: 'Report export', type: 'epic', project: 'demo' });
    const csv = await ticket.create({ title: 'Export as CSV', type: 'story', project: 'demo', parent: epic.key });
    await mount();
    await wait(() => expect(row(csv.title)).toBeTruthy());
    await click(button(row(csv.title)!, `同步 ${csv.key}`)!);
    await wait(() => expect(board().textContent).toContain(`规划员已开始同步 ${csv.key}`));
    const { sessionId } = (await ticket.get({ key: csv.key })).sessions![0];
    plannerAtWork(csv.key, sessionId);
    await click(keyLink(csv.key));
    const session = () => panel().querySelector(`[data-session-id="${sessionId}"]`)!;
    await wait(() => expect(session().textContent).toContain('规划员 · 2 次工具调用'));
    expect(session().textContent).toContain('规划同步');
    expect(session().querySelector('[data-session-running]')).toBeTruthy();
    expect(session().textContent).toMatch(/\d+ 秒$/);
    expect(panel().querySelector('textarea')).toBeNull();
    await click(session().querySelector('button')!);
    expect(getSidePanelState()).toMatchObject({ view: 'transcript', sessionId });
    backSidePanel();
    await wait(() => expect(panel().querySelector('h3')?.textContent).toBe(csv.title));
    // A sync that overlaps the running planner is refused, and the tree says so.
    await click(button(row(epic.title)!, `同步 ${epic.key}`)!);
    await wait(() => expect(board().textContent).toContain('规划员正在同步'));
    // The planner files its plan: its session ends and the summary lands in the discussion.
    TicketBoard.run(dir, false, board => board.syncPlanned(csv.key, '导出已对齐。', `planner:${csv.key}`, [{ title: '补齐合计行' }]));
    service.ticketSessions!.planners.resume();
    await service.ticketSessions!.reconcileAll();
    await expect.poll(async () => (await ticket.get({ key: csv.key })).comments.at(-1)?.body, { timeout: 4000 }).toContain('同步完成');
    await service.ticketSessions!.planners.pause();
    await refresh();
    const thread = () => panel().querySelector('[aria-label="Thread"]')!;
    await wait(() => expect(thread().textContent).toContain('同步完成'));
    expect(thread().textContent).toContain('规划员');
    expect(thread().textContent).toContain('补齐合计行');
    expect(panel().querySelector('textarea')).toBeNull();
    await wait(() => expect(session().querySelector('[data-session-running]')).toBeNull());
    expect(session().querySelector('[aria-label="已完成"]')).toBeTruthy();
  });

  // Source: planner slot and durable Story sync spec, part 3. A planner that stops early leaves a failed round: the tree
  // offers a retry, the discussion states why, and the retry opens a new planner session beside the old one.
  it('shows a failed planner round in the tree and the discussion, and starts a new session on retry', async () => {
    const { ticket } = api;
    const csv = await ticket.create({ title: 'Export as CSV', type: 'story', project: 'demo' });
    await mount();
    await wait(() => expect(row(csv.title)).toBeTruthy());
    await click(button(row(csv.title)!, `同步 ${csv.key}`)!);
    await wait(() => expect(board().textContent).toContain(`规划员已开始同步 ${csv.key}`));
    const first = (await ticket.get({ key: csv.key })).sessions![0];
    TicketBoard.run(dir, false, board => board.updateSession(csv.key, { sessionId: first.sessionId, status: 'running' }, 'session'));
    await service.ticketSessions!.interrupt(csv.key, first.sessionId);
    await refresh();
    await wait(() => expect(button(row(csv.title)!, `同步失败，重新同步 ${csv.key}`)?.getAttribute('data-sync-state')).toBe('failed'));
    await click(keyLink(csv.key));
    await wait(() => expect(panel().querySelector('[aria-label="Thread"]')?.textContent).toContain('同步中断'));
    expect(panel().querySelector('[aria-label="Thread"]')?.textContent).toContain('可再次点击同步重试');
    await click(button(row(csv.title)!, `同步失败，重新同步 ${csv.key}`)!);
    await wait(async () => expect((await ticket.get({ key: csv.key })).sessions).toHaveLength(2));
    await refresh();
    await wait(() => expect(panel().querySelectorAll('[data-session-id]')).toHaveLength(2));
    await wait(() => expect(button(row(csv.title)!, `同步 ${csv.key}`)?.getAttribute('data-sync-state')).toBe('syncing'));
  });

  // Source: sync reliability audit, the intent tree exposes a retry for an overdue Story.
  it('labels an overdue sync and starts a new round when the user retries', async () => {
    const { csv } = await seed();
    await channels.reconcileProjectChannels(['demo']);
    bridge.wakeOwner = async () => true;
    const first = await api.ticket.startSync({ key: csv.key });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(first.ticket.sync_round!.deadline_at!));
    service.ticketSessions!.planners.resume();
    await service.ticketSessions!.reconcileAll();
    await expect.poll(async () => (await api.ticket.get({ key: csv.key })).sessions![0].status).toBe('failed');
    await service.ticketSessions!.planners.pause();
    await mount();
    const retry = () => button(row(csv.title)!, `同步超时，重新同步 ${csv.key}`);
    await wait(() => expect(retry()?.getAttribute('data-sync-state')).toBe('timed_out'));
    await click(retry()!);
    await wait(() => expect(button(row(csv.title)!, `同步 ${csv.key}`)?.getAttribute('data-sync-state')).toBe('syncing'));
    expect((await api.ticket.get({ key: csv.key })).sync_thread?.thread_root_id).not.toBe(first.threadRootId);
  });

  // Source: sync failure prompt acceptance (SYNC-ERR-1).
  it.each([['light', '#fafafa'], ['dark', '#0d0d10']])('shows one compact inline sync error in %s mode', async (mode, surface) => {
    const { csv } = await seed();
    api.ticket.startSync = async () => { throw new Error('连接已关闭。'); };
    await mount();
    const styles = document.body.appendChild(document.createElement('style'));
    styles.textContent = readFileSync(join(import.meta.dirname, '../src/renderer/tokens.css'), 'utf8');
    document.documentElement.classList.toggle('dark', mode === 'dark');
    await wait(() => expect(row(csv.title)).toBeTruthy());
    await click(button(row(csv.title)!, `同步 ${csv.key}`)!);
    await wait(() => expect(board().querySelector('[role="alert"]')?.textContent).toMatch(/^同步失败：连接已关闭/));
    // Story lifecycle spec §3.2 item 2.1 (e): the row whose dispatch was refused keeps its icon in the error
    // colour, and its hover tip repeats the summary of that refusal.
    const sync = button(row(csv.title)!, `同步失败，重新同步 ${csv.key}`)!;
    expect(sync.getAttribute('data-sync-state')).toBe('failed');
    expect(sync.getAttribute('aria-description')).toMatch(/^同步失败，点击重新同步：连接已关闭/);
    expect(sync.className).toContain('text-destructive');
    const [alert] = document.querySelectorAll('[role="alert"]');
    expect(document.querySelectorAll('[role="alert"], [data-sonner-toast]')).toHaveLength(1);
    expect([...alert.classList]).toEqual(expect.arrayContaining([
      'max-w-[min(32rem,calc(100%-2rem))]', 'h-8', 'truncate', 'bg-surface-container-low', 'text-foreground',
    ]));
    expect(getComputedStyle(document.documentElement).getPropertyValue('--surface-container-low')).toBe(surface);
    expect(alert.closest('[title]')).toBeNull();
    expect((await api.ticket.get({ key: csv.key })).status).toBe('backlog');
  });

  // Source: sync failure prompt acceptance (SYNC-ERR-1).
  it('replaces the sync alert on rapid failures and keeps raw error bodies out of the prompt', async () => {
    const { csv } = await seed();
    const html = '<!DOCTYPE html>\n<html><body>Proxy error page</body></html>';
    const cases = [
      { response: Response.json({ error: { message: `项目服务不可用。${'详'.repeat(2048)}` } }), summary: /^同步失败：项目服务不可用。详+…$/ },
      { response: Response.json({ error: { message: '连接已关闭。\r\n    at dispatch (sync.js:1:1)\n    at run (sync.js:2:1)' } }), summary: '同步失败：连接已关闭。' },
      { response: Response.json({ error: { message: html } }), summary: '同步失败：请稍后重试。' },
      { response: new Response(html, { status: 502, headers: { 'Content-Type': 'text/html' } }), summary: '同步失败：请稍后重试。' },
      { response: new Response(html, { headers: { 'Content-Type': 'text/html' } }), summary: '同步失败：请稍后重试。' },
    ];
    const fetchSync = vi.fn<typeof fetch>();
    const originalFetch = globalThis.fetch;
    api.ticket.startSync = createWorkspaceBridge(webRpc).ticket.startSync;
    vi.stubGlobal('fetch', (input: string, init: RequestInit) =>
      input.endsWith('/api/rpc') ? fetchSync(input, init) : originalFetch(input, init));
    await mount();
    await wait(() => expect(row(csv.title)).toBeTruthy());
    const sync = button(row(csv.title)!, `同步 ${csv.key}`)!;
    for (const [index, { response, summary }] of cases.entries()) {
      fetchSync.mockResolvedValueOnce(response);
      await click(sync);
      await wait(() => {
        expect(fetchSync).toHaveBeenCalledTimes(index + 1);
        expect(sync.disabled).toBe(false);
      });
      expect(JSON.parse(String(fetchSync.mock.calls[index][1]?.body))).toEqual({ method: 'ticket.startSync', params: { key: csv.key } });
      const alerts = document.querySelectorAll('[role="alert"], [data-sonner-toast]');
      expect(alerts).toHaveLength(1);
      const text = alerts[0].textContent!;
      if (typeof summary === 'string') expect(text).toBe(summary);
      else expect(text).toMatch(summary);
      expect([...text].length).toBeLessThanOrEqual(101);
    }
  });
});
