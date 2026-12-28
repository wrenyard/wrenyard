// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BOT_AVATAR_COLORS, BOT_AVATAR_SHAPES, type AgentBotSummary } from '@wrenyard/protocol/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelDirectory } from '../src/renderer/app/ChannelDirectory';
import { MobileChannelList } from '../src/renderer/app/mobile/MobileChannelList';
import { compareBotEntries, partitionBotEntries } from '../src/renderer/app/bot-list-order';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { agentKeys, useAgentsQuery, useUpdateAgentMutation } from '../src/renderer/pages/agents/queries';
import { CreateBotDialog, randomBotAvatar } from '../src/renderer/pages/bots/CreateBotDialog';

const agentRequestMock = vi.hoisted(() => vi.fn());

vi.mock('../src/renderer/lib/desktop', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/renderer/lib/desktop')>(),
  agentRequest: agentRequestMock,
}));

function makeBot(overrides: Partial<AgentBotSummary> & Pick<AgentBotSummary, 'id' | 'name'>): AgentBotSummary {
  return {
    enabled: true,
    status: 'idle',
    location: 'workspace',
    primary: false,
    pinned: false,
    directory: `/workspace/bots/${overrides.id}`,
    tools: ['message'],
    queued: 0,
    ...overrides,
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

let cache: QueryClient;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  cache = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  notifyManager.setScheduler(queueMicrotask);
  agentRequestMock.mockReset();
});

