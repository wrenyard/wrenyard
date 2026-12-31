import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Laptop,
  Loader2,
  Play,
  RefreshCw,
  ShieldCheck,
  Square,
  WifiOff,
} from 'lucide-react';
import { cn } from 'cn';
import type { PipelineListResult, PipelineRunSummary, PipelineSummary } from '@wrenyard/protocol/pipeline';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { CopyButton } from '@/renderer/components/copy-button';
import { Badge } from '@/renderer/components/ui/badge';
import { Button } from '@/renderer/components/ui/button';
import { Switch } from '@/renderer/components/ui/switch';
import { useNow, useNowMinute } from '@/renderer/hooks/use-now';
import { shell } from '@/renderer/lib/desktop';
import {
  elapsedBetween,
  formatDateTime,
  formatElapsedMs,
  formatRelativeUpdated,
  formatSnapshotStamp,
} from '@/renderer/lib/format';
import { DEVICE_OFFLINE_NOTICE, requestFailure } from '@/renderer/lib/offline-owner';
import { PipelineLogViewer } from './PipelineLogViewer';
import { PipelineStatusIcon, PipelineStatusLabel } from './PipelineStatusIcon';
import {
  formatCheckoutConfig,
  formatCommandStatus,
  formatNotifyPolicy,
  formatProjectLabel,
  formatReviewKinds,
  formatReviewStatus,
  formatRunPhase,
  formatRunStatus,
  formatShaRange,
  formatTriggerDetail,
  formatTriggerSource,
  isPipelineRunning,
  isRunActive,
  pipelineItemKey,
  pipelineStateLabel,
  pipelineVisualState,
} from './model';
import { pipelineListKey, pipelineRunsKey, pipelineRunsQuery } from './queries';

export interface PipelineDetailProps {
  pipeline: PipelineSummary;
  generation: number;
  offline: boolean;
  api?: WorkspaceBridge;
  showBack?: boolean;
  onBack?: () => void;
}

function ActiveRunDuration({ start }: { start: string }) {
  const now = useNow();
  return (
    <span className="font-mono text-xs tabular-nums text-muted-foreground">
      {formatElapsedMs(elapsedBetween(start, undefined, now))}
    </span>
  );
}

function RunDuration({ run }: { run: PipelineRunSummary }) {
  const active = isRunActive(run.status);
  if (run.durationMs !== undefined && !active) {
    return <span className="font-mono text-xs tabular-nums text-muted-foreground">{formatElapsedMs(run.durationMs)}</span>;
  }
  const start = run.startedAt ?? run.createdAt;
  if (active) {
    return <ActiveRunDuration start={start} />;
  }
  return (
    <span className="font-mono text-xs tabular-nums text-muted-foreground">
      {formatElapsedMs(elapsedBetween(start, run.finishedAt, Date.now()))}
    </span>
  );
}

