import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RouterStatus } from '@wrenyard/daemon/protocol/methods/ticket'
import { expect, vi } from 'vitest'
import { defineSpecSuite, example, feature, rule } from './spec-test-suite.ts'
import { createTicketDaemon } from './ticket-daemon.ts'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
function cli(...args: string[]) {
  const result = spawnSync(process.execPath, ['bin/wrenyard.mjs', ...args], { cwd: repo, encoding: 'utf8', timeout: 15000 })
  if (result.error) throw result.error
  return result
}

function cliJson(...args: string[]) {
  const result = cli(...args, '--json')
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}

const mutations = [['ticket', 'create', '--title', 'Refused'], ['router', 'tick']]

defineSpecSuite('Daemon IPC-only ticket and router CLI', [feature('Daemon-owned routing', [
  rule('IPC_1', 'Ticket and router requests fail closed', [
    example('IPC_1a', 'An unavailable daemon leaves ticket and runtime storage untouched'),
    example('IPC_1b', 'A workspace mismatch refuses the operation on both workspaces'),
  ]),
  rule('IPC_2', 'Only the daemon schedules repeated ticks', [
    example('IPC_2a', 'CLI help and parsing omit the polling command and its flags'),
    example('IPC_2b', 'Ticket mutations and individual router commands use the daemon workspace and state'),
  ]),
  rule('IPC_3', 'The CLI has no local ticket router implementation', [
    example('IPC_3a', 'The architecture gate rejects CLI imports of the router service and engine'),
  ]),
])], {
  verify_IPC_1a() {
    const box = createTicketDaemon()
    for (const args of mutations) {
      const result = cli(...args, '--workspace', box.workspace)
      expect(result.status, result.stderr).toBe(1)
      expect(result.stderr).toContain('DAEMON_UNAVAILABLE')
      expect(result.stdout).toBe('')
    }
    expect(readdirSync(box.workspace)).toEqual([])
    expect(existsSync(box.state)).toBe(false)
  },
  async verify_IPC_1b() {
    const box = createTicketDaemon()
    await box.start()
    const other = join(box.root, 'other')
    const clientState = join(box.root, 'client-state')
    mkdirSync(other)
    vi.stubEnv('WRENYARD_STATE_HOME', clientState)
    const status = () => {
      const { resources, ...router }: RouterStatus = cliJson('router', 'status', '--workspace', box.workspace)
      // The test daemon fixes machine readings but refreshes the timestamp, disk usage and its own process usage.
      const { machine: { sampledAt: _sampledAt, ...machine }, ledger, ...resourceState } = resources
      const { stateDiskMB: _stateDiskMB, stateDiskStale: _stateDiskStale, daemon: _daemon, ...usage } = ledger
      return { ...router, resources: { ...resourceState, machine, ledger: usage } }
    }
    const before = status()
    for (const args of mutations) {
      const result = cli(...args, '--workspace', other)
      expect(result.status, result.stderr).toBe(1)
      expect(result.stderr).toContain('workspace_mismatch')
      expect(result.stdout).toBe('')
    }
    expect(readdirSync(other)).toEqual([])
    expect(existsSync(clientState)).toBe(false)
    expect(cliJson('ticket', 'list', '--workspace', box.workspace).total).toBe(0)
    expect(status()).toEqual(before)
  },
  verify_IPC_2a() {
    createTicketDaemon()
    for (const args of [['--help'], ['router', '--help']]) {
      const result = cli(...args)
      expect(result.status).toBe(0)
      expect(result.stdout).toMatch(/router <status\|drain\|resume\|tick>/)
      expect(result.stdout).not.toMatch(/router run|\|run\||--interval-ms|--max-ticks|--concurrency/)
    }
    for (const args of [['run'], ['run', '--help'], ['tick', '--interval-ms', '1'], ['tick', '--max-ticks', '1']]) {
      const result = cli('router', ...args)
      expect(result.status, result.stderr).toBe(1)
      expect(result.stderr).toContain('invalid_argument')
    }
  },
  async verify_IPC_2b() {
    const box = createTicketDaemon()
    await box.start({ default: { model: 'fixture/model', reasoningEffort: 'low' } })
    vi.stubEnv('WRENYARD_IPC_PATH', undefined)
    const clientState = join(box.root, 'client-state')
    vi.stubEnv('WRENYARD_STATE_HOME', clientState)
    const clientConfig = join(box.root, 'config.json')
    const missingSocket = `${box.socket}.missing`
    writeFileSync(clientConfig, JSON.stringify({ service: { ipc: { path: missingSocket } } }))
    vi.stubEnv('WRENYARD_CONFIG_HOME', box.root)
    vi.stubEnv('WRENYARD_CONFIG', clientConfig)
    const unavailable = cli('router', 'status')
    expect(unavailable.status).toBe(1)
    expect(unavailable.stderr).toContain(missingSocket)
    const json = (...args: string[]) => cliJson(...args, '--config', box.config)
    const { key } = json('ticket', 'create', '--title', 'Daemon-owned ticket')
    expect(existsSync(join(box.workspace, 'tickets', `${key}.json`))).toBe(true)
    expect(json('router', 'tick')).toMatchObject({ picked_up: [] })
    const status = json('router', 'status')
    expect(status).toMatchObject({ active: 0, limit: 2, controller: { zone: 'green', open: true }, resources: { machine: { diskFreeGB: 40 } } })
    expect(status).not.toHaveProperty('concurrency')
    expect(json('ticket', 'runtime', 'list')).toEqual([])
    for (const command of ['merge', 'push', 'cleanup-worktree']) {
      const result = cli('router', command, key, '--config', box.config)
      expect(result.status, result.stderr).toBe(1)
      expect(result.stderr).toContain('invalid_argument')
    }
    expect(existsSync(clientState)).toBe(false)
  },
  verify_IPC_3a() {
    const { root } = createTicketDaemon()
    const tools = join(root, 'tools')
    const src = join(root, 'apps', 'cli', 'src')
    mkdirSync(tools)
    mkdirSync(src, { recursive: true })
    for (const name of ['check-architecture.mjs', 'architecture-isolation.mjs', 'daemon-runtime-blocking.mjs', 'execution-boundary.mjs']) {
      copyFileSync(join(repo, 'tools', name), join(tools, name))
    }
    writeFileSync(join(tools, 'daemon-runtime-blocking-exceptions.mjs'), 'export const daemonBlockingExceptions = {}\n')
    symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'dir')
    writeFileSync(join(root, '.gitignore'), 'node_modules\n')
    writeFileSync(join(root, 'package.json'), '{}')
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n')
    writeFileSync(join(src, '..', 'package.json'), JSON.stringify({ name: '@wrenyard/cli', dependencies: { '@wrenyard/daemon': '*' } }))
    execFileSync('git', ['init', '-q', root])
    const check = () => spawnSync(process.execPath, [join(tools, 'check-architecture.mjs')], { encoding: 'utf8' })
    const probe = join(src, 'probe.mts')
    writeFileSync(probe, "import '@wrenyard/daemon/control/ipc-client'\n")
    const clean = check()
    expect(clean.status, clean.stderr).toBe(0)
    for (const source of ["await import('@wrenyard/daemon/ticket-router-service')", "import * as local from '../../daemon/lib/core/router/engine.mts'",
      "import { RouterEngine as Engine } from './barrel.mts'", "export { TicketRouterService as Service } from './barrel.mts'"]) {
      writeFileSync(probe, `import '@wrenyard/daemon/control/ipc-client'\n${source}\n`)
      const violation = check()
      expect(violation.status, violation.stderr).toBe(1)
      expect(violation.stderr).toContain('apps/cli/src/probe.mts: CLI must access')
    }
  },
})
