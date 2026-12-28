// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerConnectorHandlers } from '../../daemon/lib/server/handlers/connector.mts';
import { RpcRouter } from '../../daemon/lib/server/rpc-router.mts';
import type { ConnectorManager } from '../../daemon/lib/daemon/services/bot-agents/connectors/manager.mts';
import { BotAlertSettings } from '../src/renderer/pages/settings/components/BotAlertSettings';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('@/renderer/lib/desktop', () => ({
  agentRequest: request,
}));

const SECRET_KEY = 'UiSecretBarkKey123456789';
const VALID_URL = `https://api.day.app/${SECRET_KEY}`;

let host: HTMLDivElement;
let root: Root;
let cache: QueryClient;
const inflight = new Set<Promise<unknown>>();

function track<T>(promise: Promise<T>): Promise<T> {
  inflight.add(promise);
  void promise.then(() => { inflight.delete(promise); }, () => { inflight.delete(promise); });
  return promise;
}

async function runAndFlush(action: () => void, queryClient: QueryClient = cache) {
  await act(async () => {
    action();
  });
  for (let i = 0; i < 20; i++) {
    if (inflight.size === 0 && queryClient.isFetching() === 0 && queryClient.isMutating() === 0) break;
    await act(async () => {
      if (inflight.size > 0) await Promise.allSettled([...inflight]);
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }
}

function setInput(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function findButton(label: string): HTMLButtonElement {
  const found = [...host.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.trim() === label);
  if (!found) throw new Error(`button not found: ${label}`);
  return found;
}

function isSwitchDisabled(el: HTMLElement): boolean {
  return el.getAttribute('aria-disabled') === 'true'
    || el.hasAttribute('data-disabled')
    || (el as HTMLButtonElement).disabled === true;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  notifyManager.setScheduler(queueMicrotask);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  inflight.clear();
  request.mockReset();
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  cache.clear();
  inflight.clear();
  notifyManager.setScheduler(defaultScheduler);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ST-4 & e1: BotAlertSettings Bark controls, persistence, and async feedback', () => {
  it('supports masked/plaintext toggle, switch toggle, validation, and sanitized async test feedback', async () => {
    let state = { app: true, connectors: {}, barkConfigured: false, barkEnabled: false };
    let testMode: 'ok' | 'http_error' | 'timeout' | 'leaky_error' | 'deferred' = 'ok';
    let resolveDeferred: ((value: { sent: true }) => void) | undefined;

    request.mockImplementation((method: string, params?: Record<string, unknown>) => track((async () => {
      if (method === 'agent.alerts.get') return state;
      if (method === 'connector.list') return { connectors: [] };
      if (method === 'agent.alerts.set') {
        if (params && 'barkUrl' in params) {
          const hasUrl = Boolean(params.barkUrl);
          state = { ...state, barkConfigured: hasUrl, barkEnabled: hasUrl };
        } else if (params && 'barkEnabled' in params) {
          state = { ...state, barkEnabled: Boolean(params.barkEnabled) };
        }
        return state;
      }
      if (method === 'agent.alerts.testBark') {
        if (testMode === 'deferred') {
          return await new Promise<{ sent: true }>(resolve => { resolveDeferred = resolve; });
        }
        if (testMode === 'ok') return { sent: true };
        if (testMode === 'http_error') throw new Error('Bark 服务返回 HTTP 503');
        if (testMode === 'timeout') throw new Error('Bark 推送请求超时（5 秒），请检查网络连接或服务地址');
        throw new Error(`unexpected ${VALID_URL}`);
      }
      throw new Error(`Unexpected method ${method}`);
    })()));

    await runAndFlush(() => root.render(
      <QueryClientProvider client={cache}>
        <BotAlertSettings />
      </QueryClientProvider>,
    ));

    const input = () => host.querySelector<HTMLInputElement>('input[aria-label="Bark 推送地址"]')!;
    const toggleVisibility = () => host.querySelector<HTMLButtonElement>('button[aria-label$="Bark 推送地址"]')!;
    const barkSwitch = () => host.querySelector<HTMLElement>('[role="switch"][aria-label="Bark 推送"]')!;

    // Default masked password input and disabled Bark switch before URL is saved.
    expect(input().type).toBe('password');
    expect(toggleVisibility().getAttribute('aria-pressed')).toBe('false');
    expect(isSwitchDisabled(barkSwitch())).toBe(true);
    expect(barkSwitch().getAttribute('aria-checked')).toBe('false');

    // Enter URL and toggle masked / plaintext visibility.
    await runAndFlush(() => setInput(input(), VALID_URL));
    expect(input().value).toBe(VALID_URL);
    expect(input().type).toBe('password');

    await runAndFlush(() => toggleVisibility().click());
    expect(input().type).toBe('text');
    expect(toggleVisibility().getAttribute('aria-pressed')).toBe('true');
    expect(toggleVisibility().getAttribute('aria-label')).toBe('隐藏 Bark 推送地址');

    await runAndFlush(() => toggleVisibility().click());
    expect(input().type).toBe('password');
    expect(toggleVisibility().getAttribute('aria-pressed')).toBe('false');

    // Invalid non-HTTPS non-loopback URL shows alert and disables actions.
    await runAndFlush(() => setInput(input(), `http://api.day.app/${SECRET_KEY}`));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('HTTPS');
    expect(findButton('保存并开启').disabled).toBe(true);
    expect(findButton('测试推送').disabled).toBe(true);

    // Valid URL -> test failure shows sanitized reason; leaky error falls back without exposing key.
    await runAndFlush(() => setInput(input(), VALID_URL));
    testMode = 'http_error';
    await runAndFlush(() => findButton('测试推送').click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Bark 服务返回 HTTP 503');

    testMode = 'leaky_error';
    await runAndFlush(() => findButton('测试推送').click());
    const alertText = host.querySelector('[role="alert"]')?.textContent ?? '';
    expect(alertText).toBe('测试失败，请检查 Bark 地址和网络连接。');
    expect(alertText).not.toContain(SECRET_KEY);

    // Save URL -> clears draft, masks input again, enables switch.
    await runAndFlush(() => toggleVisibility().click());
    expect(input().type).toBe('text');
    await runAndFlush(() => findButton('保存并开启').click());
    expect(input().value).toBe('');
    expect(input().type).toBe('password');
    expect(isSwitchDisabled(barkSwitch())).toBe(false);
    expect(barkSwitch().getAttribute('aria-checked')).toBe('true');

    // Toggle Bark switch off and back on.
    await runAndFlush(() => barkSwitch().click());
    expect(barkSwitch().getAttribute('aria-checked')).toBe('false');
    await runAndFlush(() => barkSwitch().click());
    expect(barkSwitch().getAttribute('aria-checked')).toBe('true');

    // Test saved URL shows in-flight loading state then async success feedback.
    testMode = 'deferred';
    await act(async () => {
      findButton('测试推送').click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(findButton('测试中…').disabled).toBe(true);
    await runAndFlush(() => { resolveDeferred?.({ sent: true }); });
    expect(host.querySelector('[role="status"]')?.textContent).toContain('测试通知已发送');

    // Timeout error shows sanitized timeout feedback.
    testMode = 'timeout';
    await runAndFlush(() => findButton('测试推送').click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('超时');
  });

  it('persists Bark config across remount/refresh via real RPC handlers and config.json', async ({ onTestFinished }) => {
    const dir = await mkdtemp(join(tmpdir(), 'bark-ui-e1-'));
    const configPath = join(dir, 'config.json');
    const logs: string[] = [];
    const connectors = { list: () => [] } as unknown as ConnectorManager;
    const rpc = new RpcRouter();
    registerConnectorHandlers(rpc, {
      connectors,
      configPath,
      log: (level, message, meta) => { logs.push(JSON.stringify({ level, message, meta })); },
    });

    onTestFinished(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    request.mockImplementation((method: string, params?: Record<string, unknown>) =>
      track(rpc.invoke(method, params ?? {}, { transport: 'ipc' })),
    );

    await runAndFlush(() => root.render(
      <QueryClientProvider client={cache}>
        <BotAlertSettings />
      </QueryClientProvider>,
    ));

    const input = host.querySelector<HTMLInputElement>('input[aria-label="Bark 推送地址"]')!;
    await runAndFlush(() => setInput(input, VALID_URL));
    await runAndFlush(() => findButton('保存并开启').click());

    expect(host.querySelector<HTMLElement>('[role="switch"][aria-label="Bark 推送"]')?.getAttribute('aria-checked')).toBe('true');

    // Simulate page reload with a fresh QueryClient and full remount.
    await act(async () => { root.unmount(); });
    cache.clear();
    const freshCache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(host);
    await runAndFlush(() => root.render(
      <QueryClientProvider client={freshCache}>
        <BotAlertSettings />
      </QueryClientProvider>,
    ), freshCache);

    const sw = host.querySelector<HTMLElement>('[role="switch"][aria-label="Bark 推送"]')!;
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(isSwitchDisabled(sw)).toBe(false);
    expect(findButton('清空地址')).not.toBeNull();

    // Test delivery succeeds against stubbed Bark endpoint.
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ code: 200, message: 'success' })));
    await runAndFlush(() => findButton('测试推送').click(), freshCache);
    expect(host.querySelector('[role="status"]')?.textContent).toContain('测试通知已发送');

    // Test delivery error displays sanitized reason without leaking secret key.
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response('down', { status: 502 })));
    await runAndFlush(() => findButton('测试推送').click(), freshCache);
    const alertText = host.querySelector('[role="alert"]')?.textContent ?? '';
    expect(alertText).toBe('Bark 服务返回 HTTP 502');
    expect(alertText).not.toContain(SECRET_KEY);

    expect(logs.join('\n')).not.toContain(SECRET_KEY);
    expect(host.textContent).not.toContain(SECRET_KEY);
    freshCache.clear();
  });
});
