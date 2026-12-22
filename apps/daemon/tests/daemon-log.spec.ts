import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { rename, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushDaemonLog, writeDaemonLog } from '../lib/daemon/daemon-log.mts'

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, rename: vi.fn(fs.rename), stat: vi.fn(fs.stat) }
})

const limit = 10 * 1024 * 1024
const now = Date.parse('2026-12-21T08:01:02.003Z')
let root: string, logs: string, current: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'daemon-log-'))
  logs = join(root, 'logs')
  mkdirSync(logs)
  current = join(logs, 'daemon.log')
  writeFileSync(current, '')
  vi.stubEnv('WRENYARD_STATE_HOME', root)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  vi.spyOn(process.stderr, 'write').mockReturnValue(true)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

it('counts existing and appended UTF-8 bytes, rotates before overflow and keeps the newest five archives', async () => {
  const first = '[wrenyard-daemon] info: 🌲\n'
  const second = '[wrenyard-daemon] info: next\n'
  truncateSync(current, limit - Buffer.byteLength(first + second) + 1)
  const previous = ['01', '02', '03', '04', '05'].map(day => `daemon.202612${day}-000000-000.log`)
  const collision = 'daemon.20261221-080102-003.log'
  for (const name of [...previous, collision, 'daemon.stdout.log']) writeFileSync(join(logs, name), 'keep')

  writeDaemonLog('info', '🌲')
  writeDaemonLog('info', 'next')
  writeDaemonLog('info', 'last')
  await flushDaemonLog()

  const archive = 'daemon.20261221-080102-004.log'
  expect(readdirSync(logs).sort()).toEqual([...previous.slice(2), collision, archive, 'daemon.stdout.log', 'daemon.log'].sort())
  expect(readFileSync(join(logs, collision), 'utf8')).toBe('keep')
  expect(statSync(join(logs, archive)).size).toBe(limit - Buffer.byteLength(second) + 1)
  expect(readFileSync(current, 'utf8')).toBe(`${second}[wrenyard-daemon] info: last\n`)
  expect(stat).toHaveBeenCalledTimes(1)
})

it('redacts credentials from messages, errors, and metadata before persistence', async () => {
  const bearerToken = 'daemon-bearer-token-1234567890'
  const apiKey = 'daemon-api-key-1234567890'
  const error = new Error(`request failed Authorization: Bearer ${bearerToken} api_key=${apiKey}`)
  const meta = {
    apiKey,
    authorization: `Bearer ${bearerToken}`,
    context: `Authorization: Bearer ${bearerToken}`,
  }

  writeDaemonLog('error', `message Authorization: Bearer ${bearerToken} api_key=${apiKey}`, error)
  writeDaemonLog('warn', 'metadata', meta)
  await flushDaemonLog()

  const log = readFileSync(current, 'utf8')
  expect(log).not.toContain(bearerToken)
  expect(log).not.toContain(apiKey)
  expect(log).toContain('[REDACTED]')
})

it.each(['EPERM', 'EBUSY'])('continues appending during a %s lock and retries rotation later', async code => {
  truncateSync(current, limit)
  vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error('locked'), { code }))
  writeDaemonLog('info', 'one')
  writeDaemonLog('info', 'two')
  await flushDaemonLog()
  expect(rename).toHaveBeenCalledTimes(1)
  expect(readFileSync(current).subarray(limit).toString()).toBe('[wrenyard-daemon] info: one\n[wrenyard-daemon] info: two\n')

  vi.setSystemTime(now + 1_000)
  writeDaemonLog('info', 'three')
  await flushDaemonLog()
  expect(readdirSync(logs).sort()).toEqual(['daemon.20261221-080103-003.log', 'daemon.log'])
  expect(readFileSync(current, 'utf8')).toBe('[wrenyard-daemon] info: three\n')
})
