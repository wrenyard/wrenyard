import { Check } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { cn } from 'cn';

export type StatusTone = 'idle' | 'active' | 'running' | 'warning' | 'danger' | 'success' | 'muted';

const dotClass: Record<Exclude<StatusTone, 'success'>, string> = {
  idle: 'outline -outline-offset-1 outline-muted-foreground',
  active: 'bg-success',
  running: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-destructive',
  muted: 'bg-muted-foreground/50',
};

export function StatusDot({ tone, className, 'aria-label': label, ...props }: ComponentProps<'span'> & { tone: StatusTone }) {
  return <span {...props} role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}
    data-status-dot="" data-live={tone === 'running' || undefined}
    className={cn('inline-flex shrink-0 items-center justify-center', tone === 'success' ? 'size-[13px] text-success' : ['size-1.5 rounded-full', dotClass[tone]], className)}>
    {tone === 'success' && <Check size={13} />}
  </span>;
}

export function StatusLabel({ tone, label, className }: { tone: StatusTone; label: ReactNode; className?: string }) {
  return <span className={cn('inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground', className)}>
    <StatusDot tone={tone} />{label}
  </span>;
}
