import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { constants, getPriority, setPriority } from 'node:os'
import { PassThrough, Writable } from 'node:stream'
import { runInNewContext } from 'node:vm'
import { execBatchFile, spawnWindowsBatch } from '@wrenyard/execution'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCommand } from '../lib/core/router/acceptance.mts'
import { RunRegistry } from '../lib/daemon/execution/run-registry.mts'

vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), spawn: vi.fn() }))
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), getPriority: vi.fn(), setPriority: vi.fn() }))
vi.mock('../lib/daemon/execution/run-registry.mts', () => ({
  RunRegistry: class {
    async startAcceptance() { return {} }
    async running() {}
    async remove() {}
  },
}))

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!

function waitingShell(events: string[], code: number, autoClose = true) {
  const pid = 4321 + vi.mocked(spawn).mock.calls.length
  const complete = () => {
    child.exitCode = code
    child.stdout.end(`exit ${code}\n`)
    child.stderr.end()
    child.emit('exit', code, null)
    child.emit('close', code, null)
  }
  const child = Object.assign(new EventEmitter(), {
    pid, exitCode: null as number | null, signalCode: null,
    stdout: new PassThrough(), stderr: new PassThrough(),
    stdin: new Writable({
      write(chunk, _encoding, callback) { events.push(`release:${String(chunk).trim()}`); callback() },
      final(callback) { if (autoClose) queueMicrotask(complete); callback() },
    }),
  })
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess)
  return { pid, child, complete }
}

beforeEach(() => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
  vi.mocked(getPriority).mockReturnValue(0)
  vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
})
afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

