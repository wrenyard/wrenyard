import { ArrowLeft, ChevronDown, Clock, History, Timer } from 'lucide-react';
import { useState } from 'react';
import { cn } from 'cn';
import { Page, PageContent, PageHeader, PageTitle } from '@/renderer/components/page';
import { QueryError } from '@/renderer/components/query-error';
import { Button } from '@/renderer/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/renderer/components/ui/collapsible';
import { Skeleton } from '@/renderer/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/renderer/components/ui/tooltip';
import type { RoutineRunRecord } from '@/shell-contract';
import { useRoutineHistoryQuery } from '../agents/queries';
import {
  ROUTINE_RUN_STATUS_VIEW,
  ROUTINE_TRIGGER_LABEL,
  formatRoutineDateTime,
  formatRoutineDuration,
  formatRoutineFullTime,
  sortRoutineRunsDesc,
} from './routine-shared';

function firstLine(text: string): string {
  const line = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  return line ?? text.trim();
}

function RoutineHistoryItem({ run }: { run: RoutineRunRecord }) {
  const [errorOpen, setErrorOpen] = useState(false);
  const statusMeta = ROUTINE_RUN_STATUS_VIEW[run.status];
  const triggerLabel = ROUTINE_TRIGGER_LABEL[run.trigger];
  const durationText = formatRoutineDuration(run.durationMs, run.status);
  const startLabel = formatRoutineDateTime(run.startedAt);
  const fullStart = formatRoutineFullTime(run.startedAt);
  const errorText = run.error?.trim();
  const errorPreview = errorText ? firstLine(errorText) : undefined;

  return (
    <li
      data-routine-run-id={run.runId}
      data-routine-run-status={run.status}
      className="flex flex-col gap-2.5 rounded-xl border border-border/70 bg-card px-4 py-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span
            data-routine-run-badge={run.status}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium',
              statusMeta.badgeClass,
            )}
          >
            <span
              data-routine-run-dot={run.status}
              data-live={statusMeta.pulse ? 'true' : undefined}
              aria-hidden="true"
              className={cn('size-2 rounded-full', statusMeta.dotClass)}
            />
            {statusMeta.label}
          </span>

          <span
            data-routine-run-trigger={run.trigger}
            className="inline-flex items-center rounded-md border border-border/70 bg-surface-container-low px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground"
          >
            {triggerLabel}
          </span>

          {run.skippedCount !== undefined && run.skippedCount > 1 && (
            <span
              data-routine-run-skipped-count=""
              className="inline-flex items-center rounded-md bg-surface-container px-1.5 py-0.5 text-[11px] text-muted-foreground"
            >
              合并跳过 {run.skippedCount} 次
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs tabular-nums text-muted-foreground">
          <Tooltip>
            <TooltipTrigger
              render={
                <span data-routine-run-started="" className="inline-flex items-center gap-1" />
              }
            >
              <Clock className="size-3 shrink-0" aria-hidden="true" />
              {startLabel}
            </TooltipTrigger>
            <TooltipContent>{fullStart}</TooltipContent>
          </Tooltip>

          <span data-routine-run-duration="" className="inline-flex items-center gap-1">
            <Timer className="size-3 shrink-0" aria-hidden="true" />
            {durationText}
          </span>
        </div>
      </div>

      {run.summary && (
        <p
          data-routine-run-summary=""
          className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground/90"
        >
          {run.summary}
        </p>
      )}

      {errorText && (
        <Collapsible
          open={errorOpen}
          onOpenChange={setErrorOpen}
          data-routine-run-error=""
          className="overflow-hidden rounded-lg border border-destructive/25 bg-destructive/5"
        >
          <CollapsibleTrigger
            type="button"
            data-routine-run-error-toggle=""
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-destructive transition-colors hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-destructive/40"
          >
            <span className="min-w-0 flex-1 truncate font-medium">
              {errorPreview}
            </span>
            <span className="shrink-0 text-[11px] text-destructive/80">
              {errorOpen ? '收起错误' : '展开错误'}
            </span>
            <ChevronDown
              className={cn(
                'size-3.5 shrink-0 transition-transform',
                errorOpen && 'rotate-180',
              )}
              aria-hidden="true"
            />
          </CollapsibleTrigger>
          <CollapsibleContent data-routine-run-error-detail="">
            <pre className="overflow-x-auto border-t border-destructive/20 px-3 py-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-destructive">
              {errorText}
            </pre>
          </CollapsibleContent>
        </Collapsible>
      )}
    </li>
  );
}

