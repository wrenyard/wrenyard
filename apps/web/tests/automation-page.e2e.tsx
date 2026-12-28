// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://127.0.0.1:1/work"}
// E2E acceptance tests e1 & e2 for Automation monitoring page inside AppShell.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  PipelineLogsResult,
  PipelineReviewVerdict,
  PipelineRunSummary,
  PipelineSummary,
} from '@wrenyard/protocol/pipeline';
import {
  ChannelStore,
  PiRuntimeService,
  RpcRouter,
  TicketRouterService,
  fixedBudget,
  normalizeWrenyardServiceConfig,
  registerChannelHandlers,
  registerTicketHandlers,
} from '../../../tests/spec/_web-daemon';
import { AppShell } from '../src/renderer/app/AppShell';
import { workspaceChannelsKey } from '../src/renderer/lib/channel-read';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { DEVICE_OFFLINE_NOTICE } from '../src/renderer/lib/offline-owner';
import { restoreDetail } from '../src/renderer/lib/side-panel';
import { ticketSummaryKey } from '../src/renderer/lib/ticket-queries';
import { emit } from '../src/renderer/lib/window-events';
import { agentKeys } from '../src/renderer/pages/agents/queries';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';

const copyTextMock = vi.hoisted(() => vi.fn(async () => {}));
let rpc: RpcRouter;
let mockNodes = [
  { name: 'mac-mini', online: true, route: 'local' as const, isSelf: true },
  { name: 'build-linux', online: true, route: 'mesh' as const, isSelf: false },
  { name: 'offline-arm', online: false, isSelf: false },
];

vi.mock('../src/renderer/lib/desktop', async original => ({
  ...await original<typeof import('../src/renderer/lib/desktop')>(),
  copyText: copyTextMock,
}));

vi.mock('../src/renderer/lib/web-transport', async original => ({
  ...await original<typeof import('../src/renderer/lib/web-transport')>(),
  webRpc: (method: string, params?: object) => rpc.invoke(method, params ?? {}),
}));

vi.mock('../src/renderer/lib/node-transport', async original => {
  const actual = await original<typeof import('../src/renderer/lib/node-transport')>();
  return {
    ...actual,
    transport: {
      ...actual.transport,
      events: () => () => {},
      refresh: async () => mockNodes,
      nodes: () => mockNodes,
      settled: () => true,
      workspaceGeneration: () => 1,
      workspaceStatus: async () => ({ path: '/tmp/workspace', generation: 1 }),
    },
  };
});

const api = createWorkspaceBridge((method, params) =>
  rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>,
);
const generation = 1;

let host: HTMLDivElement;
let root: Root;
let cache: QueryClient;
let service: TicketRouterService;
let dir: string;

const reviewVerdict: PipelineReviewVerdict = {
  status: 'blocked',
  checks: ['security', 'privacy'],
  summary: '检测到未脱敏生产凭证，阻断继续执行',
  findings: [
    {
      kind: 'privacy',
      severity: 'critical',
      summary: '疑似明文用户隐私数据',
      file: 'scripts/export.sh',
      line: 18,
      rule: 'pii-leak',
    },
  ],
  reviewedAt: '2026-12-25T10:00:05.000Z',
  durationMs: 1200,
  fromSha: 'aaaa111bbbb222',
  toSha: 'cccc333dddd444',
};

