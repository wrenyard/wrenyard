// @vitest-environment happy-dom
// @vitest-environment-options {"url":"http://127.0.0.1:47821/"}
import React, { act } from 'react';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { SelectableThinkingLevel } from '@wrenyard/protocol';
import { RpcRouter, createPiModelDirectory, registerModelSettingsHandlers } from '../../../tests/spec/_web-daemon';
import type { AcpDiscoveryResult } from '../../../apps/daemon/lib/daemon/services/pi-model-directory.mts';
import { createWorkspaceBridge, type WorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { modelSettingsQuery } from '../src/renderer/lib/queries';
import { emit } from '../src/renderer/lib/window-events';
import { Onboarding } from '../src/renderer/pages/board/Onboarding';
import { LOCAL_NODE_URL } from '../src/renderer/lib/connection-profiles';
import { transport as nodes } from '../src/renderer/lib/node-transport';
import {
  ModelSettings,
  NON_PI_DISABLED_REASON,
  THINKING_LEVEL_LABELS,
  buildSlotModelOptions,
  normalizeThinkingCandidates,
  parseConfiguredChoice,
  resolveThinkingLevelForModel,
} from '../src/renderer/pages/settings/components/ModelSettings';
import { SETTINGS_CATEGORIES, normalizeSettingsCategoryId } from '../src/renderer/pages/settings/model/categories';

const transport = vi.hoisted(() => {
  vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
  return { config: undefined as WorkspaceBridge['config'] | undefined };
});
vi.mock('@/renderer/lib/desktop', () => ({ shell: transport }));

interface TestPiModel {
  id: string;
  displayName?: string;
  isDefault?: boolean;
  reasoning?: boolean;
}

type ModelList = () => TestPiModel[];

/** A fake ACP discovery pass: the two built-in native ACP clients installed with explicit models. */
const fakeAcp = async (): Promise<AcpDiscoveryResult> => ({
  models: [
    {
      id: 'agy:gemini-3-pro',
      displayName: 'gemini-3-pro',
      client: 'agy',
      clientDisplayName: 'Antigravity',
      reasoningEfforts: ['low', 'high'],
    },
    {
      id: 'opencode:gpt-5-mini',
      displayName: 'gpt-5-mini',
      client: 'opencode',
      clientDisplayName: 'OpenCode',
      reasoningEfforts: ['high', 'max'],
    },
  ],
  clients: [
    { id: 'agy', displayName: 'Antigravity', available: true, modelsCount: 1 },
    { id: 'opencode', displayName: 'OpenCode', available: true, modelsCount: 1 },
  ],
});

function directory(
  list: ModelList = () => [],
  discoverAcp?: () => Promise<AcpDiscoveryResult>,
  onUpdate?: () => void,
) {
  return createPiModelDirectory(async () => {
    const options = list();
    const models = options.map(({ id, displayName, reasoning = true }) => ({
      id,
      provider: id.split('/')[0],
      model: id.slice(id.indexOf('/') + 1),
      displayName: displayName ?? id,
      reasoning,
      input: ['text'] as ['text'],
    }));
    return {
      models,
      status: models.length ? 'ready' : 'no_auth',
      available: models.length > 0,
      defaultModel: options.find(option => option.isDefault)?.id,
    };
  }, { discoverAcp, onUpdate });
}

async function withModelSettingsView(
  config: unknown,
  list: ModelList | undefined,
  run: (ctx: {
    win: typeof window;
    cache: QueryClient;
    path: string;
    peerPath: string;
    requests: Map<string, Promise<unknown>>;
    /** The parameters of the latest call per method. */
    sent: Map<string, unknown>;
    /** All parameters sent per method, in call order. */
    sentHistory: Map<string, unknown[]>;
    /** Wait for the local background refresh probe and resulting event-driven UI refetch. */
    waitForRefresh: () => Promise<void>;
    field: (name: string) => Element;
    modelTrigger: (name: string) => HTMLButtonElement;
    thinkingTrigger: (name: string) => HTMLButtonElement;
    openModelOptions: (name: string) => Promise<HTMLElement[]>;
    selectModel: (name: string, modelId: string) => Promise<void>;
    openThinkingOptions: (name: string) => Promise<HTMLElement[]>;
    selectThinking: (name: string, level: string) => Promise<void>;
    closePopups: () => Promise<void>;
  }) => Promise<void>,
  acp: { local?: () => Promise<AcpDiscoveryResult>; peer?: () => Promise<AcpDiscoveryResult> } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'model-settings-'));
  const path = join(dir, 'config.json');
  const win = window;
  const host = document.body.appendChild(document.createElement('div'));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(host);
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  notifyManager.setScheduler(queueMicrotask);
  try {
    writeFileSync(path, JSON.stringify(config));
    const router = new RpcRouter();
    const localDirectory = directory(list, acp.local, () => emit('model-catalog-updated'));
    registerModelSettingsHandlers(router, path, { directory: localDirectory });
    const requests = new Map<string, Promise<unknown>>();
    const sent = new Map<string, unknown>();
    const sentHistory = new Map<string, unknown[]>();
    const peerPath = join(dir, 'peer.json');
    writeFileSync(peerPath, JSON.stringify({ models: { default: { model: 'example/remote' } } }));
    const peer = new RpcRouter();
    registerModelSettingsHandlers(peer, peerPath, { directory: directory(() => [{ id: 'example/peer' }], acp.peer, () => emit('model-catalog-updated')) });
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
      sentHistory.set(method, [...(sentHistory.get(method) ?? []), params]);
      return Response.json({ result: await target.invoke(method, params, { transport: 'ipc' }) });
    }));
    await nodes.refresh();
    transport.config = createWorkspaceBridge((method, params) => {
      const request = nodes.invoke<WorkspaceResult<typeof method>>(method, params);
      requests.set(method, request);
      return request;
    }).config;
    await act(async () => { root.render(<QueryClientProvider client={cache}><ModelSettings active /></QueryClientProvider>); });
    await act(async () => { await requests.get('config.models.get'); });

    const field = (name: string) => win.document.querySelector(`fieldset[aria-label="${name}"]`)!;
    const modelTrigger = (name: string) => field(name).querySelector<HTMLButtonElement>('[data-slot-model-select]')!;
    const thinkingTrigger = (name: string) => field(name).querySelector<HTMLButtonElement>('[data-slot-thinking-select]')!;

    const closePopups = async () => {
      await act(async () => {
        win.document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
    };

    const openModelOptions = async (name: string): Promise<HTMLElement[]> => {
      const trigger = modelTrigger(name);
      if (trigger.getAttribute('aria-expanded') !== 'true') {
        await act(async () => { trigger.click(); });
      }
      const listbox = win.document.querySelector(`[role="listbox"][aria-label="${name} 模型列表"]`);
      return listbox ? Array.from(listbox.querySelectorAll<HTMLElement>('[role="option"]')) : [];
    };

    const selectModel = async (name: string, modelId: string) => {
      const options = await openModelOptions(name);
      const target = options.find(option => option.dataset.modelOption === modelId);
      if (!target) throw new Error(`Option ${modelId} not found in ${name} dropdown`);
      await act(async () => { target.click(); });
    };

    const openThinkingOptions = async (name: string): Promise<HTMLElement[]> => {
      const trigger = thinkingTrigger(name);
      await act(async () => { trigger.click(); });
      const popup = win.document.querySelector('[data-slot="select-content"][data-open]');
      return popup ? Array.from(popup.querySelectorAll<HTMLElement>('[data-thinking-option]')) : [];
    };

    const selectThinking = async (name: string, level: string) => {
      const options = await openThinkingOptions(name);
      const target = options.find(option => option.dataset.thinkingOption === level);
      if (!target) throw new Error(`Thinking level ${level} not found in ${name} dropdown`);
      await act(async () => { target.click(); });
    };

    const waitForRefresh = async () => {
      await act(async () => { await localDirectory.waitForIdle(); });
      await act(async () => { await requests.get('config.models.get'); });
    };

    await run({
      win, cache, path, peerPath, requests, sent, sentHistory, waitForRefresh,
      field, modelTrigger, thinkingTrigger, openModelOptions, selectModel, openThinkingOptions, selectThinking, closePopups,
    });
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    notifyManager.setScheduler(defaultScheduler);
    cache.clear();
    transport.config = undefined;
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Model settings helpers', () => {
  it('normalizes thinking candidates without default sentinel and resolves smart fallback toward medium or nearest level', () => {
    expect(normalizeThinkingCandidates(['max', 'default', 'low', 'low', 'invalid'])).toEqual(['low', 'max']);
    expect(normalizeThinkingCandidates(undefined)).toEqual([]);

    // Keeps current level when supported by the new model.
    expect(resolveThinkingLevelForModel('high', ['low', 'medium', 'high', 'xhigh'])).toBe('high');
    expect(resolveThinkingLevelForModel('none', ['none', 'low', 'medium'])).toBe('none');

    // Falls back to medium when current is unsupported and medium is supported.
    expect(resolveThinkingLevelForModel('xhigh', ['none', 'low', 'medium', 'high'])).toBe('medium');
    expect(resolveThinkingLevelForModel(undefined, ['low', 'medium', 'high'])).toBe('medium');

    // Falls back to nearest level to medium when neither current nor medium is supported.
    expect(resolveThinkingLevelForModel('xhigh', ['high', 'max'])).toBe('high');
    expect(resolveThinkingLevelForModel('high', ['none', 'low'])).toBe('low');
    expect(resolveThinkingLevelForModel('xhigh', ['low', 'high'])).toBe('low');
    expect(resolveThinkingLevelForModel('high', ['none'])).toBe('none');

    // Returns undefined when model declares no selectable thinking levels.
    expect(resolveThinkingLevelForModel('high', [])).toBeUndefined();
  });

  it('builds consistent full option lists with (Provider) disambiguation, no Magpie/default, and disabled non-Pi metadata', () => {
    const available = [
      { id: 'pi:anthropic/claude-sonnet-4-6', displayName: 'Pi · Sonnet 4.6 (Anthropic)', client: 'pi', source: 'pi' as const, reasoningEfforts: ['low', 'medium', 'high'] as SelectableThinkingLevel[] },
      { id: 'pi:openrouter/claude-sonnet-4-6', displayName: 'Pi · Sonnet 4.6 (OpenRouter)', client: 'pi', source: 'pi' as const, reasoningEfforts: ['low', 'medium', 'high'] as SelectableThinkingLevel[] },
      { id: 'pi:magpie/group/worker', displayName: 'Pi · Worker', client: 'pi', source: 'pi' as const, reasoningEfforts: ['none'] as SelectableThinkingLevel[] },
      { id: 'agy:gemini-3-pro', displayName: 'Antigravity · Gemini 3 Pro', client: 'agy', source: 'acp' as const, reasoningEfforts: ['low', 'high'] as SelectableThinkingLevel[] },
      { id: 'agy:default', displayName: 'Antigravity · 默认', client: 'agy', source: 'acp' as const },
      { id: 'pi:default', displayName: 'Pi · 默认', client: 'pi', source: 'pi' as const },
    ];

    const workerOptions = buildSlotModelOptions('worker', available, '');
    const botsOptions = buildSlotModelOptions('bots', available, '');

    // Every role sees the exact same complete list with no default or Magpie entries.
    expect(workerOptions.map(option => [option.id, option.label])).toEqual([
      ['pi:anthropic/claude-sonnet-4-6', 'Pi · Sonnet 4.6 (Anthropic)'],
      ['pi:openrouter/claude-sonnet-4-6', 'Pi · Sonnet 4.6 (OpenRouter)'],
      ['pi:magpie/group/worker', 'Pi · Worker'],
      ['agy:gemini-3-pro', 'Antigravity · Gemini 3 Pro'],
    ]);
    expect(botsOptions.map(option => [option.id, option.label])).toEqual(
      workerOptions.map(option => [option.id, option.label]),
    );
    expect(workerOptions.every(option => !option.disabled)).toBe(true);
    expect(botsOptions.map(option => [option.id, option.disabled, option.disabledReason])).toEqual([
      ['pi:anthropic/claude-sonnet-4-6', false, undefined],
      ['pi:openrouter/claude-sonnet-4-6', false, undefined],
      ['pi:magpie/group/worker', false, undefined],
      ['agy:gemini-3-pro', true, NON_PI_DISABLED_REASON],
    ]);

    // Preserves configured model ids absent from local Pi without exposing raw prefixes.
    const withLegacy = buildSlotModelOptions('default', available, 'pi:example/legacy');
    expect(withLegacy[0]).toMatchObject({
      id: 'pi:example/legacy',
      label: 'Pi · Legacy（当前配置）',
      disabled: false,
    });
  });

  it('extracts base model id and thinking level from stored slot entries', () => {
    expect(parseConfiguredChoice({ model: 'pi:openai-codex/gpt-5.4:high', vision: true })).toEqual({
      model: 'pi:openai-codex/gpt-5.4',
      reasoningEffort: 'high',
      vision: true,
    });
    expect(parseConfiguredChoice({ model: 'agy:gemini-3-pro', reasoningEffort: 'low' })).toEqual({
      model: 'agy:gemini-3-pro',
      reasoningEffort: 'low',
    });
    expect(parseConfiguredChoice({ model: '  ' })).toBeUndefined();
  });
});

