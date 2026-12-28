// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// External conversation read-only UI and bot connection settings contract.
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AgentConnectorSummary, AgentPermissionsListResult } from '@wrenyard/protocol/agent';
import type { ChannelMessage, ChannelRecord } from '@wrenyard/protocol/channel';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceBridge } from '../src/workspace-bridge';
import { ChannelDirectory } from '../src/renderer/app/ChannelDirectory';
import { MobileChannelList } from '../src/renderer/app/mobile/MobileChannelList';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { ChannelConversation } from '../src/renderer/pages/channels/ChannelConversation';
import { BotSettings } from '../src/renderer/pages/settings/components/BotSettings';

const { agentRequestMock } = vi.hoisted(() => ({ agentRequestMock: vi.fn() }));
vi.mock('@/renderer/lib/desktop', () => ({
  agentRequest: agentRequestMock,
  onAppearanceChanged: () => () => {},
  onDaemonChanged: () => () => {},
  onPreferencesChanged: () => () => {},
  onViewChanged: () => () => {},
  shell: {
    initialAppearance: { dark: false, reduceMotion: false },
    getPreferences: vi.fn(async () => ({
      appearance: { colorMode: 'light', motion: 'system', zoom: 100 },
      session: { sendKey: 'enter' },
      notifications: { enabled: false },
    })),
    onPreferencesChanged: () => () => {},
    navigate: vi.fn(async () => {}),
  },
}));

const NOW = '2026-12-12T10:00:00.000Z';

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let cache: QueryClient;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  notifyManager.setScheduler(queueMicrotask);
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  await act(() => root.unmount());
  notifyManager.setScheduler(defaultScheduler);
  cache.clear();
  container.remove();
  agentRequestMock.mockReset();
  vi.unstubAllGlobals();
});

