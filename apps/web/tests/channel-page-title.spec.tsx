// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Source: mobile conversation duplicate title report (2026-12-12).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { MobileTopBar } from '../src/renderer/app/mobile/MobileTopBar';
import { WorkspacePage } from '../src/renderer/app/WorkspacePage';
import type { Workspace } from '../src/renderer/app/useWorkspace';
import { ColumnPageProvider } from '../src/renderer/lib/column-header';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { ChannelsPage } from '../src/renderer/pages/channels/ChannelsPage';

vi.mock('../src/renderer/lib/desktop', async importOriginal => ({
  ...await importOriginal<typeof import('../src/renderer/lib/desktop')>(),
  agentRequest: async () => ({ events: [], lastSeq: 0, activeRuns: [] }),
  shell: {
    channel: { message: { list: async () => ({ messages: [], threads: [], activeRuns: [] }) } },
    ticket: { runtime: {} },
    getPreferences: async () => ({ session: { sendKey: 'enter' } }),
  },
}));

async function mountConversation(page: 'channel' | 'dm', layout: ShellLayout) {
  const bot = { id: 'helper', name: '需求助手', enabled: true, location: 'workspace' };
  const channel = { id: 'design', name: 'Design', topic: 'Review layouts', ownerBotId: bot.id, memberBotIds: [bot.id] };
  const workspace = { location: { page }, selectedId: page === 'channel' ? channel.id : bot.id, generation: 1,
    channels: { data: { channels: [channel] } }, bots: { data: { bots: [bot] } } } as unknown as Workspace;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  onTestFinished(async () => {
    await act(() => root.unmount());
    host.remove();
    cache.clear();
    vi.unstubAllGlobals();
  });
  await act(async () => root.render(<QueryClientProvider client={cache}><LayoutProvider value={layout}>
    {layout === 'compact' && <MobileTopBar page={page} canBack />}
    <ColumnPageProvider page={page}>
      {page === 'channel' ? <ChannelsPage workspace={workspace} /> : <WorkspacePage page="dm" workspace={workspace} />}
    </ColumnPageProvider>
  </LayoutProvider></QueryClientProvider>));
  return host;
}

it.each([['channel', 'Design'], ['dm', '需求助手']] as const)('shows the compact %s title only in the mobile top bar', async (page, name) => {
  const host = await mountConversation(page, 'compact');
  expect(host.querySelector('[data-mobile-title] h1 button')?.textContent).toBe(name);
  expect(host.querySelector('[data-column-header]')).toBeNull();
  const body = host.querySelector(`[data-page="${page}"]`)!;
  expect([...body.querySelectorAll('h1, h2, button')].map(el => el.textContent).join('')).not.toContain(name);
});

it('keeps the desktop channel heading, topic and owner in the column header', async () => {
  const host = await mountConversation('channel', 'regular');
  const header = host.querySelector('[data-column-header]')!;
  expect(header.querySelector('h1')?.textContent).toBe('Design');
  expect(header.textContent).toContain('Review layouts');
  expect(header.textContent).toContain('需求助手');
});

it('keeps one bot profile trigger and search button without settings button in the desktop DM header', async () => {
  const host = await mountConversation('dm', 'regular');
  const profileButtons = host.querySelectorAll('[aria-label="查看 需求助手 的档案"]');
  expect(profileButtons).toHaveLength(1);
  expect(profileButtons[0].closest('[data-column-header]')).not.toBeNull();
  const searchButtons = host.querySelectorAll('[aria-label="搜索聊天记录"]');
  expect(searchButtons).toHaveLength(1);
  expect(searchButtons[0].closest('[data-column-header]')).not.toBeNull();
  expect(host.querySelectorAll('[aria-label="打开 需求助手 的设置"]')).toHaveLength(0);
});
