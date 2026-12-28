// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// L1 component tests for PlatformIcon and L2 integration tests across settings and external channels.
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConnectorRecord } from '@wrenyard/protocol/agent';
import type { ChannelRecord } from '@wrenyard/protocol/channel';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MobileTopBar } from '../src/renderer/app/mobile/MobileTopBar';
import type { Workspace } from '../src/renderer/app/useWorkspace';
import {
  PLATFORM_ICON_SIZES,
  PlatformIcon,
  resolvePlatformIconId,
  type KnownPlatformIconId,
  type PlatformIconSize,
} from '../src/renderer/components/platform-icon';
import { ColumnPageProvider } from '../src/renderer/lib/column-header';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { ChannelsPage } from '../src/renderer/pages/channels/ChannelsPage';
import { BotAlertSettings } from '../src/renderer/pages/settings/components/BotAlertSettings';
import { ConnectorsSection } from '../src/renderer/pages/settings/components/ConnectorSettings';

const { agentRequestMock, channelGetMock, messageListMock } = vi.hoisted(() => ({
  agentRequestMock: vi.fn(),
  channelGetMock: vi.fn(),
  messageListMock: vi.fn(),
}));

vi.mock('@/renderer/lib/desktop', async importOriginal => ({
  ...await importOriginal<typeof import('@/renderer/lib/desktop')>(),
  agentRequest: agentRequestMock,
  shell: {
    initialAppearance: { dark: false, reduceMotion: false },
    channel: {
      get: channelGetMock,
      message: { list: messageListMock, post: vi.fn() },
      thread: { list: vi.fn(), reply: vi.fn() },
      card: { action: vi.fn(), post: vi.fn() },
      attachment: { upload: vi.fn() },
    },
    ticket: { runtime: {} },
    getPreferences: vi.fn(async () => ({ session: { sendKey: 'enter' } })),
    onPreferencesChanged: () => () => {},
  },
}));

const KNOWN_PLATFORMS: readonly { id: KnownPlatformIconId; aliases: readonly string[] }[] = [
  { id: 'telegram', aliases: ['telegram', 'Telegram', 'TG', ' tg '] },
  { id: 'wecom', aliases: ['wecom', 'WeCom', 'wechat-work', 'wechat_work', 'wxwork', 'qywx', '企业微信'] },
  { id: 'slack', aliases: ['slack', 'Slack'] },
  { id: 'discord', aliases: ['discord', 'Discord'] },
];

