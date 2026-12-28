import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WrenyardIpcClient } from '@wrenyard/control'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { loadWrenyardServiceConfig } from '../lib/config/reader.mts'
import { startWrenyardDaemon, type RunningWrenyardDaemon } from '../lib/daemon/daemon.mts'
import { openDatabase } from '../lib/db/sqlite.mts'
import type { SqlWrite } from '../lib/db/worker-protocol.mts'
import type { EventListResult } from '../lib/protocol/registry.mts'
import { fixedMachine } from './resource-fixtures.ts'

let root: string
let state: string
let workspace: string
let target: string
let daemon: RunningWrenyardDaemon | undefined
let client: WrenyardIpcClient | undefined

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'database-smoke-')))
  state = join(root, 'state')
  workspace = join(root, 'workspace')
  target = join(root, 'target')
  const configRoot = join(root, 'config')
  const configPath = join(configRoot, 'config.json')
  const socket = process.platform === 'win32' ? `\\.\pipe\database-${randomUUID()}` : join(root, 'ipc.sock')
  await Promise.all([mkdir(workspace), mkdir(target), mkdir(configRoot)])
  await writeFile(configPath, JSON.stringify({
    workspace: { root: workspace }, service: { ipc: { path: socket } }, models: { default: { model: 'fixture/model' } },
  }))
  for (const [key, value] of Object.entries({
    WRENYARD_CONFIG: configPath, WRENYARD_CONFIG_HOME: configRoot, WRENYARD_STATE_HOME: state,
    WRENYARD_WORKSPACE: undefined, WRENYARD_IPC_PATH: undefined, WRENYARD_WEB_PORT: '0',
    WRENYARD_WEB_DIR: join(root, 'no-web'), PI_CODING_AGENT_DIR: join(root, 'pi'), WRENYARD_PI_BIN: join(root, 'no-pi'),
  })) vi.stubEnv(key, value)
  daemon = await startWrenyardDaemon(loadWrenyardServiceConfig(configPath), {
    resourceSampler: { sample: async () => ({ machine: fixedMachine(), processes: [], stateDiskMB: 0 }) },
  }, { configPath })
  client = new WrenyardIpcClient({ path: daemon.ipcPath })
  await client.request('health.ping', {})
})

afterEach(async () => {
  client?.close()
  try {
    await daemon?.stop()
  } finally {
    client = undefined
    daemon = undefined
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

const insertEvent: SqlWrite = {
  sql: "INSERT INTO events (seq, type, timestamp, created_at, data) VALUES (1, 'message', ?, ?, ?)",
  params: ['2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '{"text":"committed event"}'],
  append: true,
}

it('serves committed events over IPC and releases the real SQLite connection on shutdown', async () => {
  const db = daemon!.db
  const poll = client!.request<EventListResult>('event.list', { waitMs: 30_000 }, { timeoutMs: 5000 })
  await client!.request('health.ping', {})
  await db.transaction([insertEvent])
  await expect(poll).resolves.toMatchObject({ count: 1, events: [{ id: 1, data: { text: 'committed event' } }] })

  await daemon!.stop()
  expect(db.open).toBe(false)
  await expect(db.run('DELETE FROM events')).rejects.toThrow('connection is closed')
  const reopened = openDatabase(join(state, 'wrenyard.db'))
  try {
    expect(reopened.prepare('SELECT id FROM events').all()).toEqual([{ id: 1 }])
    reopened.transaction(() => reopened.prepare('DELETE FROM events').run()).immediate()
  } finally {
    reopened.close()
  }
})

it('drains old SQL and retires old polls at the real workspace switch', async () => {
  const db = daemon!.db
  const ipc = client!
  await db.run('CREATE TABLE switch_probe (id INTEGER PRIMARY KEY)')
  await vi.waitFor(async () => { await expect(ipc.request('daemon.status', {})).resolves.toMatchObject({ idle: true }) })
  const oldPoll = ipc.request<EventListResult>('event.list', { since: 0, waitMs: 30_000 }, { timeoutMs: 5000 })
  const settledPoll = Promise.allSettled([oldPoll])
  await ipc.request('health.ping', {})
  await db.idle()

  const lock = openDatabase(join(state, 'wrenyard.db'))
  try {
    lock.exec('BEGIN IMMEDIATE')
    const write = db.run('INSERT INTO switch_probe VALUES (1)')
    const oldRead = ipc.request<EventListResult>('event.list', { tail: true })
    let switched = false
    const switchRequest = ipc.request('workspace.switch', { root: target }).then(result => { switched = true; return result })
    try {
      await expect(ipc.request('health.ping', {})).resolves.toMatchObject({ ok: true })
      expect(switched).toBe(false)
    } finally {
      lock.exec('ROLLBACK')
      await Promise.allSettled([write, oldRead, switchRequest])
    }
    await expect(switchRequest).resolves.toMatchObject({ ok: true, workspace_root: target })
    await expect(oldRead).resolves.toEqual({ events: [], count: 0, cursor: 0 })
    await expect(oldPoll).resolves.toEqual({ events: [], count: 0, cursor: 0 })
    await expect(ipc.request('daemon.status', {})).resolves.toMatchObject({ workspaceRoot: target })
    await db.transaction([insertEvent])
    await expect(ipc.request('event.list', {})).resolves.toMatchObject({ count: 1, cursor: 1 })
  } finally {
    lock.close()
    await settledPoll
  }
})
