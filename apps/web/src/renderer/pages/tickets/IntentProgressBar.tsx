import { cn } from 'cn';
import type { WorkspaceResult } from '../../../workspace-bridge';
import { useShellLayout } from '../../lib/layout';
import { StatusLabel } from '../../components/status-label';

type ProgressNode = Pick<WorkspaceResult<'ticket.get'>, 'status' | 'progress'>;

export function AwaitingCloseHint() {
  return <StatusLabel tone="warning" label="待确认关闭" />;
}

export function IntentProgressBar({ node, hint = true, fixedColumn, className }: {
  node: ProgressNode;
  /** The detail page shows the hint inside the bar; a tree row leaves a full bar to its colour and hover text. */
  hint?: boolean;
  /** The bar fills the fixed progress column of a tree row: the count keeps a 32px box and the track yields to a long one. */
  fixedColumn?: boolean; className?: string;
}) {
  const compact = useShellLayout() === 'compact';
  const { completed = 0, total = 0 } = node.progress ?? {};
  const full = total > 0 && completed === total;
  const awaitingClose = full && node.status !== 'done' && node.status !== 'cancelled';
  const text = `执行单已完成 ${completed}/${total}${awaitingClose ? ' · 可在详情页确认关闭' : ''}`;
  return <div className={cn('inline-flex shrink-0 flex-wrap items-center gap-1.5 text-xs tabular-nums text-muted-foreground', className)}
    title={text}>
    <span className={cn('h-[3px] w-12 overflow-hidden rounded-full bg-border', fixedColumn
      ? cn('min-w-8 shrink', compact ? 'w-9' : '[@media(hover:none)]:w-9') : 'shrink-0')}
      role="progressbar" aria-label="执行单进度"
      aria-valuemin={0} aria-valuemax={total} aria-valuenow={completed} aria-valuetext={text}>
      <span className={cn('block h-full rounded-full', full ? 'bg-success' : 'bg-foreground')}
        style={{ width: `${total ? completed / total * 100 : 0}%` }} />
    </span>
    <span className={cn('font-mono', fixedColumn && 'min-w-8 text-right')}>{completed}/{total}</span>
    {awaitingClose && hint && <AwaitingCloseHint />}
  </div>;
}
