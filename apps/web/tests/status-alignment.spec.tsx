// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PipelineRunSummary, PipelineSummary } from '@wrenyard/protocol/pipeline';
import type { UpdateStatusResult } from '@wrenyard/protocol/daemon';
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceBridge, WorkspaceResult } from '../src/workspace-bridge';
import { StatusDot, StatusDotSlot, StatusLabel } from '../src/renderer/components/status-label';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { RsiUpdateIndicator } from '../src/renderer/app/RsiUpdateIndicator';
import { AutomationPage } from '../src/renderer/pages/automation/AutomationPage';
import { PipelineDetail } from '../src/renderer/pages/automation/PipelineDetail';
import { BotActivityRow } from '../src/renderer/pages/channels/ChannelReplyStatus';
import { PlanningStatus, PlanningStatusBadge } from '../src/renderer/pages/tickets/PlanningStatus';
import { TicketCiPanel, TicketDescriptionSection, TicketSessionsPanel } from '../src/renderer/pages/tickets/TicketDetailTabs';
import { TicketEvidenceDetail } from '../src/renderer/pages/tickets/TicketEvidenceDetail';
import { TicketSessionCard } from '../src/renderer/pages/tickets/TicketSessionCard';
import { TicketThread, type ThreadMessage } from '../src/renderer/pages/tickets/TicketThread';
import { TicketThreadComposer } from '../src/renderer/pages/tickets/TicketThreadComposer';

const { act } = React;
type Ticket = WorkspaceResult<'ticket.get'>;

const nowIso = '2026-12-28T10:00:00.000Z';

function sampleTicket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    key: 'DEM-10',
    type: 'task',
    title: 'Alignment verification ticket',
    status: 'in_progress',
    project: 'demo',
    env: 'local',
    priority: 'medium',
    parent: null,
    story_key: null,
    assignee: null,
    reporter: 'local',
    labels: [],
    blocks: [],
    blocked_by: [],
    blocked_reason: null,
    resolution: null,
    description: 'Verification description',
    spec_paths: [],
    spec_tests: [],
    ac: [
      { id: 'ac1', title: 'Passed criterion', description: 'Already verified', status: 'passed', evidence: [] },
      { id: 'ac2', title: 'Pending criterion', description: 'Waiting verification', status: 'pending', evidence: [] },
    ],
    attachments: [],
    comments: [],
    history: [],
    sessions: [],
    meta: null,
    delivery_target: null,
    comment_count: 0,
    spec_summary: { pending: 1, passed: 1, failed: 0, skipped: 0, total: 2 },
    created_at: nowIso,
    updated_at: nowIso,
    children: [],
    ci: {
      passed: 1,
      total: 2,
      items: [
        { source: 'ticket', command: 'pnpm test', state: 'passed', duration_ms: 1200 },
        { source: 'project', command: 'pnpm lint', state: 'running', started_at: nowIso },
      ],
    },
    files: [],
    ...overrides,
  } as Ticket;
}

function stubApi(ticket: Ticket, runs: PipelineRunSummary[] = []): WorkspaceBridge {
  return {
    ticket: {
      get: vi.fn(async () => ticket),
      attachments: { list: vi.fn(async () => ({ key: ticket.key, type: ticket.type, env: ticket.env, attachments: [] })) },
      ci: { log: vi.fn(async () => ({ chunks: [], nextCursor: null, expired: false })) },
      session: { events: vi.fn(async () => ({ events: [], offsets: [], nextCursor: null })) },
      close: vi.fn(async () => ticket),
      reopen: vi.fn(async () => ticket),
      start: vi.fn(async () => ticket),
    },
    pipeline: {
      runs: vi.fn(async () => ({ runs, hasMore: false })),
      toggle: vi.fn(async () => ({ pipeline: null })),
      trigger: vi.fn(async () => ({ run: runs[0] })),
      stop: vi.fn(async () => ({ ok: true })),
    },
  } as unknown as WorkspaceBridge;
}