export function PipelineDetail({
  pipeline,
  generation,
  offline,
  api = shell,
  showBack = false,
  onBack,
}: PipelineDetailProps) {
  const queryClient = useQueryClient();
  const key = pipelineItemKey(pipeline.project, pipeline.config.id);
  const [expandedRunIds, setExpandedRunIds] = useState<ReadonlySet<string>>(() => new Set());
  const [olderRuns, setOlderRuns] = useState<PipelineRunSummary[]>([]);
  const [olderHasMore, setOlderHasMore] = useState<boolean | undefined>(undefined);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Reset per-pipeline transient expansion and pagination state when switching pipelines.
  useEffect(() => {
    setExpandedRunIds(new Set());
    setOlderRuns([]);
    setOlderHasMore(undefined);
    setActionError(null);
  }, [key]);

  const runsQuery = useQuery({
    ...pipelineRunsQuery(api.pipeline, generation, pipeline.project, pipeline.config.id, 30),
    enabled: !offline,
  });

  const runs = useMemo(() => {
    const merged = new Map<string, PipelineRunSummary>();
    for (const run of runsQuery.data?.runs ?? []) merged.set(run.runId, run);
    for (const run of olderRuns) {
      if (!merged.has(run.runId)) merged.set(run.runId, run);
    }
    if (merged.size === 0 && pipeline.lastRun) {
      merged.set(pipeline.lastRun.runId, pipeline.lastRun);
    }
    return [...merged.values()].sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.runId.localeCompare(b.runId),
    );
  }, [runsQuery.data?.runs, olderRuns, pipeline.lastRun]);

  const hasMoreRuns = olderHasMore ?? runsQuery.data?.hasMore ?? false;
  const activeRun = runs.find(run => isRunActive(run.status));
  const activeRunId = pipeline.activeRunId ?? activeRun?.runId;
  const running = isPipelineRunning(pipeline) || Boolean(activeRun);
  const visualState = pipelineVisualState(pipeline, offline);

  const toggleMutation = useMutation({
    mutationFn: (enabled: boolean) => api.pipeline.toggle({
      project: pipeline.project,
      pipelineId: pipeline.config.id,
      enabled,
    }),
    onMutate: () => setActionError(null),
    onSuccess: ({ pipeline: updated }) => {
      queryClient.setQueryData<PipelineListResult>(pipelineListKey(generation), current => {
        if (!current) return current;
        return {
          pipelines: current.pipelines.map(item =>
            item.project === updated.project && item.config.id === updated.config.id ? updated : item,
          ),
        };
      });
      void queryClient.invalidateQueries({ queryKey: pipelineListKey(generation) });
    },
    onError: error => setActionError(requestFailure(error, '切换管线状态失败：')),
  });

  const triggerMutation = useMutation({
    mutationFn: () => api.pipeline.trigger({
      project: pipeline.project,
      pipelineId: pipeline.config.id,
      reason: 'Web UI 手动触发',
    }),
    onMutate: () => setActionError(null),
    onSuccess: ({ run }) => {
      setExpandedRunIds(prev => new Set(prev).add(run.runId));
      void queryClient.invalidateQueries({ queryKey: pipelineListKey(generation) });
      void queryClient.invalidateQueries({
        queryKey: pipelineRunsKey(generation, pipeline.project, pipeline.config.id),
      });
    },
    onError: error => setActionError(requestFailure(error, '触发管线失败：')),
  });

  const stopMutation = useMutation({
    mutationFn: (runId: string) => api.pipeline.stop({
      runId,
      project: pipeline.project,
      pipelineId: pipeline.config.id,
    }),
    onMutate: () => setActionError(null),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: pipelineListKey(generation) });
      void queryClient.invalidateQueries({
        queryKey: pipelineRunsKey(generation, pipeline.project, pipeline.config.id),
      });
    },
    onError: error => setActionError(requestFailure(error, '停止管线失败：')),
  });

  const toggleExpandRun = (runId: string) => {
    setExpandedRunIds(prev => {
      const next = new Set(prev);
      if (next.has(runId)) next.delete(runId);
      else next.add(runId);
      return next;
    });
  };

  const loadOlderRuns = async () => {
    if (offline || loadingOlder || runs.length === 0) return;
    const oldest = runs[runs.length - 1]!;
    setLoadingOlder(true);
    try {
      const page = await api.pipeline.runs({
        project: pipeline.project,
        pipelineId: pipeline.config.id,
        limit: 30,
        before: oldest.createdAt,
      });
      setOlderRuns(prev => [...prev, ...page.runs]);
      setOlderHasMore(page.hasMore);
    } catch (error) {
      setActionError(requestFailure(error, '加载更多运行记录失败：'));
    } finally {
      setLoadingOlder(false);
    }
  };

  const now = useNowMinute();

  return (
    <div data-automation-detail={key} className="flex h-full min-h-0 flex-col bg-surface-canvas">
      {/* Top Action Bar */}
      <header
        data-automation-detail-header=""
        className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border px-4 py-3"
      >
        {showBack && onBack && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="返回列表"
            title="返回列表"
            onClick={onBack}
          >
            <ChevronLeft />
          </Button>
        )}

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <PipelineStatusIcon
              state={visualState}
              label={pipelineStateLabel(visualState)}
              size={18}
              className="size-5"
            />
            <h2 className="truncate text-base font-semibold text-foreground" title={pipeline.config.name}>
              {pipeline.config.name}
            </h2>
            <Badge
              variant="outline"
              data-pipeline-device-badge={pipeline.config.env}
              data-device-offline={offline ? 'true' : undefined}
              className={cn(
                'gap-1 font-normal',
                offline && 'border-border/60 bg-muted/60 text-muted-foreground opacity-75',
              )}
            >
              {offline ? <WifiOff className="size-3" aria-hidden="true" /> : <Laptop className="size-3" aria-hidden="true" />}
              <span>{pipeline.config.env}{offline ? ' · 离线' : ''}</span>
            </Badge>
            {pipeline.pendingCoalesce && (
              <Badge variant="secondary" className="text-[11px]">
                待合并补跑
              </Badge>
            )}
          </div>
          <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
            {formatProjectLabel(pipeline.project)} / {pipeline.config.id}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-3">
          <div className="flex items-center gap-2">
            <Switch
              size="sm"
              aria-label="管线启停开关"
              checked={pipeline.enabled}
              disabled={offline || toggleMutation.isPending}
              onCheckedChange={checked => toggleMutation.mutate(Boolean(checked))}
            />
            <span className="text-xs text-muted-foreground">
              {pipeline.enabled ? '已启用' : '已停用'}
            </span>
          </div>

          {running && activeRunId ? (
            <Button
              type="button"
              size="sm"
              variant="destructive"
              data-action="stop-pipeline"
              disabled={offline || stopMutation.isPending}
              onClick={() => stopMutation.mutate(activeRunId)}
            >
              {stopMutation.isPending ? <Loader2 className="animate-spin" /> : <Square className="size-3.5" />}
              <span>停止</span>
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              data-action="trigger-pipeline"
              disabled={offline || triggerMutation.isPending}
              onClick={() => triggerMutation.mutate()}
            >
              {triggerMutation.isPending ? <Loader2 className="animate-spin" /> : <Play className="size-3.5" />}
              <span>立即运行</span>
            </Button>
          )}
        </div>
      </header>

      <div data-page-scroller="" className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto flex max-w-4xl flex-col gap-5 p-4">
          {offline && (
            <div
              role="status"
              data-offline-notice=""
              className="flex items-center gap-2 rounded-lg border border-border bg-surface-container-low px-3.5 py-2.5 text-xs text-muted-foreground"
            >
              <WifiOff className="size-4 shrink-0" aria-hidden="true" />
              <span>{DEVICE_OFFLINE_NOTICE}</span>
            </div>
          )}

          {actionError && (
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
            >
              {actionError}
            </div>
          )}

          {/* Readonly Config Summary */}
          <section aria-label="只读配置摘要" data-automation-config-summary="" className="rounded-lg border border-border bg-surface-shell/60">
            <div className="flex items-center justify-between border-b border-border/70 px-3.5 py-2">
              <h3 className="text-xs font-medium text-muted-foreground">配置摘要（只读 · 来源 .wyproj）</h3>
              {pipeline.nextRunAt && (
                <span className="text-[11px] text-muted-foreground" title={formatDateTime(pipeline.nextRunAt)}>
                  下次计划：{formatSnapshotStamp(pipeline.nextRunAt)}
                </span>
              )}
            </div>
            <dl className="grid grid-cols-1 gap-x-6 gap-y-3 p-3.5 text-xs sm:grid-cols-2">
              <div>
                <dt className="text-muted-foreground">触发条件</dt>
                <dd className="mt-1 font-medium text-foreground">{formatTriggerDetail(pipeline.config.trigger)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">归属设备</dt>
                <dd className="mt-1 font-medium text-foreground">
                  {pipeline.config.env}
                  <span className="ml-1.5 text-muted-foreground">
                    {offline ? '（离线）' : pipeline.local ? '（本机）' : '（远端）'}
                  </span>
                </dd>
              </div>
              <div className="sm:col-span-2">
                <dt className="text-muted-foreground">执行命令</dt>
                <dd className="mt-1 flex items-center gap-1.5 rounded-md border border-border/70 bg-surface-canvas px-2.5 py-1.5">
                  <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">
                    {pipeline.config.command}
                  </code>
                  <CopyButton text={pipeline.config.command} size="icon-xs" label="复制命令" />
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">前置审查</dt>
                <dd className="mt-1 text-foreground">{formatReviewKinds(pipeline.config.review)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">运行模式与通知</dt>
                <dd className="mt-1 text-foreground">
                  {pipeline.config.detached ? '独立后台进程 (detached)' : '跟随 Daemon'} · {formatNotifyPolicy(pipeline.config.notify)}
                </dd>
              </div>
              <div data-pipeline-checkout-config="">
                <dt className="text-muted-foreground">工作区签出</dt>
                <dd className="mt-1 text-foreground">{formatCheckoutConfig(pipeline.config.checkout)}</dd>
              </div>
              {pipeline.lastSha && (
                <div>
                  <dt className="text-muted-foreground">最近监听提交</dt>
                  <dd className="mt-1 font-mono text-foreground">{pipeline.lastSha.slice(0, 12)}</dd>
                </div>
              )}
            </dl>
          </section>

          {/* 7-Day Run History */}
          <section aria-label="最近 7 天运行记录" data-automation-runs="" className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-foreground">
                最近 7 天运行记录
                {runs.length > 0 && <span className="ml-1.5 font-normal text-muted-foreground">({runs.length})</span>}
              </h3>
              {!offline && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-label="刷新运行记录"
                  disabled={runsQuery.isFetching}
                  onClick={() => void runsQuery.refetch()}
                >
                  <RefreshCw className={cn('size-3.5', runsQuery.isFetching && 'animate-spin')} />
                  <span>刷新</span>
                </Button>
              )}
            </div>

            {runsQuery.isError && !offline ? (
              <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 px-3.5 py-3 text-xs text-destructive">
                {requestFailure(runsQuery.error, '读取运行历史失败：')}
              </div>
            ) : runsQuery.isPending && !offline && runs.length === 0 ? (
              <p role="status" className="rounded-lg border border-border px-4 py-8 text-center text-xs text-muted-foreground">
                正在读取最近 7 天运行记录…
              </p>
            ) : runs.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-xs text-muted-foreground">
                最近 7 天暂无运行记录
              </p>
            ) : (
              <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface-canvas">
                {runs.map(run => {
                  const expanded = expandedRunIds.has(run.runId);
                  const status = formatRunStatus(run.status);
                  const shaRange = formatShaRange(run);
                  const reviewStatus = run.review ? formatReviewStatus(run.review.status) : undefined;
                  const phaseLabel = formatRunPhase(run.phase);
                  const commandStatusLabel = formatCommandStatus(run.commandStatus);
                  return (
                    <li key={run.runId} data-run-item={run.runId} data-run-status={run.status}>
                      <button
                        type="button"
                        aria-expanded={expanded}
                        data-run-toggle={run.runId}
                        onClick={() => toggleExpandRun(run.runId)}
                        className="flex w-full min-w-0 items-center gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-surface-container-low"
                      >
                        {expanded
                          ? <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                          : <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />}

                        <PipelineStatusLabel state={run.status} label={status.label} className="w-20 shrink-0" />

                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-xs font-medium text-foreground" title={run.triggerReason}>
                              {run.triggerReason || formatTriggerSource(run.triggerSource)}
                            </span>
                            <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-normal">
                              {formatTriggerSource(run.triggerSource)}
                            </Badge>
                            {phaseLabel && (
                              <Badge
                                variant="outline"
                                data-run-phase={run.phase}
                                className="px-1.5 py-0 text-[10px] font-normal text-muted-foreground"
                              >
                                {phaseLabel}
                              </Badge>
                            )}
                            {shaRange && (
                              <code className="font-mono text-[11px] text-muted-foreground">{shaRange}</code>
                            )}
                            {run.worktreeId && (
                              <Badge
                                variant="outline"
                                data-run-worktree-id={run.worktreeId}
                                className="px-1.5 py-0 font-mono text-[10px] font-normal text-muted-foreground"
                              >
                                wt:{run.worktreeId}
                              </Badge>
                            )}
                            {run.checkoutBranch && (
                              <code
                                data-run-checkout-branch={run.checkoutBranch}
                                className="font-mono text-[11px] text-muted-foreground"
                              >
                                {run.checkoutBranch}
                              </code>
                            )}
                            {run.checkoutRef && (
                              <code
                                data-run-checkout-ref={run.checkoutRef}
                                className="font-mono text-[11px] text-muted-foreground"
                              >
                                ref:{run.checkoutRef}
                              </code>
                            )}
                            {run.checkoutSha && (
                              <code
                                data-run-checkout-sha={run.checkoutSha}
                                className="font-mono text-[11px] text-muted-foreground"
                              >
                                @{run.checkoutSha.slice(0, 7)}
                              </code>
                            )}
                            {reviewStatus && (
                              <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                                <ShieldCheck className="size-3" aria-hidden="true" />
                                {reviewStatus.label}
                              </span>
                            )}
                            {commandStatusLabel && (
                              <Badge
                                variant="outline"
                                data-run-command-status={run.commandStatus}
                                className="px-1.5 py-0 text-[10px] font-normal text-muted-foreground"
                              >
                                {commandStatusLabel}
                              </Badge>
                            )}
                            {run.cleanupError && (
                              <Badge
                                variant="outline"
                                data-run-cleanup-error=""
                                title={run.cleanupError}
                                className="border-amber-500/40 bg-amber-500/10 px-1.5 py-0 text-[10px] font-normal text-amber-600 dark:text-amber-400"
                              >
                                清理异常
                              </Badge>
                            )}
                            {run.status !== 'skipped' && run.exitCode !== undefined && run.exitCode !== null && run.exitCode !== 0 && (
                              <Badge variant="outline" className="border-destructive/30 px-1.5 py-0 font-mono text-[10px] text-destructive">
                                exit {run.exitCode}
                              </Badge>
                            )}
                            {run.signal && (
                              <Badge variant="outline" className="px-1.5 py-0 font-mono text-[10px] text-muted-foreground">
                                {run.signal}
                              </Badge>
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-3 text-right">
                          <RunDuration run={run} />
                          <span
                            className="hidden text-xs tabular-nums text-muted-foreground sm:inline"
                            title={formatDateTime(run.createdAt)}
                          >
                            {formatSnapshotStamp(run.createdAt)}
                          </span>
                          <span
                            className="text-xs tabular-nums text-muted-foreground sm:hidden"
                            title={formatDateTime(run.createdAt)}
                          >
                            {formatRelativeUpdated(run.createdAt, now)}
                          </span>
                        </div>
                      </button>

                      {expanded && (
                        <PipelineLogViewer run={run} api={api} offline={offline} />
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {hasMoreRuns && !offline && (
              <div className="flex justify-center pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={loadingOlder}
                  onClick={() => void loadOlderRuns()}
                >
                  {loadingOlder && <Loader2 className="animate-spin" />}
                  <span>{loadingOlder ? '加载中…' : '加载更多运行记录'}</span>
                </Button>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
