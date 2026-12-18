// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { getSidePanelState, restoreDetail } from '../src/renderer/lib/side-panel';
import { TicketBreadcrumb } from '../src/renderer/pages/tickets/TicketWorkbench';
import { createWorkspaceBridge } from '../src/workspace-bridge';

let host: HTMLDivElement;
let root: Root;
let cache: QueryClient;
const card = () => document.querySelector('[data-slot="hover-card-content"][data-open]');
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  notifyManager.setScheduler(queueMicrotask);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  cache = new QueryClient();
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  cache.clear();
  restoreDetail();
  notifyManager.setScheduler(defaultScheduler);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function render(layout: 'regular' | 'compact' = 'regular') {
  const ancestors = [
    { key: 'DEM-1', type: 'epic', title: 'Reports', status: 'in_progress', progress: { completed: 1, total: 2 },
      human_input: 'Export reports', description: 'More detail' },
    { key: 'DEM-2', type: 'story', title: 'Downloads', status: 'done', progress: { completed: 1, total: 1 },
      human_input: ' ', description: '## Files\n- [x] **Download** [report](/export) as `report_id.csv`' },
    { key: 'DEM-3', type: 'task', title: 'Format CSV', status: 'todo', description: '' },
  ];
  cache.setQueryData(['workspace', 1, 'ticket', 'DEM-4'], { key: 'DEM-4', ancestors: ancestors.map(ticket => ticket.key) });
  const invoke = vi.fn(async (_method: string, { key }: { key: string }) => ancestors.find(ticket => ticket.key === key));
  const api = createWorkspaceBridge(invoke as never);
  await act(() => root.render(<QueryClientProvider client={cache}><LayoutProvider value={layout}>
    <TicketBreadcrumb api={api} generation={1} ticketKey="DEM-4" />
  </LayoutProvider></QueryClientProvider>));
  return { invoke, buttons: [...host.querySelectorAll<HTMLButtonElement>('[data-property="parent"]')] };
}

function enter(button: HTMLButtonElement, pointerType = 'mouse') {
  return act(() => {
    button.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType }));
    button.dispatchEvent(new MouseEvent('mouseenter'));
  });
}

it('loads only the hovered ancestor after a delay and reopens it immediately from the detail cache', async () => {
  const { invoke, buttons: [epic, story] } = await render();
  expect(epic.getAttribute('aria-label')).toBe('打开父单 DEM-1');
  expect(epic.hasAttribute('title')).toBe(false);
  await enter(story);
  await act(() => { story.dispatchEvent(new MouseEvent('mouseleave')); });
  await enter(epic);
  await advance(199);
  expect(invoke).not.toHaveBeenCalled();
  expect(card()).toBeNull();
  await advance(1);
  expect(invoke).toHaveBeenCalledWith('ticket.get', { key: 'DEM-1' }, expect.anything());
  expect(card()?.textContent).toContain('EpicDEM-1进行中1/2');
  expect(card()?.querySelector('.line-clamp-2')?.textContent).toBe('Reports');
  expect(card()?.querySelector('.line-clamp-3')?.textContent).toBe('Export reports');
  await act(() => { epic.dispatchEvent(new MouseEvent('mouseleave', { relatedTarget: document.body })); });
  await advance(0);
  expect(card()).toBeNull();
  await enter(epic);
  expect(card()?.textContent).toContain('Export reports');
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('previews keyboard focus with plain Markdown text and omits an empty description', async () => {
  const { buttons: [, story, task] } = await render();
  await act(() => story.focus());
  await advance(200);
  expect(card()?.textContent).toContain('StoryDEM-2已完成1/1');
  expect(card()?.querySelector('p')?.textContent).toBe('Files Download report as report_id.csv');
  await act(() => task.focus());
  await advance(200);
  expect(card()?.textContent).toContain('TaskDEM-3待处理');
  expect(card()?.querySelector('p')).toBeNull();
});

it.each(['regular', 'compact'] as const)('opens a tapped ancestor directly without a touch preview in %s layout', async layout => {
  const { invoke, buttons } = await render(layout);
  const task = buttons.at(-1)!;
  await enter(task, 'touch');
  await advance(300);
  expect(card()).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
  await act(() => task.click());
  expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: 'DEM-3' });
});
