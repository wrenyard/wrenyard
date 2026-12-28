import {
  ArrowLeft,
  CalendarClock,
  ChevronRight,
  History,
  MessageSquareText,
  Play,
  Trash2,
} from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { cn } from 'cn';
import { DIALOG_CONFIRM_CLASS } from '@/renderer/components/dialog-size';
import { Page, PageContent, PageHeader, PageTitle } from '@/renderer/components/page';
import { QueryError } from '@/renderer/components/query-error';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/renderer/components/ui/alert-dialog';
import { Button } from '@/renderer/components/ui/button';
import { Skeleton } from '@/renderer/components/ui/skeleton';
import { Switch } from '@/renderer/components/ui/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/renderer/components/ui/tooltip';
import type { Routine } from '@/shell-contract';
import {
  useDeleteRoutineMutation,
  useRoutineHistoryQuery,
  useRoutinesQuery,
  useRunRoutineMutation,
  useUpdateRoutineMutation,
} from '../agents/queries';
import { ChannelMarkdown } from '../channels/ChannelMarkdown';
import {
  ROUTINE_RUN_STATUS_VIEW,
  formatRoutineDateTime,
  formatRoutineFullTime,
  routineErrorMessage,
  routineScheduleSummary,
  routineTitle,
  sortRoutineRunsDesc,
} from './routine-shared';

export interface BotRoutineDetailContentProps {
  botId: string;
  routineId: string;
  /** Optional initial snapshot while the query hydrates. */
  initialRoutine?: Routine;
  /** Drill down into the Level 4 execution history page. */
  onOpenHistory: (routine: Routine) => void;
  /** Exit the stack to the bot's main DM and prefill the edit prompt. */
  onEdit: (routine: Routine) => void;
  /** Called immediately after `routine.delete` succeeds (returns to list). */
  onDeleted: () => void;
  /** Optional fallback return action if the routine is no longer found. */
  onBack?: () => void;
  className?: string;
}

/**
 * Shared routine detail body used inside `SidePanel` and standalone
 * `BotRoutineDetailPage`.
 */
