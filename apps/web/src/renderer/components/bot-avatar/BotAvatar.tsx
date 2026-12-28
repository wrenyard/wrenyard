import type { CSSProperties } from 'react';
import { cn } from 'cn';
import { BOT_AVATAR_PALETTES } from './palettes';
import { resolveBotAvatar, type BotAvatarSubject } from './resolve';
import { BOT_AVATAR_SHAPE_GLYPHS } from './shapes';

export type BotAvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

export interface BotAvatarProps {
  bot: BotAvatarSubject;
  size?: BotAvatarSize;
  className?: string;
  style?: CSSProperties;
  /** Semantic accessible label. Omit to render as decorative (`aria-hidden="true"`). */
  label?: string;
}

const SIZE_CLASSES: Readonly<Record<BotAvatarSize, string>> = {
  xs: 'size-4 rounded-sm',
  sm: 'size-5 rounded-md',
  md: 'size-8 rounded-lg',
  lg: 'size-12 rounded-[10px]',
  xl: 'size-16 rounded-[12px]',
};

/**
 * Shared Wrenyard geometric bot avatar tile.
 * Uses pure vector `viewBox="0 0 32 32"` shapes with light/dark calibrated palettes
 * and deterministic fallback when no explicit avatar config is present.
 */
export function BotAvatar({ bot, size = 'md', className, style, label }: BotAvatarProps) {
  const resolved = resolveBotAvatar(bot);
  const palette = BOT_AVATAR_PALETTES[resolved.color];
  const renderGlyph = BOT_AVATAR_SHAPE_GLYPHS[resolved.shape];
  const decorative = label === undefined;

  return (
    <span
      data-bot-avatar=""
      data-avatar-shape={resolved.shape}
      data-avatar-color={resolved.color}
      data-avatar-size={size}
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative ? true : undefined}
      style={style}
      className={cn(
        'inline-flex shrink-0 select-none items-center justify-center overflow-hidden',
        'outline-1 -outline-offset-1 outline-[var(--bot-avatar-ring)]',
        SIZE_CLASSES[size],
        palette.surfaceClass,
        className,
      )}
    >
      <svg
        viewBox="0 0 32 32"
        width="32"
        height="32"
        aria-hidden="true"
        focusable="false"
        className="size-full shrink-0"
      >
        {renderGlyph()}
      </svg>
    </span>
  );
}
