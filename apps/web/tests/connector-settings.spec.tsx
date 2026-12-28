// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// External connector wizard UI: Level 3 list page, Level 4 editor wizard, and Settings convergence.
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  BOT_PERMISSIONS,
  type ConnectorRecord,
  type ConnectorSaveParams,
  type ConnectorTestParams,
  type ConnectorTestResult,
} from '@wrenyard/protocol/agent';
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotConnectorEditorPage } from '../src/renderer/pages/bots/BotConnectorEditorPage';
import { BotConnectorsListPage } from '../src/renderer/pages/bots/BotConnectorsListPage';
import { BotSettings } from '../src/renderer/pages/settings/components/BotSettings';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('@/renderer/lib/desktop', () => ({
  agentRequest: request,
  shell: { project: { catalog: vi.fn() } },
}));

const helper = { id: 'helper', name: '需求助手', location: 'workspace', enabled: true, primary: true };
const demoBot = { id: 'demo-bot', name: '#demo', location: 'workspace', enabled: true, primary: false };
const alice = { id: '1001', displayName: 'Alice' };

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let cache: QueryClient;
let connectors: ConnectorRecord[];
let testHandler: (params: ConnectorTestParams) => Promise<ConnectorTestResult>;
const calls: { method: string; params: unknown }[] = [];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  notifyManager.setScheduler(queueMicrotask);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  connectors = [];
  calls.length = 0;
  testHandler = async () => ({ ok: true, account: '@verified_bot' });
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  notifyManager.setScheduler(defaultScheduler);
  cache.clear();
  request.mockReset();
  vi.unstubAllGlobals();
});

