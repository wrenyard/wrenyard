import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { DaemonStatusResult, ExternalUpdateStatus, UpdateStatusResult } from '@wrenyard/protocol/daemon'
import { Sandbox } from '../../../tests/spec/_sandbox.ts'

const daemon = new Sandbox()
const file = join(daemon.env.WRENYARD_STATE_HOME, 'update-status.json')
const status = () => daemon.rpc<UpdateStatusResult>('update.status')

beforeAll(async () => {
  // The fixture uses its own state root and socket, with no inherited worker identity.
  vi.stubEnv('WRENYARD_SCOPE', undefined)
  vi.stubEnv('WRENYARD_AGENT_ACTOR', undefined)
  await daemon.init()
  await daemon.start()
}, 30_000)
afterAll(async () => {
  try { await daemon.dispose() } finally { vi.unstubAllEnvs() }
})

// RSI update specification RSU_1a.
it('reports unavailable for missing, corrupted or unsupported update status files', async () => {
  expect(await status()).toEqual({ available: false })
  for (const text of ['{broken', '{"version":2}', '{"version":1}']) {
    await writeFile(file, text)
    expect(await status()).toEqual({ available: false })
  }
})

// RSI update specification RSU_1b.
it('reads current state through IPC and Web, bounds details and applies staleness by phase', async () => {
  const fixture: ExternalUpdateStatus = { version: 1, phase: 'draining', updatedAt: new Date().toISOString(),
    current: { commit: '0a1b2c3d', slot: 'slot-a', installedAt: new Date().toISOString() }, target: { commit: '4e5f6789' },
    changes: [{ commits: ['4e5f6789'], subject: 'feat: show queue status', ticketKey: 'TKT-1', ticketTitle: '显示队列状态' }] }
  await writeFile(file, JSON.stringify(fixture))
  const expected = { available: true, status: fixture, stale: false }
  expect(await status()).toEqual(expected)
  const { web } = await daemon.rpc<DaemonStatusResult>('daemon.status')
  const response = await fetch(`${web!.url}/api/rpc`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'update.status' }) })
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ result: expected })

  const changes = Array.from({ length: 34 }, (_, index) => ({ commits: [index.toString(16).padStart(8, '0')], subject: `Change ${index}` }))
  const updatedAt = new Date(Date.now() - 11 * 60_000).toISOString()
  await writeFile(file, JSON.stringify({ ...fixture, phase: 'building', updatedAt, changes }))
  expect(await status()).toMatchObject({ available: true, stale: true, status: { changes: changes.slice(0, 30) } })
  const error = { stage: 'build', summary: '超'.repeat(224), at: updatedAt }
  await writeFile(file, JSON.stringify({ ...fixture, phase: 'failed', updatedAt, error }))
  expect(await status()).toMatchObject({ available: true, stale: false, status: { error: { ...error, summary: '超'.repeat(200) } } })
  await writeFile(file, JSON.stringify({ ...fixture, phase: 'up_to_date', updatedAt, target: undefined, changes: [] }))
  expect(await status()).toMatchObject({ available: true, stale: false })
})