describe('L1: PlatformIcon', () => {
  it('resolves built-in platforms and aliases, falling back to generic for unknown inputs', () => {
    for (const entry of KNOWN_PLATFORMS) {
      for (const alias of entry.aliases) {
        expect(resolvePlatformIconId(alias)).toBe(entry.id);
      }
    }
    expect(resolvePlatformIconId('mock')).toBe('generic');
    expect(resolvePlatformIconId('feishu')).toBe('generic');
    expect(resolvePlatformIconId('')).toBe('generic');
    expect(resolvePlatformIconId(undefined)).toBe('generic');
    expect(resolvePlatformIconId(null)).toBe('generic');
  });

  it('renders pure inline brand SVGs with expected brand colors and zero external URLs', () => {
    const innerMarkups = new Set<string>();
    for (const id of [...KNOWN_PLATFORMS.map(item => item.id), 'generic'] as const) {
      const html = renderToStaticMarkup(<PlatformIcon platform={id} />);
      expect(html).toContain(`data-platform-icon="${id}"`);
      expect(html).toContain('data-platform-variant="brand"');
      expect(html).toContain('data-platform-size="md"');
      expect(html).toContain('viewBox="0 0 24 24"');
      expect(html).toContain(`width="${PLATFORM_ICON_SIZES.md}"`);
      expect(html).toContain(`height="${PLATFORM_ICON_SIZES.md}"`);
      expect(html).toContain('aria-hidden="true"');
      expect(html).not.toContain('role="img"');
      // Pure inline SVG without external image/network references (ignoring the standard SVG xmlns URI).
      const withoutXmlns = html.replace('xmlns="http://www.w3.org/2000/svg"', '');
      expect(withoutXmlns).not.toMatch(/<img|<image|\bhref=|\bsrc=|https?:\/\//i);
      innerMarkups.add(html.replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, ''));
    }
    expect(innerMarkups.size).toBe(5);

    const telegramHtml = renderToStaticMarkup(<PlatformIcon platform="telegram" variant="brand" />);
    expect(telegramHtml).toContain('#229ED9');

    const wecomHtml = renderToStaticMarkup(<PlatformIcon platform="wecom" variant="brand" />);
    expect(wecomHtml).toContain('#07C160');
    expect(wecomHtml).toContain('#2B7DE9');

    const slackHtml = renderToStaticMarkup(<PlatformIcon platform="slack" variant="brand" />);
    expect(slackHtml).toContain('#E01E5A');
    expect(slackHtml).toContain('#36C5F0');
    expect(slackHtml).toContain('#2EB67D');
    expect(slackHtml).toContain('#ECB22E');

    const discordHtml = renderToStaticMarkup(<PlatformIcon platform="discord" variant="brand" />);
    expect(discordHtml).toContain('#5865F2');

    const unknownHtml = renderToStaticMarkup(<PlatformIcon platform="unknown-platform" variant="brand" />);
    expect(unknownHtml).toContain('data-platform-icon="generic"');
  });

  it('renders strictly monochrome currentColor SVGs in mono variant for every platform', () => {
    const innerMarkups = new Set<string>();
    for (const id of [...KNOWN_PLATFORMS.map(item => item.id), 'generic'] as const) {
      const html = renderToStaticMarkup(<PlatformIcon platform={id} variant="mono" />);
      expect(html).toContain(`data-platform-icon="${id}"`);
      expect(html).toContain('data-platform-variant="mono"');
      expect(html).toContain('currentColor');
      // Monochrome mode must never contain hardcoded color literals.
      expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}|rgb\(|hsl\(/);
      innerMarkups.add(html.replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, ''));
    }
    expect(innerMarkups.size).toBe(5);
  });

  it('maps sm, md, and lg size presets to crisp pixel dimensions', () => {
    for (const size of ['sm', 'md', 'lg'] as const satisfies readonly PlatformIconSize[]) {
      const expectedPx = PLATFORM_ICON_SIZES[size];
      const html = renderToStaticMarkup(<PlatformIcon platform="telegram" size={size} />);
      expect(html).toContain(`data-platform-size="${size}"`);
      expect(html).toContain(`width="${expectedPx}"`);
      expect(html).toContain(`height="${expectedPx}"`);
    }
  });

  it('exposes role="img" and aria-label when label is provided while keeping textContent empty', () => {
    const html = renderToStaticMarkup(<PlatformIcon platform="wecom" label="企业微信" />);
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="企业微信"');
    expect(html).not.toContain('aria-hidden="true"');

    const host = document.createElement('div');
    host.innerHTML = html;
    expect(host.textContent).toBe('');
  });
});

