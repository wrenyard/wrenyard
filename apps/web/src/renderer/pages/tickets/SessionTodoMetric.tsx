import type { PlanStep, SessionPlanSummary } from '@wrenyard/protocol/common';
import { ListTodo } from 'lucide-react';
import { useState } from 'react';
import { cn } from 'cn';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../../components/ui/hover-card';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { useTouchPointer } from '../../hooks/use-touch-pointer';
import { useShellLayout } from '../../lib/layout';
import { PlanStepStatusIcon } from './TranscriptPlanBar';

function TodoChecklistPreview({ plan, steps, running }: {
  plan: SessionPlanSummary;
  steps: readonly PlanStep[];
  running: boolean;
}) {
  return <div className="space-y-2">
    <div className="flex items-center justify-between gap-2 border-b border-border/50 pb-1.5">
      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
        <ListTodo aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        待办清单
      </span>
      <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
        {plan.completed}/{plan.total}
      </span>
    </div>
    <ol aria-label="待办清单" className="max-h-60 space-y-1 overflow-y-auto overscroll-contain">
      {steps.map((step, index) => (
        <li
          key={`${index}:${step.title}`}
          data-step-status={step.status}
          className={cn(
            'flex min-w-0 items-start gap-2 rounded-md px-1.5 py-1 text-xs leading-4.5',
            step.status === 'in_progress' && 'bg-primary/6 font-medium text-foreground',
            step.status === 'done' && 'text-muted-foreground',
            step.status === 'pending' && 'text-foreground/85',
            step.status === 'failed' && 'bg-destructive/6 font-medium text-destructive',
            step.status === 'skipped' && 'text-muted-foreground/60 line-through',
          )}
        >
          <span className="mt-0.5 shrink-0"><PlanStepStatusIcon status={step.status} running={running} /></span>
          <span className="min-w-0 flex-1 break-words">{step.title}</span>
        </li>
      ))}
    </ol>
  </div>;
}

export function SessionTodoMetric({ plan, running, className }: {
  plan: SessionPlanSummary;
  running: boolean;
  className?: string;
}) {
  const compact = useShellLayout() === 'compact';
  const touchPointer = useTouchPointer();
  const touchMode = compact || touchPointer;
  const [open, setOpen] = useState(false);

  const label = `待办 ${plan.completed}/${plan.total}`;
  const steps = plan.steps ?? [];
  const hasSteps = steps.length > 0;

  if (!hasSteps) {
    return <span
      data-session-todo=""
      title={label}
      aria-label={label}
      className={cn('inline-flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums text-muted-foreground', className)}
    >
      <ListTodo aria-hidden="true" className="size-3 shrink-0" />
      <span>{plan.completed}/{plan.total}</span>
    </span>;
  }

  if (touchMode) {
    return <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        type="button"
        aria-label={label}
        title={label}
        data-session-todo=""
        onClick={event => event.stopPropagation()}
        className={cn(
          'group/todo relative z-1 inline-flex shrink-0 cursor-pointer items-center justify-center bg-transparent! font-mono text-[11px] tabular-nums text-muted-foreground outline-none hover:bg-transparent! focus-visible:ring-2 focus-visible:ring-ring/30',
          compact ? '-mx-1 -my-3.5' : '-mx-0.5 px-0.5',
          className,
        )}
      >
        <span className="inline-flex items-center gap-1 rounded-sm px-1 py-0.5 transition-colors group-active/todo:bg-surface-container group-active/todo:text-foreground group-aria-expanded/todo:bg-surface-container group-aria-expanded/todo:text-foreground">
          <ListTodo aria-hidden="true" className="size-3 shrink-0" />
          <span>{plan.completed}/{plan.total}</span>
        </span>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={compact ? 2 : 8}
        onClick={event => event.stopPropagation()}
        className="w-72 max-w-[min(18rem,calc(100vw-1.5rem))] max-h-(--available-height) gap-0 overflow-y-auto p-3 text-xs"
      >
        <TodoChecklistPreview plan={plan} steps={steps} running={running} />
      </PopoverContent>
    </Popover>;
  }

  const trigger = <span
    role="button"
    tabIndex={0}
    aria-label={label}
    title={label}
    data-session-todo=""
    className={cn(
      'relative z-1 inline-flex shrink-0 cursor-default items-center gap-1 rounded-sm px-1 -mx-0.5 font-mono text-[11px] tabular-nums text-muted-foreground outline-none transition-colors',
      'hover:bg-surface-container hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/30',
      className,
    )}
  >
    <ListTodo aria-hidden="true" className="size-3 shrink-0" />
    <span>{plan.completed}/{plan.total}</span>
  </span>;

  return <HoverCard open={open} onOpenChange={setOpen}>
    <HoverCardTrigger render={trigger} delay={150} closeDelay={100} />
    <HoverCardContent
      side="bottom"
      align="end"
      alignOffset={0}
      sideOffset={8}
      className="w-72 max-w-[min(18rem,calc(100vw-1.5rem))] p-3 text-xs"
      onClick={event => {
        event.stopPropagation();
        setOpen(false);
      }}
    >
      <TodoChecklistPreview plan={plan} steps={steps} running={running} />
    </HoverCardContent>
  </HoverCard>;
}
