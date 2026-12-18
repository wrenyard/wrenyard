import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { daemonService } from '../src/daemon-service.mts'
import { runWrenyardCli } from '../src/index.mts'

const { exec, connect, shutdown } = vi.hoisted(() => ({ exec: vi.fn(), connect: vi.fn(), shutdown: vi.fn() }))
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), execFileSync: exec }))
vi.mock('@wrenyard/daemon/control/ipc-client', () => ({ connectIpcWrenyardClient: connect }))
vi.mock('@wrenyard/daemon/supervisor', () => ({ ipcCall: shutdown }))

let home: string
let config: string
const launch = {
  command: '/node & tools/node', cwd: '/suite files',
  args: ['/suite files/daemon.mjs', 'run', '--config', '/data/100% $test.json'],
  env: { PATH: '/node & tools:/pi:/git' },
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'daemon-service-'))
  config = join(home, 'config.json')
  writeFileSync(config, '{}')
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('WRENYARD_STATE_HOME', join(home, 'state'))
  vi.stubEnv('WRENYARD_IPC_PATH', 'test-daemon')
  vi.stubEnv('WRENYARD_PI_BIN', '')
  vi.stubEnv('WRENYARD_POWERSHELL_COMMAND_LINE', '')
  exec.mockReturnValue('')
  connect.mockRejectedValue(new Error('offline'))
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

function commands() {
  return exec.mock.calls.map(([program, args]) => [program, ...args])
}

function taskCommand(script: string): string {
  const encoded = script.match(/-EncodedCommand ([\w+/=]+)/u)?.[1]
  if (!encoded) throw new Error('Missing scheduled task command')
  return Buffer.from(encoded, 'base64').toString('utf16le')
}

describe('native user services', () => {
  it('bootstraps a KeepAlive LaunchAgent with escaped paths and removes only the agent', async () => {
    const service = daemonService('darwin', home, 501)
    const file = join(home, 'Library/LaunchAgents/com.wrenyard.daemon.plist')
    service.install(launch, config)
    const plist = readFileSync(file, 'utf8')
    expect(plist).toContain('<key>KeepAlive</key><true/>')
    expect(plist).toContain('<string>/node &amp; tools/node</string><string>/suite files/daemon.mjs</string>')
    expect(plist).toContain('<key>PATH</key><string>/node &amp; tools:/pi:/git</string>')
    for (const stream of ['stdout', 'stderr']) {
      expect(plist).toContain(join(home, 'state/logs', `daemon.${stream}.log`))
    }
    await service.uninstall()
    expect(commands()).toEqual([
      ['launchctl', 'bootstrap', 'gui/501', file],
      ['launchctl', 'bootout', 'gui/501/com.wrenyard.daemon'],
    ])
    expect(existsSync(file)).toBe(false)
    expect(readFileSync(config, 'utf8')).toBe('{}')
  })

  it('enables a user unit with literal arguments and preserves it if stopping fails', async () => {
    const service = daemonService('linux', home)
    const file = join(home, '.config/systemd/user/wrenyard.service')
    service.install(launch, config)
    const unit = readFileSync(file, 'utf8')
    expect(unit).toContain('ExecStart=:"/node & tools/node" "/suite files/daemon.mjs" "run" "--config" "/data/100%% $test.json"')
    expect(unit).toContain('Environment="PATH=/node & tools:/pi:/git"')
    expect(unit).toContain('WantedBy=default.target')
    exec.mockImplementationOnce(() => { throw new Error('stop failed') })
    expect(() => service.uninstall()).toThrow('stop failed')
    expect(readFileSync(file, 'utf8')).toBe(unit)
    await service.uninstall()
    expect(commands().map(args => args.join(' '))).toEqual([
      'systemctl --user daemon-reload', 'systemctl --user enable --now wrenyard.service',
      'systemctl --user disable --now wrenyard.service', 'systemctl --user disable --now wrenyard.service',
      'systemctl --user daemon-reload',
    ])
    expect(existsSync(file)).toBe(false)
  })

  it('leaves no plist when launchd rejects registration', () => {
    exec.mockImplementationOnce(() => { throw new Error('bootstrap failed') })
    expect(() => daemonService('darwin', home, 501).install(launch, 'socket')).toThrow('bootstrap failed')
    expect(existsSync(join(home, 'Library/LaunchAgents/com.wrenyard.daemon.plist'))).toBe(false)
  })

  it('leaves a user-written unit untouched on install and uninstall', () => {
    const service = daemonService('linux', home)
    const file = join(home, '.config/systemd/user/wrenyard.service')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, 'custom unit')
    expect(() => service.install(launch, config)).toThrow(/EEXIST/)
    expect(() => service.uninstall()).toThrow(/unmanaged/)
    expect(readFileSync(file, 'utf8')).toBe('custom unit')
    expect(exec).not.toHaveBeenCalled()
  })

  it('starts an unlimited per-user Windows logon task and drains before unregistering', async () => {
    const service = daemonService('win32', home)
    const ipcPath = 'service-pipe'
    service.install({ ...launch, command: "C:\\Tools' Dir\\node.exe", env: { PATH: 'C:\\Node;C:\\Pi;C:\\Git' } }, ipcPath)
    const script = commands()[0].at(-1)
    expect(script).toContain('New-ScheduledTaskTrigger -AtLogOn -User $user.Name')
    expect(script).toContain("ExecutionTimeLimit = 'PT0S'")
    expect(taskCommand(script)).toContain("C:\\Tools'' Dir\\node.exe")
    expect(taskCommand(script)).toContain('C:\\Node;C:\\Pi;C:\\Git')
    expect(script).toMatch(/Register-ScheduledTask[\s\S]+Start-ScheduledTask/)
    const target = JSON.stringify({ ipcPath, lockPath: join(home, 'state/daemon.lock') })
    expect(script).toContain(target)
    exec.mockReturnValueOnce(target)
    connect.mockResolvedValueOnce({ health: { ping: vi.fn() }, close: vi.fn() })
    await service.uninstall()
    expect(shutdown).toHaveBeenCalledWith(ipcPath, 'daemon.shutdown', expect.objectContaining({ force: false }), 5000)
    expect(shutdown.mock.invocationCallOrder[0]).toBeLessThan(exec.mock.invocationCallOrder[2])
    expect(commands()[2].at(-1)).toMatch(/Stop-ScheduledTask[\s\S]+Unregister-ScheduledTask/)
  })
})

