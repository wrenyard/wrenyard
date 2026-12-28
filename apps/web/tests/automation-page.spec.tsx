// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://127.0.0.1:1/automation"}
// Spec tests ST-1, ST-3, ST-4 + E2E acceptance e1 & e2 for the Automation monitoring page.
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
import { isShellPage, SHELL_PAGES } from '../src/shell-contract';
import { WORKSPACE_METHODS, type WorkspaceBridge } from '../src/workspace-bridge';
import { PRIMARY_NAV } from '../src/renderer/app/nav';
import { MobileTabBar } from '../src/renderer/app/mobile/MobileTabBar';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { DEVICE_OFFLINE_NOTICE, type Devices } from '../src/renderer/lib/offline-owner';
import { emit } from '../src/renderer/lib/window-events';
import { AutomationPage, automationNavStatus } from '../src/renderer/pages/automation';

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

    // Four elements per row: status dot, name, trigger short label, owning device badge.
    const ciRow = host.querySelector<HTMLButtonElement>('[data-pipeline-row="alpha:ci-build"]')!;
    expect(ciRow.querySelector('[data-pipeline-status]')?.getAttribute('data-pipeline-status')).toBe('running');
    expect(ciRow.textContent).toContain('CI 构建与测试');
    expect(ciRow.querySelector('[data-pipeline-trigger]')?.textContent).toBe('分支 · main');
    expect(ciRow.querySelector('[data-pipeline-env="mac-mini"]')?.textContent).toContain('mac-mini');

    // Offline device row is greyed out and clearly marked offline.
    const offlineRow = host.querySelector<HTMLButtonElement>('[data-pipeline-row="beta:arm-smoke"]')!;
    expect(offlineRow.getAttribute('data-device-offline')).toBe('true');
    expect(offlineRow.querySelector('[data-pipeline-status]')?.getAttribute('data-pipeline-status')).toBe('offline');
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
