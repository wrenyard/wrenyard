/**
 * Pure inline SVG platform icons for external connectors (`telegram`, `wecom`,
 * `slack`, `discord`) with an automatic `generic` fallback for unknown platforms.
 *
 * Zero external network dependencies; supports both `brand` and monochrome
 * `mono` (`currentColor`) variants across light and dark themes.
 */
import type { SVGProps } from 'react';
import { cn } from 'cn';

export type KnownPlatformIconId = 'telegram' | 'wecom' | 'slack' | 'discord';
export type PlatformIconId = KnownPlatformIconId | 'generic';
export type PlatformIconSize = 'sm' | 'md' | 'lg';
export type PlatformIconVariant = 'brand' | 'mono';

export const PLATFORM_ICON_SIZES: Readonly<Record<PlatformIconSize, number>> = {
  sm: 16,
  md: 20,
  lg: 24,
};

const PLATFORM_ALIASES: Readonly<Record<string, KnownPlatformIconId>> = {
  telegram: 'telegram',
  tg: 'telegram',
  wecom: 'wecom',
  'wechat-work': 'wecom',
  wechat_work: 'wecom',
  wechatwork: 'wecom',
  wxwork: 'wecom',
  qywx: 'wecom',
  企业微信: 'wecom',
  slack: 'slack',
  discord: 'discord',
};

/** Normalize a platform identifier or display alias into a known `PlatformIconId` (or `'generic'`). */
export function resolvePlatformIconId(platform?: string | null): PlatformIconId {
  if (!platform) return 'generic';
  const normalized = platform.trim().toLowerCase();
  if (!normalized) return 'generic';
  return PLATFORM_ALIASES[normalized] ?? 'generic';
}

export interface PlatformIconProps extends Omit<SVGProps<SVGSVGElement>, 'children'> {
  /** External connector platform identifier (`telegram`, `wecom`, `slack`, `discord`, or unknown -> `generic`). */
  platform?: string | null;
  /** Visual size preset (`sm` = 16px, `md` = 20px, `lg` = 24px). Defaults to `'md'`. */
  size?: PlatformIconSize;
  /** Color mode: `'brand'` renders brand palette fills; `'mono'` renders `currentColor` only. Defaults to `'brand'`. */
  variant?: PlatformIconVariant;
  /**
   * Optional accessible label. Provide when the icon replaces visible platform text;
   * omit when the platform label is already rendered next to the icon.
   */
  label?: string;
}

const SLACK_PATHS = {
  red: 'M6 15a2 2 0 1 1-2-2h2v2zm1 0a2 2 0 1 1 4 0v5a2 2 0 1 1-4 0v-5z',
  blue: 'M9 6a2 2 0 1 1 2-2v2H9zm0 1a2 2 0 1 1 0 4H4a2 2 0 1 1 0-4h5z',
  green: 'M18 9a2 2 0 1 1 2 2h-2V9zm-1 0a2 2 0 1 1-4 0V4a2 2 0 1 1 4 0v5z',
  yellow: 'M15 18a2 2 0 1 1-2 2v-2h2zm0-1a2 2 0 1 1 0-4h5a2 2 0 1 1 0 4h-5z',
} as const;

const DISCORD_PATH =
  'M19.73 4.87a18.2 18.2 0 0 0-4.6-1.44c-.21.4-.4.8-.58 1.21-1.69-.25-3.4-.25-5.1 0-.18-.41-.37-.82-.59-1.2-1.6.27-3.14.75-4.6 1.43A19.04 19.04 0 0 0 .96 17.7a18.43 18.43 0 0 0 5.63 2.87c.46-.62.86-1.28 1.2-1.98-.65-.25-1.29-.55-1.9-.92.17-.12.32-.24.47-.37 3.58 1.7 7.7 1.7 11.28 0l.46.37c-.6.36-1.25.67-1.9.92.35.7.75 1.35 1.2 1.98 2.03-.63 3.94-1.6 5.64-2.87.47-4.87-.78-9.09-3.3-12.83ZM8.3 15.12c-1.1 0-2-1.02-2-2.27 0-1.24.88-2.26 2-2.26s2.02 1.02 2 2.26c0 1.25-.89 2.27-2 2.27Zm7.4 0c-1.1 0-2-1.02-2-2.27 0-1.24.88-2.26 2-2.26s2.02 1.02 2 2.26c0 1.25-.88 2.27-2 2.27Z';