describe('wrenyard daemon service commands', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const bins = ['pi', 'git'].map(tool => {
      const dir = join(home, `${tool} bin`)
      mkdirSync(dir)
      writeFileSync(join(dir, process.platform === 'win32' ? `${tool}.exe` : tool), '', { mode: 0o755 })
      return dir
    })
    vi.stubEnv('PATH', bins.join(delimiter))
  })

  const install = () => runWrenyardCli(['daemon', 'install', '--config', config, '--json'])
  const client = { health: { ping: async () => ({ ok: true }) }, daemon: { status: async () => ({ ok: true }) }, close: vi.fn() }

  it('reports live IPC status and uninstalls without deleting the workspace or config', async () => {
    const data = join(home, 'workspace.md')
    writeFileSync(data, 'keep')
    connect.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(client)
    expect(await install()).toBe(0)
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0][0])).toMatchObject({
      ok: true, daemon: { running: true }, ipc: { ok: true }, config: { path: config },
    })
    const definition = process.platform === 'win32' ? taskCommand(commands()[0].at(-1)) : readFileSync(process.platform === 'darwin'
      ? join(home, 'Library/LaunchAgents/com.wrenyard.daemon.plist') : join(home, '.config/systemd/user/wrenyard.service'), 'utf8')
    for (const path of [dirname(process.execPath), 'pi bin', 'git bin', 'config.json']) expect(definition).toContain(path)
    if (process.platform === 'win32') exec.mockReturnValueOnce('stopped')
    expect(await runWrenyardCli(['daemon', 'uninstall', '--json'])).toBe(0)
    expect(JSON.parse(vi.mocked(console.log).mock.calls[1][0])).toEqual({ installed: false })
    expect(readFileSync(config, 'utf8')).toBe('{}')
    expect(readFileSync(data, 'utf8')).toBe('keep')
  })

  it('rejects an already running daemon before writing a service', async () => {
    connect.mockResolvedValue(client)
    expect(await install()).toBe(1)
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('already running'))
    expect(exec).not.toHaveBeenCalled()
  })

  it('reports a missing Pi executable before registering a service', async () => {
    vi.stubEnv('PATH', join(home, 'git bin'))
    vi.stubEnv('WRENYARD_RESOURCES_DIR', '')
    expect(await install()).toBe(1)
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('pi executable not found'))
    expect(exec).not.toHaveBeenCalled()
  })

  it('rolls back a service that never answers the health check', async () => {
    vi.useFakeTimers()
    const started = new Promise<void>(resolve => {
      exec.mockImplementationOnce(() => { resolve(); return '' })
    })
    if (process.platform === 'win32') exec.mockReturnValueOnce('stopped')
    const result = install()
    await started
    await vi.advanceTimersByTimeAsync(31_000)
    expect(await result).toBe(1)
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('IPC is not reachable'))
    expect(commands().slice(1).flat().join(' ')).toMatch(/bootout|disable --now|Unregister-ScheduledTask/)
  })
})
