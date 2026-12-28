import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createServer } from 'vite';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, vi } from 'vitest';
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite.ts';

async function verifyManifest() {
  const vite = await createServer({ configFile: fileURLToPath(new URL('../vite.web.config.ts', import.meta.url)), optimizeDeps: { noDiscovery: true, include: [] }, server: { host: '127.0.0.1', port: 0 } });
  try {
    await vite.listen();
    const base = vite.resolvedUrls!.local[0]!;
    const html = await (await fetch(base)).text();
    expect(html).toMatch(/<link rel="manifest" href="\/manifest.webmanifest" crossorigin="use-credentials"/);
    const manifest = await (await fetch(new URL('/manifest.webmanifest', base))).json();
    expect(manifest).toMatchObject({ display: 'standalone', scope: '/', start_url: '/' });
    // MTB_1b: Safari and the installed PWA start with the default shell surface.
    const tokens = await readFile(new URL('../src/renderer/tokens.css', import.meta.url), 'utf8');
    const defaultShell = tokens.match(/--surface-shell:\s*(#[\da-f]+);/)![1];
    expect(defaultShell).toBe('#fafafa');
    expect(manifest).toMatchObject({ theme_color: defaultShell, background_color: defaultShell });
    expect(html).toContain(`<meta name="theme-color" content="${defaultShell}">`);
    expect(html).toMatch(/<meta name="viewport" content="[^"]*viewport-fit=cover/);
    expect(html).toMatch(/<meta name="apple-mobile-web-app-capable" content="yes"/);
    expect(html).toMatch(/<meta name="mobile-web-app-capable" content="yes"/);
    expect(html).toMatch(/<meta name="apple-mobile-web-app-status-bar-style" content="default"/);
    for (const icon of manifest.icons) {
      const bytes = Buffer.from(await (await fetch(new URL(icon.src, base))).arrayBuffer());
      expect(`${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`).toBe(icon.sizes);
    }
    const sw = await fetch(new URL('/sw.js', base));
    expect(sw.headers.get('Content-Type')).toContain('javascript');
  } finally { await vite.close(); }
}

async function verifyControls() {
  const { WebNotificationControl } = await import('../src/renderer/pages/settings/components/WebNotificationControl');
  vi.stubGlobal('window', { location: { protocol: 'https:' } });
  vi.stubGlobal('localStorage', { getItem: () => null });
  try {
    vi.resetModules();
    const { SETTINGS_REGISTRY } = await import('../src/renderer/pages/settings/model/registry');
    const definition = SETTINGS_REGISTRY.find(row => row.id === 'notifications.enabled')!;
    expect(definition.default).toBe(false);
    expect(definition.title).toBe('开启系统通知');
    const html = renderToStaticMarkup(createElement(WebNotificationControl, { enabled: false, disabled: false, onChange() {} }));
    expect(html).toContain('aria-label="开启系统通知"');
    expect(html).not.toContain('开始执行');
    expect(html).not.toContain('算力告警');
    expect(html).not.toContain('<legend');
    for (const label of ['出现决策卡、单据升级或需要我验收时提醒', '系统严重故障', '成果与缺陷完成', '用户故事完成或独立缺陷修复时提醒', '系统性能瓶颈', '任务完成、故事下的缺陷修复、史诗完成或单据阻塞时提醒', '频道中 Bot 回复或汇报进展时提醒', '浏览器权限', 'Daemon 订阅', '最近投递', '发送测试通知']) expect(html).toContain(label);
  } finally { vi.unstubAllGlobals(); }
}

async function verifyWorker() {
  const origin = 'https://app.example.org';
  const message = { id: 'transition-1', title: 'Review', tag: 'ticket:TKT-1', url: '/board?ticket=TKT-1' };
  const displayed: NotificationOptions[] = [];
  const opened: string[] = [];
  let focus = 0;
  const client = { url: origin + '/', focused: false, visibilityState: 'visible', focus: () => { focus++; },
    async navigate(url: string) { this.url = url; return this; } };
  const windows = [client];
  type WorkerEvent = { waitUntil(work: Promise<unknown>): void } & Record<string, unknown>;
  const handlers = new Map<string, (event: WorkerEvent) => void>();
  runInNewContext(await readFile(new URL('../web-public/sw.js', import.meta.url), 'utf8'), { URL, self: {
    location: { origin }, addEventListener: (name: string, fn: (event: WorkerEvent) => void) => handlers.set(name, fn),
    clients: { matchAll: () => windows, openWindow: (url: string) => opened.push(url) },
    registration: { getNotifications: ({tag}: {tag: string}) => displayed.filter(item => item.tag === tag),
      showNotification: (_: string, options: NotificationOptions) => displayed.push(options) },
  } });
  function dispatch(name: string, event: Record<string, unknown>) {
    let work: Promise<unknown> | undefined;
    handlers.get(name)!({ ...event, type: name, waitUntil: pending => { work = pending; } });
    return work;
  }
  const push = () => dispatch('push', { data: { json: () => message } });
  const online = () => dispatch('message', { origin, data: { type: 'web.notification', notification: message } });
  client.focused = true; await online(); expect(displayed).toHaveLength(0);
  client.focused = false;
  await Promise.all([push(), online()]);
  expect(displayed).toHaveLength(1);
  const test = { id: 'test-notification', kind: 'test', title: 'Test notification', tag: 'test:test-notification', url: '/settings' };
  client.focused = true;
  await dispatch('push', { data: { json: () => test } });
  expect(displayed.map(item => item.tag)).toEqual([message.tag, test.tag]);
  const notification = { data: displayed[0]!.data, close() {} };
  await dispatch('notificationclick', { notification });
  expect(client.url).toBe(origin + message.url); expect(focus).toBe(1);
  windows.pop();
  await dispatch('notificationclick', { notification });
  expect(opened).toEqual([origin + message.url]);
}

// PUSH_1c serves the app from a real Vite dev server, which starts an esbuild child process; the other cases are
// in pwa.spec.ts.
defineSpecSuite({ name: 'Installable web notifications', features: [feature('Browser app', [
  rule('notifications', 'Install, opt in and navigate from notifications', [example('PUSH_1c', 'Serves PWA assets and handles notification controls, deduplication and clicks')]),
])] }, { async verify_PUSH_1c() { await verifyManifest(); await verifyControls(); await verifyWorker(); } });
