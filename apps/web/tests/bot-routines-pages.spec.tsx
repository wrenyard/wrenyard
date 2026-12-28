// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/dm?id=bot-ops"}
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentBot, Routine, RoutineRunRecord } from '../src/shell-contract';
import type { WorkspaceBridge } from '../src/workspace-bridge';
import { SidePanel } from '../src/renderer/app/side-panel/SidePanel';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { closeSidePanel, getSidePanelState } from '../src/renderer/lib/side-panel';
import {
  BotConversationPage,
  BotRoutinesStack,
  describeCronExpression,
  formatRoutineDuration,
  routineCreateDraft,
  routineEditDraft,
  routineScheduleSummary,
  routineTitle,
  sortRoutineRunsDesc,
} from '../src/renderer/pages/bots';

const { agentRequestMock, getPreferencesMock } = vi.hoisted(() => ({
  agentRequestMock: vi.fn(),
  getPreferencesMock: vi.fn(),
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

function makeRoutine(overrides: Partial<Routine> & Pick<Routine, 'id' | 'botId'>): Routine {
  return {
    prompt: '每日巡检服务健康状态',
    state: 'active',
    createdAt: '2026-12-20T08:00:00.000Z',
    runCount: 3,
    ...overrides,
  };
}

function makeRun(overrides: Partial<RoutineRunRecord> & Pick<RoutineRunRecord, 'runId' | 'routineId' | 'botId' | 'status' | 'startedAt'>): RoutineRunRecord {
  return {
    trigger: 'schedule',
    ...overrides,
  };
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  setter.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

/* ------------------------------------------------------------------ */
/* L1 unit tests for routine formatting & prompt helpers               */
/* ------------------------------------------------------------------ */

describe('L1 bot routine helpers', () => {
  it('derives routine title from explicit name or first non-empty prompt line', () => {
    expect(routineTitle({ name: '  早报巡检  ', prompt: '第一行\n第二行' })).toBe('早报巡检');
    expect(routineTitle({ name: '', prompt: '\n  检查线上错误日志\n汇总后发我' })).toBe('检查线上错误日志');
    expect(routineTitle({ prompt: '   \n  ' })).toBe('未命名例行任务');
  });

  it('builds exact conversational create and edit prefill drafts', () => {
    expect(routineCreateDraft()).toBe('请帮我创建一个新的例行任务：');
    expect(
      routineEditDraft({
        name: '早报巡检',
        prompt: '汇总昨日变更',
        at: '09:00',
        days: ['mon', 'tue', 'wed', 'thu', 'fri'],
      }),
    ).toBe('请帮我修改例行任务「早报巡检」（当前计划：工作日 09:00）：');
    expect(
      routineEditDraft({
        prompt: '巡检数据库慢查询\n并标注 Top 3',
        cron: '0 9 * * 1-5',
      }),
    ).toBe('请帮我修改例行任务「巡检数据库慢查询」（当前计划：Cron 0 9 * * 1-5）：');
  });

  it('describes common cron expressions and preserves compact cron text', () => {
    expect(describeCronExpression('*/15 * * * *')).toBe('每 15 分钟');
    expect(describeCronExpression('0 */2 * * *')).toBe('每 2 小时整点');
    expect(describeCronExpression('0 9 * * 1-5')).toBe('工作日 09:00');
    expect(describeCronExpression('30 18 * * *')).toBe('每天 18:30');
    expect(describeCronExpression('0 8 1 * *')).toBe('每月 1 日 08:00');
    expect(describeCronExpression('5 0 * 1,7 1-3')).toBeNull();

    expect(routineScheduleSummary({ cron: '0 9 * * 1-5' })).toEqual({
      label: '工作日 09:00',
      cron: '0 9 * * 1-5',
    });
    expect(routineScheduleSummary({ cron: '5 0 * 1,7 1-3' })).toEqual({
      label: 'Cron 定时触发',
      cron: '5 0 * 1,7 1-3',
    });
    expect(routineScheduleSummary({ intervalMinutes: 30 })).toEqual({
      label: '每 30 分钟',
    });
  });

  it('formats run durations and sorts runs reverse-chronologically', () => {
    expect(formatRoutineDuration(undefined, 'running')).toBe('进行中');
    expect(formatRoutineDuration(undefined, 'skipped')).toBe('—');
    expect(formatRoutineDuration(420, 'succeeded')).toBe('420ms');
    expect(formatRoutineDuration(12_000, 'succeeded')).toBe('12s');
    expect(formatRoutineDuration(95_000, 'failed')).toBe('1m 35s');

    const sorted = sortRoutineRunsDesc([
      makeRun({ runId: 'r1', routineId: 'rt1', botId: 'b1', status: 'succeeded', startedAt: '2026-12-26T08:00:00.000Z' }),
      makeRun({ runId: 'r3', routineId: 'rt1', botId: 'b1', status: 'running', startedAt: '2026-12-27T09:00:00.000Z' }),
      makeRun({ runId: 'r2', routineId: 'rt1', botId: 'b1', status: 'failed', startedAt: '2026-12-26T18:00:00.000Z' }),
    ]);
    expect(sorted.map((run) => run.runId)).toEqual(['r3', 'r2', 'r1']);
  });
});

/* ------------------------------------------------------------------ */
/* L2 multi-level drill-down, history, prefill & delete integration   */
/* ------------------------------------------------------------------ */

describe('L2 Bot Routines multi-level pages', () => {
  let container: HTMLDivElement;
  let root: Root;
  let cache: QueryClient;

  const opsBot = makeBot({
    id: 'bot-ops',
    name: '巡检助手',
    avatar: { shape: 'wren', color: 'cobalt' },
    description: '每日自动巡检与提醒',
  });

  const otherBot = makeBot({
    id: 'bot-other',
    name: '文档助手',
  });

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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    notifyManager.setScheduler(defaultScheduler);
  });

  function setupBackend(options: {
    routines: Routine[];
    historyByRoutineId?: Record<string, RoutineRunRecord[]>;
    onUpdate?: (params: Record<string, unknown>) => Routine;
    onRun?: (id: string) => Routine;
    onDelete?: (id: string) => void;
  }) {
    let routinesState = [...options.routines];
    const historyState = new Map<string, RoutineRunRecord[]>(
      Object.entries(options.historyByRoutineId ?? {}),
    );

    agentRequestMock.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'agent.events') return { events: [], lastSeq: 0, activeRuns: [] };
      if (method === 'agent.list') return { bots: [opsBot, otherBot] };
      if (method === 'agent.permissions.list') {
        return { bots: [{ bot: opsBot, projects: '*', permissions: ['message'] }] };
      }
      if (method === 'agent.get') {
        return { bot: opsBot, config: '{}', identity: '巡检助手', memory: [] };
      }
      if (method === 'connector.list') return { connectors: [] };
      if (method === 'routine.list') return { routines: routinesState };
      if (method === 'routine.update') {
        const id = String(params?.id);
        const existing = routinesState.find((r) => r.id === id)!;
        const updated = options.onUpdate
          ? options.onUpdate(params ?? {})
          : {
              ...existing,
              state: (params?.state as Routine['state']) ?? existing.state,
              nextRunAt:
                params?.state === 'paused'
                  ? undefined
                  : '2026-12-28T01:00:00.000Z',
            };
        routinesState = routinesState.map((r) => (r.id === id ? updated : r));
        return { routine: updated };
      }
      if (method === 'routine.run') {
        const id = String(params?.id);
        const existing = routinesState.find((r) => r.id === id)!;
        const updated = options.onRun ? options.onRun(id) : existing;
        const runs = historyState.get(id) ?? [];
        historyState.set(id, [
          makeRun({
            runId: `manual-${runs.length + 1}`,
            routineId: id,
            botId: existing.botId,
            trigger: 'manual',
            status: 'running',
            startedAt: '2026-12-27T04:40:00.000Z',
          }),
          ...runs,
        ]);
        return { routine: updated };
      }
      if (method === 'routine.delete') {
        const id = String(params?.id);
        routinesState = routinesState.filter((r) => r.id !== id);
        historyState.delete(id);
        options.onDelete?.(id);
        return { deleted: true };
      }
      if (method === 'routine.history') {
        const id = String(params?.id);
        const limit = typeof params?.limit === 'number' ? params.limit : 50;
        const runs = (historyState.get(id) ?? []).slice(0, limit);
        return { runs };
      }
      if (method === 'agent.wake') {
        return { queued: 1 };
      }
      throw new Error(`Unexpected agentRequest method: ${method}`);
    });
  }

  function ShellHarness({
    layout = 'regular',
    initialDraft = '',
  }: {
    layout?: ShellLayout;
    initialDraft?: string;
  }) {
    const [draft, setDraft] = useState(initialDraft);
    return (
      <QueryClientProvider client={cache}>
        <LayoutProvider value={layout}>
          <BotConversationPage
            bot={opsBot}
            bots={[opsBot, otherBot]}
            draft={draft}
            onDraftChange={setDraft}
          />
          <SidePanel api={{} as WorkspaceBridge} />
        </LayoutProvider>
      </QueryClientProvider>
    );
  }

  it('AC1: drills from bot profile -> routines list -> detail, renders markdown prompt, cron schedule, and toggles Active switch with immediate nextRunAt persistence (desktop & mobile, light & dark)', async () => {
    const cronRoutine = makeRoutine({
      id: 'rt-cron01',
      botId: opsBot.id,
      name: '工作日早报',
      prompt: '检查以下指标：\n- 服务存活状态\n- **慢查询** Top 5',
      state: 'active',
      cron: '0 9 * * 1-5',
      nextRunAt: '2026-12-28T01:00:00.000Z',
    });
    const unnamedPausedRoutine = makeRoutine({
      id: 'rt-pause1',
      botId: opsBot.id,
      prompt: '整理本周工单阻塞项\n并汇总发到私聊',
      state: 'paused',
      intervalMinutes: 120,
    });
    const foreignRoutine = makeRoutine({
      id: 'rt-other1',
      botId: otherBot.id,
      name: '不该显示的任务',
      state: 'active',
      intervalMinutes: 30,
    });

    setupBackend({
      routines: [cronRoutine, unnamedPausedRoutine, foreignRoutine],
      historyByRoutineId: {
        'rt-cron01': [
          makeRun({
            runId: 'run-latest',
            routineId: 'rt-cron01',
            botId: opsBot.id,
            trigger: 'schedule',
            status: 'succeeded',
            startedAt: '2026-12-27T01:00:00.000Z',
            durationMs: 4300,
            summary: '全部 12 项巡检通过',
          }),
        ],
      },
    });

    // Test dark theme + desktop regular layout first
    document.documentElement.classList.add('dark');
    await act(async () => {
      root.render(<ShellHarness layout="regular" />);
      await Promise.resolve();
    });

    // Level 1 -> Level 2: Open Bot Profile -> Click Routines entry
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-bot-profile-trigger]')!.click();
      await Promise.resolve();
    });
    expect(getSidePanelState().view).toBe('bot-profile');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-profile-entry="routines"]')!.click();
      await Promise.resolve();
    });
    expect(getSidePanelState().view).toBe('bot-routines');

    // Verify list renders bot's routines only, fallback title for unnamed routine, frequencyText, nextRunAt vs 已暂停
    await vi.waitFor(() => {
      expect(container.querySelector('[data-routine-card="rt-cron01"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-routine-card="rt-other1"]')).toBeNull();

    const cronCard = container.querySelector<HTMLElement>('[data-routine-card="rt-cron01"]')!;
    expect(cronCard.textContent).toContain('工作日早报');
    expect(cronCard.textContent).toContain('Cron 0 9 * * 1-5');
    expect(cronCard.textContent).toContain('下次运行：');
    expect(cronCard.textContent).toContain('启用中');

    const pausedCard = container.querySelector<HTMLElement>('[data-routine-card="rt-pause1"]')!;
    expect(pausedCard.querySelector('[data-routine-title]')?.textContent).toBe('整理本周工单阻塞项');
    expect(pausedCard.textContent).toContain('每 2 小时');
    expect(pausedCard.textContent).toContain('已暂停');

    // Level 2 -> Level 3: Click card to open BotRoutineDetailPage
    await act(async () => {
      cronCard.click();
      await Promise.resolve();
    });
    expect(getSidePanelState().view).toBe('bot-routine-detail');

    const detail = container.querySelector<HTMLElement>('[data-routine-detail="rt-cron01"]')!;
    expect(detail).not.toBeNull();

    // Read-only Markdown prompt preserves list & bold formatting
    const promptBody = detail.querySelector<HTMLElement>('[data-routine-prompt-body]')!;
    expect(promptBody.textContent).toContain('检查以下指标');
    expect(promptBody.textContent).toContain('服务存活状态');
    expect(promptBody.querySelector('[data-streamdown="strong"]')?.textContent).toBe('慢查询');
    expect(promptBody.querySelector('ul, [data-streamdown="unordered-list"]')).not.toBeNull();
    expect(promptBody.querySelector('textarea, input')).toBeNull();

    // Schedule rule shows human-readable rule + compact Cron expression
    expect(detail.querySelector('[data-routine-schedule-rule]')?.textContent).toContain('工作日 09:00');
    expect(detail.querySelector('[data-routine-cron]')?.textContent).toBe('0 9 * * 1-5');

    // Run history entry shows latest run status badge
    await vi.waitFor(() => {
      expect(detail.querySelector('[data-routine-latest-badge="succeeded"]')?.textContent).toContain('成功');
    });

    // Toggle Active Switch OFF -> persists via routine.update & immediately updates nextRunAt to 已暂停
    const activeSwitch = detail.querySelector<HTMLElement>('[data-routine-active-switch]')!;
    expect(activeSwitch.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      activeSwitch.click();
      await Promise.resolve();
    });
    expect(agentRequestMock).toHaveBeenCalledWith('routine.update', {
      id: 'rt-cron01',
      state: 'paused',
    });
    await vi.waitFor(() => {
      expect(activeSwitch.getAttribute('aria-checked')).toBe('false');
      expect(detail.querySelector('[data-routine-next-run]')?.textContent).toBe('已暂停');
    });

    // Toggle Active Switch back ON -> persists and refreshes nextRunAt
    await act(async () => {
      activeSwitch.click();
      await Promise.resolve();
    });
    expect(agentRequestMock).toHaveBeenCalledWith('routine.update', {
      id: 'rt-cron01',
      state: 'active',
    });
    await vi.waitFor(() => {
      expect(activeSwitch.getAttribute('aria-checked')).toBe('true');
      expect(detail.querySelector('[data-routine-next-run]')?.textContent).not.toBe('已暂停');
    });

    // Trigger Run Now -> calls routine.run
    await act(async () => {
      detail.querySelector<HTMLButtonElement>('[data-routine-run-now]')!.click();
      await Promise.resolve();
    });
    expect(agentRequestMock).toHaveBeenCalledWith('routine.run', { id: 'rt-cron01' });

    // Verify light theme + compact mobile layout renders the stack cleanly
    document.documentElement.classList.remove('dark');
    await act(async () => {
      root.render(<ShellHarness layout="compact" />);
      await Promise.resolve();
    });
    expect(container.querySelector('[data-routine-detail="rt-cron01"]')).not.toBeNull();
  });

  it('AC2: drills into Level 4 run history page, shows reverse-chronological succeeded/failed/running/skipped states, trigger, duration, summary, expandable redacted error, and empty state', async () => {
    const routineWithHistory = makeRoutine({
      id: 'rt-hist01',
      botId: opsBot.id,
      name: '接口巡检',
      state: 'active',
      intervalMinutes: 30,
      nextRunAt: '2026-12-27T05:00:00.000Z',
    });
    const routineEmptyHistory = makeRoutine({
      id: 'rt-empty1',
      botId: opsBot.id,
      name: '新建未跑过',
      state: 'active',
      intervalMinutes: 60,
    });

    setupBackend({
      routines: [routineWithHistory, routineEmptyHistory],
      historyByRoutineId: {
        'rt-hist01': [
          // Intentionally unsorted to verify reverse-chronological sorting
          makeRun({
            runId: 'run-old-ok',
            routineId: 'rt-hist01',
            botId: opsBot.id,
            trigger: 'schedule',
            status: 'succeeded',
            startedAt: '2026-12-26T08:00:00.000Z',
            finishedAt: '2026-12-26T08:00:05.000Z',
            durationMs: 5000,
            summary: '所有 8 个核心接口响应正常（P95 120ms）',
          }),
          makeRun({
            runId: 'run-live',
            routineId: 'rt-hist01',
            botId: opsBot.id,
            trigger: 'manual',
            status: 'running',
            startedAt: '2026-12-27T04:30:00.000Z',
          }),
          makeRun({
            runId: 'run-fail',
            routineId: 'rt-hist01',
            botId: opsBot.id,
            trigger: 'schedule',
            status: 'failed',
            startedAt: '2026-12-27T04:00:00.000Z',
            finishedAt: '2026-12-27T04:00:02.000Z',
            durationMs: 2100,
            error: '上游网关超时 (HTTP 504)\n详情：连接 [REDACTED] 失败，请检查网络配置',
          }),
          makeRun({
            runId: 'run-skip',
            routineId: 'rt-hist01',
            botId: opsBot.id,
            trigger: 'schedule',
            status: 'skipped',
            startedAt: '2026-12-27T03:00:00.000Z',
            finishedAt: '2026-12-27T03:00:00.000Z',
            durationMs: 0,
            summary: '机器人当前正忙，已自动跳过',
            skippedCount: 3,
          }),
        ],
        'rt-empty1': [],
      },
    });

    await act(async () => {
      root.render(<ShellHarness layout="regular" />);
      await Promise.resolve();
    });

    // Navigate Profile -> Routines -> Detail -> History
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-bot-profile-trigger]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-profile-entry="routines"]')!.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-routine-card="rt-hist01"]')).not.toBeNull();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-routine-card="rt-hist01"]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-routine-history-entry]')!.click();
      await Promise.resolve();
    });

    expect(getSidePanelState().view).toBe('bot-routine-history');
    expect(agentRequestMock).toHaveBeenCalledWith('routine.history', { id: 'rt-hist01', limit: 50 });

    await vi.waitFor(() => {
      expect(container.querySelectorAll('[data-routine-run-id]').length).toBe(4);
    });

    // Verify reverse-chronological order
    const runItems = [...container.querySelectorAll<HTMLElement>('[data-routine-run-id]')];
    expect(runItems.map((el) => el.getAttribute('data-routine-run-id'))).toEqual([
      'run-live',
      'run-fail',
      'run-skip',
      'run-old-ok',
    ]);

    // Running item: pulsing dot, manual trigger, 进行中
    const liveItem = runItems[0]!;
    expect(liveItem.querySelector('[data-routine-run-badge="running"]')?.textContent).toContain('运行中');
    expect(liveItem.querySelector('[data-routine-run-dot="running"]')?.getAttribute('data-live')).toBe('true');
    expect(liveItem.querySelector('[data-routine-run-trigger="manual"]')?.textContent).toBe('手动');
    expect(liveItem.querySelector('[data-routine-run-duration]')?.textContent).toContain('进行中');

    // Failed item: red badge, expandable redacted error detail
    const failItem = runItems[1]!;
    expect(failItem.querySelector('[data-routine-run-badge="failed"]')?.textContent).toContain('失败');
    expect(failItem.querySelector('[data-routine-run-trigger="schedule"]')?.textContent).toBe('定时');
    expect(failItem.querySelector('[data-routine-run-duration]')?.textContent).toContain('2s');
    const errorToggle = failItem.querySelector<HTMLButtonElement>('[data-routine-run-error-toggle]')!;
    expect(errorToggle.textContent).toContain('上游网关超时 (HTTP 504)');
    expect(failItem.querySelector('[data-routine-run-error-detail] pre')).toBeNull();
    await act(async () => {
      errorToggle.click();
      await Promise.resolve();
    });
    expect(failItem.querySelector('[data-routine-run-error-detail] pre')?.textContent).toContain('[REDACTED]');

    // Skipped item: gray badge & coalesced skip count
    const skipItem = runItems[2]!;
    expect(skipItem.querySelector('[data-routine-run-badge="skipped"]')?.textContent).toContain('跳过');
    expect(skipItem.querySelector('[data-routine-run-skipped-count]')?.textContent).toContain('合并跳过 3 次');
    expect(skipItem.querySelector('[data-routine-run-summary]')?.textContent).toContain('机器人当前正忙');

    // Succeeded item: green badge & summary
    const okItem = runItems[3]!;
    expect(okItem.querySelector('[data-routine-run-badge="succeeded"]')?.textContent).toContain('成功');
    expect(okItem.querySelector('[data-routine-run-duration]')?.textContent).toContain('5s');
    expect(okItem.querySelector('[data-routine-run-summary]')?.textContent).toContain('全部 8 个核心接口'.replace('全部', '所有'));

    // Navigate back to list and check empty history state on second routine
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-routine-card="rt-empty1"]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-routine-history-entry]')!.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-empty-routine-history]')?.textContent).toContain('暂无运行记录');
    });
  });

  it('AC3: conversational create & edit prefill DM composer without auto-sending, protects unsent drafts with confirmation dialog, and confirms delete via AlertDialog back to list', async () => {
    const routine = makeRoutine({
      id: 'rt-edit01',
      botId: opsBot.id,
      name: '每日晨报',
      prompt: '汇总昨日发布与告警',
      state: 'active',
      at: '09:00',
      days: ['mon', 'tue', 'wed', 'thu', 'fri'],
      nextRunAt: '2026-12-28T01:00:00.000Z',
    });

    setupBackend({
      routines: [routine],
      historyByRoutineId: { 'rt-edit01': [] },
    });

    await act(async () => {
      root.render(<ShellHarness layout="regular" />);
      await Promise.resolve();
    });

    // 1. Open Profile -> Routines -> Header "新建" button -> closes stack, prefills create prompt, focuses textarea, never calls agent.wake
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-bot-profile-trigger]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-profile-entry="routines"]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-create-routine-header]')!.click();
      await Promise.resolve();
    });

    expect(getSidePanelState().stack.length).toBe(0);
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="发送私信"]')!;
    expect(textarea.value).toBe('请帮我创建一个新的例行任务：');
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(textarea.value.length);
    expect(agentRequestMock).not.toHaveBeenCalledWith('agent.wake', expect.anything());

    // 2. Clear draft, drill into detail -> Click "编辑例行任务" -> closes stack, prefills edit prompt without auto-sending
    await act(async () => {
      setTextareaValue(textarea, '');
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-bot-profile-trigger]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-profile-entry="routines"]')!.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-routine-card="rt-edit01"]')).not.toBeNull();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-routine-card="rt-edit01"]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-routine-edit]')!.click();
      await Promise.resolve();
    });

    expect(getSidePanelState().stack.length).toBe(0);
    expect(textarea.value).toBe('请帮我修改例行任务「每日晨报」（当前计划：工作日 09:00）：');
    expect(document.activeElement).toBe(textarea);
    expect(agentRequestMock).not.toHaveBeenCalledWith('agent.wake', expect.anything());

    // 3. Unsent draft conflict guard: with existing text, clicking edit opens confirmation dialog instead of silently overwriting
    await act(async () => {
      setTextareaValue(textarea, '我刚才写了一半的未发送消息');
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-bot-profile-trigger]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-profile-entry="routines"]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-routine-card="rt-edit01"]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-routine-edit]')!.click();
      await Promise.resolve();
    });

    // Draft is NOT silently overwritten; conflict dialog is visible
    expect(textarea.value).toBe('我刚才写了一半的未发送消息');
    const conflictDialog = document.body.querySelector<HTMLElement>('[data-draft-conflict-dialog]')!;
    expect(conflictDialog).not.toBeNull();
    expect(conflictDialog.textContent).toContain('当前输入框已有未发送草稿');

    // Choose "追加到末尾" -> appends without losing original draft
    await act(async () => {
      conflictDialog.querySelector<HTMLButtonElement>('[data-draft-conflict-append]')!.click();
      await Promise.resolve();
    });
    expect(textarea.value).toBe(
      '我刚才写了一半的未发送消息\n请帮我修改例行任务「每日晨报」（当前计划：工作日 09:00）：',
    );

    // Choose "覆盖草稿" on another conflict -> replaces cleanly
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-bot-profile-trigger]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-profile-entry="routines"]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-create-routine-header]')!.click();
      await Promise.resolve();
    });
    const secondConflict = document.body.querySelector<HTMLElement>('[data-draft-conflict-dialog]')!;
    expect(secondConflict).not.toBeNull();
    await act(async () => {
      secondConflict.querySelector<HTMLButtonElement>('[data-draft-conflict-replace]')!.click();
      await Promise.resolve();
    });
    expect(textarea.value).toBe('请帮我创建一个新的例行任务：');

    // 4. Delete secondary confirmation: Cancel preserves routine, Confirm calls routine.delete and returns to list (empty state with "在对话中创建")
    await act(async () => {
      setTextareaValue(textarea, '');
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-bot-profile-trigger]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-profile-entry="routines"]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-routine-card="rt-edit01"]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-routine-delete]')!.click();
      await Promise.resolve();
    });

    const deleteDialog = document.body.querySelector<HTMLElement>('[data-routine-delete-dialog]')!;
    expect(deleteDialog).not.toBeNull();
    expect(deleteDialog.textContent).toContain('删除例行任务「每日晨报」？');
    expect(deleteDialog.textContent).toContain('删除后将不再按计划触发。');

    // Cancel first -> routine.delete NOT called
    const cancelBtn = [...deleteDialog.querySelectorAll<HTMLButtonElement>('button')]
      .find((btn) => btn.textContent?.includes('取消'))!;
    await act(async () => {
      cancelBtn.click();
      await Promise.resolve();
    });
    expect(agentRequestMock).not.toHaveBeenCalledWith('routine.delete', expect.anything());
    expect(getSidePanelState().view).toBe('bot-routine-detail');

    // Open again and confirm delete -> calls routine.delete, returns to routines list empty state
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-routine-delete]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-routine-delete-confirm]')!.click();
      await Promise.resolve();
    });

    expect(agentRequestMock).toHaveBeenCalledWith('routine.delete', { id: 'rt-edit01' });
    await vi.waitFor(() => {
      expect(getSidePanelState().view).toBe('bot-routines');
      expect(container.querySelector('[data-empty-routines]')).not.toBeNull();
    });

    // Empty state CTA "在对话中创建" prefills create prompt
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-create-routine-empty]')!.click();
      await Promise.resolve();
    });
    expect(getSidePanelState().stack.length).toBe(0);
    expect(textarea.value).toBe('请帮我创建一个新的例行任务：');
    expect(agentRequestMock).not.toHaveBeenCalledWith('agent.wake', expect.anything());
  });

  it('supports standalone reusable BotRoutinesStack drill-down and prefill callback outside SidePanel', async () => {
    const routine = makeRoutine({
      id: 'rt-stack1',
      botId: opsBot.id,
      name: '站会提醒',
      prompt: '提醒大家同步站会进展',
      state: 'active',
      at: '10:00',
    });
    setupBackend({
      routines: [routine],
      historyByRoutineId: {
        'rt-stack1': [
          makeRun({
            runId: 'stack-run-1',
            routineId: 'rt-stack1',
            botId: opsBot.id,
            status: 'succeeded',
            startedAt: '2026-12-27T02:00:00.000Z',
            durationMs: 1200,
            summary: '已发送站会提醒',
          }),
        ],
      },
    });

    const onBack = vi.fn();
    const onPrefillDraft = vi.fn();

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <BotRoutinesStack
            botId={opsBot.id}
            botName={opsBot.name}
            onBack={onBack}
            onPrefillDraft={onPrefillDraft}
          />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-routine-card="rt-stack1"]')).not.toBeNull();
    });

    // Drill into detail -> history -> back -> edit
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-routine-card="rt-stack1"]')!.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-page="bot-routine-detail"]')).not.toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-routine-history-entry]')!.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-page="bot-routine-history"]')?.textContent).toContain('已发送站会提醒');
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-routine-edit]')!.click();
      await Promise.resolve();
    });
    expect(onPrefillDraft).toHaveBeenCalledWith('请帮我修改例行任务「站会提醒」（当前计划：每天 10:00）：');
  });
});