function seedPipelineHandlers(router: RpcRouter) {
  let pipelines: PipelineSummary[] = [
    {
      project: 'core',
      local: true,
      enabled: true,
      activeRunId: 'run-live-1',
      pendingCoalesce: false,
      config: {
        id: 'verify-main',
        name: '主分支持续验证',
        env: 'mac-mini',
        enabled: true,
        trigger: { kind: 'branch_change', branch: 'main', on_rewrite: 'run' },
        review: ['security'],
        command: 'pnpm test:ci',
        detached: false,
        notify: 'failure',
      },
      lastRun: {
        runId: 'run-live-1',
        project: 'core',
        pipelineId: 'verify-main',
        pipelineName: '主分支持续验证',
        env: 'mac-mini',
        status: 'running',
        triggerType: 'branch_change',
        triggerSource: 'watch',
        triggerReason: '监听到 main 分支推进',
        branch: 'main',
        fromSha: 'aaaa111bbbb222',
        toSha: 'cccc333dddd444',
        detached: false,
        createdAt: '2026-12-25T11:30:00.000Z',
        startedAt: '2026-12-25T11:30:01.000Z',
      },
    },
    {
      project: 'core',
      local: false,
      enabled: true,
      pendingCoalesce: false,
      config: {
        id: 'nightly-dist',
        name: '夜间构建分发',
        env: 'build-linux',
        enabled: true,
        trigger: { kind: 'schedule', at: ['03:00'], days: ['mon', 'thu'] },
        review: ['security', 'privacy'],
        command: 'pnpm dist:linux',
        detached: true,
        notify: 'always',
      },
      lastRun: {
        runId: 'run-blocked-2',
        project: 'core',
        pipelineId: 'nightly-dist',
        pipelineName: '夜间构建分发',
        env: 'build-linux',
        status: 'blocked',
        triggerType: 'schedule',
        triggerSource: 'schedule',
        triggerReason: '定时计划 03:00',
        detached: true,
        review: reviewVerdict,
        createdAt: '2026-12-25T03:00:00.000Z',
        startedAt: '2026-12-25T03:00:01.000Z',
        finishedAt: '2026-12-25T03:00:03.000Z',
        durationMs: 2000,
        error: '前置隐私审查阻断',
      },
    },
    {
      project: 'edge',
      local: false,
      enabled: true,
      pendingCoalesce: false,
      config: {
        id: 'edge-check',
        name: '边缘设备自检',
        env: 'offline-arm',
        enabled: true,
        trigger: { kind: 'manual' },
        review: [],
        command: './edge-check.sh',
        detached: false,
        notify: 'none',
      },
      lastRun: {
        runId: 'run-edge-1',
        project: 'edge',
        pipelineId: 'edge-check',
        pipelineName: '边缘设备自检',
        env: 'offline-arm',
        status: 'succeeded',
        triggerType: 'manual',
        triggerSource: 'manual',
        triggerReason: '手动触发',
        detached: false,
        createdAt: '2026-12-24T18:00:00.000Z',
        durationMs: 8000,
        exitCode: 0,
      },
    },
  ];

  const runsByKey = new Map<string, PipelineRunSummary[]>([
    ['core:verify-main', [pipelines[0]!.lastRun!]],
    ['core:nightly-dist', [pipelines[1]!.lastRun!]],
    ['edge:edge-check', [pipelines[2]!.lastRun!]],
  ]);

  const recorded: Array<{ method: string; params: Record<string, unknown> }> = [];

  router.register('pipeline.list', async () => ({ pipelines: [...pipelines] }));
  router.register('pipeline.runs', async (params: { project?: string; pipelineId?: string }) => {
    const list = runsByKey.get(`${params.project}:${params.pipelineId}`) ?? [];
    return { runs: [...list], hasMore: false };
  });
  router.register('pipeline.logs', async (params: { runId: string; offset?: number }): Promise<PipelineLogsResult> => {
    recorded.push({ method: 'pipeline.logs', params });
    if (params.runId === 'run-blocked-2') {
      if ((params.offset ?? 0) === 0) {
        return {
          runId: params.runId,
          content: '[review] starting checks\nchunk-A\n',
          offset: 0,
          nextOffset: 33,
          truncated: true,
          eof: false,
          review: reviewVerdict,
        };
      }
      return {
        runId: params.runId,
        content: 'chunk-B (offset 33)\n',
        offset: 33,
        nextOffset: 53,
        truncated: false,
        eof: true,
        review: reviewVerdict,
      };
    }
    return {
      runId: params.runId,
      content: 'running verify-main...\n',
      offset: 0,
      nextOffset: 23,
      truncated: false,
      eof: true,
    };
  });
  router.register('pipeline.toggle', async (params: { project: string; pipelineId: string; enabled: boolean }) => {
    recorded.push({ method: 'pipeline.toggle', params });
    pipelines = pipelines.map(item =>
      item.project === params.project && item.config.id === params.pipelineId
        ? { ...item, enabled: params.enabled, config: { ...item.config, enabled: params.enabled } }
        : item,
    );
    const updated = pipelines.find(item => item.project === params.project && item.config.id === params.pipelineId)!;
    return { pipeline: updated };
  });
  router.register('pipeline.trigger', async (params: { project: string; pipelineId: string; reason?: string }) => {
    recorded.push({ method: 'pipeline.trigger', params });
    const run: PipelineRunSummary = {
      runId: 'run-manual-77',
      project: params.project,
      pipelineId: params.pipelineId,
      pipelineName: params.pipelineId,
      env: 'build-linux',
      status: 'running',
      triggerType: 'manual',
      triggerSource: 'manual',
      triggerReason: params.reason ?? 'Web UI 手动触发',
      detached: true,
      createdAt: '2026-12-25T12:05:00.000Z',
      startedAt: '2026-12-25T12:05:01.000Z',
    };
    const key = `${params.project}:${params.pipelineId}`;
    runsByKey.set(key, [run, ...(runsByKey.get(key) ?? [])]);
    pipelines = pipelines.map(item =>
      item.project === params.project && item.config.id === params.pipelineId
        ? { ...item, activeRunId: run.runId, lastRun: run }
        : item,
    );
    return { run };
  });
  router.register('pipeline.stop', async (params: { runId: string; project?: string; pipelineId?: string }) => {
    recorded.push({ method: 'pipeline.stop', params });
    const key = `${params.project}:${params.pipelineId}`;
    const stoppedRun: PipelineRunSummary = {
      ...(runsByKey.get(key)?.find(r => r.runId === params.runId) ?? pipelines[0]!.lastRun!),
      status: 'cancelled',
      finishedAt: '2026-12-25T12:06:00.000Z',
      durationMs: 3000,
    };
    runsByKey.set(key, (runsByKey.get(key) ?? []).map(r => (r.runId === params.runId ? stoppedRun : r)));
    pipelines = pipelines.map(item =>
      item.project === params.project && item.config.id === params.pipelineId
        ? { ...item, activeRunId: undefined, lastRun: stoppedRun }
        : item,
    );
    return { run: stoppedRun, stopped: true };
  });

  return recorded;
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
  copyTextMock.mockClear();
  notifyManager.setScheduler(queueMicrotask);
  localStorage.clear();
  sessionStorage.clear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  dir = await mkdtemp(join(tmpdir(), '.automation-e2e-'));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig: config });
  service = new TicketRouterService(dir, config, await fixedBudget(), runtime);
  rpc = new RpcRouter();
  registerTicketHandlers(rpc, service, runtime, config);
  registerChannelHandlers(rpc, new ChannelStore({ stateRoot: dir, workspaceRoot: dir }));
  cache.setQueryData(['shell', 'settings'], { service: { workspace: { generation } } });
  cache.setQueryData(['ticket-activity', generation], { items: [] });
  cache.setQueryData(agentKeys.list, { bots: [] });
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  cache.clear();
  restoreDetail();
  await service.stop();
  await rm(dir, { recursive: true, force: true });
  notifyManager.setScheduler(defaultScheduler);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function mountShell() {
  history.replaceState(null, '', '/work');
  await act(async () => {
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    cache.setQueryData(ticketSummaryKey(generation), await api.ticket.summaries());
    cache.setQueryData(workspaceChannelsKey(generation), await api.channel.list({ includeDecisions: true }));
    cache.setQueryData(['workspace', generation, 'intent-tree', { includeArchived: false }], await api.ticket.tree({ includeArchived: false }));
    root.render(
      <QueryClientProvider client={cache}>
        <LayoutProvider value="regular">
          <AppShell />
        </LayoutProvider>
      </QueryClientProvider>,
    );
  });
}

