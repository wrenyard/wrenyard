import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { expect } from 'vitest'
import type { DurableDevice, TestDaemon } from './durable-fixture.ts'
import { resourceFixtureEnv } from './resource-fixtures.ts'

/** The daemon as a process of its own, started through the service bootstrap. */
export function launchProcess(device: DurableDevice): TestDaemon {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./durable-crash-fixture.mts', import.meta.url)), '--config', device.config],
    { env: { ...process.env, ...resourceFixtureEnv }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  const closed = once(child, 'close')
  let log = ''
  child.stderr?.on('data', chunk => { log = (log + chunk).slice(-5000) })
  const ready = Promise.race([once(child, 'message'), closed]).then(([message]) => { expect(message, log).toBe('ready') })
  return { pid: child.pid!, ready, closed, kill: signal => { child.kill(signal) } }
}
