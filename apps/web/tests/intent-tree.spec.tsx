// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Intent tree hierarchy, collapse state and sync handoff.
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from 'happy-dom';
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
import type { TicketRunState } from '@wrenyard/protocol/workspace';
import { BoardPage } from '../src/renderer/pages/board/BoardPage';
import { groupWork } from '../src/renderer/pages/board/model';
import { WorkQueue } from '../src/renderer/pages/board/WorkQueue';
import { CreateTicketHost } from '../src/renderer/pages/board/CreateTicketButton';
import { readCreateRecents } from '../src/renderer/pages/board/create-context';
import { setAllNodes } from '../src/renderer/pages/board/intent-tree-collapse';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { backSidePanel, closeSidePanel, getSidePanelState, useSidePanelState } from '../src/renderer/lib/side-panel';
import { Toaster } from '../src/renderer/components/ui/sonner';
import { installTicketRefresh } from '../src/renderer/lib/ticket-queries';
import { webRpc } from '../src/renderer/lib/web-transport';

const generation = 1;
let rpc: RpcRouter;
let dir: string, service: TicketRouterService, channels: ChannelStore, bridge: ChannelTicketBridge, cache: QueryClient, root: Root, api: WorkspaceBridge;

function Views({ layout, registered = [], workspacePath }: { layout: ShellLayout; registered?: readonly string[]; workspacePath?: string }) {
  const tickets = useQuery({ queryKey: ['workspace', generation, 'tickets'], queryFn: () => api.ticket.list() });
  const target = useSidePanelState();
  return <LayoutProvider value={layout}>
    <header>
      <div ref={el => registerColumnHeaderSlot('projects', 'subtitle', el)} />
      <div ref={el => registerColumnHeaderSlot('projects', 'actions', el)} />
    </header>
    <ColumnPageProvider page="projects"><main>{tickets.data && <BoardPage tickets={tickets.data} generation={generation} workspacePath={workspacePath} api={api} registered={registered} />}</main></ColumnPageProvider>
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
const tree = () => board().querySelector<HTMLElement>('ul[aria-label="项目页面"]')!;
const groupHeaders = () => Array.from(tree().querySelectorAll<HTMLButtonElement>('button[aria-label$=" 项目"]'));
const projectGroup = (name: string) => tree().querySelector(`ul[aria-label="${name} 项目意图"]`);
const toolbarCount = () => document.querySelector('header .tabular-nums')?.textContent;
const button = (scope: ParentNode, name: string) => Array.from(scope.querySelectorAll('button')).find(el => (el.getAttribute('aria-label') ?? el.textContent) === name);
const row = (title: string) => Array.from(board().querySelectorAll('li > div')).find(div => div.querySelector('button.text-left')?.textContent?.endsWith(title));
const titleButton = (title: string) => row(title)!.querySelector<HTMLButtonElement>('button.text-left')!;
const ring = (title: string) => row(title)!.querySelector<HTMLElement>('[data-progress-ring]')!;
const keyLink = (key: string) => button(board(), `打开 ${key}`)!;
// The trailing progress ring column at the right edge of a row.
const ringColumn = (title: string) => row(title)!.querySelector<HTMLElement>('[data-intent-ring-column]')!;
// The type icon contributes its title to textContent, so match the key anywhere in the row.
const detailRow = (key: string) => Array.from(panel().querySelectorAll<HTMLButtonElement>('li > button')).find(el => el.textContent?.includes(key))!;
const chevron = (key: string) => button(board(), `折叠 ${key}`) ?? button(board(), `展开 ${key}`)!;
const click = (el: HTMLElement) => React.act(() => el.click());
async function wait(check: () => void | Promise<void>) {
  await vi.waitFor(async () => { await React.act(() => new Promise<void>(done => setTimeout(done, 1))); await check(); }, { timeout: 2000 });
}
async function mount(layout: ShellLayout = 'regular', registered: readonly string[] = [], workspacePath?: string) {
  await React.act(() => root.render(<QueryClientProvider client={cache}>
    <CreateTicketHost api={api} generation={generation} workspaceScope={dir}><Views layout={layout} registered={registered} workspacePath={workspacePath} /></CreateTicketHost><Toaster />
  </QueryClientProvider>));
}
// Without the daemon event stream of the shell, a test refetches what the stream would.
const refresh = () => React.act(() => cache.invalidateQueries({ queryKey: ['workspace', generation] }));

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
  rpc = new RpcRouter();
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
  rule('WAS_4', 'Keep objective progress in row metadata', [
    example('WAS_4a', 'Show execution progress beside independent Story controls'),
  ]),
])] }, {
  async verify_WAS_4a() {
    const { epic, csv } = await seed();
    await mount();
    await wait(() => expect(row(csv.title)).toBeTruthy());
    for (const [ticket, count] of [[epic, 3], [csv, 2]] as const) {
      expect(row(ticket.title)!.querySelector('[role="progressbar"]')).toBeNull();
      const indicator = ring(ticket.title);
      expect(indicator.getAttribute('data-ring-state')).toBe('backlog');
      expect(indicator.getAttribute('aria-label')).toBe(`未启动 · 子单 0/${count}`);
      expect(row(ticket.title)!.textContent).not.toContain(`0/${count}`);
    }
    await click(ring(epic.title));
    expect(chevron(epic.key).getAttribute('aria-expanded')).toBe('true');
    expect(getSidePanelState().view).toBeNull();
  },
});

