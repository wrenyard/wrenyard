// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { BOT_PERMISSIONS } from '@wrenyard/protocol/agent';
import type { AgentPermissionUpdateResult } from '@wrenyard/protocol/agent';
import { BotSettings } from '../src/renderer/pages/settings/components/BotSettings';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('@/renderer/lib/desktop', () => ({ agentRequest: request, shell: { project: {
  catalog: async () => ['reports/export', 'formats', 'reports'].map(name => ({ name })),
} } }));

it('lists both Bot groups, saves a project permission immediately and rolls back a rejected change', async ({ onTestFinished }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.body);
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const helper = { id: 'helper', name: '需求助手', location: 'workspace', enabled: true, primary: true };
  const project = { id: 'reports-bot', name: '#reports', location: 'workspace', enabled: true, primary: false };
  let acceptSave!: (result: AgentPermissionUpdateResult) => void;
  let refuseSave!: (error: Error) => void;
  const saved = new Promise<AgentPermissionUpdateResult>(resolve => { acceptSave = resolve; });
  const rejected = new Promise<AgentPermissionUpdateResult>((_, reject) => { refuseSave = reject; });
  const update = vi.fn().mockResolvedValue({ permissions: ['message'] });
  request.mockImplementation((method, params) => {
    if (method === 'agent.permissions.list') return Promise.resolve({ bots: [
      { bot: helper, projects: '*', permissions: ['message'] },
      { bot: project, project: 'reports', projects: ['reports'], permissions: BOT_PERMISSIONS },
    ] });
    if (method === 'agent.get') return Promise.resolve({ bot: helper, config: '{}', identity: '' });
    if (method === 'agent.memory.list') return Promise.resolve({ files: [] });
    if (method === 'agent.permissions.update') return update(params);
    throw new Error(`Unexpected method ${method}`);
  });
  onTestFinished(async () => {
    await act(() => root.unmount());
    cache.clear();
    request.mockReset();
    vi.unstubAllGlobals();
  });

  const render = () => root.render(<QueryClientProvider client={cache}><BotSettings /></QueryClientProvider>);
  const apply = (action: () => void) => act(async () => {
    action();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  const settle = (check: () => void) => vi.waitFor(async () => {
    await apply(() => {});
    check();
  });
  await apply(render);
  const select = () => document.querySelector<HTMLButtonElement>('button[aria-label="选择机器人"]')!;
  await settle(() => expect(select()?.textContent).toContain('需求助手'));
  const radio = (label: string) => [...document.querySelectorAll<HTMLInputElement>('input[type=radio]')].find(el => el.parentElement?.textContent === label)!;
  const checkbox = (id: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${id}"]`)!;
  const switches = () => [...document.querySelectorAll<HTMLElement>('[role=switch]')];
  const card = radio('全部项目').closest('[data-slot=card]')!;
  expect(card.textContent).toContain('项目范围');
  expect(card.textContent).not.toMatch(/单据管理|记忆|例程|文档工具/);
  expect(switches().map(el => document.getElementById(el.getAttribute('aria-labelledby')!)?.textContent)).toEqual(['后台代理', '跨频道/跨 Bot 发消息']);
  expect(radio('全部项目').checked).toBe(true);
  expect(checkbox('reports')).toBeNull();
  await apply(() => radio('指定项目').click());
  await settle(() => expect(checkbox('reports')?.closest('fieldset')?.disabled).toBe(false));
  expect(update).toHaveBeenLastCalledWith({ id: 'helper', projects: [] });
  await apply(() => checkbox('reports').click());
  await settle(() => expect(checkbox('reports/export').disabled).toBe(true));
  expect(update).toHaveBeenLastCalledWith({ id: 'helper', projects: ['reports'] });
  expect(checkbox('reports/export').checked).toBe(true);
  expect(checkbox('reports/export').parentElement?.textContent).toContain('已覆盖');
  expect(checkbox('formats').checked).toBe(false);
  await apply(() => select().click());
  const option = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(el => el.textContent === '#reports');
  await settle(() => expect(option()).toBeDefined());
  expect([...document.querySelectorAll('[data-slot="select-label"]')].map(label => label.textContent)).toEqual(['独立 Bot', '项目频道']);
  await apply(() => option()!.click());
  await settle(() => expect(select().querySelector('[data-slot="select-value"]')?.textContent).toBe('#reports'));

  const [agent, message] = switches();
  update.mockReturnValueOnce(saved).mockReturnValueOnce(rejected);
  await apply(() => agent.click());
  expect(update).toHaveBeenLastCalledWith({ id: 'reports-bot', permission: 'agent', enabled: false });
  await apply(() => acceptSave({ permissions: ['message'] }));
  expect(update).toHaveBeenCalledTimes(3);
  await settle(() => expect(switches()[0].hasAttribute('data-disabled')).toBe(false));
  expect(agent.getAttribute('aria-checked')).toBe('false');
  await apply(() => message.click());
  expect(update).toHaveBeenLastCalledWith({ id: 'reports-bot', permission: 'message', enabled: false });
  await settle(() => expect(message.getAttribute('aria-checked')).toBe('false'));
  await apply(() => refuseSave(new Error('配置文件不可写')));
  await settle(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('配置文件不可写'));
  expect(message.getAttribute('aria-checked')).toBe('true');
  update.mockRejectedValueOnce(new Error('无法保存范围'));
  await apply(() => radio('全部项目').click());
  expect(update).toHaveBeenLastCalledWith({ id: 'reports-bot', projects: '*' });
  await settle(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('无法保存范围'));
  expect(checkbox('reports').checked).toBe(true);
});
