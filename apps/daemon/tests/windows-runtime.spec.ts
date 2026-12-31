import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { constants, getPriority, setPriority, tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { isSea } from 'node:sea'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { resolveCommandShell } from '../lib/adapters/shell/shell.mts'
import { spawnShellProcess, spawnWindowsGated } from '../lib/adapters/shell/process.mts'
import { runLockedGit } from '../lib/core/project/worktree-driver.mts'
import { runCommand } from '../lib/core/router/acceptance.mts'
import { launchOfflineWorker } from '../lib/core/router/offline-worker.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { closeWindowsProcessProbe, ownerAlive, processIdentity, PROBE_TIMEOUT_MS, RunRegistry } from '../lib/daemon/execution/run-registry.mts'
import { launchDetachedCommand, type PipelineSpawnFn } from '../lib/daemon/services/pipelines/runner.mts'

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: vi.fn(),
}))
vi.mock('node:sea', () => ({ isSea: vi.fn(() => false) }))
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(), getPriority: vi.fn(() => 0), setPriority: vi.fn(),
}))
vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(), statSync: vi.fn(),
}))

const git = 'C:\\Program Files\\Git\\bin'
const wsl = 'C:\\Windows\\System32'
const cmd = 'C:\\Windows\\System32\\cmd.exe'

function installed(...files: string[]) {
  vi.mocked(statSync).mockImplementation(file => ({ isFile: () => files.includes(String(file)) }) as ReturnType<typeof statSync>)
}

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
function useWindows() { Object.defineProperty(process, 'platform', { ...platform, value: 'win32' }) }

afterEach(async () => {
  await closeWindowsProcessProbe()
  Object.defineProperty(process, 'platform', platform)
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.resetAllMocks()
  vi.restoreAllMocks()
})

// Windows native baseline spec, shell resolution and acceptance command execution.
it('prefers a usable configured Bash, then Git Bash on PATH, then a Git for Windows install', () => {
  const override = 'D:\\Tools\\bash.exe'
  const onPath = 'D:\\Git\\usr\\bin'
  const installedBash = win32.join(git, 'bash.exe')
  installed(override, installedBash, win32.join(git, 'sh.exe'), win32.join(wsl, 'bash.exe'),
    win32.join(onPath, 'bash.exe'), win32.join(onPath, 'sh.exe'))
  const env = { Path: `${wsl};"${onPath}"`, ProgramFiles: 'C:\\Program Files' }
  expect(resolveCommandShell({ ...env, WRENYARD_BASH_BIN: override }, true, 'win32').file).toBe(override)
  expect(resolveCommandShell({ ...env, WRENYARD_BASH_BIN: 'missing.exe' }, true, 'win32').file).toBe(win32.join(onPath, 'bash.exe'))
  expect(resolveCommandShell({ ...env, Path: wsl }, true, 'win32').file).toBe(installedBash)
})

it('passes the complete command to cmd.exe and reports its nonzero exit status when Git Bash is absent', async () => {
  useWindows()
  installed(win32.join(wsl, 'bash.exe'))
  const { child, released, exit } = childWithInheritedPipes()
  let payload = ''
  child.stdin.setEncoding('utf8').on('data', chunk => { payload += chunk })
  const command = 'echo "quoted value" && exit /b 7'
  const result = runCommand('C:\\Work Tree', command, ['quoted value'], { comspec: cmd, Path: wsl })
  await released
  expect(getPriority).toHaveBeenCalledWith(child.pid)
  expect(setPriority).toHaveBeenCalledWith(child.pid, constants.priority.PRIORITY_BELOW_NORMAL)
  child.stdout.end('"quoted value"\r\n')
  child.stderr.end()
  exit(7)
  await expect(result).resolves.toMatchObject({ exit: '7', passed: false, matched: true, output: '"quoted value"\r\n' })
  expect(spawn).toHaveBeenCalledExactlyOnceWith(process.execPath, ['-e', expect.any(String)],
    expect.objectContaining({ cwd: 'C:\\Work Tree', detached: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] }))
  expect(JSON.parse(payload)).toEqual([cmd, ['/d', '/s', '/v:off', '/c', `"${command}"`],
    { argv0: `"${cmd}"`, windowsVerbatimArguments: true }, {}])
})

