import { expect, it } from 'vitest'
import { defaultNotificationKinds, isSavedNotificationKinds, notificationFiltersVersion, notificationKinds, upgradeNotificationFilters } from '../src/web-push.ts'

const decisions = ['review', 'ticket.escalated'] as const
const critical = ['workspace_sync.failed', 'system.resource_brake', 'rsi_update.failed'] as const
const outcomes = ['story.done', 'bug.done'] as const
const defaults = [...decisions, ...critical, ...outcomes] as const
const tickets = ['done', 'blocked'] as const
const channel = 'channel.bot_message'
const v1 = ['ticket.escalated', 'rsi_update.failed', ...tickets, 'in_review'] as const
const v7 = [...decisions, 'rsi_update.failed'] as const
const v6 = [...v7, 'done'] as const

it('defaults new subscriptions to decisions, critical failures and outcomes', () => {
  expect(notificationFiltersVersion).toBe(9)
  expect(defaultNotificationKinds).toEqual(defaults)
  expect(upgradeNotificationFilters()).toEqual(defaults)
})

it.each([
  [1, v1],
  [2, [...v1, channel]],
  [3, [...v1, channel, 'in_progress']],
  [4, v7],
  [5, [...v7, 'resource.peak']],
  [6, ['done', ...v7, 'done']],
  [7, v7],
  [8, [...decisions, ...critical]],
] as const)('migrates the v%i default set to the current defaults', (version, filters) => {
  expect(upgradeNotificationFilters(filters, version)).toEqual(defaults)
})

it.each([
  [3, [channel], [...defaults, channel]],
  [4, ['done', 'in_progress', channel], [...tickets, channel]],
  [5, ['resource.peak'], []],
  [5, v6, [...defaults, ...tickets]],
  [6, [...v6, channel], [...defaults, channel]],
  [6, [...v6, 'blocked'], [...defaults, ...tickets]],
  [6, ['in_review'], tickets],
  [6, ['done'], tickets],
  [6, [channel], [channel]],
  [6, ['review'], defaults],
  [6, [], []],
  [7, [...v7, channel], [...defaults, channel]],
  [7, [...tickets, channel], [...tickets, channel]],
  [7, ['in_review'], tickets],
  [7, [], []],
  // ST-5: a device that saved the retired kind keeps its ticket activity group.
  [8, ['done', 'in_review', 'blocked'], tickets],
  [8, ['in_review'], tickets],
  [8, [], []],
  [8, decisions, [...decisions, ...outcomes]],
  [9, decisions, decisions],
  [9, ['story.done'], outcomes],
  [8, critical, critical],
  [8, ['system.resource_pressure'], ['system.resource_pressure']],
] as const)('maps v%i selection %j to complete groups and keeps them on reload', (version, filters, expected) => {
  const upgraded = upgradeNotificationFilters(filters, version)
  expect(upgraded).toEqual(expected)
  expect(upgradeNotificationFilters(upgraded, notificationFiltersVersion)).toEqual(expected)
})

it('reads a saved in_review kind but no longer offers it', () => {
  expect(isSavedNotificationKinds(['done', 'in_review', 'blocked'])).toBe(true)
  expect(isSavedNotificationKinds(['unknown'])).toBe(false)
  expect(notificationKinds).not.toContain('in_review')
})
