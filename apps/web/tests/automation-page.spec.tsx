// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://127.0.0.1:1/automation"}
// Spec tests ST-1, ST-3, ST-4 + E2E acceptance e1 & e2 for the Automation monitoring page.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PIPELINE_SKIP_EXIT_CODE,
  type PipelineLogsResult,
  type PipelineReviewVerdict,
  type PipelineRunSummary,
  type PipelineSummary,
} from '@wrenyard/protocol/pipeline';
import { isShellPage, SHELL_PAGES } from '../src/shell-contract';
import { WORKSPACE_METHODS, type WorkspaceBridge } from '../src/workspace-bridge';
import { PRIMARY_NAV } from '../src/renderer/app/nav';
import { MobileTabBar } from '../src/renderer/app/mobile/MobileTabBar';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { DEVICE_OFFLINE_NOTICE, type Devices } from '../src/renderer/lib/offline-owner';
import { emit } from '../src/renderer/lib/window-events';
import {
  AutomationPage,
  PIPELINE_VISUAL_STATES,
  PipelineStatusIcon,
  PipelineStatusLabel,
  automationNavStatus,
  pipelineStateLabel,
  pipelineVisualState,
  type PipelineVisualState,
} from '../src/renderer/pages/automation';
import { formatRunPhase } from '../src/renderer/pages/automation/model';

const copyTextMock = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../src/renderer/lib/desktop', async original => ({
  ...await original<typeof import('../src/renderer/lib/desktop')>(),
  copyText: copyTextMock,
}));

function makeRun(overrides: Partial<PipelineRunSummary> & { runId: string; project: string; pipelineId: string; env: string }): PipelineRunSummary {
  return {
    pipelineName: overrides.pipelineId,
    status: 'succeeded',
    triggerType: 'branch_change',
    triggerSource: 'watch',
    triggerReason: '分支 main 更新',
    branch: 'main',
    fromSha: '1111111aaaaaaa',
    toSha: '2222222bbbbbbb',
    detached: false,
    createdAt: '2026-12-25T12:00:00.000Z',
    startedAt: '2026-12-25T12:00:01.000Z',
    finishedAt: '2026-12-25T12:00:15.000Z',
    durationMs: 14_000,
    exitCode: 0,
    ...overrides,
  };
}

function makePipeline(overrides: Partial<PipelineSummary> & {
  project: string;
  config: Partial<PipelineSummary['config']> & Pick<PipelineSummary['config'], 'id' | 'name' | 'env'>;
}): PipelineSummary {
  const { config, ...rest } = overrides;
  return {
    local: true,
    enabled: config.enabled ?? true,
    pendingCoalesce: false,
    ...rest,
    config: {
      enabled: true,
      trigger: { kind: 'branch_change', branch: 'main', on_rewrite: 'run' },
      review: ['security', 'privacy'],
      command: 'pnpm test',
      detached: false,
      notify: 'failure',
      ...config,
    },
  };
}

const reviewVerdict: PipelineReviewVerdict = {
  status: 'blocked',
  checks: ['security', 'privacy'],
  summary: '检测到疑似密钥硬编码，已阻断部署执行',
  findings: [
    {
      kind: 'security',
      severity: 'high',
      summary: '疑似明文 API Token',
      file: 'src/config.ts',
      line: 42,
      rule: 'hardcoded-secret',
    },
  ],
  reviewedAt: '2026-12-25T12:00:02.000Z',
  durationMs: 1800,
  fromSha: '1111111aaaaaaa',
  toSha: '2222222bbbbbbb',
};

const sampleDevices: Devices = {
  settled: true,
  nodes: [
    { name: 'mac-mini', online: true, route: 'local', isSelf: true },
    { name: 'build-linux', online: true, route: 'mesh', isSelf: false },
    { name: 'offline-arm', online: false, isSelf: false },
  ],
};

const samplePipelines: PipelineSummary[] = [
  makePipeline({
    project: 'alpha',
    activeRunId: 'run-alpha-live',
    config: {
      id: 'ci-build',
      name: 'CI 构建与测试',
      env: 'mac-mini',
      trigger: { kind: 'branch_change', branch: 'main', on_rewrite: 'run' },
      review: ['security'],
      command: 'pnpm build && pnpm test',
    },
    lastRun: makeRun({
      runId: 'run-alpha-live',
      project: 'alpha',
      pipelineId: 'ci-build',
      env: 'mac-mini',
      status: 'running',
      finishedAt: undefined,
      durationMs: undefined,
      exitCode: undefined,
    }),
  }),
  makePipeline({
    project: 'alpha',
    config: {
      id: 'nightly-release',
      name: '夜间发布打包',
      env: 'build-linux',
      trigger: { kind: 'schedule', at: ['02:30'], days: ['mon', 'wed', 'fri'] },
      review: ['security', 'privacy'],
      command: 'pnpm release:pack',
      detached: true,
      notify: 'always',
    },
    local: false,
    lastRun: makeRun({
      runId: 'run-alpha-fail',
      project: 'alpha',
      pipelineId: 'nightly-release',
      env: 'build-linux',
      status: 'blocked',
      triggerType: 'schedule',
      triggerSource: 'schedule',
      triggerReason: '定时计划 02:30',
      review: reviewVerdict,
      exitCode: null,
      error: '前置审查阻断执行',
    }),
  }),
  makePipeline({
    project: 'beta',
    config: {
      id: 'arm-smoke',
      name: 'ARM 冒烟验证',
      env: 'offline-arm',
      trigger: { kind: 'manual' },
      review: [],
      command: './scripts/smoke.sh',
      notify: 'none',
    },
    local: false,
    lastRun: makeRun({
      runId: 'run-beta-1',
      project: 'beta',
      pipelineId: 'arm-smoke',
      env: 'offline-arm',
      status: 'succeeded',
      triggerType: 'manual',
      triggerSource: 'manual',
      triggerReason: '手动验证',
    }),
  }),
];

