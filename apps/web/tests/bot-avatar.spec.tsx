// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  type AgentBotSummary,
  type BotAvatarConfig,
} from '@wrenyard/protocol/agent';
import type { ChannelMessage, ChannelRecord } from '@wrenyard/protocol/channel';
import {
  BOT_AVATAR_PALETTES,
  BOT_AVATAR_SHAPE_LABELS,
  BotAvatar,
  BotAvatarPicker,
  DEFAULT_PRIMARY_BOT_AVATAR,
  resolveBotAvatar,
  type BotAvatarSize,
} from '../src/renderer/components/bot-avatar';
import { ChannelDirectory } from '../src/renderer/app/ChannelDirectory';
import { MobileChannelList } from '../src/renderer/app/mobile/MobileChannelList';
import { Avatar } from '../src/renderer/pages/channels/Avatar';
import { ChannelComposer, channelMembers } from '../src/renderer/pages/channels/ChannelComposer';
import { BotActivityRow } from '../src/renderer/pages/channels/ChannelReplyStatus';
import { ChannelTimeline } from '../src/renderer/pages/channels/ChannelTimeline';
import { ChannelsPage } from '../src/renderer/pages/channels/ChannelsPage';
import type { Workspace } from '../src/renderer/app/useWorkspace';
import { AgentsPage } from '../src/renderer/pages/agents/AgentsPage';
import { BotConversationPage } from '../src/renderer/pages/bots/BotConversationPage';
import { BotSettings } from '../src/renderer/pages/settings/components/BotSettings';

const { agentRequestMock, navigateMock } = vi.hoisted(() => ({
  agentRequestMock: vi.fn(),
  navigateMock: vi.fn(),
}));

vi.mock('@/renderer/lib/desktop', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/renderer/lib/desktop')>();
  return {
    ...actual,
    agentRequest: agentRequestMock,
    onAppearanceChanged: () => () => {},
    shell: {
      ...actual.shell,
      project: { catalog: async () => [] },
      channel: {
        get: async () => ({ channel: null }),
        message: { list: async () => ({ messages: [], threads: [], hasMore: false }) },
        thread: { list: async () => ({ root: null, replies: [], hasMore: false, totalReplies: 0 }) },
        attachment: { upload: async () => ({ token: 'tok' }) },
        card: { action: async () => ({ card: {} }) },
      },
    },
  };
});

vi.mock('@/renderer/lib/navigation', () => ({
  navigate: navigateMock,
}));

function relativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const rgb = [0, 2, 4].map((offset) => {
    const channel = parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!;
}

function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

function makeBot(overrides: Partial<AgentBotSummary> & Pick<AgentBotSummary, 'id' | 'name'>): AgentBotSummary {
  return {
    enabled: true,
    status: 'idle',
    location: 'workspace',
    primary: false,
    directory: `/workspace/bots/${overrides.id}`,
    tools: [],
    queued: 0,
    ...overrides,
  };
}

describe('Bot themed geometric avatar primitives (L1)', () => {
  it('renders all 12 distinct viewBox="0 0 32 32" pure vector geometric shapes with no hardcoded SVG colors', () => {
    const glyphMarkups = new Set<string>();
    for (const shape of BOT_AVATAR_SHAPES) {
      const html = renderToStaticMarkup(
        <BotAvatar bot={{ id: `bot-${shape}`, avatar: { shape, color: 'slate' } }} size="md" />,
      );
      expect(html).toContain('data-bot-avatar=""');
      expect(html).toContain(`data-avatar-shape="${shape}"`);
      expect(html).toContain('data-avatar-color="slate"');
      expect(html).toContain('viewBox="0 0 32 32"');
      expect(html).toContain('aria-hidden="true"');
      expect(html).not.toContain('role="img"');

      const svgMatch = html.match(/<svg[^>]*>([\s\S]*?)<\/svg>/);
      expect(svgMatch).not.toBeNull();
      const innerSvg = svgMatch![1]!;
      expect(innerSvg.trim().length).toBeGreaterThan(0);
      // SVG internals rely on currentColor / CSS variables, never hardcoded color literals.
      expect(innerSvg).not.toMatch(/#[0-9a-fA-F]{3,8}|rgb\(|hsl\(/);
      glyphMarkups.add(innerSvg);

      // Decorative avatar never leaks stray text into parent buttons/labels.
      const host = document.createElement('div');
      host.innerHTML = html;
      expect(host.textContent).toBe('');
    }
    expect(glyphMarkups.size).toBe(12);
  });

  it('calibrates all 10 light and dark palettes for WCAG contrast and emits dual-theme classes', () => {
    expect(BOT_AVATAR_COLORS).toHaveLength(10);
    for (const color of BOT_AVATAR_COLORS) {
      const palette = BOT_AVATAR_PALETTES[color];
      expect(palette.label.length).toBeGreaterThan(0);
      for (const mode of ['light', 'dark'] as const) {
        const tone = palette[mode];
        expect(contrastRatio(tone.fg, tone.bg)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(tone.accent, tone.bg)).toBeGreaterThanOrEqual(3.0);
      }
      const html = renderToStaticMarkup(
        <BotAvatar bot={{ id: 'demo', avatar: { shape: 'wren', color } }} />,
      );
      expect(html).toContain(`data-avatar-color="${color}"`);
      expect(html).toContain('dark:bg-[');
      expect(html).toContain('dark:text-[');
    }
  });

  it('supports xs/sm/md/lg/xl sizes and optional semantic aria-label', () => {
    const sizes: readonly BotAvatarSize[] = ['xs', 'sm', 'md', 'lg', 'xl'];
    for (const size of sizes) {
      const html = renderToStaticMarkup(
        <BotAvatar bot={{ id: 'sized', primary: true }} size={size} />,
      );
      expect(html).toContain(`data-avatar-size="${size}"`);
    }

    const labeled = renderToStaticMarkup(
      <BotAvatar bot={{ id: 'helper', primary: true }} size="xl" label="主助手头像" />,
    );
    expect(labeled).toContain('role="img"');
    expect(labeled).toContain('aria-label="主助手头像"');
    expect(labeled).not.toMatch(/<span[^>]*aria-hidden="true"/);
  });

  it('resolves explicit avatar first, primary bot to wren+slate, and legacy non-primary bots deterministically by id', () => {
    expect(
      resolveBotAvatar({ id: 'main', primary: true, avatar: { shape: 'compass', color: 'cobalt' } }),
    ).toEqual({ shape: 'compass', color: 'cobalt' });

    expect(resolveBotAvatar({ id: 'main', primary: true })).toEqual(DEFAULT_PRIMARY_BOT_AVATAR);
    expect(resolveBotAvatar({ id: 'any-primary', primary: true, avatar: undefined })).toEqual({
      shape: 'wren',
      color: 'slate',
    });

    // Legacy bots without avatar deterministically map by id.
    const sampleIds = ['reviewer', 'designer', 'qa-bot', 'ops', 'writer', 'planner', 'build-helper', ''];
    const pairs = new Set<string>();
    for (const id of sampleIds) {
      const first = resolveBotAvatar({ id, primary: false });
      const second = resolveBotAvatar({ id, primary: false });
      expect(first).toEqual(second);
      expect(BOT_AVATAR_SHAPES).toContain(first.shape);
      expect(BOT_AVATAR_COLORS).toContain(first.color);
      pairs.add(`${first.shape}:${first.color}`);
    }
    expect(pairs.size).toBeGreaterThan(3);

    // Invalid persisted avatar falls back safely instead of returning blank.
    expect(
      resolveBotAvatar({
        id: 'corrupt-primary',
        primary: true,
        avatar: { shape: 'unknown' as never, color: 'neon' as never },
      }),
    ).toEqual({ shape: 'wren', color: 'slate' });
  });

  it('delegates Avatar kind="bot" to BotAvatar while preserving user and system tiles', () => {
    const explicit = renderToStaticMarkup(
      <Avatar
        id="ops"
        name="运维"
        kind="bot"
        avatar={{ shape: 'beacon', color: 'emerald' }}
        primary={false}
      />,
    );
    expect(explicit).toContain('data-bot-avatar=""');
    expect(explicit).toContain('data-avatar-shape="beacon"');
    expect(explicit).toContain('data-avatar-color="emerald"');

    // Backwards-compatible minimal call with only id + name still renders a deterministic geometric avatar.
    const minimal = renderToStaticMarkup(<Avatar id="legacy-bot" name="旧助手" kind="bot" />);
    const expected = resolveBotAvatar({ id: 'legacy-bot' });
    expect(minimal).toContain(`data-avatar-shape="${expected.shape}"`);
    expect(minimal).toContain(`data-avatar-color="${expected.color}"`);

    const user = renderToStaticMarkup(<Avatar id="user" name="user" kind="user" />);
    expect(user).not.toContain('data-bot-avatar');
    expect(user).toContain('>我<');

    const system = renderToStaticMarkup(<Avatar id="system" name="System" kind="system" />);
    expect(system).not.toContain('data-bot-avatar');
    expect(system).toContain('>SY<');
  });
});

describe('BotAvatarPicker interaction and keyboard navigation (L2 / ac1)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    container.remove();
    document.documentElement.classList.remove('dark');
    vi.unstubAllGlobals();
  });

  function ControlledPicker(props: { initial?: BotAvatarConfig; previewName?: string; onChangeSpy?: (next: BotAvatarConfig) => void }) {
    const [value, setValue] = useState<BotAvatarConfig>(props.initial ?? { shape: 'wren', color: 'slate' });
    return (
      <BotAvatarPicker
        value={value}
        previewName={props.previewName}
        onChange={(next) => {
          setValue(next);
          props.onChangeSpy?.(next);
        }}
      />
    );
  }

  it('updates live preview immediately across shape & palette clicks and keyboard navigation in light and dark themes', async () => {
    const spy = vi.fn();
    await act(() => {
      root.render(
        <ControlledPicker
          previewName="这是一个非常长非常长的机器人测试名称用来验证不会发生文字溢出"
          onChangeSpy={spy}
        />,
      );
    });

    const shapeGroup = container.querySelector('[role="radiogroup"][aria-label="选择头像图案"]')!;
    const colorGroup = container.querySelector('[role="radiogroup"][aria-label="选择头像配色"]')!;
    expect(shapeGroup.className).toContain('grid-cols-6');
    expect(shapeGroup.querySelectorAll('[role="radio"]')).toHaveLength(12);
    expect(colorGroup.querySelectorAll('[role="radio"]')).toHaveLength(10);

    const preview = () => container.querySelector('[data-avatar-picker-preview] [data-bot-avatar]')!;
    expect(preview().getAttribute('data-avatar-shape')).toBe('wren');
    expect(preview().getAttribute('data-avatar-color')).toBe('slate');
    expect(preview().getAttribute('data-avatar-size')).toBe('xl');
    expect(preview().getAttribute('aria-label')).toBe('头像预览：啾啾 · 石板灰');

    // Long preview name & caption remain truncated to prevent text overflow.
    const captionSpans = [...container.querySelectorAll('[data-avatar-picker-preview] span')].filter(
      (el) => !el.hasAttribute('data-bot-avatar'),
    );
    expect(captionSpans.every((el) => el.className.includes('truncate'))).toBe(true);

    // Click shape "prism" and palette "emerald".
    const prismBtn = container.querySelector<HTMLButtonElement>('button[data-shape-option="prism"]')!;
    expect(prismBtn.getAttribute('aria-label')).toBe(`图案：${BOT_AVATAR_SHAPE_LABELS.prism}`);
    await act(() => prismBtn.click());
    expect(preview().getAttribute('data-avatar-shape')).toBe('prism');
    expect(prismBtn.getAttribute('aria-checked')).toBe('true');

    const emeraldBtn = container.querySelector<HTMLButtonElement>('button[data-color-option="emerald"]')!;
    expect(emeraldBtn.getAttribute('aria-label')).toBe('配色：翡翠绿');
    await act(() => emeraldBtn.click());
    expect(preview().getAttribute('data-avatar-color')).toBe('emerald');
    expect(preview().getAttribute('aria-label')).toBe('头像预览：棱镜 · 翡翠绿');

    // Keyboard navigation on 6x2 shape grid: prism (index 6) -> ArrowRight -> orbit (7) -> ArrowUp -> beak (1) -> End -> quill (11) -> Home -> wren (0).
    await act(() => {
      prismBtn.focus();
      prismBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(preview().getAttribute('data-avatar-shape')).toBe('orbit');
    const orbitBtn = container.querySelector<HTMLButtonElement>('button[data-shape-option="orbit"]')!;
    expect(document.activeElement).toBe(orbitBtn);

    await act(() => {
      orbitBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(preview().getAttribute('data-avatar-shape')).toBe('beak');
    const beakBtn = container.querySelector<HTMLButtonElement>('button[data-shape-option="beak"]')!;
    expect(document.activeElement).toBe(beakBtn);

    await act(() => {
      beakBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(preview().getAttribute('data-avatar-shape')).toBe('orbit');

    await act(() => {
      orbitBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(preview().getAttribute('data-avatar-shape')).toBe('quill');

    const quillBtn = container.querySelector<HTMLButtonElement>('button[data-shape-option="quill"]')!;
    await act(() => {
      quillBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(preview().getAttribute('data-avatar-shape')).toBe('wren');

    // Keyboard navigation on 10-color palette: emerald (2) -> ArrowRight -> amber (3) -> ArrowLeft -> emerald (2) -> End -> sand (9).
    await act(() => {
      emeraldBtn.focus();
      emeraldBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(preview().getAttribute('data-avatar-color')).toBe('amber');
    const amberBtn = container.querySelector<HTMLButtonElement>('button[data-color-option="amber"]')!;
    expect(document.activeElement).toBe(amberBtn);

    await act(() => {
      amberBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(preview().getAttribute('data-avatar-color')).toBe('sand');

    // Toggle dark theme class and confirm live preview keeps calibrated dark classes and clear labels.
    document.documentElement.classList.add('dark');
    expect(preview().className).toContain('dark:bg-[');
    expect(preview().className).toContain('dark:text-[');
    expect(spy).toHaveBeenLastCalledWith({ shape: 'wren', color: 'sand' });
  });
});

describe('Site-wide avatar convergence and legacy fallback (L2 / ac2 & ac3)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let cache: QueryClient;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    agentRequestMock.mockReset();
    navigateMock.mockReset();
  });

  afterEach(async () => {
    await act(() => root.unmount());
    cache.clear();
    container.remove();
    vi.unstubAllGlobals();
  });

  it('creates a new bot with picked avatar via agent.create in AgentsPage OnboardingWizard (ac2)', async () => {
    const createdBot = makeBot({
      id: 'craft',
      name: '工坊助手',
      primary: true,
      avatar: { shape: 'anvil', color: 'amber' },
    });
    let bots: AgentBotSummary[] = [];

    agentRequestMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'agent.list') return { bots };
      if (method === 'agent.create') {
        bots = [createdBot];
        return { bot: createdBot };
      }
      if (method === 'agent.events') return { events: [], lastSeq: 0, activeRuns: [] };
      if (method === 'agent.group.events') {
        return { messages: [], firstSeq: 0, lastSeq: 0, earliestSeq: 0, latestSeq: 0, hasMoreBefore: false, hasMoreAfter: false };
      }
      throw new Error(`Unexpected method ${method} (${JSON.stringify(params)})`);
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <AgentsPage />
        </QueryClientProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    await vi.waitFor(async () => {
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(container.querySelector('[data-bot-avatar-picker]')).not.toBeNull();
    });

    // Old emoji text field is replaced by BotAvatarPicker.
    expect(container.querySelector('input[placeholder="🤖"]')).toBeNull();

    const idInput = container.querySelector<HTMLInputElement>('input[placeholder="assistant"]')!;
    const nameInput = [...container.querySelectorAll<HTMLInputElement>('input')].find(
      (input) => input !== idInput && input.type !== 'radio',
    )!;
    const setInputValue = (el: HTMLInputElement, val: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };

    await act(() => {
      setInputValue(idInput, 'craft');
      setInputValue(nameInput, '工坊助手');
    });

    await act(() => {
      container.querySelector<HTMLButtonElement>('button[data-shape-option="anvil"]')!.click();
      container.querySelector<HTMLButtonElement>('button[data-color-option="amber"]')!.click();
    });

    const submit = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === '创建',
    )!;
    expect(submit.disabled).toBe(false);

    await act(async () => {
      submit.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(agentRequestMock).toHaveBeenCalledWith('agent.create', {
      id: 'craft',
      name: '工坊助手',
      avatar: { shape: 'anvil', color: 'amber' },
      location: 'workspace',
    });
  });

  it('displays persisted geometric avatars consistently across directory, mobile list, channels, composer, DM, and BotSettings (ac2)', async () => {
    const craftBot = makeBot({
      id: 'craft',
      name: '工坊助手',
      description: '几何头像测试',
      primary: false,
      avatar: { shape: 'prism', color: 'teal' },
    });
    const channel: ChannelRecord = {
      id: 'ch-general',
      name: 'general',
      ownerBotId: craftBot.id,
      memberBotIds: [craftBot.id],
      createdAt: '2026-12-27T00:00:00Z',
    };
    const message: ChannelMessage = {
      id: 'm1',
      channelId: channel.id,
      authorId: craftBot.id,
      authorKind: 'bot',
      text: '已收到任务',
      createdAt: '2026-12-27T00:01:00Z',
    };

    // 1. Desktop ChannelDirectory
    const directoryHtml = renderToStaticMarkup(
      <ChannelDirectory
        page="dm"
        selectedId={craftBot.id}
        channels={[channel]}
        bots={[craftBot]}
        channelsFailed={false}
        botsFailed={false}
        onSelect={vi.fn()}
      />,
    );
    expect(directoryHtml).toContain('data-avatar-shape="prism"');
    expect(directoryHtml).toContain('data-avatar-color="teal"');

    // 2. MobileChannelList
    const mobileHtml = renderToStaticMarkup(
      <MobileChannelList
        channels={[channel]}
        bots={[craftBot]}
        selectedId={craftBot.id}
        selectedPage="dm"
        onSelect={vi.fn()}
      />,
    );
    expect(mobileHtml).toContain('data-avatar-shape="prism"');
    expect(mobileHtml).toContain('data-avatar-color="teal"');

    // 3. ChannelsPage header (owner + members)
    const workspace = {
      generation: 1,
      location: { page: 'channel' as const },
      selectedId: channel.id,
      channels: { data: { channels: [channel] }, isError: false, isPending: false },
      bots: { data: { bots: [craftBot] } },
    } as unknown as Workspace;
    const channelsPageHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache}>
        <ChannelsPage workspace={workspace} />
      </QueryClientProvider>,
    );
    expect(channelsPageHtml).toContain('data-avatar-shape="prism"');
    expect(channelsPageHtml).toContain('data-avatar-color="teal"');

    // 4. ChannelTimeline + ChannelReplyStatus
    const members = channelMembers(channel, [craftBot]);
    expect(members).toEqual([
      { id: 'craft', name: '工坊助手', avatar: { shape: 'prism', color: 'teal' }, primary: false },
    ]);
    const timelineHtml = renderToStaticMarkup(
      <ChannelTimeline
        messages={[message]}
        members={members}
        ticketsByKey={new Map()}
        onOpen={vi.fn()}
        onAction={async () => {}}
        tail={
          <BotActivityRow
            run={{ botId: craftBot.id, status: 'typing', startedAt: '2026-12-27T00:02:00Z', updatedAt: '2026-12-27T00:02:00Z' }}
            name={craftBot.name}
            avatar={craftBot.avatar}
            primary={craftBot.primary}
          />
        }
      />,
    );
    expect(timelineHtml.match(/data-avatar-shape="prism"/g)).toHaveLength(2);
    expect(timelineHtml.match(/data-avatar-color="teal"/g)).toHaveLength(2);

    // 5. ChannelComposer mention popup
    await act(() => {
      root.render(
        <ChannelComposer
          members={members}
          label="发送到 #general"
          upload={async () => ({ token: 'tok' })}
          onSend={async () => {}}
        />,
      );
    });
    const textarea = container.querySelector('textarea')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '@');
      textarea.selectionStart = 1;
      textarea.selectionEnd = 1;
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const mentionAvatar = container.querySelector('[role="listbox"] [data-bot-avatar]')!;
    expect(mentionAvatar.getAttribute('data-avatar-shape')).toBe('prism');
    expect(mentionAvatar.getAttribute('data-avatar-color')).toBe('teal');

    // 6. BotConversationPage (DM conversation header)
    agentRequestMock.mockImplementation(async (method: string) => {
      if (method === 'agent.events') return { events: [], lastSeq: 0, activeRuns: [] };
      if (method === 'agent.permissions.list') {
        return { bots: [{ bot: craftBot, projects: '*', permissions: ['message'] }] };
      }
      if (method === 'agent.get') return { bot: craftBot, config: '{}', identity: '' };
      if (method === 'agent.memory.list') return { files: [] };
      throw new Error(`Unexpected method ${method}`);
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <BotConversationPage
            bot={craftBot}
            bots={[craftBot]}
            column
            botNames={new Map([[craftBot.id, craftBot.name]])}
            draft=""
            onDraftChange={() => {}}
          />
        </QueryClientProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const dmAvatar = container.querySelector('header [data-bot-avatar]')!;
    expect(dmAvatar.getAttribute('data-avatar-shape')).toBe('prism');
    expect(dmAvatar.getAttribute('data-avatar-color')).toBe('teal');

    // 7. BotSettings (select trigger + identity summary)
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <BotSettings focusBotId={craftBot.id} />
        </QueryClientProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await vi.waitFor(async () => {
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(container.querySelector('[data-bot-settings-identity] [data-bot-avatar]')).not.toBeNull();
    });
    const settingsAvatars = [...container.querySelectorAll('[data-bot-avatar]')];
    expect(settingsAvatars.length).toBeGreaterThanOrEqual(2);
    for (const node of settingsAvatars) {
      expect(node.getAttribute('data-avatar-shape')).toBe('prism');
      expect(node.getAttribute('data-avatar-color')).toBe('teal');
    }
  });

  it('renders wren+slate for legacy primary bots and deterministic geometric avatars for legacy secondary bots with no blanks or emojis (ac3)', async () => {
    const primaryLegacy = makeBot({
      id: 'wren-main',
      name: '主助手',
      icon: '🤖',
      primary: true,
    });
    const secondaryLegacy = makeBot({
      id: 'legacy-reviewer',
      name: '代码审阅',
      icon: '🔍',
      primary: false,
    });
    const expectedSecondary = resolveBotAvatar(secondaryLegacy);

    const directoryHtml = renderToStaticMarkup(
      <ChannelDirectory
        page="dm"
        channels={[]}
        bots={[primaryLegacy, secondaryLegacy]}
        channelsFailed={false}
        botsFailed={false}
        onSelect={vi.fn()}
      />,
    );
    expect(directoryHtml).not.toContain('🤖');
    expect(directoryHtml).not.toContain('🔍');

    const host = document.createElement('div');
    host.innerHTML = directoryHtml;
    const directoryAvatars = [...host.querySelectorAll('[data-bot-avatar]')];
    expect(directoryAvatars).toHaveLength(2);
    expect(directoryAvatars[0]!.getAttribute('data-avatar-shape')).toBe('wren');
    expect(directoryAvatars[0]!.getAttribute('data-avatar-color')).toBe('slate');
    expect(directoryAvatars[0]!.querySelector('svg')).not.toBeNull();
    expect(directoryAvatars[1]!.getAttribute('data-avatar-shape')).toBe(expectedSecondary.shape);
    expect(directoryAvatars[1]!.getAttribute('data-avatar-color')).toBe(expectedSecondary.color);
    expect(directoryAvatars[1]!.querySelector('svg')).not.toBeNull();

    // ChannelTimeline shows the exact same deterministic fallback for both legacy bots.
    const timelineHtml = renderToStaticMarkup(
      <ChannelTimeline
        messages={[
          { id: 'm1', channelId: 'ch1', authorId: primaryLegacy.id, authorKind: 'bot', text: 'Hi', createdAt: '2026-12-27T00:00:00Z' },
          { id: 'm2', channelId: 'ch1', authorId: secondaryLegacy.id, authorKind: 'bot', text: 'Review', createdAt: '2026-12-27T00:01:00Z' },
        ]}
        members={[primaryLegacy, secondaryLegacy]}
        ticketsByKey={new Map()}
        onOpen={vi.fn()}
        onAction={async () => {}}
      />,
    );
    host.innerHTML = timelineHtml;
    const timelineAvatars = [...host.querySelectorAll('[data-bot-avatar]')];
    expect(timelineAvatars).toHaveLength(2);
    expect(timelineAvatars[0]!.getAttribute('data-avatar-shape')).toBe('wren');
    expect(timelineAvatars[0]!.getAttribute('data-avatar-color')).toBe('slate');
    expect(timelineAvatars[1]!.getAttribute('data-avatar-shape')).toBe(expectedSecondary.shape);
    expect(timelineAvatars[1]!.getAttribute('data-avatar-color')).toBe(expectedSecondary.color);

    // BotSettings renders wren+slate for legacy primary without leaking the old emoji.
    agentRequestMock.mockImplementation(async (method: string) => {
      if (method === 'agent.permissions.list') {
        return {
          bots: [
            { bot: primaryLegacy, projects: '*', permissions: ['message'] },
            { bot: secondaryLegacy, projects: '*', permissions: ['message'] },
          ],
        };
      }
      if (method === 'agent.get') return { bot: primaryLegacy, config: '{}', identity: '' };
      if (method === 'agent.memory.list') return { files: [] };
      throw new Error(`Unexpected method ${method}`);
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <BotSettings focusBotId={primaryLegacy.id} />
        </QueryClientProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await vi.waitFor(async () => {
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(container.querySelector('[data-bot-settings-identity] [data-bot-avatar]')).not.toBeNull();
    });
    expect(container.textContent).not.toContain('🤖');
    const identityAvatar = container.querySelector('[data-bot-settings-identity] [data-bot-avatar]')!;
    expect(identityAvatar.getAttribute('data-avatar-shape')).toBe('wren');
    expect(identityAvatar.getAttribute('data-avatar-color')).toBe('slate');
  });
});
