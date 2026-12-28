import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { signalChildGroup } from '../lib/core/resources/managed-bash/process-groups.mts'
import { runCommand } from '../lib/core/router/acceptance.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { closeWindowsProcessProbe, processIdentity, PROBE_TIMEOUT_MS, runDirectory, RunRegistry, type RunRecord } from '../lib/daemon/execution/run-registry.mts'
import { registerCoreHandlers } from '../lib/server/handlers/core.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(), execFile: vi.fn(), spawn: vi.fn(),
}))
vi.mock('node:os', async original => ({
  ...await original<typeof import('node:os')>(), getPriority: vi.fn(() => 0), setPriority: vi.fn(),
}))
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, realpath: vi.fn(fs.realpath), rename: vi.fn(fs.rename) }
})

vi.mock('node:timers/promises', async original => {
  const timers = await original<typeof import('node:timers/promises')>()
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

const ownerPid = 12301
const groupPid = 12302
const born = '639000000000000001'
const newer = '639000000000000002'
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
let root: string
let registry: RunRegistry
let router: RpcRouter
let processes: Map<number, string>
let probeHandler: ((pid: number, complete: Complete) => void) | undefined
let probeChild: ChildProcess | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'run-registry-'))
  vi.stubEnv('WRENYARD_STATE_HOME', root)
  registry = new RunRegistry()
  router = new RpcRouter()
  registerCoreHandlers(router, { workspaceRoot: root, startedAt: Date.now() })
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  processes = new Map([[process.pid, born], [groupPid, born]])
  probeHandler = undefined
  probeChild = undefined
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (!processes.has(Math.abs(pid))) throw Object.assign(new Error('No such process'), { code: 'ESRCH' })
    if (signal === 'SIGKILL') processes.delete(Math.abs(pid))
    return true
  })
})

afterEach(async () => {
  await closeWindowsProcessProbe()
  Object.defineProperty(process, 'platform', platform)
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.resetAllMocks()
  vi.restoreAllMocks()
  await rm(root, { force: true, recursive: true })
})

async function ping() {
  await expect(router.invoke('health.ping', {})).resolves.toMatchObject({ ok: true })
}

it('uses a 60 second ceiling for process identity probes', () => {
  expect(PROBE_TIMEOUT_MS).toBe(60_000)
})

type Complete = (error: Error | null, stdout: string, stderr: string) => void

function probeProcess(): ChildProcess {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: null,
    exitCode: null as number | null, signalCode: null, kill: vi.fn(() => true) })
  child.stdin.setEncoding('utf8')
  child.stdin.on('data', (chunk: string) => {
    for (const line of chunk.split(/\r?\n/).filter(Boolean)) {
      const complete: Complete = (error, stdout) => child.stdout.write(error ? '\n' : `${stdout}\n`)
      probeHandler?.(Number(line), complete)
    }
  })
  child.stdin.once('finish', () => child.emit('close', 0, null))
  return child as unknown as ChildProcess
}

function platformCommands(probe?: (pid: number, complete: Complete) => void, taskkill?: (complete: Complete) => void) {
  probeHandler = probe ?? ((pid, complete) => complete(null, processes.get(pid) ?? '', ''))
  const previousSpawn = vi.mocked(spawn).getMockImplementation()
  vi.mocked(spawn).mockImplementation((file, args, options) => {
    if (file === 'powershell.exe') {
      probeChild ??= probeProcess()
      return probeChild
    }
    return previousSpawn?.(file, args, options) as ChildProcess
  })
  vi.mocked(execFile).mockImplementation((file, args, options, callback) => {
    const complete = callback!
    if (file === 'ps') {
      expect(options).toMatchObject({ timeout: 60_000 })
      const pid = Number(args?.[1])
      if (probe) probe(pid, complete)
      else complete(null, processes.get(pid) ?? '', '')
    } else {
      expect(file).toMatch(/taskkill\.exe$/)
      expect(args).toEqual(['/PID', String(groupPid), '/T', '/F'])
      expect(options).toMatchObject({ timeout: 10_000, windowsHide: true })
      if (!taskkill) throw new Error('Unexpected taskkill')
      taskkill(complete)
    }
    return new EventEmitter() as ChildProcess
  })
}

