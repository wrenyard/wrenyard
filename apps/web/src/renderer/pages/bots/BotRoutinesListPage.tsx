import { ArrowLeft, CalendarClock, ChevronRight, Clock, MessageSquarePlus, Plus, TriangleAlert } from 'lucide-react';
import { cn } from 'cn';
import { Page, PageActions, PageContent, PageHeader, PageTitle } from '@/renderer/components/page';
import { QueryError } from '@/renderer/components/query-error';
import { Button } from '@/renderer/components/ui/button';
import { Skeleton } from '@/renderer/components/ui/skeleton';
import type { Routine } from '@/shell-contract';
import { frequencyText, useRoutinesQuery } from '../agents/queries';
import {
  formatRoutineDateTime,
  formatRoutineFullTime,
  routineTitle,
} from './routine-shared';

export interface BotRoutinesListContentProps {
  botId: string;
  /** Called when the user selects a routine card to open its detail view. */
  onSelectRoutine: (routine: Routine) => void;
  /** Called when the user clicks create (empty CTA or header action). */
  onCreate: () => void;
  className?: string;
}

/**
 * Shared routines list body used inside `SidePanel` and standalone
 * `BotRoutinesListPage`.
 */
export function BotRoutinesListContent({
  botId,
  onSelectRoutine,
  onCreate,
  className,
}: BotRoutinesListContentProps) {
  const routines = useRoutinesQuery();
  const items = (routines.data?.routines ?? []).filter((item) => item.botId === botId);

  return (
    <div className={cn('flex flex-col gap-3', className)}>
      {routines.isError && <QueryError query={routines} title="例行任务" />}

      {routines.isPending && (
        <div className="flex flex-col gap-2.5" aria-label="正在加载例行任务">
          <Skeleton className="h-20 w-full rounded-xl" />
          <Skeleton className="h-20 w-full rounded-xl" />
        </div>
      )}

      {routines.isSuccess && items.length === 0 && (
        <div
          data-empty-routines=""
          className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border/80 bg-surface-container-low/50 px-5 py-10 text-center"
        >
          <span className="inline-flex size-11 items-center justify-center rounded-xl border border-border/60 bg-card text-muted-foreground">
            <CalendarClock className="size-5" aria-hidden="true" />
          </span>
          <div className="space-y-1">
            <p className="text-sm font-medium text-foreground">暂无例行任务</p>
            <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
              直接用自然语言告诉机器人触发频率和执行指令，即可创建例行任务。
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            data-create-routine-empty=""
            onClick={onCreate}
          >
            <MessageSquarePlus className="size-4" aria-hidden="true" />
            在对话中创建
          </Button>
        </div>
      )}

      {items.length > 0 && (
        <ul data-routines-list="" className="flex flex-col gap-2.5">
          {items.map((item) => {
            const title = routineTitle(item);
            const active = item.state === 'active';
            const freq = frequencyText(item);
            const nextRunLabel = !active
              ? '已暂停'
              : item.nextRunAt
                ? formatRoutineDateTime(item.nextRunAt)
                : '待调度';

            return (
              <li key={item.id}>
                <button
                  type="button"
                  data-routine-card={item.id}
                  data-routine-state={item.state}
                  onClick={() => onSelectRoutine(item)}
                  className="group flex min-h-18 w-full items-center gap-3 rounded-xl border border-border/70 bg-card px-4 py-3.5 text-left transition-colors hover:border-primary/40 hover:bg-surface-container-low/70 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <div className="flex items-center gap-2">
                      <span
                        data-routine-status-dot=""
                        aria-hidden="true"
                        className={cn(
                          'size-2 shrink-0 rounded-full',
                          active ? 'bg-success' : 'bg-muted-foreground/50',
                        )}
                      />
                      <span
                        data-routine-title=""
                        className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
                      >
                        {title}
                      </span>
                      <span
                        data-routine-status-label=""
                        className={cn(
                          'inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium',
                          active
                            ? 'border-success/30 bg-success/10 text-success'
                            : 'border-border bg-surface-container text-muted-foreground',
                        )}
                      >
                        {active ? '启用中' : '已暂停'}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <span data-routine-frequency="" className="inline-flex items-center gap-1 tabular-nums">
                        <Clock className="size-3 shrink-0" aria-hidden="true" />
                        {freq}
                      </span>
                      <span aria-hidden="true" className="text-border">·</span>
                      {active && item.nextRunAt ? (
                        <span
                          data-routine-next-run=""
                          title={formatRoutineFullTime(item.nextRunAt)}
                          className="tabular-nums text-muted-foreground"
                        >
                          下次运行：{nextRunLabel}
                        </span>
                      ) : (
                        <span data-routine-next-run="" className="tabular-nums">
                          {active ? `下次运行：${nextRunLabel}` : '已暂停'}
                        </span>
                      )}
                      {item.lastError && (
                        <span
                          data-routine-error-hint=""
                          className="inline-flex items-center gap-1 text-destructive"
                        >
                          <TriangleAlert className="size-3 shrink-0" aria-hidden="true" />
                          上次失败
                        </span>
                      )}
                    </div>
                  </div>

                  <ChevronRight
                    className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
                    aria-hidden="true"
                  />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export interface BotRoutinesListPageProps {
  botId: string;
  /** Optional display name of the bot shown alongside the page title. */
  botName?: string;
  /** Return to the parent bot profile page. */
  onBack?: () => void;
  /** Open the routine detail page. */
  onSelectRoutine: (routine: Routine) => void;
  /** Jump back to the bot's main DM with the create-routine prompt prefilled. */
  onCreate: () => void;
  className?: string;
}

/**
 * Level 2 page under Bot Profile: lists all routines owned by a single bot with
 * status indicator, human-readable schedule, next run time, and conversational
 * creation entry.
 */
export function BotRoutinesListPage({
  botId,
  botName,
  onBack,
  onSelectRoutine,
  onCreate,
  className,
}: BotRoutinesListPageProps) {
  return (
    <Page data-page="bot-routines" className={className}>
      <PageHeader>
        {onBack && (
          <Button type="button" variant="ghost" size="icon-sm" aria-label="返回" onClick={onBack}>
            <ArrowLeft className="size-4" aria-hidden="true" />
          </Button>
        )}
        <PageTitle>
          <span>例行任务</span>
          {botName && <span className="truncate text-xs font-normal text-muted-foreground">· {botName}</span>}
        </PageTitle>
        <PageActions>
          <Button type="button" size="sm" data-create-routine-header="" onClick={onCreate}>
            <Plus className="size-3.5" aria-hidden="true" />
            新建
          </Button>
        </PageActions>
      </PageHeader>
      <PageContent>
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
          <BotRoutinesListContent
            botId={botId}
            onSelectRoutine={onSelectRoutine}
            onCreate={onCreate}
          />
        </div>
      </PageContent>
    </Page>
  );
}
