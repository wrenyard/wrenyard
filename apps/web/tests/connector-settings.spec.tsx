// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Connector management in the Bot settings: add, edit, enable and remove a connection without ever showing a credential.
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BOT_PERMISSIONS, type ConnectorRecord, type ConnectorSaveParams } from '@wrenyard/protocol/agent';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmHost } from '../src/renderer/components/confirm-host';
import { BotSettings } from '../src/renderer/pages/settings/components/BotSettings';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('@/renderer/lib/desktop', () => ({
  agentRequest: request,
  shell: { project: { catalog: vi.fn() } },
}));

const helper = { id: 'helper', name: '需求助手', location: 'workspace', enabled: true, primary: true };
const demoBot = { id: 'demo-bot', name: '#demo', location: 'workspace', enabled: true, primary: false };
const alice = { id: '1001', displayName: 'Alice' };

let root: ReturnType<typeof createRoot>;
let cache: QueryClient;
/** What the daemon answers for `connector.list`; the mocks below keep it in step with every mutation. */
let connectors: ConnectorRecord[];
const calls: { method: string; params: unknown }[] = [];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  notifyManager.setScheduler(queueMicrotask);
  root = createRoot(document.body);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  connectors = [];
  calls.length = 0;
});

afterEach(async () => {
  await act(() => root.unmount());
  notifyManager.setScheduler(defaultScheduler);
  cache.clear();
  request.mockReset();
  vi.unstubAllGlobals();
});

/** The daemon as far as this page cares: the Bot list, the connector list, and every change applied to it. */
function daemon(bots: unknown[]) {
  request.mockImplementation((method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === 'agent.permissions.list') return Promise.resolve({ bots });
    if (method === 'connector.list') return Promise.resolve({ connectors });
    if (method === 'agent.get') return Promise.resolve({ bot: helper, config: '{}', identity: '' });
    if (method === 'agent.memory.list') return Promise.resolve({ files: [] });
    const id = params.id as string | undefined;
    const current = connectors.find(connector => connector.id === id);
    if (method === 'connector.save') {
      const { credentials: _credentials, ...fields } = params as ConnectorSaveParams;
      const saved = { ...current, ...fields, id: id ?? 'telegram-new', credentialsConfigured: { token: true }, status: 'connecting' } as ConnectorRecord;
      connectors = current ? connectors.map(connector => (connector.id === saved.id ? saved : connector)) : [...connectors, saved];
      return Promise.resolve({ connector: saved });
    }
    if (method === 'connector.setEnabled') {
      const toggled = { ...current!, enabled: params.enabled as boolean, status: params.enabled ? 'connecting' : 'disconnected' } as ConnectorRecord;
      connectors = connectors.map(connector => (connector.id === toggled.id ? toggled : connector));
      return Promise.resolve({ connector: toggled });
    }
    if (method === 'connector.delete') {
      connectors = connectors.filter(connector => connector.id !== id);
      return Promise.resolve({ deleted: true });
    }
    throw new Error(`Unexpected method ${method}`);
  });
}

