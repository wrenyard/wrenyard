import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Laptop, RefreshCw, WifiOff, Workflow } from 'lucide-react';
import { cn } from 'cn';
import type { PipelineSummary } from '@wrenyard/protocol/pipeline';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { PageHeader, PageTitle } from '@/renderer/components/page';
import { StatusDot } from '@/renderer/components/status-label';
import { Badge } from '@/renderer/components/ui/badge';
import { Button } from '@/renderer/components/ui/button';
import { shell } from '@/renderer/lib/desktop';
import { useShellLayout } from '@/renderer/lib/layout';
import { NO_DEVICES, type Devices } from '@/renderer/lib/offline-owner';
import { useDevices } from '@/renderer/lib/queries';
import { PipelineDetail } from './PipelineDetail';
import {
  formatProjectLabel,
  formatTriggerShort,
  groupPipelinesByProject,
  isPipelineDeviceOffline,
  isPipelineFailed,
  isPipelineRunning,
  pipelineItemKey,
  pipelineStateLabel,
  pipelineStateTone,
  pipelineVisualState,
  type PipelineFilter,
} from './model';

const NARROW_BREAKPOINT = 760;

const FILTERS: ReadonlyArray<{ id: PipelineFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'running', label: '运行中' },
  { id: 'failed', label: '失败' },
];

export interface AutomationPageProps {
  generation: number;
  pipelines?: readonly PipelineSummary[];
  loading?: boolean;
  fetching?: boolean;
  error?: Error | null;
  onRetry?: () => void;
  devices?: Devices;
  api?: WorkspaceBridge;
  /** Controlled selection key (`project:pipelineId`) for mobile shell coordination. */
  selectedKey?: string;
  onSelectKey?: (key: string | undefined) => void;
  /** When true on compact layout, MobileShell owns the top bar back button. */
  mobileTopBarManaged?: boolean;
}

