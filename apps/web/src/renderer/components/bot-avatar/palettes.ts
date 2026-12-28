import { BOT_AVATAR_COLORS, type BotAvatarColor } from '@wrenyard/protocol/agent';

/** Calibrated light or dark color tokens for one bot avatar palette. */
export interface BotAvatarTone {
  /** Soft tinted tile background. */
  bg: string;
  /** Primary geometric motif color (WCAG AA >= 4.5:1 against `bg`). */
  fg: string;
  /** Secondary geometric accent color (WCAG >= 3:1 against `bg`). */
  accent: string;
  /** Subtle hairline outline separating the tile from canvas surfaces. */
  ring: string;
  /** Solid circular swatch color used inside the palette picker. */
  swatch: string;
}

export interface BotAvatarPalette {
  id: BotAvatarColor;
  label: string;
  light: BotAvatarTone;
  dark: BotAvatarTone;
  /** Static Tailwind classes applying calibrated light/dark tile colors and CSS vars. */
  surfaceClass: string;
  /** Static Tailwind classes applying calibrated light/dark swatch dot color. */
  swatchClass: string;
}

export const BOT_AVATAR_PALETTES: Readonly<Record<BotAvatarColor, BotAvatarPalette>> = {
  slate: {
    id: 'slate',
    label: '石板灰',
    light: { bg: '#edf0f5', fg: '#273449', accent: '#52627a', ring: '#cbd5e1', swatch: '#475569' },
    dark: { bg: '#1c222d', fg: '#d7e0ec', accent: '#8d9db5', ring: '#323e52', swatch: '#94a3b8' },
    surfaceClass:
      'bg-[#edf0f5] text-[#273449] [--bot-avatar-accent:#52627a] [--bot-avatar-ring:#cbd5e1] '
      + 'dark:bg-[#1c222d] dark:text-[#d7e0ec] dark:[--bot-avatar-accent:#8d9db5] dark:[--bot-avatar-ring:#323e52]',
    swatchClass: 'bg-[#475569] dark:bg-[#94a3b8]',
  },
  cobalt: {
    id: 'cobalt',
    label: '钴蓝',
    light: { bg: '#eaf1fd', fg: '#1d4ed8', accent: '#2b5cd9', ring: '#bfd6fb', swatch: '#2563eb' },
    dark: { bg: '#17233b', fg: '#93c5fd', accent: '#60a5fa', ring: '#283f6b', swatch: '#60a5fa' },
    surfaceClass:
      'bg-[#eaf1fd] text-[#1d4ed8] [--bot-avatar-accent:#2b5cd9] [--bot-avatar-ring:#bfd6fb] '
      + 'dark:bg-[#17233b] dark:text-[#93c5fd] dark:[--bot-avatar-accent:#60a5fa] dark:[--bot-avatar-ring:#283f6b]',
    swatchClass: 'bg-[#2563eb] dark:bg-[#60a5fa]',
  },
  emerald: {
    id: 'emerald',
    label: '翡翠绿',
    light: { bg: '#e7f6ef', fg: '#0f6a4b', accent: '#147d59', ring: '#b3e5cf', swatch: '#059669' },
    dark: { bg: '#122922', fg: '#6ee7b7', accent: '#34d399', ring: '#1f4a3d', swatch: '#34d399' },
    surfaceClass:
      'bg-[#e7f6ef] text-[#0f6a4b] [--bot-avatar-accent:#147d59] [--bot-avatar-ring:#b3e5cf] '
      + 'dark:bg-[#122922] dark:text-[#6ee7b7] dark:[--bot-avatar-accent:#34d399] dark:[--bot-avatar-ring:#1f4a3d]',
    swatchClass: 'bg-[#059669] dark:bg-[#34d399]',
  },
  amber: {
    id: 'amber',
    label: '琥珀金',
    light: { bg: '#fdf3dc', fg: '#92400e', accent: '#a1490a', ring: '#f6d899', swatch: '#d97706' },
    dark: { bg: '#2c2112', fg: '#fcd34d', accent: '#f59e0b', ring: '#523b1c', swatch: '#fbbf24' },
    surfaceClass:
      'bg-[#fdf3dc] text-[#92400e] [--bot-avatar-accent:#a1490a] [--bot-avatar-ring:#f6d899] '
      + 'dark:bg-[#2c2112] dark:text-[#fcd34d] dark:[--bot-avatar-accent:#f59e0b] dark:[--bot-avatar-ring:#523b1c]',
    swatchClass: 'bg-[#d97706] dark:bg-[#fbbf24]',
  },
  coral: {
    id: 'coral',
    label: '珊瑚橙',
    light: { bg: '#feede6', fg: '#b53816', accent: '#c8471f', ring: '#f9cbb9', swatch: '#ea580c' },
    dark: { bg: '#301b16', fg: '#fdba94', accent: '#fb8a5b', ring: '#582f25', swatch: '#fb923c' },
    surfaceClass:
      'bg-[#feede6] text-[#b53816] [--bot-avatar-accent:#c8471f] [--bot-avatar-ring:#f9cbb9] '
      + 'dark:bg-[#301b16] dark:text-[#fdba94] dark:[--bot-avatar-accent:#fb8a5b] dark:[--bot-avatar-ring:#582f25]',
    swatchClass: 'bg-[#ea580c] dark:bg-[#fb923c]',
  },
  rose: {
    id: 'rose',
    label: '玫瑰红',
    light: { bg: '#fdecf0', fg: '#be185d', accent: '#d1236c', ring: '#f8c6d5', swatch: '#e11d48' },
    dark: { bg: '#301722', fg: '#fda4af', accent: '#fb7185', ring: '#59263c', swatch: '#fb7185' },
    surfaceClass:
      'bg-[#fdecf0] text-[#be185d] [--bot-avatar-accent:#d1236c] [--bot-avatar-ring:#f8c6d5] '
      + 'dark:bg-[#301722] dark:text-[#fda4af] dark:[--bot-avatar-accent:#fb7185] dark:[--bot-avatar-ring:#59263c]',
    swatchClass: 'bg-[#e11d48] dark:bg-[#fb7185]',
  },
  violet: {
    id: 'violet',
    label: '紫罗兰',
    light: { bg: '#f2edfe', fg: '#6d28d9', accent: '#7c3aed', ring: '#d8c8fc', swatch: '#7c3aed' },
    dark: { bg: '#231a38', fg: '#c4b5fd', accent: '#a78bfa', ring: '#402e66', swatch: '#a78bfa' },
    surfaceClass:
      'bg-[#f2edfe] text-[#6d28d9] [--bot-avatar-accent:#7c3aed] [--bot-avatar-ring:#d8c8fc] '
      + 'dark:bg-[#231a38] dark:text-[#c4b5fd] dark:[--bot-avatar-accent:#a78bfa] dark:[--bot-avatar-ring:#402e66]',
    swatchClass: 'bg-[#7c3aed] dark:bg-[#a78bfa]',
  },
  teal: {
    id: 'teal',
    label: '青碧',
    light: { bg: '#e6f6f5', fg: '#0f6865', accent: '#0d7d78', ring: '#b2e4e1', swatch: '#0d9488' },
    dark: { bg: '#122829', fg: '#5eead4', accent: '#2dd4bf', ring: '#20494b', swatch: '#2dd4bf' },
    surfaceClass:
      'bg-[#e6f6f5] text-[#0f6865] [--bot-avatar-accent:#0d7d78] [--bot-avatar-ring:#b2e4e1] '
      + 'dark:bg-[#122829] dark:text-[#5eead4] dark:[--bot-avatar-accent:#2dd4bf] dark:[--bot-avatar-ring:#20494b]',
    swatchClass: 'bg-[#0d9488] dark:bg-[#2dd4bf]',
  },
  indigo: {
    id: 'indigo',
    label: '靛蓝',
    light: { bg: '#eceefe', fg: '#3730a3', accent: '#4f46e5', ring: '#c7cdfc', swatch: '#4f46e5' },
    dark: { bg: '#1a1e3a', fg: '#a5b4fc', accent: '#818cf8', ring: '#31386b', swatch: '#818cf8' },
    surfaceClass:
      'bg-[#eceefe] text-[#3730a3] [--bot-avatar-accent:#4f46e5] [--bot-avatar-ring:#c7cdfc] '
      + 'dark:bg-[#1a1e3a] dark:text-[#a5b4fc] dark:[--bot-avatar-accent:#818cf8] dark:[--bot-avatar-ring:#31386b]',
    swatchClass: 'bg-[#4f46e5] dark:bg-[#818cf8]',
  },
  sand: {
    id: 'sand',
    label: '暖沙',
    light: { bg: '#f5efe6', fg: '#6b4e2e', accent: '#856139', ring: '#dfd1bd', swatch: '#9a7449' },
    dark: { bg: '#27211a', fg: '#e2cfb6', accent: '#bfa382', ring: '#493d2f', swatch: '#c8ad8c' },
    surfaceClass:
      'bg-[#f5efe6] text-[#6b4e2e] [--bot-avatar-accent:#856139] [--bot-avatar-ring:#dfd1bd] '
      + 'dark:bg-[#27211a] dark:text-[#e2cfb6] dark:[--bot-avatar-accent:#bfa382] dark:[--bot-avatar-ring:#493d2f]',
    swatchClass: 'bg-[#9a7449] dark:bg-[#c8ad8c]',
  },
};

export const BOT_AVATAR_PALETTE_LIST: readonly BotAvatarPalette[] = BOT_AVATAR_COLORS.map(
  (color) => BOT_AVATAR_PALETTES[color],
);