describe('the CI startup gate', () => {
  it.each([
    { current: 0, change: undefined, release: true, lower: true },
    { current: 0, change: 'EPERM', release: true, lower: true },
    { current: 0, change: 'ESRCH', release: false, lower: true },
    { current: 13, change: undefined, release: true, lower: false },
  ])('registers once at nice $current with priority error $change', async ({ current, change, release, lower }) => {
    const events: string[] = []
    const { child, pid } = waitingShell(events, 7)
    const register = vi.spyOn(RunRegistry.prototype, 'running').mockImplementation(async () => { events.push('register') })
    vi.mocked(getPriority).mockReturnValue(current)
    vi.mocked(setPriority).mockImplementation(() => {
      events.push('lower')
      if (change) throw Object.assign(new Error('fixture'), { code: 'ERR_SYSTEM_ERROR', info: { code: change } })
    })
    const result = await runCommand('/workspace', 'job', ['exit 7'], {}, undefined, undefined, { workspace: '/workspace', ref: 'fixture' })
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledExactlyOnceWith('/workspace', expect.anything(), child)
    expect(getPriority).toHaveBeenCalledExactlyOnceWith(pid)
    expect(vi.mocked(setPriority).mock.calls).toEqual(lower ? [[pid, 10]] : [])
    expect(events).toEqual(['register', ...(lower ? ['lower'] : []), ...(release ? ['release:start'] : [])])
    expect(result).toMatchObject({ exit: '7', passed: false, matched: true, output: 'exit 7\n' })
    expect(process.emitWarning).toHaveBeenCalledTimes(change === 'EPERM' ? 1 : 0)
  })

  it('preserves the actual exits and uses one launch per command on retry', async () => {
    const events: string[] = []
    const first = waitingShell(events, 17)
    const context = { workspace: '/workspace', ref: 'fixture' }
    const register = vi.spyOn(RunRegistry.prototype, 'running')
    const remove = vi.spyOn(RunRegistry.prototype, 'remove')
    vi.mocked(setPriority).mockImplementation(() => { throw Object.assign(new Error('fixture'), { code: 'EACCES' }) })
    await expect(runCommand('/workspace', 'job', [], {}, undefined, undefined, context)).resolves.toMatchObject({ exit: '17', output: 'exit 17\n' })
    const second = waitingShell(events, 0)
    await expect(runCommand('/workspace', 'job', [], {}, undefined, undefined, context)).resolves.toMatchObject({ exit: '0', output: 'exit 0\n' })
    expect(spawn).toHaveBeenCalledTimes(2)
    expect(register.mock.calls.map(([, , child]) => child.pid)).toEqual([first.pid, second.pid])
    expect(remove).toHaveBeenCalledTimes(2)
    expect(events).toEqual(['release:start', 'release:start'])
    expect(process.emitWarning).toHaveBeenCalledTimes(1)
  })

  // Run the launcher in process so a missing executable cannot look like Robocopy exit 1.
  it('reports exit 127 when the Windows launcher cannot spawn its payload and avoids inherited stdio', () => {
    waitingShell([], 0, false)
    spawnWindowsBatch('robocopy', [], { detached: true }, 'copy')
    const [, script] = vi.mocked(spawn).mock.calls[0]![1]
    expect(vi.mocked(spawn).mock.calls[0]![2]).toMatchObject({ detached: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    const launcher = Object.assign(new EventEmitter(), { send: vi.fn(), stderr: { write: vi.fn() }, exitCode: 0 })
    const { child } = waitingShell([], 0, false)
    const modules = { 'node:child_process': { spawn }, 'node:os': { constants, getPriority, setPriority }, 'node:fs': {} }
    runInNewContext(script, { process: launcher, require: (name: keyof typeof modules) => modules[name] })
    launcher.emit('message', { file: 'robocopy', args: [] })
    expect(vi.mocked(spawn).mock.calls[1]![2]).toMatchObject({ detached: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    child.emit('error', new Error('spawn ENOENT'))
    expect(launcher.exitCode).toBe(127)

    // Ignored stdio and piped stdin must also stay free of inherited descriptors so libuv keeps CREATE_NO_WINDOW.
    const ignoreLauncher = Object.assign(new EventEmitter(), { send: vi.fn(), stderr: { write: vi.fn() }, exitCode: 0 })
    waitingShell([], 0, false)
    runInNewContext(script, { process: ignoreLauncher, require: (name: keyof typeof modules) => modules[name] })
    ignoreLauncher.emit('message', { file: 'robocopy', args: [], inheritStdin: false, pipeStdout: false, pipeStderr: false })
    expect(vi.mocked(spawn).mock.calls[2]![2]).toMatchObject({ detached: false, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] })

    const stdinLauncher = Object.assign(new EventEmitter(), { send: vi.fn(), stderr: { write: vi.fn() }, exitCode: 0 })
    waitingShell([], 0, false)
    runInNewContext(script, { process: stdinLauncher, require: (name: keyof typeof modules) => modules[name] })
    stdinLauncher.emit('message', { file: 'git', args: ['apply'], inheritStdin: true, pipeStdout: true, pipeStderr: true })
    expect(vi.mocked(spawn).mock.calls[3]![2]).toMatchObject({ detached: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  })

  it('keeps detached: false and windowsHide: true for Windows execBatchFile and fallback spawns', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const unavailable = new EventEmitter()
    vi.mocked(spawn).mockReturnValueOnce(unavailable as ChildProcess)
    const { child, complete } = waitingShell([], 0, false)
    const result = execBatchFile('git', ['status'], { cwd: '/workspace' }, 'git')
    unavailable.emit('error', Object.assign(new Error('fixture'), { code: 'ENOENT' }))
    setImmediate(complete)
    await expect(result).resolves.toMatchObject({ stdout: 'exit 0\n', stderr: '' })
    expect(spawn).toHaveBeenCalledTimes(2)
    expect(vi.mocked(spawn).mock.calls[0]![2]).toMatchObject({ detached: false, windowsHide: true })
    expect(vi.mocked(spawn).mock.calls[1]![2]).toMatchObject({ detached: false, windowsHide: true })
    child.stdin.destroy()
  })

  it('falls back once when Windows could not create the launcher', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const unavailable = new EventEmitter()
    vi.mocked(spawn).mockReturnValueOnce(unavailable as ChildProcess)
    const { child, complete } = waitingShell([], 6, false)
    child.stdin.destroy()
    const result = runCommand('/workspace', 'exit /b 6', [], { ComSpec: 'cmd.exe' })
    unavailable.emit('error', Object.assign(new Error('fixture'), { code: 'ENOENT' }))
    setImmediate(complete)
    await expect(result).resolves.toMatchObject({ exit: '6', output: 'exit 6\n' })
    expect(spawn).toHaveBeenCalledTimes(2)
    expect(spawn).toHaveBeenLastCalledWith('cmd.exe', ['/d', '/s', '/v:off', '/c', '"exit /b 6"'],
      expect.objectContaining({ windowsVerbatimArguments: true }))
    expect(process.emitWarning).toHaveBeenCalledTimes(1)
  })

  it('keeps the exit status of a gate that died during registration', async () => {
    const events: string[] = []
    const { child, complete } = waitingShell(events, 21, false)
    vi.spyOn(RunRegistry.prototype, 'running').mockImplementation(async () => {
      // Node emits close asynchronously after the exit is observable.
      child.exitCode = 21
      queueMicrotask(complete)
    })
    await expect(runCommand('/workspace', 'job', [], {}, undefined, undefined, { workspace: '/workspace', ref: 'fixture' }))
      .resolves.toMatchObject({ exit: '21' })
    expect(getPriority).not.toHaveBeenCalled()
    expect(events).toEqual([])
  })
})
