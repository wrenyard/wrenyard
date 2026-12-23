import { ChildProcess, type SpawnOptions } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { runWrenyardService } from '../lib/server-bootstrap/service.mts'
import { inheritUserEnvironment } from '../lib/server-bootstrap/user-environment.mts'

const daemonRun = vi.hoisted(() => vi.fn(async () => 0))
vi.mock('../lib/daemon/daemon.mts', () => ({
  writeDaemonLog: vi.fn(),
  WrenyardDaemon: class { run = daemonRun; requestShutdown = vi.fn() },
}))

afterEach(() => { vi.useRealTimers() })

/** Injects the platform and process boundary. `respond` drives the fake probe. */
function harness(platform: NodeJS.Platform, env: NodeJS.ProcessEnv,
  respond: (child: ChildProcess, args: readonly string[]) => void = () => {}) {
  const home = platform === 'win32' ? 'C:\\Dev' : '/srv/dev'
  const spawn = vi.fn((_file: string, args: readonly string[], _options: SpawnOptions) => {
    const child = new ChildProcess()
    Object.assign(child, { pid: 4242, stdout: new PassThrough(), unref: vi.fn() })
    queueMicrotask(() => respond(child, args))
    return child
  })
  const kill = vi.fn(async () => true)
  const log = vi.fn()
  return { env, spawn, kill, log,
    inherit: () => inheritUserEnvironment({ env, platform, spawn, kill, log, account: () => ({ homedir: home, shell: '/bin/zsh' }) }) }
}

/** Answers like a login shell whose profile prints text around the probe output. */
function shellOutput(values: Record<string, string>) {
  return (child: ChildProcess, args: readonly string[]) => {
    const [start, end] = args.at(-1)!.match(/wrenyard-env-(?:start|end)-[\w-]+/g)!
    const text = `Welcome\nFAKE=profile\n${start}${Object.entries(values).map(([key, value]) => `${key}=${value}\0`).join('')}${end}bye\n`
    const bytes = Buffer.from(text)
    // Split inside the end marker. The shell never exits, like one held open by a background process.
    const split = Buffer.byteLength(text.slice(0, text.indexOf(end) + 5))
    child.stdout!.emit('data', bytes.subarray(0, split).toString())
    child.stdout!.emit('data', bytes.subarray(split).toString())
  }
}

function windowsOutput(layers: { Machine: Record<string, string>; User: Record<string, string> }) {
  return (child: ChildProcess) => {
    child.stdout!.emit('data', JSON.stringify(layers))
    child.emit('exit', 0, null)
    child.emit('close', 0, null)
  }
}

// ST-1
it.each(['darwin', 'linux'] as const)('merges the login shell environment on %s', async platform => {
  const h = harness(platform, { HOME: '/srv/dev', SHELL: '/bin/bash', PATH: '/service/bin:/usr/bin', LANG: 'C' }, shellOutput({
    PATH: '/srv/dev/bin:/usr/bin:/srv/dev/bin', SDK_HOME: '/opt/sdk', NOTE: 'first\nPATH=/wrong\nlast=1', LANG: 'en_US.UTF-8',
    PWD: '/srv/dev', OLDPWD: '/', SHLVL: '1', _: '/usr/bin/env',
  }))
  await h.inherit()
  expect(h.env).toEqual({ HOME: '/srv/dev', SHELL: '/bin/bash', PATH: '/srv/dev/bin:/usr/bin:/service/bin', LANG: 'C',
    SDK_HOME: '/opt/sdk', NOTE: 'first\nPATH=/wrong\nlast=1' })
  expect(h.spawn).toHaveBeenCalledExactlyOnceWith('/bin/bash', ['-l', '-i', '-c', expect.any(String)],
    expect.objectContaining({ detached: true, stdio: ['ignore', 'pipe', 'ignore'] }))
  expect(h.log.mock.calls).toEqual([['info', expect.stringContaining('3 variables')]])
})

// ST-2
it('merges Machine and User variables on Windows', async () => {
  const h = harness('win32', { USERPROFILE: 'c:\\dev\\', USERNAME: 'dev', Temp: 'C:\\Session\\Temp', Path: 'C:\\Service;c:\\windows\\', SDK_Home: 'old' },
    windowsOutput({
      Machine: { Path: 'C:\\Windows;C:\\Tools\\', USERNAME: 'SYSTEM', TEMP: 'C:\\Windows\\Temp', SDK_HOME: 'machine', Editor: 'vim' },
      User: { PATH: 'c:\\tools;C:\\Dev\\bin', sdk_home: 'user' },
    }))
  await h.inherit()
  expect(h.env).toEqual({ USERPROFILE: 'c:\\dev\\', USERNAME: 'dev', Temp: 'C:\\Session\\Temp',
    Path: 'C:\\Windows;C:\\Tools\\;C:\\Dev\\bin;C:\\Service', SDK_Home: 'user', Editor: 'vim' })
})