let host: HTMLDivElement;
let root: Root;
let cache: QueryClient;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  copyTextMock.mockClear();
  notifyManager.setScheduler(queueMicrotask);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  cache.clear();
  notifyManager.setScheduler(defaultScheduler);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function createMockApi() {
  const list = vi.fn(async () => ({ pipelines: samplePipelines }));
  const runs = vi.fn(async (params?: { project?: string; pipelineId?: string }) => {
    const pipeline = samplePipelines.find(p => p.project === params?.project && p.config.id === params?.pipelineId);
    if (!pipeline) return { runs: [], hasMore: false };
    if (pipeline.config.id === 'nightly-release') {
      return {
        runs: [
          pipeline.lastRun!,
          makeRun({
            runId: 'run-alpha-prev',
            project: 'alpha',
            pipelineId: 'nightly-release',
            env: 'build-linux',
            status: 'succeeded',
            createdAt: '2026-12-24T02:30:00.000Z',
            triggerReason: '前一日定时构建',
          }),
        ],
        hasMore: false,
      };
    }
    return { runs: pipeline.lastRun ? [pipeline.lastRun] : [], hasMore: false };
  });
  const logs = vi.fn(async (params: { runId: string; offset?: number }): Promise<PipelineLogsResult> => {
    if (params.runId === 'run-alpha-fail') {
      if ((params.offset ?? 0) === 0) {
        return {
          runId: params.runId,
          content: '[review] scanning diff...\nline-1\n',
          offset: 0,
          nextOffset: 33,
          truncated: true,
          eof: false,
          review: reviewVerdict,
        };
      }
      return {
        runId: params.runId,
        content: 'line-2 (page 2)\n',
        offset: 33,
        nextOffset: 49,
        truncated: false,
        eof: true,
        review: reviewVerdict,
      };
    }
    return {
      runId: params.runId,
      content: 'step 1: building...\n',
      offset: 0,
      nextOffset: 20,
      truncated: false,
      eof: true,
    };
  });
  const trigger = vi.fn(async (params: { project: string; pipelineId: string; reason?: string }) => ({
    run: makeRun({
      runId: 'run-triggered-99',
      project: params.project,
      pipelineId: params.pipelineId,
      env: 'build-linux',
      status: 'running',
      triggerType: 'manual',
      triggerSource: 'manual',
      triggerReason: params.reason ?? 'Web UI 手动触发',
      finishedAt: undefined,
      durationMs: undefined,
    }),
  }));
  const stop = vi.fn(async (params: { runId: string; project?: string; pipelineId?: string }) => ({
    run: makeRun({
      runId: params.runId,
      project: params.project ?? 'alpha',
      pipelineId: params.pipelineId ?? 'ci-build',
      env: 'mac-mini',
      status: 'cancelled',
    }),
    stopped: true,
  }));
  const toggle = vi.fn(async (params: { project: string; pipelineId: string; enabled: boolean }) => {
    const found = samplePipelines.find(p => p.project === params.project && p.config.id === params.pipelineId)!;
    return { pipeline: { ...found, enabled: params.enabled } };
  });
  return {
    api: { pipeline: { list, runs, logs, trigger, stop, toggle } } as unknown as WorkspaceBridge,
    spies: { list, runs, logs, trigger, stop, toggle },
  };
}

async function renderAutomation(options: {
  layout?: ShellLayout;
  pipelines?: PipelineSummary[];
  devices?: Devices;
  api?: WorkspaceBridge;
} = {}) {
  const { api } = options.api ? { api: options.api } : createMockApi();
  await act(async () => {
    root.render(
      <QueryClientProvider client={cache}>
        <LayoutProvider value={options.layout ?? 'regular'}>
          <AutomationPage
            generation={1}
            pipelines={options.pipelines ?? samplePipelines}
            devices={options.devices ?? sampleDevices}
            api={api}
          />
        </LayoutProvider>
      </QueryClientProvider>,
    );
  });
  return api;
}

describe('ST-1: primary navigation and automation entry contracts', () => {
  it('registers automation as the 4th PRIMARY_NAV entry, exposes pipeline.* bridge methods, and computes nav status dot', async () => {
    expect(PRIMARY_NAV.map(item => [item.id, item.label])).toEqual([
      ['work', '工作'],
      ['projects', '项目'],
      ['channel', '频道'],
      ['automation', '自动化'],
    ]);
    expect(SHELL_PAGES).toContain('automation');
    expect(isShellPage('automation')).toBe(true);
    for (const method of ['pipeline.list', 'pipeline.runs', 'pipeline.logs', 'pipeline.trigger', 'pipeline.stop', 'pipeline.toggle'] as const) {
      expect(WORKSPACE_METHODS).toContain(method);
    }

    const runningStatus = automationNavStatus(samplePipelines);
    expect(runningStatus.dot).toBe('running');
    expect(runningStatus.runningCount).toBe(1);
    expect(runningStatus.failedCount).toBe(1);

    const failedOnlyStatus = automationNavStatus([samplePipelines[1]!]);
    expect(failedOnlyStatus.dot).toBe('failed');

    await act(async () => {
      root.render(<MobileTabBar page="automation" automationStatus={runningStatus} />);
    });
    const nav = host.querySelector('nav[aria-label="主导航"]')!;
    expect(nav.classList.contains('grid-cols-4')).toBe(true);
    expect(nav.querySelector('[data-entry-dot="automation"]')?.getAttribute('data-automation-dot')).toBe('running');
  });
});