function waitingChild() {
  const child = Object.assign(new EventEmitter(), { pid: groupPid, stdin: new PassThrough(), stdout: new PassThrough(),
    stderr: new PassThrough(), exitCode: null as number | null, signalCode: null })
  const released = deferred<void>()
  child.stdin.once('finish', () => released.resolve())
  vi.mocked(spawn).mockImplementation((file) => {
    if (file === 'powershell.exe') {
      probeChild ??= probeProcess()
      return probeChild
    }
    queueMicrotask(() => {
      child.emit('spawn')
      child.emit('message', 'ready')
    })
    return child as unknown as ChildProcess
  })
  return { child, released: released.promise, exit(code: number) {
    processes.delete(groupPid)
    child.exitCode = code
    child.emit('exit', code, null)
    child.stdout.end()
    child.stderr.end()
    child.emit('close', code, null)
  } }
}

function orphan(state: RunRecord['state'] = 'running'): RunRecord {
  return { run_id: 'orphan', owner: { kind: 'acceptance', ref: 'fixture' }, daemon: { pid: ownerPid, started_at: born },
    cwd: root, session: {}, pgid: groupPid, group_started_at: born, started_at: new Date().toISOString(), state, result_file: '', ephemeral: true }
}

it.each(['before', 'during'] as const)('skips managed bash registration when the child exits %s the Windows identity probe', async timing => {
  const record = orphan()
  const { child, exit } = waitingChild()
  const probe = deferred<Complete>()
  platformCommands((_, complete) => probe.resolve(complete))
  if (timing === 'before') exit(0)
  const attaching = registry.attachBash(root, record, 'quick', child as unknown as ChildProcess)
  if (timing === 'during') {
    const complete = await probe.promise
    exit(0)
    await attaching
    expect(probeChild?.kill).not.toHaveBeenCalled()
    complete(null, '', '')
  }
  const forget = await attaching
  expect(process.kill).toHaveBeenCalledTimes(timing === 'before' ? 0 : 1)
  expect(record.bash_groups).toBeUndefined()
  await forget()
  expect(await registry.read(root, record.run_id)).toBeUndefined()
})

it('discards an aborted probe answer before reusing the same Windows probe', async () => {
  const first = deferred<Complete>()
  const second = deferred<Complete>()
  let request = 0
  platformCommands((_, complete) => (request++ === 0 ? first.resolve(complete) : second.resolve(complete)))
  const record = orphan()
  const { child } = waitingChild()
  const attaching = registry.attachBash(root, record, 'quick', child as unknown as ChildProcess)
  const stale = await first.promise
  child.exitCode = 0
  child.emit('exit', 0, null)
  await attaching
  expect(probeChild?.kill).not.toHaveBeenCalled()
  const next = processIdentity(process.pid)
  stale(null, 'stale answer', '')
  const current = await second.promise
  current(null, newer, '')
  await expect(next).resolves.toMatchObject({ pid: process.pid, started_at: newer })
  expect(vi.mocked(spawn).mock.calls.filter(([file]) => file === 'powershell.exe')).toHaveLength(1)
})
it('rebuilds an abandoned probe slot after its timeout', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const firstAnswer = deferred<Complete>()
  let request = 0
  platformCommands((_, complete) => {
    if (request++ === 0) firstAnswer.resolve(complete)
    else complete(null, newer, '')
  })
  const record = orphan()
  const { child } = waitingChild()
  const first = probeProcess()
  const second = probeProcess()
  const children = [first, second]
  vi.mocked(spawn).mockImplementation(file => {
    if (file === 'powershell.exe') return children.shift() as unknown as ChildProcess
    return child as unknown as ChildProcess
  })
  const attaching = registry.attachBash(root, record, 'quick', child as unknown as ChildProcess)
  await firstAnswer.promise
  child.exitCode = 0
  child.emit('exit', 0, null)
  await attaching
  const queued = processIdentity(process.pid)
  await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS)
  await expect(queued).resolves.toMatchObject({ pid: process.pid, started_at: newer })
  expect(first.kill).toHaveBeenCalledWith('SIGKILL')
  expect(vi.mocked(spawn).mock.calls.filter(([file]) => file === 'powershell.exe')).toHaveLength(2)
})
it('registers a live managed bash group until Windows tree termination completes', async () => {
  const record = orphan()
  const { child, exit } = waitingChild()
  const command = child as unknown as ChildProcess
  platformCommands(undefined, complete => {
    exit(1)
    complete(null, '', '')
  })
  const forget = await registry.attachBash(root, record, 'long', command)
  expect((await registry.read(root, record.run_id))?.bash_groups).toEqual([
    { pgid: groupPid, group_started_at: born, tool_call_id: 'long' },
  ])
  await expect(signalChildGroup(command, 'SIGKILL')).resolves.toBe(true)
  expect(processes.has(groupPid)).toBe(false)
  await forget()
  expect((await registry.read(root, record.run_id))?.bash_groups).toBeUndefined()
})

