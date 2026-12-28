// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PiRuntimeService, RpcRouter, TicketRouterService, fixedBudget, installFakePi,
  normalizeWrenyardServiceConfig, registerTicketHandlers,
} from '../../../tests/spec/_web-daemon';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { CreateTicketButton } from '../src/renderer/pages/board/CreateTicketButton';

describe('structured ticket creation', () => {
  let dir: string;
  let element: HTMLDivElement;
  let root: Root;
  let runtime: PiRuntimeService;
  let service: TicketRouterService;
  let rpc: RpcRouter;
  let cache: QueryClient;
  const generation = 1;
  const pendingRpc = new Set<Promise<unknown>>();
  const api = createWorkspaceBridge((method, params) => {
    const request = rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>;
    const settled = request.then(() => undefined, () => undefined);
    pendingRpc.add(settled);
    void settled.then(() => pendingRpc.delete(settled));
    return request;
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'structured-ticket-ui-'));
    vi.stubEnv('WRENYARD_STATE_HOME', dir);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: dir }, models: { default: { model: 'ok/fixture', reasoningEffort: 'low' } } }, { configDir: dir });
    runtime = new PiRuntimeService({ readConfig, resolveExecutable: async () => installFakePi(dir) });
    service = new TicketRouterService(dir, readConfig, await fixedBudget(), runtime);
    rpc = new RpcRouter();
    registerTicketHandlers(rpc, service, runtime, readConfig);
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    element = document.body.appendChild(document.createElement('div'));
    root = createRoot(element);
  });

  afterEach(async () => {
    await React.act(() => root.unmount());
    element.remove();
    cache.clear();
    while (pendingRpc.size > 0) await Promise.allSettled([...pendingRpc]);
    await service.stop();
    await runtime.shutdown();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  async function open(type: 'task' | 'story' = 'task') {
    await React.act(() => root.render(<QueryClientProvider client={cache}>
      <CreateTicketButton api={api} generation={generation} defaultType={type} projects={[]} />
    </QueryClientProvider>));
    await React.act(() => element.querySelector<HTMLButtonElement>('button')!.click());
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
    return document.querySelector<HTMLElement>('[role="dialog"]')!;
  }

  function select(dialog: HTMLElement, value: string) {
    return React.act(() => {
      const field = dialog.querySelector<HTMLSelectElement>('select[aria-label="类型"]')!;
      field.value = value;
      field.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  function fill(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
    return React.act(() => {
      const prototype = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function waitForTicket(type: 'epic' | 'story' | 'task') {
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    await vi.waitFor(async () => expect(await api.ticket.list({ type: [type] })).toHaveLength(1));
    return (await api.ticket.list({ type: [type] }))[0];
  }

  it('ST-1 creates an Epic from five required fields without human_input', async () => {
    const dialog = await open();
    await select(dialog, 'epic');
    expect(dialog.querySelector('textarea[name="human_input"]')).toBeNull();
    for (const field of ['background', 'goals', 'in_scope', 'out_of_scope', 'milestones']) {
      expect(dialog.querySelector(`textarea[name="${field}"]`)).toBeTruthy();
    }
    const submit = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await fill(dialog.querySelector<HTMLInputElement>('input[name="title"]')!, '报表导出计划');
    for (const field of ['background', 'goals', 'in_scope', 'out_of_scope']) await fill(dialog.querySelector<HTMLTextAreaElement>(`textarea[name="${field}"]`)!, field);
    expect(submit.disabled).toBe(true);
    await fill(dialog.querySelector<HTMLTextAreaElement>('textarea[name="milestones"]')!, 'milestones');
    expect(submit.disabled).toBe(false);
    await React.act(() => submit.click());
    const ticket = await waitForTicket('epic');
    expect(ticket).toMatchObject({ title: '报表导出计划', epic_fields: {
      background: 'background', goals: 'goals', in_scope: 'in_scope', out_of_scope: 'out_of_scope', milestones: 'milestones',
    } });
    expect(ticket).not.toHaveProperty('human_input');
  });

  it('ST-2 creates an independent Story and rejects a Story number as its parent', async () => {
    const epic = await api.ticket.create({ title: '活跃 Epic', type: 'epic', project: 'demo' });
    const existingStory = await api.ticket.create({ title: '已有 Story', type: 'story', project: 'demo' });
    const dialog = await open();
    await select(dialog, 'story');
    await fill(dialog.querySelector<HTMLInputElement>('input[name="title"]')!, '导出报表');
    await fill(dialog.querySelector<HTMLTextAreaElement>('textarea[name="user_value"]')!, '用户可以导出报表');
    for (const field of ['given', 'when', 'then']) await fill(dialog.querySelector<HTMLTextAreaElement>(`textarea[name="${field}"]`)!, `first-${field}`);
    expect([...dialog.querySelectorAll('button')].find(button => button.textContent === '删除')?.disabled).toBe(true);
    await vi.waitFor(() => expect([...dialog.querySelectorAll('datalist option')].map(option => option.value)).toContain(epic.key));
    await React.act(() => [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '新增验收标准')!.click());
    for (const field of ['given', 'when', 'then']) await fill(dialog.querySelectorAll<HTMLTextAreaElement>(`textarea[name="${field}"]`)[1]!, `second-${field}`);
    expect(dialog.querySelectorAll('textarea[name="given"]')).toHaveLength(2);
    const submit = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await fill(dialog.querySelector<HTMLInputElement>('input[name="parent"]')!, existingStory.key);
    expect(submit.disabled).toBe(true);
    await fill(dialog.querySelector<HTMLInputElement>('input[name="parent"]')!, '');
    expect(submit.disabled).toBe(false);
    const create = vi.spyOn(api.ticket, 'create');
    await React.act(() => submit.click());
    let ticket: Awaited<ReturnType<typeof api.ticket.list>>[number] | undefined;
    await vi.waitFor(async () => {
      ticket = (await api.ticket.list({ type: ['story'] })).find(row => row.title === '导出报表');
      expect(ticket).toBeTruthy();
    });
    expect(create.mock.calls.at(-1)?.[0]).not.toHaveProperty('parent');
    expect(ticket?.parent).toBeNull();
  });

  it('ST-3 keeps execution tickets on the original human_input form', async () => {
    const dialog = await open();
    expect(dialog.querySelector('textarea[name="human_input"]')).toBeTruthy();
    expect(dialog.querySelector('input[name="title"]')).toBeNull();
    expect(dialog.querySelector('[name="epic_fields"]')).toBeNull();
    expect(dialog.querySelector('[name="story_fields"]')).toBeNull();
    await fill(dialog.querySelector<HTMLTextAreaElement>('textarea[name="human_input"]')!, '修复导出任务');
    await React.act(() => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    const ticket = await waitForTicket('task');
    expect(ticket).toMatchObject({ human_input: '修复导出任务' });
    expect(ticket).not.toHaveProperty('epic_fields');
    expect(ticket).not.toHaveProperty('story_fields');
  });
});
