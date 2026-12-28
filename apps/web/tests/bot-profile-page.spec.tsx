// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/dm?id=custom-ops-01"}
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  AgentPermissionBot,
  ConnectorRecord,
} from '@wrenyard/protocol/agent';
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentBot, Routine } from '../src/shell-contract';
import type { WorkspaceBridge } from '../src/workspace-bridge';
import { ChannelDirectory } from '../src/renderer/app/ChannelDirectory';
import { SidePanel } from '../src/renderer/app/side-panel/SidePanel';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { closeSidePanel, getSidePanelState } from '../src/renderer/lib/side-panel';
import { useAgentsQuery } from '../src/renderer/pages/agents/queries';
import {
  BotConversationPage,
  BotProfilePanel,
  botRuntimeEnvs,
  connectorsSummaryLabel,
  routinesSummaryLabel,
} from '../src/renderer/pages/bots';

const { agentRequestMock, getPreferencesMock, catalogMock } = vi.hoisted(() => ({
  agentRequestMock: vi.fn(),
  getPreferencesMock: vi.fn(),
  catalogMock: vi.fn(),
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
    navigate: vi.fn(async () => {}),
    openExternal: vi.fn(async () => {}),
    project: {
      catalog: catalogMock,
    },
  },
}));

function makeBot(overrides: Partial<AgentBot> & Pick<AgentBot, 'id' | 'name'>): AgentBot {
  return {
    enabled: true,
    notifications: true,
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

function makeConnector(overrides: Partial<ConnectorRecord> & Pick<ConnectorRecord, 'id' | 'botId'>): ConnectorRecord {
  return {
    platform: 'telegram',
    members: [],
    enabled: true,
    credentialsConfigured: { token: true },
    status: 'connected',
    ...overrides,
  };
}

function makeRoutine(overrides: Partial<Routine> & Pick<Routine, 'id' | 'botId'>): Routine {
  return {
    prompt: '每日巡检摘要',
    state: 'active',
    intervalMinutes: 60,
    ...overrides,
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('L1 bot profile summary helpers', () => {
  it('computes connector summary for connected, configured-disconnected, and empty states', () => {
    expect(connectorsSummaryLabel([], 'bot-a')).toBe('未连接');
    expect(
      connectorsSummaryLabel([makeConnector({ id: 'c1', botId: 'bot-b', status: 'connected' })], 'bot-a'),
    ).toBe('未连接');
    expect(
      connectorsSummaryLabel([
        makeConnector({ id: 'c1', botId: 'bot-a', status: 'disconnected' }),
        makeConnector({ id: 'c2', botId: 'bot-a', status: 'error' }),
      ], 'bot-a'),
    ).toBe('已配置 2 个');
    expect(
      connectorsSummaryLabel([
        makeConnector({ id: 'c1', botId: 'bot-a', status: 'connected' }),
        makeConnector({ id: 'c2', botId: 'bot-a', status: 'disconnected' }),
        makeConnector({ id: 'c3', botId: 'bot-a', status: 'connected' }),
      ], 'bot-a'),
    ).toBe('已连接 2 个');
  });

  it('computes routines summary for active, paused-only, and empty states', () => {
    expect(routinesSummaryLabel([], 'bot-a')).toBe('暂无');
    expect(
      routinesSummaryLabel([makeRoutine({ id: 'r1', botId: 'bot-b', state: 'active' })], 'bot-a'),
    ).toBe('暂无');
    expect(
      routinesSummaryLabel([
        makeRoutine({ id: 'r1', botId: 'bot-a', state: 'paused' }),
        makeRoutine({ id: 'r2', botId: 'bot-a', state: 'paused' }),
      ], 'bot-a'),
    ).toBe('已暂停 2 项');
    expect(
      routinesSummaryLabel([
        makeRoutine({ id: 'r1', botId: 'bot-a', state: 'active' }),
        makeRoutine({ id: 'r2', botId: 'bot-a', state: 'paused' }),
        makeRoutine({ id: 'r3', botId: 'bot-a', state: 'active' }),
      ], 'bot-a'),
    ).toBe('运行中 2 项');
  });
});

describe('L2 BotProfilePanel & EditBotDialog (WY-876)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let cache: QueryClient;

  const customBot = makeBot({
    id: 'custom-ops-01',
    name: '巡检助手',
    avatar: { shape: 'wren', color: 'cobalt' },
    description: '负责每日例行巡检',
    notifications: true,
    primary: true,
  });

  const projectBot = makeBot({
    id: 'demo-proj-bot',
    name: '#demo-proj',
    avatar: { shape: 'anvil', color: 'slate' },
    notifications: true,
    primary: false,
  });

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    notifyManager.setScheduler(queueMicrotask);
    getPreferencesMock.mockResolvedValue({
      appearance: { colorMode: 'light', motion: 'system', zoom: 100 },
      session: { sendKey: 'enter' },
      notifications: { enabled: false },
    });
    catalogMock.mockResolvedValue([
      { name: 'demo-proj' },
      { name: 'demo-proj/web' },
      { name: 'infra' },
    ]);
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    cache = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    closeSidePanel();
    document.documentElement.classList.remove('dark');
  });

  afterEach(async () => {
    await act(() => root.unmount());
    closeSidePanel();
    cache.clear();
    container.remove();
    document.documentElement.classList.remove('dark');
    agentRequestMock.mockReset();
    getPreferencesMock.mockReset();
    catalogMock.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    notifyManager.setScheduler(defaultScheduler);
  });

  function setupBackend(options?: {
    bots?: AgentBot[];
    permissions?: AgentPermissionBot[];
    connectors?: ConnectorRecord[];
    routines?: Routine[];
    memory?: Array<{ name: string; size: number; updatedAt: string }>;
    onUpdate?: (params: Record<string, unknown>) => Promise<unknown> | void;
    onDelete?: (params: { id: string }) => Promise<unknown> | void;
    onPermissionUpdate?: (params: Record<string, unknown>) => Promise<unknown> | void;
  }) {
    let bots = [...(options?.bots ?? [customBot, projectBot])];
    let permissions: AgentPermissionBot[] = options?.permissions ?? [
      { bot: customBot, projects: '*', permissions: ['message'] },
      { bot: projectBot, project: 'demo-proj', projects: ['demo-proj'], permissions: ['agent', 'message'] },
    ];
    let connectors = [...(options?.connectors ?? [makeConnector({ id: 'conn-1', botId: customBot.id, status: 'connected' })])];
    let routines = [...(options?.routines ?? [
      makeRoutine({ id: 'rt-1', botId: customBot.id, name: '早报巡检', state: 'active' }),
      makeRoutine({ id: 'rt-2', botId: customBot.id, name: '晚报复盘', state: 'paused' }),
    ])];
    const memory = options?.memory ?? [
      { name: 'runbook.md', size: 2048, updatedAt: '2026-12-27T08:00:00.000Z' },
    ];

    agentRequestMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'agent.list') return { bots };
      if (method === 'agent.events') return { events: [], lastSeq: 0, activeRuns: [] };
      if (method === 'agent.get') {
        const target = bots.find((b) => b.id === params?.id) ?? customBot;
        return { bot: target, config: '{}', identity: '巡检职责说明', memory };
      }
      if (method === 'agent.permissions.list') return { bots: permissions };
      if (method === 'connector.list') return { connectors };
      if (method === 'routine.list') return { routines };
      if (method === 'agent.update') {
        if (options?.onUpdate) {
          const override = await options.onUpdate(params ?? {});
          if (override !== undefined) return override;
        }
        const id = String(params?.id);
        bots = bots.map((b) => {
          if (b.id !== id) return b;
          const nextDesc =
            params && 'description' in params
              ? (params.description === null || params.description === '' ? undefined : String(params.description))
              : b.description;
          return {
            ...b,
            ...(params?.name !== undefined ? { name: String(params.name) } : {}),
            ...(params?.avatar !== undefined ? { avatar: params.avatar as AgentBot['avatar'] } : {}),
            ...(params?.notifications !== undefined ? { notifications: Boolean(params.notifications) } : {}),
            description: nextDesc,
          };
        });
        const updated = bots.find((b) => b.id === id)!;
        permissions = permissions.map((entry) => (entry.bot.id === id ? { ...entry, bot: updated } : entry));
        return { bot: updated };
      }
      if (method === 'agent.permissions.update') {
        if (options?.onPermissionUpdate) {
          const override = await options.onPermissionUpdate(params ?? {});
          if (override !== undefined) return override;
        }
        const id = String(params?.id);
        let nextPermissions: ('agent' | 'message')[] = ['message'];
        permissions = permissions.map((entry) => {
          if (entry.bot.id !== id) return entry;
          if ('projects' in (params ?? {})) {
            nextPermissions = entry.permissions ?? [];
            return { ...entry, projects: params!.projects as AgentPermissionBot['projects'] };
          }
          const perm = params!.permission as 'agent' | 'message';
          const enabled = Boolean(params!.enabled);
          const set = new Set(entry.permissions ?? []);
          if (enabled) set.add(perm);
          else set.delete(perm);
          nextPermissions = [...set];
          return { ...entry, permissions: nextPermissions };
        });
        return { permissions: nextPermissions };
      }
      if (method === 'agent.delete') {
        const id = String(params?.id);
        if (options?.onDelete) {
          const override = await options.onDelete({ id });
          if (override !== undefined) return override;
        }
        bots = bots.filter((b) => b.id !== id);
        permissions = permissions.filter((entry) => entry.bot.id !== id);
        connectors = connectors.filter((c) => c.botId !== id);
        routines = routines.filter((r) => r.botId !== id);
        return { deleted: true };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    return {
      getBots: () => bots,
    };
  }

  function LiveWorkspaceHarness({
    layout = 'regular',
    selectedBotId = customBot.id,
    onBotDeleted,
  }: {
    layout?: ShellLayout;
    selectedBotId?: string;
    onBotDeleted?: (id: string) => void;
  }) {
    const botsQuery = useAgentsQuery(true);
    const [draft, setDraft] = useState('');
    const list = botsQuery.data?.bots ?? [];
    const activeBot = list.find((b) => b.id === selectedBotId);
    const workspaceStub = {
      generation: 1,
      bots: botsQuery,
      channels: {
        data: {
          channels: [
            {
              id: 'ch-demo',
              name: 'demo-proj',
              rootProject: 'demo-proj',
              ownerBotId: projectBot.id,
              memberBotIds: [projectBot.id],
              createdAt: '2026-12-27T00:00:00.000Z',
            },
          ],
        },
      },
    };
    return (
      <LayoutProvider value={layout}>
        <div className="flex">
          <ChannelDirectory
            page="dm"
            selectedId={selectedBotId}
            channels={[]}
            bots={list}
            channelsFailed={false}
            botsFailed={false}
            onSelect={vi.fn()}
          />
          {activeBot && (
            <BotConversationPage
              bot={activeBot}
              bots={list}
              column
              generation={1}
              draft={draft}
              onDraftChange={setDraft}
            />
          )}
          <SidePanel
            api={{} as WorkspaceBridge}
            workspace={workspaceStub as never}
            onBotDeleted={onBotDeleted}
          />
        </div>
      </LayoutProvider>
    );
  }

  it('AC1: displays centered identity header without raw ID or share button across light/dark and desktop/mobile, supports core drill-downs and collapsible advanced permissions/memory', async () => {
    setupBackend();

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <LiveWorkspaceHarness layout="regular" />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });

    // Desktop entry via info button opens SidePanel bot-profile.
    const infoButton = await vi.waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>('[data-bot-info-trigger]');
      expect(btn).not.toBeNull();
      return btn!;
    });
    await act(async () => { infoButton.click(); await Promise.resolve(); });

    const sidePanel = container.querySelector<HTMLElement>('[data-side-panel="bot-profile"]')!;
    expect(sidePanel).not.toBeNull();
    expect(sidePanel.querySelector('header')?.textContent).toContain('机器人资料');
    expect(sidePanel.querySelector('button[aria-label="关闭详情"]')).not.toBeNull();

    // Section 1: Centered header with 80px avatar, pill Edit button below it, display name & description; NO raw ID or share button.
    const headerSection = sidePanel.querySelector<HTMLElement>('[data-bot-profile-header]')!;
    expect(headerSection.className).toContain('items-center');
    expect(headerSection.className).toContain('text-center');
    const avatar = headerSection.querySelector<HTMLElement>('[data-bot-avatar]')!;
    expect(avatar.className).toContain('size-20');
    expect(avatar.getAttribute('data-avatar-shape')).toBe('wren');
    expect(avatar.getAttribute('data-avatar-color')).toBe('cobalt');
    const editBtn = headerSection.querySelector<HTMLButtonElement>('[data-bot-profile-edit]')!;
    expect(editBtn.textContent).toContain('编辑');
    expect(headerSection.querySelector('[data-bot-profile-name]')?.textContent).toBe('巡检助手');
    expect(headerSection.querySelector('[data-bot-profile-description]')?.textContent).toBe('负责每日例行巡检');
    expect(sidePanel.textContent).not.toContain(customBot.id);
    expect(sidePanel.textContent).not.toMatch(/分享|Share/);

    // Dark mode preserves clean rendering and themed avatar surface.
    document.documentElement.classList.add('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(sidePanel.querySelector('[data-bot-avatar]')?.getAttribute('data-avatar-color')).toBe('cobalt');

    // Section 2: Core capabilities summaries & drill-downs into SidePanel stack.
    await vi.waitFor(() => {
      expect(sidePanel.querySelector('[data-profile-summary="connectors"]')?.textContent).toBe('已连接 1 个');
      expect(sidePanel.querySelector('[data-profile-summary="routines"]')?.textContent).toBe('运行中 1 项');
    });
    const notifRow = sidePanel.querySelector<HTMLElement>('[data-profile-entry="notifications"]')!;
    expect(notifRow.textContent).toContain('消息通知');
    expect(notifRow.textContent).toContain('接收该机器人的主动提醒与推送');
    expect(notifRow.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true');

    // Drill into External Connectors and return via SidePanel back button.
    await act(async () => {
      sidePanel.querySelector<HTMLButtonElement>('[data-profile-entry="connectors"]')!.click();
      await Promise.resolve();
    });
    expect(getSidePanelState().view).toBe('bot-connectors');
    expect(container.querySelector('[data-page="bot-connectors-list"]')).not.toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!.click();
      await Promise.resolve();
    });
    expect(getSidePanelState().view).toBe('bot-profile');

    // Drill into Routines and return via SidePanel back button.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-profile-entry="routines"]')!.click();
      await Promise.resolve();
    });
    expect(getSidePanelState().view).toBe('bot-routines');
    await vi.waitFor(() => {
      expect(container.querySelector('[data-page="bot-routines"]')?.textContent).toContain('早报巡检');
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!.click();
      await Promise.resolve();
    });
    expect(getSidePanelState().view).toBe('bot-profile');

    // Section 3: Collapsible Advanced & Permissions (collapsed by default, reveals scope + agent/message switches + memory).
    const profileRoot = container.querySelector<HTMLElement>('[data-side-panel="bot-profile"]')!;
    expect(profileRoot.querySelector('[data-bot-memory-list]')).toBeNull();
    await act(async () => {
      profileRoot.querySelector<HTMLButtonElement>('[data-advanced-trigger]')!.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(profileRoot.querySelector('[data-bot-memory-list]')?.textContent).toContain('runbook.md');
    });
    const advanced = profileRoot.querySelector<HTMLElement>('[data-advanced-content]')!;
    expect(advanced.textContent).toContain('项目范围');
    expect(advanced.textContent).toContain('后台代理');
    expect(advanced.textContent).toContain('跨频道/跨 Bot 发消息');

    // Toggle agent permission switch -> persists via agent.permissions.update.
    const agentSwitch = [...advanced.querySelectorAll<HTMLElement>('[role="switch"]')][0]!;
    expect(agentSwitch.getAttribute('aria-checked')).toBe('false');
    await act(async () => { agentSwitch.click(); await Promise.resolve(); });
    expect(agentRequestMock).toHaveBeenCalledWith('agent.permissions.update', {
      id: customBot.id,
      permission: 'agent',
      enabled: true,
    });
    await vi.waitFor(() => {
      expect(agentSwitch.getAttribute('aria-checked')).toBe('true');
    });

    // Switch project scope to 指定项目 and pick a project checkbox.
    const specificScopeRadio = [...advanced.querySelectorAll<HTMLInputElement>('input[type="radio"]')]
      .find((input) => input.parentElement?.textContent?.includes('指定项目'))!;
    await act(async () => { specificScopeRadio.click(); await Promise.resolve(); });
    expect(agentRequestMock).toHaveBeenCalledWith('agent.permissions.update', {
      id: customBot.id,
      projects: [],
    });
    const projectCheckbox = await vi.waitFor(() => {
      const box = advanced.querySelector<HTMLInputElement>('input[aria-label="infra"]');
      expect(box).not.toBeNull();
      return box!;
    });
    await act(async () => { projectCheckbox.click(); await Promise.resolve(); });
    expect(agentRequestMock).toHaveBeenCalledWith('agent.permissions.update', {
      id: customBot.id,
      projects: ['infra'],
    });

    // Mobile full-screen secondary page shows back arrow + title「机器人资料」.
    await act(async () => {
      closeSidePanel();
      root.render(
        <QueryClientProvider client={cache}>
          <LiveWorkspaceHarness layout="compact" />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-bot-profile-trigger]')!.click();
      await Promise.resolve();
    });
    const mobileStackSection = container.querySelector<HTMLElement>('section[aria-label="机器人资料"]')!;
    expect(mobileStackSection).not.toBeNull();
    expect(mobileStackSection.querySelector('header.mobile-top-bar button[aria-label="返回"]')).not.toBeNull();
    expect(mobileStackSection.querySelector('[data-mobile-title]')?.textContent).toBe('机器人资料');
    expect(mobileStackSection.textContent).not.toContain(customBot.id);
  });

  it('AC2: edits geometric shape, theme color, display name, and description in EditBotDialog and syncs across bot list, conversation header, profile page, and reload', async () => {
    setupBackend();

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <LiveWorkspaceHarness layout="regular" />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });

    // Open profile from conversation header.
    const trigger = await vi.waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>('[data-bot-profile-trigger]');
      expect(btn).not.toBeNull();
      return btn!;
    });
    await act(async () => { trigger.click(); await Promise.resolve(); });

    // Open EditBotDialog via the pencil Edit button below the avatar.
    const editBtn = container.querySelector<HTMLButtonElement>('[data-bot-profile-edit]')!;
    await act(async () => { editBtn.click(); await Promise.resolve(); });

    const dialog = document.querySelector<HTMLElement>('[data-edit-bot-dialog]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).not.toContain(customBot.id);

    const nameInput = dialog.querySelector<HTMLInputElement>('input[aria-label="机器人名称"]')!;
    const descInput = dialog.querySelector<HTMLInputElement>('input[aria-label="机器人简介"]')!;
    expect(nameInput.value).toBe('巡检助手');
    expect(descInput.value).toBe('负责每日例行巡检');

    // Update name, description, shape (prism), and color (emerald).
    await act(async () => {
      setInputValue(nameInput, '发布值班官');
      setInputValue(descInput, '负责版本发布与线上巡检');
      dialog.querySelector<HTMLButtonElement>('[data-shape-option="prism"]')!.click();
      dialog.querySelector<HTMLButtonElement>('[data-color-option="emerald"]')!.click();
    });

    // Live preview updates before save.
    const previewAvatar = dialog.querySelector<HTMLElement>('[data-edit-bot-preview] [data-bot-avatar]')!;
    expect(previewAvatar.getAttribute('data-avatar-shape')).toBe('prism');
    expect(previewAvatar.getAttribute('data-avatar-color')).toBe('emerald');

    // Save changes.
    const saveBtn = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => { saveBtn.click(); await Promise.resolve(); });

    expect(agentRequestMock).toHaveBeenCalledWith('agent.update', {
      id: customBot.id,
      name: '发布值班官',
      avatar: { shape: 'prism', color: 'emerald' },
      description: '负责版本发布与线上巡检',
    });

    await vi.waitFor(() => {
      expect(document.querySelector('[data-edit-bot-dialog]')).toBeNull();
    });

    // 1. Site-wide bot list updated immediately.
    const botListSection = container.querySelector('section[aria-label="机器人"]')!;
    expect(botListSection.textContent).toContain('发布值班官');
    expect(botListSection.querySelector('[data-bot-avatar]')?.getAttribute('data-avatar-shape')).toBe('prism');
    expect(botListSection.querySelector('[data-bot-avatar]')?.getAttribute('data-avatar-color')).toBe('emerald');

    // 2. Conversation top bar updated immediately.
    const convTrigger = container.querySelector<HTMLElement>('[data-bot-profile-trigger]')!;
    expect(convTrigger.textContent).toContain('发布值班官');
    expect(convTrigger.querySelector('[data-bot-avatar]')?.getAttribute('data-avatar-shape')).toBe('prism');
    expect(convTrigger.querySelector('[data-bot-avatar]')?.getAttribute('data-avatar-color')).toBe('emerald');

    // 3. Profile page updated immediately.
    const profileHeader = container.querySelector<HTMLElement>('[data-bot-profile-header]')!;
    expect(profileHeader.querySelector('[data-bot-profile-name]')?.textContent).toBe('发布值班官');
    expect(profileHeader.querySelector('[data-bot-profile-description]')?.textContent).toBe('负责版本发布与线上巡检');
    expect(profileHeader.querySelector('[data-bot-avatar]')?.getAttribute('data-avatar-shape')).toBe('prism');
    expect(profileHeader.querySelector('[data-bot-avatar]')?.getAttribute('data-avatar-color')).toBe('emerald');

    // 4. Persisted after simulated page reload (fresh QueryClient reading backend).
    const freshCache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={freshCache}>
          <LayoutProvider value="regular">
            <BotProfilePanel botId={customBot.id} />
          </LayoutProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-bot-profile-name]')?.textContent).toBe('发布值班官');
      expect(container.querySelector('[data-bot-profile-header] [data-bot-avatar]')?.getAttribute('data-avatar-shape')).toBe('prism');
      expect(container.querySelector('[data-bot-profile-header] [data-bot-avatar]')?.getAttribute('data-avatar-color')).toBe('emerald');
    });
    // Mobile compact layout opens EditBotDialog in a bottom Sheet and handles save failure gracefully.
    let shouldFailSave = true;
    setupBackend({
      onUpdate: async () => {
        if (shouldFailSave) throw new Error('保存被拒绝');
      },
    });
    const mobileCache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={mobileCache}>
          <LayoutProvider value="compact">
            <BotProfilePanel botId={customBot.id} bot={customBot} />
          </LayoutProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-bot-profile-edit]')!.click();
      await Promise.resolve();
    });
    const mobileDialog = document.querySelector<HTMLElement>('[data-edit-bot-dialog]')!;
    expect(mobileDialog).not.toBeNull();
    expect(mobileDialog.getAttribute('data-slot')).toBe('sheet-content');
    await act(async () => {
      mobileDialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(mobileDialog.querySelector('[role="alert"]')?.textContent).toContain('保存被拒绝');
    });
    shouldFailSave = false;
    mobileCache.clear();
    freshCache.clear();
  });

  it('persists per-bot notifications switch immediately via agent.update and rolls back with alert on failure', async () => {
    let failNext = false;
    setupBackend({
      onUpdate: async () => {
        if (failNext) throw new Error('通知配置写入失败');
      },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <LayoutProvider value="regular">
            <BotProfilePanel botId={customBot.id} />
          </LayoutProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });

    const notifSwitch = await vi.waitFor(() => {
      const el = container.querySelector<HTMLElement>('[data-profile-entry="notifications"] [role="switch"]');
      expect(el?.getAttribute('aria-checked')).toBe('true');
      return el!;
    });

    // Switch off -> calls agent.update({ id, notifications: false }) and stays false.
    await act(async () => { notifSwitch.click(); await Promise.resolve(); });
    expect(agentRequestMock).toHaveBeenCalledWith('agent.update', {
      id: customBot.id,
      notifications: false,
    });
    await vi.waitFor(() => {
      expect(notifSwitch.getAttribute('aria-checked')).toBe('false');
    });

    // Switch back on when RPC rejects -> rolls back to false and shows alert.
    failNext = true;
    await act(async () => { notifSwitch.click(); await Promise.resolve(); });
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('通知配置写入失败');
      expect(notifSwitch.getAttribute('aria-checked')).toBe('false');
    });
  });

  it('AC3: confirms custom bot deletion via AlertDialog, invokes agent.delete, removes bot and returns to list; disables deletion for built-in project channel bot', async () => {
    const backend = setupBackend();
    const onBotDeleted = vi.fn(() => {
      closeSidePanel();
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <LiveWorkspaceHarness layout="regular" selectedBotId={customBot.id} onBotDeleted={onBotDeleted} />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });

    // Open custom bot profile.
    const trigger = await vi.waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>('[data-bot-profile-trigger]');
      expect(btn).not.toBeNull();
      return btn!;
    });
    await act(async () => { trigger.click(); await Promise.resolve(); });

    const deleteTrigger = container.querySelector<HTMLButtonElement>('[data-bot-delete-trigger]')!;
    expect(deleteTrigger.disabled).toBe(false);
    expect(deleteTrigger.textContent).toContain('删除机器人');

    // Click delete -> opens AlertDialog with explicit irreversible warning (no raw ID).
    await act(async () => { deleteTrigger.click(); await Promise.resolve(); });
    const alertDialog = document.querySelector<HTMLElement>('[data-slot="alert-dialog-content"]')!;
    expect(alertDialog).not.toBeNull();
    expect(alertDialog.textContent).toContain('巡检助手');
    expect(alertDialog.textContent).toContain('不可撤销');
    expect(alertDialog.textContent).toContain('配置');
    expect(alertDialog.textContent).toContain('记忆');
    expect(alertDialog.textContent).toContain('本机例行任务');
    expect(alertDialog.textContent).toContain('外部连接');
    expect(alertDialog.textContent).not.toContain(customBot.id);

    // Cancelling does NOT invoke agent.delete.
    const cancelBtn = alertDialog.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-cancel"]')!;
    await act(async () => { cancelBtn.click(); await Promise.resolve(); });
    expect(agentRequestMock).not.toHaveBeenCalledWith('agent.delete', expect.anything());
    expect(document.querySelector('[data-slot="alert-dialog-content"]')).toBeNull();

    // Confirming invokes agent.delete, removes bot from backend/list, and returns to list.
    await act(async () => { deleteTrigger.click(); await Promise.resolve(); });
    const confirmBtn = document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-action"]')!;
    await act(async () => { confirmBtn.click(); await Promise.resolve(); });

    expect(agentRequestMock).toHaveBeenCalledWith('agent.delete', { id: customBot.id });
    await vi.waitFor(() => {
      expect(onBotDeleted).toHaveBeenCalledWith(customBot.id);
      expect(getSidePanelState().view).toBeNull();
      expect(backend.getBots().some((b) => b.id === customBot.id)).toBe(false);
      expect(container.querySelector('section[aria-label="机器人"]')?.textContent).not.toContain('巡检助手');
    });

    // Built-in project channel system bot: deletion is disabled with explicit explanation.
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <LayoutProvider value="regular">
            <BotProfilePanel botId={projectBot.id} bot={projectBot} />
          </LayoutProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      const protectedDeleteBtn = container.querySelector<HTMLButtonElement>('[data-bot-delete-trigger]')!;
      expect(protectedDeleteBtn.disabled).toBe(true);
      expect(container.querySelector('[data-protected-bot-notice]')?.textContent).toContain('项目频道内置系统机器人');
    });

    // Attempting to click disabled delete button does not open AlertDialog or call agent.delete.
    const protectedDeleteBtn = container.querySelector<HTMLButtonElement>('[data-bot-delete-trigger]')!;
    await act(async () => { protectedDeleteBtn.click(); await Promise.resolve(); });
    expect(document.querySelector('[data-slot="alert-dialog-content"]')).toBeNull();
    expect(agentRequestMock).not.toHaveBeenCalledWith('agent.delete', { id: projectBot.id });
  });

  it('WY-886: displays remote runtime environment (OFFICE-PC3) in BotProfilePanel and cross-node WeCom connector details on drill-down', async () => {
    const pc3Bot = makeBot({
      id: 'pc3-ops-bot',
      name: 'PC3 值班助手',
      avatar: { shape: 'beacon', color: 'teal' },
      description: '运行在 PC3 的企业微信值班机器人',
      location: 'device',
      nodeKey: 'node-pc3',
      nodeName: 'OFFICE-PC3',
      runtimeNodes: [
        { nodeKey: 'node-pc3', nodeName: 'OFFICE-PC3', status: 'idle', isSelf: false },
      ],
    });
    const wecomConnector: ConnectorRecord = makeConnector({
      id: 'wecom-pc3-01',
      platform: 'wecom',
      botId: pc3Bot.id,
      members: [{ id: 'zhangsan', displayName: '张三' }],
      enabled: true,
      credentialsConfigured: { botId: true, secret: true },
      credentialsHint: { botId: '••••7a9b', secret: '••••4321' },
      status: 'connected',
      account: '企微值班机器人',
      nodeKey: 'node-pc3',
      nodeName: 'OFFICE-PC3',
    });

    expect(botRuntimeEnvs(pc3Bot, pc3Bot.id, [wecomConnector], [])).toEqual([
      { nodeKey: 'node-pc3', nodeName: 'OFFICE-PC3', online: true, isSelf: false },
    ]);

    setupBackend({
      bots: [pc3Bot],
      permissions: [{ bot: pc3Bot, projects: '*', permissions: ['message'] }],
      connectors: [wecomConnector],
      routines: [],
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <LayoutProvider value="regular">
            <BotProfilePanel botId={pc3Bot.id} />
          </LayoutProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      const runtimeRow = container.querySelector<HTMLElement>('[data-profile-entry="runtime-env"]');
      expect(runtimeRow).not.toBeNull();
      expect(runtimeRow?.textContent).toContain('运行环境');
      expect(runtimeRow?.textContent).toContain('仅运行于该设备');
      expect(runtimeRow?.querySelector('[data-runtime-node="OFFICE-PC3"]')?.textContent).toContain('OFFICE-PC3');
      expect(container.querySelector('[data-profile-summary="connectors"]')?.textContent).toBe('已连接 1 个');
    });

    // Drill down to External Connectors page and verify cross-node WeCom card & config preview.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-profile-entry="connectors"]')!.click();
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      const card = container.querySelector<HTMLElement>('[data-connector-id="wecom-pc3-01"]');
      expect(card).not.toBeNull();
      expect(card?.querySelector('[data-connector-device]')?.textContent).toContain('OFFICE-PC3');
      expect(card?.textContent).toContain('企业微信');
      expect(card?.textContent).toContain('已连接 · 企微值班机器人');
      const preview = card?.querySelector('[data-connector-config-preview]');
      expect(preview?.textContent).toContain('所属设备：OFFICE-PC3');
      expect(preview?.textContent).toContain('接入账号：企微值班机器人');
      expect(preview?.textContent).toContain('Bot ID 已配置（••••7a9b）');
      expect(preview?.textContent).toContain('Secret 已配置（••••4321）');
      expect(preview?.textContent).toContain('张三 (zhangsan)');
    });
  });

  it('WY-885 AC1: wraps long description across lines without truncate and enforces min-w-0 / overflow-x-hidden across profile containers', async () => {
    const longDescBot = makeBot({
      id: 'long-desc-bot-01',
      name: '超长简介巡检助手_with_a_very_long_unbroken_identifier_segment_1234567890',
      avatar: { shape: 'wren', color: 'cobalt' },
      description: '这是一段很长的机器人简介，用于在 390px 手机视口下验证多行正常换行且完整可读，同时包含超长无空格路径 packages/service-worker/very-long-monorepo-directory-name/dist/index.mjs 以及长链接 https://example.wrenyard.local/projects/wrenyard-v2/bots/long-desc-bot-01/profile。',
      warning: '配置路径异常：bots/long-desc-bot-01/config/very-long-unbroken-filename-that-must-wrap.json',
      notifications: true,
    });
    catalogMock.mockResolvedValue([
      { name: 'very-long-organization-prefix/super-long-monorepo-project-identifier-without-spaces/sub-module' },
    ]);
    setupBackend({
      bots: [longDescBot],
      permissions: [{ bot: longDescBot, projects: ['very-long-organization-prefix/super-long-monorepo-project-identifier-without-spaces/sub-module'], permissions: ['message'] }],
      memory: [
        { name: 'very-long-memory-filename-with-no-whitespace-whatsoever-2026-12-27-incident-postmortem.md', size: 12_345, updatedAt: '2026-12-27T08:00:00.000Z' },
      ],
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <LiveWorkspaceHarness layout="compact" selectedBotId={longDescBot.id} />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });

    const trigger = await vi.waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>('[data-bot-profile-trigger]');
      expect(btn).not.toBeNull();
      return btn!;
    });
    await act(async () => { trigger.click(); await Promise.resolve(); });

    const mobileSection = container.querySelector<HTMLElement>('section[aria-label="机器人资料"]')!;
    expect(mobileSection).not.toBeNull();
    const scrollWrapper = mobileSection.querySelector<HTMLElement>(':scope > div')!;
    expect(scrollWrapper.className).toContain('overflow-x-hidden');
    expect(scrollWrapper.className).toContain('overflow-y-auto');

    const profileRoot = mobileSection.querySelector<HTMLElement>('[data-bot-profile]')!;
    expect(profileRoot.className).toContain('w-full');
    expect(profileRoot.className).toContain('min-w-0');
    expect(profileRoot.className).toContain('overflow-x-hidden');

    const descEl = profileRoot.querySelector<HTMLElement>('[data-bot-profile-description]')!;
    expect(descEl.textContent).toBe(longDescBot.description);
    expect(descEl.className).toContain('w-full');
    expect(descEl.className).toContain('max-w-md');
    expect(descEl.className).toContain('break-words');
    expect(descEl.className).toContain('wrap-anywhere');
    expect(descEl.className).not.toContain('truncate');

    const nameEl = profileRoot.querySelector<HTMLElement>('[data-bot-profile-name]')!;
    expect(nameEl.className).toContain('min-w-0');
    expect(nameEl.className).toContain('wrap-anywhere');

    // Expand advanced section to verify project scope and memory list container constraints.
    await act(async () => {
      profileRoot.querySelector<HTMLButtonElement>('[data-advanced-trigger]')!.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(profileRoot.querySelector('[data-bot-memory-list]')).not.toBeNull();
    });
    const memoryList = profileRoot.querySelector<HTMLElement>('[data-bot-memory-list]')!;
    expect(memoryList.className).toContain('min-w-0');
    expect(memoryList.className).toContain('overflow-hidden');
    const memoryRow = memoryList.querySelector<HTMLElement>('li')!;
    expect(memoryRow.className).toContain('min-w-0');

    const fieldset = profileRoot.querySelector<HTMLFieldSetElement>('fieldset')!;
    expect(fieldset.className).toContain('min-w-0');
  });
});