describe('Intent tree', () => {
  it('uses structured fields for Epic and Story and keeps the plain text input for execution tickets', async () => {
    const epic = await api.ticket.create({ title: 'Reporting plan', type: 'epic' });
    const story = await api.ticket.create({ title: 'Export scope', type: 'story', parent: epic.key, project: 'demo' });
    await mount();
    await wait(() => expect(button(document, '新建单据')).toBeTruthy());
    await click(button(document, '新建单据')!);
    const dialog = document.querySelector('[role="dialog"]')!;
    const type = dialog.querySelector<HTMLSelectElement>('select[aria-label="类型"]')!;
    expect(type.value).toBe('story');
    const change = (element: HTMLSelectElement, value: string) => React.act(() => {
      element.value = value;
      element.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const project = dialog.querySelector<HTMLInputElement>('input[name="project"]')!;
    function enter(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
      return React.act(() => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    expect(dialog.querySelector(`option[value="${story.key}"]`)).toBeNull();
    for (const value of ['story', 'epic', 'task', 'subtask', 'bug']) {
      await change(type, value);
      await React.act(() => new Promise<void>(resolve => setTimeout(resolve, 0)));
      expect(type.value).toBe(value);
      expect(dialog.textContent).not.toMatch(/初始状态|交付到|E2E 验收|AC 验收/);
      if (value === 'story') {
        expect(dialog.querySelector('textarea[name="human_input"]')).toBeNull();
        await enter(dialog.querySelector<HTMLInputElement>('input[name="title"]')!, 'Export scope');
        await enter(dialog.querySelector<HTMLTextAreaElement>('textarea[name="user_value"]')!, '用户可以导出报表');
        await enter(dialog.querySelector<HTMLTextAreaElement>('textarea[name="given"]')!, '用户已打开报表页');
        await enter(dialog.querySelector<HTMLTextAreaElement>('textarea[name="when"]')!, '用户点击导出');
        await enter(dialog.querySelector<HTMLTextAreaElement>('textarea[name="then"]')!, '系统生成报表文件');
      } else if (value === 'epic') {
        expect(dialog.querySelector('textarea[name="human_input"]')).toBeNull();
        expect(dialog.querySelector('input[name="title"]')).not.toBeNull();
        for (const field of ['background', 'goals', 'in_scope', 'out_of_scope', 'milestones']) {
          await enter(dialog.querySelector<HTMLTextAreaElement>(`textarea[name="${field}"]`)!, field);
        }
      } else {
        const words = dialog.querySelector<HTMLTextAreaElement>('textarea[name="human_input"]')!;
        expect(words.placeholder).toBe('说一句你想做的事或发现的问题…');
        await enter(words, `Fix export totals for ${value}`);
      }
      const parent = dialog.querySelector<HTMLInputElement>('[aria-label="父单"]');
      expect(!!parent).toBe(value !== 'epic');
      const submit = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      if (value !== 'story' && value !== 'epic') expect(submit.disabled).toBe(value === 'subtask');
      if (parent) {
        expect(parent.required).toBe(value === 'subtask');
        await enter(project, '');
        await enter(parent, story.key);
        if (value === 'story') {
          expect(project.value).toBe('');
          expect(dialog.textContent).not.toContain(`父单 ${story.key}`);
          expect(submit.disabled).toBe(true);
          await enter(parent, '');
          expect(submit.disabled).toBe(false);
        } else {
          expect(project.value).toBe('demo');
          expect(dialog.textContent).toContain(`父单 ${story.key}`);
          expect(submit.disabled).toBe(false);
          await click(button(dialog, '清除父单')!);
          expect(submit.disabled).toBe(value === 'subtask');
        }
      }
    }
    await enter(dialog.querySelector<HTMLInputElement>('input[name="parent"]')!, story.key);
    await React.act(async () => {
      dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await wait(() => expect(panel().querySelector('button[data-property="delivery"]')?.textContent).toBe('交付到：main'));
    const bug = (await api.ticket.list({ type: ['bug'] }))[0];
    expect(bug.parent).toBe(story.key);
    await click(button(document, '新建单据')!);
    const followUp = document.querySelector('[role="dialog"][data-open]')!;
    expect(followUp.textContent).not.toContain(`父单 ${story.key}`);
    expect(followUp.querySelector<HTMLInputElement>('input[name="project"]')?.value).toBe('demo');
    await click(button(followUp, '取消')!);
    expect(localStorage.getItem('wrenyard:create-recents')).toBeNull();
    expect(readCreateRecents(dir)).toEqual([{ project: 'demo', parent: story.key }]);
    expect(bug.delivery_target).toEqual({ branch: 'main', isDefault: true });
    expect(bug).not.toHaveProperty('deliver_to');
    await wait(() => expect(chevron(epic.key)).toBeTruthy());
    await click(keyLink(epic.key));
    await wait(() => expect(panel().textContent).toContain(epic.title));
    expect(panel().textContent).not.toContain('交付到');
    await click(detailRow(story.key));
    await wait(() => expect(panel().querySelector('h3')?.textContent).toBe(story.title));
    expect(panel().textContent).not.toContain('交付到');
  });

  it('keeps original words editable above enriched Markdown and refreshes the tree and detail together', async ({ onTestFinished }) => {
    await channels.reconcileProjectChannels(['demo']);
    const requests: string[] = [];
    bridge.wakeEnrichment = async (_, request) => { requests.push(request.key); return true; };
    const words = 'Export **everything**\n  Include totals';
    const { key } = await api.ticket.create({ type: 'story', project: 'demo', human_input: words });
    await mount();
    await wait(() => expect(row('Export **everything**')).toBeTruthy());
    await click(keyLink(key));
    const original = () => panel().querySelector('section[aria-label="原话"]')!;
    const details = () => panel().querySelector('section[aria-label="补充细节"]')!;
    await wait(() => expect(original()?.querySelector('p')?.textContent).toBe(words));
    expect(original().querySelector('.channel-markdown')).toBeNull();
    expect(original().compareDocumentPosition(details()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(details().textContent).toContain('频道 Bot 正在补全细节…');
    onTestFinished(installTicketRefresh(cache, () => true));
    const completed = await api.ticket.update({ key, title: 'Export report', description: 'Acceptance criteria: **Include totals**' });
    expect(completed.meta?.enrichment?.status).toBe('done');
    vi.useFakeTimers();
    window.dispatchEvent(new CustomEvent('ticket-data-changed', { detail: key }));
    await React.act(() => vi.advanceTimersByTimeAsync(100));
    vi.useRealTimers();
    await wait(() => {
      expect(row('Export report')).toBeTruthy();
      expect(panel().querySelector('h3')?.textContent).toBe('Export report');
      expect(details().querySelector('.channel-markdown p')?.textContent).toBe('Acceptance criteria: Include totals');
    });
    await click(button(original(), '编辑原话')!);
    const editor = original().querySelector('textarea')!;
    expect(editor.value).toBe(words);
    const revised = 'Export only **totals**';
    await React.act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, revised);
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(button(original(), '保存')!);
    await wait(() => expect(original().querySelector('p')?.textContent).toBe(revised));
    expect(details().textContent).toContain('频道 Bot 正在补全细节…');
    expect(requests).toEqual([key, key]);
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
    // Top-level Epics keep their order, and independent Stories move to the trailing group.
    expect([...gol.children].map(el => el.firstElementChild)).toEqual([
      row(project.title),
      button(gol, '折叠 gol 未分类')?.parentElement,
    ]);
    expect(gol.contains(row(arts.title))).toBe(true);
    expect(gol.contains(row(story.title))).toBe(true);
    expect(gol.contains(row(nested.title))).toBe(true);
    expect(Array.from(tree().querySelectorAll('button.text-left')).filter(el => el.textContent?.endsWith(story.title))).toHaveLength(1);
    expect(projectGroup('wrenyard')?.contains(row(wrenyard.title))).toBe(true);
    expect(projectGroup('无项目')?.contains(row(unassigned.title))).toBe(true);
  });

  it('hides registered projects without tickets from the project tree', async () => {
    const { nested } = await seedProjects();
    await mount('regular', ['empty', 'gol/project', 'wrenyard']);
    await wait(() => expect(row(nested.title)).toBeTruthy());
    expect(groupHeaders().map(el => el.getAttribute('aria-label'))).toEqual(['折叠 gol 项目', '折叠 wrenyard 项目', '折叠 无项目 项目']);
    expect(tree().textContent).not.toContain('empty');
  });

  it.each(['regular', 'compact'] as const)('renders unique project icons and uppercase project IDs in %s layout while keeping 无项目 and hierarchy intact', async layout => {
    const { nested } = await seedProjects();
    await api.ticket.create({ title: 'Agent routing', type: 'epic', project: 'saa' });
    await mount(layout);
    await wait(() => expect(row(nested.title)).toBeTruthy());

    const headings = groupHeaders();
    expect(headings.map(el => el.getAttribute('aria-label'))).toEqual([
      '折叠 gol 项目',
      '折叠 saa 项目',
      '折叠 wrenyard 项目',
      '折叠 无项目 项目',
    ]);
    expect(headings.map(el => el.querySelector('[data-project-title]')?.textContent)).toEqual([
      'GOL',
      'SAA',
      'WRENYARD',
      '无项目',
    ]);
    const iconNames = headings.map(el => el.querySelector('[data-project-icon]')?.getAttribute('data-project-icon'));
    expect(iconNames).toEqual(['gamepad-2', 'compass', 'bird', 'folder-open']);
    expect(new Set(iconNames).size).toBe(headings.length);

    for (const heading of headings) {
      const iconWrap = heading.querySelector<HTMLElement>('[data-project-icon]')!;
      expect(iconWrap.getAttribute('aria-hidden')).toBe('true');
      const svg = iconWrap.querySelector('svg')!;
      expect(svg).toBeTruthy();
      // Distinct from Epic (zap), Story (bookmark), and 未分类 (inbox) icons.
      expect(svg.getAttribute('class')).not.toMatch(/\blucide-(?:zap|bookmark|inbox)\b/);
    }
    // Unassigned project uses a dashed container to differentiate from named projects.
    expect(headings[3]!.querySelector('[data-project-icon]')!.classList).toContain('border-dashed');
    expect(headings[0]!.querySelector('[data-project-icon]')!.classList).not.toContain('border-dashed');
    // Counts stay aligned as the trailing element, and shortcuts keep the raw project ID.
    expect(headings.map(el => el.lastElementChild?.textContent)).toEqual(['4', '1', '1', '1']);
    if (layout === 'regular') {
      expect(button(tree(), '在 wrenyard 下新建单据')).toBeTruthy();
      expect(button(tree(), '在 gol 下新建单据')).toBeTruthy();
      expect(button(tree(), '在 saa 下新建单据')).toBeTruthy();
    }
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
    for (const ticket of [wrenyard, project]) expect(row(ticket.title)).toBeTruthy();
    for (const ticket of [arts, unassigned]) expect(row(ticket.title)).toBeUndefined();
    for (const ticket of [story, nested]) expect(row(ticket.title)).toBeUndefined();
    expect(toolbarCount()).toBe('6 张单据');
    await click(button(tree(), '折叠 无项目 项目')!);
    await click(button(header, '全部展开')!);
    expect(groupHeaders().map(el => el.getAttribute('aria-expanded'))).toEqual(['true', 'true', 'true']);
    for (const ticket of [wrenyard, project, arts, story, nested, unassigned]) expect(row(ticket.title)).toBeTruthy();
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
      expect(panel().querySelector('[role="progressbar"]')).toBeTruthy();
    }
  });

  it.each(['regular', 'compact'] as const)('prefills the shared create dialog from intent shortcuts in %s layout', async layout => {
    const epic = await api.ticket.create({ title: 'Report export', type: 'epic', project: 'demo/reports' });
    const story = await api.ticket.create({ title: 'CSV output', type: 'story', project: 'demo/csv', parent: epic.key });
    cache.setQueryData(['workspace', generation, 'tickets'], await api.ticket.list());
    cache.setQueryData(['workspace', generation, 'intent-tree', { includeArchived: false }], await api.ticket.tree({ includeArchived: false }));
    for (const { key } of [epic, story]) cache.setQueryData(['workspace', generation, 'ticket', key], await api.ticket.get({ key }));
    await mount(layout);

    async function checkShortcut(trigger: HTMLButtonElement, project: string, type: string, parent?: string) {
      expect(trigger.querySelector('.lucide-plus')).toBeTruthy();
      await click(trigger);
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.querySelector<HTMLInputElement>('[name="project"]')?.value).toBe(project);
      const select = dialog.querySelector<HTMLSelectElement>('[aria-label="类型"]')!;
      expect(select.value).toBe(type);
      if (parent) expect(dialog.textContent).toContain(`父单 ${parent}`);
      else expect(dialog.textContent).not.toMatch(/父单 [\w-]+/);
      if (type === 'task') {
        for (const next of ['bug', 'story']) {
          await React.act(() => {
            select.value = next;
            select.dispatchEvent(new Event('change', { bubbles: true }));
          });
          expect(select.value).toBe(next);
          // The form drops an invalid parent once its Epic list has loaded.
          await wait(() => {
            if (next === 'story' && parent === story.key) expect(dialog.textContent).not.toMatch(/父单 [\w-]+/);
            else expect(dialog.textContent).toContain(`父单 ${parent}`);
          });
        }
      }
      await click(button(dialog, '取消')!);
    }

    if (layout === 'compact') expect(tree().querySelector('[aria-label*="新建"]')).toBeNull();
    for (const [ticket, type] of [[epic, 'story'], [story, 'task']] as const) {
      const label = `在 ${ticket.key} 下新建子单`;
      expect(button(tree(), label)).toBeUndefined();
      await click(titleButton(ticket.title));
      for (const scope of ['header', '[aria-label="相关单据"] summary']) {
        const trigger = button(panel().querySelector(scope)!, label)!;
        expect(trigger.classList).not.toContain('fixed');
        await checkShortcut(trigger, ticket.project!, type, ticket.key);
      }
    }
    if (layout === 'regular') {
      await checkShortcut(button(tree(), '在 demo 下新建单据')!, 'demo', 'story');
      expect(projectGroup('demo')).toBeTruthy();
    }
  });

  it('ends every regular row with a single rightmost progress ring and hover start button only for backlog stories', async () => {
    const { epic, csv, totals, billing, invoice } = await seed();
    await mount('regular');
    await wait(() => expect(row(csv.title)).toBeTruthy());
    const intents = [[epic, 3], [csv, 2], [totals, 0], [billing, 0], [invoice, 0]] as const;
    for (const [ticket, total] of intents) {
      const target = row(ticket.title)!;
      const trailing = ringColumn(ticket.title);
      expect([...trailing.classList]).toEqual(expect.arrayContaining(['ml-auto', 'shrink-0']));
      expect(trailing.children).toHaveLength(1);
      expect(target.lastElementChild).toBe(trailing);
      expect(trailing.querySelector('[data-progress-ring]')?.getAttribute('data-ring-state')).toBe('backlog');
      expect(target.querySelector('[role="progressbar"]')).toBeNull();
      expect(target.querySelector('[aria-label^="状态 "]')).toBeNull();
      expect(button(target, `在 ${ticket.key} 下新建子单`)).toBeUndefined();
      expect(target.textContent?.includes('0/0')).toBe(false);
      expect(target.textContent?.includes(`0/${total}`)).toBe(false);
      if (ticket.type === 'story') {
        const start = button(target, `开工 ${ticket.key}`)!;
        expect(start).toBeTruthy();
        expect([...start.classList]).toEqual(expect.arrayContaining(['hidden', 'group-hover/row:inline-flex', 'group-focus-within/row:inline-flex']));
        expect(keyLink(ticket.key).nextElementSibling).toBe(start);
      } else {
        expect(button(target, `开工 ${ticket.key}`)).toBeUndefined();
        expect(target.querySelector('[data-start-button]')).toBeNull();
      }
    }
  });

  it('previews a hidden task and the todo queue from the progress ring without fetching details', async () => {
    const { epic, csv, header, verify, outline } = await seed();
    TicketBoard.run(dir, false, board => board.move(header.key, 'in_progress', 'local'));
    using stage = service.engine.state.enterStage(header.key, 'waiting_lock', 'Waiting');
    cache.setDefaultOptions({ queries: { staleTime: Infinity } });
    cache.setQueryData(['workspace', generation, 'tickets'], await api.ticket.summaries({}));
    cache.setQueryData(['workspace', generation, 'intent-tree', { includeArchived: false }], await api.ticket.tree({ includeArchived: false }));
    await mount();
    const requests = vi.spyOn(rpc, 'invoke');
    const card = () => document.querySelector('[data-slot="hover-card-content"][data-open]')!;
    const trigger = ring(csv.title);
    vi.useFakeTimers();
    await React.act(() => {
      trigger.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      trigger.dispatchEvent(new MouseEvent('mouseenter'));
    });
    await React.act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(tree().querySelector('.lucide-circle-dashed, .work-status-svg, [data-working-agents]')).toBeNull();
    expect(card().querySelector('svg[data-status-icon="merging"]')).toBeTruthy();
    expect([...card().querySelectorAll('button')].map(button => button.textContent)).toEqual([
      `${header.key}${header.title}交付中`, `${verify.key}${verify.title}排队中`,
    ]);
    await React.act(() => { trigger.dispatchEvent(new MouseEvent('mouseleave', { relatedTarget: document.body })); });
    await React.act(async () => { await vi.advanceTimersByTimeAsync(500); });
    await click(chevron(epic.key));
    await React.act(() => ring(epic.title).focus());
    await React.act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(card().textContent).toContain(outline.title);
    expect(card().textContent).toContain(header.title);
    expect(requests).not.toHaveBeenCalled();
    vi.useRealTimers();
    await click(card().querySelector('button')!);
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: header.key, generation });
  });

  // Source: unified ticket status and work queue spec, section 5.
  it('ST-4 shows the icon and text of the work queue in the progress preview', async () => {
    const story = await api.ticket.create({ title: 'Export as CSV', type: 'story', project: 'demo' });
    const create = (title: string, blocked_by: string[] = []) => api.ticket.create({ title, type: 'task', parent: story.key, project: 'demo', blocked_by });
    const [coding, paused, stalled] = [await create('Write rows'), await create('Read totals'), await create('Check header')];
    const waiting = await create('Publish export', [coding.key]);
    TicketBoard.run(dir, false, board => { for (const { key } of [coding, paused, stalled]) board.move(key, 'in_progress', 'local'); });
    const now = Date.now();
    const at = (seconds: number) => new Date(now + seconds * 1000).toISOString();
    const states: Record<string, TicketRunState> = { [coding.key]: { phase: 'cooking' }, [stalled.key]: { idle_since: at(-90) },
      [paused.key]: { phase: 'waiting', idle_since: at(170) } };
    const tickets = (await api.ticket.summaries({})).map(ticket => ({ ...ticket, run_state: states[ticket.key] }));
    cache.setDefaultOptions({ queries: { staleTime: Infinity } });
    cache.setQueryData(['workspace', generation, 'tickets'], tickets);
    await mount();
    await wait(() => expect(row(story.title)).toBeTruthy());
    vi.useFakeTimers({ now });
    await React.act(() => ring(story.title).focus());
    await React.act(async () => { await vi.advanceTimersByTimeAsync(200); });
    const read = (scope: ParentNode, key: string) => {
      const item = [...scope.querySelectorAll('button')].find(element => element.textContent?.includes(key))!;
      const icon = item.querySelector('[role="img"]')!;
      return { text: item.textContent, label: icon.getAttribute('aria-label'), icon: icon.querySelector('svg')!.getAttribute('class') };
    };
    const expected = [[coding, '编码中', 'work-icon-cooking'], [paused, '等待继续 · 3 分钟后重试', 'work-icon-waiting'],
      [stalled, '停滞待查', 'lucide-circle-pause'], [waiting, `等待 ${coding.key}`, 'lucide-clock']] as const;
    const card = document.querySelector('[data-slot="hover-card-content"][data-open]')!;
    const preview = expected.map(([ticket]) => read(card, ticket.key));
    preview.forEach(item => expect(item.text).not.toContain('进行中'));
    preview.forEach((item, index) => {
      const [ticket, label, icon] = expected[index];
      expect(item).toMatchObject({ text: `${ticket.key}${ticket.title}${label}`, label });
      expect(item.icon!.split(' ')).toContain(icon);
    });
    // The work queue gives every ticket the same icon and text.
    await React.act(() => root.render(<QueryClientProvider client={cache}>
      <WorkQueue work={groupWork(tickets)} tickets={tickets} generation={generation} api={api} /></QueryClientProvider>));
    expected.forEach(([ticket], index) => {
      const { label, icon } = read(document, ticket.key);
      expect({ label, icon }).toEqual({ label: preview[index].label, icon: preview[index].icon });
    });
    vi.useRealTimers();
  });

  it('puts blocked and running work before queued tasks and limits the preview to eight', async () => {
    const story = await api.ticket.create({ title: 'Many tasks', type: 'story' });
    const tasks = await Promise.all([
      ...Array.from({ length: 7 }, (_, index) => api.ticket.create({ title: `Queued ${index}`, type: 'task', parent: story.key })),
      api.ticket.create({ title: 'Running', type: 'task', parent: story.key }),
      api.ticket.create({ title: 'Also running', type: 'task', parent: story.key }),
      api.ticket.create({ title: 'Blocked', type: 'bug', parent: story.key }),
    ]);
    TicketBoard.run(dir, false, board => {
      board.move(tasks[7]!.key, 'in_progress', 'local');
      board.move(tasks[8]!.key, 'in_progress', 'local');
      board.move(tasks[9]!.key, 'blocked', 'local');
    });
    await mount();
    await wait(() => expect(row(story.title)).toBeTruthy());
    vi.useFakeTimers();
    await React.act(() => ring(story.title).focus());
    await React.act(async () => { await vi.advanceTimersByTimeAsync(200); });
    const card = document.querySelector('[data-slot="hover-card-content"][data-open]')!;
    const rows = [...card.querySelectorAll('button')];
    expect(rows).toHaveLength(8);
    expect(rows.slice(0, 4).map(row => row.lastElementChild?.textContent)).toEqual(['受阻', '工作中', '工作中', '排队中']);
    expect(card.textContent).toContain('另有 2 项');
    vi.useRealTimers();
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

  it('persists ordinary collapse choices and restores them after the board remounts', async () => {
    const { epic, csv } = await seed();
    const storageKey = `wrenyard.intent-tree-collapse:${dir}`;
    await mount('regular', [], dir);
    await wait(() => expect(row(epic.title)).toBeTruthy());
    expect(row(csv.title)).toBeUndefined();

    await click(chevron(epic.key));
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual({ collapsedByDefault: true, overrides: { [epic.key]: false } });

    await React.act(() => root.render(null));
    await mount('regular', [], dir);
    await wait(() => expect(row(csv.title)).toBeTruthy());
    expect(chevron(epic.key).getAttribute('aria-expanded')).toBe('true');
  });

  it('uses the default collapsed state for malformed saved data', async () => {
    const { epic, csv } = await seed();
    localStorage.setItem(`wrenyard.intent-tree-collapse:${dir}`, '{broken');
    await mount('regular', [], dir);
    await wait(() => expect(row(epic.title)).toBeTruthy());
    expect(row(csv.title)).toBeUndefined();

    await click(chevron(epic.key));
    expect(row(csv.title)).toBeTruthy();
  });

  it('keeps collapse controls usable when browser storage is unavailable', async () => {
    const { epic, csv } = await seed();
    const fail = () => { throw new Error('Storage disabled'); };
    vi.stubGlobal('localStorage', { getItem: fail, setItem: fail });
    await mount('regular', [], dir);
    await wait(() => expect(row(epic.title)).toBeTruthy());
    expect(row(csv.title)).toBeUndefined();

    await click(chevron(epic.key));
    expect(row(csv.title)).toBeTruthy();
  });

  it('does not write archived-view choices into the ordinary tree memory', async () => {
    const { epic, csv } = await seed();
    const storageKey = `wrenyard.intent-tree-collapse:${dir}`;
    await mount('regular', [], dir);
    await wait(() => expect(row(epic.title)).toBeTruthy());
    await click(chevron(epic.key));
    const regularState = localStorage.getItem(storageKey);

    await click(button(document, '显示全部')!);
    await wait(() => expect(button(document, '显示全部')?.getAttribute('aria-pressed')).toBe('true'));
    await click(chevron(epic.key));
    expect(localStorage.getItem(storageKey)).toBe(regularState);
    await click(button(document, '显示全部')!);
    await wait(() => expect(row(csv.title)).toBeTruthy());
  });

  // Source: title bar layout redesign (TLR_1, TLR_2).
  it('collapses and expands every Epic from its title bar with three equal-width action buttons', async () => {
    const { csv, totals, invoice, epic } = await seed();
    await mount();
    await wait(() => expect(row(csv.title)).toBeTruthy());
    const titlebar = document.querySelector('header')!;
    expect(titlebar.querySelector('input, select, [aria-label="筛选单据"]')).toBeNull();
    const toolbar = titlebar.querySelector('[data-project-toolbar]')!;
    expect([...toolbar.classList]).toEqual(expect.arrayContaining(['grid', 'grid-cols-3']));
    expect(Array.from(toolbar.querySelectorAll('button'), el => el.getAttribute('aria-label')))
      .toEqual(['显示全部', '全部收起', '新建单据']);
    const toggle = button(titlebar, '全部收起')!;
    expect(button(titlebar, '全部展开')).toBeUndefined();
    expect(toggle.querySelector('.lucide-chevrons-down-up')).not.toBeNull();
    expect(toggle.classList).toContain('h-7');
    await click(toggle);
    for (const title of [csv.title, totals.title, invoice.title]) expect(tree()!.textContent).not.toContain(title);
    expect(chevron(epic.key).getAttribute('aria-expanded')).toBe('false');
    expect(button(titlebar, '全部收起')).toBeUndefined();
    expect(button(titlebar, '全部展开')?.querySelector('.lucide-chevrons-up-down')).not.toBeNull();
    await click(chevron(epic.key));
    expect(row(csv.title)).toBeTruthy();
    await click(button(titlebar, '全部收起')!);
    expect(row(csv.title)).toBeUndefined();
    await click(button(titlebar, '全部展开')!);
    for (const title of [csv.title, totals.title, invoice.title]) expect(row(title), title).toBeTruthy();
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
    const header = document.querySelector('header')!;
    expect(button(header, '筛选单据')).toBeUndefined();
    expect(button(header, '新建单据')).toBeUndefined();
    expect(button(header, '全部收起')).toBeTruthy();
    await click(toggle);
    expect(row(csv.title)).toBeUndefined();
    expect(getSidePanelState().view).toBeNull();
    await click(chevron(epic.key));
    expect(row(rounding.title)).toBeTruthy();
    expect(getSidePanelState().view).toBeNull();
  });

  it('toggles nested Stories together after manual branch changes', async () => {
    setAllNodes(true);
    const { epic, csv, billing } = await seed();
    const sub = await api.ticket.create({ type: 'story', title: 'Column formats', parent: csv.key });
    const leaf = await api.ticket.create({ type: 'story', title: 'Currency format', parent: sub.key });
    await api.ticket.create({ type: 'task', title: 'Handle negative amounts', parent: leaf.key });
    await mount();
    await wait(() => expect(chevron(epic.key)).toBeTruthy());
    expect(row(csv.title)).toBeUndefined();
    await click(chevron(epic.key));
    expect(row(sub.title)).toBeUndefined();
    const header = document.querySelector('header')!;
    await click(button(header, '全部收起')!);
    await click(button(header, '全部展开')!);
    await wait(() => expect(row(leaf.title)).toBeTruthy());
    expect(row(leaf.title)!.closest('ul')!.parentElement!.firstElementChild).toBe(row(sub.title));
    for (const [ticket, total] of [[epic, 4], [csv, 3], [sub, 1], [leaf, 1]] as const) {
      expect(ring(ticket.title).getAttribute('aria-label')).toContain(`子单 0/${total}`);
    }
    await click(chevron(sub.key));
    expect(row(leaf.title)).toBeUndefined();
    await click(chevron(epic.key));
    expect(row(csv.title)).toBeUndefined();
    expect(button(header, '全部收起')).toBeTruthy();
    await click(chevron(billing.key));
    await click(button(header, '全部展开')!);
    expect(row(leaf.title)).toBeTruthy();
  });

  it('removes manual planning controls and inline dropdowns while keeping hover start and rightmost progress rings', async () => {
    const { epic, csv, totals } = await seed();
    await mount();
    await wait(() => expect(row(csv.title)).toBeTruthy());
    for (const item of [epic, csv, totals]) {
      const current = row(item.title)!;
      expect(current.querySelector('[data-sync-state]')).toBeNull();
      expect(button(current, `同步 ${item.key}`)).toBeUndefined();
      expect(current.querySelector('button[aria-label^="状态 "]')).toBeNull();
      expect(button(current, `在 ${item.key} 下新建子单`)).toBeUndefined();
      if (item.type === 'story') expect(button(current, `开工 ${item.key}`)).toBeTruthy();
      else expect(button(current, `开工 ${item.key}`)).toBeUndefined();
      expect(current.querySelector('[data-progress-ring]')).toBeTruthy();
    }
  });

  it('starts a planner when a Story moves to in_progress and shows the planning stage', async () => {
    const { csv } = await seed();
    await service.ticketSessions!.planners.pause();
    await api.ticket.transition({ key: csv.key, to: 'in_progress' });
    const detail = await api.ticket.get({ key: csv.key });
    expect(detail.sessions?.some(session => session.kind === 'planner' && session.status === 'queued')).toBe(true);
    await mount();
    await wait(() => expect(row(csv.title)).toBeTruthy());
    await click(keyLink(csv.key));
    await wait(() => expect(panel().querySelector('[data-session-id]')?.textContent).toContain('规划拆单'));
    expect(panel().textContent).not.toContain('同步中');
    expect(panel().querySelector('button[aria-label^="同步 "]')).toBeNull();
  });

  it('ST-2 shows warning icon, 磁盘不足 copy, and space comparison in Story and Epic progress ring previews', async () => {
    const gib = 1024 ** 3;
    const epic = await api.ticket.create({ title: 'Storage pipeline', type: 'epic', project: 'demo' });
    const story = await api.ticket.create({ title: 'Export snapshots', type: 'story', parent: epic.key, project: 'demo' });
    const diskTask = await api.ticket.create({ title: 'Build snapshot worktree', type: 'task', parent: story.key, project: 'demo' });
    const queuedTask = await api.ticket.create({ title: 'Verify checksum', type: 'task', parent: story.key, project: 'demo' });
    const waitingDetail = { availableBytes: Math.round(3.2 * gib), requiredBytes: 6 * gib };
    const tickets = (await api.ticket.summaries({})).map(ticket =>
      ticket.key === diskTask.key ? { ...ticket, waitingReason: 'disk_space' as const, waitingDetail } : ticket,
    );
    cache.setDefaultOptions({ queries: { staleTime: Infinity } });
    cache.setQueryData(['workspace', generation, 'tickets'], tickets);
    await mount();
    await wait(() => expect(row(story.title)).toBeTruthy());

    vi.useFakeTimers();
    await React.act(() => ring(story.title).focus());
    await React.act(async () => { await vi.advanceTimersByTimeAsync(200); });
    const card = () => document.querySelector('[data-slot="hover-card-content"][data-open]')!;
    const diskItem = [...card().querySelectorAll('button')].find(item => item.textContent?.includes(diskTask.key))!;
    expect(diskItem).toBeTruthy();
    const icon = diskItem.querySelector('[role="img"]')!;
    expect(icon.getAttribute('aria-label')).toBe('磁盘不足');
    expect(icon.querySelector('svg')?.getAttribute('class')?.split(' ')).toEqual(
      expect.arrayContaining(['lucide-triangle-alert', 'text-warning']),
    );
    expect(diskItem.textContent).toContain('磁盘不足');
    expect(diskItem.textContent).toContain('剩余 3.2 GB / 需 6.0 GB');

    const queuedItem = [...card().querySelectorAll('button')].find(item => item.textContent?.includes(queuedTask.key))!;
    expect(queuedItem.textContent).toContain('排队中');
    expect(queuedItem.textContent).not.toContain('磁盘不足');

    // Hovering the icon inside the preview also shows the space comparison tooltip.
    await React.act(async () => {
      for (const type of ['pointerover', 'mouseenter', 'mousemove']) {
        icon.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse' }));
      }
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toBe('磁盘不足 · 剩余 3.2 GB / 需 6.0 GB');

    // Epic progress ring preview also surfaces the disk-waiting child task.
    await React.act(() => ring(epic.title).focus());
    await React.act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(card().textContent).toContain(diskTask.key);
    expect(card().textContent).toContain('磁盘不足');
    expect(card().textContent).toContain('剩余 3.2 GB / 需 6.0 GB');
    vi.useRealTimers();
  });
});
