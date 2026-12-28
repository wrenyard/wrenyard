/**
 * Shared group conversation.
 *
 * Bots and the user share one transcript. This module owns the wire type of a
 * transcript entry, the stable source key that makes a bot reply publish
 * exactly once, the mention rules, and the guidance every bot is given about
 * the group. It holds no daemon state and imports no UI code, so the
 * kernel and the protocol layer can share the same rules.
 */

export type { GroupMessage } from '@wrenyard/protocol/agent'
import type { ChannelMessage, ChannelRecord } from '@wrenyard/protocol/channel'

/** Maximum number of bot-to-bot handoffs after the initial user wake. */
export const MAX_RELAY_HOPS = 4

export function channelTargets(channel: ChannelRecord, message: ChannelMessage, roster: readonly GroupBot[], hops: number): string[] {
  if (message.authorKind === 'system' && (message.authorId === 'system' || message.authorId === 'ticket-board') &&
    message.threadRootId && message.id === `${message.threadRootId}-result`) {
    return roster.some(bot => bot.enabled && bot.id === channel.ownerBotId) ? [channel.ownerBotId] : []
  }
  if (message.authorKind === 'system' || hops > MAX_RELAY_HOPS) return []
  const members = roster.filter(bot => channel.memberBotIds.includes(bot.id) || bot.id === channel.ownerBotId)
  const mentioned = parseMentions(message.text, members, { selfId: message.authorKind === 'bot' ? message.authorId : undefined })
  if (mentioned.length || message.authorKind === 'bot') return mentioned
  return members.some(bot => bot.enabled && bot.id === channel.ownerBotId) ? [channel.ownerBotId] : []
}

/**
 * The stable dedup key of one bot ledger reply: the context session and the
 * ledger event sequence it came from. A replayed ledger can never publish the
 * same reply twice.
 */
export function groupSourceKey(sessionId: string, seq: number): string {
  return `${sessionId}:${seq}`
}

/** One bot as mention resolution sees it. Only enabled bots are addressable. */
export interface GroupBot {
  id: string
  name: string
  enabled: boolean
}

/** A project owner can answer a request in place or address the whole channel. */
export function projectChannelGuidance(root: string, threadRootId: string): string {
  return `Follow up on this request in its thread by default. Use your final reply or message(to: "#${root}:${threadRootId}"). For a channel-wide announcement, summary or proactive reminder, you may use message(to: "#${root}").`
}

/**
 * What every bot is told about the group. Replies and questions land in the
 * shared transcript, and a peer is addressed with `@id` or `@name`.
 */
export const GROUP_PROMPT_GUIDANCE = [
  'You are in a shared group conversation with the user and every other bot.',
  'Every reply you send and every question you ask is visible to the whole group, not only to the person who woke you.',
  'Address another bot in your reply with @id or @name; that bot is woken with your message.',
  'Mention one bot once, and never mention yourself.',
].join(' ')

/**
 * Characters that continue an alias on either side. Latin letters, every
 * decimal digit, `_` and `-` continue a name; CJK, other scripts, whitespace,
 * and punctuation delimit it, so `请@pm，` addresses `pm` while `@pmx` does not.
 */
const ALIAS_CONTINUATION = /[\p{Script=Latin}\p{N}_-]/u

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function continuesAlias(char: string | undefined): boolean {
  return char !== undefined && ALIAS_CONTINUATION.test(char)
}

interface Alias {
  text: string
  botId?: string
  /** Id aliases resolve before display names at equal length. */
  order: number
  pattern: RegExp
}

function aliasOf(text: string, botId: string | undefined, order: number): Alias {
  return {
    text,
    botId,
    order,
    // Escaped, case-insensitive and Unicode aware: the alias must end at a
    // delimiter rather than inside a longer word.
    pattern: new RegExp(`^${escapeRegExp(text)}(?![\\p{Script=Latin}\\p{N}_-])`, 'iu'),
  }
}

/**
 * Build the resolvable aliases of one roster: bot ids first, then unique
 * display names. A display name shared by more than one enabled bot is left
 * out on purpose; its bots stay reachable by id and no mention silently picks
 * one of them. Sorting longest first makes `@design-auditor` beat `@design`.
 */
function aliasesOf(roster: readonly GroupBot[]): Alias[] {
  const enabled = roster.filter(bot => bot.enabled && bot.id !== '')
  const nameCounts = new Map<string, number>()
  for (const bot of enabled) {
    const name = bot.name.trim()
    if (name === '') continue
    const key = name.toLowerCase()
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1)
  }
  const aliases = new Map<string, Alias>()
  const add = (text: string, botId: string, order: number): void => {
    const alias = text.trim()
    if (alias === '') return
    const key = alias.toLowerCase()
    if (aliases.has(key)) return
    if (order !== 0 && (nameCounts.get(key) ?? 0) > 1) return
    aliases.set(key, aliasOf(alias, botId, order))
  }
  for (const bot of enabled) add(bot.id, bot.id, 0)
  for (const bot of enabled) add(bot.name, bot.id, 1)
  return [...aliases.values()].sort((left, right) =>
    right.text.length - left.text.length
    || left.order - right.order
    || left.text.localeCompare(right.text))
}

/**
 * Resolve every `@alias` of one text against the enabled roster, in the order
 * the mentions appear. Ids are tried before display names, aliases resolve
 * longest first, duplicates collapse, and `selfId` is dropped so a bot never
 * wakes itself by naming itself in its own reply.
 */
export function parseMentions(
  text: string,
  roster: readonly GroupBot[],
  options: { selfId?: string } = {},
): string[] {
  const aliases = aliasesOf(roster)
  if (aliases.length === 0) return []
  const resolved: string[] = []
  const seen = new Set<string>()
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '@') continue
    if (continuesAlias(index === 0 ? undefined : text[index - 1])) continue
    const rest = text.slice(index + 1)
    const alias = aliases.find(candidate => candidate.pattern.test(rest))
    if (alias === undefined) continue
    // Move past `@` and the alias; the loop then moves past its delimiter.
    index += alias.text.length
    if (alias.botId === undefined) continue
    if (alias.botId === options.selfId) continue
    if (seen.has(alias.botId)) continue
    seen.add(alias.botId)
    resolved.push(alias.botId)
  }
  return resolved
}
