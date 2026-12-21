const v3Defaults = ['blocked', 'ticket.escalated', 'rsi_update.failed', 'done', 'in_progress', 'in_review', 'channel.bot_message'] as const
const v7Decisions = ['review', 'ticket.escalated', 'rsi_update.failed'] as const
export const notificationKindGroups = {
  decisions: ['review', 'ticket.escalated'],
  system_critical: ['workspace_sync.failed', 'system.resource_brake', 'rsi_update.failed'],
  system_performance: ['system.resource_pressure'],
  tickets: ['done', 'in_review', 'blocked'],
  channel: ['channel.bot_message'],
} as const
export const defaultNotificationKinds = [...notificationKindGroups.decisions, ...notificationKindGroups.system_critical] as const
export const notificationKinds = [...defaultNotificationKinds, ...notificationKindGroups.system_performance,
  ...notificationKindGroups.tickets, ...notificationKindGroups.channel] as const
export type NotificationKind = typeof notificationKinds[number]
// Older clients can still save retired kinds; reading them drops these entries.
type SavedNotificationKind = NotificationKind | 'in_progress' | 'resource.peak'
export const notificationFiltersVersion = 8

export function isNotificationKinds(value: unknown): value is NotificationKind[] {
  return Array.isArray(value) && value.every(kind => notificationKinds.includes(kind))
}

export function isSavedNotificationKinds(value: unknown): value is SavedNotificationKind[] {
  return Array.isArray(value) && isNotificationKinds(value.filter(kind => kind !== 'in_progress' && kind !== 'resource.peak'))
}

export const taskFlowLabels = { in_review: '待验收', blocked: '已阻塞', done: '已完成' } as const
export type TaskFlowKind = keyof typeof taskFlowLabels
export function isTaskFlowKind(kind: unknown): kind is TaskFlowKind {
  return typeof kind === 'string' && Object.hasOwn(taskFlowLabels, kind)
}

/** Map saved events to whole groups, excluding retired events and inherited defaults. */
export function upgradeNotificationFilters(filters?: readonly SavedNotificationKind[], version = 1): NotificationKind[] {
  if (!filters) return [...defaultNotificationKinds]
  const saved = new Set(filters)
  if (version < 4) {
    const previousDefault = version >= 3 ? v3Defaults : v3Defaults.filter(kind =>
      kind !== 'in_progress' && (version === 2 || kind !== 'channel.bot_message'))
    if (saved.size === previousDefault.length && previousDefault.every(kind => saved.has(kind))) return [...defaultNotificationKinds]
    if (saved.has('channel.bot_message')) saved.add('review')
  }
  // In v6, adding channel messages alone did not opt into ticket updates.
  if (version === 6 && v7Decisions.every(kind => saved.has(kind))) saved.delete('done')
  // Previously one switch controlled both decisions and critical system failures.
  if (version < 8 && v7Decisions.some(kind => saved.has(kind))) {
    for (const kind of defaultNotificationKinds) saved.add(kind)
  }
  return Object.values(notificationKindGroups).flatMap(kinds => kinds.some(kind => saved.has(kind)) ? kinds : [])
}

export interface WebNotification {
  id: string
  kind: NotificationKind | 'bot.alert' | 'test'
  title: string
  body: string
  tag: string
  url: string
}

export interface WebPushDelivery {
  outcome: 'accepted' | 'failed' | 'expired' | 'online'
  kind: WebNotification['kind']
  at: string
  status?: number
  code?: string
}

export interface WebPushStatus {
  registered: boolean
  lastDelivery?: WebPushDelivery
}

export const notificationTestTitle = '测试通知'
export const notificationTestBody = '这是一条啾啾工坊测试通知。'