export function BotRoutineDetailContent({
  botId,
  routineId,
  initialRoutine,
  onOpenHistory,
  onEdit,
  onDeleted,
  onBack,
  className,
}: BotRoutineDetailContentProps) {
  const routines = useRoutinesQuery();
  const historyPreview = useRoutineHistoryQuery(routineId, 1);
  const update = useUpdateRoutineMutation();
  const runNow = useRunRoutineMutation();
  const remove = useDeleteRoutineMutation();

  const [deleteOpen, setDeleteOpen] = useState(false);
  const [runTriggered, setRunTriggered] = useState(false);
  const activeLabelId = useId();
  const activeDescId = useId();

  useEffect(() => {
    setDeleteOpen(false);
    setRunTriggered(false);
    update.reset();
    runNow.reset();
    remove.reset();
  }, [routineId]);

  useEffect(() => {
    if (!runTriggered) return;
    const timer = window.setTimeout(() => setRunTriggered(false), 3000);
    return () => window.clearTimeout(timer);
  }, [runTriggered]);

  const routine =
    routines.data?.routines.find((entry) => entry.id === routineId && entry.botId === botId)
    ?? routines.data?.routines.find((entry) => entry.id === routineId)
    ?? (initialRoutine?.id === routineId ? initialRoutine : undefined);

  if (routines.isError && !routine) {
    return <QueryError query={routines} title="例行任务详情" />;
  }

  if (routines.isPending && !routine) {
    return (
      <div className={cn('flex flex-col gap-4', className)} aria-label="正在加载例行任务详情">
        <Skeleton className="h-16 w-full rounded-xl" />
        <Skeleton className="h-32 w-full rounded-xl" />
        <Skeleton className="h-28 w-full rounded-xl" />
      </div>
    );
  }

  if (!routine) {
    return (
      <div
        data-routine-not-found=""
        className={cn(
          'flex flex-col items-center gap-3 rounded-xl border border-dashed border-border/80 bg-surface-container-low/50 px-5 py-10 text-center',
          className,
        )}
      >
        <p className="text-sm font-medium text-foreground">该例行任务不存在或已被删除</p>
        {onBack && (
          <Button type="button" variant="outline" size="sm" onClick={onBack}>
            返回例行任务列表
          </Button>
        )}
      </div>
    );
  }

  const title = routineTitle(routine);
  const pendingState =
    update.isPending && update.variables?.id === routine.id
      ? update.variables.state
      : undefined;
  const effectiveState = pendingState ?? routine.state;
  const isActive = effectiveState === 'active';

  const schedule = routineScheduleSummary(routine);
  const latestRun = historyPreview.data?.runs ? sortRoutineRunsDesc(historyPreview.data.runs)[0] : undefined;
  const latestStatusMeta = latestRun ? ROUTINE_RUN_STATUS_VIEW[latestRun.status] : undefined;

  const handleToggleActive = (checked: boolean) => {
    if (update.isPending) return;
    update.mutate({ id: routine.id, state: checked ? 'active' : 'paused' });
  };

  const handleRunNow = () => {
    if (runNow.isPending) return;
    setRunTriggered(false);
    runNow.mutate(routine.id, {
      onSuccess: () => {
        setRunTriggered(true);
        void historyPreview.refetch();
      },
    });
  };

  const handleConfirmDelete = async () => {
    if (remove.isPending) return;
    try {
      await remove.mutateAsync(routine.id);
      setDeleteOpen(false);
      onDeleted();
    } catch {
      // Error surfaces inside AlertDialog via `remove.isError`.
    }
  };

  return (
    <div data-routine-detail={routine.id} className={cn('flex flex-col gap-4', className)}>
      {/* Section 1: Native Active Switch */}
      <section
        data-routine-active-section=""
        className="flex items-center justify-between gap-3 rounded-xl border border-border/70 bg-card px-4 py-3.5"
      >
        <div className="flex min-w-0 flex-col gap-0.5">
          <span id={activeLabelId} className="text-sm font-medium text-foreground">
            启用任务（Active）
          </span>
          <span id={activeDescId} className="text-xs text-muted-foreground">
            {isActive ? '开启中，将按下方调度计划自动触发' : '已暂停，开启后将重新计算下次运行时间'}
          </span>
        </div>
        <Switch
          aria-labelledby={activeLabelId}
          aria-describedby={activeDescId}
          data-routine-active-switch=""
          checked={isActive}
          disabled={update.isPending}
          onCheckedChange={handleToggleActive}
        />
      </section>

      {update.isError && (
        <p role="alert" className="-mt-2 px-1 text-xs text-destructive">
          切换启用状态失败：{routineErrorMessage(update.error)}
        </p>
      )}

      {/* Section 2: Read-only Prompt Card (preserves line breaks / Markdown) */}
      <section
        data-routine-prompt-section=""
        className="flex flex-col gap-2 rounded-xl border border-border/70 bg-card p-4"
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">指令正文</h3>
          <span className="text-[11px] text-muted-foreground">只读</span>
        </div>
        <div
          data-routine-prompt-body=""
          className="rounded-lg border border-border/60 bg-surface-container-low/50 px-3.5 py-3 text-sm leading-relaxed text-foreground"
        >
          <ChannelMarkdown>{routine.prompt}</ChannelMarkdown>
        </div>
      </section>

      {/* Section 3: Schedule & Next Run */}
      <section
        data-routine-schedule-section=""
        className="flex flex-col gap-3 rounded-xl border border-border/70 bg-card p-4"
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <CalendarClock className="size-3.5" aria-hidden="true" />
            调度计划
          </h3>
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-routine-run-now=""
            disabled={runNow.isPending}
            onClick={handleRunNow}
          >
            <Play className="size-3" aria-hidden="true" />
            {runNow.isPending ? '触发中…' : '立即运行'}
          </Button>
        </div>

        <dl className="divide-y divide-border/50 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0">
            <dt className="text-xs text-muted-foreground">触发规则</dt>
            <dd
              data-routine-schedule-rule=""
              className="flex flex-wrap items-center justify-end gap-1.5 font-medium text-foreground"
            >
              <span>{schedule.label}</span>
              {schedule.cron && (
                <code
                  data-routine-cron=""
                  className="rounded border border-border/70 bg-surface-container-low px-1.5 py-0.5 font-mono text-[11px] font-normal text-muted-foreground"
                >
                  {schedule.cron}
                </code>
              )}
            </dd>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 py-2 last:pb-0">
            <dt className="text-xs text-muted-foreground">下次运行</dt>
            <dd data-routine-next-run="" className="tabular-nums text-foreground">
              {!isActive ? (
                <span className="text-muted-foreground">已暂停</span>
              ) : routine.nextRunAt ? (
                <Tooltip>
                  <TooltipTrigger render={<span className="font-medium" />}>
                    {formatRoutineDateTime(routine.nextRunAt)}
                  </TooltipTrigger>
                  <TooltipContent>{formatRoutineFullTime(routine.nextRunAt)}</TooltipContent>
                </Tooltip>
              ) : (
                <span className="text-muted-foreground">待调度</span>
              )}
            </dd>
          </div>
        </dl>

        {runTriggered && (
          <p role="status" data-routine-run-feedback="" className="text-xs text-success">
            已触发立即运行，可在运行历史中查看执行状态。
          </p>
        )}
        {runNow.isError && (
          <p role="alert" className="text-xs text-destructive">
            立即运行失败：{routineErrorMessage(runNow.error)}
          </p>
        )}
      </section>

      {/* Section 4: Run History Drill-down Row */}
      <section className="overflow-hidden rounded-xl border border-border/70 bg-card">
        <button
          type="button"
          data-routine-history-entry=""
          onClick={() => onOpenHistory(routine)}
          className="group flex min-h-13 w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-container-low/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
        >
          <History className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 text-sm font-medium text-foreground">运行历史</span>

          {historyPreview.isPending ? (
            <Skeleton className="h-4 w-24" />
          ) : latestRun && latestStatusMeta ? (
            <span
              data-routine-latest-run=""
              className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground"
            >
              <span
                data-routine-latest-badge={latestRun.status}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium',
                  latestStatusMeta.badgeClass,
                )}
              >
                <span
                  aria-hidden="true"
                  data-live={latestStatusMeta.pulse ? 'true' : undefined}
                  className={cn('size-1.5 rounded-full', latestStatusMeta.dotClass)}
                />
                {latestStatusMeta.label}
              </span>
              <span className="tabular-nums">{formatRoutineDateTime(latestRun.startedAt)}</span>
            </span>
          ) : (
            <span data-routine-latest-empty="" className="shrink-0 text-xs text-muted-foreground">
              暂无运行记录
            </span>
          )}

          <ChevronRight
            className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
            aria-hidden="true"
          />
        </button>
      </section>

      {/* Section 5: Bottom Actions */}
      <section data-routine-actions="" className="flex flex-col gap-2.5 pt-2 sm:flex-row">
        <Button
          type="button"
          variant="outline"
          data-routine-edit=""
          className="flex-1"
          onClick={() => onEdit(routine)}
        >
          <MessageSquareText className="size-4" aria-hidden="true" />
          编辑例行任务
        </Button>

        <Button
          type="button"
          variant="destructive"
          data-routine-delete=""
          disabled={remove.isPending}
          className="flex-1"
          onClick={() => {
            remove.reset();
            setDeleteOpen(true);
          }}
        >
          <Trash2 className="size-4" aria-hidden="true" />
          删除例行任务
        </Button>
      </section>

      {/* Delete Secondary Confirmation AlertDialog */}
      <AlertDialog
        open={deleteOpen}
        onOpenChange={(open) => {
          if (!remove.isPending) setDeleteOpen(open);
        }}
      >
        <AlertDialogContent
          size="sm"
          data-routine-delete-dialog=""
          className={DIALOG_CONFIRM_CLASS}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>删除例行任务「{title}」？</AlertDialogTitle>
            <AlertDialogDescription>
              删除后将不再按计划触发。
            </AlertDialogDescription>
          </AlertDialogHeader>
          {remove.isError && (
            <p role="alert" className="text-xs text-destructive">
              删除失败：{routineErrorMessage(remove.error)}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              data-routine-delete-confirm=""
              disabled={remove.isPending}
              onClick={() => { void handleConfirmDelete(); }}
            >
              {remove.isPending ? '正在删除…' : '确认删除'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

export interface BotRoutineDetailPageProps extends BotRoutineDetailContentProps {
  /** Return to the Level 2 routines list page. */
  onBack?: () => void;
}

/**
 * Level 3 page under Bot Profile: displays one routine's Active switch,
 * read-only prompt, schedule & next run time, latest run history link,
 * conversational edit trigger, and destructive delete confirmation.
 */
export function BotRoutineDetailPage({
  onBack,
  initialRoutine,
  routineId,
  botId,
  ...rest
}: BotRoutineDetailPageProps) {
  const routines = useRoutinesQuery();
  const routine =
    routines.data?.routines.find((entry) => entry.id === routineId && entry.botId === botId)
    ?? initialRoutine;
  const title = routine ? routineTitle(routine) : '例行任务详情';

  return (
    <Page data-page="bot-routine-detail">
      <PageHeader>
        {onBack && (
          <Button type="button" variant="ghost" size="icon-sm" aria-label="返回" onClick={onBack}>
            <ArrowLeft className="size-4" aria-hidden="true" />
          </Button>
        )}
        <PageTitle>
          <span className="truncate">{title}</span>
        </PageTitle>
      </PageHeader>
      <PageContent>
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
          <BotRoutineDetailContent
            botId={botId}
            routineId={routineId}
            initialRoutine={initialRoutine}
            onBack={onBack}
            {...rest}
          />
        </div>
      </PageContent>
    </Page>
  );
}
