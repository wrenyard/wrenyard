import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/tooltip';
import { useShellLayout } from '../../lib/layout';

const iconButtonClass = 'relative inline-flex shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors outline-none hover:bg-surface-container hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/30 disabled:opacity-50';
const iconButtonWideClass = 'size-7 [&>svg]:size-[13px] [@media(hover:none)]:size-11 [@media(hover:none)]:[&>svg]:size-4';
const iconButtonTouchClass = 'size-11 [&>svg]:size-4';

/** An icon button at the right edge of an intent tree row. Its name stays the same for readers; the tip says what the button does now. */
export function IntentIconButton({ label, description, className, children, ...button }: {
  label: string; description: string; className?: string; children: ReactNode;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'children' | 'aria-label' | 'aria-description'>) {
  const compact = useShellLayout() === 'compact';
  return <Tooltip>
    <TooltipTrigger render={<button type="button" aria-label={label} aria-description={description}
      className={cn(iconButtonClass, compact ? iconButtonTouchClass : iconButtonWideClass, className)} {...button} />}>
      {children}
    </TooltipTrigger>
    <TooltipContent>{description}</TooltipContent>
  </Tooltip>;
}

export function useIntentMutation(generation: number, key: string) {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: (run: () => Promise<unknown>) => run(), retry: false,
    onError: async error => (await import('../../lib/notify')).toast(error.message, { level: 'error' }),
    onSettled: () => Promise.all([['intent-tree'], ['ticket', key], ['ticket-evidence-record', key], ['messages'], ['tickets'], ['channels']].map(suffix =>
      cache.invalidateQueries({ queryKey: ['workspace', generation, ...suffix], exact: suffix[0] === 'ticket' }))),
  });
}
