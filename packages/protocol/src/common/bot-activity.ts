/**
 * Bot working activity, shared by channels, threads, direct messages and
 * ticket discussions.
 *
 * A working Bot exposes only whether it is typing or whether its turn failed.
 * Internal phases, tool names, tool arguments and reasoning stay inside the
 * daemon.
 */

export const BOT_ACTIVITY_STATUSES = ['typing', 'failed'] as const
export type BotActivityStatus = (typeof BOT_ACTIVITY_STATUSES)[number]

export interface BotActivity {
  readonly botId: string
  readonly status: BotActivityStatus
  /** Set while `failed`: the user-facing reason. */
  readonly error?: string
  readonly startedAt: string
  readonly updatedAt: string
}

/**
 * The one user-facing text of a Bot activity.
 * Any status other than `failed` (including legacy phase values from older
 * peers) is presented as typing.
 */
export function botActivityLabel(activity: { status: string; error?: string }): string {
  if (activity.status === 'failed') return `回复失败：${activity.error || '未知错误'}`
  return '正在输入…'
}