const apply = (action: () => void) => act(async () => {
  action();
  await new Promise(resolve => setTimeout(resolve, 0));
});
const settle = (check: () => void) => vi.waitFor(async () => {
  await apply(() => {});
  check();
});
const section = () => document.querySelector<HTMLElement>('[data-section="external-connectors"]')!;
const row = (id: string) => section().querySelector<HTMLElement>(`[data-connector-id="${id}"]`)!;
function button(scope: ParentNode, text: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll('button')].find(candidate => candidate.textContent === text);
  if (!found) throw new Error(`no button "${text}"`);
  return found;
}
function type(input: HTMLInputElement | HTMLSelectElement, value: string) {
  Object.getOwnPropertyDescriptor(input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
}

/** The add form holds the core items only: no access tier and no visible projects. */
function expectCoreFormOnly() {
  const form = section().querySelector('form')!;
  expect([...form.querySelectorAll<HTMLSelectElement>('select')].map(select => select.getAttribute('aria-label'))).toEqual(['平台']);
  for (const retired of ['授权档位', '可见项目', '继承全部能力', '允许排单子', '仅聊需求']) expect(form.textContent).not.toContain(retired);
  expect([...form.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map(input => [input.checked, input.closest('label')!.textContent]))
    .toEqual([[true, '启用这个连接']]);
  return form;
}

it('ST-5: a project channel gets the same form as any Bot, an empty allowlist saves at once, and no token ever reaches the page', async () => {
  const STORED_TOKEN = '7000000000:AAE-stored-token-never-render';
  const NEW_TOKEN = '7000000000:AAE-new-token-never-render';
  connectors = [{
    id: 'telegram-demo', platform: 'telegram', botId: 'demo-bot', members: [alice],
    enabled: true, credentialsConfigured: { token: true }, status: 'connected', account: '@demo_bot',
    // A credential value riding along with the list must never reach the page.
    credentials: { token: STORED_TOKEN },
  }];
  daemon([
    { bot: helper, permissions: ['ticket'] },
    { bot: demoBot, project: 'demo', permissions: BOT_PERMISSIONS },
  ]);
  await apply(() => root.render(<QueryClientProvider client={cache}><BotSettings focusBotId="demo-bot" /></QueryClientProvider>));

  await settle(() => {
    expect(row('telegram-demo').textContent).toContain('已连接 · @demo_bot');
    expect(row('telegram-demo').textContent).toContain('凭据：Bot Token 已配置');
    expect(row('telegram-demo').textContent).toContain('成员：Alice (1001)');
  });
  for (const retired of ['授权档位', '可见项目', '继承全部能力']) expect(section().textContent).not.toContain(retired);

  await apply(() => button(section(), '添加外部连接').click());
  const form = expectCoreFormOnly();
  const token = () => form.querySelector<HTMLInputElement>('input[aria-label="Bot Token"]')!;
  expect(token().type).toBe('password');
  expect(token().placeholder).toBe('必填');
  expect(form.textContent).toContain('成员名单（可选）');
  expect(form.querySelector<HTMLInputElement>('input[aria-label="成员 1 的 ID"]')).toBeNull();
  expect(form.textContent).not.toContain('已配置');

  // The allowlist stays empty: the form saves as it is.
  await apply(() => type(token(), NEW_TOKEN));
  // A password box shows dots: neither the stored nor the typed token is in any visible text.
  expect(document.body.textContent).not.toContain(STORED_TOKEN);
  expect(document.body.textContent).not.toContain(NEW_TOKEN);

  await apply(() => button(form, '保存').click());
  await settle(() => expect(section().querySelector('form')).toBeNull());
  expect(calls.filter(call => call.method === 'connector.save')).toEqual([{
    method: 'connector.save',
    params: { platform: 'telegram', botId: 'demo-bot', members: [], enabled: true, credentials: { token: NEW_TOKEN } },
  }]);
  expect(calls.find(call => call.method === 'connector.save')!.params).not.toHaveProperty('access');
  expect(calls.find(call => call.method === 'connector.save')!.params).not.toHaveProperty('visibleProjects');
  expect([...section().querySelectorAll('[data-connector-id]')].map(item => item.getAttribute('data-connector-id'))).toEqual(['telegram-demo', 'telegram-new']);
  expect(row('telegram-new').textContent).toContain('凭据：Bot Token 已配置');
  expect(row('telegram-new').textContent).toContain('成员：不限');
  // The typed token is gone with the form, and the stored one was never shown.
  expect([...document.querySelectorAll('input')].map(input => input.value)).not.toContain(NEW_TOKEN);
  expect(document.body.textContent).not.toContain(STORED_TOKEN);
  expect(document.body.textContent).not.toContain(NEW_TOKEN);
});

it('edits an independent Bot’s connector without resending its credentials, adds a member, toggles it, and removes it after a confirmation', async () => {
  const wecom: ConnectorRecord = {
    id: 'wecom-1a2b3c4d', platform: 'wecom', botId: 'helper', members: [],
    enabled: true, credentialsConfigured: { botId: true, secret: true }, status: 'disconnected', reason: '长连接认证失败，请重新核对配置',
  };
  connectors = [wecom];
  daemon([{ bot: helper, permissions: ['ticket'] }]);
  await apply(() => root.render(
    <QueryClientProvider client={cache}><ConfirmHost /><BotSettings focusBotId="helper" /></QueryClientProvider>,
  ));
  await settle(() => {
    expect(row(wecom.id).textContent).toContain('已断开：长连接认证失败，请重新核对配置');
    expect(row(wecom.id).textContent).toContain('凭据：Bot ID 已配置、Secret 已配置');
    expect(row(wecom.id).textContent).toContain('成员：不限');
  });

  // Editing offers the platform, empty credential boxes that keep the stored values, the allowlist and the switch.
  await apply(() => button(row(wecom.id), '编辑').click());
  const form = expectCoreFormOnly();
  expect(form.querySelector<HTMLSelectElement>('select[aria-label="平台"]')!.disabled).toBe(true);
  const secrets = () => [...form.querySelectorAll<HTMLInputElement>('input[type="password"]')];
  expect(secrets().map(input => [input.getAttribute('aria-label'), input.value, input.placeholder])).toEqual([
    ['Bot ID', '', '留空保持不变'], ['Secret', '', '留空保持不变'],
  ]);
  expect(form.textContent).toContain('已配置');

  await apply(() => button(form, '添加成员').click());
  await apply(() => {
    type(form.querySelector<HTMLInputElement>('input[aria-label="成员 1 的 ID"]')!, 'alice');
    type(form.querySelector<HTMLInputElement>('input[aria-label="成员 1 的显示名"]')!, 'Alicia');
  });
  // A half-filled member row is refused in plain words, and the daemon is not asked.
  await apply(() => type(form.querySelector<HTMLInputElement>('input[aria-label="成员 1 的显示名"]')!, ''));
  await apply(() => button(form, '保存').click());
  expect(section().querySelector('form')).not.toBeNull();
  expect(section().querySelector('[role="alert"]')!.textContent).toContain('请填写每个成员的 ID 和显示名');
  expect(calls.filter(call => call.method === 'connector.save')).toEqual([]);

  await apply(() => type(form.querySelector<HTMLInputElement>('input[aria-label="成员 1 的显示名"]')!, 'Alicia'));
  await apply(() => button(form, '保存').click());
  await settle(() => expect(section().querySelector('form')).toBeNull());
  expect(calls.find(call => call.method === 'connector.save')!.params).toEqual({
    id: wecom.id, platform: 'wecom', botId: 'helper', members: [{ id: 'alice', displayName: 'Alicia' }], enabled: true,
  });
  expect(row(wecom.id).textContent).toContain('Alicia (alice)');

  // The switch and the delete button act on the same row.
  const toggle = () => row(wecom.id).querySelector<HTMLInputElement>('input[aria-label="启用 企业微信 连接"]')!;
  await apply(() => toggle().click());
  await settle(() => expect(calls.find(call => call.method === 'connector.setEnabled')?.params).toEqual({ id: wecom.id, enabled: false }));
  await apply(() => button(row(wecom.id), '删除').click());
  const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]')!;
  await settle(() => expect(dialog()).not.toBeNull());
  await apply(() => button(dialog(), '删除').click());
  await settle(() => {
    expect(calls.find(call => call.method === 'connector.delete')?.params).toEqual({ id: wecom.id });
    expect(section().textContent).toContain('还没有外部连接');
  });
});