it('answers control requests during Pi identity and disk waits, then releases the gate and removes the finished record', async () => {
  const probing = deferred<Complete>()
  platformCommands((pid, complete) => {
    if (pid === groupPid) probing.resolve(complete)
    else complete(null, born, '')
  })
  const { child, released, exit } = waitingChild()
  const renameStarted = deferred<void>()
  const allowRename = deferred<void>()
  const actualRename = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).rename
  let writes = 0
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (basename(String(to)) === 'pi-run.json' && ++writes === 2) {
      renameStarted.resolve()
      await allowRename.promise
    }
    return actualRename(from, to)
  })
  const runtime = new AgentExecutor({ readConfig: () => ({ models: { default: { model: 'fixture/default', reasoningEffort: 'none' } } }),
    resolveExecutable: async () => 'C:\\Tools\\pi.exe' })
  const launched = runtime.run({ modelChain: ['fixture/default'], cwd: root, prompt: 'Run the fixture', meta: { runId: 'pi-run', resultFilePath: join(root, 'result.json') } })
  const completeProbe = await probing.promise
  await ping()
  expect(child.stdin.writableEnded).toBe(false)
  expect(await runtime.runRecord(root, 'pi-run')).toMatchObject({ state: 'starting', pgid: null })
  completeProbe(null, born, '')
  await renameStarted.promise
  await ping()
  expect(child.stdin.writableEnded).toBe(false)
  expect(await runtime.runRecord(root, 'pi-run')).toMatchObject({ state: 'starting', pgid: null })
  allowRename.resolve()
  const handle = await launched
  await released
  expect(await runtime.runRecord(root, 'pi-run')).toMatchObject({ state: 'running', pgid: groupPid, group_started_at: born })
  exit(0)
  await expect(handle.result).resolves.toMatchObject({ exitCode: 0, cancelled: false })
  expect(await runtime.runRecord(root, 'pi-run')).toBeUndefined()
  await runtime.shutdown()
})

it.each(['signal', 'cancel'] as const)('settles a Pi launch interrupted by %s during registration without opening the gate', async source => {
  const probe = deferred<Complete>()
  const { child, exit } = waitingChild()
  platformCommands((pid, complete) => {
    if (pid === groupPid) probe.resolve(complete)
    else complete(null, born, '')
  }, complete => {
    exit(1)
    complete(null, '', '')
  })
  const runtime = new AgentExecutor({ readConfig: () => ({ models: { default: { model: 'fixture/default', reasoningEffort: 'none' } } }),
    resolveExecutable: async () => 'C:\\Tools\\pi.exe' })
  const controller = new AbortController()
  const result = expect(runtime.run({
    modelChain: ['fixture/default'],
    cwd: root,
    prompt: 'Run the fixture',
    meta: { runId: 'cancelled', resultFilePath: join(root, 'result.json') },
  }, { signal: controller.signal })).rejects.toMatchObject({ code: 'run_interrupted' })
  const completeProbe = await probe.promise
  if (source === 'signal') controller.abort()
  const cancelled = source === 'cancel' ? runtime.cancel('cancelled', 'user') : undefined
  completeProbe(null, born, '')
  await result
  await cancelled
  expect(child.stdin.writableFinished).toBe(false)
  expect(runtime.activeCount).toBe(0)
  expect(await runtime.runRecord(root, 'cancelled')).toMatchObject({ state: 'interrupted' })
  await runtime.shutdown()
})

it('keeps the acceptance gate closed when the group registration fails to install', async () => {
  const { child, exit } = waitingChild()
  platformCommands(undefined, complete => {
    exit(1)
    complete(null, '', '')
  })
  const actualRename = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).rename
  let writes = 0
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (basename(String(to)).startsWith('acceptance-') && ++writes === 2) throw new Error('Cannot install registration')
    return actualRename(from, to)
  })
  await expect(runCommand(root, 'fixture command', [], process.env, 5_000, undefined, { workspace: root, ref: 'fixture' }))
    .rejects.toThrow('Cannot install registration')
  expect(child.stdin.writableFinished).toBe(false)
  expect(await readdir(runDirectory(root))).toEqual([])
})

