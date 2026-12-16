import { expect, it } from 'vitest'
import { defaultNotificationKinds, notificationFiltersVersion, upgradeNotificationFilters } from '../src/web-push.ts'

const decisions = ['review', 'ticket.escalated', 'rsi_update.failed'] as const
const tickets = ['done', 'in_review', 'blocked'] as const
const channel = 'channel.bot_message'
const v1 = ['ticket.escalated', 'rsi_update.failed', ...tickets] as const
const v6 = [...decisions, 'done'] as const

it('defaults new subscriptions to decisions only', () => {
  expect(notificationFiltersVersion).toBe(7)
  expect(defaultNotificationKinds).toEqual(decisions)
  expect(upgradeNotificationFilters()).toEqual(decisions)
})

it.each([
  [1, v1],
  [2, [...v1, channel]],
  [3, [...v1, channel, 'in_progress']],
  [4, decisions],
  [5, [...decisions, 'resource.peak']],
  [6, ['done', ...decisions, 'done']],
] as const)('migrates the v%i default set to decisions only', (version, filters) => {
  expect(upgradeNotificationFilters(filters, version)).toEqual(decisions)
})

it.each([
  [3, [channel], [...decisions, channel]],
  [4, ['done', 'in_progress', channel], [...tickets, channel]],
  [5, ['resource.peak'], []],
  [5, v6, [...decisions, ...tickets]],
  [6, [...v6, channel], [...decisions, channel]],
  [6, [...v6, 'blocked'], [...decisions, ...tickets]],
  [6, ['in_review'], tickets],
  [6, ['done'], tickets],
  [6, [channel], [channel]],
  [6, ['review'], decisions],
  [6, [], []],
] as const)('maps v%i selection %j to complete groups and keeps them on reload', (version, filters, expected) => {
  const upgraded = upgradeNotificationFilters(filters, version)
  expect(upgraded).toEqual(expected)
  expect(upgradeNotificationFilters(upgraded, notificationFiltersVersion)).toEqual(expected)
})
