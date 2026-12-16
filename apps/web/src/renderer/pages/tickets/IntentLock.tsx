import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Lock, LockOpen } from 'lucide-react';
import { cn } from 'cn';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/tooltip';
import { useConfirm } from '../../hooks/use-confirm';
import { useShellLayout } from '../../lib/layout';

type Node = Pick<WorkspaceResult<'ticket.get'>, 'key' | 'type' | 'lock'>;

const controlClass = 'inline-flex h-7 shrink-0 items-center justify-center text-muted-foreground';
// Sync and lock share one quiet square: no border and no resting background, a container tint on hover and a
// primary halo on keyboard focus. The square is 28px around a 14px icon, and 44px around a 16px icon where a
// finger does the pointing, which is the compact layout or a touch screen.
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

export function useIntentMutation(generation: number, key: string, refresh?: () => Promise<unknown>) {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: (run: () => Promise<unknown>) => run(), retry: false,
    // A stale decision commits its expiration before reporting an error. Keep the notice after its card disappears.
    onError: async error => (await import('../../lib/notify')).toast(error.message, { level: 'error' }),
    onSettled: () => {
      const queries = [['intent-tree'], ['ticket', key], ['messages']];
      if (!refresh) queries.push(['tickets'], ['channels']);
      return Promise.all([refresh?.(), ...queries.map(suffix =>
        cache.invalidateQueries({ queryKey: ['workspace', generation, ...suffix], exact: suffix[0] === 'ticket' }))]);
    },
  });
}

export function IntentLock({ api, generation, node, variant }: {
  api: WorkspaceBridge['ticket']; generation: number; node: Node; variant?: 'tree';
}) {
  const mutation = useIntentMutation(generation, node.key);
  const confirm = useConfirm();
  const compact = useShellLayout() === 'compact';
  if (node.type !== 'story') return null;
  const locked = Boolean(node.lock);
  const action = locked ? '解锁' : '锁定';
  const label = `${action} ${node.key}`;
  async function toggle() {
    if (await confirm({ title: `${label}？`, confirmLabel: `确认${action}`, description: locked
      ? '解锁后，PM Bot 可以再次提交修改提案。' : '锁定后，Bot 无法更改需求，待处理提案将过期。执行和测试仍可继续。' })) {
      mutation.mutate(() => api.lock({ key: node.key, locked: !locked }));
    }
  }
  const Icon = locked ? Lock : LockOpen;
  if (variant === 'tree') return <IntentIconButton label={label} description={locked ? '已锁定。解锁后，PM Bot 可以再次提交修改提案。' : '未锁定。锁定后，Bot 无法更改需求，待处理提案将过期。'}
    aria-pressed={locked} disabled={mutation.isPending} onClick={toggle}>
    <Icon className={locked ? 'text-foreground/70' : undefined} aria-hidden="true" />
  </IntentIconButton>;
  return <button type="button" aria-label={label} title={label} aria-pressed={locked} disabled={mutation.isPending} onClick={toggle}
    className={cn(compact ? 'size-11' : 'w-7', 'disabled:opacity-50', controlClass, 'rounded-sm hover:bg-surface-container')}>
    {locked ? <span aria-hidden="true">🔒</span> : <Icon size={15} aria-hidden="true" />}
  </button>;
}