afterEach(async () => {
  await act(() => root.unmount());
  cache.clear();
  container.remove();
  notifyManager.setScheduler(defaultScheduler);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderUi(children: ReactNode, layout: ShellLayout = 'regular') {
  await act(async () => {
    root.render(
      <QueryClientProvider client={cache}>
        <LayoutProvider value={layout}>{children}</LayoutProvider>
      </QueryClientProvider>,
    );
  });
}

function assertNoHorizontalDividers(element: Element) {
  expect(element.querySelector('hr')).toBeNull();
  const all = [element, ...element.querySelectorAll('*')];
  for (const node of all) {
    const className = typeof node.className === 'string' ? node.className : '';
    expect(className).not.toMatch(/\b(?:border-t|border-b|divide-y)\b/);
  }
}

describe('L1 bot entry sorting and random avatar helpers', () => {
  it('partitions pinned and unpinned bots with primary first and zh-Hans-CN collation', () => {
    const bots = [
      makeBot({ id: 'bot-c', name: '智囊', primary: false, pinned: false }),
      makeBot({ id: 'bot-a', name: '安娜', primary: false, pinned: false }),
      makeBot({ id: 'bot-main', name: '主助手', primary: true, pinned: false }),
      makeBot({ id: 'bot-pin-b', name: '笔记员', primary: false, pinned: true }),
      makeBot({ id: 'bot-pin-a', name: '阿尔法', primary: false, pinned: true }),
    ];

    const { pinned, unpinned } = partitionBotEntries(bots);
    expect(pinned.map((b) => b.name)).toEqual(['阿尔法', '笔记员']);
    expect(unpinned.map((b) => b.name)).toEqual(['主助手', '安娜', '智囊']);

    // When primary is pinned, it leads the pinned group regardless of locale order.
    const pinnedPrimary = partitionBotEntries([
      makeBot({ id: 'a', name: '阿尔法', primary: false, pinned: true }),
      makeBot({ id: 'z', name: '总管', primary: true, pinned: true }),
    ]);
    expect(pinnedPrimary.pinned.map((b) => b.name)).toEqual(['总管', '阿尔法']);
    expect(pinnedPrimary.unpinned).toEqual([]);
    expect(compareBotEntries({ name: '总管', primary: true }, { name: '阿尔法', primary: false })).toBeLessThan(0);
  });

  it('produces valid random geometric avatar pairs from the built-in palettes', () => {
    const values = [0, 0.9999, 0.42, 0.73];
    let index = 0;
    const rng = () => values[index++ % values.length]!;
    const first = randomBotAvatar(rng);
    const second = randomBotAvatar(rng);
    expect(BOT_AVATAR_SHAPES).toContain(first.shape);
    expect(BOT_AVATAR_COLORS).toContain(first.color);
    expect(BOT_AVATAR_SHAPES).toContain(second.shape);
    expect(BOT_AVATAR_COLORS).toContain(second.color);
    expect(first).not.toEqual(second);
  });
});

describe('L2 desktop and mobile bot entry list (ac1 & ac2)', () => {
  it('ac1: groups pinned bots above unpinned bots with whitespace only (no dividers) and hides empty pinned group', async () => {
    const unpinnedBots = [
      makeBot({ id: 'bot-beta', name: '博闻', pinned: false }),
      makeBot({ id: 'bot-main', name: '主助手', primary: true, pinned: false }),
    ];

    // No pinned bots -> no empty pinned header.
    await renderUi(
      <ChannelDirectory
        page="channel"
        channels={[]}
        bots={unpinnedBots}
        channelsFailed={false}
        botsFailed={false}
        onSelect={vi.fn()}
      />,
    );
    const desktopSectionNoPin = container.querySelector('section[aria-label="机器人"]')!;
    expect(desktopSectionNoPin.querySelector('[data-bot-group="pinned"]')).toBeNull();
    expect(desktopSectionNoPin.textContent).not.toContain('置顶');
    assertNoHorizontalDividers(desktopSectionNoPin);

    // With pinned bots -> pinned heading at top + whitespace gap (mt-3), zero dividers.
    const mixedBots = [
      makeBot({ id: 'bot-unpin-2', name: '整理员', pinned: false }),
      makeBot({ id: 'bot-unpin-1', name: '安娜', pinned: false }),
      makeBot({ id: 'bot-pin-2', name: '记录员', pinned: true }),
      makeBot({ id: 'bot-pin-1', name: '主助手', primary: true, pinned: true }),
    ];
    await renderUi(
      <ChannelDirectory
        page="dm"
        selectedId="bot-pin-1"
        channels={[]}
        bots={mixedBots}
        channelsFailed={false}
        botsFailed={false}
        onSelect={vi.fn()}
      />,
    );
    const desktopSection = container.querySelector('section[aria-label="机器人"]')!;
    const pinnedHeading = desktopSection.querySelector('[data-bot-group="pinned"] h3')!;
    expect(pinnedHeading.textContent).toBe('置顶');
    expect(pinnedHeading.className).toContain('text-[11px]');
    expect(pinnedHeading.className).toContain('font-medium');
    expect(pinnedHeading.className).toContain('text-muted-foreground');
    const desktopPinnedNames = [...desktopSection.querySelectorAll('[data-bot-group="pinned"] [data-bot-row] button:first-child')]
      .map((el) => el.textContent);
    const desktopUnpinnedNames = [...desktopSection.querySelectorAll('[data-bot-group="unpinned"] [data-bot-row] button:first-child')]
      .map((el) => el.textContent);
    expect(desktopPinnedNames).toEqual(['主助手', '记录员']);
    expect(desktopUnpinnedNames).toEqual(['安娜', '整理员']);
    expect(desktopSection.querySelector('[data-bot-group="unpinned"]')!.className).toContain('mt-3');
    assertNoHorizontalDividers(desktopSection);

    // Mobile list also renders divider-free pinned grouping and matching sort order.
    await renderUi(
      <MobileChannelList
        channels={[]}
        bots={mixedBots}
        selectedId="bot-pin-1"
        selectedPage="dm"
        onSelect={vi.fn()}
      />,
      'compact',
    );
    const mobileSection = container.querySelector('section[aria-label="机器人"]')!;
    expect(mobileSection.querySelector('[data-bot-group="pinned"] h3')?.textContent).toBe('置顶');
    expect(mobileSection.querySelector('[data-bot-group="unpinned"]')!.className).toContain('mt-3');
    const mobilePinnedNames = [...mobileSection.querySelectorAll('[data-bot-group="pinned"] [data-bot-row] strong')]
      .map((el) => el.textContent);
    const mobileUnpinnedNames = [...mobileSection.querySelectorAll('[data-bot-group="unpinned"] [data-bot-row] strong')]
      .map((el) => el.textContent);
    expect(mobilePinnedNames).toEqual(['主助手', '记录员']);
    expect(mobileUnpinnedNames).toEqual(['安娜', '整理员']);
    assertNoHorizontalDividers(mobileSection);
  });

  it('ac1: desktop pin button and mobile menu/long-press toggle pin without triggering conversation selection, and persists via agent.update', async () => {
    const onSelect = vi.fn();
    const onTogglePin = vi.fn();
    const bots = [
      makeBot({ id: 'bot-a', name: '开发助手', pinned: false }),
      makeBot({ id: 'bot-b', name: '审阅助手', pinned: true }),
    ];

    // Desktop pin / unpin button does not bubble to onSelect.
    await renderUi(
      <ChannelDirectory
        page="channel"
        channels={[]}
        bots={bots}
        channelsFailed={false}
        botsFailed={false}
        onSelect={onSelect}
        onTogglePin={onTogglePin}
      />,
    );
    const pinButton = container.querySelector<HTMLButtonElement>('button[aria-label="置顶 开发助手"]')!;
    const unpinButton = container.querySelector<HTMLButtonElement>('button[aria-label="取消置顶 审阅助手"]')!;
    expect(pinButton).not.toBeNull();
    expect(unpinButton).not.toBeNull();
    await act(async () => { pinButton.click(); });
    await act(async () => { unpinButton.click(); });
    expect(onTogglePin).toHaveBeenNthCalledWith(1, 'bot-a', true);
    expect(onTogglePin).toHaveBeenNthCalledWith(2, 'bot-b', false);
    expect(onSelect).not.toHaveBeenCalled();

    // Mobile trailing more menu toggles pin without navigating into the conversation.
    onTogglePin.mockClear();
    onSelect.mockClear();
    await renderUi(
      <MobileChannelList
        channels={[]}
        bots={bots}
        onSelect={onSelect}
        onTogglePin={onTogglePin}
      />,
      'compact',
    );
    const moreTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="开发助手 更多操作"]')!;
    await act(async () => { moreTrigger.click(); });
    const pinMenuItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent?.includes('置顶'))!;
    expect(pinMenuItem).toBeDefined();
    await act(async () => { pinMenuItem.click(); });
    expect(onTogglePin).toHaveBeenCalledWith('bot-a', true);
    expect(onSelect).not.toHaveBeenCalled();

    // Mobile long-press opens the action menu and suppresses the following click.
    vi.useFakeTimers();
    onTogglePin.mockClear();
    onSelect.mockClear();
    const rowButton = [...container.querySelectorAll<HTMLButtonElement>('section[aria-label="机器人"] [data-bot-row] button')]
      .find((btn) => btn.textContent?.includes('审阅助手'))!;
    await act(async () => {
      rowButton.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 20, clientY: 20 }));
      vi.advanceTimersByTime(550);
    });
    const unpinMenuItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent?.includes('取消置顶'))!;
    expect(unpinMenuItem).toBeDefined();
    await act(async () => {
      rowButton.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }));
      rowButton.click();
    });
    expect(onSelect).not.toHaveBeenCalled();
    await act(async () => { unpinMenuItem.click(); });
    expect(onTogglePin).toHaveBeenCalledWith('bot-b', false);
    vi.useRealTimers();

    // Persistence via useUpdateAgentMutation + agentKeys.list refresh.
    let persisted = [makeBot({ id: 'bot-a', name: '开发助手', pinned: false })];
    agentRequestMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'agent.list') return { bots: persisted };
      if (method === 'agent.update') {
        persisted = persisted.map((b) => (b.id === params?.id ? { ...b, pinned: Boolean(params.pinned) } : b));
        return { bot: persisted.find((b) => b.id === params?.id)! };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    function LiveDirectory() {
      const list = useAgentsQuery(true);
      const update = useUpdateAgentMutation();
      return (
        <ChannelDirectory
          page="channel"
          channels={[]}
          bots={list.data?.bots}
          channelsFailed={false}
          botsFailed={false}
          onSelect={vi.fn()}
          onTogglePin={(id, pinned) => update.mutate({ id, pinned })}
        />
      );
    }

    await renderUi(<LiveDirectory />);
    await vi.waitFor(() => {
      expect(container.querySelector('button[aria-label="置顶 开发助手"]')).not.toBeNull();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="置顶 开发助手"]')!.click();
    });
    await vi.waitFor(() => {
      expect(agentRequestMock).toHaveBeenCalledWith('agent.update', { id: 'bot-a', pinned: true });
      expect(container.querySelector('[data-bot-group="pinned"] [data-bot-row]')?.textContent).toContain('开发助手');
    });
    // Simulate a fresh page reload / remount reading from persisted agent.list.
    cache.removeQueries({ queryKey: agentKeys.list });
    await renderUi(<LiveDirectory />);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-bot-group="pinned"] [data-bot-row]')?.textContent).toContain('开发助手');
    });
  });

  it('ac2: renders only geometric avatar, display name, and minimal running indicator without leaking bot IDs, primary badges, descriptions, or model tooltips', async () => {
    const bots = [
      makeBot({
        id: 'internal-secret-bot-01',
        name: '产品顾问',
        description: '不应出现的内部描述文本',
        primary: true,
        status: 'running',
        avatar: { shape: 'prism', color: 'teal' },
      }),
      makeBot({
        id: 'internal-secret-bot-02',
        name: '翻译助手',
        description: '另一段不应出现的副标题',
        primary: false,
        status: 'idle',
        avatar: { shape: 'owl', color: 'indigo' },
      }),
    ];

    // Desktop check.
    await renderUi(
      <ChannelDirectory
        page="dm"
        selectedId="internal-secret-bot-01"
        channels={[]}
        bots={bots}
        channelsFailed={false}
        botsFailed={false}
        onSelect={vi.fn()}
      />,
    );
    const desktopSection = container.querySelector('section[aria-label="机器人"]')!;
    expect(desktopSection.innerHTML).not.toContain('internal-secret-bot-01');
    expect(desktopSection.innerHTML).not.toContain('internal-secret-bot-02');
    expect(desktopSection.innerHTML).not.toContain('@internal-secret-bot');
    expect(desktopSection.textContent).not.toContain('不应出现的内部描述文本');
    expect(desktopSection.textContent).not.toContain('另一段不应出现的副标题');
    expect(desktopSection.textContent).not.toContain('模型');

    const desktopRows = [...desktopSection.querySelectorAll('[data-bot-row]')];
    expect(desktopRows).toHaveLength(2);
    // Primary bot row has only the display name (no "主" badge) and has the running status dot.
    const primaryRowButton = desktopRows[0]!.querySelector<HTMLButtonElement>('button:first-child')!;
    expect(primaryRowButton.textContent).toBe('产品顾问');
    expect(primaryRowButton.getAttribute('title')).toBeNull();
    expect(primaryRowButton.querySelector('[data-bot-avatar]')?.getAttribute('data-avatar-shape')).toBe('prism');
    expect(primaryRowButton.querySelector('[data-bot-avatar]')?.getAttribute('data-avatar-color')).toBe('teal');
    expect(primaryRowButton.querySelector('[data-status-dot][data-live="true"]')).not.toBeNull();

    const idleRowButton = desktopRows[1]!.querySelector<HTMLButtonElement>('button:first-child')!;
    expect(idleRowButton.textContent).toBe('翻译助手');
    expect(idleRowButton.querySelector('[data-status-dot]')).toBeNull();

    // Mobile check.
    await renderUi(
      <MobileChannelList
        channels={[]}
        bots={bots}
        selectedId="internal-secret-bot-01"
        selectedPage="dm"
        onSelect={vi.fn()}
      />,
      'compact',
    );
    const mobileSection = container.querySelector('section[aria-label="机器人"]')!;
    expect(mobileSection.innerHTML).not.toContain('internal-secret-bot-01');
    expect(mobileSection.innerHTML).not.toContain('internal-secret-bot-02');
    expect(mobileSection.textContent).not.toContain('不应出现的内部描述文本');
    expect(mobileSection.textContent).not.toContain('另一段不应出现的副标题');
    const mobileRows = [...mobileSection.querySelectorAll('[data-bot-row]')];
    expect(mobileRows[0]!.querySelector('button:first-child')?.textContent).toBe('产品顾问');
    expect(mobileRows[0]!.querySelector('[data-status-dot][data-live="true"]')).not.toBeNull();
    expect(mobileRows[1]!.querySelector('button:first-child')?.textContent).toBe('翻译助手');
    expect(mobileRows[1]!.querySelector('[data-status-dot]')).toBeNull();
  });
});

