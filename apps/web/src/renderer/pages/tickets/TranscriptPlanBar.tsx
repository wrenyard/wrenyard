import type { PlanStep, PlanStepStatus } from '@wrenyard/protocol/common';
import { ChevronUp, Circle, CircleCheck, CircleDot, CircleMinus, CircleX, Loader2 } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { cn } from 'cn';

export function PlanStepStatusIcon({ status, running }: { status: PlanStepStatus; running: boolean }) {
  switch (status) {
    case 'done':
      return <CircleCheck aria-hidden="true" className="size-3.5 shrink-0 text-success" />;
    case 'in_progress':
      return running
        ? <Loader2 aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-primary motion-reduce:animate-none" />
        : <CircleDot aria-hidden="true" className="size-3.5 shrink-0 text-primary" />;
    case 'failed':
      return <CircleX aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />;
    case 'skipped':
      return <CircleMinus aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/60" />;
    case 'pending':
      return <Circle aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/60" />;
  }
}

export function TranscriptPlanBar({ steps, running, compact }: {
  steps: readonly PlanStep[]; running: boolean; compact: boolean;
}) {
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  const wasRunning = useRef(running);

  useEffect(() => {
    if (wasRunning.current && !running) setExpanded(false);
    wasRunning.current = running;
  }, [running]);

  if (!steps.length) return null;

  const completed = steps.filter(step => step.status === 'done').length;
  const total = steps.length;
  const activeStep = steps.find(step => step.status === 'in_progress');
  const failedStep = steps.find(step => step.status === 'failed');
  const pendingStep = steps.find(step => step.status === 'pending');
  const allDone = !activeStep && !failedStep && !pendingStep;
  const summaryStatus: PlanStepStatus = activeStep ? 'in_progress' : allDone ? 'done' : failedStep ? 'failed' : 'pending';
  const summaryLabel = activeStep?.title ?? (allDone ? '全部待办已完成' : failedStep?.title ?? pendingStep?.title ?? '全部待办已完成');

  return <section
    aria-label="待办进度"
    data-slot="plan-bar"
    className={cn(
      'shrink-0 border-t border-border/60 bg-surface-container-low/95 backdrop-blur-xs',
      compact && 'pb-[env(safe-area-inset-bottom)]',
    )}
  >
    <div className={cn('mx-auto w-full max-w-[760px]', compact ? 'px-3' : 'px-4')}>
      {expanded && (
        <ol
          id={listId}
          aria-label="待办清单"
          className="max-h-56 space-y-0.5 overflow-y-auto overscroll-contain border-b border-border/50 py-2"
        >
          {steps.map((step, index) => (
            <li
              key={`${index}:${step.title}`}
              data-step-status={step.status}
              className={cn(
                'flex min-w-0 items-center gap-2 rounded-md px-1 py-1 text-xs leading-5',
                step.status === 'in_progress' && 'font-medium text-foreground',
                step.status === 'done' && 'text-muted-foreground',
                step.status === 'pending' && 'text-muted-foreground/85',
                step.status === 'failed' && 'font-medium text-destructive',
                step.status === 'skipped' && 'text-muted-foreground/60 line-through',
              )}
            >
              <PlanStepStatusIcon status={step.status} running={running} />
              <span className="min-w-0 flex-1 truncate" title={step.title}>{step.title}</span>
            </li>
          ))}
        </ol>
      )}
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={listId}
        className={cn(
          'flex w-full min-w-0 cursor-pointer items-center gap-2 text-left text-xs transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          compact ? 'h-11' : 'h-9',
        )}
        onClick={() => setExpanded(value => !value)}
      >
        <PlanStepStatusIcon status={summaryStatus} running={running} />
        <span
          className={cn(
            'min-w-0 flex-1 truncate',
            summaryStatus === 'in_progress' ? 'font-medium text-foreground'
              : summaryStatus === 'failed' ? 'font-medium text-destructive'
                : 'text-muted-foreground',
          )}
          title={summaryLabel}
        >
          {summaryLabel}
        </span>
        <span data-slot="plan-count" className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
          {completed}/{total}
        </span>
        <ChevronUp
          aria-hidden="true"
          className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', expanded && 'rotate-180')}
        />
      </button>
    </div>
  </section>;
}