export interface BotRoutineHistoryContentProps {
  routineId: string;
  /** Maximum number of runs to load (default 50). */
  limit?: number;
  className?: string;
}

/**
 * Shared Level 4 run history list body used inside `SidePanel` and standalone
 * `BotRoutineHistoryPage`.
 */
export function BotRoutineHistoryContent({
  routineId,
  limit = 50,
  className,
}: BotRoutineHistoryContentProps) {
  const history = useRoutineHistoryQuery(routineId, limit);
  const runs = history.data ? sortRoutineRunsDesc(history.data.runs) : [];

  return (
    <div className={cn('flex flex-col gap-3', className)}>
      {history.isError && <QueryError query={history} title="运行历史" />}

      {history.isPending && (
        <div className="flex flex-col gap-2.5" aria-label="正在加载运行历史">
          <Skeleton className="h-20 w-full rounded-xl" />
          <Skeleton className="h-20 w-full rounded-xl" />
          <Skeleton className="h-20 w-full rounded-xl" />
        </div>
      )}

      {history.isSuccess && runs.length === 0 && (
        <div
          data-empty-routine-history=""
          className="flex flex-col items-center gap-2.5 rounded-xl border border-dashed border-border/80 bg-surface-container-low/50 px-5 py-10 text-center"
        >
          <span className="inline-flex size-10 items-center justify-center rounded-xl border border-border/60 bg-card text-muted-foreground">
            <History className="size-5" aria-hidden="true" />
          </span>
          <p className="text-sm font-medium text-foreground">暂无运行记录</p>
          <p className="max-w-xs text-xs text-muted-foreground">
            任务按计划触发或手动立即运行后，执行结果会按时间倒序记录在这里。
          </p>
        </div>
      )}

      {runs.length > 0 && (
        <ol
          data-routine-history-list=""
          aria-label="例行任务运行历史"
          className="flex flex-col gap-2.5"
        >
          {runs.map((run) => (
            <RoutineHistoryItem key={run.runId} run={run} />
          ))}
        </ol>
      )}
    </div>
  );
}

export interface BotRoutineHistoryPageProps extends BotRoutineHistoryContentProps {
  /** Optional routine title shown in the header subtitle. */
  routineTitle?: string;
  /** Return to the Level 3 routine detail page. */
  onBack?: () => void;
}

/**
 * Level 4 page under Bot Profile: displays real reverse-chronological routine
 * execution history with semantic status badges, trigger source, duration,
 * redacted summary, and expandable error details.
 */
export function BotRoutineHistoryPage({
  routineId,
  routineTitle: title,
  limit = 50,
  onBack,
  className,
}: BotRoutineHistoryPageProps) {
  return (
    <Page data-page="bot-routine-history" className={className}>
      <PageHeader>
        {onBack && (
          <Button type="button" variant="ghost" size="icon-sm" aria-label="返回" onClick={onBack}>
            <ArrowLeft className="size-4" aria-hidden="true" />
          </Button>
        )}
        <PageTitle>
          <span>运行历史</span>
          {title && <span className="truncate text-xs font-normal text-muted-foreground">· {title}</span>}
        </PageTitle>
      </PageHeader>
      <PageContent>
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
          <BotRoutineHistoryContent routineId={routineId} limit={limit} />
        </div>
      </PageContent>
    </Page>
  );
}
