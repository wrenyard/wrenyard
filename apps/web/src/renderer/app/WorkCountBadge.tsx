import { cn } from 'cn';

/** What the Work entry says about its count; nothing while no execution task is unfinished. */
export function workCountDescription(unfinishedCount: number, reviewCount: number) {
  if (unfinishedCount <= 0) return undefined;
  return `${unfinishedCount} 项未完成${reviewCount > 0 ? `，含 ${reviewCount} 项需关注` : ''}`;
}

/**
 * The number badge of the Work entry: every unfinished execution task, hidden at zero and capped at 99+.
 * It stays neutral while work only moves ahead, and turns to the warning tone once something needs a decision.
 */
export function WorkCountBadge({ unfinishedCount, reviewCount }: { unfinishedCount: number; reviewCount: number }) {
  if (unfinishedCount <= 0) return null;
  return <span aria-hidden="true" data-entry-badge="work" className={cn(
    'pointer-events-none absolute -right-0.5 -top-0.5 flex h-[15px] min-w-[15px] items-center justify-center rounded-full px-1 text-[10px] font-medium leading-none tabular-nums ring-1 ring-surface-shell',
    reviewCount > 0 ? 'bg-warning text-warning-foreground' : 'border border-border/80 bg-secondary-container text-foreground')}>
    {unfinishedCount > 99 ? '99+' : unfinishedCount}
  </span>;
}
