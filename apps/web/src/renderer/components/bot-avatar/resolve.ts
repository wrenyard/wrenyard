import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  type BotAvatarColor,
  type BotAvatarConfig,
  type BotAvatarShape,
} from '@wrenyard/protocol/agent';

/** Minimal bot identity needed to resolve a themed geometric avatar. */
export interface BotAvatarSubject {
  id: string;
  name?: string;
  avatar?: BotAvatarConfig | null;
  primary?: boolean;
}

/** Default avatar for the system primary bot when no explicit avatar is configured. */
export const DEFAULT_PRIMARY_BOT_AVATAR: Readonly<BotAvatarConfig> = {
  shape: 'wren',
  color: 'slate',
};

const VALID_SHAPES: ReadonlySet<string> = new Set(BOT_AVATAR_SHAPES);
const VALID_COLORS: ReadonlySet<string> = new Set(BOT_AVATAR_COLORS);

export function isBotAvatarShape(value: unknown): value is BotAvatarShape {
  return typeof value === 'string' && VALID_SHAPES.has(value);
}

export function isBotAvatarColor(value: unknown): value is BotAvatarColor {
  return typeof value === 'string' && VALID_COLORS.has(value);
}

export function isBotAvatarConfig(value: unknown): value is BotAvatarConfig {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return isBotAvatarShape(candidate.shape) && isBotAvatarColor(candidate.color);
}

/** Deterministic 32-bit FNV-1a hash over UTF-16 code units. */
function hashString(input: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Resolve one bot's visual avatar config:
 * 1. Explicit valid `bot.avatar` always wins.
 * 2. System primary bot (`primary === true`) defaults to `wren` + `slate`.
 * 3. Every other bot maps deterministically from `bot.id` to a harmonious `(shape, color)` pair.
 */
export function resolveBotAvatar(bot: BotAvatarSubject): BotAvatarConfig {
  if (isBotAvatarConfig(bot.avatar)) {
    return { shape: bot.avatar.shape, color: bot.avatar.color };
  }
  if (bot.primary === true) {
    return { ...DEFAULT_PRIMARY_BOT_AVATAR };
  }
  const key = bot.id.trim();
  const shapeIndex = hashString(`shape:${key}`) % BOT_AVATAR_SHAPES.length;
  const colorIndex = hashString(`color:${key}`) % BOT_AVATAR_COLORS.length;
  return {
    shape: BOT_AVATAR_SHAPES[shapeIndex]!,
    color: BOT_AVATAR_COLORS[colorIndex]!,
  };
}