describe('L2 minimalist CreateBotDialog and entry triggers (ac3)', () => {
  it('triggers onCreateBot from bottom "+ 新增机器人" button on both desktop and mobile', async () => {
    const onCreateDesktop = vi.fn();
    await renderUi(
      <ChannelDirectory
        page="channel"
        channels={[]}
        bots={[]}
        channelsFailed={false}
        botsFailed={false}
        onSelect={vi.fn()}
        onCreateBot={onCreateDesktop}
      />,
    );
    const desktopTrigger = container.querySelector<HTMLButtonElement>('[data-create-bot-trigger]')!;
    expect(desktopTrigger.textContent).toContain('新增机器人');
    await act(async () => { desktopTrigger.click(); });
    expect(onCreateDesktop).toHaveBeenCalledTimes(1);

    const onCreateMobile = vi.fn();
    await renderUi(
      <MobileChannelList
        channels={[]}
        bots={[]}
        onSelect={vi.fn()}
        onCreateBot={onCreateMobile}
      />,
      'compact',
    );
    const mobileTrigger = container.querySelector<HTMLButtonElement>('[data-create-bot-trigger]')!;
    expect(mobileTrigger.textContent).toContain('新增机器人');
    expect(mobileTrigger.className).toContain('w-full');
    expect(mobileTrigger.className).toContain('rounded-full');
    await act(async () => { mobileTrigger.click(); });
    expect(onCreateMobile).toHaveBeenCalledTimes(1);
  });

  it('ac3: renders no ID input or technical controls, live-updates xl avatar & name preview, prevents double submit, and navigates to the created bot', async () => {
    let resolveCreate!: (value: { bot: AgentBotSummary }) => void;
    agentRequestMock.mockImplementation((method: string) => {
      if (method === 'agent.create') {
        return new Promise<{ bot: AgentBotSummary }>((resolve) => {
          resolveCreate = resolve;
        });
      }
      if (method === 'agent.list') {
        return Promise.resolve({ bots: [] });
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const onOpenChange = vi.fn();
    const onCreated = vi.fn();
    const seededValues = [0.25, 0.5];
    let idx = 0;
    const rng = () => seededValues[idx++ % seededValues.length]!;

    await renderUi(
      <CreateBotDialog
        open={true}
        onOpenChange={onOpenChange}
        onCreated={onCreated}
        rng={rng}
      />,
      'regular',
    );

    const dialog = document.querySelector<HTMLElement>('[data-create-bot-dialog]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.className).toContain('sm:max-w-[420px]');

    // Exactly one input (name only), no ID field, no directory/location picker, no technical jargon.
    const inputs = dialog.querySelectorAll('input, textarea, select');
    expect(inputs).toHaveLength(1);
    const nameInput = inputs[0] as HTMLInputElement;
    expect(nameInput.placeholder).toBe('给机器人起个名字');
    expect(dialog.textContent).not.toMatch(/\bID\b|workspace|device|bot\.json|IDENTITY\.md|目录|路径/i);

    // Centered xl BotAvatar + live preview preselected randomly.
    const preview = dialog.querySelector<HTMLElement>('[data-create-bot-preview]')!;
    const previewAvatar = preview.querySelector<HTMLElement>('[data-bot-avatar]')!;
    expect(previewAvatar.getAttribute('data-avatar-size')).toBe('xl');
    expect(BOT_AVATAR_SHAPES).toContain(previewAvatar.getAttribute('data-avatar-shape'));
    expect(BOT_AVATAR_COLORS).toContain(previewAvatar.getAttribute('data-avatar-color'));

    // Pick a specific shape and color from BotAvatarPicker -> preview updates immediately.
    const beaconOption = dialog.querySelector<HTMLButtonElement>('[data-shape-option="beacon"]')!;
    const coralOption = dialog.querySelector<HTMLButtonElement>('[data-color-option="coral"]')!;
    await act(async () => {
      beaconOption.click();
      coralOption.click();
    });
    expect(previewAvatar.getAttribute('data-avatar-shape')).toBe('beacon');
    expect(previewAvatar.getAttribute('data-avatar-color')).toBe('coral');

    // Submit button disabled when name is blank.
    const submitButton = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submitButton.disabled).toBe(true);

    // Type display name -> preview updates in real time and submit enables.
    await act(async () => {
      setInputValue(nameInput, '灵感助手');
    });
    expect(preview.textContent).toContain('灵感助手');
    expect(submitButton.disabled).toBe(false);

    // Submit once; button disables while pending to prevent duplicate submission.
    await act(async () => {
      submitButton.click();
    });
    expect(submitButton.disabled).toBe(true);
    await act(async () => {
      submitButton.click();
    });
    expect(agentRequestMock).toHaveBeenCalledTimes(1);
    expect(agentRequestMock).toHaveBeenCalledWith('agent.create', {
      name: '灵感助手',
      avatar: { shape: 'beacon', color: 'coral' },
    });
    // Ensure no `id` field was sent.
    const payload = agentRequestMock.mock.calls[0]![1] as Record<string, unknown>;
    expect('id' in payload).toBe(false);

    const createdBot = makeBot({
      id: 'bot-a1b2c3',
      name: '灵感助手',
      avatar: { shape: 'beacon', color: 'coral' },
    });
    await act(async () => {
      resolveCreate({ bot: createdBot });
      await Promise.resolve();
    });

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onCreated).toHaveBeenCalledWith(createdBot);
    expect(cache.getQueryData<{ bots: AgentBotSummary[] }>(agentKeys.list)?.bots).toContainEqual(createdBot);
  });

  it('ac3: renders CreateBotDialog as a bottom Sheet on compact mobile layout', async () => {
    await renderUi(
      <CreateBotDialog
        open={true}
        onOpenChange={vi.fn()}
        onCreated={vi.fn()}
      />,
      'compact',
    );
    const sheet = document.querySelector<HTMLElement>('[data-create-bot-dialog]')!;
    expect(sheet).not.toBeNull();
    expect(sheet.getAttribute('data-side')).toBe('bottom');
    expect(sheet.querySelectorAll('input')).toHaveLength(1);
    expect(sheet.querySelector<HTMLInputElement>('input')!.placeholder).toBe('给机器人起个名字');
  });
});
