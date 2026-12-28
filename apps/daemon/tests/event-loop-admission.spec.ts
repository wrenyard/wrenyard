import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ResourceBudgetManager } from '../lib/core/resources/budget-manager.mts'
import { EVENT_LOOP_WINDOW_MS, type EventLoopWindow } from '../lib/core/resources/event-loop-admission.mts'
import { CiExecution } from '../lib/core/router/ci.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { startEventLoopDelayMonitor } from '../lib/server/event-loop-monitor.mts'
import { fixedMachine } from './resource-fixtures.ts'

const histogram = vi.hoisted(() => ({ count: 1, mean: 210e6, max: 900e6,
  percentile: vi.fn(() => 210e6), enable: vi.fn(), disable: vi.fn(), reset: vi.fn() }))
vi.mock('node:perf_hooks', async importOriginal => ({ ...await importOriginal<object>(), monitorEventLoopDelay: () => histogram }))
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const execFile = vi.fn<typeof actual.execFile>().mockImplementation((file, args, options, callback) => {
    if (file !== 'ps') return actual.execFile(file, args, options, callback)
    const probe = new actual.ChildProcess()
    queueMicrotask(() => callback?.(null, 'S Mon Jan 1 00:00:00 2024', ''))
    return probe
  })
  return { ...actual, spawn: vi.fn(), execFile }
})
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(), getPriority: vi.fn(() => 0), setPriority: vi.fn(),
}))

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!

const worker = { class: 'worker' } as const
const router = { class: 'router' } as const

function resourceFixture() {
  let diskFreeGB = 40
  let sequence = 0
  const log = vi.fn()
  const budget = new ResourceBudgetManager({ sample: async () => ({ machine: fixedMachine({ diskFreeGB }), processes: [], stateDiskMB: 0 }) },
    log, { initialLimit: 3, parallelism: 8 })
  function window(p99Ms: number, options: Partial<EventLoopWindow> = {}) {
    vi.advanceTimersByTime(EVENT_LOOP_WINDOW_MS)
    const sample = { sequence: ++sequence, sampledAt: performance.now(), count: 100, p99Ms, maxMs: p99Ms,
      elapsedMs: EVENT_LOOP_WINDOW_MS, lagMs: 0, ...options }
    budget.observeEventLoop(sample)
    return sample
  }
  return { budget, log, window, async setDisk(free: number) { diskFreeGB = free; await budget.sample() } }
}

function processFixture() {
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
  const children: ReturnType<typeof child>[] = []
  function child(pid: number) {
    const proc = Object.assign(new EventEmitter(), { pid, exitCode: null as number | null, signalCode: null,
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
    return Object.assign(proc, { finish(code = 0) { proc.exitCode = code; proc.emit('close', code, null) } })
  }
  vi.mocked(spawn).mockImplementation(() => {
    const proc = child(2_147_480_000 + children.length)
    children.push(proc)
    queueMicrotask(() => proc.emit('spawn'))
    return proc as unknown as ReturnType<typeof spawn>
  })
  vi.spyOn(process, 'kill').mockReturnValue(true)
  return children
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] })
  vi.clearAllMocks()
})
afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