export function AutomationPage({
  generation,
  pipelines = [],
  loading = false,
  fetching = false,
  error = null,
  onRetry,
  devices,
  api = shell,
  selectedKey: controlledSelectedKey,
  onSelectKey,
  mobileTopBarManaged = false,
}: AutomationPageProps) {
  const liveDevices = useDevices();
  const resolvedDevices = devices ?? (liveDevices.nodes.length > 0 || liveDevices.settled ? liveDevices : NO_DEVICES);
  const compact = useShellLayout() === 'compact';
  const rootRef = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [filter, setFilter] = useState<PipelineFilter>('all');
  const [uncontrolledKey, setUncontrolledKey] = useState<string | undefined>(undefined);

  const isControlled = onSelectKey !== undefined;
  const selectedKey = isControlled ? controlledSelectedKey : uncontrolledKey;
  const setSelectedKey = (next: string | undefined) => {
    if (isControlled) onSelectKey(next);
    else setUncontrolledKey(next);
  };

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = (width: number) => {
      if (width > 0) setNarrow(width < NARROW_BREAKPOINT);
    };
    measure(el.clientWidth);
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const singleColumn = compact || narrow;
  const groups = useMemo(() => groupPipelinesByProject(pipelines, filter), [pipelines, filter]);

  const counts = useMemo(() => {
    let running = 0;
    let failed = 0;
    for (const pipeline of pipelines) {
      if (isPipelineRunning(pipeline)) running += 1;
      else if (isPipelineFailed(pipeline)) failed += 1;
    }
    return { all: pipelines.length, running, failed };
  }, [pipelines]);

  const selectedPipeline = useMemo(() => {
    if (!selectedKey) return undefined;
    return pipelines.find(item => pipelineItemKey(item.project, item.config.id) === selectedKey);
  }, [pipelines, selectedKey]);

  // On desktop two-column layout, keep a valid pipeline selected whenever pipelines exist.
  useEffect(() => {
    if (singleColumn) return;
    if (selectedPipeline) return;
    const firstVisible = groups[0]?.pipelines[0] ?? pipelines[0];
    if (firstVisible) {
      setSelectedKey(pipelineItemKey(firstVisible.project, firstVisible.config.id));
    }
  }, [singleColumn, selectedPipeline, groups, pipelines]);

  const showDetailOnly = singleColumn && Boolean(selectedPipeline);
  const selectedOffline = selectedPipeline
    ? isPipelineDeviceOffline(selectedPipeline.config.env, resolvedDevices)
    : false;

  const listPane = (
    <aside
      aria-label="自动化管线列表"
      data-automation-list=""
      className={cn(
        'flex h-full min-h-0 flex-col bg-surface-shell',
        !singleColumn && 'w-[300px] shrink-0 border-r border-border lg:w-[320px]',
        singleColumn && 'w-full flex-1',
      )}
    >
      {compact ? (
        <PageHeader><PageTitle>自动化</PageTitle></PageHeader>
      ) : (
        <header className="flex h-11 shrink-0 items-center justify-between border-b border-border px-3">
          <h1 className="truncate text-sm font-semibold">自动化</h1>
          {onRetry && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="刷新管线"
              title="刷新管线"
              disabled={fetching}
              onClick={onRetry}
            >
              <RefreshCw className={cn('size-3.5', fetching && 'animate-spin')} />
            </Button>
          )}
        </header>
      )}

      {/* Status Filter */}
      <div
        role="tablist"
        aria-label="管线状态筛选"
        data-automation-filters=""
        className="flex shrink-0 items-center gap-1 border-b border-border/70 px-2.5 py-2"
      >
        {FILTERS.map(tab => {
          const active = filter === tab.id;
          const count = counts[tab.id];
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-filter={tab.id}
              onClick={() => setFilter(tab.id)}
              className={cn(
                'inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-xs font-medium transition-colors',
                active
                  ? 'bg-secondary-container text-on-secondary-container'
                  : 'text-muted-foreground hover:bg-surface-container-low hover:text-foreground',
              )}
            >
              <span>{tab.label}</span>
              <span className="tabular-nums text-[11px] opacity-75">{count}</span>
            </button>
          );
        })}
      </div>

      {/* Pipeline List Grouped by Project */}
      <div data-page-scroller="" className="min-h-0 flex-1 overflow-auto p-2">
        {error ? (
          <div role="alert" className="space-y-2 px-3 py-8 text-center text-xs text-muted-foreground">
            <p>读取自动化管线失败 · {error.message}</p>
            {onRetry && (
              <Button type="button" variant="outline" size="xs" onClick={onRetry}>
                重试
              </Button>
            )}
          </div>
        ) : loading && pipelines.length === 0 ? (
          <p role="status" className="px-3 py-8 text-center text-xs text-muted-foreground">
            正在读取自动化管线…
          </p>
        ) : pipelines.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center">
            <Workflow className="size-8 text-muted-foreground/50" aria-hidden="true" />
            <p className="text-sm font-medium text-foreground">暂无自动化管线</p>
            <p className="text-xs text-muted-foreground">
              在项目 <code className="font-mono">.wyproj</code> 的 <code className="font-mono">automation.pipelines</code> 中声明管线后，将在此集中监控。
            </p>
          </div>
        ) : groups.length === 0 ? (
          <p role="status" className="px-3 py-8 text-center text-xs text-muted-foreground">
            当前筛选条件下没有管线
          </p>
        ) : (
          <div className="space-y-3">
            {groups.map(group => {
              const projectLabel = formatProjectLabel(group.project);
              return (
              <section key={group.project} aria-label={projectLabel} data-pipeline-project={group.project}>
                <h2 className="px-2 pb-1 text-[11px] font-semibold tracking-wide text-muted-foreground">
                  {projectLabel}
                </h2>
                <ul className="space-y-0.5">
                  {group.pipelines.map(pipeline => {
                    const key = pipelineItemKey(pipeline.project, pipeline.config.id);
                    const selected = !singleColumn && selectedPipeline !== undefined
                      && pipelineItemKey(selectedPipeline.project, selectedPipeline.config.id) === key;
                    const offline = isPipelineDeviceOffline(pipeline.config.env, resolvedDevices);
                    const state = pipelineVisualState(pipeline, offline);
                    return (
                      <li key={key}>
                        <button
                          type="button"
                          data-pipeline-row={key}
                          data-device-offline={offline ? 'true' : undefined}
                          aria-current={selected ? 'true' : undefined}
                          onClick={() => setSelectedKey(key)}
                          className={cn(
                            'flex w-full min-w-0 flex-col gap-1.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-surface-container-low aria-[current=true]:bg-secondary-container aria-[current=true]:text-on-secondary-container',
                            (offline || !pipeline.enabled) && 'opacity-65',
                          )}
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <StatusDot
                              tone={pipelineStateTone(state)}
                              aria-label={pipelineStateLabel(state)}
                              data-pipeline-status={state}
                              className={cn(state === 'running' && 'animate-pulse')}
                            />
                            <span
                              className={cn(
                                'min-w-0 flex-1 truncate text-[13.5px] font-medium leading-snug',
                                offline && 'text-muted-foreground',
                              )}
                              title={pipeline.config.name}
                            >
                              {pipeline.config.name}
                            </span>
                            {!pipeline.enabled && (
                              <span className="shrink-0 text-[10px] text-muted-foreground">停用</span>
                            )}
                          </div>
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5 pl-3.5">
                            <Badge
                              variant="secondary"
                              data-pipeline-trigger=""
                              className="max-w-full truncate px-1.5 py-0 text-[10px] font-normal"
                            >
                              {formatTriggerShort(pipeline.config.trigger)}
                            </Badge>
                            <Badge
                              variant="outline"
                              data-pipeline-env={pipeline.config.env}
                              data-device-offline={offline ? 'true' : undefined}
                              className={cn(
                                'ml-auto gap-1 px-1.5 py-0 text-[10px] font-normal',
                                offline
                                  ? 'border-border/60 bg-muted/60 text-muted-foreground'
                                  : 'text-muted-foreground',
                              )}
                            >
                              {offline
                                ? <WifiOff className="size-2.5" aria-hidden="true" />
                                : <Laptop className="size-2.5" aria-hidden="true" />}
                              <span className="truncate">{pipeline.config.env}{offline ? ' · 离线' : ''}</span>
                            </Badge>
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );

  const detailPane = selectedPipeline ? (
    <PipelineDetail
      pipeline={selectedPipeline}
      generation={generation}
      offline={selectedOffline}
      api={api}
      showBack={singleColumn && !(compact && mobileTopBarManaged)}
      onBack={() => setSelectedKey(undefined)}
    />
  ) : (
    <div className="flex h-full min-h-0 flex-1 flex-col items-center justify-center gap-2 bg-surface-canvas p-6 text-center text-muted-foreground">
      <Workflow className="size-8 opacity-40" aria-hidden="true" />
      <p className="text-sm">{pipelines.length > 0 ? '请选择左侧管线查看详情与运行日志' : '暂无可监控的自动化管线'}</p>
    </div>
  );

  return (
    <div
      ref={rootRef}
      data-page="automation"
      data-automation-layout={singleColumn ? 'single-column' : 'two-column'}
      className="flex h-full min-h-0 min-w-0 flex-1 overflow-clip"
    >
      {singleColumn ? (
        showDetailOnly ? (
          <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">{detailPane}</div>
        ) : (
          listPane
        )
      ) : (
        <>
          {listPane}
          <main className="flex h-full min-h-0 min-w-0 flex-1 flex-col">{detailPane}</main>
        </>
      )}
    </div>
  );
}
