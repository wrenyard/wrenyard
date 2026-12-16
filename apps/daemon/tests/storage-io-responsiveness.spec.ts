import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveWrenyardRouterDir, resolveWrenyardTodosDir } from '@wrenyard/paths'
import type { CleanupRunResult } from '@wrenyard/protocol/storage'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { drainManagedCleanup, resetManagedCleanupShutdown, stopManagedCleanup } from '../lib/core/storage/cleanup.mts'
import { SelfUpdate } from '../lib/daemon/services/self-update.mts'
import { closeDb, getDb, initDb } from '../lib/db/connection.mts'
import { registerCoreHandlers } from '../lib/server/handlers/core.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const intercept = vi.hoisted(() => ({
  beforeRead: undefined as ((path: unknown) => Promise<void> | undefined) | undefined,
  beforeRemove: undefined as ((path: unknown) => Promise<void> | undefined) | undefined,
}))

// Hold I/O at the filesystem boundary and delegate to the real filesystem.
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    async readdir(...args: Parameters<typeof fs.readdir>) {
      await intercept.beforeRead?.(args[0])
      return fs.readdir(...args)
    },
    async rm(...args: Parameters<typeof fs.rm>) {
      await intercept.beforeRemove?.(args[0])
      return fs.rm(...args)
    },
  }
})

const ipc = { transport: 'ipc' }
let sandbox: string
let state: string
let workspace: string
let config: string
let updater: SelfUpdate | undefined
const releases: (() => void)[] = []

beforeEach(async () => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'storage-io-')))
  state = join(sandbox, 'state')
  workspace = join(sandbox, 'workspace')
  config = join(sandbox, 'config')
  mkdirSync(workspace)
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  vi.stubEnv('WRENYARD_CONFIG_HOME', config)
  await initDb(join(state, 'wrenyard.db'))
})

afterEach(async () => {
  intercept.beforeRead = undefined
  intercept.beforeRemove = undefined
  for (const release of releases.splice(0)) release()
  await updater?.stop()
  updater = undefined
  await drainManagedCleanup(1_000)
  resetManagedCleanupShutdown()
  await closeDb()
  vi.unstubAllEnvs()
  rmSync(sandbox, { recursive: true, force: true })
})

function hold(operation: 'beforeRead' | 'beforeRemove', path: string, visit = 1) {
  let release!: () => void
  const resume = new Promise<void>(resolve => { release = resolve })
  const entered = new Promise<void>(resolve => {
    intercept[operation] = target => {
      if (target !== path || --visit !== 0) return
      resolve()
      return resume
    }
  })
  releases.push(release)
  return { entered, release }
}

function put(file: string, content: string) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function fillEvidence(path: string, content: string) {
  const file = join(path, 'capture.png')
  put(file, content)
  const old = new Date(Date.now() - 10 * 86_400_000)
  utimesSync(file, old, old)
  utimesSync(path, old, old)
}

function evidence(key: string, id: string) {
  const path = join(state, 'evidence', key, id)
  const env = { WRENYARD_STATE_HOME: state }
  put(join(workspace, 'tickets', `${key}.json`), JSON.stringify({ key, status: 'done' }))
  put(join(resolveWrenyardTodosDir(workspace, env), `${id}.json`), JSON.stringify({ id, ticket_key: key, status: 'done' }))
  fillEvidence(path, 'original')
  return { path, lease: join(resolveWrenyardRouterDir(workspace, env), 'slots', `${id}.json`) }
}

function router() {
  const rpc = new RpcRouter()
  registerCoreHandlers(rpc, { startedAt: Date.now(), workspaceRoot: workspace, configPath: join(config, 'config.json'), selfUpdateStatus: updater && (() => updater!.status()) })
  return rpc
}

async function cleanEvidence(rpc: RpcRouter, signal?: AbortSignal): Promise<CleanupRunResult> {
  return await rpc.invoke('storage.cleanup.run', { categories: ['evidence'] }, { ...ipc, signal }) as CleanupRunResult
}

async function audit() {
  const row = await getDb().get<{ record_json: string }>('SELECT record_json FROM storage_cleanup_run ORDER BY id DESC LIMIT 1')
  return JSON.parse(row!.record_json)
}

// A pause during the deletion scan lets another request finish and exposes changes since inventory.
it.each(['lease', 'symlink', 'replacement', 'root'] as const)('protects evidence after a %s change during revalidation', async change => {
  const entry = evidence('GC-1', 'deadbeef')
  const alias = join(sandbox, 'state-alias')
  if (change === 'root') {
    symlinkSync(state, alias, 'junction')
    vi.stubEnv('WRENYARD_STATE_HOME', alias)
  }
  const rpc = router()
  const gate = hold('beforeRead', entry.path, 2)
  const run = cleanEvidence(rpc)
  await gate.entered
  expect((await audit()).outcomes).toMatchObject([{ status: 'pending' }])
  expect(await rpc.invoke('daemon.status', {}, ipc)).toMatchObject({ ok: true })

  let protectedContent = 'original'
  if (change === 'lease') put(entry.lease, '{}')
  else if (change === 'root') {
    rmSync(alias)
    const newRoot = join(sandbox, 'new-state')
    mkdirSync(newRoot)
    symlinkSync(newRoot, alias, 'junction')
  } else {
    const original = join(sandbox, 'original')
    renameSync(entry.path, original)
    if (change === 'symlink') symlinkSync(original, entry.path, 'junction')
    else {
      protectedContent = 'replacement'
      fillEvidence(entry.path, protectedContent)
    }
  }
  gate.release()

  expect((await run).outcomes).toMatchObject([{ path: entry.path, status: 'protected', logicalBytes: 0 }])
  expect(readFileSync(join(entry.path, 'capture.png'), 'utf8')).toBe(protectedContent)
  expect(await audit()).toMatchObject({ removedLogicalBytes: 0, outcomes: [{ status: 'protected' }] })
})

