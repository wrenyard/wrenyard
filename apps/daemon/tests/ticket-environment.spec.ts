import { expect, it } from 'vitest'
import { selectTicketHost } from '../lib/core/ticket/environment.mts'

// Project host routing must never infer a device outside a non-empty registration.
const older = { key: 'APP-9', type: 'task' as const, project: 'app', parent: 'APP-1', env: 'Atlas', created_at: '2026-01-01T00:00:00Z' }
const newer = { ...older, key: 'APP-10', type: 'bug' as const, env: 'bOREAL', created_at: '2026-01-02T00:00:00Z' }
const hosts = ['Atlas', 'Boreal']

it.each([
  { hosts: [], local: 'Mobile', expected: 'Mobile' },
  { hosts: ['Boreal'], local: 'Atlas', expected: 'Boreal' },
  { hosts, local: 'aTLAS', expected: 'aTLAS' },
  { hosts: ['Atlas', 'BOREAL.local'], local: 'Boreal', expected: 'Boreal' },
  { hosts: ['Atlas', 'Boreal.local'], local: 'Mobile', expected: 'Boreal' },
  { hosts: ['Boreal.local'], local: 'Mobile', expected: 'Boreal' },
  { hosts, local: 'Mobile', expected: 'Boreal' },
])('chooses $expected for $local with hosts $hosts', ({ hosts, local, expected }) => {
  expect(selectTicketHost(hosts, local, 'app', undefined, [newer, older])).toBe(expected)
})

it('prefers the latest registered sibling over newer work elsewhere in the project', () => {
  const other = { ...older, key: 'APP-11', parent: null, created_at: '2026-01-03T00:00:00Z' }
  const retired = { ...other, key: 'APP-12', parent: older.parent, env: 'Retired' }
  expect(selectTicketHost(hosts, 'Mobile', 'app', older.parent, [other, retired, newer, older])).toBe('Boreal')
  expect(selectTicketHost(hosts, 'Mobile', 'app', undefined, [other, retired, newer, older])).toBe('Atlas')
  expect(selectTicketHost(hosts, 'Mobile', 'app', older.parent, [newer, { ...older, created_at: newer.created_at }])).toBe('Boreal')
})

it('uses the first registered host when only unrelated, planning or stale assignments exist', () => {
  expect(selectTicketHost(hosts, 'Mobile', 'app', undefined, [
    { ...newer, project: 'other' }, { ...newer, type: 'story' }, { ...newer, env: 'Retired' },
  ])).toBe('Atlas')
})
