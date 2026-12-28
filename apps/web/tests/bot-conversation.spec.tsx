// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/dm?id=chief"}
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { LedgerEvent } from '@wrenyard/protocol/session';
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentBot, AgentSearchMessageMatch } from '../src/shell-contract';
import type { WorkspaceBridge } from '../src/workspace-bridge';
import { ColumnPageProvider } from '../src/renderer/lib/column-header';
import { clearFoldCache } from '../src/renderer/lib/conversation/fold';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { closeSidePanel, getSidePanelState } from '../src/renderer/lib/side-panel';
import { MobileTopBar } from '../src/renderer/app/mobile/MobileTopBar';
import { SidePanel } from '../src/renderer/app/side-panel/SidePanel';
import {
  BotConversationPage,
  dmMentionAt,
  extractMentionIds,
  filterMentionableBots,
  insertDisplayMention,
  prefillBotDraft,
  type BotComposerHandle,
} from '../src/renderer/pages/bots';

const { agentRequestMock, getPreferencesMock, navigateMock } = vi.hoisted(() => ({
  agentRequestMock: vi.fn(),
  getPreferencesMock: vi.fn(),
  navigateMock: vi.fn(async () => {}),
}));

vi.mock('@/renderer/lib/desktop', () => ({
  agentRequest: agentRequestMock,
  onAppearanceChanged: () => () => {},
  onDaemonChanged: () => () => {},
  onPreferencesChanged: () => () => {},
  onViewChanged: () => () => {},
  shell: {
    initialAppearance: { dark: false, reduceMotion: false },
    getPreferences: getPreferencesMock,
    onPreferencesChanged: () => () => {},
    navigate: navigateMock,
    openExternal: vi.fn(async () => {}),
  },
}));

const BASE_TIME = Date.parse('2026-12-27T09:00:00.000Z');
const isoOffset = (ms: number) => new Date(BASE_TIME + ms).toISOString();

const chiefBot: AgentBot = {
  id: 'chief-ops-01',
  name: '工坊主管',
  avatar: { shape: 'wren', color: 'cobalt' },
  description: '负责日常巡检与任务分派',
  enabled: true,
  status: 'idle',
  location: 'workspace',
  primary: true,
  directory: '/bots/chief-ops-01',
  tools: ['message'],
  queued: 0,
  sessionId: 'sess-chief',
};

const designerBot: AgentBot = {
  id: 'design-reviewer-99',
  name: '视觉设计师',
  avatar: { shape: 'prism', color: 'violet' },
  enabled: true,
  status: 'idle',
  location: 'device',
  primary: false,
  directory: '/bots/design-reviewer-99',
  tools: [],
  queued: 0,
};

const qaBot: AgentBot = {
  id: 'qa-guard-42',
  name: '质量验收员',
  avatar: { shape: 'beacon', color: 'emerald' },
  enabled: true,
  status: 'idle',
  location: 'workspace',
  primary: false,
  directory: '/bots/qa-guard-42',
  tools: [],
  queued: 0,
};

const disabledBot: AgentBot = {
  id: 'retired-bot-00',
  name: '停用助手',
  enabled: false,
  status: 'disabled',
  location: 'device',
  primary: false,
  directory: '/bots/retired-bot-00',
  tools: [],
  queued: 0,
};

const allBots = [chiefBot, designerBot, qaBot, disabledBot];

function makeTurns(count: number, startOffsetMs = 0): LedgerEvent[] {
  const events: LedgerEvent[] = [];
  let seq = 1;
  for (let turn = 1; turn <= count; turn += 1) {
    const at = isoOffset(startOffsetMs + turn * 60_000);
    events.push(
      { seq: seq++, at, type: 'turn.started', turn, id: `wake-${turn}`, text: `用户消息 #${turn}`, model: { provider: 'magpie', model: 'bot' } } as unknown as LedgerEvent,
      { seq: seq++, at, type: 'reply.sent', turn, text: `助手回复 #${turn}`, kind: 'final', source: 'agent-text' } as unknown as LedgerEvent,
      { seq: seq++, at, type: 'turn.finished', turn, id: `wake-${turn}`, status: 'completed' } as unknown as LedgerEvent,
    );
  }
  return events;
}

