// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PiRuntimeService,
  RpcRouter,
  TicketRouterService,
  fixedBudget,
  normalizeWrenyardServiceConfig,
  registerTicketHandlers,
} from '../../../tests/spec/_web-daemon';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';

type Ticket = WorkspaceResult<'ticket.get'>;
const generation = 1;
let dir: string;
let rpc: RpcRouter;
let cache: QueryClient;
let host: HTMLDivElement;
let root: Root;
let stopRuntime: (() => Promise<void>) | undefined;
const api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), '.ticket-structured-detail-'));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig });
  const service = new TicketRouterService(dir, readConfig, await fixedBudget(), runtime);
  rpc = new RpcRouter();
  registerTicketHandlers(rpc, service, runtime, readConfig);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  stopRuntime = async () => {
    await service.stop();
    await runtime.shutdown();
  };
});

afterEach(async () => {
  await act(() => root.unmount());
  const cleanup = stopRuntime;
  await cleanup?.();
  stopRuntime = undefined;
  host.remove();
  cache.clear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function staticDetail(ticket: Ticket) {
  const key = ['workspace', generation, 'ticket', ticket.key];
  cache.setQueryData(key, ticket);
  return renderToStaticMarkup(<QueryClientProvider client={cache}><LayoutProvider value="regular">
    {renderPanelContent({ view: 'ticket', generation, ticketKey: ticket.key }, api, null)}
  </LayoutProvider></QueryClientProvider>);
}

async function liveDetail(ticket: Ticket) {
  cache.setQueryData(['workspace', generation, 'ticket', ticket.key], ticket);
  await act(() => root.render(<QueryClientProvider client={cache}><LayoutProvider value="regular">
    {renderPanelContent({ view: 'ticket', generation, ticketKey: ticket.key }, api, null)}
  </LayoutProvider></QueryClientProvider>));
  return host.querySelector('article')!;
}

async function setValue(element: HTMLTextAreaElement, value: string) {
  await act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function click(element: Element) {
  await act(() => element.dispatchEvent(new MouseEvent('click', { bubbles: true })));
}

describe('structured ticket detail', () => {
  it('ST-1 renders the five Epic sections in order without the original words block', async () => {
    const epic = await api.ticket.create({ title: '结构化 Epic', type: 'epic', epic_fields: {
      background: '背景正文', goals: '目标正文', in_scope: '范围正文', out_of_scope: '边界正文', milestones: '里程碑正文',
    } });
    const path = join(dir, 'tickets', `${epic.key}.json`);
    const record = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ ...record, human_input: '这段原话不应显示' }) + '\n');

    const html = staticDetail(await api.ticket.get({ key: epic.key }));
    const headings = ['背景与问题', '目标与成功指标', '包含范围', '暂不包含', '拆解里程碑'];
    for (const heading of headings) expect(html.indexOf(heading)).toBeGreaterThanOrEqual(0);
    for (let index = 1; index < headings.length; index++) expect(html.indexOf(headings[index - 1])).toBeLessThan(html.indexOf(headings[index]));
    for (const body of ['背景正文', '目标正文', '范围正文', '边界正文', '里程碑正文']) expect(html).toContain(body);
    expect(html).not.toContain('aria-label="原话"');
    expect(html).not.toContain('这段原话不应显示');
  });

  it('ST-2 renders two Story ACs with aligned Given/When/Then rows and omits empty notes', async () => {
    const story = await api.ticket.create({ title: '结构化 Story', type: 'story', story_fields: {
      user_value: '用户价值正文', acceptance_criteria: [
        { given: '前置条件一', when: '触发动作一', then: '预期结果一' },
        { given: '前置条件二', when: '触发动作二', then: '预期结果二' },
      ], notes: '',
    } });
    const html = staticDetail(await api.ticket.get({ key: story.key }));
    expect(html).toContain('用户价值描述');
    expect(html).toContain('AC 1');
    expect(html).toContain('AC 2');
    for (const [given, when, then] of [['前置条件一', '触发动作一', '预期结果一'], ['前置条件二', '触发动作二', '预期结果二']]) {
      expect(html).toContain(`<dt class="font-mono text-xs font-semibold text-muted-foreground">Given</dt>`);
      expect(html).toContain(`<dt class="font-mono text-xs font-semibold text-muted-foreground">When</dt>`);
      expect(html).toContain(`<dt class="font-mono text-xs font-semibold text-muted-foreground">Then</dt>`);
      expect(html).toContain(given);
      expect(html).toContain(when);
      expect(html).toContain(then);
    }
    expect(html).not.toContain('补充说明 / 边界');
  });

  it('ST-3 changes a Story Epic parent and sends null only when the selection changes', async () => {
    const epicA = await api.ticket.create({ title: 'Epic A', type: 'epic', project: 'demo' });
    const epicB = await api.ticket.create({ title: 'Epic B', type: 'epic', project: 'demo' });
    const archived = await api.ticket.create({ title: '已完成 Epic', type: 'epic', project: 'demo' });
    await api.ticket.transition({ key: archived.key, to: 'done' });
    const story = await api.ticket.create({ title: '可换 Epic 的 Story', type: 'story', project: 'demo', parent: epicA.key, story_fields: {
      user_value: '原用户价值', acceptance_criteria: [{ given: '已准备', when: '保存', then: '已保存' }],
    } });
    const article = await liveDetail(await api.ticket.get({ key: story.key }));
    await click(article.querySelector<HTMLButtonElement>('button[aria-label="编辑"]')!);
    const form = article.querySelector<HTMLFormElement>('form[aria-label="编辑 Story"]')!;
    const parent = form.querySelector<HTMLSelectElement>('select[aria-label="所属 Epic"]')!;
    await vi.waitFor(() => expect(parent.options.length).toBeGreaterThan(2));
    expect(parent.value).toBe(epicA.key);
    expect([...parent.options].map(option => option.textContent)).toContain('无 Epic（独立 Story）');
    expect([...parent.options].map(option => option.textContent)).toContain(`${epicB.key} Epic B`);
    expect([...parent.options].map(option => option.textContent)).not.toContain(`${archived.key} 已完成 Epic`);
    const update = vi.spyOn(api.ticket, 'update');
    await act(() => {
      parent.value = '';
      parent.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click(form.querySelector<HTMLButtonElement>('button[type="submit"]')!);
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ key: story.key, parent: null }));
    await vi.waitFor(async () => expect((await api.ticket.get({ key: story.key })).parent).toBeNull());

    update.mockClear();
    await liveDetail(await api.ticket.get({ key: story.key }));
    const edit = host.querySelector<HTMLButtonElement>('button[aria-label="编辑"]')!;
    await click(edit);
    const secondForm = host.querySelector<HTMLFormElement>('form[aria-label="编辑 Story"]')!;
    const secondParent = secondForm.querySelector<HTMLSelectElement>('select[aria-label="所属 Epic"]')!;
    await act(() => {
      secondParent.value = epicB.key;
      secondParent.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click(secondForm.querySelector<HTMLButtonElement>('button[type="submit"]')!);
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ key: story.key, parent: epicB.key }));
    await vi.waitFor(async () => expect((await api.ticket.get({ key: story.key })).parent).toBe(epicB.key));
  });

  it('ST-4 preserves a historical Story parent when editing another Story field', async () => {
    const epic = await api.ticket.create({ title: '当前活跃 Epic', type: 'epic', project: 'demo' });
    const parentStory = await api.ticket.create({ title: '历史父 Story', type: 'story', project: 'demo', parent: epic.key, story_fields: {
      user_value: '父 Story', acceptance_criteria: [{ given: '前置', when: '触发', then: '结果' }],
    } });
    const child = await api.ticket.create({ title: '历史子 Story', type: 'story', project: 'demo', parent: parentStory.key, story_fields: {
      user_value: '旧用户价值', acceptance_criteria: [{ given: '前置', when: '触发', then: '结果' }],
    } });
    const article = await liveDetail(await api.ticket.get({ key: child.key }));
    await click(article.querySelector<HTMLButtonElement>('button[aria-label="编辑"]')!);
    const form = article.querySelector<HTMLFormElement>('form[aria-label="编辑 Story"]')!;
    const parent = form.querySelector<HTMLSelectElement>('select[aria-label="所属 Epic"]')!;
    await vi.waitFor(() => expect([...parent.options].map(option => option.value)).toContain(parentStory.key));
    expect(parent.value).toBe(parentStory.key);
    await setValue(form.querySelector<HTMLTextAreaElement>('textarea[aria-label="用户价值描述"]')!, '新的用户价值');
    const update = vi.spyOn(api.ticket, 'update');
    await click(form.querySelector<HTMLButtonElement>('button[type="submit"]')!);
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls.at(-1)?.[0]).not.toHaveProperty('parent');
    const saved = await vi.waitFor(async () => {
      const current = await api.ticket.get({ key: child.key });
      expect(current.story_fields?.user_value).toBe('新的用户价值');
      return current;
    });
    expect(saved.parent).toBe(parentStory.key);
  });


  it('ST-5 renders a legacy Story description through Markdown without structured labels', async () => {
    const story = await api.ticket.create({ title: '旧 Story', type: 'story' });
    const path = join(dir, 'tickets', `${story.key}.json`);
    const record = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ ...record, description: '## 旧标题\n\n旧 Markdown 正文 **加粗**。' }) + '\n');
    const html = staticDetail(await api.ticket.get({ key: story.key }));
    expect(html).toContain('旧 Markdown 正文');
    expect(html).toContain('data-streamdown="strong">加粗</span>');
    expect(html).not.toContain('AC 1');
    expect(html).not.toContain('Given');
    expect(html).not.toContain('用户价值描述');
  });

  it('ST-6 edits a Story AC and disables saving when user value is empty', async () => {
    const story = await api.ticket.create({ title: '可编辑 Story', type: 'story', story_fields: {
      user_value: '原用户价值', acceptance_criteria: [{ given: '已准备', when: '点击保存', then: '原 Then' }],
    } });
    const article = await liveDetail(await api.ticket.get({ key: story.key }));
    await click(article.querySelector<HTMLButtonElement>('button[aria-label="编辑"]')!);
    const form = article.querySelector<HTMLFormElement>('form[aria-label="编辑 Story"]')!;
    const userValue = form.querySelector<HTMLTextAreaElement>('textarea[aria-label="用户价值描述"]')!;
    const then = form.querySelector<HTMLTextAreaElement>('textarea[aria-label="AC 1 Then"]')!;
    await setValue(userValue, '');
    expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);

    await setValue(userValue, '新的用户价值');
    await setValue(then, '新的 Then');
    const update = vi.spyOn(api.ticket, 'update');
    await click(form.querySelector<HTMLButtonElement>('button[type="submit"]')!);
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({
      key: story.key,
      story_fields: expect.objectContaining({
        acceptance_criteria: [expect.objectContaining({ then: '新的 Then' })],
      }),
    }));
  });
});
