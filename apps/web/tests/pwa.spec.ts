import { defaultNotificationKinds, notificationKindGroups } from '@wrenyard/protocol/web-push';
import { expect, it, vi } from 'vitest';

it('upgrades each previous browser default and preserves explicit filters after saving', async () => {
  const { notificationFilters, saveFilters } = await import('../src/renderer/lib/web-notifications');
  const settings = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => settings.get(k) ?? null, setItem: (k: string, v: string) => settings.set(k, v) });
  try {
    const key = 'wrenyard.web.notificationFilters';
    const previous = ['ticket.escalated', 'rsi_update.failed', 'blocked', 'done', 'in_review', 'channel.bot_message'];
    const original = previous.filter(kind => kind !== 'channel.bot_message');
    settings.set(key, JSON.stringify(original));
    expect(notificationFilters()).toEqual(defaultNotificationKinds);
    settings.clear();
    settings.set(`${key}.v2`, JSON.stringify(previous));
    expect(notificationFilters()).toEqual(defaultNotificationKinds);
    settings.clear();
    settings.set(`${key}.v2`, JSON.stringify(original));
    expect(notificationFilters()).toEqual([...defaultNotificationKinds, ...notificationKindGroups.tickets]);
    // The canonical v4 list takes precedence over older legacy keys.
    settings.set(key, JSON.stringify(['done']));
    settings.set(`${key}Version`, '4');
    expect(notificationFilters()).toEqual(notificationKindGroups.tickets);
    settings.set(key, JSON.stringify(['in_progress', 'blocked', 'resource.peak']));
    settings.set(`${key}Version`, '5');
    expect(notificationFilters()).toEqual(notificationKindGroups.tickets);
    const v7 = ['review', 'ticket.escalated', 'rsi_update.failed'];
    settings.set(key, JSON.stringify([...v7, 'done']));
    settings.set(`${key}Version`, '6');
    expect(notificationFilters()).toEqual(defaultNotificationKinds);
    settings.set(key, JSON.stringify(v7));
    settings.set(`${key}Version`, '7');
    expect(notificationFilters()).toEqual(defaultNotificationKinds);
    settings.set(key, JSON.stringify([...notificationKindGroups.decisions, ...notificationKindGroups.system_critical]));
    settings.set(`${key}Version`, '8');
    expect(notificationFilters()).toEqual(defaultNotificationKinds);
    expect(settings.get(`${key}Version`)).toBe('9');
    expect(JSON.parse(settings.get(key)!)).toEqual(defaultNotificationKinds);
    settings.set(`${key}Version`, '8');
    settings.set(key, '[]');
    expect(notificationFilters()).toEqual([]);
    saveFilters([...notificationKindGroups.decisions]);
    expect(notificationFilters()).toEqual(notificationKindGroups.decisions);
  } finally { vi.unstubAllGlobals(); }
});

it('shows a notification on a focused page and applies the saved filter', async () => {
  const { saveFilters, showOnline } = await import('../src/renderer/lib/web-notifications');
  const window = new EventTarget();
  const settings = new Map<string, string>();
  vi.stubGlobal('window', Object.assign(window, { Notification: { permission: 'granted' } }));
  vi.stubGlobal('Notification', { permission: 'granted' });
  vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true });
  vi.stubGlobal('localStorage', { getItem: (key: string) => settings.get(key) ?? null, setItem: (key: string, value: string) => settings.set(key, value) });
  const notices: unknown[] = [];
  window.addEventListener('web-notification', event => notices.push((event as CustomEvent).detail));
  try {
    const done = { id: 'done', kind: 'done', title: 'TKT-1 · 已完成', body: 'Export', tag: 'ticket:TKT-1', url: '/tasks?ticket=TKT-1' } as const;
    await showOnline(done);
    expect(notices).toEqual([]);
    saveFilters([...notificationKindGroups.tickets]);
    await showOnline(done);
    saveFilters([]);
    await showOnline({ ...done, id: 'later' });
    expect(notices).toEqual([{ id: 'done', level: 'info', title: 'TKT-1 · 已完成', body: 'Export' }]);
  } finally { vi.unstubAllGlobals(); }
});

// PUSH_1c serves the app from a real Vite dev server, which starts an esbuild child process: see pwa.e2e.ts.