function renderGlyph(id: PlatformIconId, variant: PlatformIconVariant) {
  switch (id) {
    case 'telegram':
      if (variant === 'mono') {
        return (
          <path
            fill="currentColor"
            d="M20.66 4.78c.24-.97-.36-1.36-1.02-1.11L3.36 9.95c-1.11.43-1.1 1.05-.2 1.33l4.17 1.3 9.67-6.1c.46-.28.88-.13.53.18l-7.83 7.07-.3 4.39c.44 0 .63-.2.88-.44l2.11-2.05 4.39 3.24c.8.44 1.38.22 1.58-.74l2.3-13.35z"
          />
        );
      }
      return (
        <>
          <circle cx="12" cy="12" r="11" fill="#229ED9" />
          <path
            fill="#FFFFFF"
            d="M17.55 6.85c.18-.76-.27-1.06-.78-.87L5.35 10.38c-.78.3-.77.74-.14.94l2.92.91 6.77-4.27c.32-.2.61-.09.37.13l-5.48 4.95-.21 3.07c.31 0 .44-.14.61-.31l1.48-1.43 3.07 2.27c.56.31.97.15 1.11-.52l1.7-9.27z"
          />
        </>
      );
    case 'wecom':
      if (variant === 'mono') {
        return (
          <>
            <path
              fill="none"
              stroke="currentColor"
              strokeWidth="1.65"
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M16.95 9.1C16.7 5.7 13.45 3.1 9.5 3.1 5.41 3.1 2.1 5.98 2.1 9.54c0 1.98 1.04 3.76 2.68 4.94l-.7 2.44 2.86-1.27c.64.16 1.32.26 2.02.29"
            />
            <circle cx="6.8" cy="8.9" r="0.95" fill="currentColor" />
            <circle cx="11.1" cy="8.9" r="0.95" fill="currentColor" />
            <path
              fill="none"
              stroke="currentColor"
              strokeWidth="1.65"
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M15.5 9.3c-3.53 0-6.4 2.42-6.4 5.4s2.87 5.4 6.4 5.4c.77 0 1.5-.12 2.18-.32l2.54 1.11-.63-2.14c1.4-.97 2.31-2.43 2.31-4.05 0-2.98-2.87-5.4-6.4-5.4z"
            />
            <circle cx="13.5" cy="14.7" r="0.95" fill="currentColor" />
            <circle cx="17.5" cy="14.7" r="0.95" fill="currentColor" />
          </>
        );
      }
      return (
        <>
          <path
            fill="#2B7DE9"
            d="M9.5 3C5.36 3 2 5.91 2 9.5c0 2.02 1.06 3.82 2.72 5.01L4 17l2.9-1.29c.82.2 1.69.31 2.6.31 4.14 0 7.5-2.91 7.5-6.52S13.64 3 9.5 3z"
          />
          <circle cx="6.8" cy="8.8" r="1" fill="#FFFFFF" />
          <circle cx="11.2" cy="8.8" r="1" fill="#FFFFFF" />
          <path
            fill="#07C160"
            d="M15.5 9.2c-3.59 0-6.5 2.46-6.5 5.5s2.91 5.5 6.5 5.5c.78 0 1.52-.12 2.21-.33L20.3 21l-.64-2.18c1.42-.99 2.34-2.47 2.34-4.12 0-3.04-2.91-5.5-6.5-5.5z"
          />
          <circle cx="13.5" cy="14.7" r="0.95" fill="#FFFFFF" />
          <circle cx="17.5" cy="14.7" r="0.95" fill="#FFFFFF" />
        </>
      );
    case 'slack':
      if (variant === 'mono') {
        return (
          <>
            <path fill="currentColor" d={SLACK_PATHS.red} />
            <path fill="currentColor" d={SLACK_PATHS.blue} />
            <path fill="currentColor" d={SLACK_PATHS.green} />
            <path fill="currentColor" d={SLACK_PATHS.yellow} />
          </>
        );
      }
      return (
        <>
          <path fill="#E01E5A" d={SLACK_PATHS.red} />
          <path fill="#36C5F0" d={SLACK_PATHS.blue} />
          <path fill="#2EB67D" d={SLACK_PATHS.green} />
          <path fill="#ECB22E" d={SLACK_PATHS.yellow} />
        </>
      );
    case 'discord':
      return (
        <path
          fill={variant === 'mono' ? 'currentColor' : '#5865F2'}
          fillRule="evenodd"
          d={DISCORD_PATH}
        />
      );
    case 'generic':
      if (variant === 'mono') {
        return (
          <g fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <path d="M9 4.5V8M15 4.5V8" />
            <path d="M6.5 8H17.5V11A5.5 5.5 0 0 1 12 16.5A5.5 5.5 0 0 1 6.5 11V8Z" />
            <path d="M12 16.5V20" />
          </g>
        );
      }
      return (
        <>
          <rect x="2" y="2" width="20" height="20" rx="6" fill="currentColor" fillOpacity="0.12" />
          <g fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
            <path d="M9.5 5.5V8.5M14.5 5.5V8.5" />
            <path d="M7.5 8.5H16.5V11A4.5 4.5 0 0 1 12 15.5A4.5 4.5 0 0 1 7.5 11V8.5Z" />
            <path d="M12 15.5V18.5" />
          </g>
        </>
      );
  }
}

export function PlatformIcon({
  platform,
  size = 'md',
  variant = 'brand',
  label,
  className,
  ...props
}: PlatformIconProps) {
  const iconId = resolvePlatformIconId(platform);
  const px = PLATFORM_ICON_SIZES[size];
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width={px}
      height={px}
      data-platform-icon={iconId}
      data-platform-variant={variant}
      data-platform-size={size}
      role={label ? 'img' : undefined}
      aria-label={label || undefined}
      aria-hidden={label ? undefined : true}
      focusable="false"
      className={cn('inline-block shrink-0', className)}
      {...props}
    >
      {renderGlyph(iconId, variant)}
    </svg>
  );
}
