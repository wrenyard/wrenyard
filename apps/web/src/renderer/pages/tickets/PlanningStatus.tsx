import { ticketStatusDestinations } from '@wrenyard/protocol/common';
import { ChevronDown } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from 'cn';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { Button } from '../../components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { useShellLayout } from '../../lib/layout';
import { columnLabels } from '../board/model';
import { statusTone } from '../board/status';
import { StatusDot } from '../../components/status-label';
import { usePlanningMutation } from './planning-queries';

const planningFailures = new Map<string, string>();

export function PlanningStatusBadge({ status, className, interactive = true }: {
  status: WorkspaceResult<'ticket.get'>['status']; className?: string; interactive?: boolean;
}) {
  return <span className={cn('inline-flex min-w-0 items-center gap-1.5', className)}>
    <StatusDot tone={statusTone(status)} />
    <span className="truncate">{columnLabels[status]}</span>
    {interactive && <ChevronDown size={13} aria-hidden="true"
      className="shrink-0 text-faint-foreground/70 transition-colors group-hover/status:text-muted-foreground group-aria-expanded/status:text-foreground" />}
  </span>;
}

export function PlanningStatus({ api, generation, node, children, className }: {
  children: ReactNode;
  api: WorkspaceBridge['ticket']; generation: number;
  node: Pick<WorkspaceResult<'ticket.get'>, 'key' | 'type' | 'status'>;
  className?: string;
}) {
  const destinations = ticketStatusDestinations(node.type, node.status)
  const [open, setOpen] = useState(() => Boolean(planningFailures.get(node.key)));
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');
  const [transitionError, setTransitionError] = useState<string | undefined>(() => planningFailures.get(node.key));
  const transitionCloseRef = useRef<'pending' | 'failed' | false>(false);
  const cancellationReason = reason.trim();
  const compact = useShellLayout() === 'compact';
  const transition = usePlanningMutation(generation, ({ to, reason }: { to: 'backlog' | 'in_progress' | 'done' | 'cancelled'; reason?: string }) =>
    api.transition({ key: node.key, to, reason }));
  useEffect(() => {
    const failure = planningFailures.get(node.key);
    if (failure) {
      setTransitionError(failure);
      setOpen(true);
    }
  }, [node.key]);
  useEffect(() => {
    if (transitionError) setOpen(true);
  }, [node.key, transitionError]);
  const label = columnLabels[node.status];
  const errorMessage = transitionError ?? planningFailures.get(node.key) ?? (transition.isError ? transition.error.message : undefined);
  const touch = compact ? 'min-h-11 min-w-11' : undefined;
  if (!destinations.length) return <>{children}</>;

  function move(to: 'backlog' | 'in_progress' | 'done' | 'cancelled', reason?: string) {
    if (transition.isPending) return;
    setTransitionError(undefined);
    planningFailures.delete(node.key);
    transitionCloseRef.current = 'pending';
    void transition.mutateAsync({ to, reason }).then(() => {
      transitionCloseRef.current = false;
      setOpen(false);
    }, error => {
      transitionCloseRef.current = 'failed';
      const message = error instanceof Error ? error.message : String(error);
      planningFailures.set(node.key, message);
      setTransitionError(message);
      setOpen(true);
    });
  }

  return <Popover open={open || Boolean(transitionError) || Boolean(planningFailures.get(node.key))} onOpenChange={(next, details) => {
    if (!next && (transitionCloseRef.current === 'pending' ||
      transitionCloseRef.current === 'failed' && details.reason === 'none')) {
      details.cancel();
      return;
    }
    if (!next && transition.isPending) {
      details.cancel();
      return;
    }
    if (!next) {
      planningFailures.delete(node.key);
      setTransitionError(undefined);
      transition.reset();
    }
    if (next) {
      setCancelling(false);
      setReason('');
      transition.reset();
    }
    setOpen(next);
  }}>
    <PopoverTrigger aria-label={`状态 ${node.key}：${label}`}
      className={cn('group/status inline-flex shrink-0 items-center rounded-md px-2 text-muted-foreground transition-colors hover:bg-surface-container hover:text-foreground focus-visible:bg-surface-container focus-visible:text-foreground aria-expanded:bg-surface-container aria-expanded:text-foreground', touch, className)}>
      {children}
    </PopoverTrigger>
    <PopoverContent aria-label="流转状态" align="start" className="min-w-44 max-w-[calc(100vw-2rem)] gap-1.5 p-1">
      <p className="px-2 pt-1 pb-0.5 text-[11px] font-medium text-faint-foreground">流转状态</p>
      {cancelling ? <form className="grid w-64 max-w-full gap-2 p-1" onSubmit={event => {
        event.preventDefault();
        if (cancellationReason) move('cancelled', cancellationReason);
      }}>
        <label className="grid gap-1">取消原因
          <textarea autoFocus required rows={3} value={reason} onChange={event => setReason(event.target.value)}
            className="min-w-0 rounded-lg border border-border/80 bg-surface-canvas p-2 text-[13px]" />
        </label>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" className={touch} disabled={transition.isPending} onClick={() => {
            transition.reset();
            setCancelling(false);
          }}>返回</Button>
          <Button type="submit" variant="destructive" size="sm" className={touch}
            disabled={!cancellationReason || transition.isPending}>确认取消</Button>
        </div>
      </form> : <div className="flex flex-col items-stretch gap-0.5">
        {destinations.includes('in_progress') && <Button variant="ghost" size="sm" className={cn('w-full justify-start gap-2 px-2 text-left', touch)} disabled={transition.isPending}
          onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
          onClick={event => { event.preventDefault(); event.stopPropagation(); move('in_progress'); }}><StatusDot tone={statusTone('in_progress')} />开始进行</Button>}
        {destinations.includes('done') && <Button variant="ghost" size="sm" className={cn('w-full justify-start gap-2 px-2 text-left', touch)} disabled={transition.isPending}
          onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
          onClick={event => { event.preventDefault(); event.stopPropagation(); move('done'); }}><StatusDot tone={statusTone('done')} />标记完成</Button>}
        {destinations.includes('backlog') && <Button variant="ghost" size="sm" className={cn('w-full justify-start gap-2 px-2 text-left', touch)} disabled={transition.isPending}
          onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
          onClick={event => { event.preventDefault(); event.stopPropagation(); move('backlog'); }}><StatusDot tone={statusTone('backlog')} />退回未启动</Button>}
        {destinations.includes('cancelled') && <Button variant="ghost" size="sm" className={cn('w-full justify-start gap-2 px-2 text-left text-destructive', touch)} disabled={transition.isPending} onClick={() => {
          transition.reset();
          setCancelling(true);
        }}><StatusDot tone={statusTone('cancelled')} />取消…</Button>}
      </div>}
      {errorMessage ? <p role="alert" className="max-w-64 wrap-anywhere text-xs text-destructive">{errorMessage}</p> : null}
    </PopoverContent>
  </Popover>;
}
