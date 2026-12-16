// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Window as TestWindow } from 'happy-dom';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const root = document.documentElement;
const device = (window as unknown as TestWindow).happyDOM.settings.device;
let shell: typeof import('../src/renderer/lib/desktop').shell;
let preferencesKey: string;

beforeAll(async () => {
  // The appearance works offline. Keep the connection probe off the host network.
  vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
  ({ webPreferencesKey: preferencesKey } = await import('../src/renderer/lib/web-notifications'));
  localStorage.setItem(preferencesKey, JSON.stringify({
    'appearance.theme': 'neutral',
    'appearance.colorMode': 'dark',
    'appearance.motion': 'reduce',
    'appearance.zoom': 120,
    'session.sendKey': 'mod-enter',
  }));
  localStorage.setItem('wrenyard:theme', 'paper');
  document.head.innerHTML = '<meta name="theme-color" content="#fafafa">';
  document.head.appendChild(document.createElement('style')).textContent = readFileSync(
    join(import.meta.dirname, '../src/renderer/tokens.css'), 'utf8',
  );
  await import('../src/renderer/appearance-boot');
  ({ shell } = await import('../src/renderer/lib/desktop'));
});

afterAll(async () => {
  const { transport } = await import('../src/renderer/lib/node-transport');
  transport.stop();
  await transport.refresh();
  vi.unstubAllGlobals();
});

// Single-palette appearance spec §7 A: opening an existing browser profile.
it('applies the saved preferences on startup when retired theme values are present', async () => {
  const preferences = await shell.getPreferences();
  expect(preferences).toMatchObject({
    appearance: { colorMode: 'dark', motion: 'reduce', zoom: 120 },
    session: { sendKey: 'mod-enter' },
  });
  expect(preferences).not.toHaveProperty('general');
  expect(preferences.appearance).not.toHaveProperty('theme');
  expect(root.hasAttribute('data-theme')).toBe(false);
  expect(root.classList.contains('dark')).toBe(true);
  expect(root.dataset.motion).toBe('reduce');
  expect(root.style.zoom).toBe('1.2');
  expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe('#0d0d10');
  expect(localStorage.getItem('wrenyard:theme')).toBe('paper');
});

// Single-palette appearance spec §7 A: live changes to the OS appearance.
it('follows system color changes and honors explicit light and dark modes', async () => {
  function setSystemColorMode(mode: 'light' | 'dark') {
    device.prefersColorScheme = mode;
    // Happy DOM re-evaluates media queries on resize.
    window.dispatchEvent(new Event('resize'));
  }

  await shell.setPreference('appearance.colorMode', 'light');
  expect(root.classList.contains('dark')).toBe(false);
  setSystemColorMode('dark');
  expect(root.classList.contains('dark')).toBe(false);

  setSystemColorMode('light');
  await shell.setPreference('appearance.colorMode', 'system');
  expect(root.classList.contains('dark')).toBe(false);
  setSystemColorMode('dark');
  expect(root.classList.contains('dark')).toBe(true);
  setSystemColorMode('light');
  expect(root.classList.contains('dark')).toBe(false);

  await shell.setPreference('appearance.colorMode', 'dark');
  expect(root.classList.contains('dark')).toBe(true);
});
