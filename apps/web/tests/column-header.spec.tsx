// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { PageHeader, PageTitle } from '../src/renderer/components/page';
import { ColumnPageProvider } from '../src/renderer/lib/column-header';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { shell } from '../src/renderer/lib/desktop';
import { CreateTicketButton } from '../src/renderer/pages/board/CreateTicketButton';
import { WorkQueue } from '../src/renderer/pages/board/WorkQueue';
import { TicketFilters, useTicketFilters } from '../src/renderer/pages/board/TicketFilters';
import { groupWork, type BoardTicket } from '../src/renderer/pages/board/model';
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite';

const task: BoardTicket = {
  key: 'TKT-1', type: 'story', title: 'Export CSV', status: 'todo', priority: 'medium', project: null,
  acceptance: null, meta: null, labels: [], assignee: null, parent: null, blocks: [], blocked_by: [],
  blocked_reason: null, resolution: null, spec_paths: [], comment_count: 0, updated_at: '2026-01-01T00:00:00Z',
  spec_summary: { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 },
};

vi.mock('../src/renderer/lib/desktop', async importOriginal => ({
  ...await importOriginal<typeof import('../src/renderer/lib/desktop')>(),
  shell: { platform: 'darwin' },
  useShellPage: () => 'projects',
  onCommandAction: vi.fn(),
  onNotificationShow: vi.fn(),
  onViewChanged: vi.fn(),
  onWindowStateChanged: vi.fn(),
  onAppearanceChanged: vi.fn(),
}));

function ProjectTools() {
  const filters = useTicketFilters([task]);
  return <TicketFilters filters={filters} count={filters.matches.length} action={
    <CreateTicketButton api={shell} generation={1} defaultType="story" projects={[]} />
  }>{null}</TicketFilters>;
}

