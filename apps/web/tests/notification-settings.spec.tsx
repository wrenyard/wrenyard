// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { WebNotificationControl } from '../src/renderer/pages/settings/components/WebNotificationControl';
import { apiFetch } from '../src/renderer/lib/web-transport';
import { webPreferencesKey } from '../src/renderer/lib/web-notifications';

vi.mock('../src/renderer/lib/web-transport', async () => ({
  ...await import('../src/renderer/lib/window-events'), apiFetch: vi.fn(),
}));

it('saves each notification switch as a whole group and syncs the selection to the daemon', async ({ onTestFinished }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('Notification', { permission: 'granted' });
  const subscription = {
    endpoint: 'https://web.push.apple.com/device', options: { applicationServerKey: new ArrayBuffer(65) },
    toJSON: () => ({ keys: {} }),
  };
  const pushManager = { getSubscription: async () => subscription };
  vi.stubGlobal('navigator', { serviceWorker: { register: async () => ({}), ready: Promise.resolve({ pushManager }) } });
  localStorage.setItem(webPreferencesKey, JSON.stringify({ 'notifications.enabled': true }));
  const saved: unknown[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path, options) => {
    if (path === '/api/push/status') return Response.json({ registered: true });
    if (path === '/api/push/vapid-public-key') return Response.json({ publicKey: 'A'.repeat(87) });
    if (path !== '/api/push/subscribe' || options?.method !== 'POST') throw new Error(`Unexpected request ${path}`);
    saved.push(JSON.parse(String(options.body)));
    return new Response(null, { status: 204 });
  });
  const root = createRoot(document.body);
  onTestFinished(async () => {
    await act(() => root.unmount());
    localStorage.clear();
    vi.unstubAllGlobals();
  });
  await act(async () => root.render(<WebNotificationControl enabled disabled={false} onChange={() => {}} />));
  const switches = [...document.querySelectorAll<HTMLElement>('[role="switch"]')];
  expect(switches.map(el => el.getAttribute('aria-label'))).toEqual(['需要我决策', '单据动态', 'Bot 与频道动态']);
  expect(switches.map(el => el.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
  const toggle = async (index: number, filters: string[]) => {
    await act(async () => {
      const synced = new Promise(resolve => window.addEventListener('web-push-change', resolve, { once: true }));
      switches[index].click();
      await synced;
    });
    expect(saved.at(-1)).toMatchObject({ filtersVersion: 7, filters });
    expect(JSON.parse(localStorage.getItem('wrenyard.web.notificationFilters')!)).toEqual(filters);
  };
  const tickets = ['done', 'in_review', 'blocked'];
  await toggle(1, ['review', 'ticket.escalated', 'rsi_update.failed', ...tickets]);
  await toggle(0, tickets);
  await toggle(2, [...tickets, 'channel.bot_message']);
  await toggle(1, ['channel.bot_message']);
  await toggle(2, []);
});