let probeChild: ReturnType<typeof probeProcess> | undefined

function probeProcess(ticks: string, error: Error | null, respond = true) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: null,
    exitCode: null as number | null, signalCode: null, kill: vi.fn(() => true) })
  child.stdin.setEncoding('utf8')
  if (respond) child.stdin.on('data', () => child.stdout.write(error ? '\n' : `${ticks}\n`))
  child.stdin.once('finish', () => child.emit('close', 0, null))
  return child
}

function childWithInheritedPipes() {
  const child = Object.assign(new EventEmitter(), {
    pid: 4321, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null as number | null, signalCode: null,
  })
  let openPipes = 2
  for (const pipe of [child.stdout, child.stderr]) {
    pipe.once('close', () => {
      if (--openPipes === 0) child.emit('close', child.exitCode, child.signalCode)
    })
  }
  vi.mocked(spawn).mockImplementation((file) => {
    if (file === 'powershell.exe') return probeChild as unknown as ReturnType<typeof spawn>
    queueMicrotask(() => {
      child.emit('spawn')
      child.emit('message', 'ready')
    })
    return child as unknown as ReturnType<typeof spawn>
  })
  const released = new Promise(resolve => child.stdin.once('finish', resolve))
  return { child, released, exit(code: number) { child.exitCode = code; child.emit('exit', code, null) } }
}

function mockIdentity(ticks: string, error: Error | null = null) {
  probeChild = probeProcess(ticks, error)
  vi.mocked(spawn).mockImplementation(file => {
    if (file === 'powershell.exe') return probeChild as unknown as ReturnType<typeof spawn>
    throw new Error(`Unexpected spawn: ${file}`)
  })
  return vi.mocked(spawn)
}

function useWindowsLifecycle() {
  useWindows()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  mockIdentity('638000000000000001\r\n')
  return vi.spyOn(process, 'kill').mockReturnValue(true)
}

it('rebuilds the Windows process probe after an unexpected exit', async () => {
  useWindows()
  vi.spyOn(process, 'kill').mockReturnValue(true)
  const first = probeProcess('638000000000000001', null)
  const second = probeProcess('638000000000000001', null)
  const children = [first, second]
  vi.mocked(spawn).mockImplementation(file => {
    if (file === 'powershell.exe') return children.shift() as unknown as ReturnType<typeof spawn>
    throw new Error(`Unexpected spawn: ${file}`)
  })
  const record = { daemon: { pid: 2345, started_at: '638000000000000001' } }
  await expect(ownerAlive(record)).resolves.toBe(true)
  first.emit('error', new Error('Probe failed'))
  await expect(ownerAlive(record)).resolves.toBe(true)
  expect(vi.mocked(spawn).mock.calls.filter(([file]) => file === 'powershell.exe')).toHaveLength(2)
})