describe('Model settings', () => {
  it('opens Models as a top-level settings category', () => {
    expect(normalizeSettingsCategoryId('models')).toBe('models');
    expect(SETTINGS_CATEGORIES.find(category => category.id === 'models')?.label).toBe('模型');
  });

  it('renders a flat single-layer row layout with consistent disambiguated model lists and no Magpie or default options (e1)', async () => {
    const list = () => [
      { id: 'anthropic/claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', reasoning: true },
      { id: 'openrouter/claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', reasoning: true },
      { id: 'magpie/group/worker', displayName: 'Worker', reasoning: false },
    ];
    await withModelSettingsView({}, list, async ({ win, field, openModelOptions, closePopups }) => {
      const fieldsets = Array.from(win.document.querySelectorAll('fieldset'));
      expect(fieldsets.map(el => el.getAttribute('aria-label'))).toEqual(['默认', '执行员', '评审员', '规划员', 'Bot']);

      // Flat single-layer layout: no per-role nested background cards or borders.
      for (const el of fieldsets) {
        expect(el.className).toContain('bg-transparent');
        expect(el.className).toContain('border-0');
        expect(el.className).not.toContain('bg-surface-container-low');
      }
      expect(win.document.querySelector('form input:not([aria-hidden="true"])')).toBeNull();
      expect(win.document.querySelector('form select')).toBeNull();
      expect(win.document.body.textContent).not.toMatch(/本机 Pi 状态|ACP 客户端|Magpie|magpie/);

      const expectedLabels = [
        'Pi · Sonnet 4.6 (Anthropic)',
        'Pi · Sonnet 4.6 (OpenRouter)',
        'Pi · Worker',
        'Antigravity · Gemini 3 Pro',
        'OpenCode · GPT 5 Mini',
      ];

      // Every role renders the exact same full list with (Provider) disambiguation, client icons, and zero default/Magpie entries.
      const expectedIcons = ['pi', 'pi', 'pi', 'agy', 'opencode'];
      for (const role of ['默认', '执行员', '评审员', '规划员', 'Bot']) {
        const options = await openModelOptions(role);
        expect(options.map(option => option.textContent?.trim())).toEqual(expectedLabels);
        expect(options.map(option => option.querySelector('[data-client-icon]')?.getAttribute('data-client-icon'))).toEqual(expectedIcons);
        for (const option of options) {
          expect(option.textContent).not.toMatch(/magpie|default|默认|acp:/i);
          expect(option.dataset.modelOption).not.toMatch(/:default$/i);
        }
        await closePopups();
      }

      // Action button is labeled Apply.
      expect(win.document.querySelector<HTMLButtonElement>('button[type="submit"]')?.textContent).toBe('Apply');
      expect(field('Bot').textContent).not.toMatch(/Magpie|magpie/);
    }, { local: fakeAcp });
  });

  it('shows disabled muted non-Pi options with question-mark icon and hover tooltip on Pi-only roles (e2)', async () => {
    const list = () => [
      { id: 'anthropic/claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', reasoning: true },
    ];
    await withModelSettingsView(
      { models: { default: { model: 'pi:anthropic/claude-sonnet-4-6', reasoningEffort: 'medium' } } },
      list,
      async ({ win, modelTrigger, openModelOptions, closePopups }) => {
        // On Pi-only roles (默认, 规划员, Bot), non-Pi items are visible, muted, disabled, with a question-mark Tooltip.
        for (const role of ['默认', '规划员', 'Bot']) {
          const options = await openModelOptions(role);
          const piOption = options.find(opt => opt.dataset.modelOption === 'pi:anthropic/claude-sonnet-4-6')!;
          const agyOption = options.find(opt => opt.dataset.modelOption === 'agy:gemini-3-pro')!;
          const opencodeOption = options.find(opt => opt.dataset.modelOption === 'opencode:gpt-5-mini')!;

          expect(piOption.getAttribute('aria-disabled')).toBeNull();
          expect(agyOption.getAttribute('aria-disabled')).toBe('true');
          expect(agyOption.dataset.disabled).toBe('true');
          expect(opencodeOption.getAttribute('aria-disabled')).toBe('true');

          // Clicking a disabled non-Pi option does nothing and leaves the trigger unchanged.
          const beforeValue = modelTrigger(role).dataset.selectedModel;
          await act(async () => { agyOption.click(); });
          expect(modelTrigger(role).dataset.selectedModel).toBe(beforeValue);

          // Trailing question-mark button shows themed Tooltip on hover/focus with the exact copy.
          const helpButton = agyOption.querySelector<HTMLButtonElement>('[data-disabled-reason-trigger="agy:gemini-3-pro"]')!;
          expect(helpButton).not.toBeNull();
          expect(helpButton.getAttribute('aria-label')).toBe(NON_PI_DISABLED_REASON);
          expect(helpButton.querySelector('svg')).not.toBeNull();

          await act(async () => {
            helpButton.focus();
            helpButton.dispatchEvent(new win.Event('pointerenter', { bubbles: true }));
            helpButton.dispatchEvent(new win.Event('mouseenter', { bubbles: true }));
          });
          await vi.waitFor(() => {
            const tooltip = win.document.querySelector('[data-slot="tooltip-content"]');
            expect(tooltip?.textContent).toBe('暂时还不能选择 Pi 以外的客户端');
          });

          await closePopups();
        }

        // On Worker and Reviewer, non-Pi options are enabled and have no disabled question-mark icon.
        for (const role of ['执行员', '评审员']) {
          const options = await openModelOptions(role);
          const agyOption = options.find(opt => opt.dataset.modelOption === 'agy:gemini-3-pro')!;
          expect(agyOption.getAttribute('aria-disabled')).toBeNull();
          expect(agyOption.querySelector('[data-disabled-reason-trigger]')).toBeNull();
          await closePopups();
        }
      },
      { local: fakeAcp },
    );
  });

  it('dynamically updates thinking candidates with smart fallback, persists on Apply, and auto-refreshes on external config.json edits (e3)', async () => {
    const list = () => [
      { id: 'openai-codex/gpt-5.4', displayName: 'GPT 5.4', reasoning: true },
      { id: 'magpie/group/worker', displayName: 'Worker', reasoning: false },
    ];
    const initialConfig = {
      models: {
        default: { model: 'pi:openai-codex/gpt-5.4', reasoningEffort: 'xhigh' },
        worker: { model: 'pi:openai-codex/gpt-5.4', reasoningEffort: 'xhigh' },
      },
    };
    await withModelSettingsView(initialConfig, list, async ({
      win, path, requests, modelTrigger, thinkingTrigger, selectModel, openThinkingOptions, selectThinking, closePopups,
    }) => {
      // Initially Worker is on Pi GPT 5.4 with xhigh thinking.
      expect(modelTrigger('执行员').dataset.selectedModel).toBe('pi:openai-codex/gpt-5.4');
      expect(modelTrigger('执行员').querySelector('[data-client-icon]')?.getAttribute('data-client-icon')).toBe('pi');
      expect(thinkingTrigger('执行员').dataset.thinkingLevel).toBe('xhigh');
      expect(thinkingTrigger('执行员').textContent).toContain(THINKING_LEVEL_LABELS.xhigh);

      // 1. Switch Worker from xhigh to OpenCode GPT 5 Mini (supports ['high', 'max'] -> medium unsupported, nearest is 'high').
      await selectModel('执行员', 'opencode:gpt-5-mini');
      expect(modelTrigger('执行员').dataset.selectedModel).toBe('opencode:gpt-5-mini');
      expect(modelTrigger('执行员').querySelector('[data-client-icon]')?.getAttribute('data-client-icon')).toBe('opencode');
      expect(thinkingTrigger('执行员').dataset.thinkingLevel).toBe('high');
      const opencodeThinkingOptions = await openThinkingOptions('执行员');
      expect(opencodeThinkingOptions.map(el => el.dataset.thinkingOption)).toEqual(['high', 'max']);
      expect(opencodeThinkingOptions.map(el => el.textContent?.trim())).toEqual(['高', '最高']);
      await closePopups();

      // 2. Switch Worker to Antigravity Gemini 3 Pro (supports ['low', 'high'] -> 'high' IS supported, so keeps 'high').
      await selectModel('执行员', 'agy:gemini-3-pro');
      expect(modelTrigger('执行员').querySelector('[data-client-icon]')?.getAttribute('data-client-icon')).toBe('agy');
      expect(thinkingTrigger('执行员').dataset.thinkingLevel).toBe('high');

      // 3. Switch Worker to Pi GPT 5.4 (supports ['none', 'low', 'medium', 'high', 'xhigh']), set to 'xhigh', then switch to Antigravity (['low', 'high']) -> falls back to nearest to medium ('low').
      await selectModel('执行员', 'pi:openai-codex/gpt-5.4');
      await selectThinking('执行员', 'xhigh');
      expect(thinkingTrigger('执行员').dataset.thinkingLevel).toBe('xhigh');
      await selectModel('执行员', 'agy:gemini-3-pro');
      expect(thinkingTrigger('执行员').dataset.thinkingLevel).toBe('low');

      // 4. Switch Bot to non-reasoning model (supports ['none']) -> presets to 'none' and disables thinking dropdown.
      await selectModel('Bot', 'pi:magpie/group/worker');
      expect(thinkingTrigger('Bot').dataset.thinkingLevel).toBe('none');
      expect(thinkingTrigger('Bot').disabled).toBe(true);

      // 5. Switch 默认 (currently xhigh) to GPT 5.4 and pick medium -> verify clicking Apply writes config.json.
      await selectThinking('默认', 'medium');
      expect(thinkingTrigger('默认').dataset.thinkingLevel).toBe('medium');

      const applyButton = win.document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      expect(applyButton.textContent).toBe('Apply');
      expect(applyButton.disabled).toBe(false);
      await act(async () => { applyButton.click(); });
      await act(async () => { await requests.get('config.models.set'); });

      expect(JSON.parse(readFileSync(path, 'utf8')).models).toEqual({
        default: { model: 'pi:openai-codex/gpt-5.4', reasoningEffort: 'medium' },
        worker: { model: 'agy:gemini-3-pro', reasoningEffort: 'low' },
        bots: { model: 'pi:magpie/group/worker', reasoningEffort: 'none' },
      });
      expect(win.document.querySelector('[role="status"]')?.textContent).toBe('已应用');

      // 6. External edit to config.json + config.models.updated broadcast automatically refreshes the UI.
      writeFileSync(path, JSON.stringify({
        models: {
          default: { model: 'pi:openai-codex/gpt-5.4', reasoningEffort: 'low' },
          worker: { model: 'opencode:gpt-5-mini', reasoningEffort: 'max' },
          bots: { model: 'pi:openai-codex/gpt-5.4', reasoningEffort: 'high' },
        },
      }));
      await act(async () => { emit('model-catalog-updated'); });
      await act(async () => { await requests.get('config.models.get'); });

      await vi.waitFor(() => {
        expect(modelTrigger('执行员').dataset.selectedModel).toBe('opencode:gpt-5-mini');
        expect(thinkingTrigger('执行员').dataset.thinkingLevel).toBe('max');
        expect(thinkingTrigger('默认').dataset.thinkingLevel).toBe('low');
        expect(modelTrigger('Bot').dataset.selectedModel).toBe('pi:openai-codex/gpt-5.4');
        expect(thinkingTrigger('Bot').dataset.thinkingLevel).toBe('high');
      });

      // 7. While a slot has an unsaved dirty draft, an external edit syncs clean slots without clobbering the draft.
      await selectThinking('默认', 'high');
      expect(thinkingTrigger('默认').dataset.thinkingLevel).toBe('high');
      writeFileSync(path, JSON.stringify({
        models: {
          default: { model: 'pi:openai-codex/gpt-5.4', reasoningEffort: 'low' },
          worker: { model: 'agy:gemini-3-pro', reasoningEffort: 'high' },
          bots: { model: 'pi:magpie/group/worker', reasoningEffort: 'none' },
        },
      }));
      await act(async () => { emit('model-catalog-updated'); });
      await act(async () => { await requests.get('config.models.get'); });
      await vi.waitFor(() => {
        expect(modelTrigger('执行员').dataset.selectedModel).toBe('agy:gemini-3-pro');
        expect(modelTrigger('Bot').dataset.selectedModel).toBe('pi:magpie/group/worker');
      });
      expect(thinkingTrigger('默认').dataset.thinkingLevel).toBe('high');

      // 8. Server-side validation rejects non-Pi models on Pi-only slots and ambiguous default ids without touching config.json.
      const before = readFileSync(path, 'utf8');
      for (const payload of [
        { default: { model: 'agy:gemini-3-pro' } },
        { bots: { model: 'opencode:gpt-5-mini' } },
        { planner: { model: 'agy:gemini-3-pro' } },
        { worker: { model: 'agy:default' } },
      ]) {
        await expect(fetch(`${LOCAL_NODE_URL}/api/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ method: 'config.models.set', params: { models: payload } }),
        })).rejects.toMatchObject({ code: -32602 });
      }
      expect(readFileSync(path, 'utf8')).toBe(before);
    }, { local: fakeAcp });
  });

  it('refreshes the Pi login state for all five selectors and the onboarding checklist', async () => {
    const models: TestPiModel[] = [];
    await withModelSettingsView({}, () => models, async ({
      win, cache, path, requests, sent, sentHistory, waitForRefresh, selectModel, openModelOptions, closePopups,
    }) => {
      const modelStep = () => {
        const checklist = win.document.createElement('div');
        checklist.innerHTML = renderToStaticMarkup(<Onboarding generation={1} workspaceReady projects={[]}
          piReady={cache.getQueryData(modelSettingsQuery.queryKey)?.piReady === true} onWorkspace={vi.fn()} onModels={vi.fn()} />);
        return checklist.querySelector('li:nth-child(2)')?.textContent;
      };
      const refreshButton = Array.from(win.document.querySelectorAll('button')).find(button => button.textContent === '重新检测')!;
      expect(modelStep()).toContain('连接本机 Pi 模型待完成');
      expect(refreshButton).toBeDefined();

      models.push({ id: 'example/new-model', isDefault: true }, { id: 'second/other' });
      await act(async () => { refreshButton.click(); });
      await act(async () => { await requests.get('config.models.get'); });
      await waitForRefresh();
      expect(sentHistory.get('config.models.get')).toContainEqual({ refresh: true });
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({});
      expect(modelStep()).toBe('连接本机 Pi 模型已完成');

      const choices = [
        ['默认', 'default', 'pi:example/new-model'],
        ['执行员', 'worker', 'pi:second/other'],
        ['评审员', 'reviewer', 'pi:example/new-model'],
        ['规划员', 'planner', 'pi:second/other'],
        ['Bot', 'bots', 'pi:example/new-model'],
      ] as const;
      const expected: Record<string, { model: string; reasoningEffort: string }> = {};
      for (const [role, slot, model] of choices) {
        const options = await openModelOptions(role);
        expect(options.map(option => option.dataset.modelOption)).toEqual(['pi:example/new-model', 'pi:second/other']);
        await closePopups();
        await selectModel(role, model);
        expected[slot] = { model, reasoningEffort: 'medium' };
      }
      await act(async () => { win.document.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });
      await act(async () => { await requests.get('config.models.set'); });
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ models: expected });
      expect([...sent.keys()]).toEqual(['config.models.get', 'config.models.set']);
    });
  });

  it('loads and saves only the selected device, discards previous drafts and blocks offline writes', async () => {
    const config = { models: { default: { model: 'example/local' } } };
    await withModelSettingsView(config, () => [{ id: 'example/local' }, { id: 'example/other' }], async ({
      win, path, peerPath, requests, sent, modelTrigger, selectModel, field,
    }) => {
      const [local, peer, away] = win.document.querySelectorAll<HTMLButtonElement>('[aria-label="节点环境"] button');
      expect(local.getAttribute('aria-pressed')).toBe('true');
      expect(local.textContent).toContain('本机直连');
      expect(peer.textContent).toContain('局域网直连');
      expect(away.textContent).toContain('离线');

      await selectModel('默认', 'pi:example/other');
      await act(async () => { peer.click(); });
      await act(async () => { await requests.get('config.models.get'); });
      expect(sent.get('config.models.get')).toEqual({});
      expect(modelTrigger('默认').dataset.selectedModel).toBe('pi:example/remote');
      expect(field('执行员').textContent).toContain('继承默认 · Pi · Remote');

      await selectModel('执行员', 'pi:example/peer');
      await act(async () => { win.document.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });
      await act(async () => { await requests.get('config.models.set'); });
      expect(JSON.parse(readFileSync(peerPath, 'utf8')).models).toEqual({
        default: { model: 'pi:example/remote' },
        worker: { model: 'pi:example/peer', reasoningEffort: 'medium' },
      });
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(config);

      const lastRead = requests.get('config.models.get');
      await act(async () => { away.click(); });
      expect(requests.get('config.models.get')).toBe(lastRead);
      expect(win.document.querySelector('[role="alert"]')?.textContent).toContain('离线');
      expect(win.document.querySelector('form')).toBeNull();

      await act(async () => { local.click(); });
      await act(async () => { await requests.get('config.models.get'); });
      expect(modelTrigger('默认').dataset.selectedModel).toBe('pi:example/local');
      expect(win.document.body.textContent).not.toContain('已应用');
    });
  });

  it('locks cached slots and refuses targeted saves when the selected RPC route fails', async () => {
    const config = { models: { default: { model: 'example/local' } } };
    await withModelSettingsView(config, () => [{ id: 'example/local' }, { id: 'example/next' }], async ({ win, selectModel, sent }) => {
      await selectModel('默认', 'pi:example/next');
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

  it('merges retired Bot keys into Bot when saving and preserves reasoningEffort and vision', async () => {
    const shared = { model: 'example/shared', vision: true, reasoningEffort: 'low', fallback: { model: 'example/backup', reasoningEffort: 'medium' } };
    const config = {
      models: {
        default: { model: 'example/general', reasoningEffort: 'high', vision: false },
        channelBot: shared,
        ticketBot: { model: 'example/ticket', reasoningEffort: 'low' },
      },
    };
    const list = () => [
      { id: 'example/general', displayName: 'General Model' },
      { id: 'example/channel', displayName: 'Channel Model' },
      { id: 'example/backup' },
    ];

    await withModelSettingsView(config, list, async ({ win, path, requests, sent, field, modelTrigger, selectModel }) => {
      const hint = '保存时会把旧的单据 Bot / 频道 Bot 配置合并到 Bot。';
      expect(field('Bot').textContent).toContain(hint);
      expect(modelTrigger('默认').dataset.selectedModel).toBe('pi:example/general');
      expect(modelTrigger('Bot').dataset.selectedModel).toBe('pi:example/shared');

      await selectModel('Bot', 'pi:example/channel');
      await act(async () => { win.document.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });
      await act(async () => { await requests.get('config.models.set'); });

      const chosen = { model: 'pi:example/channel', reasoningEffort: 'low', vision: true };
      expect(sent.get('config.models.set')).toEqual({
        models: { default: { model: 'pi:example/general', reasoningEffort: 'high', vision: false }, bots: chosen },
      });
      expect(JSON.parse(readFileSync(path, 'utf8')).models).toEqual({
        default: { model: 'pi:example/general', reasoningEffort: 'high', vision: false },
        bots: chosen,
      });
      expect(field('Bot').textContent).not.toContain(hint);
      expect(field('评审员').textContent).toContain('继承 Bot · Pi · Channel Model');
    });
  });

  it('preserves configured model ids missing from Pi options while saving another slot and keeps fallback chains intact', async () => {
    const chain = ['example/backup', 'acp:opencode/gpt-5'];
    const canonicalChain = ['pi:example/backup', 'opencode:gpt-5'];
    const config = {
      models: {
        default: { model: 'example/legacy-default', reasoningEffort: 'medium' },
        worker: { model: 'acp:agy/gemini-3-pro', reasoningEffort: 'high', fallbacks: chain },
      },
    };
    const list = () => [{ id: 'group/coding', displayName: 'Coding Group' }];

    await withModelSettingsView(config, list, async ({ win, path, requests, modelTrigger, selectModel }) => {
      expect(modelTrigger('默认').dataset.selectedModel).toBe('pi:example/legacy-default');
      expect(modelTrigger('默认').textContent).toContain('Pi · Legacy Default（当前配置）');
      expect(modelTrigger('执行员').dataset.selectedModel).toBe('agy:gemini-3-pro');

      await selectModel('规划员', 'pi:group/coding');
      await act(async () => { win.document.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });
      await act(async () => { await requests.get('config.models.set'); });

      expect(JSON.parse(readFileSync(path, 'utf8')).models).toEqual({
        default: { model: 'pi:example/legacy-default', reasoningEffort: 'medium' },
        worker: { model: 'agy:gemini-3-pro', reasoningEffort: 'high', fallbacks: canonicalChain },
        planner: { model: 'pi:group/coding', reasoningEffort: 'high' },
      });
    }, { local: fakeAcp });
  });

  it('refreshes the ACP model catalog together with the Pi catalog on 重新检测 without losing user drafts', async () => {
    let installed = false;
    let releaseAcp: (() => void) | undefined;
    const acp = async (): Promise<AcpDiscoveryResult> => {
      if (installed && releaseAcp === undefined) {
        await new Promise<void>(resolve => { releaseAcp = resolve; });
      }
      return installed ? fakeAcp() : {
        models: [],
        clients: [{ id: 'agy', displayName: 'Antigravity', available: false, modelsCount: 0 }],
      };
    };
    await withModelSettingsView({}, () => [{ id: 'example/general', isDefault: true }], async ({
      win, requests, sent, waitForRefresh, openModelOptions, selectModel, modelTrigger, closePopups,
    }) => {
      const refreshButton = () => Array.from(win.document.querySelectorAll('button')).find(button => /重新检测|正在检测/.test(button.textContent ?? ''))!;
      expect((await openModelOptions('执行员')).map(el => el.dataset.modelOption)).toEqual(['pi:example/general']);
      await closePopups();

      // User drafts a choice before background refresh completes; catalog-only update must not discard user's draft.
      await selectModel('规划员', 'pi:example/general');
      expect(modelTrigger('规划员').dataset.selectedModel).toBe('pi:example/general');

      installed = true;
      await act(async () => { refreshButton().click(); });
      await act(async () => { await requests.get('config.models.get'); });
      expect(sent.get('config.models.get')).toEqual({ refresh: true });
      expect(refreshButton().textContent).toBe('正在检测…');
      expect(refreshButton().disabled).toBe(true);

      releaseAcp?.();
      await waitForRefresh();
      expect(refreshButton().textContent).toBe('重新检测');
      expect(refreshButton().disabled).toBe(false);
      expect(modelTrigger('规划员').dataset.selectedModel).toBe('pi:example/general');

      const workerOptions = await openModelOptions('执行员');
      expect(workerOptions.map(el => el.dataset.modelOption)).toEqual(['pi:example/general', 'agy:gemini-3-pro', 'opencode:gpt-5-mini']);
      await closePopups();
      const botOptions = await openModelOptions('Bot');
      expect(botOptions.map(el => el.dataset.modelOption)).toEqual(['pi:example/general', 'agy:gemini-3-pro', 'opencode:gpt-5-mini']);
      expect(botOptions[1]?.getAttribute('aria-disabled')).toBe('true');
      await closePopups();
    }, { local: acp });
  });
});
