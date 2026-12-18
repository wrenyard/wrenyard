import { cn } from 'cn';

export const ticketField = 'h-8 min-w-0 rounded-md border border-border/80 bg-surface-canvas px-2 text-[13px] text-foreground';

export function IntentFilters({ includeArchived, onArchiveToggle }: {
  includeArchived: boolean; onArchiveToggle: () => void;
}) {
  return <button type="button" aria-label="显示已归档" aria-pressed={includeArchived} onClick={onArchiveToggle}
    className={cn('h-7 rounded-md px-2 text-[13px] text-muted-foreground hover:bg-surface-container/80',
      includeArchived && 'bg-secondary-container text-on-secondary-container hover:bg-secondary-container')}>
    显示已归档
  </button>;
}
