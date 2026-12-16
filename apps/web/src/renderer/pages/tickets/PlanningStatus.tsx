import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from 'cn';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { Button } from '../../components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { useShellLayout } from '../../lib/layout';
import { columnLabels } from '../board/model';
import { StatusLabel } from '../../components/status-label';
import { statusTone } from '../board/status';
import { usePlanningMutation } from './planning-queries';

export function PlanningStatus({ api, generation, node }: {
  api: WorkspaceBridge['ticket']; generation: number;
  node: Pick<WorkspaceResult<'ticket.get'>, 'key' | 'status'>;
}) {
  const [open, setOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');
  const cancellationReason = reason.trim();
  const compact = useShellLayout() === 'compact';
  const transition = usePlanningMutation(generation, ({ to, reason }: { to: 'in_progress' | 'done' | 'cancelled'; reason?: string }) =>
    api.transition({ key: node.key, to, reason }));
  const archived = node.status === 'done' || node.status === 'cancelled';
  const tone = statusTone(node.status);
  const label = columnLabels[node.status];
  const touch = compact ? 'min-h-11 min-w-11' : undefined;

  function move(to: 'in_progress' | 'done' | 'cancelled', reason?: string) {
    if (transition.isPending) return;
    transition.mutate({ to, reason }, { onSuccess: () => setOpen(false) });
  }

  return <Popover open={open} onOpenChange={next => {
    if (next && !transition.isPending) {
      setCancelling(false);
      setReason('');
      transition.reset();
    }
    setOpen(next);
  }}>
    <PopoverTrigger aria-label={`状态 ${node.key}：${label}`}
      className={cn('inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 hover:bg-surface-container', touch)}>
      <StatusLabel tone={tone} label={label} />
      <ChevronDown size={13} aria-hidden="true" />
    </PopoverTrigger>
    <PopoverContent aria-label="流转状态" align="start" className="w-fit max-w-[calc(100vw-2rem)] gap-2">
      {cancelling ? <form className="grid w-64 max-w-full gap-2" onSubmit={event => {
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
      </form> : <div className="flex flex-col items-stretch gap-1">
        {archived ? <Button variant="ghost" size="sm" className={touch} disabled={transition.isPending}
          onClick={() => move('in_progress')}>重新打开</Button> : <>
          {node.status === 'backlog' && <Button variant="ghost" size="sm" className={touch} disabled={transition.isPending}
            onClick={() => move('in_progress')}>开始进行</Button>}
          <Button variant="ghost" size="sm" className={touch} disabled={transition.isPending} onClick={() => move('done')}>标记完成</Button>
          <Button variant="ghost" size="sm" className={cn('text-destructive', touch)} disabled={transition.isPending} onClick={() => {
            transition.reset();
            setCancelling(true);
          }}>取消…</Button>
        </>}
      </div>}
      {transition.isError && <p role="alert" className="max-w-64 wrap-anywhere text-xs text-destructive">{transition.error.message}</p>}
    </PopoverContent>
  </Popover>;
}
