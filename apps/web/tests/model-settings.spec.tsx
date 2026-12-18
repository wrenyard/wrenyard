import React, { act } from 'react';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { describe, expect, it, vi } from 'vitest';
import { RpcRouter, registerModelSettingsHandlers } from '../../../tests/spec/_web-daemon';
import { createWorkspaceBridge, type WorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { LOCAL_NODE_URL } from '../src/renderer/lib/connection-profiles';
import { transport as nodes } from '../src/renderer/lib/node-transport';
import {
  ModelSettings,
  buildModelSelectOptions,
  emptyModelLabel,
  formatAvailableModelLabel,
} from '../src/renderer/pages/settings/components/ModelSettings';
import { SETTINGS_CATEGORIES, normalizeSettingsCategoryId } from '../src/renderer/pages/settings/model/categories';

const transport = vi.hoisted(() => ({ config: undefined as WorkspaceBridge['config'] | undefined }));
vi.mock('@/renderer/lib/desktop', () => ({ shell: transport }));

type EndpointFetch = (url: string, init?: RequestInit) => Promise<Response>;

async function withModelSettingsView(
  config: unknown,
  endpointFetch: EndpointFetch | undefined,
  run: (ctx: {
    win: Window;
    path: string;
    peerPath: string;
    requests: Map<string, Promise<unknown>>;
    /** The parameters of the latest call per method. */
    sent: Map<string, unknown>;
    field: (name: string) => Element;
    selectsOf: (name: string) => HTMLSelectElement[];
  }) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'model-settings-'));
  const path = join(dir, 'config.json');
  const win = new Window();
  vi.stubGlobal('window', win);
  for (const key of ['document', 'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'getComputedStyle', 'MutationObserver'] as const) {
    vi.stubGlobal(key, win[key]);
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(win.document.body);
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  notifyManager.setScheduler(queueMicrotask);
  try {
    writeFileSync(path, JSON.stringify(config));
    const router = new RpcRouter();
    registerModelSettingsHandlers(router, path, endpointFetch ? { fetch: endpointFetch } : undefined);
    const requests = new Map<string, Promise<unknown>>();
    const sent = new Map<string, unknown>();
    const peerPath = join(dir, 'peer.json');
    writeFileSync(peerPath, JSON.stringify({ models: { default: { model: 'example/remote' } } }));
    const peer = new RpcRouter();
    registerModelSettingsHandlers(peer, peerPath, { fetch: async () => Response.json({ data: [{ id: 'example/peer' }] }) });
    const remote = { nodeId: 'aaaaaaaa-0000-4000-8000-000000000001', envName: 'Peer', reach: 'lan', ageMs: 0, version: '2' };
    const offline = { ...remote, nodeId: 'bbbbbbbb-0000-4000-8000-000000000002', envName: 'Away', reach: undefined };
    const via = `${LOCAL_NODE_URL}/n/${remote.nodeId}`;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url === `${LOCAL_NODE_URL}/api/health`) return Response.json({ ok: true, envName: 'Local', mesh: { nodes: [remote, offline] } });
      if (url === `${via}/api/health`) return Response.json({ ok: true, ...remote });
      const target = url === `${via}/api/rpc` ? peer : url === `${LOCAL_NODE_URL}/api/rpc` ? router : undefined;
      if (!target) throw new Error(`Unexpected URL ${url}`);
      const { method, params } = JSON.parse(String(init.body));
      if (method === 'project.catalog') return Response.json({ result: [] });
      sent.set(method, params);
      return Response.json({ result: await target.invoke(method, params, { transport: 'ipc' }) });
    }));
    await nodes.refresh();
    transport.config = createWorkspaceBridge((method, params) => {
      const request = nodes.invoke<WorkspaceResult<typeof method>>(method, params);
      requests.set(method, request);
      return request;
    }).config;
    await act(async () => { root.render(<QueryClientProvider client={cache}><ModelSettings active /></QueryClientProvider>); });
    await act(async () => { await Promise.all([requests.get('config.models.get'), requests.get('config.models.endpoint.get')]); });
    const field = (name: string) => win.document.querySelector(`fieldset[aria-label="${name}"]`)!;
    const selectsOf = (name: string) => Array.from(field(name).querySelectorAll('select')) as unknown as HTMLSelectElement[];
    await run({ win, path, peerPath, requests, sent, field, selectsOf });
  } finally {
    await act(async () => { root.unmount(); });
    notifyManager.setScheduler(defaultScheduler);
    cache.clear();
    transport.config = undefined;
    vi.unstubAllGlobals();
    await win.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// Unified Bot / Worker architecture §7, UBW_1a; user decision (2026-12-12) for dropdown model selection.
describe('Model settings', () => {
  it('opens Models as a top-level settings category', () => {
    expect(normalizeSettingsCategoryId('models')).toBe('models');
    expect(SETTINGS_CATEGORIES.find(category => category.id === 'models')?.label).toBe('模型');
  });

  it('builds dropdown labels and preserves configured ids absent from endpoint models', () => {
    expect(emptyModelLabel('default')).toBe('未配置');
    expect(emptyModelLabel('worker')).toBe('继承默认');

    expect(formatAvailableModelLabel({ id: 'group/coding', displayName: 'Coding Group' })).toBe('Coding Group (group/coding)');
    expect(formatAvailableModelLabel({ id: 'custom/plain', displayName: 'custom/plain' })).toBe('custom/plain');

    const available = [
      { id: 'group/coding', displayName: 'Coding Group' },
      { id: 'custom/plain', displayName: 'custom/plain' },
    ];
    expect(buildModelSelectOptions(available, 'group/coding')).toEqual([
      { value: 'group/coding', label: 'Coding Group (group/coding)' },
      { value: 'custom/plain', label: 'custom/plain' },
    ]);
    expect(buildModelSelectOptions(available, 'example/legacy')).toEqual([
      { value: 'example/legacy', label: 'example/legacy（当前配置）' },
      { value: 'group/coding', label: 'Coding Group (group/coding)' },
      { value: 'custom/plain', label: 'custom/plain' },
    ]);
  });

  it('tests a preset without writing, then saves and refreshes all five role selectors', async () => {
    const original = { endpoint: { url: 'https://example.org/v1', token: 'original-credential' } };
    const endpointFetch: EndpointFetch = async (url, init) => {
      const openai = url === 'https://api.openai.com/v1/models';
      if (openai && new Headers(init?.headers).get('Authorization') !== 'Bearer replacement-credential') return new Response(null, { status: 401 });
      return Response.json({ data: [{ id: openai ? 'new-model' : 'old-model' }] });
    };
    await withModelSettingsView(original, endpointFetch, async ({ win, path, requests, sent, selectsOf }) => {
      const section = win.document.querySelector('section[aria-label="模型端点"]')!;
      const preset = section.querySelector('select')!;
      const url = section.querySelector<HTMLInputElement>('input[type=url]')!;
      const password = () => section.querySelector<HTMLInputElement>('input[type=password]')!;
      const [test, save] = section.querySelectorAll('button');
      expect(Array.from(preset.options, option => option.textContent)).toEqual(['OpenRouter', 'OpenAI', 'Ollama', '自定义 OpenAI 兼容端点']);
      expect(url.value).toBe(original.endpoint.url);
      expect(section.textContent).toContain('已配置');
      expect(password().value).toBe('');
      password().value = 'unsaved-credential';
      await act(async () => {
        preset.value = 'https://api.openai.com/v1';
        preset.dispatchEvent(new win.Event('change', { bubbles: true }));
      });
      expect(url.value).toBe('https://api.openai.com/v1');
      expect(password().value).toBe('');
      expect(section.textContent).not.toContain('已配置');
      password().value = 'replacement-credential';
      await act(async () => { test.click(); await requests.get('config.models.endpoint.test'); });
      expect(section.textContent).toContain('连接成功，获取到 1 个模型');
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(original);
      expect(selectsOf('默认')[0].options[1].value).toBe('old-model');
      await act(async () => { save.click(); await requests.get('config.models.endpoint.set'); });
      await act(async () => { await requests.get('config.models.get'); });
      const endpoint = { url: url.value, token: 'replacement-credential' };
      expect(sent.get('config.models.endpoint.set')).toEqual(endpoint);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ endpoint });
      expect(password().value).toBe('');
      expect(section.textContent).toContain('已配置');
      for (const role of ['默认', 'Worker', '评审员', '规划员', 'Bot']) {
        expect(Array.from(selectsOf(role)[0].options, option => option.value)).toEqual(['', 'new-model']);
      }
    });
  });

  it('loads and saves only the selected device, discards previous drafts and blocks offline writes', async () => {
    const config = { models: { default: { model: 'example/local' } } };
    await withModelSettingsView(config, undefined, async ({ win, path, peerPath, requests, sent, selectsOf, field }) => {
      const [local, peer, away] = win.document.querySelectorAll<HTMLButtonElement>('[aria-label="节点环境"] button');
      expect(local.getAttribute('aria-pressed')).toBe('true');
      expect(local.textContent).toContain('本机直连');
      expect(peer.textContent).toContain('局域网直连');
      expect(away.textContent).toContain('离线');
      const changeModel = async (slot: string, value: string) => act(async () => {
        const select = selectsOf(slot)[0];
        select.value = value;
        select.dispatchEvent(new win.Event('change', { bubbles: true }));
      });
      await changeModel('默认', '');
      await act(async () => { peer.click(); });
      await act(async () => { await requests.get('config.models.get'); });
      expect(sent.get('config.models.get')).toEqual({});
      expect(selectsOf('默认')[0].value).toBe('example/remote');
      expect(field('Worker').textContent).toContain('example/remote · 继承默认');
      await changeModel('Worker', 'example/peer');
      await act(async () => { win.document.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });
      await act(async () => { await requests.get('config.models.set'); });
      expect(JSON.parse(readFileSync(peerPath, 'utf8')).models).toEqual({
        default: { model: 'example/remote' }, worker: { model: 'example/peer' },
      });
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(config);
      const lastRead = requests.get('config.models.get');
      await act(async () => { away.click(); });
      expect(requests.get('config.models.get')).toBe(lastRead);
      expect(win.document.querySelector('[role="alert"]')?.textContent).toContain('离线');
      expect(win.document.querySelector('form')).toBeNull();
      await act(async () => { local.click(); });
      await act(async () => { await requests.get('config.models.get'); });
      expect(selectsOf('默认')[0].value).toBe('example/local');
      expect(win.document.body.textContent).not.toContain('已保存');
    });
  });

  it('locks cached slots and refuses targeted saves when the selected RPC route fails', async () => {
    const config = { models: { default: { model: 'example/local' } } };
    await withModelSettingsView(config, undefined, async ({ win, selectsOf, sent }) => {
      const model = selectsOf('默认')[0];
      await act(async () => {
        model.value = '';
        model.dispatchEvent(new win.Event('change', { bubbles: true }));
      });
      const submit = win.document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      expect(submit.disabled).toBe(false);
      vi.mocked(fetch).mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await act(async () => { submit.click(); });
      expect(win.document.querySelector('[role="alert"]')?.textContent).toContain('RPC 不可达');
      expect(win.document.querySelectorAll('fieldset[disabled]')).toHaveLength(5);
      expect(submit.disabled).toBe(true);
      await expect(nodes.invoke('config.models.set', { nodeKey: 'local', models: {} })).rejects.toMatchObject({ code: 'NODE_OFFLINE' });
      expect(sent.has('config.models.set')).toBe(false);
      await act(async () => { await nodes.invoke('config.models.get'); });
      expect(submit.disabled).toBe(false);
    });
  });

  // Planner slot and single Bot slot spec, part 1.
  it('renders only the five slots in order, with dropdowns, and merges retired Bot keys into Bot when saving', async () => {
    const shared = { model: 'example/shared', reasoningEffort: 'low', fallback: { model: 'example/backup', reasoningEffort: 'medium' } };
    const config = { models: {
      default: { model: 'example/general', reasoningEffort: 'high', vision: false },
      channelBot: shared,
      ticketBot: { model: 'example/ticket', reasoningEffort: 'low' },
    } };
    const endpointFetch: EndpointFetch = async () => Response.json({
      data: [
        { id: 'example/general', display_name: 'General Model' },
        { id: 'example/channel', display_name: 'Channel Model' },
        { id: 'example/backup' },
      ],
    });

    await withModelSettingsView(config, endpointFetch, async ({ win, path, requests, sent, field, selectsOf }) => {
      const sections = Array.from(win.document.querySelectorAll('fieldset'), element => element.getAttribute('aria-label'));
      expect(sections).toEqual(['默认', 'Worker', '评审员', '规划员', 'Bot']);
      expect(win.document.querySelectorAll('fieldset input')).toHaveLength(0);
      expect(field('Worker').textContent).toContain('example/general · 继承默认');
      expect(field('规划员').textContent).toContain('example/general · 继承默认');
      expect(field('默认').textContent).toContain('仅文本');
      expect(win.document.body.textContent).not.toContain('旧机器人配置');
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(config);

      const defaultSelects = selectsOf('默认');
      for (const name of sections) expect(selectsOf(name!)).toHaveLength(3);
      expect(win.document.body.textContent).not.toContain('兜底');
      expect(Array.from(defaultSelects[0].options).map(option => [option.value, option.textContent])).toEqual([
        ['', '未配置'],
        ['example/general', 'General Model (example/general)'],
        ['example/channel', 'Channel Model (example/channel)'],
        ['example/backup', 'example/backup'],
      ]);
      expect(defaultSelects[0].value).toBe('example/general');

      const plannerSelects = selectsOf('规划员');
      expect(plannerSelects[0].value).toBe('');
      expect(plannerSelects[0].options[0].textContent).toBe('继承默认');
      expect(plannerSelects[1].disabled).toBe(true);
      expect(plannerSelects[2].disabled).toBe(true);

      const botSelects = selectsOf('Bot');
      expect(botSelects[0].value).toBe('example/shared');

      await act(async () => {
        botSelects[0].value = 'example/channel';
        botSelects[0].dispatchEvent(new win.Event('change', { bubbles: true }));
      });
      await act(async () => {
        botSelects[1].value = 'xhigh';
        botSelects[1].dispatchEvent(new win.Event('change', { bubbles: true }));
        botSelects[2].value = 'true';
        botSelects[2].dispatchEvent(new win.Event('change', { bubbles: true }));
      });
      await act(async () => { win.document.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });
      await act(async () => { await requests.get('config.models.set'); });

      const chosen = { model: 'example/channel', reasoningEffort: 'xhigh', vision: true };
      expect(sent.get('config.models.set')).toEqual({ models: { default: config.models.default, bots: chosen } });
      expect(JSON.parse(readFileSync(path, 'utf8')).models).toEqual({ default: config.models.default, bots: chosen });
      expect(field('评审员').textContent).toContain('example/channel · 继承 Bot');
      expect(field('Bot').textContent).toContain('example/channel · 此槽位配置 · 很高 · 支持图片');
      expect(selectsOf('Bot')[0].value).toBe('example/channel');
      expect(Array.from(selectsOf('Bot')[0].options).map(option => option.value)).toContain('example/backup');
      expect(win.document.querySelector('[role="status"]')?.textContent).toBe('已保存');
    });
  });

  it('shows the merge hint in the Bot slot while a retired key exists and saves the merged Bot model without a change', async () => {
    const ticket = { model: 'example/ticket', reasoningEffort: 'low' };
    const config = { models: { default: { model: 'example/general', reasoningEffort: 'high' }, ticketBot: ticket } };

    await withModelSettingsView(config, undefined, async ({ win, path, requests, sent, field }) => {
      const hint = '保存时会把旧的单据 Bot / 频道 Bot 配置合并到 Bot。';
      expect(field('Bot').textContent).toContain(hint);
      expect(field('Bot').textContent).toContain('example/ticket · 此槽位配置');
      expect(field('Bot').textContent).not.toContain('兜底');
      expect(win.document.body.textContent?.split(hint)).toHaveLength(2);
      const submit = win.document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      expect(submit.disabled).toBe(false);

      await act(async () => { submit.click(); });
      await act(async () => { await requests.get('config.models.set'); });

      // The request carries the merged Bot slot and no retired key.
      expect(sent.get('config.models.set')).toEqual({ models: { default: config.models.default, bots: ticket } });
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ models: { default: config.models.default, bots: ticket } });
      expect(field('Bot').textContent).toContain('example/ticket · 此槽位配置');
      expect(field('Bot').textContent).not.toContain(hint);
      expect(win.document.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    });
  });

  it('preserves configured model ids missing from endpoint options while saving another slot', async () => {
    const config = {
      models: {
        default: {
          model: 'example/legacy-default',
          reasoningEffort: 'medium',
          fallback: { model: 'example/legacy-fallback', reasoningEffort: 'low' },
        },
      },
    };
    const endpointFetch: EndpointFetch = async () => Response.json({
      data: [{ id: 'group/coding', display_name: 'Coding Group' }],
    });

    await withModelSettingsView(config, endpointFetch, async ({ win, path, requests, field, selectsOf }) => {
      const defaultSelects = selectsOf('默认');
      expect(defaultSelects[0].value).toBe('example/legacy-default');
      expect(Array.from(defaultSelects[0].options).map(option => [option.value, option.textContent])).toEqual([
        ['', '未配置'],
        ['example/legacy-default', 'example/legacy-default（当前配置）'],
        ['group/coding', 'Coding Group (group/coding)'],
      ]);
      expect(field('默认').textContent).not.toContain('example/legacy-fallback');

      const workerSelects = selectsOf('Worker');
      await act(async () => {
        workerSelects[0].value = 'group/coding';
        workerSelects[0].dispatchEvent(new win.Event('change', { bubbles: true }));
      });
      await act(async () => { win.document.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });
      await act(async () => { await requests.get('config.models.set'); });

      expect(JSON.parse(readFileSync(path, 'utf8')).models).toEqual({
        default: { model: 'example/legacy-default', reasoningEffort: 'medium' },
        worker: { model: 'group/coding' },
      });
      expect(selectsOf('默认')[0].value).toBe('example/legacy-default');
      expect(selectsOf('默认')).toHaveLength(3);
      expect(field('Worker').textContent).toContain('group/coding · 此槽位配置');
    });
  });

  it('keeps existing configured models selectable when the endpoint is unreachable', async () => {
    const config = {
      models: {
        default: { model: 'example/offline-default', reasoningEffort: 'high' },
      },
    };
    const endpointFetch: EndpointFetch = async () => { throw new Error('ECONNREFUSED'); };

    await withModelSettingsView(config, endpointFetch, async ({ win, selectsOf }) => {
      expect(win.document.querySelector('[role="alert"]')).toBeNull();
      const defaultSelects = selectsOf('默认');
      expect(defaultSelects[0].value).toBe('example/offline-default');
      expect(Array.from(defaultSelects[0].options).map(option => [option.value, option.textContent])).toEqual([
        ['', '未配置'],
        ['example/offline-default', 'example/offline-default（当前配置）'],
      ]);
      const workerSelects = selectsOf('Worker');
      expect(Array.from(workerSelects[0].options).map(option => [option.value, option.textContent])).toEqual([
        ['', '继承默认'],
      ]);
    });
  });
});
