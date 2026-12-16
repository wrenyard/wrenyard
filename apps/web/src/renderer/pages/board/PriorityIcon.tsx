import { cn } from 'cn';
import type { BoardTicket } from './model';

export const PRIORITY_LABELS: Record<BoardTicket['priority'], string> = { urgent: '紧急', highest: '紧急', high: '高', medium: '中', low: '低', lowest: '最低' };
export const PRIORITY_RANK: Record<BoardTicket['priority'], number> = { urgent: 0, highest: 0, high: 1, medium: 2, low: 3, lowest: 4 };
const BARS: Record<BoardTicket['priority'], number> = { urgent: 3, highest: 3, high: 3, medium: 2, low: 1, lowest: 0 };

/** Linear-style signal bars; the urgent level is a filled alert square. Decorative, labelled by title. */
export function PriorityIcon({ priority, className }: { priority: BoardTicket['priority']; className?: string }) {
  const label = `优先级 · ${PRIORITY_LABELS[priority]}`;
  if (priority === 'urgent' || priority === 'highest') {
    return <span title={label} className={cn('inline-flex size-4 shrink-0 items-center justify-center rounded-sm bg-destructive text-[10px] font-bold leading-none text-destructive-foreground', className)}>
      <span aria-hidden="true">!</span><span className="sr-only">{label}</span>
    </span>;
  }
  const filled = BARS[priority];
  return <span title={label} className={cn('inline-flex size-4 shrink-0 items-end justify-center gap-[2px] pb-[2px]', className)}>
    {[0, 1, 2].map(bar => <span key={bar} aria-hidden="true" className={cn('w-[3px] rounded-lg', bar < filled ? 'bg-foreground/70' : 'bg-foreground/15')}
      style={{ height: `${5 + bar * 3}px` }} />)}
    <span className="sr-only">{label}</span>
  </span>;
}