function daemon(bots: unknown[] = [{ bot: helper, permissions: ['agent'] }]) {
  request.mockImplementation((method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === 'agent.permissions.list') return Promise.resolve({ bots });
    if (method === 'connector.list') return Promise.resolve({ connectors });
    if (method === 'agent.get') return Promise.resolve({ bot: helper, config: '{}', identity: '' });
    if (method === 'agent.memory.list') return Promise.resolve({ files: [] });
    if (method === 'connector.test') return testHandler(params as unknown as ConnectorTestParams);
    const id = params.id as string | undefined;
    const current = connectors.find(connector => connector.id === id);
    if (method === 'connector.save') {
      const { credentials, ...fields } = params as unknown as ConnectorSaveParams;
      const nextHints: Record<string, string> = { ...(current?.credentialsHint ?? {}) };
      const nextConfigured: Record<string, boolean> = { ...(current?.credentialsConfigured ?? {}) };
      if (credentials) {
        for (const [key, value] of Object.entries(credentials)) {
          const chars = Array.from(value.trim());
          nextConfigured[key] = true;
          nextHints[key] = chars.length >= 12 ? `••••${chars.slice(-4).join('')}` : '已配置';
        }
      }
      const saved = {
        ...current,
        ...fields,
        id: id ?? `${fields.platform}-new`,
        credentialsConfigured: Object.keys(nextConfigured).length > 0 ? nextConfigured : { token: true },
        credentialsHint: Object.keys(nextHints).length > 0 ? nextHints : { token: '已配置' },
        status: 'connecting',
      } as ConnectorRecord;
      connectors = current ? connectors.map(connector => (connector.id === saved.id ? saved : connector)) : [...connectors, saved];
      return Promise.resolve({ connector: saved });
    }
    if (method === 'connector.setEnabled') {
      const toggled = {
        ...current!,
        enabled: params.enabled as boolean,
        status: params.enabled ? 'connecting' : 'disconnected',
      } as ConnectorRecord;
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

function button(scope: ParentNode, text: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll('button')].find(candidate => candidate.textContent?.trim() === text);
  if (!found) throw new Error(`no button "${text}"`);
  return found;
}

function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function blur(input: HTMLInputElement) {
  input.focus();
  input.blur();
}

/** Minimal harness connecting Level 3 list page and Level 4 editor page. */
function BotConnectorsFlow({ botId, botName = '需求助手', onBack }: { botId: string; botName?: string; onBack?: () => void }) {
  const [route, setRoute] = useState<
    | { page: 'list' }
    | { page: 'add'; initialPlatform?: string }
    | { page: 'edit'; connector: ConnectorRecord }
  >({ page: 'list' });

  if (route.page === 'list') {
    return (
      <BotConnectorsListPage
        botId={botId}
        botName={botName}
        onBack={onBack}
        onAdd={initialPlatform => setRoute({ page: 'add', initialPlatform })}
        onEdit={connector => setRoute({ page: 'edit', connector })}
      />
    );
  }
  return (
    <BotConnectorEditorPage
      botId={botId}
      connector={route.page === 'edit' ? route.connector : undefined}
      initialPlatform={route.page === 'add' ? route.initialPlatform : undefined}
      onBack={() => setRoute({ page: 'list' })}
    />
  );
}

describe('connector-web-ui-spec: external connectors wizard pages and settings convergence', () => {
  it('ac1: renders security notice, quick-add empty state cards, brand icons, native switches, and never exposes connector.id', async () => {
    const onBack = vi.fn();
    connectors = [];
    daemon();

    await apply(() => root.render(
      <QueryClientProvider client={cache}>
        <BotConnectorsFlow botId="helper" onBack={onBack} />
      </QueryClientProvider>,
    ));

    await settle(() => {
      const page = host.querySelector('[data-page="bot-connectors-list"]')!;
      expect(page).not.toBeNull();
      expect(page.querySelector('[data-security-notice]')!.textContent).toContain('凭据仅保存在本机，不会同步到工作区');
      expect(page.querySelector('[data-empty-connectors]')).not.toBeNull();
      expect(page.querySelector('[data-quick-platform="telegram"] svg[data-platform-icon="telegram"][data-platform-size="lg"][data-platform-variant="brand"]')).not.toBeNull();
      expect(page.querySelector('[data-quick-platform="wecom"] svg[data-platform-icon="wecom"][data-platform-size="lg"][data-platform-variant="brand"]')).not.toBeNull();
    });

    // Back button in the top bar returns to the parent Bot Profile page.
    await apply(() => host.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!.click());
    expect(onBack).toHaveBeenCalledTimes(1);

    // Clicking the WeCom quick-add card opens the Level 4 editor with WeCom preselected.
    await apply(() => host.querySelector<HTMLButtonElement>('[data-quick-platform="wecom"]')!.click());
    expect(host.querySelector('[data-page="bot-connector-editor"]')).not.toBeNull();
    expect(host.querySelector('[data-platform-option="wecom"]')!.getAttribute('aria-checked')).toBe('true');

    // Return to list with bound connectors and verify card presentation & native Switch toggling.
    const STORED_TOKEN = '7000000000:AAE-stored-token-never-render';
    connectors = [
      {
        id: 'tg-secret-internal-id',
        platform: 'telegram',
        botId: 'helper',
        members: [alice],
        enabled: true,
        credentialsConfigured: { token: true },
        credentialsHint: { token: '••••nder' },
        status: 'connected',
        account: '@helper_bot',
        // Plaintext credentials riding along must never reach the rendered DOM.
        credentials: { token: STORED_TOKEN },
      } as ConnectorRecord,
    ];
    await apply(() => host.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!.click());
    await apply(() => { void cache.invalidateQueries({ queryKey: ['connectors'] }); });

    await settle(() => {
      const card = host.querySelector<HTMLElement>('[data-connector-id="tg-secret-internal-id"]')!;
      expect(card).not.toBeNull();
      expect(card.querySelector('svg[data-platform-icon="telegram"][data-platform-size="lg"][data-platform-variant="brand"]')).not.toBeNull();
      expect(card.textContent).toContain('Telegram');
      expect(card.textContent).toContain('已连接 · @helper_bot');
      expect(card.textContent).toContain('Alice (1001)');
      expect(card.textContent).toContain('已配置（••••nder）');
      // Internal connector.id and plaintext token must never be exposed in visible text.
      expect(card.textContent).not.toContain('tg-secret-internal-id');
      expect(host.textContent).not.toContain(STORED_TOKEN);
    });

    const toggleSwitch = host.querySelector<HTMLElement>('[role="switch"][aria-label="启用 Telegram 连接"]')!;
    expect(toggleSwitch.getAttribute('aria-checked')).toBe('true');
    await apply(() => toggleSwitch.click());
    await settle(() => {
      expect(calls.find(call => call.method === 'connector.setEnabled')?.params).toEqual({
        id: 'tg-secret-internal-id',
        enabled: false,
      });
      expect(host.querySelector<HTMLElement>('[role="switch"][aria-label="启用 Telegram 连接"]')!.getAttribute('aria-checked')).toBe('false');
    });
  });

  it('ac2: verifies collapsible credential guide, secret eye toggle, auto-trim, connector.test feedback, write-only badges and blank-keeps-existing', async () => {
    const NEW_TOKEN = '7000000000:AAE-new-secret-token-9876';
    connectors = [];
    daemon();

    await apply(() => root.render(
      <QueryClientProvider client={cache}>
        <BotConnectorsFlow botId="helper" />
      </QueryClientProvider>,
    ));
    await settle(() => expect(host.querySelector('[data-empty-connectors]')).not.toBeNull());

    await apply(() => button(host, '添加连接').click());
    const form = () => host.querySelector<HTMLFormElement>('form[aria-label="添加外部连接"]')!;
    expect(form()).not.toBeNull();

    // Collapsible credential guide starts collapsed and expands on click to show steps.
    const guideTrigger = () => form().querySelector<HTMLButtonElement>('[data-credential-guide-trigger]')!;
    expect(guideTrigger().getAttribute('aria-expanded')).toBe('false');
    await apply(() => guideTrigger().click());
    expect(guideTrigger().getAttribute('aria-expanded')).toBe('true');
    expect(form().querySelector('[data-credential-guide-content]')!.textContent).toContain('@BotFather');

    // Secret input defaults to password, toggles visibility with eye button, and auto-trims on blur.
    const tokenInput = () => form().querySelector<HTMLInputElement>('input[aria-label="Bot Token"]')!;
    const eyeButton = () => form().querySelector<HTMLButtonElement>('button[aria-label$="Bot Token"]')!;
    expect(tokenInput().type).toBe('password');
    expect(eyeButton().getAttribute('aria-pressed')).toBe('false');

    await apply(() => type(tokenInput(), `  ${NEW_TOKEN}  `));
    await apply(() => blur(tokenInput()));
    expect(tokenInput().value).toBe(NEW_TOKEN);

    await apply(() => eyeButton().click());
    expect(tokenInput().type).toBe('text');
    expect(eyeButton().getAttribute('aria-pressed')).toBe('true');
    await apply(() => eyeButton().click());
    expect(tokenInput().type).toBe('password');
    expect(document.body.textContent).not.toContain(NEW_TOKEN);

    // Test connection failure shows immediate alert and scrubs any leaked secret.
    testHandler = async () => ({ ok: false, message: `Unauthorized token ${NEW_TOKEN}` });
    await apply(() => button(form(), '测试连接').click());
    await settle(() => {
      const errorBox = form().querySelector('[data-test-status="error"]')!;
      expect(errorBox).not.toBeNull();
      expect(errorBox.textContent).toContain('连接测试失败');
      expect(errorBox.textContent).not.toContain(NEW_TOKEN);
    });
    expect(calls.find(call => call.method === 'connector.test')?.params).toEqual({
      platform: 'telegram',
      credentials: { token: NEW_TOKEN },
    });

    // Test connection success shows account feedback.
    testHandler = async () => ({ ok: true, account: '@wrenyard_demo_bot' });
    await apply(() => button(form(), '测试连接').click());
    await settle(() => {
      const okBox = form().querySelector('[data-test-status="success"]')!;
      expect(okBox).not.toBeNull();
      expect(okBox.textContent).toContain('连接测试成功');
      expect(okBox.textContent).toContain('@wrenyard_demo_bot');
    });

    // Save writes trimmed credential once, never leaves plaintext in DOM, and shows masked hint when re-editing.
    await apply(() => button(form(), '保存').click());
    await settle(() => expect(host.querySelector('[data-page="bot-connectors-list"]')).not.toBeNull());
    expect(calls.find(call => call.method === 'connector.save')?.params).toEqual({
      platform: 'telegram',
      botId: 'helper',
      members: [],
      enabled: true,
      credentials: { token: NEW_TOKEN },
    });
    expect(calls.find(call => call.method === 'connector.save')!.params).not.toHaveProperty('access');
    expect(calls.find(call => call.method === 'connector.save')!.params).not.toHaveProperty('visibleProjects');
    expect([...host.querySelectorAll('input')].map(input => input.value)).not.toContain(NEW_TOKEN);
    expect(host.textContent).not.toContain(NEW_TOKEN);

    // Re-open in edit mode: verify masked badge, blank-keeps-existing placeholder, and probe/save without resending credentials.
    await apply(() => button(host.querySelector('[data-connector-id="telegram-new"]')!, '编辑').click());
    const editForm = () => host.querySelector<HTMLFormElement>('form[aria-label="编辑外部连接"]')!;
    expect(editForm().querySelector('[data-platform-locked="true"]')).not.toBeNull();
    expect(editForm().querySelector('[data-credential-badge="token"]')!.textContent).toBe('已配置（••••9876）');
    expect(editForm().querySelector('[data-credential-badge="apiBaseUrl"]')!.textContent).toBe('未配置');
    const editToken = editForm().querySelector<HTMLInputElement>('input[aria-label="Bot Token"]')!;
    expect(editToken.value).toBe('');
    expect(editToken.placeholder).toBe('留空保留原值');
    expect(editForm().textContent).not.toContain(NEW_TOKEN);
    expect(editForm().textContent).not.toContain('telegram-new');

    // Probing stored credentials with blank input omits credentials in connector.test.
    calls.length = 0;
    await apply(() => button(editForm(), '测试连接').click());
    await settle(() => expect(editForm().querySelector('[data-test-status="success"]')).not.toBeNull());
    expect(calls.find(call => call.method === 'connector.test')?.params).toEqual({
      id: 'telegram-new',
      platform: 'telegram',
    });

    // Saving with blank inputs omits credentials in connector.save so stored credentials stay untouched.
    await apply(() => button(editForm(), '保存').click());
    await settle(() => expect(host.querySelector('[data-page="bot-connectors-list"]')).not.toBeNull());
    expect(calls.find(call => call.method === 'connector.save')?.params).toEqual({
      id: 'telegram-new',
      platform: 'telegram',
      botId: 'helper',
      members: [],
      enabled: true,
    });
  });

  it('ac3: adopts lastRejectedMemberId in one click and deletes connector only after secondary confirmation', async () => {
    const wecom: ConnectorRecord = {
      id: 'wecom-1a2b3c4d',
      platform: 'wecom',
      botId: 'helper',
      members: [],
      enabled: true,
      credentialsConfigured: { botId: true, secret: true },
      credentialsHint: { botId: '已配置', secret: '••••4321' },
      status: 'disconnected',
      reason: '长连接认证失败，请重新核对配置',
      lastRejectedMemberId: 'wx-user-7788',
    };
    connectors = [wecom];
    daemon();

    await apply(() => root.render(
      <QueryClientProvider client={cache}>
        <BotConnectorsFlow botId="helper" />
      </QueryClientProvider>,
    ));

    await settle(() => {
      const card = host.querySelector<HTMLElement>('[data-connector-id="wecom-1a2b3c4d"]')!;
      expect(card.textContent).toContain('企业微信');
      expect(card.textContent).toContain('已断开：长连接认证失败，请重新核对配置');
      expect(card.textContent).toContain('wx-user-7788');
      expect(card.textContent).not.toContain('wecom-1a2b3c4d');
    });

    // Jump into edit wizard from the rejected-member banner.
    await apply(() => button(host.querySelector('[data-connector-id="wecom-1a2b3c4d"]')!, '去加入白名单').click());
    const editForm = () => host.querySelector<HTMLFormElement>('form[aria-label="编辑外部连接"]')!;
    expect(editForm().querySelector('[data-credential-badge="botId"]')!.textContent).toBe('已配置');
    expect(editForm().querySelector('[data-credential-badge="secret"]')!.textContent).toBe('已配置（••••4321）');

    // One-click adopt fills member ID and default display name, then saves cleanly.
    const rejectedCard = () => editForm().querySelector<HTMLElement>('[data-rejected-member-card]')!;
    expect(rejectedCard().textContent).toContain('wx-user-7788');
    await apply(() => button(rejectedCard(), '一键加入白名单').click());

    const memberIdInput = editForm().querySelector<HTMLInputElement>('input[aria-label="成员 1 的 ID"]')!;
    const memberNameInput = editForm().querySelector<HTMLInputElement>('input[aria-label="成员 1 的显示名"]')!;
    expect(memberIdInput.value).toBe('wx-user-7788');
    expect(memberNameInput.value).toBe('wx-user-7788');

    // Half-filled member row is refused locally without calling daemon.
    await apply(() => type(memberNameInput, ''));
    await apply(() => button(editForm(), '保存').click());
    expect(editForm().querySelector('[role="alert"]')!.textContent).toContain('请填写每个成员的 ID 和显示名');
    expect(calls.filter(call => call.method === 'connector.save')).toEqual([]);

    // Restoring display name and saving persists the allowlist entry without resending credentials.
    await apply(() => type(memberNameInput, '王小明'));
    await apply(() => button(editForm(), '保存').click());
    await settle(() => expect(host.querySelector('[data-page="bot-connectors-list"]')).not.toBeNull());
    expect(calls.find(call => call.method === 'connector.save')?.params).toEqual({
      id: 'wecom-1a2b3c4d',
      platform: 'wecom',
      botId: 'helper',
      members: [{ id: 'wx-user-7788', displayName: '王小明' }],
      enabled: true,
    });
    expect(host.querySelector('[data-connector-id="wecom-1a2b3c4d"]')!.textContent).toContain('王小明 (wx-user-7788)');

    // Re-open edit mode and exercise secondary confirmation delete dialog.
    await apply(() => button(host.querySelector('[data-connector-id="wecom-1a2b3c4d"]')!, '编辑').click());
    const dangerZone = () => host.querySelector<HTMLElement>('[data-danger-zone]')!;
    await apply(() => button(dangerZone(), '删除连接').click());

    const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    await settle(() => expect(dialog()).not.toBeNull());
    expect(dialog().textContent).toContain('删除 企业微信 连接？');
    expect(dialog().textContent).not.toContain('wecom-1a2b3c4d');
    expect(calls.filter(call => call.method === 'connector.delete')).toEqual([]);

    // Cancel closes the confirmation dialog without deleting.
    await apply(() => button(dialog(), '取消').click());
    await settle(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());
    expect(calls.filter(call => call.method === 'connector.delete')).toEqual([]);

    // Confirming deletion calls connector.delete and returns to empty state.
    await apply(() => button(dangerZone(), '删除连接').click());
    await settle(() => expect(dialog()).not.toBeNull());
    await apply(() => button(dialog(), '确认删除').click());
    await settle(() => {
      expect(calls.find(call => call.method === 'connector.delete')?.params).toEqual({ id: 'wecom-1a2b3c4d' });
      expect(host.querySelector('[data-page="bot-connectors-list"]')).not.toBeNull();
      expect(host.querySelector('[data-empty-connectors]')).not.toBeNull();
    });
  });

  it('keeps BotSettings ConnectorsSection backward-compatible using the shared list and wizard components', async () => {
    const STORED_TOKEN = '7000000000:AAE-settings-stored-never-render';
    connectors = [{
      id: 'telegram-demo',
      platform: 'telegram',
      botId: 'demo-bot',
      members: [alice],
      enabled: true,
      credentialsConfigured: { token: true },
      credentialsHint: { token: '••••nder' },
      status: 'connected',
      account: '@demo_bot',
      credentials: { token: STORED_TOKEN },
    } as ConnectorRecord];
    daemon([
      { bot: helper, permissions: ['agent'] },
      { bot: demoBot, project: 'demo', permissions: BOT_PERMISSIONS },
    ]);

    await apply(() => root.render(
      <QueryClientProvider client={cache}>
        <BotSettings focusBotId="demo-bot" />
      </QueryClientProvider>,
    ));

    const section = () => host.querySelector<HTMLElement>('[data-section="external-connectors"]')!;
    await settle(() => {
      expect(section().querySelector('[data-security-notice]')!.textContent).toContain('凭据仅保存在本机，不会同步到工作区');
      const card = section().querySelector<HTMLElement>('[data-connector-id="telegram-demo"]')!;
      expect(card.textContent).toContain('已连接 · @demo_bot');
      expect(card.textContent).toContain('Alice (1001)');
      expect(card.textContent).not.toContain('telegram-demo');
    });
    for (const retired of ['授权档位', '可见项目', '继承全部能力', '允许排单子', '仅聊需求']) {
      expect(section().textContent).not.toContain(retired);
    }
    expect(host.textContent).not.toContain(STORED_TOKEN);

    // Inline wizard in Settings opens via 添加连接 and saves cleanly back to the list.
    await apply(() => button(section(), '添加连接').click());
    const form = section().querySelector<HTMLFormElement>('form[aria-label="添加外部连接"]')!;
    expect(form).not.toBeNull();
    await apply(() => type(form.querySelector<HTMLInputElement>('input[aria-label="Bot Token"]')!, '7000000000:AAE-settings-new-1234'));
    await apply(() => button(form, '保存').click());
    await settle(() => {
      expect(section().querySelector('form')).toBeNull();
      expect([...section().querySelectorAll('[data-connector-id]')].map(el => el.getAttribute('data-connector-id')))
        .toEqual(['telegram-demo', 'telegram-new']);
    });
  });

  it('WY-886: renders cross-device connectors with host device badges, config previews, and passes nodeKey on toggle/test/save/delete', async () => {
    const macTg: ConnectorRecord = {
      id: 'tg-mac-01',
      platform: 'telegram',
      botId: 'helper',
      members: [alice],
      enabled: true,
      credentialsConfigured: { token: true },
      credentialsHint: { token: '••••1111' },
      status: 'connected',
      account: '@mac_bot',
      nodeKey: 'node-mac',
      nodeName: 'Mac-Studio',
    };
    const pc3Wecom: ConnectorRecord = {
      id: 'wecom-pc3-01',
      platform: 'wecom',
      botId: 'helper',
      members: [{ id: 'wx-zhangsan', displayName: '张三' }],
      enabled: true,
      credentialsConfigured: { botId: true, secret: true },
      credentialsHint: { botId: '••••7a9b', secret: '••••4321' },
      status: 'connected',
      account: '企微值班机器人',
      nodeKey: 'node-pc3',
      nodeName: 'OFFICE-PC3',
    };
    connectors = [macTg, pc3Wecom];
    daemon();

    await apply(() => root.render(
      <QueryClientProvider client={cache}>
        <BotConnectorsFlow botId="helper" botName="需求助手" />
      </QueryClientProvider>,
    ));

    await settle(() => {
      const macCard = host.querySelector<HTMLElement>('[data-connector-id="tg-mac-01"]')!;
      const pc3Card = host.querySelector<HTMLElement>('[data-connector-id="wecom-pc3-01"]')!;
      expect(macCard.querySelector('[data-connector-device]')?.textContent).toContain('Mac-Studio');
      expect(pc3Card.querySelector('[data-connector-device]')?.textContent).toContain('OFFICE-PC3');
      expect(pc3Card.getAttribute('data-connector-node')).toBe('OFFICE-PC3');
      expect(pc3Card.getAttribute('data-connector-node-key')).toBe('node-pc3');
      const preview = pc3Card.querySelector('[data-connector-config-preview]')!;
      expect(preview.textContent).toContain('所属设备：OFFICE-PC3');
      expect(preview.textContent).toContain('接入账号：企微值班机器人');
      expect(preview.textContent).toContain('Bot ID 已配置（••••7a9b）');
      expect(preview.textContent).toContain('Secret 已配置（••••4321）');
      expect(preview.textContent).toContain('张三 (wx-zhangsan)');
    });

    // Toggling WeCom switch sends connector.setEnabled with nodeKey: 'node-pc3'.
    const wecomSwitch = host.querySelector<HTMLElement>('[data-connector-id="wecom-pc3-01"] [role="switch"]')!;
    await apply(() => wecomSwitch.click());
    await settle(() => {
      expect(calls.find(call => call.method === 'connector.setEnabled')?.params).toEqual({
        id: 'wecom-pc3-01',
        enabled: false,
        nodeKey: 'node-pc3',
      });
    });

    // Open Edit wizard for WeCom on OFFICE-PC3: verify target device banner and nodeKey on test, save, and delete.
    await apply(() => button(host.querySelector('[data-connector-id="wecom-pc3-01"]')!, '编辑').click());
    const editForm = () => host.querySelector<HTMLFormElement>('form[aria-label="编辑外部连接"]')!;
    expect(host.querySelector('[data-connector-editor-device]')?.textContent).toContain('OFFICE-PC3');

    calls.length = 0;
    await apply(() => button(editForm(), '测试连接').click());
    await settle(() => expect(editForm().querySelector('[data-test-status="success"]')).not.toBeNull());
    expect(calls.find(call => call.method === 'connector.test')?.params).toEqual({
      id: 'wecom-pc3-01',
      platform: 'wecom',
      nodeKey: 'node-pc3',
    });

    await apply(() => button(editForm(), '保存').click());
    await settle(() => expect(host.querySelector('[data-page="bot-connectors-list"]')).not.toBeNull());
    expect(calls.find(call => call.method === 'connector.save')?.params).toMatchObject({
      id: 'wecom-pc3-01',
      platform: 'wecom',
      botId: 'helper',
      nodeKey: 'node-pc3',
    });

    // Re-open Edit and delete: connector.delete must carry nodeKey: 'node-pc3'.
    await apply(() => button(host.querySelector('[data-connector-id="wecom-pc3-01"]')!, '编辑').click());
    await apply(() => button(host.querySelector('[data-danger-zone]')!, '删除连接').click());
    await settle(() => expect(document.querySelector('[role="alertdialog"]')).not.toBeNull());
    await apply(() => button(document.querySelector('[role="alertdialog"]')!, '确认删除').click());
    await settle(() => {
      expect(calls.find(call => call.method === 'connector.delete')?.params).toEqual({
        id: 'wecom-pc3-01',
        nodeKey: 'node-pc3',
      });
      expect(host.querySelector('[data-connector-id="wecom-pc3-01"]')).toBeNull();
      expect(host.querySelector('[data-connector-id="tg-mac-01"]')).not.toBeNull();
    });
  });
});
