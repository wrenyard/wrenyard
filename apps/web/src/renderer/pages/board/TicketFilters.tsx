import { Eye } from 'lucide-react';
import { cn } from 'cn';
import { Button } from '../../components/ui/button';

export const ticketField = 'h-8 min-w-0 rounded-md border border-border/80 bg-surface-canvas px-2 text-[13px] text-foreground';

export function IntentFilters({ includeArchived, onArchiveToggle, className, showIcon = false }: {
  includeArchived: boolean; onArchiveToggle: () => void; className?: string; showIcon?: boolean;
}) {
  return <Button
    type="button"
    variant={showIcon ? 'outline' : 'ghost'}
    size="sm"
    aria-label="显示全部"
    aria-pressed={includeArchived}
    onClick={onArchiveToggle}
    className={cn(
      !showIcon && 'h-7 px-2 text-[13px] font-normal text-muted-foreground hover:bg-surface-container/80',
      className,
      includeArchived && 'border-foreground/25 bg-secondary-container text-on-secondary-container hover:bg-secondary-container hover:text-on-secondary-container',
    )}>
    {showIcon && <Eye className="size-3.5 shrink-0" aria-hidden="true" />}
    <span>显示全部</span>
  </Button>;
}
