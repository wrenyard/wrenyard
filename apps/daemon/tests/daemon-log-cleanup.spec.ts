import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { previewManagedCleanup, runManagedCleanup } from '../lib/core/storage/cleanup.mts'
import { closeDb, initDb } from '../lib/db/connection.mts'

const day = 86_400_000
const now = new Date('2026-12-21T12:00:00Z')
let root: string, stateRoot: string

function put(path: string, value: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, value)
}

function age(path: string, days: number) {
  const time = new Date(now.getTime() - days * day)
  utimesSync(path, time, time)
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'log-cleanup-'))
  stateRoot = join(root, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  await initDb(join(stateRoot, 'wrenyard.db'))
})

afterEach(async () => {
  await closeDb()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

it('cleans expired rotated and historical logs while protecting active daemon and slot logs', async () => {
  const logs = join(stateRoot, 'logs')
  const old = [
    'daemon.20261201-000000-000.log',
    'wrenyard-error.log',
    'legacy-daemon.log',
    'daemon-red.log',
  ]
  const protectedFiles = ['daemon.log', 'daemon.stdout.log', 'daemon.stderr.log', 'cloudflared.log', 'daemon-green.log', 'recent.log']
  for (const name of [...old, ...protectedFiles]) put(join(logs, name), name)
  put(join(stateRoot, 'active-slot.json'), JSON.stringify({ slot: 'green' }))
  for (const name of old) age(join(logs, name), 8)
  age(join(logs, 'recent.log'), 1)

  const preview = await previewManagedCleanup({ now, stateRoot, categories: ['logs'] })
  expect(preview.policy.categories).toMatchObject([{ id: 'logs', retentionDays: 7, targetBytes: 256 * 1024 * 1024 }])
  expect(preview.candidates.filter(candidate => candidate.eligible).map(candidate => candidate.id).sort()).toEqual(old.sort())

  const result = await runManagedCleanup({ now, stateRoot, categories: ['logs'] })
  expect(result.outcomes.filter(outcome => outcome.status === 'removed').map(outcome => outcome.id).sort()).toEqual(old.sort())
  for (const name of old) expect(existsSync(join(logs, name))).toBe(false)
  for (const name of protectedFiles) expect(existsSync(join(logs, name))).toBe(true)
})
