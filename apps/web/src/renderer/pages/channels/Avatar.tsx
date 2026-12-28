import type { CSSProperties } from 'react';
import type { BotAvatarConfig } from '@wrenyard/protocol/agent';
import { cn } from 'cn';
import { BotAvatar } from '../../components/bot-avatar';

export function initials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';
  const words = trimmed.split(/[\s_-]+/).filter(Boolean);
  const first = [...(words[0] ?? trimmed)][0] ?? '?';
  const second = words.length > 1 ? [...words[1]][0] : /^[\p{Script=Latin}\d]/u.test(first) ? [...trimmed][1] : undefined;
  return `${first}${second ?? ''}`.toUpperCase();
}

/** Decorative identity tile: hidden from assistive technology, the author name carries the identity. */
export function Avatar({ id, name, kind, size = 'md', avatar, primary, className, style }: {
  id: string;
  name: string;
  kind: 'user' | 'bot' | 'system';
  size?: 'sm' | 'md';
  avatar?: BotAvatarConfig;
  primary?: boolean;
  className?: string;
  style?: CSSProperties;
}) {
  if (kind === 'bot') {
    return <BotAvatar bot={{ id, name, avatar, primary }} size={size} className={className} style={style} />;
  }
  const box = size === 'sm' ? 'size-5 rounded-md text-[9px]' : 'size-8 rounded-lg text-[11px]';
  if (kind === 'user') {
    return <span aria-hidden="true" className={cn('inline-flex shrink-0 select-none items-center justify-center bg-foreground font-semibold text-background', box, className)}>
      {name === 'user' || name === '你' ? '我' : initials(name)}
    </span>;
  }
  return <span aria-hidden="true" style={style} className={cn('relative inline-flex shrink-0 select-none items-center justify-center border border-border bg-surface-container font-semibold text-muted-foreground', box, className)}>
    {initials(name)}
  </span>;
}