describe('StatusDot slots, thread gutter alignment and composer status bar', () => {
  let container: HTMLDivElement;
  let root: Root;
  let cache: QueryClient;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  });

  afterEach(async () => {
    await act(() => root.unmount());
    container.remove();
    cache.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render(node: React.ReactNode, layout: 'regular' | 'compact' = 'regular') {
    await act(() => root.render(
      <QueryClientProvider client={cache}>
        <LayoutProvider value={layout}>{node}</LayoutProvider>
      </QueryClientProvider>,
    ));
  }

  it('gives StatusDotSlot a uniform centered slot for success checks and dots while keeping standalone StatusDot compact', async () => {
    await render(
      <div>
        <StatusDotSlot tone="success" data-test-slot="check" />
        <StatusDotSlot tone="running" data-test-slot="dot" />
        <StatusDot tone="danger" className="absolute right-0.5 top-0.5" data-test-corner="" />
        <StatusLabel tone="success" label="已完成" />
        <StatusLabel tone="running" label="运行中" />
      </div>,
    );

    const slots = [...container.querySelectorAll<HTMLElement>('[data-status-dot-slot]')];
    expect(slots).toHaveLength(4);
    for (const slot of slots) {
      expect(slot.classList).toContain('inline-flex');
      expect(slot.classList).toContain('w-4');
      expect(slot.classList).toContain('h-4');
      expect(slot.classList).toContain('items-center');
      expect(slot.classList).toContain('justify-center');
    }

    const corner = container.querySelector<HTMLElement>('[data-test-corner]')!;
    expect(corner.closest('[data-status-dot-slot]')).toBeNull();
    expect(corner.classList).toContain('size-1.5');
    expect(corner.classList).toContain('absolute');
  });

  it('aligns completed and running TicketSessionCard chips with an identical fixed StatusDotSlot', async () => {
    await render(
      <div className="flex flex-col gap-1">
        <TicketSessionCard
          session={{ sessionId: 's-done', kind: 'reviewer', title: '代码、对齐、安全、隐私评审', status: 'completed', createdAt: nowIso, elapsedMs: 65_000 }}
          compact={false}
          onOpen={() => {}}
        />
        <TicketSessionCard
          session={{ sessionId: 's-run', kind: 'reviewer', title: '代码、安全、隐私评审', status: 'running', createdAt: nowIso }}
          compact={false}
          onOpen={() => {}}
        />
      </div>,
    );

    const buttons = [...container.querySelectorAll<HTMLButtonElement>('button')];
    expect(buttons).toHaveLength(2);
    const slots = buttons.map(button => button.querySelector<HTMLElement>('[data-status-dot-slot]')!);
    expect(slots.every(Boolean)).toBe(true);
    expect(slots[0].className).toBe(slots[1].className);
    expect(slots[0].classList).toContain('w-4');
    expect(slots[0].querySelector('.lucide-check')).toBeTruthy();
    expect(slots[1].querySelector('[data-status-dot][data-live="true"]')).toBeTruthy();
  });

  it('aligns PlanningStatus menu items across checkmarks and dots', async () => {
    const story = sampleTicket({ key: 'DEM-20', type: 'story', status: 'in_progress' });
    const api = stubApi(story);
    await render(
      <PlanningStatus api={api.ticket} generation={1} node={story}>
        <PlanningStatusBadge status={story.status} />
      </PlanningStatus>,
    );

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label^="状态 "]')!;
    expect(trigger.querySelector('[data-status-dot-slot]')?.classList).toContain('w-4');
    await act(() => { trigger.click(); });

    const menu = document.querySelector<HTMLElement>('[aria-label="流转状态"]')!;
    const menuButtons = [...menu.querySelectorAll<HTMLButtonElement>('button')];
    expect(menuButtons.length).toBeGreaterThanOrEqual(2);
    const slotClasses = menuButtons.map(button => button.querySelector<HTMLElement>('[data-status-dot-slot]')?.className);
    expect(slotClasses.every(Boolean)).toBe(true);
    expect(new Set(slotClasses).size).toBe(1);
    expect(menu.querySelector('.lucide-check')?.closest('[data-status-dot-slot]')).toBeTruthy();
  });

  it('uses unified fixed slots in AC cards, CI rows, Sessions panel, Evidence detail, Automation, PipelineDetail and RSI progress', async () => {
    const ticket = sampleTicket();
    const api = stubApi(ticket, [
      {
        runId: 'r-ok',
        project: 'demo',
        pipelineId: 'deploy',
        pipelineName: '发布管线',
        env: 'mac-mini',
        status: 'succeeded',
        triggerType: 'manual',
        triggerSource: 'manual',
        triggerReason: '手动触发',
        detached: false,
        createdAt: nowIso,
        durationMs: 5000,
      },
      {
        runId: 'r-fail',
        project: 'demo',
        pipelineId: 'deploy',
        pipelineName: '发布管线',
        env: 'mac-mini',
        status: 'failed',
        triggerType: 'manual',
        triggerSource: 'manual',
        triggerReason: '手动触发',
        detached: false,
        createdAt: '2026-12-28T09:00:00.000Z',
        durationMs: 3000,
        exitCode: 1,
      },
    ]);
    cache.setQueryData(['workspace', 1, 'ticket', ticket.key], ticket);
    const pipeline: PipelineSummary = {
      project: 'demo',
      local: true,
      enabled: true,
      pendingCoalesce: false,
      config: {
        id: 'deploy',
        name: '发布管线',
        env: 'mac-mini',
        enabled: true,
        trigger: { kind: 'manual' },
        review: [],
        command: 'pnpm test',
        detached: false,
        notify: 'failure',
      },
      lastRun: {
        runId: 'r-ok',
        project: 'demo',
        pipelineId: 'deploy',
        pipelineName: '发布管线',
        env: 'mac-mini',
        status: 'succeeded',
        triggerType: 'manual',
        triggerSource: 'manual',
        detached: false,
        createdAt: nowIso,
      },
    };
    const rsiResult: UpdateStatusResult = {
      available: true,
      stale: false,
      status: {
        phase: 'draining',
        updatedAt: nowIso,
        current: { commit: '11111111' },
        target: { branch: 'main', commit: '22222222' },
        changes: [],
      },
    };

    await render(
      <div>
        <TicketDescriptionSection ticket={ticket} api={api} generation={1} />
        <TicketCiPanel ticket={ticket} api={api} generation={1} />
        <TicketSessionsPanel
          standalone
          api={api}
          ticketKey={ticket.key}
          generation={1}
          pending={false}
          offline={false}
          sessions={[
            { sessionId: 'run-1', kind: 'reviewer', focus: 'code', status: 'running', createdAt: nowIso },
            { sessionId: 'done-1', kind: 'worker', status: 'completed', createdAt: '2026-12-28T09:00:00.000Z' },
          ]}
        />
        <TicketEvidenceDetail api={api} generation={1} ticketKey={ticket.key} criterionId="ac1" />
        <AutomationPage
          generation={1}
          pipelines={[pipeline]}
          devices={{ settled: true, nodes: [{ name: 'mac-mini', online: true, route: 'local', isSelf: true }] }}
          api={api}
        />
        <PipelineDetail pipeline={pipeline} generation={1} offline={false} api={api} />
        <RsiUpdateIndicator result={rsiResult} onOpenTicket={() => {}} />
      </div>,
    );

    // AC cards share h-5 w-4 centered slot
    const acSlots = [...container.querySelectorAll<HTMLElement>('[aria-label="验收条目"] article [data-status-dot-slot]')];
    expect(acSlots).toHaveLength(2);
    expect(acSlots.every(slot => slot.classList.contains('w-4') && slot.classList.contains('h-5'))).toBe(true);

    // CI rows share w-4 centered slot
    const ciSlots = [...container.querySelectorAll<HTMLElement>('[data-ci-command] summary [data-status-dot-slot]')];
    expect(ciSlots).toHaveLength(2);
    expect(ciSlots.every(slot => slot.classList.contains('w-4'))).toBe(true);

    // Sessions panel running spinner and idle dot both sit inside h-4 w-4 centered slots
    const sessionRows = [...container.querySelectorAll<HTMLElement>('[aria-label="会话记录"] li button')];
    expect(sessionRows).toHaveLength(2);
    for (const row of sessionRows) {
      const slot = row.firstElementChild as HTMLElement;
      expect(slot.classList).toContain('w-4');
      expect(slot.classList).toContain('h-4');
      expect(slot.classList).toContain('justify-center');
    }

    // Evidence detail header uses h-7 w-4 slot matching leading-7 title
    const evidenceSlot = container.querySelector<HTMLElement>('[data-acceptance-evidence-detail] header [data-status-dot-slot]')!;
    expect(evidenceSlot.classList).toContain('w-4');
    expect(evidenceSlot.classList).toContain('h-7');

    // Automation list row uses size-4 semantic status slot and pl-6 metadata alignment
    const pipelineRow = container.querySelector<HTMLElement>('[data-pipeline-row="demo:deploy"]')!;
    expect(pipelineRow.querySelector('[data-pipeline-status]')?.classList).toContain('size-4');
    expect(pipelineRow.children[1]?.classList).toContain('pl-6');

    // PipelineDetail header uses size-5 slot and run history items use size-4 semantic status slots
    const detailHeaderSlot = container.querySelector<HTMLElement>('[data-automation-detail-header] [data-pipeline-status]')!;
    expect(detailHeaderSlot.classList).toContain('size-5');
    await vi.waitFor(() => {
      const runSlots = [...container.querySelectorAll<HTMLElement>('[data-run-item] [data-pipeline-status]')];
      expect(runSlots.length).toBeGreaterThanOrEqual(2);
      expect(runSlots.every(slot => slot.classList.contains('size-4'))).toBe(true);
    });

    // RSI progress steps use h-4 w-4 slot aligned with top-2 connector line
    const rsiDetails = container.querySelector<HTMLDetailsElement>('details')!;
    rsiDetails.open = true;
    const rsiSlots = [...container.querySelectorAll<HTMLElement>('[aria-label="更新进度"] [data-status-dot-slot]')];
    expect(rsiSlots).toHaveLength(4);
    expect(rsiSlots.every(slot => slot.classList.contains('w-4') && slot.classList.contains('h-4'))).toBe(true);
    const connectors = [...container.querySelectorAll<HTMLElement>('[aria-label="更新进度"] li > span[aria-hidden="true"]')];
    expect(connectors.every(line => line.classList.contains('top-2'))).toBe(true);
  });

  it('aligns TicketThread system events, fold toggle, status banners, failed BotActivityRow and stacked MessageRow', async () => {
    const ticket = sampleTicket();
    const messages: ThreadMessage[] = [
      { id: 'e1', createdAt: '2026-12-28T09:00:00.000Z', authorId: 'system', authorKind: 'system', text: '状态：待处理 → 进行中', event: { kind: 'status' } },
      { id: 'e2', createdAt: '2026-12-28T09:01:00.000Z', authorId: 'system', authorKind: 'system', text: '工作树已就绪', event: { kind: 'worktree' } },
      { id: 'e3', createdAt: '2026-12-28T09:02:00.000Z', authorId: 'system', authorKind: 'system', text: '提交 abc1234', event: { kind: 'commit' } },
      { id: 'e4', createdAt: '2026-12-28T09:03:00.000Z', authorId: 'system', authorKind: 'system', text: 'AC 已更新', event: { kind: 'ac', title: '对齐', status: 'passed' } },
      { id: 'm1', createdAt: '2026-12-28T09:05:00.000Z', authorId: 'ticket-bot', authorKind: 'bot', authorName: '单据助手', text: '已完成首轮评审。' },
    ];
    await render(
      <>
        <TicketThread
          ticket={ticket}
          messages={messages}
          generation={1}
          hasMore
          totalCount={10}
          pending
          error="读取讨论串失败"
          activity={{ botId: 'ticket-bot', status: 'failed', error: '模型调用超时', startedAt: nowIso, updatedAt: nowIso }}
          onRevealCi={() => {}}
          onRevealSession={() => {}}
          onCardAction={async () => {}}
          onLoadOlder={() => {}}
        />
        <ol data-channel-activity-probe="">
          <BotActivityRow
            run={{ botId: 'helper', status: 'failed', error: '超时', startedAt: nowIso, updatedAt: nowIso }}
            name="频道助手"
          />
        </ol>
      </>,
    );

    const thread = container.querySelector<HTMLElement>('[aria-label="Thread"]')!;
    const hasMoreBar = thread.querySelector<HTMLButtonElement>('button')!.parentElement!;
    expect(hasMoreBar.classList).not.toContain('px-5');
    expect(hasMoreBar.classList).not.toContain('px-4');

    const pendingText = thread.querySelector<HTMLElement>('p[role="status"]')!;
    const errorText = thread.querySelector<HTMLElement>('p[role="alert"]')!;
    expect(pendingText.classList).not.toContain('px-5');
    expect(errorText.classList).not.toContain('px-5');

    const dayDivider = thread.querySelector<HTMLElement>('[role="separator"]')!;
    expect(dayDivider.classList).toContain('px-0');

    const foldItem = thread.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.parentElement!;
    expect(foldItem.classList).toContain('pl-[26px]');

    const eventIcons = [...thread.querySelectorAll<HTMLElement>('[data-event-icon]')];
    expect(eventIcons.length).toBeGreaterThan(0);
    for (const icon of eventIcons) {
      expect(icon.classList).toContain('size-[18px]');
      expect(icon.classList).toContain('justify-start');
    }

    const messageRow = thread.querySelector<HTMLElement>('[data-message-id="m1"]')!;
    expect(messageRow.classList).toContain('px-0');
    expect(messageRow.querySelector('[data-bot-avatar]')?.classList).toContain('size-[18px]');

    // Stacked failed BotActivityRow inside TicketThread aligns flush left with MessageRow
    const stackedActivity = thread.querySelector<HTMLElement>('[data-bot-activity="ticket-bot"]')!;
    expect(stackedActivity.classList).toContain('px-0');
    expect(stackedActivity.classList).toContain('flex-col');
    expect(stackedActivity.querySelector('[data-bot-avatar]')?.classList).toContain('size-[18px]');
    expect(stackedActivity.querySelector('[data-status-dot-slot]')?.classList).toContain('size-[18px]');

    // Default channel BotActivityRow keeps its horizontal px-5 + w-8 layout
    const channelActivity = container.querySelector<HTMLElement>('[data-channel-activity-probe] [data-bot-activity="helper"]')!;
    expect(channelActivity.classList).toContain('px-5');
    expect(channelActivity.firstElementChild?.classList).toContain('w-8');
  });

  it('renders a single status bar with identical size-5 icon slots above TicketThreadComposer', async () => {
    await render(
      <TicketThreadComposer
        liveStage={{ kind: 'project_ci', phase: 'merging', label: '正在运行交付校验', detail: 'pnpm check', started_at: nowIso }}
        activity={{ botId: 'ticket-bot', status: 'typing', detail: '正在交付单据…', startedAt: nowIso, updatedAt: nowIso }}
        send={async () => {}}
      />,
    );

    expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
    const liveRow = container.querySelector<HTMLElement>('[data-event="live"]')!;
    expect(container.querySelector('[data-bot-activity="ticket-bot"]')).toBeNull();
    expect(liveRow.classList).toContain('px-3');
    expect(liveRow.classList).toContain('gap-2');
    const liveSlot = liveRow.firstElementChild as HTMLElement;
    expect(liveSlot.classList).toContain('size-5');

    // When no concrete router stage is active, the assistant status row uses the same alignment and size-5 slot.
    await render(
      <TicketThreadComposer
        activity={{ botId: 'ticket-bot', status: 'typing', detail: '正在查看单据…', startedAt: nowIso, updatedAt: nowIso }}
        send={async () => {}}
      />,
    );

    expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(container.querySelector('[data-event="live"]')).toBeNull();
    const botRow = container.querySelector<HTMLElement>('[data-bot-activity="ticket-bot"]')!;
    expect(botRow.classList).toContain('px-3');
    expect(botRow.classList).toContain('gap-2');
    const botSlot = botRow.firstElementChild as HTMLElement;
    expect(botSlot.classList).toContain('size-5');
    expect(botSlot.hasAttribute('data-status-dot-slot')).toBe(true);
  });

  it('switches the single status bar to assistant reply status while the user is actively sending a message', async () => {
    let releaseSend!: () => void;
    const send = vi.fn(() => new Promise<void>(resolve => { releaseSend = resolve; }));
    await render(
      <TicketThreadComposer
        liveStage={{ kind: 'rebase', phase: 'merging', label: '正在同步分支到工作树', detail: 'main', started_at: nowIso }}
        activity={{ botId: 'ticket-bot', status: 'typing', detail: '正在交付单据…', startedAt: nowIso, updatedAt: nowIso }}
        send={send}
      />,
    );

    expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(container.querySelector('[data-event="live"]')?.textContent).toContain('正在同步分支到工作树 · main');
    expect(container.querySelector('[data-bot-activity="ticket-bot"]')).toBeNull();

    const field = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="发送给单据助手"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '稍等一下再合并');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(() => {
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });

    await act(async () => {
      await vi.waitFor(() => {
        expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
        expect(container.querySelector('[data-event="live"]')).toBeNull();
        expect(container.querySelector('[data-bot-activity="ticket-bot"]')?.textContent).toBe('单据助手 · 正在交付单据…');
      });
    });

    await act(async () => { releaseSend(); });
    await act(async () => {
      await vi.waitFor(() => {
        expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
        expect(container.querySelector('[data-event="live"]')?.textContent).toContain('正在同步分支到工作树 · main');
        expect(container.querySelector('[data-bot-activity="ticket-bot"]')).toBeNull();
      });
    });

    // A failed assistant activity never leaks into the composer bar, even when the user retries sending.
    let releaseRetry!: () => void;
    const retrySend = vi.fn(() => new Promise<void>(resolve => { releaseRetry = resolve; }));
    await render(
      <TicketThreadComposer
        liveStage={{ kind: 'project_ci', phase: 'merging', label: '正在运行交付校验', detail: 'pnpm check', started_at: nowIso }}
        activity={{ botId: 'ticket-bot', status: 'failed', error: '模型超时', startedAt: nowIso, updatedAt: nowIso }}
        send={retrySend}
      />,
    );
    expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(container.querySelector('[data-event="live"]')?.textContent).toContain('正在运行交付校验 · pnpm check');
    const retryField = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="发送给单据助手"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(retryField, '再试一次');
      retryField.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(() => {
      retryField.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
        expect(container.querySelector('[data-event="live"]')).toBeNull();
        expect(container.querySelector('[data-bot-activity="ticket-bot"]')?.textContent).toBe('单据助手 · 正在输入…');
      });
    });
    await act(async () => { releaseRetry(); });
  });
});
