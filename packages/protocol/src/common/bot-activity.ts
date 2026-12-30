/**
 * Bot working activity, shared by channels, threads, direct messages and
 * ticket discussions.
 *
 * A working Bot exposes whether it is working (optionally with a concise,
 * user-facing action phrase in `detail`) or whether its turn failed.
 * Internal tool names, raw arguments, sensitive paths and reasoning stay
 * inside the daemon.
 */

export const BOT_ACTIVITY_STATUSES = ['typing', 'failed'] as const
export type BotActivityStatus = (typeof BOT_ACTIVITY_STATUSES)[number]

export interface BotActivity {
  readonly botId: string
  readonly status: BotActivityStatus
  /** Set while working: optional user-facing phrase describing the current action. */
  readonly detail?: string
  /** Set while `failed`: the user-facing reason. */
  readonly error?: string
  readonly startedAt: string
  readonly updatedAt: string
}

/**
 * The user-facing text of a Bot activity.
 * Any status other than `failed` (including legacy phase values from older
 * peers) prefers a non-empty `detail` phrase and falls back to typing.
 */
export function botActivityLabel(activity: { status: string; detail?: string; error?: string }): string {
  if (activity.status === 'failed') return `回复失败：${activity.error || '未知错误'}`
  const detail = typeof activity.detail === 'string' ? activity.detail.replace(/\s+/g, ' ').trim() : ''
  return detail || '正在输入…'
}
