// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import { PageHeader, PageTitle } from '../src/renderer/components/page';
import { ColumnPageProvider } from '../src/renderer/lib/column-header';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { BoardPage } from '../src/renderer/pages/board/BoardPage';
import { WorkQueue } from '../src/renderer/pages/board/WorkQueue';
import { groupWork } from '../src/renderer/pages/board/model';

it.each([['work', 'task'], ['projects', 'story']] as const)('opens the %s creation dialog from a floating plus on compact screens', async (page, type) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const cache = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  cache.setQueryData(['workspace', 1, 'intent-tree', { includeArchived: false }], { roots: [], bugs: [] });
  cache.setQueryData(['workspace', 1, 'delivery-projects'], []);
  cache.setQueryData(['workspace', 1, 'project-catalog'], []);
  try {
    await React.act(() => root.render(<QueryClientProvider client={cache}><LayoutProvider value="compact">
      <ColumnPageProvider page={page}>
        {page === 'work' ? <WorkQueue tickets={[]} work={groupWork([])} generation={1} /> : <>
          <PageHeader tools><PageTitle>项目</PageTitle></PageHeader>
          <BoardPage tickets={[]} generation={1} />
        </>}
      </ColumnPageProvider>
    </LayoutProvider></QueryClientProvider>));
    expect(host.querySelector('[aria-label="筛选单据"], input[type="search"], select')).toBeNull();
    const buttons = host.querySelectorAll<HTMLButtonElement>('button[aria-label="新建单据"]');
    expect(buttons).toHaveLength(1);
    const create = buttons[0];
    expect(create.closest('header, [data-column-tools]')).toBeNull();
    expect([...create.classList]).toEqual(expect.arrayContaining(['fixed', 'rounded-full', 'size-13']));
    expect(create.className).toContain('bottom-[calc(var(--mobile-tabbar-height)+var(--safe-bottom)+1rem)]');
    expect(create.querySelector('svg')).not.toBeNull();
    await React.act(() => create.click());
    expect(document.querySelector<HTMLSelectElement>('[role="dialog"] select')?.value).toBe(type);
  } finally {
    await React.act(() => root.unmount());
    cache.clear();
    host.remove();
    vi.unstubAllGlobals();
  }
});
