import type { BotAvatarConfig } from '@wrenyard/protocol/agent';
import type { AgentStatus } from '../../shell-contract';

/** Minimal bot summary shape rendered in desktop and mobile entry lists. */
export interface BotListEntry {
  id: string;
  name: string;
  avatar?: BotAvatarConfig;
  primary?: boolean;
  pinned?: boolean;
  status?: AgentStatus;
  enabled?: boolean;
}

/**
 * Order bots within one section: primary bot first, then display name
 * using Simplified Chinese collation (`zh-Hans-CN`).
 */
export function compareBotEntries(
  left: Pick<BotListEntry, 'name' | 'primary'>,
  right: Pick<BotListEntry, 'name' | 'primary'>,
): number {
  const leftPrimary = left.primary === true ? 0 : 1;
  const rightPrimary = right.primary === true ? 0 : 1;
  if (leftPrimary !== rightPrimary) return leftPrimary - rightPrimary;
  return left.name.localeCompare(right.name, 'zh-Hans-CN');
}

/**
 * Partition bots into pinned (`pinned === true`) and unpinned groups,
 * each sorted by {@link compareBotEntries}.
 */
export function partitionBotEntries<T extends Pick<BotListEntry, 'name' | 'primary' | 'pinned'>>(
  bots: readonly T[] | undefined,
): { pinned: T[]; unpinned: T[] } {
  if (!bots || bots.length === 0) return { pinned: [], unpinned: [] };
  const pinned: T[] = [];
  const unpinned: T[] = [];
  for (const bot of bots) {
    if (bot.pinned === true) pinned.push(bot);
    else unpinned.push(bot);
  }
  pinned.sort(compareBotEntries);
  unpinned.sort(compareBotEntries);
  return { pinned, unpinned };
}
