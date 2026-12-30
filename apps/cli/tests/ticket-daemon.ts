import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { WrenyardIpcClient } from '@wrenyard/control'
import { DaemonProcess } from '@wrenyard/daemon/supervisor'
import type { WrenyardServiceConfig } from '@wrenyard/daemon/config'
import { onTestFinished, vi } from 'vitest'
import { runWrenyardCli } from '../src/index.mts'
import { resourceFixtureEnv, seedAdmissionLimit } from '../../daemon/tests/resource-fixtures.ts'

export async function runCli(args: string[]) {
  const out = vi.spyOn(console, 'log').mockImplementation(() => {})
  const err = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const code = await runWrenyardCli(args)
    const stdout = out.mock.calls.map(call => call.join(' ')).join('\n')
    const stderr = err.mock.calls.map(call => call.join(' ')).join('\n')
    return { code, stdout, stderr, json: <T = Record<string, unknown>>() => JSON.parse(stdout) as T }
  } finally {
    out.mockRestore()
    err.mockRestore()
  }
}

export function createTicketDaemon() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wy-ipc-')))
  const workspace = join(root, 'workspace')
  const configHome = join(root, 'config')
  const state = join(root, 'state')
  const config = join(configHome, 'config.json')
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\wy-${randomUUID()}` : join('/tmp', `wy-${randomUUID()}.sock`)
  mkdirSync(workspace)
  mkdirSync(configHome)
  // The fixture CLI represents the local user even when Vitest runs inside a worker.
  vi.stubEnv('WRENYARD_SCOPE', undefined)
  vi.stubEnv('WRENYARD_AGENT_ACTOR', undefined)
  vi.stubEnv('WRENYARD_IPC_PATH', socket)
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  vi.stubEnv('WRENYARD_CONFIG_HOME', configHome)
  vi.stubEnv('WRENYARD_CONFIG', config)
  let daemon: DaemonProcess | undefined
  onTestFinished(async () => {
    try {
      if (daemon && !await daemon.shutdown({ force: true, timeoutMs: 3000 })) throw new Error('Test daemon failed to exit')
    } finally {
      if (process.platform !== 'win32') rmSync(socket, { force: true })
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  })

  async function start(models?: WrenyardServiceConfig['models'], initialLimit = 2, router?: WrenyardServiceConfig['router'], extra: Record<string, unknown> = {}, env: Record<string, string> = {}) {
    seedAdmissionLimit(workspace, state, initialLimit)
    // Manual tick cases drive each step after the daemon's initial empty poll.
    writeFileSync(config, JSON.stringify({ workspace: { root: '../workspace' }, service: { ipc: { path: socket } }, router: { intervalMs: 3600000, ...router }, models, ...extra }))
    daemon = new DaemonProcess({
      command: process.execPath,
      args: ['--import', 'tsx', fileURLToPath(new URL('../../daemon/tests/daemon-resource-fixture.mts', import.meta.url)), '--config', config],
      env: { HOME: root, USERPROFILE: root, PATH: process.env.PATH, WRENYARD_STATE_HOME: state, WRENYARD_CONFIG_HOME: configHome,
        ...resourceFixtureEnv, WRENYARD_WEB_PORT: process.env.WRENYARD_E2E_WEB_PORT ?? '0', WRENYARD_CONFIG: config, WRENYARD_IPC_PATH: socket, WRENYARD_PI_BIN: join(root, 'bin', 'pi'), WRENYARD_MIN_FREE_DISK_BYTES: '0',
        GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', ...env },
      ipcPath: socket, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    const ready = daemon.launch()
    let stderr = ''
    daemon.child?.stderr?.on('data', chunk => { stderr = (stderr + chunk).slice(-4000) })
    try { await ready } catch (error) { throw new Error(`Test daemon startup failed\n${stderr}`, { cause: error }) }
    // Wait for the daemon's initial startup poll to finish before tests create tickets or drive manual ticks.
    const client = new WrenyardIpcClient({ path: socket })
    try {
      const deadline = Date.now() + 15_000
      while (true) {
        if (!daemon.running) throw new Error(`Test daemon exited during initial poll\n${stderr}`)
        const status = await client.request<{ heartbeat: string | null }>('router.status', {})
        if (status.heartbeat) {
          const tick = await client.request<{ skipped?: string }>('router.tick', { dryRun: true })
          if (!tick.skipped) break
        }
        if (Date.now() >= deadline) throw new Error(`Test daemon initial poll timed out\n${stderr}`)
        await delay(25)
      }
    } finally {
      client.close()
    }
  }
  return { root, workspace, state, config, socket, start }
}