// Regression: the compact work queue used to group both actions at the left edge.
it('aligns the compact work and project filters on the left and borderless creation on the right', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await React.act(() => root.render(<LayoutProvider value="compact">
      <ColumnPageProvider page="work">
        <WorkQueue tickets={[]} work={groupWork([])} generation={1} onCollapse={() => {}} />
      </ColumnPageProvider>
      <ColumnPageProvider page="projects">
        <PageHeader tools><PageTitle>项目</PageTitle></PageHeader>
        <ProjectTools />
      </ColumnPageProvider>
    </LayoutProvider>));
    const toolbars = host.querySelectorAll('[data-column-tools]');
    expect(toolbars).toHaveLength(2);
    for (const tools of toolbars) {
      expect([...tools.parentElement!.classList]).toEqual(expect.arrayContaining(['pl-1.5', 'pr-4']));
      const row = tools.firstElementChild!;
      expect([...row.classList]).toEqual(expect.arrayContaining(['flex', 'items-center', 'justify-between', 'gap-2']));
      const [filter, create] = row.children;
      expect(row.children).toHaveLength(2);
      expect(filter.getAttribute('aria-label')).toBe('筛选单据');
      expect(filter.querySelector('svg')?.getAttribute('width')).toBe('19');
      expect(create.textContent).toBe('新建单据');
      expect(create.getAttribute('data-variant')).toBe('ghost');
      expect(create.classList).toContain('border-0');
      expect(create.querySelector('svg')).not.toBeNull();
      for (const button of [filter, create]) expect(button.classList).toContain('min-h-11');
    }
  } finally {
    await React.act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

// Source: 2026-12-03-wrenyard-v2-web-app-single-surface-and-feature-hierarchy.md (WAS_4b).
defineSpecSuite({ name: 'Column header select spacing', features: [feature('Column filters', [
  rule('symmetric-insets', 'Align the chevron and selected label with opposite edges', [
    example('WAS_4b', 'Project and sync state filters reserve a gap before the custom chevron'),
  ]),
])] }, {
  async verify_WAS_4b() {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    try {
      await React.act(() => root.render(<>
        <ColumnPageProvider page="projects">
          <PageHeader tools><PageTitle>项目</PageTitle></PageHeader>
          <ProjectTools />
        </ColumnPageProvider>
      </>));
      for (const label of ['项目', '同步状态']) {
        const select = host.querySelector(`[data-column-header] select[aria-label="${label}"]`)!;
        expect(select.classList).toContain('appearance-none');
        expect(select.classList).toContain('ps-2');
        expect(select.classList).toContain('pe-7');
        expect(select.classList).toContain('truncate');
        const overlay = select.nextElementSibling!;
        expect(overlay.getAttribute('aria-hidden')).toBe('true');
        expect(overlay.classList).toContain('pointer-events-none');
        expect(overlay.classList).toContain('pe-2');
        expect(overlay.querySelector('svg')!.classList).toContain('size-[13px]');
      }
    } finally {
      await React.act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  },
});

// Source: title bar layout redesign (TLR_5, TLR_6).
it('groups actions by main column width and keeps filters usable from the overflow popover', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  // This DOM environment does not lay out CSS. Supply the observed widths at
  // the browser boundary and exercise the rendered controls on each resize.
  let onResize = () => {};
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly callback: () => void) {}
    observe(element: Element) {
      if (element.hasAttribute('data-column-header')) onResize = this.callback;
    }
    unobserve() {}
    disconnect() {}
  });
  try {
    await React.act(() => root.render(<>
      <ColumnPageProvider page="projects">
        <PageHeader tools><PageTitle>项目</PageTitle></PageHeader>
        <ProjectTools />
      </ColumnPageProvider>
    </>));
    const main = host.querySelector('[data-column-header]')!;
    expect(main.classList).toContain('@container/column-header');
    expect(main.querySelector('h1')?.textContent).toBe('项目');
    const tools = main.querySelector('[data-column-tools]')!;
    expect(tools.classList).toContain('min-w-0');
    expect(tools.classList).toContain('flex-1');
    const inlineSearch = () => tools.querySelector<HTMLInputElement>('input[aria-label="搜索单据"]');
    const inlineSync = tools.querySelector<HTMLSelectElement>('select[aria-label="同步状态"]')!;
    const filterGroup = inlineSync.closest('.shrink-0')!;
    const count = tools.querySelector('span.tabular-nums')!;
    expect(count).toBe(count.parentElement!.lastElementChild);

    let mainWidth = 0;
    let pageWidth = 0;
    vi.spyOn(main, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, mainWidth, 48));
    vi.spyOn(tools.firstElementChild!, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, pageWidth, 28));
    vi.spyOn(filterGroup, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 240, 28));
    vi.spyOn(count, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 54, 16));
    async function resize(width: number, pageSpace = width - 100) {
      mainWidth = width;
      pageWidth = pageSpace;
      await React.act(onResize);
    }
    const trigger = () => tools.querySelector<HTMLButtonElement>('button[aria-label="筛选单据"]');
    const popup = () => document.querySelector('[role="dialog"][aria-label="筛选单据"]')!;
    const popupSearch = () => popup().querySelector<HTMLInputElement>('input[aria-label="搜索单据"]');
    const popupSync = () => popup().querySelector<HTMLSelectElement>('select[aria-label="同步状态"]');

    await resize(760);
    expect(trigger()).toBeNull();
    expect(count.getAttribute('aria-hidden')).toBe('false');
    const openFilters = () => React.act(async () => { trigger()!.click(); });
    await resize(759);
    await openFilters();
    expect(count.getAttribute('aria-hidden')).toBe('true');
    expect(popup().textContent).toBe('1 张单据');
    expect(inlineSearch()).not.toBeNull();
    expect(filterGroup.hasAttribute('inert')).toBe(false);

    await resize(560);
    expect(popupSync()).toBeNull();
    await resize(559);
    expect(filterGroup.hasAttribute('inert')).toBe(true);
    expect(popup().querySelector('select[aria-label="项目"]')).not.toBeNull();
    await React.act(() => {
      popupSync()!.value = 'syncing';
      popupSync()!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(trigger()!.classList).toContain('bg-secondary-container');
    expect(popup().querySelector('.tabular-nums')?.textContent).toBe('0 张单据');
    await resize(560);
    expect(popupSync()).toBeNull();
    expect(inlineSync.value).toBe('syncing');
    await React.act(() => {
      inlineSync.value = 'all';
      inlineSync.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(trigger()!.classList).not.toContain('bg-secondary-container');
    expect(popup().textContent).toBe('1 张单据');

    await resize(400);
    expect(inlineSearch()).not.toBeNull();
    expect(popupSearch()).toBeNull();
    await resize(399);
    const actions = tools.querySelectorAll('button[aria-label="筛选单据"], button[aria-label="新建单据"]');
    expect(Array.from(actions, button => button.getAttribute('aria-label'))).toEqual(['筛选单据', '新建单据']);
    expect(inlineSearch()).toBeNull();
    expect(popupSync()!.value).toBe('all');
    await React.act(() => {
      const search = popupSearch()!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'missing');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(trigger()!.classList).toContain('bg-secondary-container');
    await resize(400);
    expect(popupSearch()).toBeNull();
    expect(inlineSearch()!.value).toBe('missing');
    await React.act(async () => { tools.querySelector<HTMLButtonElement>('button[aria-label="清除搜索"]')!.click(); });
    expect(inlineSearch()!.value).toBe('');

    await resize(800, 475);
    expect(trigger()).not.toBeNull();
    await openFilters();
    expect(popup().textContent).toBe('1 张单据');
    await resize(800, 430);
    expect(popupSync()).not.toBeNull();
    expect(inlineSearch()).not.toBeNull();
    await resize(800, 90);
    expect(inlineSearch()).toBeNull();
    expect(popupSearch()).not.toBeNull();
    await resize(800);
    expect(trigger()).toBeNull();
    expect(document.querySelector('[role="dialog"][aria-label="筛选单据"]')).toBeNull();
  } finally {
    await React.act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

// Source: column header search input size stability regression (2026-12-12).
it('keeps the column header search box at a fixed size across idle and focused states with an inset focus highlight', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await React.act(() => root.render(<>
      <ColumnPageProvider page="projects">
        <PageHeader tools><PageTitle>项目</PageTitle></PageHeader>
        <ProjectTools />
      </ColumnPageProvider>
    </>));

    const input = host.querySelector<HTMLInputElement>('[data-column-header] input[aria-label="搜索单据"]')!;
    const wrapper = input.parentElement!;

    const idleWrapperClasses = [...wrapper.classList];
    const idleInputClasses = [...input.classList];

    expect(wrapper.classList).toContain('w-40');
    expect(wrapper.classList).toContain('@min-[760px]/column-header:w-44');
    expect(idleWrapperClasses.some(name => /(?:^|:)focus(?:-within)?:(?:w|h|min-w|max-w|min-h|max-h)-/.test(name))).toBe(false);

    expect(input.classList).toContain('h-7');
    expect(input.classList).toContain('w-full');
    expect(input.classList).toContain('focus:ring-1');
    expect(input.classList).toContain('focus:ring-inset');
    expect(input.classList).toContain('focus:ring-ring');
    expect(input.classList).not.toContain('focus:ring-2');
    expect(idleInputClasses.some(name => /(?:^|:)focus(?:-within)?:(?:w|h|min-w|max-w|min-h|max-h)-/.test(name))).toBe(false);

    await React.act(() => { input.focus(); });
    expect(document.activeElement).toBe(input);
    expect([...wrapper.classList]).toEqual(idleWrapperClasses);
    expect([...input.classList]).toEqual(idleInputClasses);

    await React.act(() => { input.blur(); });
    expect([...wrapper.classList]).toEqual(idleWrapperClasses);
    expect([...input.classList]).toEqual(idleInputClasses);
  } finally {
    await React.act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