it.each(['daemon shutdown', 'caller cancellation'])('records completed removal and skipped work after %s', async interruption => {
  const first = evidence('GC-1', '00000001').path
  const second = evidence('GC-2', '00000002').path
  const rpc = router()
  const removing = hold('beforeRemove', first)
  const inspecting = hold('beforeRead', second, 2)
  const controller = new AbortController()
  const run = cleanEvidence(rpc, controller.signal)
  await removing.entered
  expect(await rpc.invoke('daemon.status', {}, ipc)).toMatchObject({ ok: true })
  removing.release()
  await inspecting.entered
  const progress = await audit()
  expect(progress).toMatchObject({ finishedAt: null, outcomes: [{ path: first, status: 'removed' }, { path: second, status: 'pending' }] })
  expect(progress.removedLogicalBytes).toBeGreaterThan(0)
  if (interruption === 'daemon shutdown') stopManagedCleanup()
  else controller.abort()
  inspecting.release()
  const result = await run
  expect(await drainManagedCleanup(1_000)).toBe(true)
  expect(result.outcomes).toMatchObject([{ path: first, status: 'removed' }, { path: second, status: 'skipped', logicalBytes: 0 }])
  expect(await audit()).toMatchObject({ finishedAt: result.generatedAt, removedLogicalBytes: result.removedLogicalBytes, outcomes: result.outcomes.map(({ id: _id, ...outcome }) => outcome) })
  expect(existsSync(first)).toBe(false)
  expect(readFileSync(join(second, 'capture.png'), 'utf8')).toBe('original')
  resetManagedCleanupShutdown()
  expect((await cleanEvidence(rpc)).outcomes).toMatchObject([{ path: second, status: 'removed' }])
})

function install(version: string, root: string) {
  const suite = join(root, 'versions', version, 'wrenyard')
  put(join(suite, 'cli.mjs'), 'export {}\n')
  put(join(suite, 'daemon', 'daemon.mjs'), 'export {}\n')
  put(join(suite, 'SUITE_VERSION'), `${version}\n`)
  return suite
}

it.each(['current changed', 'delete failed'])('keeps usable installed versions when %s during maintenance', async failure => {
  const root = join(sandbox, 'install')
  const versions = join(root, 'versions')
  const current = join(root, 'current')
  const running = install('2.1.0', root)
  const previous = install('2.0.0', root)
  const obsolete = install('1.0.0', root)
  put(current, '2.1.0\n')
  const warnings: string[] = []
  updater = new SelfUpdate({
    bundled: true, suiteRoot: running, currentVersion: '2.1.0', previousVersion: '2.0.0',
    drain: async () => {}, resume: async () => {}, isIdle: () => true, tickEnded: () => undefined,
    switchWhenIdle: () => { throw new Error('Unexpected version switch') },
    log: (level, message) => { if (level === 'warn') warnings.push(message) },
  })
  const rpc = router()
  const gate = hold(failure === 'current changed' ? 'beforeRead' : 'beforeRemove',
    failure === 'current changed' ? versions : dirname(obsolete))
  const maintenance = updater.start()
  await gate.entered
  expect(await rpc.invoke('daemon.status', {}, ipc)).toMatchObject({ ok: true, selfUpdate: { currentVersion: '2.1.0' } })
  if (failure === 'current changed') {
    put(current, '1.0.0\n')
  } else {
    // Move the target away so the real non-forced removal fails with ENOENT.
    renameSync(dirname(obsolete), join(versions, 'moved'))
  }
  gate.release()
  await maintenance

  expect(readFileSync(current, 'utf8').trim()).toBe(failure === 'current changed' ? '1.0.0' : '2.1.0')
  expect(readFileSync(join(running, 'SUITE_VERSION'), 'utf8').trim()).toBe('2.1.0')
  expect(readFileSync(join(previous, 'SUITE_VERSION'), 'utf8').trim()).toBe('2.0.0')
  expect(readFileSync(join(failure === 'current changed' ? obsolete : join(versions, 'moved', 'wrenyard'), 'SUITE_VERSION'), 'utf8').trim()).toBe('1.0.0')
  const error = failure === 'current changed' ? 'current version changed' : 'ENOENT'
  expect(warnings).toEqual([expect.stringContaining(error)])
  expect(updater.status()).toMatchObject({ phase: 'failed', error: expect.stringContaining(error) })
})