// Daemon responsiveness and priority isolation spec, event-loop admission.
describe('event-loop admission', () => {
  it('publishes five-second histogram windows, rate-limits diagnostics and clears on stop', async () => {
    const { budget, log } = resourceFixture()
    await budget.sample()
    const onWindow = vi.fn((window: EventLoopWindow) => budget.observeEventLoop(window))
    const stop = startEventLoopDelayMonitor({ log, onWindow, onStop: () => budget.resetEventLoop() })
    try {
      vi.advanceTimersByTime(5_000)
      expect(budget.admission()).toMatchObject({ open: true, limit: 3 })
      expect(onWindow).toHaveBeenLastCalledWith({ sequence: 1, sampledAt: 5_000, count: 1, p99Ms: 210, maxMs: 900, elapsedMs: 5_000, lagMs: 0 })
      vi.advanceTimersByTime(5_000)
      expect(budget.admission()).toMatchObject({ open: true, limit: 3 })
      expect(histogram.reset).toHaveBeenCalledTimes(2)
      vi.advanceTimersByTime(25_000)
      expect(log.mock.calls.filter(([, message]) => message === 'event loop delay high')).toHaveLength(2)
      stop()
      stop()
      expect(histogram.disable).toHaveBeenCalledTimes(1)
      expect(budget.snapshot()).toMatchObject({ controller: { open: true }, eventLoop: { sampleAgeMs: null } })
      vi.advanceTimersByTime(5_000)
      expect(onWindow).toHaveBeenCalledTimes(7)
    } finally { stop(); await budget.close() }
  })

  it('counts consecutive fresh windows and falls back once when samples go missing', async () => {
    const { budget, log, window } = resourceFixture()
    await budget.sample()
    const running = budget.tryAcquire('pi-worker', worker)!
    try {
      window(210)
      window(15, { maxMs: 900, lagMs: 300 })
      window(210)
      window(0, { count: 0 })
      window(210)
      window(200)
      const high = window(210)
      budget.observeEventLoop(high)
      expect(budget.availableWorkerSlots(0)).toBe(2)
      window(210)
      expect(budget.snapshot()).toMatchObject({ controller: { open: false, limit: 3 }, eventLoop: { sampleAgeMs: 0, reason: 'event_loop_delay' } })
      window(99)
      window(100)
      window(99)
      window(99, { lagMs: 100 })
      window(99)
      window(0, { count: 0 })
      window(99)
      window(99)
      expect(budget.availableWorkerSlots(0)).toBe(0)
      window(99)
      expect(budget.availableWorkerSlots(0)).toBe(2)

      window(210)
      window(210)
      window(0, { count: 0 })
      window(0, { count: 0 })
      expect(budget.admission().open).toBe(false)
      vi.advanceTimersByTime(5_000)
      expect(budget.snapshot()).toMatchObject({ controller: { open: true }, eventLoop: { sampleAgeMs: 15_000 } })
      window(99, { elapsedMs: 20_000 })
      expect(budget.snapshot().eventLoop?.sampleAgeMs).toBe(20_000)
      expect(log.mock.calls.filter(([, message]) => message === 'event loop delay samples missing')).toHaveLength(1)
      window(210)
      const next = window(210, { sequence: 100 })
      budget.observeEventLoop({ ...next, sequence: 99 })
      expect(budget.admission().open).toBe(true)
      window(210, { sequence: 101, elapsedMs: 10_000 })
      expect(budget.admission().open).toBe(true)
      window(210, { sequence: 102 })
      expect(budget.admission().open).toBe(false)
    } finally {
      running.release()
      await budget.close()
    }
  })

  it('preserves leases and queue order, cancels the head, and retains the first managed bash under both pressures', async () => {
    const { budget, window, setDisk } = resourceFixture()
    await budget.sample()
    try {
      const running = budget.tryAcquire('pi-worker', worker)!
      const restored = budget.tryAcquire('pi-worker', { ...worker, todoId: 'restored' })!
      window(210)
      window(210)
      expect(restored.active).toBe(true)
      expect(budget.canStartWorker(restored)).toBe(false)
      expect(budget.tryAcquire('pi-worker', worker)).toBeUndefined()
      expect(budget.tryAcquire('bash', router)).toBeUndefined()

      const first = await budget.acquire('bash', worker)
      const abort = new AbortController()
      const head = expect(budget.acquire('bash', worker, { signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' })
      const second = budget.acquire('bash', { ...worker, runId: 'second' })
      const third = budget.acquire('bash', { ...worker, runId: 'third' })
      abort.abort()
      await head
      expect(budget.snapshot().pools.bash).toMatchObject({ active: 1, queued: 2 })
      await setDisk(19)
      first.release()
      first.release()
      const next = await second
      expect(next.owner.runId).toBe('second')
      expect(budget.snapshot().pools.bash).toMatchObject({ active: 1, queued: 1 })
      window(10)
      window(10)
      window(10)
      expect(budget.snapshot()).toMatchObject({ controller: { open: false, reason: 'disk', limit: 3 }, eventLoop: { sampleAgeMs: 0 } })
      expect(budget.tryAcquire('bash', router)).toBeUndefined()
      expect(budget.canStartWorker(restored)).toBe(true)
      next.release()
      expect((await third).owner.runId).toBe('third')
      expect(running.active).toBe(true)
      expect(restored.active).toBe(true)
      await setDisk(40)
      expect(budget.canStartWorker(restored)).toBe(true)
      running.release()
      expect(budget.canStartWorker(restored)).toBe(true)
    } finally { await budget.close() }
  })

  it('starts a waiting Worker only once after three recovery windows and host capacity', async () => {
    const root = mkdtempSync(join(tmpdir(), 'worker-admission-'))
    vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
    const children = processFixture()
    const { budget, window, setDisk } = resourceFixture()
    const runtime = new AgentExecutor({ budget, resolveExecutable: async () => 'fixture-pi',
      readConfig: () => ({ models: { default: { model: 'fixture/model', reasoningEffort: 'low' } } }) })
    await budget.sample()
    const running = budget.tryAcquire('pi-worker', worker)!
    let started: ReturnType<AgentExecutor['run']> | undefined
    try {
      window(210)
      window(210)
      started = runtime.run({
        modelChain: ['fixture/model'],
        cwd: root,
        prompt: 'Record output',
        concurrency: { pool: 'compute', processWork: 'worker', budgetClass: 'worker' },
        meta: { runId: 'worker', workspace: root, resultFilePath: join(root, 'result.json') },
      })
      void started.catch(() => { /* Cleanup also awaits a launch interrupted by shutdown. */ })
      await expect.poll(() => budget.snapshot().pools['pi-worker']).toMatchObject({ queued: 1, active: 1 })
      expect(children).toHaveLength(0)
      await setDisk(19)
      window(10)
      window(10)
      expect(children).toHaveLength(0)
      window(10)
      expect(children).toHaveLength(0)
      expect(budget.snapshot().pools['pi-worker'].queued).toBe(1)
      running.release()
      await setDisk(40)
      const run = await started
      expect(children).toHaveLength(1)
      expect(budget.snapshot().pools['pi-worker']).toMatchObject({ queued: 0, active: 1 })
      window(10)
      expect(children).toHaveLength(1)
      children[0].finish()
      await run.result
      expect(budget.snapshot().pools['pi-worker'].active).toBe(0)
    } finally {
      for (const child of children) if (child.exitCode === null) child.finish()
      running.release()
      await runtime.shutdown()
      await started?.catch(() => undefined)
      await budget.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('defers the first command of a reserved CI group and counts commands for an already-started group', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-admission-'))
    vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
    const children = processFixture()
    const { budget, window, setDisk } = resourceFixture()
    await budget.sample()
    const running = budget.tryAcquire('pi-worker', worker)!
    const cancel = new AbortController()
    const commands: ReturnType<CiExecution['execute']>[] = []
    try {
      const ticket = TicketBoard.run(root, false, board => board.create({ type: 'task', title: 'Check output' }))
      const ci = new CiExecution(ticket, 'abcdef01', 'integration', 'a'.repeat(40), root,
        { workspace: root, ref: 'fixture-ci', signal: cancel.signal }, () => {})
      const item = (command: string) => ({ source: 'project' as const, command })
      const reserved = budget.tryAcquire('bash', router)!
      window(210)
      window(210)
      await expect(ci.execute(item('first command'), 60_000, reserved)).rejects.toMatchObject({ code: 'acceptance_busy' })
      expect(ci.run.items).toEqual([])
      expect(children).toHaveLength(0)
      reserved.release()
      window(10)
      window(10)
      expect(budget.tryAcquire('bash', router)).toBeUndefined()
      window(10)
      const lease = budget.tryAcquire('bash', router)!
      const first = ci.execute(item('first command'), 60_000, lease)
      commands.push(first)
      void first.catch(() => {})
      await expect.poll(() => children[0]?.stdin.writableEnded).toBe(true)
      expect(children).toHaveLength(1)
      window(210)
      window(210)
      // The sample can arrive after the PID exits and before the command's pipes close.
      vi.mocked(process.kill).mockImplementation(pid => {
        if (pid === children[0].pid || pid === -children[0].pid) throw Object.assign(new Error('Exited'), { code: 'ESRCH' })
        return true
      })
      await setDisk(19)
      expect(lease.active).toBe(true)
      children[0].finish()
      await expect(first).resolves.toMatchObject({ passed: true })
      expect(lease.active).toBe(true)
      expect(budget.tryAcquire('bash', router)).toBeUndefined()
      const second = ci.execute(item('second command'), 60_000, lease)
      commands.push(second)
      void second.catch(() => {})
      await expect.poll(() => children[1]?.stdin.writableEnded).toBe(true)
      expect(children).toHaveLength(2)
      children[1].finish()
      await expect(second).resolves.toMatchObject({ passed: true })
      expect(ci.run.items.map(item => item.status)).toEqual(['passed', 'passed'])
      lease.release()
      expect(budget.snapshot().pools.bash.active).toBe(0)
      expect(budget.tryAcquire('bash', router)).toBeUndefined()
    } finally {
      cancel.abort()
      for (const child of children) if (child.exitCode === null) child.finish()
      await Promise.allSettled(commands)
      await budget.close()
      running.release()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
