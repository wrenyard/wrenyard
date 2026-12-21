import { expect, it } from 'vitest'
import { AdmissionAlerts } from '../lib/core/resources/admission-controller.mts'
import { WorkspaceSyncFailures } from '../lib/daemon/services/workspace-sync.mts'
import { getWrenyardEventBus } from '../lib/events/event-bus.mts'
import type { WrenyardEvent } from '../lib/events/event-types.mts'
import { eventNotification } from '../lib/server/web-push.mts'

const minute = 60_000

it('publishes sync failures by category at most hourly until sync recovers', async ({ onTestFinished }) => {
  const events: WrenyardEvent[] = []
  onTestFinished(getWrenyardEventBus().subscribe({ handle(event) { events.push(event) } }))
  const failures = new WorkspaceSyncFailures()
  const conflict = { result: 'conflict', reason: 'Rebase conflicted. Skipped file private.txt' } as const
  failures.observe(conflict, 0)
  failures.observe({ result: 'skipped', reason: 'Locked' }, minute)
  failures.observe({ ...conflict, reason: 'Rebase conflicted. Skipped file other.txt' }, 60 * minute - 1)
  failures.observe(conflict, 60 * minute)
  failures.observe({ result: 'failed', reason: 'Git could not rebase the workspace branch.' }, 61 * minute)
  failures.observe({ result: 'failed', reason: 'Git could not stash local changes.' }, 62 * minute)
  failures.observe({ result: 'push_rejected', reason: 'fatal: push rejected' }, 63 * minute)
  failures.observe({ result: 'synced', reason: 'OK' }, 64 * minute)
  failures.observe(conflict, 65 * minute)
  await Promise.resolve()
  expect(events.map(event => event.data)).toEqual([
    { status: 'conflict', category: 'rebase' }, { status: 'conflict', category: 'rebase' },
    { status: 'error', category: 'rebase' }, { status: 'error', category: 'stash' },
    { status: 'error', category: 'push' }, { status: 'conflict', category: 'rebase' },
  ])
  for (const event of events) expect(event).toMatchObject({ kind: 'workspace_sync.failed', severity: 'error' })
  expect(eventNotification(events[0], 'Atlas')).toMatchObject({ title: 'Atlas · 工作区同步冲突', url: '/settings' })
  expect(eventNotification(events[4])?.body).toContain('推送到远端')
})

it('escalates a continuous brake once even when the reason changes and pressure is cooling down', () => {
  const alerts = new AdmissionAlerts()
  const cpu = { zone: 'brake', reason: 'cpu' } as const
  const swap = { zone: 'brake', reason: 'swap' } as const
  expect(alerts.observe(cpu, 20, 0)).toEqual({ kind: 'system.resource_pressure', reason: 'cpu' })
  expect(alerts.observe(cpu, 20, minute)).toBeUndefined()
  expect(alerts.observe(swap, 20, 9 * minute)).toEqual({ kind: 'system.resource_pressure', reason: 'swap' })
  expect(alerts.observe(cpu, 20, 10 * minute)).toBeUndefined()
  expect(alerts.observe(cpu, 20, 10 * minute + 1)).toEqual({ kind: 'system.resource_brake', reason: 'cpu' })
  expect(alerts.observe(cpu, 20, 41 * minute)).toBeUndefined()
  expect(alerts.observe({ zone: 'hold' }, 20, 42 * minute)).toBeUndefined()
  expect(alerts.observe(cpu, 20, 43 * minute)?.kind).toBe('system.resource_pressure')
})

it('alerts immediately for low disk, respects the per-reason cooldown and resets on recovery', () => {
  const alerts = new AdmissionAlerts()
  const disk = { zone: 'brake', reason: 'disk' } as const
  const memory = { zone: 'brake', reason: 'memory' } as const
  expect(alerts.observe(memory, 19, 0)).toEqual({ kind: 'system.resource_brake', reason: 'disk' })
  expect(alerts.observe(memory, 20, minute)?.kind).toBe('system.resource_pressure')
  expect(alerts.observe(disk, 19, 2 * minute)).toBeUndefined()
  expect(alerts.observe(memory, 20, 29 * minute)?.kind).toBe('system.resource_brake')
  expect(alerts.observe(disk, 19, 30 * minute)?.kind).toBe('system.resource_brake')
  expect(alerts.observe({ zone: 'green' }, 20, 31 * minute)).toBeUndefined()
  expect(alerts.observe(disk, 19, 32 * minute)?.kind).toBe('system.resource_brake')
})

it.each([
  ['workspace_sync.failed', 'unknown', '同步状态'],
  ['system.resource_brake', 'disk', '20 GB'],
  ['system.resource_brake', 'memory', '10 分钟'],
  ['system.resource_pressure', 'sampler', '资源采样'],
  ['system.resource_pressure', 'cpu', 'CPU'],
  ['system.resource_pressure', 'swap', '交换空间'],
  ['system.resource_pressure', 'memory', '内存'],
])('renders a safe settings notification for %s (%s)', (kind, reason, detail) => {
  const raw = 'fatal: /private/repo\n    at git (script:1)'
  const notification = eventNotification({ kind, id: 'event', source: 'test', refs: {}, severity: 'error', occurredAt: '',
    data: { reason, title: raw, message: raw, stack: raw, channelId: raw } }, raw)
  expect(notification).toMatchObject({ kind, title: expect.stringMatching(/^啾啾工坊 · /), body: expect.stringContaining(detail), url: '/settings' })
  expect(JSON.stringify(notification)).not.toMatch(/fatal|private|script/)
})