function setNativeValue(element: HTMLInputElement | HTMLTextAreaElement, value: string, caret = value.length) {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(element, value);
  element.setSelectionRange(caret, caret);
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('DM cross-bot mention pure helpers', () => {
  it('triggers on @ at line start or after whitespace and ignores embedded emails', () => {
    expect(dmMentionAt('@', 1)).toEqual({ start: 0, end: 1, query: '' });
    expect(dmMentionAt('@视觉', 3)).toEqual({ start: 0, end: 3, query: '视觉' });
    expect(dmMentionAt('请帮我问 @质量', 8)).toEqual({ start: 5, end: 8, query: '质量' });
    expect(dmMentionAt('foo@bar', 7)).toBeNull();
    expect(dmMentionAt('@视觉 你好', 6)).toBeNull();
  });

  it('filters only enabled non-self bots by display name without matching raw IDs', () => {
    expect(filterMentionableBots(allBots, chiefBot.id, '').map(b => b.id)).toEqual([
      designerBot.id,
      qaBot.id,
    ]);
    expect(filterMentionableBots(allBots, chiefBot.id, '设计').map(b => b.id)).toEqual([designerBot.id]);
    // Must not match raw bot.id when display name does not contain it.
    expect(filterMentionableBots(allBots, chiefBot.id, 'design-reviewer-99')).toEqual([]);
  });

  it('inserts @<displayName> and extracts deduplicated mention IDs on send', () => {
    const mention = dmMentionAt('请协助 @设计', 7)!;
    const inserted = insertDisplayMention('请协助 @设计', mention, designerBot.name);
    expect(inserted.text).toBe('请协助 @视觉设计师 ');
    expect(inserted.caret).toBe(inserted.text.length);

    const map = new Map([[designerBot.name, designerBot.id]]);
    expect(extractMentionIds('请协助 @视觉设计师 和 @质量验收员 一起确认', allBots, chiefBot.id, map)).toEqual([
      designerBot.id,
      qaBot.id,
    ]);
    // Self and disabled bots are never included.
    expect(extractMentionIds('@工坊主管 @停用助手 你好', allBots, chiefBot.id, new Map())).toEqual([]);
  });
});

describe('BotConversationPage unified conversation experience', () => {
  let container: HTMLDivElement;
  let root: Root;
  let cache: QueryClient;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    notifyManager.setScheduler(queueMicrotask);
    getPreferencesMock.mockResolvedValue({
      appearance: { colorMode: 'light', motion: 'system', zoom: 100 },
      session: { sendKey: 'enter' },
      notifications: { enabled: false },
    });
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    closeSidePanel();
  });

  afterEach(async () => {
    await act(() => root.unmount());
    closeSidePanel();
    clearFoldCache();
    cache.clear();
    container.remove();
    agentRequestMock.mockReset();
    getPreferencesMock.mockReset();
    navigateMock.mockReset();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    notifyManager.setScheduler(defaultScheduler);
  });

  function ControlledConversation(props: {
    bot?: AgentBot;
    bots?: readonly AgentBot[];
    layout?: ShellLayout;
    column?: boolean;
    generation?: number;
    prefill?: { text: string; key?: string | number };
    composerRef?: React.Ref<BotComposerHandle>;
    withSidePanel?: boolean;
    withMobileTopBar?: boolean;
  }) {
    const [draft, setDraft] = useState('');
    const bot = props.bot ?? chiefBot;
    const generation = props.generation ?? 1;
    const content = (
      <BotConversationPage
        key={bot.id}
        bot={bot}
        bots={props.bots ?? allBots}
        column={props.column ?? true}
        generation={generation}
        draft={draft}
        onDraftChange={setDraft}
        prefill={props.prefill}
        composerRef={props.composerRef}
      />
    );
    return (
      <QueryClientProvider client={cache}>
        <LayoutProvider value={props.layout ?? 'regular'}>
          {props.withMobileTopBar ? (
            <ColumnPageProvider page="dm">
              <MobileTopBar page="dm" canBack />
              {content}
            </ColumnPageProvider>
          ) : content}
          {props.withSidePanel && (
            <SidePanel
              api={{} as WorkspaceBridge}
              workspace={{ generation, bots: { data: { bots: props.bots ?? allBots } } } as never}
            />
          )}
        </LayoutProvider>
      </QueryClientProvider>
    );
  }

  it('AC1: renders unified header without raw bot ID, clutter badges or share button, and folds consecutive same-author messages', async () => {
    const events: LedgerEvent[] = [
      { seq: 1, at: isoOffset(0), type: 'turn.started', turn: 1, id: 'w1', text: '第一条消息', model: { provider: 'pi', model: 'bot' } },
      { seq: 2, at: isoOffset(10_000), type: 'reply.sent', turn: 1, text: '第一条回复', kind: 'progress', source: 'agent-text' },
      { seq: 3, at: isoOffset(60_000), type: 'reply.sent', turn: 1, text: '同作者 5 分钟内第二条回复', kind: 'final', source: 'agent-text' },
      { seq: 4, at: isoOffset(60_000), type: 'turn.finished', turn: 1, id: 'w1', status: 'completed' },
    ] as unknown as LedgerEvent[];

    agentRequestMock.mockImplementation(async (method: string, params?: { afterSeq?: number }) => {
      if (method === 'agent.events') {
        const afterSeq = params?.afterSeq ?? 0;
        const page = events.filter(e => e.seq > afterSeq);
        return { events: page, lastSeq: page.at(-1)?.seq ?? afterSeq, activeRuns: [] };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const botWithWarning: AgentBot = { ...chiefBot, warning: '模型配额偏低' };
    await act(async () => {
      root.render(<ControlledConversation bot={botWithWarning} />);
      await Promise.resolve();
    });

    const header = container.querySelector('header')!;
    expect(header).not.toBeNull();
    expect(header.querySelector('[data-bot-avatar]')).not.toBeNull();
    expect(header.textContent).toContain('工坊主管');
    expect(header.querySelector('button[aria-label="搜索聊天记录"]')).not.toBeNull();
    // Strictly no raw bot ID, Workspace/本机/主 badges, or Share button — header text is solely the display name.
    expect(header.textContent?.trim()).toBe('工坊主管');
    expect(header.textContent).not.toContain(chiefBot.id);
    expect(header.textContent).not.toMatch(/Workspace|本机|分享|Share/);
    // Warning appears in a restrained slim notice bar below header.
    const notice = container.querySelector('[data-bot-notice]')!;
    expect(notice.textContent).toContain('模型配额偏低');

    // Message stream uses DayDivider, MessageRow, 5-minute folding, hover copy toolbar, and dual anchors.
    await vi.waitFor(() => {
      expect(container.querySelectorAll('ol[aria-label="私聊消息"] > li[data-message-id]').length).toBe(3);
    });
    expect(container.querySelector('li[role="separator"]')).not.toBeNull();
    const rows = [...container.querySelectorAll<HTMLElement>('ol[aria-label="私聊消息"] > li[data-message-id]')];
    expect(rows[0]!.getAttribute('data-message-id')).toBe('dm-seq:1');
    expect(rows[1]!.getAttribute('data-message-id')).toBe('dm-seq:2');
    expect(rows[2]!.getAttribute('data-message-id')).toBe('alert:w1');
    expect(rows[2]!.getAttribute('data-dm-seq')).toBe('dm-seq:3');
    expect(rows[2]!.getAttribute('data-continued')).toBe('true');
    expect(rows[0]!.querySelector('[role="toolbar"] button[aria-label="复制消息"]')).not.toBeNull();
  });

  it('AC1 (mobile): portals avatar + display name and search button into MobileTopBar cleanly', async () => {
    agentRequestMock.mockResolvedValue({ events: [], lastSeq: 0, activeRuns: [] });
    await act(async () => {
      root.render(<ControlledConversation layout="compact" withMobileTopBar />);
      await Promise.resolve();
    });

    const topBar = container.querySelector('header.mobile-top-bar')!;
    expect(topBar.querySelector('[data-bot-avatar]')).not.toBeNull();
    expect(topBar.textContent).toContain('工坊主管');
    expect(topBar.textContent).not.toContain(chiefBot.id);
    expect(topBar.textContent).not.toMatch(/Workspace|本机|分享|Share/);
    expect(topBar.querySelector('button[aria-label="搜索聊天记录"]')).not.toBeNull();
  });

  it('AC2: expands search bar via icon or Cmd/Ctrl+F, debounces searchMessages, loads unrendered history, smooth-scrolls and highlights for 2.5s, and preserves reading position on Esc', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    // 55 turns = 110 messages (> initial window of 80), so early turns start unrendered!
    const events = makeTurns(55);
    const oldMatch: AgentSearchMessageMatch = {
      messageId: 'dm-seq:2',
      seq: 2,
      snippet: '助手回复 #1 关键字命中',
      author: 'bot',
      at: isoOffset(60_000),
    };
    const recentMatch: AgentSearchMessageMatch = {
      messageId: `dm-seq:${55 * 3 - 1}`,
      seq: 55 * 3 - 1,
      snippet: '助手回复 #55 关键字命中',
      author: 'bot',
      at: isoOffset(55 * 60_000),
    };

    const searchCalls: Array<{ id: string; query: string }> = [];
    agentRequestMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'agent.events') {
        const afterSeq = Number(params?.afterSeq ?? 0);
        const page = events.filter(e => e.seq > afterSeq);
        return { events: page, lastSeq: page.at(-1)?.seq ?? afterSeq, activeRuns: [] };
      }
      if (method === 'agent.searchMessages') {
        const query = String(params?.query ?? '');
        searchCalls.push({ id: String(params?.id ?? ''), query });
        if (query === '无结果词') return { matches: [], total: 0 };
        return { matches: [recentMatch, oldMatch], total: 2 };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;

    await act(async () => {
      root.render(<ControlledConversation />);
      await Promise.resolve();
    });
    // Initially only the latest 80 messages are rendered; dm-seq:2 is NOT in the DOM yet.
    expect(container.querySelector('[data-dm-seq="dm-seq:2"]')).toBeNull();

    // Open search via desktop Cmd/Ctrl+F on the conversation container.
    const conversation = container.querySelector<HTMLElement>('[data-bot-conversation]')!;
    await act(async () => {
      conversation.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }));
    });
    const searchInput = container.querySelector<HTMLInputElement>('[data-bot-search-bar] input[type="search"]')!;
    expect(searchInput).not.toBeNull();

    // Type keyword -> should NOT query before 200ms debounce.
    await act(async () => { setNativeValue(searchInput, '助手回复'); });
    expect(searchCalls).toHaveLength(0);

    await act(async () => { vi.advanceTimersByTime(200); await Promise.resolve(); });
    expect(searchCalls).toEqual([{ id: chiefBot.id, query: '助手回复' }]);
    expect(container.querySelector('[data-search-count]')?.textContent).toBe('1 / 2');
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });

    // Step to next match (the older unrendered message dm-seq:2).
    const nextBtn = container.querySelector<HTMLButtonElement>('button[aria-label="下一条匹配"]')!;
    await act(async () => { nextBtn.click(); await Promise.resolve(); });
    expect(container.querySelector('[data-search-count]')?.textContent).toBe('2 / 2');
    const oldRow = container.querySelector<HTMLElement>('[data-dm-seq="dm-seq:2"]')!;
    expect(oldRow).not.toBeNull();
    expect(oldRow.getAttribute('data-highlighted')).toBe('true');
    expect(scrollSpy).toHaveBeenLastCalledWith({ block: 'center', behavior: 'smooth' });

    // Highlight clears automatically after 2.5 seconds.
    await act(async () => { vi.advanceTimersByTime(2500); });
    expect(oldRow.getAttribute('data-highlighted')).toBeNull();

    // Empty match state displays 无匹配.
    await act(async () => { setNativeValue(searchInput, '无结果词'); });
    await act(async () => { vi.advanceTimersByTime(200); await Promise.resolve(); });
    expect(container.querySelector('[data-search-count]')?.textContent).toBe('无匹配');

    // Esc closes search bar without jumping scroll position back to bottom.
    const scroller = container.querySelector<HTMLElement>('[data-page-scroller]')!;
    scroller.scrollTop = 123;
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[data-bot-search-bar]')).toBeNull();
    expect(scroller.scrollTop).toBe(123);
  });

  it('AC3: shows avatar + display name only (no @bot.id) in private @ mention popover and sends mapped mention IDs to agent.wake', async () => {
    const wakeCalls: Array<Record<string, unknown>> = [];
    agentRequestMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'agent.events') return { events: [], lastSeq: 0, activeRuns: [] };
      if (method === 'agent.wake') {
        wakeCalls.push(params ?? {});
        return { queued: 1 };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    await act(async () => {
      root.render(<ControlledConversation />);
      await Promise.resolve();
    });

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="发送私信"]')!;
    await act(async () => { setNativeValue(textarea, '请联合 @', 5); });

    const popover = container.querySelector<HTMLElement>('[data-bot-mention-popover]')!;
    expect(popover).not.toBeNull();
    const options = [...popover.querySelectorAll<HTMLElement>('[role="option"]')];
    // Only enabled non-self bots appear (designerBot & qaBot; chiefBot and disabledBot excluded).
    expect(options).toHaveLength(2);
    expect(options.map(o => o.textContent)).toEqual(['视觉设计师', '质量验收员']);
    // Strictly no raw bot IDs or @id strings anywhere in the popover!
    expect(popover.textContent).not.toContain(designerBot.id);
    expect(popover.textContent).not.toContain(qaBot.id);
    expect(popover.textContent).not.toContain('@');
    expect(options.every(o => o.querySelector('[data-bot-avatar]') !== null)).toBe(true);

    // Filter by display name and pick via click.
    await act(async () => { setNativeValue(textarea, '请联合 @设计', 7); });
    const filtered = [...container.querySelectorAll<HTMLElement>('[data-bot-mention-popover] [role="option"]')];
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.textContent).toBe('视觉设计师');

    await act(async () => { filtered[0]!.click(); });
    expect(textarea.value).toBe('请联合 @视觉设计师 ');
    expect(container.querySelector('[data-bot-mention-popover]')).toBeNull();

    // Complete message and submit.
    await act(async () => { setNativeValue(textarea, '请联合 @视觉设计师 一起评审方案'); });
    const submitBtn = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => { submitBtn.click(); await Promise.resolve(); });

    expect(wakeCalls).toEqual([{
      id: chiefBot.id,
      text: '请联合 @视觉设计师 一起评审方案',
      mentions: [designerBot.id],
    }]);
    expect(textarea.value).toBe('');
  });

  it('supports external draft prefill via route state prop, imperative ref, and prefillBotDraft helper with end-cursor focus', async () => {
    agentRequestMock.mockResolvedValue({ events: [], lastSeq: 0, activeRuns: [] });
    const composerRef = React.createRef<BotComposerHandle>();

    await act(async () => {
      root.render(
        <ControlledConversation
          prefill={{ text: '帮我修改例行任务：每日巡检', key: 'routine-1' }}
          composerRef={composerRef}
        />,
      );
      await Promise.resolve();
    });

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="发送私信"]')!;
    expect(textarea.value).toBe('帮我修改例行任务：每日巡检');
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(textarea.value.length);
    expect(textarea.selectionEnd).toBe(textarea.value.length);

    // Explicit helper call updates draft and moves cursor to end.
    await act(async () => { prefillBotDraft(chiefBot.id, '请调整早报发送时间到 09:30'); });
    expect(textarea.value).toBe('请调整早报发送时间到 09:30');
    expect(textarea.selectionStart).toBe(textarea.value.length);

    // Imperative handle call also works directly.
    await act(async () => { composerRef.current!.prefill('通过句柄预填草稿'); });
    expect(textarea.value).toBe('通过句柄预填草稿');
    expect(textarea.selectionStart).toBe(textarea.value.length);
  });

  it('opens bot-profile in desktop SidePanel and mobile MobileStackView when clicking top bar, with no raw ID or share button', async () => {
    agentRequestMock.mockImplementation(async (method: string) => {
      if (method === 'agent.events') return { events: makeTurns(2), lastSeq: 6, activeRuns: [] };
      if (method === 'agent.list') return { bots: allBots };
      if (method === 'agent.permissions.list') {
        return { bots: [{ bot: chiefBot, projects: '*', permissions: ['message'] }] };
      }
      if (method === 'connector.list') return { connectors: [] };
      if (method === 'routine.list') return { routines: [] };
      if (method === 'agent.get') {
        return {
          bot: chiefBot,
          config: '{}',
          identity: '你是工坊主管，负责每日巡检。',
          memory: [{ name: 'notes.md', size: 128, updatedAt: isoOffset(0) }],
        };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    // Desktop side panel
    await act(async () => {
      root.render(<ControlledConversation layout="regular" withSidePanel />);
      await Promise.resolve();
    });

    const trigger = container.querySelector<HTMLButtonElement>('[data-bot-profile-trigger]')!;
    await act(async () => { trigger.click(); await Promise.resolve(); });

    expect(getSidePanelState()).toMatchObject({
      view: 'bot-profile',
      botId: chiefBot.id,
      botName: chiefBot.name,
    });
    const panel = container.querySelector<HTMLElement>('[data-side-panel="bot-profile"]')!;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain('机器人资料');
    expect(panel.textContent).toContain('工坊主管');
    expect(panel.querySelector('[data-bot-profile-edit]')).not.toBeNull();
    expect(panel.textContent).not.toContain(chiefBot.id);
    expect(panel.textContent).not.toMatch(/分享|Share/);

    // Expand collapsible advanced section to verify memory listing.
    const advancedTrigger = panel.querySelector<HTMLButtonElement>('[data-advanced-trigger]')!;
    await act(async () => { advancedTrigger.click(); await Promise.resolve(); });
    await vi.waitFor(() => {
      expect(panel.textContent).toContain('notes.md');
    });

    // Mobile stack view & scroll position preservation on return
    closeSidePanel();
    await act(async () => {
      root.render(<ControlledConversation layout="compact" withSidePanel />);
      await Promise.resolve();
    });
    const scroller = container.querySelector<HTMLElement>('[data-page-scroller]')!;
    Object.defineProperty(scroller, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    scroller.scrollTop = 240;
    await act(async () => { scroller.dispatchEvent(new Event('scroll')); });

    const mobileTrigger = container.querySelector<HTMLButtonElement>('[data-bot-profile-trigger]')!;
    await act(async () => { mobileTrigger.click(); await Promise.resolve(); });
    expect(container.querySelector('[data-bot-profile]')).not.toBeNull();
    expect(container.querySelector('section[aria-label="机器人资料"]')).not.toBeNull();

    // Return from mobile secondary view restores scroll position.
    await act(async () => {
      closeSidePanel();
      await Promise.resolve();
    });
    expect(scroller.scrollTop).toBe(240);
  });

  it('renders cached DM messages immediately on re-entry with stable scroll position and fetches only incremental events (afterSeq > 0)', async () => {
    const chiefInitial = makeTurns(12); // seq 1..36 (24 visible rows)
    const designerInitial = makeTurns(2); // seq 1..6 (4 visible rows)
    const chiefDelta: LedgerEvent[] = [
      { seq: 37, at: isoOffset(20 * 60_000), type: 'turn.started', turn: 13, id: 'wake-13', text: '增量用户消息 #13', model: { provider: 'magpie', model: 'bot' } },
      { seq: 38, at: isoOffset(20 * 60_000), type: 'reply.sent', turn: 13, text: '增量助手回复 #13', kind: 'final', source: 'agent-text' },
      { seq: 39, at: isoOffset(20 * 60_000), type: 'turn.finished', turn: 13, id: 'wake-13', status: 'completed' },
    ] as unknown as LedgerEvent[];

    const eventCalls: Array<{ id: string; afterSeq: number }> = [];
    let holdChiefReentry = false;
    let resolveChiefReentry!: (result: { events: LedgerEvent[]; lastSeq: number; activeRuns: [] }) => void;

    agentRequestMock.mockImplementation((method: string, params?: { id?: string; afterSeq?: number }) => {
      if (method !== 'agent.events') throw new Error(`Unexpected method ${method}`);
      const id = String(params?.id ?? '');
      const afterSeq = Number(params?.afterSeq ?? 0);
      eventCalls.push({ id, afterSeq });
      if (id === chiefBot.id) {
        if (holdChiefReentry) {
          return new Promise((resolve) => { resolveChiefReentry = resolve; });
        }
        const page = chiefInitial.filter(e => e.seq > afterSeq);
        return Promise.resolve({ events: page, lastSeq: page.at(-1)?.seq ?? afterSeq, activeRuns: [] });
      }
      if (id === designerBot.id) {
        const page = designerInitial.filter(e => e.seq > afterSeq);
        return Promise.resolve({ events: page, lastSeq: page.at(-1)?.seq ?? afterSeq, activeRuns: [] });
      }
      return Promise.resolve({ events: [], lastSeq: afterSeq, activeRuns: [] });
    });

    // 1. Initial visit to chiefBot: loads seq 1..36 from afterSeq = 0.
    await act(async () => {
      root.render(<ControlledConversation bot={chiefBot} generation={1} />);
      await Promise.resolve();
    });
    expect(container.querySelectorAll('ol[aria-label="私聊消息"] > li[data-message-id]').length).toBe(24);
    expect(eventCalls).toEqual([{ id: chiefBot.id, afterSeq: 0 }]);

    // Scroll up away from the bottom to simulate reading earlier history.
    const scroller1 = container.querySelector<HTMLElement>('[data-page-scroller]')!;
    Object.defineProperty(scroller1, 'scrollHeight', { value: 1600, configurable: true });
    Object.defineProperty(scroller1, 'clientHeight', { value: 400, configurable: true });
    scroller1.scrollTop = 260;
    await act(async () => { scroller1.dispatchEvent(new Event('scroll')); });

    // 2. Switch to designerBot (unmounts chiefBot via key={bot.id}).
    await act(async () => {
      root.render(<ControlledConversation bot={designerBot} generation={1} />);
      await Promise.resolve();
    });
    expect(container.querySelectorAll('ol[aria-label="私聊消息"] > li[data-message-id]').length).toBe(4);

    // 3. Return to chiefBot while background incremental request is STILL PENDING:
    //    must immediately render cached messages, never flash empty state, preserve scrollTop,
    //    and request only afterSeq = 36 (> 0).
    holdChiefReentry = true;
    await act(async () => {
      root.render(<ControlledConversation bot={chiefBot} generation={1} />);
    });

    expect(container.textContent).not.toContain('暂无私聊消息');
    expect(container.querySelectorAll('ol[aria-label="私聊消息"] > li[data-message-id]').length).toBe(24);
    expect(container.textContent).toContain('助手回复 #12');
    const scroller2 = container.querySelector<HTMLElement>('[data-page-scroller]')!;
    expect(scroller2.scrollTop).toBe(260);
    expect(eventCalls.at(-1)).toEqual({ id: chiefBot.id, afterSeq: 36 });

    // 4. Resolve incremental background poll: appends delta messages without jumping scrollTop away from 260.
    await act(async () => {
      resolveChiefReentry({ events: chiefDelta, lastSeq: 39, activeRuns: [] });
      await Promise.resolve();
    });
    expect(container.querySelectorAll('ol[aria-label="私聊消息"] > li[data-message-id]').length).toBe(26);
    expect(container.textContent).toContain('增量助手回复 #13');
    expect(scroller2.scrollTop).toBe(260);
    expect(container.querySelector('[data-unread-capsule]')?.textContent).toContain('2 条新消息');
  });

  it('clears cached DM messages and reloads from afterSeq=0 on bot sessionId rotation or workspace generation change', async () => {
    const eventCalls: Array<{ id: string; afterSeq: number }> = [];
    let activeEvents: LedgerEvent[] = [
      { seq: 1, at: isoOffset(0), type: 'turn.started', turn: 1, id: 'w-old', text: '旧会话消息', model: { provider: 'pi', model: 'bot' } },
      { seq: 2, at: isoOffset(1_000), type: 'reply.sent', turn: 1, text: '旧会话回复', kind: 'final', source: 'agent-text' },
      { seq: 3, at: isoOffset(2_000), type: 'turn.finished', turn: 1, id: 'w-old', status: 'completed' },
    ] as unknown as LedgerEvent[];

    agentRequestMock.mockImplementation(async (method: string, params?: { id?: string; afterSeq?: number }) => {
      if (method !== 'agent.events') throw new Error(`Unexpected method ${method}`);
      const id = String(params?.id ?? '');
      const afterSeq = Number(params?.afterSeq ?? 0);
      eventCalls.push({ id, afterSeq });
      const page = activeEvents.filter(e => e.seq > afterSeq);
      return { events: page, lastSeq: page.at(-1)?.seq ?? afterSeq, activeRuns: [] };
    });

    // 1. Load initial session (sess-chief, generation 1).
    await act(async () => {
      root.render(<ControlledConversation bot={chiefBot} generation={1} />);
      await Promise.resolve();
    });
    expect(container.textContent).toContain('旧会话回复');
    expect(eventCalls).toEqual([{ id: chiefBot.id, afterSeq: 0 }]);

    // 2. Rotate bot.sessionId -> clears cache & reloads from afterSeq = 0.
    activeEvents = [
      { seq: 1, at: isoOffset(10_000), type: 'turn.started', turn: 1, id: 'w-rot', text: '轮转后消息', model: { provider: 'pi', model: 'bot' } },
      { seq: 2, at: isoOffset(11_000), type: 'reply.sent', turn: 1, text: '轮转后回复', kind: 'final', source: 'agent-text' },
      { seq: 3, at: isoOffset(12_000), type: 'turn.finished', turn: 1, id: 'w-rot', status: 'completed' },
    ] as unknown as LedgerEvent[];
    const rotatedBot: AgentBot = { ...chiefBot, sessionId: 'sess-chief-rotated' };
    await act(async () => {
      root.render(<ControlledConversation bot={rotatedBot} generation={1} />);
      await Promise.resolve();
    });
    expect(eventCalls).toEqual([
      { id: chiefBot.id, afterSeq: 0 },
      { id: chiefBot.id, afterSeq: 0 },
    ]);
    expect(container.textContent).not.toContain('旧会话回复');
    expect(container.textContent).toContain('轮转后回复');

    // 3. Change workspace generation (1 -> 2) -> clears cache & reloads from afterSeq = 0.
    activeEvents = [
      { seq: 1, at: isoOffset(20_000), type: 'turn.started', turn: 1, id: 'w-gen2', text: '新工作区消息', model: { provider: 'pi', model: 'bot' } },
      { seq: 2, at: isoOffset(21_000), type: 'reply.sent', turn: 1, text: '新工作区回复', kind: 'final', source: 'agent-text' },
      { seq: 3, at: isoOffset(22_000), type: 'turn.finished', turn: 1, id: 'w-gen2', status: 'completed' },
    ] as unknown as LedgerEvent[];
    await act(async () => {
      root.render(<ControlledConversation bot={rotatedBot} generation={2} />);
      await Promise.resolve();
    });
    expect(eventCalls).toEqual([
      { id: chiefBot.id, afterSeq: 0 },
      { id: chiefBot.id, afterSeq: 0 },
      { id: chiefBot.id, afterSeq: 0 },
    ]);
    expect(container.textContent).not.toContain('轮转后回复');
    expect(container.textContent).toContain('新工作区回复');
  });

  it('WY-885 AC2 (empty state): clicking Bot avatar in empty DM opens that Bot profile', async () => {
    agentRequestMock.mockImplementation(async (method: string) => {
      if (method === 'agent.events') return { events: [], lastSeq: 0, activeRuns: [] };
      if (method === 'agent.list') return { bots: allBots };
      if (method === 'agent.permissions.list') {
        return { bots: [{ bot: chiefBot, projects: '*', permissions: ['message'] }] };
      }
      if (method === 'connector.list') return { connectors: [] };
      if (method === 'routine.list') return { routines: [] };
      if (method === 'agent.get') {
        return { bot: chiefBot, config: '{}', identity: '', memory: [] };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    await act(async () => {
      root.render(<ControlledConversation layout="regular" withSidePanel />);
      await Promise.resolve();
    });
    const emptyAvatarBtn = container.querySelector<HTMLButtonElement>('[data-bot-empty-avatar-trigger]')!;
    expect(emptyAvatarBtn).not.toBeNull();
    await act(async () => { emptyAvatarBtn.click(); await Promise.resolve(); });
    expect(getSidePanelState()).toMatchObject({
      view: 'bot-profile',
      botId: chiefBot.id,
      botName: chiefBot.name,
    });
  });

  it('WY-885 AC2 (messages): clicking Bot avatar in DM message stream opens that Bot profile, while user avatar is not clickable', async () => {
    const events: LedgerEvent[] = [
      { seq: 1, at: isoOffset(0), type: 'turn.started', turn: 1, id: 'w1', text: '普通用户消息', model: { provider: 'magpie', model: 'bot' } },
      { seq: 2, at: isoOffset(5_000), type: 'reply.sent', turn: 1, text: '主管回复', kind: 'final', source: 'agent-text' },
      { seq: 3, at: isoOffset(5_000), type: 'turn.finished', turn: 1, id: 'w1', status: 'completed' },
      { seq: 4, at: isoOffset(120_000), type: 'turn.started', turn: 2, id: 'w2', text: '跨 Bot 协助消息', sender: { botId: designerBot.id }, model: { provider: 'magpie', model: 'bot' } },
      { seq: 5, at: isoOffset(125_000), type: 'turn.finished', turn: 2, id: 'w2', status: 'completed' },
    ] as unknown as LedgerEvent[];

    agentRequestMock.mockImplementation(async (method: string, params?: { afterSeq?: number }) => {
      if (method === 'agent.events') {
        const afterSeq = params?.afterSeq ?? 0;
        const page = events.filter((e) => e.seq > afterSeq);
        return { events: page, lastSeq: page.at(-1)?.seq ?? afterSeq, activeRuns: [] };
      }
      if (method === 'agent.list') return { bots: allBots };
      if (method === 'agent.permissions.list') {
        return {
          bots: [
            { bot: chiefBot, projects: '*', permissions: ['message'] },
            { bot: designerBot, projects: '*', permissions: ['message'] },
          ],
        };
      }
      if (method === 'connector.list') return { connectors: [] };
      if (method === 'routine.list') return { routines: [] };
      if (method === 'agent.get') {
        return { bot: chiefBot, config: '{}', identity: '', memory: [] };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    await act(async () => {
      root.render(
        <ControlledConversation
          bot={{ ...chiefBot, sessionId: 'sess-chief-wy885-messages' }}
          layout="regular"
          withSidePanel
        />,
      );
      await Promise.resolve();
    });

    const userRow = await vi.waitFor(() => {
      const row = [...container.querySelectorAll<HTMLLIElement>('ol > li[data-message-id]')]
        .find((li) => li.textContent?.includes('普通用户消息'));
      expect(row).toBeDefined();
      return row!;
    });
    expect(userRow.querySelector('[data-bot-avatar-trigger]')).toBeNull();

    const chiefAvatarBtn = container.querySelector<HTMLButtonElement>(`[data-bot-avatar-trigger="${chiefBot.id}"]`)!;
    expect(chiefAvatarBtn).not.toBeNull();
    await act(async () => { chiefAvatarBtn.click(); await Promise.resolve(); });
    expect(getSidePanelState()).toMatchObject({
      view: 'bot-profile',
      botId: chiefBot.id,
      botName: chiefBot.name,
    });

    const designerAvatarBtn = container.querySelector<HTMLButtonElement>(`[data-bot-avatar-trigger="${designerBot.id}"]`)!;
    expect(designerAvatarBtn).not.toBeNull();
    await act(async () => { designerAvatarBtn.click(); await Promise.resolve(); });
    expect(getSidePanelState()).toMatchObject({
      view: 'bot-profile',
      botId: designerBot.id,
      botName: designerBot.name,
    });
  });
});