describe('L2: PlatformIcon page integrations', () => {
  let host: HTMLDivElement;
  let root: Root;
  let cache: QueryClient;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    notifyManager.setScheduler(queueMicrotask);
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    agentRequestMock.mockReset();
    channelGetMock.mockReset();
    messageListMock.mockReset();
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
    cache.clear();
    notifyManager.setScheduler(defaultScheduler);
    vi.unstubAllGlobals();
  });

  const apply = (action: () => void) => act(async () => {
    action();
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  const settle = (check: () => void) => vi.waitFor(async () => {
    await apply(() => {});
    check();
  });

  it('renders platform icons on ConnectorSettings cards and add/edit platform selector', async () => {
    const connectors: ConnectorRecord[] = [
      {
        id: 'tg-1', platform: 'telegram', botId: 'helper', members: [],
        enabled: true, credentialsConfigured: { token: true }, status: 'connected', account: '@helper_bot',
      },
      {
        id: 'wc-1', platform: 'wecom', botId: 'helper', members: [],
        enabled: true, credentialsConfigured: { botId: true, secret: true }, status: 'connected',
      },
      {
        id: 'mock-1', platform: 'mock', botId: 'helper', members: [],
        enabled: true, credentialsConfigured: {}, status: 'connected',
      },
    ];
    agentRequestMock.mockImplementation((method: string) => {
      if (method === 'connector.list') return Promise.resolve({ connectors });
      throw new Error(`Unexpected method ${method}`);
    });

    await apply(() => root.render(
      <QueryClientProvider client={cache}>
        <ConnectorsSection botId="helper" />
      </QueryClientProvider>,
    ));

    await settle(() => {
      expect(host.querySelector('[data-connector-id="tg-1"] svg[data-platform-icon="telegram"]')).not.toBeNull();
      expect(host.querySelector('[data-connector-id="wc-1"] svg[data-platform-icon="wecom"]')).not.toBeNull();
      expect(host.querySelector('[data-connector-id="mock-1"] svg[data-platform-icon="generic"]')).not.toBeNull();
    });

    // Open add form: platform selector cards show both telegram and wecom icons and switch active selection.
    const addButton = [...host.querySelectorAll('button')].find(btn => btn.textContent?.trim() === '添加连接')!;
    await apply(() => addButton.click());
    const selectorArea = () => host.querySelector<HTMLElement>('[data-platform-selector]')!;
    expect(selectorArea().querySelector('[data-platform-option="telegram"] svg[data-platform-icon="telegram"]')).not.toBeNull();
    expect(selectorArea().querySelector('[data-platform-option="wecom"] svg[data-platform-icon="wecom"]')).not.toBeNull();
    expect(selectorArea().querySelector('[data-platform-option="telegram"]')!.getAttribute('aria-checked')).toBe('true');

    await apply(() => selectorArea().querySelector<HTMLButtonElement>('[data-platform-option="wecom"]')!.click());
    expect(selectorArea().querySelector('[data-platform-option="wecom"]')!.getAttribute('aria-checked')).toBe('true');

    // Return to list and open edit form for an unknown/mock connector: locked selector displays generic fallback icon.
    const backButton = host.querySelector<HTMLButtonElement>('button[aria-label="返回外部连接列表"]')!;
    await apply(() => backButton.click());
    const editMock = [...host.querySelector('[data-connector-id="mock-1"]')!.querySelectorAll('button')]
      .find(btn => btn.textContent?.trim() === '编辑')!;
    await apply(() => editMock.click());
    expect(selectorArea().querySelector('svg[data-platform-icon="generic"]')).not.toBeNull();
  });

  it('renders platform icons for each external connector row in BotAlertSettings', async () => {
    const connectors: ConnectorRecord[] = [
      {
        id: 'tg-alert', platform: 'telegram', botId: 'helper', members: [{ id: '1', displayName: 'Alice' }],
        enabled: true, credentialsConfigured: { token: true }, status: 'connected', account: '@alert_bot',
      },
      {
        id: 'wc-alert', platform: 'wecom', botId: 'helper', members: [],
        enabled: false, credentialsConfigured: { botId: true, secret: true }, status: 'disconnected',
      },
      {
        id: 'custom-alert', platform: 'feishu', botId: 'helper', members: [],
        enabled: true, credentialsConfigured: {}, status: 'connected',
      },
    ];
    agentRequestMock.mockImplementation((method: string) => {
      if (method === 'agent.alerts.get') {
        return Promise.resolve({ app: true, connectors: { 'tg-alert': true }, barkConfigured: false, barkEnabled: false });
      }
      if (method === 'connector.list') return Promise.resolve({ connectors });
      throw new Error(`Unexpected method ${method}`);
    });

    await apply(() => root.render(
      <QueryClientProvider client={cache}>
        <BotAlertSettings />
      </QueryClientProvider>,
    ));

    await settle(() => {
      const labels = [...host.querySelectorAll('label')];
      const tgRow = labels.find(el => el.textContent?.includes('Telegram · tg-alert'));
      const wcRow = labels.find(el => el.textContent?.includes('企业微信 · wc-alert'));
      const customRow = labels.find(el => el.textContent?.includes('feishu · custom-alert'));
      expect(tgRow?.querySelector('svg[data-platform-icon="telegram"]')).not.toBeNull();
      expect(wcRow?.querySelector('svg[data-platform-icon="wecom"]')).not.toBeNull();
      expect(customRow?.querySelector('svg[data-platform-icon="generic"]')).not.toBeNull();
    });
  });

  async function mountExternalChannel(platform: string, layout: ShellLayout) {
    const extChannel: ChannelRecord = {
      id: `ch-ext-${platform}`,
      name: '外部讨论群',
      external: { connectorId: `${platform}-main`, platform, chatType: 'group', chatId: 'grp-1', chatTitle: '外部讨论群' },
      ownerBotId: 'helper',
      memberBotIds: ['helper'],
      createdAt: '2026-12-27T00:00:00.000Z',
    };
    channelGetMock.mockResolvedValue({ channel: extChannel });
    messageListMock.mockResolvedValue({ messages: [], threads: [], activeRuns: [] });
    const workspace = {
      location: { page: 'channel' },
      selectedId: extChannel.id,
      generation: 1,
      channels: { data: { channels: [] } },
      bots: { data: { bots: [{ id: 'helper', name: '需求助手', enabled: true, location: 'workspace' }] } },
    } as unknown as Workspace;

    await apply(() => root.render(
      <QueryClientProvider client={cache}>
        <LayoutProvider value={layout}>
          {layout === 'compact' && <MobileTopBar page="channel" canBack />}
          <ColumnPageProvider page="channel">
            <ChannelsPage workspace={workspace} />
          </ColumnPageProvider>
        </LayoutProvider>
      </QueryClientProvider>,
    ));
  }

  it('renders platform icons in desktop external channel header, empty state, and read-only notice', async () => {
    await mountExternalChannel('telegram', 'regular');

    await settle(() => {
      const header = host.querySelector('[data-column-header]')!;
      expect(header.querySelector('h1 svg[data-platform-icon="telegram"]')).not.toBeNull();
      expect(header.textContent).toContain('外部讨论群');
      expect(header.textContent).toContain('Telegram · 群聊');
      expect(header.textContent).toContain('只读');

      const notice = host.querySelector('[data-readonly-notice]')!;
      expect(notice.querySelector('svg[data-platform-icon="telegram"]')).not.toBeNull();
      expect(notice.textContent).toContain('Telegram · 群聊');

      // Empty state uses the large PlatformIcon instead of a plain "#" placeholder.
      const scroller = host.querySelector('[data-page-scroller]')!;
      expect(scroller.querySelector('svg[data-platform-icon="telegram"][data-platform-size="lg"]')).not.toBeNull();
    });
  });

  it('renders platform icons in mobile external channel top bar, info drawer, and read-only notice (including generic fallback)', async () => {
    await mountExternalChannel('wecom', 'compact');

    await settle(() => {
      const topBarTitle = host.querySelector('[data-mobile-title] h1 button')!;
      expect(topBarTitle.querySelector('svg[data-platform-icon="wecom"]')).not.toBeNull();
      expect(topBarTitle.textContent).toBe('外部讨论群');
      expect(host.querySelector('[data-readonly-notice] svg[data-platform-icon="wecom"]')).not.toBeNull();
    });

    // Open mobile info drawer (ActionSheet) by tapping the channel title button.
    const titleButton = host.querySelector<HTMLButtonElement>('[data-mobile-title] h1 button')!;
    await apply(() => titleButton.click());

    await settle(() => {
      const dialog = document.body.querySelector('[role="dialog"]')!;
      expect(dialog).not.toBeNull();
      expect(dialog.querySelector('svg[data-platform-icon="wecom"]')).not.toBeNull();
      expect(dialog.textContent).toContain('企业微信 · 群聊 · 网页端只读');
    });

    // Re-mount with an unknown platform ("mock") to verify automatic fallback to generic icon.
    await act(async () => { root.unmount(); });
    cache.clear();
    root = createRoot(host);
    await mountExternalChannel('mock', 'regular');

    await settle(() => {
      expect(host.querySelector('[data-column-header] h1 svg[data-platform-icon="generic"]')).not.toBeNull();
      expect(host.querySelector('[data-readonly-notice] svg[data-platform-icon="generic"]')).not.toBeNull();
    });
  });
});