it.each(['win32', 'darwin'] as const)('keeps a potentially live %s group until its identity can be classified', async os => {
  Object.defineProperty(process, 'platform', { ...platform, value: os })
  platformCommands((_, complete) => complete(new Error('Identity unavailable'), '', ''))
  const record = orphan()
  await registry.write(root, record)
  await new RunRegistry().sweep()
  expect(await registry.read(root, record.run_id)).toEqual(record)
  expect(processes.has(groupPid)).toBe(true)
  expect(vi.mocked(process.kill).mock.calls.every(([, signal]) => signal === 0)).toBe(true)
  processes.delete(groupPid)
  await new RunRegistry().sweep()
  expect(await registry.read(root, record.run_id)).toBeUndefined()
})

it.each(['same', 'reused', 'unknown'] as const)('revalidates the Windows root after failed taskkill when its identity is %s', async identity => {
  const killing = deferred<Complete>()
  platformCommands(undefined, complete => killing.resolve(complete))
  const record = orphan()
  await registry.write(root, record)
  const sweep = new RunRegistry().sweep()
  const completeKill = await killing.promise
  await ping()
  expect(await registry.read(root, record.run_id)).toEqual(record)
  if (identity === 'reused') processes.set(groupPid, newer)
  if (identity === 'unknown') processes.set(groupPid, '')
  completeKill(Object.assign(new Error('Taskkill failed'), { killed: identity === 'unknown' }), '', '')
  await sweep
  expect(processes.has(groupPid)).toBe(identity !== 'same')
  expect(vi.mocked(process.kill).mock.calls.filter(([, signal]) => signal === 'SIGKILL')).toEqual(identity === 'same' ? [[groupPid, 'SIGKILL']] : [])
  expect(await registry.read(root, record.run_id)).toEqual(identity === 'unknown' ? record : undefined)
})

it('waits past the external lock deadline to register while a local sweep is probing', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  processes.set(ownerPid, born)
  const ownerProbe = deferred<Complete>()
  platformCommands((pid, complete) => {
    if (pid === ownerPid) ownerProbe.resolve(complete)
    else complete(null, born, '')
  })
  await registry.write(root, { ...orphan(), pgid: null })
  const sweep = new RunRegistry().sweep()
  const completeProbe = await ownerProbe.promise
  // An unlock wakes the next local waiter, so the wait has no timer of its own. The registration reaches it as soon as
  // it has resolved the lock directory; a timer it did wait on would outlive the external lock deadline.
  const waiting = deferred<void>()
  const actualRealpath = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).realpath
  vi.mocked(realpath).mockImplementation(async (path, options) => {
    const resolved = await actualRealpath(path, options)
    if (path === runDirectory(root)) waiting.resolve()
    return resolved
  })
  vi.mocked(delay).mockImplementation(async () => { vi.setSystemTime(Date.now() + 3_100) })
  const start = registry.startAcceptance(root, 'concurrent', 'fixture', root)
  const settled = vi.fn()
  void start.then(settled, settled)
  await waiting.promise
  await ping()
  vi.setSystemTime(Date.now() + 3_100)
  await ping()
  expect(settled).not.toHaveBeenCalled()
  expect(await registry.read(root, 'concurrent')).toBeUndefined()
  completeProbe(null, born, '')
  await sweep
  const record = await start
  await registry.running(root, record, waitingChild().child as unknown as ChildProcess)
  expect(await registry.read(root, record.run_id)).toMatchObject({ state: 'running', pgid: groupPid })
})

it('keeps a timed-out acceptance request pending until Windows tree termination completes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const killing = deferred<Complete>()
  platformCommands(undefined, complete => killing.resolve(complete))
  const { released, exit } = waitingChild()
  const completed = vi.fn()
  const result = runCommand(root, 'fixture command', [], process.env, 100, undefined, { workspace: root, ref: 'fixture' }).then(completed)
  await released
  const entries = await readdir(runDirectory(root))
  const id = entries.find(name => name.endsWith('.json'))!.slice(0, -5)
  await vi.advanceTimersByTimeAsync(100)
  const completeKill = await killing.promise
  exit(1)
  await ping()
  expect(completed).not.toHaveBeenCalled()
  expect(await registry.read(root, id)).toMatchObject({ state: 'running', pgid: groupPid })
  completeKill(null, '', '')
  await result
  expect(completed).toHaveBeenCalledWith(expect.objectContaining({ exit: 'timeout', passed: false }))
  expect(await registry.read(root, id)).toBeUndefined()
})