describe('ST-3 & e1: pipeline list grouped by project, four elements, status filtering, and offline greying', () => {
  it('renders two-column desktop overview with project groups, 4 row elements, filter switching, and offline device styling', async () => {
    await renderAutomation({ layout: 'regular' });

    const page = host.querySelector<HTMLElement>('[data-page="automation"]')!;
    expect(page.getAttribute('data-automation-layout')).toBe('two-column');

    // Grouped by project: underlying keys preserved, display headings uppercase.
    const projectSections = [...host.querySelectorAll<HTMLElement>('[data-pipeline-project]')];
    expect(projectSections.map(el => el.getAttribute('data-pipeline-project'))).toEqual(['alpha', 'beta']);
    expect(projectSections.map(el => el.getAttribute('aria-label'))).toEqual(['ALPHA', 'BETA']);
    expect(projectSections.map(el => el.querySelector('h2')?.textContent)).toEqual(['ALPHA', 'BETA']);

    // Detail header displays uppercase project ID while preserving original pipeline ID.
    expect(host.querySelector('[data-automation-detail-header] p')?.textContent).toBe('ALPHA / ci-build');

    // Four elements per row: semantic status icon, name, trigger short label, owning device badge.
    const ciRow = host.querySelector<HTMLButtonElement>('[data-pipeline-row="alpha:ci-build"]')!;
    expect(ciRow.querySelector('[data-pipeline-status]')?.getAttribute('data-pipeline-status')).toBe('running');
    expect(ciRow.querySelector('[data-status-icon="running"]')).not.toBeNull();
    expect(ciRow.querySelector('[data-status-dot]')).toBeNull();
    expect(ciRow.textContent).toContain('CI 构建与测试');
    expect(ciRow.querySelector('[data-pipeline-trigger]')?.textContent).toBe('分支 · main');
    expect(ciRow.querySelector('[data-pipeline-env="mac-mini"]')?.textContent).toContain('mac-mini');

    // Review-blocked pipeline displays exact blocked state in list row while remaining under failed filter.
    const blockedRow = host.querySelector<HTMLButtonElement>('[data-pipeline-row="alpha:nightly-release"]')!;
    expect(blockedRow.querySelector('[data-pipeline-status]')?.getAttribute('data-pipeline-status')).toBe('blocked');
    expect(blockedRow.querySelector('[data-status-icon="blocked"]')).not.toBeNull();

    // Offline device row is greyed out and clearly marked offline.
    const offlineRow = host.querySelector<HTMLButtonElement>('[data-pipeline-row="beta:arm-smoke"]')!;
    expect(offlineRow.getAttribute('data-device-offline')).toBe('true');
    expect(offlineRow.querySelector('[data-pipeline-status]')?.getAttribute('data-pipeline-status')).toBe('offline');
    expect(offlineRow.querySelector('[data-status-icon="offline"]')).not.toBeNull();
    expect(offlineRow.querySelector('[data-pipeline-env="offline-arm"]')?.textContent).toContain('offline-arm · 离线');

    // Filter: 运行中 -> only CI 构建与测试 (alpha group only).
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-filter="running"]')!.click();
    });
    expect([...host.querySelectorAll('[data-pipeline-row]')].map(el => el.getAttribute('data-pipeline-row'))).toEqual(['alpha:ci-build']);
    expect([...host.querySelectorAll('[data-pipeline-project]')].map(el => el.getAttribute('data-pipeline-project'))).toEqual(['alpha']);

    // Filter: 失败 -> only 夜间发布打包 (blocked).
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-filter="failed"]')!.click();
    });
    expect([...host.querySelectorAll('[data-pipeline-row]')].map(el => el.getAttribute('data-pipeline-row'))).toEqual(['alpha:nightly-release']);

    // Filter: 全部 -> restores all 3 pipelines.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-filter="all"]')!.click();
    });
    expect(host.querySelectorAll('[data-pipeline-row]')).toHaveLength(3);
  });

  it('switches cleanly between list and detail in single-column mobile layout', async () => {
    await renderAutomation({ layout: 'compact' });

    const page = host.querySelector<HTMLElement>('[data-page="automation"]')!;
    expect(page.getAttribute('data-automation-layout')).toBe('single-column');
    expect(host.querySelector('[data-automation-list]')).not.toBeNull();
    expect(host.querySelector('[data-automation-detail]')).toBeNull();

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-pipeline-row="alpha:nightly-release"]')!.click();
    });
    expect(host.querySelector('[data-automation-list]')).toBeNull();
    expect(host.querySelector('[data-automation-detail="alpha:nightly-release"]')).not.toBeNull();

    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="返回列表"]')!.click();
    });
    expect(host.querySelector('[data-automation-list]')).not.toBeNull();
    expect(host.querySelector('[data-automation-detail]')).toBeNull();
  });

  it('displays multi-segment project IDs in uppercase while preserving underlying keys, sorting, filtering, and RPC payloads', async () => {
    const slashPipelines: PipelineSummary[] = [
      makePipeline({
        project: 'zeta',
        config: { id: 'lint', name: '代码检查', env: 'mac-mini' },
        lastRun: makeRun({ runId: 'run-z-1', project: 'zeta', pipelineId: 'lint', env: 'mac-mini', status: 'succeeded' }),
      }),
      makePipeline({
        project: 'acme/site',
        config: { id: 'deploy-site', name: '站点发布', env: 'mac-mini' },
        lastRun: makeRun({ runId: 'run-s-1', project: 'acme/site', pipelineId: 'deploy-site', env: 'mac-mini', status: 'failed' }),
      }),
      makePipeline({
        project: 'acme',
        activeRunId: 'run-a-1',
        config: { id: 'ci-core', name: '核心构建', env: 'mac-mini' },
        lastRun: makeRun({ runId: 'run-a-1', project: 'acme', pipelineId: 'ci-core', env: 'mac-mini', status: 'running' }),
      }),
    ];
    const { api, spies } = createMockApi();
    spies.runs.mockImplementation(async () => ({ runs: [], hasMore: false }));
    spies.toggle.mockImplementation(async params => ({
      pipeline: { ...slashPipelines.find(p => p.project === params.project && p.config.id === params.pipelineId)!, enabled: params.enabled },
    }));

    await renderAutomation({ layout: 'regular', pipelines: slashPipelines, api });

    const sections = [...host.querySelectorAll<HTMLElement>('[data-pipeline-project]')];
    // Underlying keys and localeCompare sort order stay intact.
    expect(sections.map(el => el.getAttribute('data-pipeline-project'))).toEqual(['acme', 'acme/site', 'zeta']);
    // Group titles and aria-labels display uppercase.
    expect(sections.map(el => el.querySelector('h2')?.textContent)).toEqual(['ACME', 'ACME/SITE', 'ZETA']);
    expect(sections.map(el => el.getAttribute('aria-label'))).toEqual(['ACME', 'ACME/SITE', 'ZETA']);

    // Filter to failed -> keeps acme/site group with uppercase heading.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-filter="failed"]')!.click();
    });
    expect([...host.querySelectorAll<HTMLElement>('[data-pipeline-project]')].map(el => ({
      key: el.getAttribute('data-pipeline-project'),
      heading: el.querySelector('h2')?.textContent,
    }))).toEqual([{ key: 'acme/site', heading: 'ACME/SITE' }]);

    // Select acme/site pipeline -> detail shows uppercase project ID + original pipeline ID, RPC receives original project key.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-pipeline-row="acme/site:deploy-site"]')!.click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-automation-detail="acme/site:deploy-site"]')).not.toBeNull();
    });
    expect(host.querySelector('[data-automation-detail-header] p')?.textContent).toBe('ACME/SITE / deploy-site');
    expect(spies.runs).toHaveBeenCalledWith(expect.objectContaining({ project: 'acme/site', pipelineId: 'deploy-site' }), expect.anything());

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="管线启停开关"]')!.click();
    });
    expect(spies.toggle).toHaveBeenCalledWith({
      project: 'acme/site',
      pipelineId: 'deploy-site',
      enabled: false,
    });
  });
});

