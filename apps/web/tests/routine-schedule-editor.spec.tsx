// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';
import { agentKeys } from '../src/renderer/pages/agents/queries';
import { RoutinesSection } from '../src/renderer/pages/routines/RoutinesSection';

const request = vi.hoisted(() => vi.fn());
vi.mock('@/renderer/lib/desktop', () => ({ agentRequest: request }));

const workdays = ['mon', 'tue', 'wed', 'thu', 'fri'];
const routines = [
  { intervalMinutes: 30 },
  { intervalMinutes: 30, window: '09:00-18:00', days: workdays },
  { at: ['09:00', '18:30'] },
  { at: '09:00', days: ['mon', 'wed'] },
  { cron: '0 9 * * 1-5' },
  { at: ['08:00'], days: [...workdays, 'sat', 'sun'] },
].map((schedule, index) => ({ ...schedule, id: String(index).padStart(8, '0'), botId: 'helper', prompt: `Task ${index}`, state: 'active' }));

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.body);
  const client = new QueryClient();
  client.setQueryData(agentKeys.routines, { routines });
  request.mockImplementation(async (method, params) => {
    if (method === 'routine.list') return { routines };
    if (method === 'routine.create' || method === 'routine.update') return { routine: params };
    if (method === 'routine.run') return { routine: routines.find(item => item.id === params.id) };
    throw new Error(`Unexpected method ${method}`);
  });
  await act(() => root.render(<QueryClientProvider client={client}><RoutinesSection botId="helper" /></QueryClientProvider>));
  return () => {
    act(() => root.unmount());
    client.clear();
    request.mockReset();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  };
});

const input = (name: string) => document.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
const option = (value: string) => document.querySelector<HTMLInputElement>(`input[value="${value}"]`)!;
const button = (text: string, index = 0) => [...document.querySelectorAll('button')].filter(el => el.textContent === text)[index];
async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
    await vi.advanceTimersByTimeAsync(0);
  });
}

it('shows Chinese frequencies and actions for every schedule', async () => {
  const rows = [...document.querySelectorAll<HTMLTableRowElement>('tbody tr')];
  expect(rows.map(row => row.cells[1].textContent)).toEqual([
    '每 30 分钟', '工作日 09:00–18:00 每 30 分钟', '每天 09:00、18:30', '周一、周三 09:00', 'Cron 0 9 * * 1-5', '每天 08:00',
  ]);
  for (const [index, row] of rows.entries()) {
    expect([...row.querySelectorAll('button')].map(el => el.textContent)).toEqual(['编辑', '暂停', '立即运行', '删除']);
    await click(button('立即运行', index));
    expect(request).toHaveBeenCalledWith('routine.run', { id: routines[index].id });
  }
});

it('creates selected times and Cron with only the chosen schedule and restores the original fields on edit', async () => {
  await click(button('新建例行任务'));
  await click(option('at'));
  input('at').value = '09:00';
  input('prompt').value = 'Report';
  await click(option('mon'));
  await click(option('wed'));
  await click(button('新建'));
  expect(request).toHaveBeenCalledWith('routine.create', { botId: 'helper', prompt: 'Report', at: ['09:00'], days: ['mon', 'wed'] });

  await click(button('新建例行任务'));
  await click(option('mon'));
  await click(option('cron'));
  input('cron').value = '0 9 * * 1-5';
  input('prompt').value = 'Check';
  await click(button('新建'));
  expect(request).toHaveBeenCalledWith('routine.create', { botId: 'helper', prompt: 'Check', cron: '0 9 * * 1-5' });

  await click(button('编辑', 4));
  expect(option('cron').checked).toBe(true);
  expect(input('cron').value).toBe('0 9 * * 1-5');
  await click(button('编辑', 3));
  expect(option('at').checked).toBe(true);
  expect(input('at').value).toBe('09:00');
  expect(option('mon').checked && option('wed').checked).toBe(true);
  await click(button('编辑', 0));
  expect(option('interval').checked).toBe(true);
  expect(input('intervalMinutes').value).toBe('30');
  await click(button('编辑', 1));
  expect(input('start').value).toBe('09:00');
  expect(input('end').value).toBe('18:00');
  await click(button('保存'));
  expect(request).toHaveBeenCalledWith('routine.update', {
    id: routines[1].id, prompt: 'Task 1', intervalMinutes: 30, window: '09:00-18:00', days: workdays,
  });
});

it('keeps the rejected Cron and prompt visible with the daemon reason', async () => {
  await click(button('新建例行任务'));
  await click(option('cron'));
  input('cron').value = '0 9';
  input('prompt').value = 'Report';
  request.mockRejectedValueOnce(new Error('Cron requires 5 fields'));
  await click(button('新建'));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Cron requires 5 fields');
  expect(input('cron').value).toBe('0 9');
  expect(input('prompt').value).toBe('Report');
});