it('kills and rebuilds the Windows process probe after its timeout', async () => {
  useWindows()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.spyOn(process, 'kill').mockReturnValue(true)
  const first = probeProcess('', null, false)
  const second = probeProcess('638000000000000001', null)
  const children = [first, second]
  vi.mocked(spawn).mockImplementation(file => {
    if (file === 'powershell.exe') return children.shift() as unknown as ReturnType<typeof spawn>
    throw new Error(`Unexpected spawn: ${file}`)
  })
  const pending = processIdentity(2345)
  await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS)
  await expect(pending).resolves.toMatchObject({ pid: 2345, started_at: '' })
  expect(first.kill).toHaveBeenCalledWith('SIGKILL')
  await expect(processIdentity(2345)).resolves.toMatchObject({ pid: 2345, started_at: '638000000000000001' })
  expect(vi.mocked(spawn).mock.calls.filter(([file]) => file === 'powershell.exe')).toHaveLength(2)
})
it('tries bundled Node from a SEA host and starts the direct command once if Node is unavailable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'acceptance-fallback-'))
  vi.stubEnv('WRENYARD_STATE_HOME', root)
  useWindowsLifecycle()
  vi.mocked(isSea).mockReturnValue(true)
  const { child, exit } = childWithInheritedPipes()
  const launcher = Object.assign(new EventEmitter(), { stdin: new PassThrough(), pid: undefined })
  const calledDirectly = new Promise<void>(resolve => {
    vi.mocked(spawn).mockImplementationOnce(() => probeChild as unknown as ReturnType<typeof spawn>)
      .mockImplementationOnce(() => {
        queueMicrotask(() => launcher.emit('error', Object.assign(new Error('Missing Node'), { code: 'ENOENT' })))
        return launcher as unknown as ReturnType<typeof spawn>
      }).mockImplementationOnce(() => {
        setImmediate(resolve)
        return child as unknown as ReturnType<typeof spawn>
      })
  })
  try {
    const result = runCommand(root, 'echo hello', ['hello'], { ComSpec: cmd }, undefined, undefined,
      { ref: 'acceptance', workspace: root })
    await calledDirectly
    child.stdout.end('hello\r\n')
    exit(0)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(result).resolves.toMatchObject({ exit: '0', passed: true, matched: true, output: 'hello\r\n' })
    expect(launcher.stdin.destroyed).toBe(true)
    expect(launcher.stdin.writableFinished).toBe(false)
    expect(spawn).toHaveBeenCalledTimes(3)
    expect(spawn).toHaveBeenNthCalledWith(1, 'powershell.exe', expect.any(Array), expect.objectContaining({ detached: false, windowsHide: true }))
    expect(spawn).toHaveBeenLastCalledWith(cmd, ['/d', '/s', '/v:off', '/c', '"echo hello"'],
      expect.objectContaining({ detached: false, windowsHide: true, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'] }))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// Windows native baseline spec, output inherited by a descendant after root exit.
it('drains acceptance output for a bounded time and keeps the root Shell exit code', async () => {
  const kill = useWindowsLifecycle()
  const { child, released, exit } = childWithInheritedPipes()
  const result = runCommand('C:\\Work Tree', 'echo hello', ['late stderr'], { ComSpec: cmd })
  await released
  child.stdout.write('hello\r\n')
  exit(7)
  await vi.advanceTimersByTimeAsync(100)
  child.stderr.write('late stderr\r\n')
  await vi.advanceTimersByTimeAsync(1_000)
  expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true)
  await expect(result).resolves.toMatchObject({ exit: '7', passed: false, matched: true, output: 'hello\r\nlate stderr\r\n' })
  expect(kill).not.toHaveBeenCalled()
})

it.each(['timeout', 'abort'] as const)('settles acceptance on %s during the Windows output drain', async (stop) => {
  const root = mkdtempSync(join(tmpdir(), 'acceptance-drain-'))
  vi.stubEnv('WRENYARD_STATE_HOME', root)
  const kill = useWindowsLifecycle()
  const { child, released, exit } = childWithInheritedPipes()
  const controller = new AbortController()
  const reason = new Error('Acceptance cancelled')
  try {
    const result = runCommand(root, 'echo hello', [], { ComSpec: cmd }, 100, undefined,
      { ref: 'acceptance', workspace: root, signal: controller.signal })
    const settled = result.catch((error: unknown) => error)
    await released
    child.stdout.write('hello\r\n')
    exit(0)
    if (stop === 'abort') controller.abort(reason)
    await vi.advanceTimersByTimeAsync(100)
    expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true)
    if (stop === 'abort') expect(await settled).toBe(reason)
    else expect(await settled).toMatchObject({ exit: 'timeout', passed: false, output: 'hello\r\n' })
    expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it.each(['complete', 'timeout', 'cancel'] as const)('settles Pi on %s when Windows descendants hold its pipes open', async (stop) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-drain-'))
  const kill = useWindowsLifecycle()
  const { child, exit } = childWithInheritedPipes()
  const runtime = new AgentExecutor({
    env: { WRENYARD_STATE_HOME: root },
    readConfig: () => ({ models: { default: { model: 'fixture/default', reasoningEffort: 'none' } } }),
    resolveExecutable: async () => 'C:\\Tools\\pi.exe',
  })
  try {
    const events: string[] = []
    runtime.subscribe(event => { if (event.type === 'text.delta') events.push(event.delta) })
    const handle = await runtime.run({
      modelChain: ['fixture/default'],
      cwd: root,
      prompt: 'Test output drain',
      ...(stop === 'timeout' ? { timeoutMs: 100 } : {}),
      meta: { runId: 'pipe-drain', resultFilePath: join(root, 'result.json') },
    })
    const output = { type: 'message_end', message: { role: 'assistant', content: 'Done' } }
    exit(0)
    child.stdout.write(JSON.stringify(output))
    const cancelled = stop === 'cancel' ? handle.cancel('user') : undefined
    await vi.advanceTimersByTimeAsync(stop === 'complete' ? 1_000 : 100)
    expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true)
    await cancelled
    expect(await handle.result).toMatchObject({ exitCode: 0, outputStarted: true, finalText: 'Done',
      timedOut: stop === 'timeout', cancelled: stop === 'cancel', ...(stop === 'cancel' ? { cancelReason: 'user' } : {}) })
    // The record reached the subscribers before the pipes closed, whatever ended the run.
    expect(events).toEqual(['Done'])
    expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// Windows native baseline spec, native start times and PID reuse protection.
it('recovers an interrupted record without signaling a recycled PID', async () => {
  const root = mkdtempSync(join(tmpdir(), 'run-identity-'))
  const registry = new RunRegistry({ WRENYARD_STATE_HOME: root })
  const reservedPid = 1234
  const owner = 2345
  useWindows()
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
  const query = mockIdentity('638000000000000001\r\n')
  try {
    const record = (await registry.start(root, { run_id: 'worker', owner: { kind: 'worker', ref: 'worker' }, cwd: root,
      session: {}, result_file: '' }))!
    record.daemon = { pid: owner, started_at: '638000000000000000' }
    record.pgid = reservedPid
    record.group_started_at = '638000000000000000'
    await registry.write(root, record)
    await registry.sweep()
    expect((await registry.read(root, 'worker'))?.state).toBe('interrupted')
    expect(kill.mock.calls).toEqual(expect.arrayContaining([[owner, 0], [reservedPid, 0]]))
    expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true)
    expect(query.mock.calls.filter(([file]) => file === 'powershell.exe')).toHaveLength(1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('treats a live Windows PID as a possible owner when its start time cannot be read', async () => {
  useWindows()
  vi.spyOn(process, 'kill').mockReturnValue(true)
  mockIdentity('', new Error('Access denied'))
  expect(await ownerAlive({ daemon: { pid: 2345, started_at: '638000000000000000' } })).toBe(true)
})

it('preserves CREATE_NO_WINDOW by forcing detached: false and windowsHide: true on Windows shell, gate, probe and Pi spawns', async () => {
  const root = mkdtempSync(join(tmpdir(), 'win-no-window-'))
  useWindowsLifecycle()
  try {
    // Direct shell spawn on win32 strips detached: true so libuv retains CREATE_NO_WINDOW.
    const directChild = childWithInheritedPipes()
    spawnShellProcess('git', ['status'], { cwd: root, detached: true, windowsHide: true })
    expect(spawn).toHaveBeenLastCalledWith('git', ['status'],
      expect.objectContaining({ cwd: root, detached: false, windowsHide: true }))
    directChild.child.stdout.end()
    directChild.child.stderr.end()

    // Gated Windows spawn strips detached: true for the gate launcher and keeps inner payload non-detached with non-inherited stdio.
    childWithInheritedPipes()
    const gated = await spawnWindowsGated('git', ['fetch'], { cwd: root, detached: true, windowsHide: true })
    const [, gateArgs, gateOptions] = vi.mocked(spawn).mock.calls.at(-1)!
    expect(gateOptions).toMatchObject({ cwd: root, detached: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] })
    expect(String(gateArgs?.[1])).toContain('detached: false')
    expect(String(gateArgs?.[1])).toContain('windowsHide: true')
    expect(String(gateArgs?.[1])).toContain("stdio: ['ignore', 'pipe', 'pipe']")
    expect(String(gateArgs?.[1])).not.toContain("'inherit'")
    gated.child.stdin?.end()

    // Detached pipeline supervisor on Windows uses detached: false + unref so libuv passes CREATE_NO_WINDOW instead of DETACHED_PROCESS.
    const detachedSpawn = vi.fn<PipelineSpawnFn>(() => Object.assign(new EventEmitter(), { pid: 5432, unref: vi.fn() }) as unknown as ReturnType<typeof spawn>)
    await launchDetachedCommand({
      runId: 'pl-win-no-window',
      command: 'Engine\\Build\\BatchFiles\\RunUAT.bat',
      cwd: root,
      env: { ComSpec: cmd },
      logPath: join(root, 'run.log'),
      resultPath: join(root, 'run.result.json'),
      spawnFn: detachedSpawn,
    })
    expect(detachedSpawn).toHaveBeenCalledExactlyOnceWith(process.execPath, ['-e', expect.any(String)],
      expect.objectContaining({ cwd: root, detached: false, stdio: 'ignore', windowsHide: true }))
    expect(String(detachedSpawn.mock.calls[0]?.[1]?.[1])).toContain('detached: false')
    expect(String(detachedSpawn.mock.calls[0]?.[1]?.[1])).toContain("stdio: ['ignore', 'pipe', 'pipe']")
    expect(String(detachedSpawn.mock.calls[0]?.[1]?.[1])).toContain('windowsHide: true')

    // Offline router worker host on Windows uses detached: false + unref so libuv passes CREATE_NO_WINDOW instead of DETACHED_PROCESS.
    vi.mocked(spawn).mockClear()
    const offlineHost = Object.assign(new EventEmitter(), {
      pid: 6543,
      send: vi.fn((_payload, cb?: (err: Error | null) => void) => {
        cb?.(null)
        queueMicrotask(() => offlineHost.emit('message', { pid: 7654 }))
      }),
      disconnect: vi.fn(),
      unref: vi.fn(),
    })
    vi.mocked(spawn).mockReturnValueOnce(offlineHost as unknown as ReturnType<typeof spawn>)
    await expect(launchOfflineWorker({
      modelChain: ['fixture/default'],
      cwd: root,
      prompt: 'Check offline worker flags',
      meta: { runId: 'offline-flags', resultFilePath: join(root, 'offline.json') },
    })).resolves.toEqual({ pid: 7654, hostPid: 6543 })
    expect(spawn).toHaveBeenCalledExactlyOnceWith(process.execPath, expect.any(Array),
      expect.objectContaining({ detached: false, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }))
    expect(offlineHost.disconnect).toHaveBeenCalledOnce()
    expect(offlineHost.unref).toHaveBeenCalledOnce()

    // Locked integration Git on Windows spawns its gate with detached: false and windowsHide: true.
    vi.mocked(spawn).mockClear()
    const gitChild = childWithInheritedPipes()
    const heldPids: number[] = []
    const gitDone = runLockedGit(root, ['rebase', '--continue'], pid => { heldPids.push(pid) })
    await gitChild.released
    expect(heldPids).toEqual([gitChild.child.pid])
    expect(spawn).toHaveBeenCalledExactlyOnceWith(process.execPath, ['-e', expect.any(String)],
      expect.objectContaining({ cwd: root, detached: false, windowsHide: true }))
    gitChild.child.stdout.destroy()
    gitChild.child.stderr.end()
    gitChild.exit(0)
    await gitDone

    // Pi runtime on Windows launches with detached: false and windowsHide: true.
    vi.mocked(spawn).mockClear()
    const piChild = childWithInheritedPipes()
    const runtime = new AgentExecutor({
      env: { WRENYARD_STATE_HOME: root },
      readConfig: () => ({ models: { default: { model: 'fixture/default', reasoningEffort: 'none' } } }),
      resolveExecutable: async () => 'C:\\Tools\\pi.exe',
    })
    const handle = await runtime.run({
      modelChain: ['fixture/default'],
      cwd: root,
      prompt: 'Check spawn flags',
      meta: { runId: 'pi-flags', resultFilePath: join(root, 'result.json') },
    })
    const probeCall = vi.mocked(spawn).mock.calls.find(([file]) => file === 'powershell.exe')
    const piGateCall = vi.mocked(spawn).mock.calls.find(([file]) => file === process.execPath)
    expect(probeCall?.[2]).toMatchObject({ detached: false, windowsHide: true })
    expect(piGateCall?.[2]).toMatchObject({ detached: false, windowsHide: true })
    piChild.exit(0)
    await vi.advanceTimersByTimeAsync(1_000)
    await handle.result
  } finally { rmSync(root, { recursive: true, force: true }) }
})