describe('ST-4 & e2: pipeline controls, readonly config summary, offline disablement, review verdict, and paginated/streaming logs', () => {
  it('supports toggle/trigger/stop RPCs, readonly config without edit forms, offline disabling, review verdict, offset pagination, SSE streaming, copy and scroll-to-bottom', async () => {
    const { api, spies } = createMockApi();
    await renderAutomation({ layout: 'regular', api });

    // Initial selection is alpha:ci-build (running) -> shows 停止 button.
    await vi.waitFor(() => {
      expect(host.querySelector('[data-automation-detail="alpha:ci-build"]')).not.toBeNull();
    });

    // Readonly config summary has NO forms/inputs/selects/textareas.
    const summary = host.querySelector<HTMLElement>('[data-automation-config-summary]')!;
    expect(summary.textContent).toContain('pnpm build && pnpm test');
    expect(summary.querySelectorAll('form, input, textarea, select')).toHaveLength(0);

    // Stop active run calls pipeline.stop.
    const stopBtn = host.querySelector<HTMLButtonElement>('[data-action="stop-pipeline"]')!;
    await act(async () => { stopBtn.click(); });
    expect(spies.stop).toHaveBeenCalledWith({
      runId: 'run-alpha-live',
      project: 'alpha',
      pipelineId: 'ci-build',
    });

    // Expand running run and verify live SSE log chunk appending without duplicating loaded content.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-run-toggle="run-alpha-live"]')!.click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-pipeline-log-console]')?.textContent).toContain('step 1: building...');
    });

    await act(async () => {
      emit('pipeline-log-chunk', {
        project: 'alpha',
        pipelineId: 'ci-build',
        runId: 'run-alpha-live',
        stream: 'stdout',
        chunk: 'step 2: tests passed!\n',
        offset: 20,
        seq: 1,
      });
    });
    expect(host.querySelector('[data-pipeline-log-console]')?.textContent).toContain('step 2: tests passed!');

    // Copy log button copies combined loaded + streamed content.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="复制日志"]')!.click();
    });
    expect(copyTextMock).toHaveBeenCalledWith('step 1: building...\nstep 2: tests passed!\n');

    // Scroll to bottom button moves console scrollTop to scrollHeight.
    const consoleEl = host.querySelector<HTMLDivElement>('[data-pipeline-log-console]')!;
    Object.defineProperty(consoleEl, 'scrollHeight', { value: 480, configurable: true });
    consoleEl.scrollTop = 10;
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="跳转底部"]')!.click();
    });
    expect(consoleEl.scrollTop).toBe(480);

    // Select alpha:nightly-release -> toggle switch, trigger manually, inspect review verdict & offset pagination.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-pipeline-row="alpha:nightly-release"]')!.click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-automation-detail="alpha:nightly-release"]')).not.toBeNull();
    });

    // Toggle switch calls pipeline.toggle.
    const toggleSwitch = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="管线启停开关"]')!;
    await act(async () => { toggleSwitch.click(); });
    expect(spies.toggle).toHaveBeenCalledWith({
      project: 'alpha',
      pipelineId: 'nightly-release',
      enabled: false,
    });

    // Trigger manually calls pipeline.trigger.
    const triggerBtn = host.querySelector<HTMLButtonElement>('[data-action="trigger-pipeline"]')!;
    await act(async () => { triggerBtn.click(); });
    expect(spies.trigger).toHaveBeenCalledWith({
      project: 'alpha',
      pipelineId: 'nightly-release',
      reason: 'Web UI 手动触发',
    });

    // Expand blocked run to verify pre-execution review verdict and offset log pagination.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-run-toggle="run-alpha-fail"]')!.click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-pipeline-review]')?.textContent).toContain('检测到疑似密钥硬编码');
    });
    expect(host.querySelector('[data-pipeline-review]')?.textContent).toContain('src/config.ts:42');
    expect(host.querySelector('[data-pipeline-log-console]')?.textContent).toContain('line-1');

    // Load more logs by offset.
    const loadMoreBtn = host.querySelector<HTMLButtonElement>('[data-action="load-more-logs"]')!;
    expect(loadMoreBtn).not.toBeNull();
    await act(async () => { loadMoreBtn.click(); });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-pipeline-log-console]')?.textContent).toContain('line-2 (page 2)');
    });
    expect(spies.logs).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-alpha-fail', offset: 33 }));
    expect(host.querySelector('[data-action="load-more-logs"]')).toBeNull();

    // Select offline device pipeline (beta:arm-smoke) -> controls disabled, offline notice shown, no RPC sent.
    spies.toggle.mockClear();
    spies.trigger.mockClear();
    spies.logs.mockClear();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-pipeline-row="beta:arm-smoke"]')!.click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-automation-detail="beta:arm-smoke"]')).not.toBeNull();
    });

    expect(host.querySelector('[data-offline-notice]')?.textContent).toContain(DEVICE_OFFLINE_NOTICE);
    const offlineSwitch = host.querySelector<HTMLElement>('[role="switch"][aria-label="管线启停开关"]')!;
    const offlineTrigger = host.querySelector<HTMLButtonElement>('[data-action="trigger-pipeline"]')!;
    expect(offlineSwitch.getAttribute('aria-disabled') === 'true' || offlineSwitch.hasAttribute('disabled') || offlineSwitch.hasAttribute('data-disabled')).toBe(true);
    expect(offlineTrigger.disabled).toBe(true);
    await act(async () => {
      offlineSwitch.click();
      offlineTrigger.click();
    });
    expect(spies.toggle).not.toHaveBeenCalled();
    expect(spies.trigger).not.toHaveBeenCalled();
  });
});