// ST-3
it.each(['darwin', 'linux', 'win32'] as const)('keeps controlled and credential variables out on %s', async platform => {
  const probed = {
    WRENYARD_STATE_HOME: '/other', PI_NEW: '1', wrenyard_new: '1',
    AWS_SECRET_ACCESS_KEY: 'top-secret', GITHUB_TOKEN: 'ghp_test', OPENAI_API_KEY: 'sk-test', DB_PASSWORD: 'pw',
    DOCKER_AUTH_CONFIG: '{}', AZURE_STORAGE_CONNECTION_STRING: 'AccountKey=abc',
    DATABASE_URL: 'postgres://user:pass@db.example/app', REDIS_URL: 'redis://:secret@cache.example:6379',
    SDK_HOME: '/opt/sdk',
  }
  const h = harness(platform, { WRENYARD_STATE_HOME: '/state', PI_KEEP: '1' },
    platform === 'win32' ? windowsOutput({ Machine: probed, User: probed }) : shellOutput(probed))
  await h.inherit()
  expect(h.env).toEqual({ WRENYARD_STATE_HOME: '/state', PI_KEEP: '1', SDK_HOME: '/opt/sdk' })
})

it.each([
  ['darwin', { HOME: '/tmp/sandbox' }],
  ['linux', { HOME: '/tmp/sandbox' }],
  ['win32', { USERPROFILE: 'C:\\Temp\\sandbox' }],
] as const)('does not probe an isolated environment on %s', async (platform, env) => {
  const h = harness(platform, { ...env })
  await h.inherit()
  expect(h.spawn).not.toHaveBeenCalled()
  expect(h.env).toEqual(env)
})

// ST-4
it('stops a hung probe after five seconds and starts the daemon', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wrenyard-user-env-'))
  const events = ['SIGTERM', 'SIGINT', 'message', 'disconnect'] as const
  const listeners = new Map(events.map(event => [event, process.listeners(event as 'SIGTERM')]))
  const connected = Object.getOwnPropertyDescriptor(process, 'connected')
  // The service disconnects from its parent on exit. Here the parent is the test runner.
  Object.defineProperty(process, 'connected', { value: false, configurable: true })
  onTestFinished(() => {
    if (connected) Object.defineProperty(process, 'connected', connected)
    else Reflect.deleteProperty(process, 'connected')
    for (const event of events) {
      for (const listener of process.listeners(event as 'SIGTERM')) {
        if (!listeners.get(event)!.includes(listener)) process.off(event, listener)
      }
    }
    rmSync(root, { recursive: true, force: true })
  })
  const config = join(root, 'config.json')
  writeFileSync(config, '{}')
  vi.useFakeTimers()
  const env = { HOME: '/srv/dev', SHELL: '/secret/shell', TOKEN: 'secret-current' }
  const h = harness('linux', { ...env }, child => { child.stdout!.emit('data', 'TOKEN=secret-output') })

  const service = runWrenyardService(['--config', config, '--work-dir', root], undefined, h.inherit)
  await vi.advanceTimersByTimeAsync(4_999)
  expect(h.spawn).toHaveBeenCalledOnce()
  expect(h.kill).not.toHaveBeenCalled()
  expect(daemonRun).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)

  await expect(service).resolves.toBe(0)
  expect(daemonRun).toHaveBeenCalledOnce()
  expect(h.kill).toHaveBeenCalledExactlyOnceWith(4242, 'SIGKILL', expect.any(Function))
  expect(h.env).toEqual(env)
  expect(h.log.mock.calls).toEqual([['warn', expect.stringContaining('timed out')]])
  expect(h.log.mock.calls[0][1]).not.toContain('secret')
})

it.each<[string, NodeJS.Platform, (child: ChildProcess) => void, string]>([
  ['start failure', 'linux', child => child.emit('error', Object.assign(new Error('spawn /secret/shell ENOENT'), { code: 'ENOENT' })), 'ENOENT'],
  ['nonzero exit', 'linux', child => { child.stdout!.emit('data', 'secret'); child.emit('exit', 2, null) }, 'code 2'],
  ['missing markers', 'linux', child => { child.stdout!.emit('data', 'A=secret\0'); child.emit('exit', 0, null); child.emit('close', 0, null) }, 'invalid output'],
  ['invalid JSON', 'win32', child => { child.stdout!.emit('data', '{"Machine":"secret'); child.emit('exit', 0, null); child.emit('close', 0, null) }, 'invalid output'],
])('keeps the environment after %s', async (_name, platform, respond, reason) => {
  const env = { SHELL: '/secret/shell', TOKEN: 'secret-current' }
  const h = harness(platform, { ...env }, respond)
  await h.inherit()
  expect(h.env).toEqual(env)
  expect(h.log.mock.calls).toEqual([['warn', expect.stringContaining(reason)]])
  expect(h.log.mock.calls[0][1]).not.toContain('secret')
})