async function render(node: React.ReactNode) {
  await act(async () => {
    root.render(<QueryClientProvider client={cache}><LayoutProvider layout="desktop">{node}</LayoutProvider></QueryClientProvider>);
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

describe('ST-4: external conversation read-only UI and bot connection settings', () => {
  it('ST-2: ignores legacy external DM and group entries on desktop and mobile, including their unread dots', async () => {
    const projectChannel: ChannelRecord = {
      id: 'ch-proj', name: 'demo', rootProject: 'demo', ownerBotId: 'demo-bot', memberBotIds: ['demo-bot'], createdAt: NOW,
    };
    const extDm: ChannelRecord = {
      id: 'ch-ext-dm', name: 'Alice',
      external: { connectorId: 'mock-main', platform: 'mock', chatType: 'dm', chatId: 'dm-alice' },
      ownerBotId: 'helper', memberBotIds: ['helper'], createdAt: NOW,
    };
    const extGroup: ChannelRecord = {
      id: 'ch-ext-group', name: '需求讨论群',
      external: { connectorId: 'mock-main', platform: 'mock', chatType: 'group', chatId: 'grp-1', chatTitle: '需求讨论群' },
      ownerBotId: 'helper', memberBotIds: ['helper'], createdAt: NOW,
    };
    const onSelect = vi.fn();
    const legacyList = { externalChannels: [extDm, extGroup] };

    await render(
      <ChannelDirectory
        page="channel"
        selectedId={extDm.id}
        channels={[projectChannel]}
        {...legacyList}
        unreadChannelIds={[extDm.id, extGroup.id]}
        bots={[{ id: 'helper', name: '需求助手', primary: true }]}
        channelsFailed={false}
        botsFailed={false}
        onSelect={onSelect}
      />,
    );

    const channelsSection = container.querySelector('section[aria-label="Channels"]')!;
    const dmSection = container.querySelector('section[aria-label="机器人"]')!;
    expect(channelsSection.textContent).toContain('demo');
    expect(container.textContent).not.toContain('Alice');
    expect(container.textContent).not.toContain('需求讨论群');
    expect(container.querySelector('[data-external-channel]')).toBeNull();
    expect(container.querySelector('[role="group"]')).toBeNull();

    // Collapsing DM must not reveal an unread dot caused only by legacy external entries.
    await act(async () => { dmSection.querySelector<HTMLButtonElement>('button')!.click(); });
    expect(dmSection.querySelector('[aria-label="有未读频道"]')).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();

    await render(
      <MobileChannelList
        channels={[projectChannel]}
        {...legacyList}
        unreadChannelIds={[extDm.id, extGroup.id]}
        bots={[{ id: 'helper', name: '需求助手' }]}
        selectedId={extDm.id}
        selectedPage="channel"
        onSelect={onSelect}
      />,
    );
    expect(container.textContent).toContain('demo');
    expect(container.textContent).toContain('需求助手');
    expect(container.textContent).not.toContain('Alice');
    expect(container.textContent).not.toContain('需求讨论群');
    expect(container.querySelector('[data-unread]')).toBeNull();
  });

  it('renders an external conversation read-only without any composer input and marks expired undelivered replies', async () => {
    const extChannel: ChannelRecord = {
      id: 'ch-ext-dm',
      name: 'Alice',
      external: { connectorId: 'mock-main', platform: 'mock', chatType: 'dm', chatId: 'dm-alice' },
      ownerBotId: 'helper',
      memberBotIds: ['helper'],
      createdAt: NOW,
    };
    const messages: ChannelMessage[] = [
      { id: 'ext-in:1', channelId: extChannel.id, authorId: 'ext:ext-alice', authorName: 'Alice', authorKind: 'user', text: '想加一个导出按钮', createdAt: NOW },
      { id: 'bot-reply:1', channelId: extChannel.id, authorId: 'helper', authorKind: 'bot', text: '好的，我先记下这个需求。', deliveryError: '连接断开超过 24 小时未送达，已放弃补发。', createdAt: '2026-12-12T10:01:00.000Z' },
    ];
    const api = {
      message: { list: vi.fn(async () => ({ messages, threads: [], activeRuns: [] })), post: vi.fn() },
      thread: { list: vi.fn(), reply: vi.fn() },
      card: { action: vi.fn(), post: vi.fn() },
      attachment: { upload: vi.fn() },
    } as unknown as WorkspaceBridge['channel'];

    await render(
      <ChannelConversation
        api={api}
        generation={1}
        channel={extChannel}
        members={[{ id: 'helper', name: '需求助手' }]}
      />,
    );

    await vi.waitFor(() => {
      expect(container.textContent).toContain('想加一个导出按钮');
      expect(container.textContent).toContain('好的，我先记下这个需求。');
    });

    expect(container.querySelectorAll('textarea, input, [contenteditable="true"]')).toHaveLength(0);
    expect(container.querySelector('[aria-label="在 Thread 中回复"]')).toBeNull();
    expect(container.textContent).toContain('只读');
    expect(container.textContent).toContain('未送达');
    expect(container.textContent).toContain('24 小时');
  });

  it('shows connector platform, status, disconnect reason and rejected member in BotSettings without any credentials', async () => {
    const SECRET_CRED = 'super-secret-value-must-never-render';
    const helper = {
      id: 'helper', name: '需求助手', location: 'workspace' as const, enabled: true, primary: true,
      status: 'idle' as const, directory: '/bots/helper', tools: [], queued: 0,
    };
    let currentConnector: AgentConnectorSummary = {
      id: 'mock-main',
      platform: 'mock',
      status: 'connected',
    };
    agentRequestMock.mockImplementation((method: string) => {
      if (method === 'agent.permissions.list') {
        return Promise.resolve({ bots: [{ bot: helper, permissions: ['ticket'] }] } satisfies AgentPermissionsListResult);
      }
      if (method === 'connector.list') {
        // A credential value riding along with the list must never reach the page.
        const connector = { ...currentConnector, botId: 'helper', members: [], enabled: true, credentialsConfigured: { secret: true }, credentials: { secret: SECRET_CRED } };
        return Promise.resolve({ connectors: [connector] });
      }
      if (method === 'agent.get') return Promise.resolve({ bot: helper, config: '{}', identity: '' });
      if (method === 'agent.memory.list') return Promise.resolve({ files: [] });
      throw new Error(`Unexpected method ${method}`);
    });

    await render(<BotSettings />);
    await vi.waitFor(() => {
      const section = container.querySelector('[data-section="external-connectors"]');
      expect(section).not.toBeNull();
      expect(section!.textContent).toContain('模拟平台');
      expect(section!.textContent).toContain('已连接');
      for (const retired of ['授权档位', '可见项目']) expect(section!.textContent).not.toContain(retired);
    });
    expect(container.textContent).not.toContain(SECRET_CRED);

    // Transition to disconnected with reason and lastRejectedMemberId.
    currentConnector = {
      id: 'mock-main',
      platform: 'mock',
      status: 'disconnected',
      reason: '长连接认证失败，请重新核对配置',
      lastRejectedMemberId: 'ext-unknown-01',
    };
    await act(async () => {
      await cache.invalidateQueries({ queryKey: ['connectors'] });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    await vi.waitFor(() => {
      const section = container.querySelector('[data-section="external-connectors"]')!;
      expect(section.textContent).toContain('已断开');
      expect(section.textContent).toContain('长连接认证失败，请重新核对配置');
      expect(section.textContent).toContain('ext-unknown-01');
    });
    expect(container.textContent).not.toContain(SECRET_CRED);
  });

  it('ST-2: does not render a project Bot’s legacy external conversations under its project channel', async () => {
    const projectChannel: ChannelRecord = {
      id: 'ch-proj', name: 'demo', rootProject: 'demo', ownerBotId: 'demo-bot', memberBotIds: ['demo-bot'], createdAt: NOW,
    };
    const standalone: ChannelRecord = {
      id: 'ch-ops', name: 'internal-ops', ownerBotId: 'helper', memberBotIds: ['helper'], createdAt: NOW,
    };
    const extOfProjectBot: ChannelRecord = {
      id: 'ch-ext-proj', name: 'Alice',
      external: { connectorId: 'mock-main', platform: 'mock', chatType: 'dm', chatId: 'dm-alice' },
      ownerBotId: 'demo-bot', memberBotIds: ['demo-bot'], createdAt: NOW,
    };
    const extOfHelper: ChannelRecord = {
      id: 'ch-ext-helper', name: 'Bob',
      external: { connectorId: 'mock-helper', platform: 'mock', chatType: 'dm', chatId: 'dm-bob' },
      ownerBotId: 'helper', memberBotIds: ['helper'], createdAt: NOW,
    };
    const onSelect = vi.fn();

    await render(
      <ChannelDirectory
        page="channel"
        selectedId={extOfProjectBot.id}
        channels={[projectChannel, standalone]}
        {...{ externalChannels: [extOfProjectBot, extOfHelper] }}
        unreadChannelIds={[extOfProjectBot.id, extOfHelper.id]}
        bots={[{ id: 'helper', name: '需求助手', primary: true }]}
        channelsFailed={false}
        botsFailed={false}
        onSelect={onSelect}
      />,
    );

    // Only the real channels and Bot rows remain, even when an old node supplies external entries.
    const channelsSection = container.querySelector('section[aria-label="Channels"]')!;
    const rows = [...channelsSection.querySelectorAll(':scope > div > button[title]')].map(button => button.textContent);
    expect(rows).toEqual(['demo', 'internal-ops']);
    expect(container.textContent).not.toContain('Alice');
    expect(container.textContent).not.toContain('Bob');
    expect(container.querySelector('[data-external-channel]')).toBeNull();
    expect(container.querySelector('[role="group"]')).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();

    // The ledger view itself remains read-only when opened from an existing location.
    const messages: ChannelMessage[] = [
      { id: 'ext-in:1', channelId: extOfProjectBot.id, authorId: 'ext:ext-alice', authorName: 'Alice', authorKind: 'user', text: '给我建一个任务', createdAt: NOW },
      { id: 'bot-reply:1', channelId: extOfProjectBot.id, authorId: 'demo-bot', authorKind: 'bot', text: '已建单 TK-1。', createdAt: '2026-12-12T10:01:00.000Z' },
    ];
    const api = {
      message: { list: vi.fn(async () => ({ messages, threads: [], activeRuns: [] })), post: vi.fn() },
      thread: { list: vi.fn(), reply: vi.fn() },
      card: { action: vi.fn(), post: vi.fn() }, attachment: { upload: vi.fn() },
    } as unknown as WorkspaceBridge['channel'];
    await render(
      <ChannelConversation
        api={api}
        generation={1}
        channel={extOfProjectBot}
        members={[{ id: 'demo-bot', name: 'demo-bot' }]}
      />,
    );
    await vi.waitFor(() => {
      expect(container.textContent).toContain('给我建一个任务');
      expect(container.textContent).toContain('已建单 TK-1。');
    });
    expect(container.querySelectorAll('textarea, input, [contenteditable="true"]')).toHaveLength(0);
    expect(container.querySelector('[aria-label="在 Thread 中回复"]')).toBeNull();
    expect(container.querySelector('[data-readonly-notice]')!.textContent).toContain('仅支持只读查看');
  });
});
