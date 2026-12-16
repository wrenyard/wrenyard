// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ExternalUpdateStatus, UpdateStatusResult } from '@wrenyard/protocol/daemon';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConnectionMenu } from '../src/renderer/app/ConnectionMenu';
import type { Workspace } from '../src/renderer/app/useWorkspace';
import { shell } from '../src/renderer/lib/desktop';

let host: HTMLDivElement;
let root: Root;
const openTicket = vi.fn();
const workspace = { enabled: true, generation: 1, router: { data: undefined, isError: false }, openTicket } as unknown as Workspace;
let cache: QueryClient;
let report: UpdateStatusResult;
const router = { active: 1, slots: [{ todo_id: 'example', ticket_key: 'TKT-5', project: 'design', started_at: '' }] };
const status = (phase: ExternalUpdateStatus['phase'], fields: Partial<ExternalUpdateStatus> = {}): UpdateStatusResult => ({ available: true, stale: false,
  status: { version: 1, phase, updatedAt: new Date().toISOString(), current: { commit: '12345678', slot: 'slot-a' }, changes: [], ...fields } });
const render = (result: UpdateStatusResult) => act(async () => {
  report = result;
  root.render(<QueryClientProvider client={cache}><ConnectionMenu workspace={workspace} rail /></QueryClientProvider>);
  await cache.invalidateQueries({ queryKey: ['update-status', 1] });
});
const trigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="节点状态"]')!;
const panel = () => document.querySelector<HTMLElement>('[data-slot="popover-content"]')!;
const summary = () => panel()?.querySelector('summary');
const show = () => act(() => trigger().click());
const expand = () => act(() => summary()!.click());

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  openTicket.mockClear();
  vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
  vi.spyOn(shell.update, 'status').mockImplementation(async () => report);
  Object.assign(workspace.router, { data: router });
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  cache.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// RSI update specification RSU_1c.
it('shows update details in the status popover and marks failure on the rail button', async () => {
  await render({ available: false });
  await show();
  expect(summary()).toBeNull();
  expect(trigger().querySelector('[data-rsi-update-dot]')).toBeNull();
  await render(status('up_to_date'));
  await vi.waitFor(() => expect(summary()?.textContent).toContain('已是最新'));
  await render(status('pending', { changes: [{ commits: ['aabbccdd'], subject: 'New commit' }] }));
  await vi.waitFor(() => expect(summary()?.textContent).toContain('有 1 项待上线'));
  await render(status('draining', { target: { commit: 'aabbccdd', branch: 'preview' } }));
  await vi.waitFor(() => expect(summary()?.querySelector('[data-live]')).not.toBeNull());
  expect(trigger().querySelector('[data-rsi-update-dot]')).toBeNull();
  await expand();
  expect(summary()?.parentElement?.hasAttribute('open')).toBe(true);
  await act(() => summary()?.focus());
  expect(panel()).toBeTruthy();
  expect(panel().querySelectorAll('ol li')).toHaveLength(4);
  expect(panel().querySelectorAll('ol li')[2]?.getAttribute('aria-current')).toBe('step');
  expect(panel().textContent).toContain('还有 1 个任务在跑（TKT-5）');
  expect(panel().textContent).toContain('preview · aabbccdd');
  await render(status('switching'));
  await vi.waitFor(() => expect(panel().querySelectorAll('ol li')[3]?.getAttribute('aria-current')).toBe('step'));
  await render(status('failed', { error: { stage: 'build', summary: '构建检查失败', at: new Date().toISOString() } }));
  await vi.waitFor(() => expect(trigger().querySelector('[data-rsi-update-dot]')?.classList).toContain('bg-destructive'));
  expect(trigger().getAttribute('aria-description')).toContain('更新失败');
  expect(trigger()?.querySelector('[data-rsi-update-dot]')?.hasAttribute('data-live')).toBe(false);
  expect(panel().querySelectorAll('ol li')[1]?.getAttribute('aria-current')).toBe('step');
  expect(panel().querySelector('[title="构建检查失败"]')?.textContent).toBe('构建检查失败');
});

// RSI update specification RSU_1d.
it('links tickets, renders commit subjects as text and expands changes beyond eight', async () => {
  const changes = Array.from({ length: 10 }, (_, index) => ({ commits: [`commit-${index}`], subject: `Change ${index}`,
    ...(index === 0 && { ticketKey: 'TKT-6', ticketTitle: '整理导出格式' }) }));
  await render(status('draining', { changes }));
  await show();
  await vi.waitFor(() => expect(summary()).not.toBeNull());
  await expand();
  const list = panel().querySelector('ul')!;
  const link = list.querySelector('button')!;
  expect(link).toBeTruthy();
  expect(link.textContent).toContain('TKT-6');
  expect(link.textContent).toContain('整理导出格式');
  expect(list.children[1]?.textContent).toBe('Change 1');
  expect(list.children[1]?.querySelector('button, a')).toBeNull();
  expect(list.children).toHaveLength(8);
  const more = [...panel().querySelectorAll('button')].find(button => button.textContent === '另外 2 项')!;
  await act(() => more.click());
  expect(list.children).toHaveLength(10);
  await act(() => link.click());
  expect(openTicket).toHaveBeenCalledExactlyOnceWith('TKT-6');
  expect(panel()).toBeNull();
});
