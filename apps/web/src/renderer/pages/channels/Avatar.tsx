import type { CSSProperties } from 'react';
import { Bot } from 'lucide-react';
import { cn } from 'cn';

export function initials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';
  const words = trimmed.split(/[\s_-]+/).filter(Boolean);
  const first = [...(words[0] ?? trimmed)][0] ?? '?';
  const second = words.length > 1 ? [...words[1]][0] : /^[\p{Script=Latin}\d]/u.test(first) ? [...trimmed][1] : undefined;
  return `${first}${second ?? ''}`.toUpperCase();
}

/** Decorative identity tile: hidden from assistive technology, the author name carries the identity. */
export function Avatar({ name, kind, size = 'md', className, style }: {
  id: string; name: string; kind: 'user' | 'bot' | 'system'; size?: 'sm' | 'md'; className?: string; style?: CSSProperties;
}) {
  const box = size === 'sm' ? 'size-5 rounded-md text-[9px]' : 'size-8 rounded-lg text-[11px]';
  if (kind === 'user') {
    return <span aria-hidden="true" className={cn('inline-flex shrink-0 select-none items-center justify-center bg-foreground font-semibold text-background', box, className)}>
      {name === 'user' || name === '你' ? '我' : initials(name)}
    </span>;
  }
  return <span aria-hidden="true" style={style} className={cn('relative inline-flex shrink-0 select-none items-center justify-center border border-border bg-surface-container font-semibold text-muted-foreground', box, className)}>
    {initials(name)}
    {kind === 'bot' && size === 'md' && <span className="absolute -right-1 -bottom-1 inline-flex size-3.5 items-center justify-center rounded-md bg-surface-canvas border border-border text-muted-foreground">
      <Bot className="size-[13px]" aria-hidden="true" />
    </span>}
  </span>;
}