describe('Semantic pipeline status icons, 11-state derivation, and skipped run presentation', () => {
  it('renders unified 24x24 strokeWidth=1.5 inline SVG icons for all 11 visual states with restrained active motion and reduced-motion CSS', () => {
    expect(PIPELINE_VISUAL_STATES).toEqual([
      'queued',
      'reviewing',
      'running',
      'succeeded',
      'failed',
      'blocked',
      'skipped',
      'cancelled',
      'disabled',
      'offline',
      'idle',
    ]);

    const expectedTone: Record<PipelineVisualState, string> = {
      queued: 'text-muted-foreground',
      reviewing: 'text-muted-foreground',
      running: 'text-muted-foreground',
      succeeded: 'text-success',
      failed: 'text-destructive',
      blocked: 'text-destructive',
      skipped: 'text-muted-foreground',
      cancelled: 'text-muted-foreground',
      disabled: 'text-faint-foreground',
      offline: 'text-faint-foreground',
      idle: 'text-faint-foreground',
    };
    const activeStates = new Set<PipelineVisualState>(['queued', 'reviewing', 'running']);
    const geometries = new Set<string>();

    for (const state of PIPELINE_VISUAL_STATES) {
      const html = renderToStaticMarkup(<PipelineStatusIcon state={state} tooltip={false} />);
      expect(html).toContain(`data-pipeline-status="${state}"`);
      expect(html).toContain(`aria-label="${pipelineStateLabel(state)}"`);
      expect(html).toContain(`data-status-icon="${state}"`);
      expect(html).toContain('viewBox="0 0 24 24"');
      expect(html).toContain('fill="none"');
      expect(html).toContain('stroke="currentColor"');
      expect(html).toContain('stroke-width="1.5"');
      expect(html.match(/stroke-width="/g)).toHaveLength(1);
      expect(html).not.toContain('fill="currentColor"');

      const classes = html.match(/<svg[^>]* class="([^"]*)"/)![1]!.split(' ');
      expect(classes).toEqual(expect.arrayContaining([
        'pipeline-status-svg',
        `pipeline-icon-${state}`,
        expectedTone[state],
      ]));
      if (activeStates.has(state)) {
        expect(classes).toEqual(expect.arrayContaining([
          'motion-reduce:animate-none',
          '[[data-motion=reduce]_&amp;]:animate-none',
        ]));
      }

      const innerMarkup = html.match(/<svg[^>]*>(.*)<\/svg>/)![1]!;
      geometries.add(innerMarkup);

      const labelHtml = renderToStaticMarkup(<PipelineStatusLabel state={state} />);
      expect(labelHtml).toContain(`data-pipeline-status-label="${state}"`);
      expect(labelHtml).toContain(pipelineStateLabel(state));
      expect(labelHtml).not.toContain('data-status-dot');
    }

    // Every one of the 11 states has a distinct icon geometry.
    expect(geometries.size).toBe(11);

    // Verify reduced-motion-safe CSS keyframes and overrides in globals.css.
    const css = readFileSync(resolve(import.meta.dirname, '../src/renderer/globals.css'), 'utf8');
    for (const keyframe of [
      'pipeline-queued-orbit',
      'pipeline-reviewing-scan',
      'pipeline-running-orbit',
      'pipeline-running-pulse',
    ]) {
      expect(css).toContain(`@keyframes ${keyframe}`);
    }
    expect(css).toContain('@media (prefers-reduced-motion: no-preference)');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('.pipeline-status-svg');
    expect(css).toContain('html[data-motion="reduce"] .pipeline-status-svg');
  });

  it('derives all 11 PipelineVisualState values accurately and prevents skipped runs from triggering running/failed filters or nav dots', () => {
    const base = (overrides: Partial<PipelineSummary> = {}) => makePipeline({
      project: 'core',
      config: { id: 'job', name: 'Job', env: 'mac-mini' },
      ...overrides,
    });
    const run = (status: PipelineRunSummary['status'], runId = 'r-1') => makeRun({
      runId,
      project: 'core',
      pipelineId: 'job',
      env: 'mac-mini',
      status,
    });

    expect(pipelineVisualState(base({ lastRun: run('succeeded') }), true)).toBe('offline');
    expect(pipelineVisualState(base({ activeRunId: 'r-1', lastRun: run('queued', 'r-1') }), false)).toBe('queued');
    expect(pipelineVisualState(base({ activeRunId: 'r-1', lastRun: run('reviewing', 'r-1') }), false)).toBe('reviewing');
    expect(pipelineVisualState(base({ activeRunId: 'r-1', lastRun: run('running', 'r-1') }), false)).toBe('running');
    expect(pipelineVisualState(base({ activeRunId: 'r-new', lastRun: run('succeeded', 'r-old') }), false)).toBe('running');
    expect(pipelineVisualState(base({ enabled: false, lastRun: run('failed') }), false)).toBe('disabled');
    expect(pipelineVisualState(base({ lastRun: run('succeeded') }), false)).toBe('succeeded');
    expect(pipelineVisualState(base({ lastRun: run('failed') }), false)).toBe('failed');
    expect(pipelineVisualState(base({ lastRun: run('blocked') }), false)).toBe('blocked');
    expect(pipelineVisualState(base({ lastRun: run('skipped') }), false)).toBe('skipped');
    expect(pipelineVisualState(base({ lastRun: run('cancelled') }), false)).toBe('cancelled');
    expect(pipelineVisualState(base(), false)).toBe('idle');

    // Skipped pipelines must not trip the primary nav badge or running/failed counters.
    const skippedOnly = [
      base({ config: { id: 'skip-a', name: 'Skip A', env: 'mac-mini' }, lastRun: run('skipped', 'r-skip-1') }),
      base({ config: { id: 'cancel-b', name: 'Cancel B', env: 'mac-mini' }, lastRun: run('cancelled', 'r-cancel-1') }),
      base({ config: { id: 'idle-c', name: 'Idle C', env: 'mac-mini' } }),
    ];
    expect(automationNavStatus(skippedOnly)).toEqual({ runningCount: 0, failedCount: 0, dot: null });
  });

  it('replaces status dots across list, detail header, and history, hides red exit 78 badge on skipped runs, and renders each skipped run individually', async () => {
    const skippedRunLatest = makeRun({
      runId: 'run-skip-3',
      project: 'core',
      pipelineId: 'watch-deploy',
      env: 'mac-mini',
      status: 'skipped',
      exitCode: PIPELINE_SKIP_EXIT_CODE,
      triggerReason: '仅文档变更，跳过构建',
      createdAt: '2026-12-30T12:00:00.000Z',
    });
    const skippedRunMid = makeRun({
      runId: 'run-skip-2',
      project: 'core',
      pipelineId: 'watch-deploy',
      env: 'mac-mini',
      status: 'skipped',
      exitCode: PIPELINE_SKIP_EXIT_CODE,
      triggerReason: '命中跳过条件（无源码变更）',
      createdAt: '2026-12-30T11:00:00.000Z',
    });
    const skippedRunOld = makeRun({
      runId: 'run-skip-1',
      project: 'core',
      pipelineId: 'watch-deploy',
      env: 'mac-mini',
      status: 'skipped',
      exitCode: PIPELINE_SKIP_EXIT_CODE,
      triggerReason: '定时空跑跳过',
      createdAt: '2026-12-30T10:00:00.000Z',
    });
    const failedRun = makeRun({
      runId: 'run-fail-0',
      project: 'core',
      pipelineId: 'watch-deploy',
      env: 'mac-mini',
      status: 'failed',
      exitCode: 2,
      triggerReason: '单元测试失败',
      createdAt: '2026-12-30T09:00:00.000Z',
    });

    const pipelines: PipelineSummary[] = [
      makePipeline({
        project: 'core',
        config: { id: 'watch-deploy', name: '条件触发部署', env: 'mac-mini' },
        lastRun: skippedRunLatest,
      }),
      makePipeline({
        project: 'core',
        activeRunId: 'run-q-1',
        config: { id: 'queued-job', name: '排队构建', env: 'mac-mini' },
        lastRun: makeRun({
          runId: 'run-q-1',
          project: 'core',
          pipelineId: 'queued-job',
          env: 'mac-mini',
          status: 'queued',
          exitCode: undefined,
        }),
      }),
      makePipeline({
        project: 'core',
        activeRunId: 'run-rev-1',
        config: { id: 'review-job', name: '安全审查中', env: 'mac-mini' },
        lastRun: makeRun({
          runId: 'run-rev-1',
          project: 'core',
          pipelineId: 'review-job',
          env: 'mac-mini',
          status: 'reviewing',
          exitCode: undefined,
        }),
      }),
    ];

    const { api, spies } = createMockApi();
    spies.runs.mockImplementation(async params => {
      if (params?.pipelineId === 'watch-deploy') {
        return { runs: [skippedRunLatest, skippedRunMid, skippedRunOld, failedRun], hasMore: false };
      }
      return { runs: [], hasMore: false };
    });

    await renderAutomation({ layout: 'regular', pipelines, api });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-pipeline-row="core:watch-deploy"]')!.click();
    });

    await vi.waitFor(() => {
      expect(host.querySelector('[data-automation-detail="core:watch-deploy"]')).not.toBeNull();
      expect(host.querySelectorAll('[data-run-item]')).toHaveLength(4);
    });

    // No solid StatusDot / StatusDotSlot elements remain in AutomationPage or PipelineDetail.
    expect(host.querySelector('[data-status-dot]')).toBeNull();
    expect(host.querySelector('[data-status-dot-slot]')).toBeNull();

    // List rows and detail header show exact derived states (queued, reviewing, skipped).
    expect(host.querySelector('[data-pipeline-row="core:watch-deploy"] [data-pipeline-status]')?.getAttribute('data-pipeline-status')).toBe('skipped');
    expect(host.querySelector('[data-pipeline-row="core:queued-job"] [data-pipeline-status]')?.getAttribute('data-pipeline-status')).toBe('queued');
    expect(host.querySelector('[data-pipeline-row="core:review-job"] [data-pipeline-status]')?.getAttribute('data-pipeline-status')).toBe('reviewing');
    expect(host.querySelector('[data-automation-detail-header] [data-pipeline-status]')?.getAttribute('data-pipeline-status')).toBe('skipped');

    // Filter counts: running = 2 (queued + reviewing), failed = 0 (skipped is NOT failed).
    expect(host.querySelector('[data-filter="all"]')?.textContent).toContain('3');
    expect(host.querySelector('[data-filter="running"]')?.textContent).toContain('2');
    expect(host.querySelector('[data-filter="failed"]')?.textContent).toContain('0');

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-filter="failed"]')!.click();
    });
    expect(host.querySelectorAll('[data-pipeline-row]')).toHaveLength(0);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-filter="all"]')!.click();
    });

    // Every consecutive skipped run renders as its own independent row (not collapsed).
    const skippedItems = [...host.querySelectorAll<HTMLLIElement>('[data-run-item][data-run-status="skipped"]')];
    expect(skippedItems.map(el => el.getAttribute('data-run-item'))).toEqual([
      'run-skip-3',
      'run-skip-2',
      'run-skip-1',
    ]);
    for (const item of skippedItems) {
      expect(item.querySelector('[data-status-icon="skipped"]')).not.toBeNull();
      expect(item.textContent).toContain('已跳过');
      // Skipped runs with exit code 78 must NOT render a red exit 78 error badge.
      expect(item.textContent).not.toContain('exit 78');
    }

    // Non-skipped failed run still displays its non-zero exit code badge.
    const failedItem = host.querySelector<HTMLLIElement>('[data-run-item="run-fail-0"]')!;
    expect(failedItem.querySelector('[data-status-icon="failed"]')).not.toBeNull();
    expect(failedItem.textContent).toContain('exit 2');
  });
});