describe('Automation monitoring page E2E acceptance (e1 & e2)', () => {
  it('e1 & e2: navigates via 4th rail entry, verifies two-column overview, filters, controls, offline disabling, review verdict, and paginated/streaming logs', async () => {
    const recorded = seedPipelineHandlers(rpc);
    await mountShell();

    // e1: Click the 4th primary nav item "自动化" on the desktop icon rail.
    const rail = host.querySelector<HTMLElement>('[data-icon-rail]')!;
    const automationNavBtn = rail.querySelector<HTMLButtonElement>('button[aria-label="自动化"]')!;
    expect(automationNavBtn).not.toBeNull();
    await vi.waitFor(() => {
      expect(automationNavBtn.querySelector('[data-entry-dot="automation"]')?.getAttribute('data-automation-dot')).toBe('running');
    });

    await act(async () => { automationNavBtn.click(); });
    expect(location.pathname).toBe('/automation');

    // Verify two-column desktop layout, project grouping, 4 row elements, and status filters.
    await vi.waitFor(() => {
      expect(host.querySelector('[data-page="automation"]')?.getAttribute('data-automation-layout')).toBe('two-column');
      expect(host.querySelectorAll('[data-pipeline-row]')).toHaveLength(3);
    });
    const projectSections = [...host.querySelectorAll<HTMLElement>('[data-pipeline-project]')];
    expect(projectSections.map(el => el.getAttribute('data-pipeline-project'))).toEqual(['core', 'edge']);
    expect(projectSections.map(el => el.querySelector('h2')?.textContent)).toEqual(['CORE', 'EDGE']);
    expect(host.querySelector('[data-automation-detail-header] p')?.textContent).toBe('CORE / verify-main');

    // Filter switching: 全部 / 运行中 / 失败
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-filter="running"]')!.click(); });
    expect([...host.querySelectorAll('[data-pipeline-row]')].map(el => el.getAttribute('data-pipeline-row'))).toEqual(['core:verify-main']);

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-filter="failed"]')!.click(); });
    expect([...host.querySelectorAll('[data-pipeline-row]')].map(el => el.getAttribute('data-pipeline-row'))).toEqual(['core:nightly-dist']);

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-filter="all"]')!.click(); });
    expect(host.querySelectorAll('[data-pipeline-row]')).toHaveLength(3);

    // Right column shows top action bar, readonly config summary (no edit forms), and 7-day history list.
    expect(host.querySelector('[data-automation-detail-header]')).not.toBeNull();
    const configSummary = host.querySelector('[data-automation-config-summary]')!;
    expect(configSummary.textContent).toContain('pnpm test:ci');
    expect(configSummary.querySelectorAll('form, input, textarea, select')).toHaveLength(0);
    expect(host.querySelector('[data-automation-runs]')).not.toBeNull();

    // e2: Expand running run, stream live SSE log chunk, copy log, scroll to bottom, and stop run.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-run-toggle="run-live-1"]')!.click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-pipeline-log-console]')?.textContent).toContain('running verify-main...');
    });
    await act(async () => {
      emit('pipeline-log-chunk', {
        project: 'core',
        pipelineId: 'verify-main',
        runId: 'run-live-1',
        stream: 'stdout',
        chunk: 'all 42 tests passed\n',
        offset: 23,
        seq: 1,
      });
    });
    expect(host.querySelector('[data-pipeline-log-console]')?.textContent).toContain('all 42 tests passed');

    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="复制日志"]')!.click();
    });
    expect(copyTextMock).toHaveBeenCalledWith('running verify-main...\nall 42 tests passed\n');

    const consoleEl = host.querySelector<HTMLDivElement>('[data-pipeline-log-console]')!;
    Object.defineProperty(consoleEl, 'scrollHeight', { value: 640, configurable: true });
    consoleEl.scrollTop = 0;
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="跳转底部"]')!.click();
    });
    expect(consoleEl.scrollTop).toBe(640);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-action="stop-pipeline"]')!.click();
    });
    await vi.waitFor(() => {
      expect(recorded.some(c => c.method === 'pipeline.stop')).toBe(true);
    });

    // Switch to core:nightly-dist: inspect review verdict, offset pagination, toggle switch, and trigger manually.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-pipeline-row="core:nightly-dist"]')!.click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-automation-detail="core:nightly-dist"]')).not.toBeNull();
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-run-toggle="run-blocked-2"]')!.click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-pipeline-review]')?.textContent).toContain('检测到未脱敏生产凭证');
      expect(host.querySelector('[data-pipeline-log-console]')?.textContent).toContain('chunk-A');
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-action="load-more-logs"]')!.click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-pipeline-log-console]')?.textContent).toContain('chunk-B (offset 33)');
    });

    await act(async () => {
      host.querySelector<HTMLElement>('[role="switch"][aria-label="管线启停开关"]')!.click();
    });
    await vi.waitFor(() => {
      expect(recorded.some(c => c.method === 'pipeline.toggle' && c.params.enabled === false)).toBe(true);
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-action="trigger-pipeline"]')!.click();
    });
    await vi.waitFor(() => {
      expect(recorded.some(c => c.method === 'pipeline.trigger' && c.params.pipelineId === 'nightly-dist')).toBe(true);
    });

    // Switch to edge:edge-check (offline device): controls disabled & offline notice displayed.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-pipeline-row="edge:edge-check"]')!.click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-automation-detail="edge:edge-check"]')).not.toBeNull();
    });
    expect(host.querySelector('[data-offline-notice]')?.textContent).toContain(DEVICE_OFFLINE_NOTICE);
    expect(host.querySelector<HTMLButtonElement>('[data-action="trigger-pipeline"]')!.disabled).toBe(true);
  });
});