describe('ST-7: PipelineDetail readonly checkout config and extended run summary fields', () => {
  it('renders readonly checkout mode and phase/worktreeId/checkoutBranch/checkoutRef/checkoutSha/commandStatus/cleanupError without edit controls', async () => {
    const shaFull = 'abcdef1234567890abcdef1234567890abcdef12';
    const activeRun = makeRun({
      runId: 'run-co-active',
      project: 'demo',
      pipelineId: 'isolated-ci',
      env: 'mac-mini',
      status: 'queued',
      phase: 'waiting_worktree',
      worktreeId: 'wt88aa11',
      checkoutBranch: 'wrenyard/pipeline/run-co-active',
      checkoutRef: 'main',
      checkoutSha: shaFull,
      finishedAt: undefined,
      durationMs: undefined,
      exitCode: undefined,
    });
    const completedWithCleanupErr = makeRun({
      runId: 'run-co-warn',
      project: 'demo',
      pipelineId: 'isolated-ci',
      env: 'mac-mini',
      status: 'succeeded',
      worktreeId: 'wt99bb22',
      checkoutBranch: 'wrenyard/pipeline/run-co-warn',
      checkoutRef: 'main',
      checkoutSha: shaFull,
      commandStatus: 'succeeded',
      cleanupError: 'Managed temp path cleanup failed; slot quarantined.',
      exitCode: 0,
    });

    const pipelines: PipelineSummary[] = [
      makePipeline({
        project: 'demo',
        activeRunId: 'run-co-active',
        config: {
          id: 'isolated-ci',
          name: 'Isolated CI',
          env: 'mac-mini',
          checkout: { ref: 'main' },
          command: 'pnpm test',
        },
        lastRun: activeRun,
      }),
      makePipeline({
        project: 'demo',
        config: {
          id: 'branch-ci',
          name: 'Branch CI',
          env: 'mac-mini',
          checkout: { branch: 'release/v1' },
          command: 'pnpm verify',
        },
      }),
    ];

    const { api, spies } = createMockApi();
    spies.runs.mockImplementation(async params => {
      if (params?.pipelineId === 'isolated-ci') {
        return { runs: [activeRun, completedWithCleanupErr], hasMore: false };
      }
      return { runs: [], hasMore: false };
    });

    await renderAutomation({ layout: 'regular', pipelines, api });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-pipeline-row="demo:isolated-ci"]')!.click();
    });

    await vi.waitFor(() => {
      expect(host.querySelector('[data-automation-detail="demo:isolated-ci"]')).not.toBeNull();
      expect(host.querySelectorAll('[data-run-item]')).toHaveLength(2);
    });

    // Readonly config summary displays checkout mode and contains zero editable inputs.
    const configSummary = host.querySelector<HTMLElement>('[data-automation-config-summary]')!;
    expect(configSummary.querySelector('[data-pipeline-checkout-config]')?.textContent).toContain('ref main');
    expect(configSummary.querySelectorAll('form, input, textarea, select')).toHaveLength(0);

    // Active run row displays phase, worktreeId, checkoutBranch, checkoutRef, checkoutSha.
    const activeRow = host.querySelector<HTMLLIElement>('[data-run-item="run-co-active"]')!;
    expect(activeRow.querySelector('[data-run-phase="waiting_worktree"]')?.textContent).toContain('等待工作区');
    expect(activeRow.querySelector('[data-run-worktree-id="wt88aa11"]')?.textContent).toContain('wt:wt88aa11');
    expect(activeRow.querySelector('[data-run-checkout-branch="wrenyard/pipeline/run-co-active"]')).not.toBeNull();
    expect(activeRow.querySelector('[data-run-checkout-ref="main"]')?.textContent).toContain('ref:main');
    expect(activeRow.querySelector('[data-run-checkout-sha]')?.textContent).toContain('@abcdef1');

    // Verify preparing and releasing phases format cleanly per §1.2 enum.
    expect(formatRunPhase('project_queue')).toBe('项目队列等待');
    expect(formatRunPhase('waiting_worktree')).toBe('等待工作区');
    expect(formatRunPhase('preparing')).toBe('准备工作区');
    expect(formatRunPhase('releasing')).toBe('释放工作区');

    // Completed run with cleanupError displays commandStatus and cleanupError separately.
    const warnRow = host.querySelector<HTMLLIElement>('[data-run-item="run-co-warn"]')!;
    expect(warnRow.querySelector('[data-run-command-status="succeeded"]')?.textContent).toContain('命令成功');
    expect(warnRow.querySelector('[data-run-cleanup-error]')?.textContent).toContain('清理异常');

    // Expanding shows full readonly checkout metadata and separate cleanupError alert.
    await act(async () => {
      warnRow.querySelector<HTMLButtonElement>('[data-run-toggle="run-co-warn"]')!.click();
    });
    const detail = host.querySelector<HTMLElement>('[data-pipeline-run-detail="run-co-warn"]')!;
    expect(detail.querySelector('[data-pipeline-run-checkout]')?.textContent).toContain('wt99bb22');
    expect(detail.querySelector('[data-pipeline-run-checkout]')?.textContent).toContain('命令成功');
    expect(detail.querySelector('[data-pipeline-cleanup-error]')?.textContent).toContain('slot quarantined');

    // Switching to branch checkout pipeline displays branch mode.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-pipeline-row="demo:branch-ci"]')!.click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-automation-detail="demo:branch-ci"]')).not.toBeNull();
    });
    expect(host.querySelector('[data-pipeline-checkout-config]')?.textContent).toContain('分支 release/v1');
  });
});
