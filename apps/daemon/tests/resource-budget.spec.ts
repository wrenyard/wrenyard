import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir, type CpuInfo } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { ResourceBudgetManager, type Lease } from '../lib/core/resources/budget-manager.mts'
import { classifyBashCommand } from '../lib/core/resources/managed-bash/gateway.mts'
import { initialMachine, parseLinuxMemory, parseMacSwap, parseWindowsResourceLine, SystemResourceSampler, WINDOWS_RESOURCE_PROBE_TIMEOUT_MS, WindowsResourceProbe, type ResourceSample, type ResourceSensors } from '../lib/core/resources/sampler.mts'
import { fixedMachine } from './resource-fixtures.ts'

function cpu(user: number, idle: number): CpuInfo[] {
  return [{ model: 'test', speed: 0, times: { user, idle, nice: 0, sys: 0, irq: 0 } }]
}

function sample(memUsedPct = 50, cpuBusyPct = 50): ResourceSample {
  return { machine: { ...initialMachine(16_384, 8), sampledAt: Date.now(), stale: false, memUsedPct, cpuBusyPct,
    rawMemUsedPct: memUsedPct, rawCpuBusyPct: cpuBusyPct, diskFreeGB: 45, swapUsedMB: 0, loadPerCore: 10_000 }, processes: [], stateDiskMB: 0 }
}

const bot = { class: 'bot' } as const
const router = { class: 'router' } as const
const worker = { class: 'worker' } as const

// Dynamic compute resource control spec, DRC_1a–DRC_1e.
describe('resource sampling and budget leases', () => {
  it('DRC_1a measures memory availability, CPU deltas, Swap growth and blocks available to the daemon', async () => {
    let at = 0
    let times = cpu(100, 100)
    let mem = '60\n'
    let swap = 'total = 1.00G  used = 200.00M  free = 824.00M (encrypted)'
    let bavail = 5 * 1024 ** 2
    const command = vi.fn(async (_file: string, [option, arg]: string[]) => {
      if (option === '-sk') return '4096 /state'
      if (option === '-axo') return `${process.pid} 1 0 4096 20.0\n`
      return arg === 'kern.memorystatus_level' ? mem : swap
    })
    const sensors: ResourceSensors = { platform: 'darwin', now: () => at, cpu: () => times, load: () => 999,
      statfs: async () => ({ bavail, bsize: 4096 }), command, readFile: async () => '' }
    const sampler = new SystemResourceSampler('/state', sensors)
    at = 5_000
    times = cpu(140, 160)
    const first = await sampler.sample()
    expect(first.machine).toMatchObject({ memUsedPct: 40, cpuBusyPct: 40, rawCpuBusyPct: 40, swapUsedMB: 200,
      swapSlopeMBPerMin: null, diskFreeGB: 20, loadPerCore: 999, stale: false })
    expect(first.stateDiskMB).toBe(4)
    at += 60_000
    times = cpu(220, 180)
    mem = '10'
    swap = 'used = 0.5G'
    bavail *= 2
    expect((await sampler.sample()).machine).toMatchObject({ rawMemUsedPct: 90, memUsedPct: 60,
      rawCpuBusyPct: 80, cpuBusyPct: 56, swapUsedMB: 512, swapSlopeMBPerMin: 312, swapSurging: true, diskFreeGB: 40 })
    expect(command.mock.calls.filter(([, [option]]) => option === '-sk')).toHaveLength(1)
    expect(parseMacSwap('used = 512K')).toBe(0.5)
    expect(parseLinuxMemory('MemTotal:  8192 kB\nMemAvailable:  6144 kB\nSwapTotal:  4096 kB\nSwapFree:  1024 kB\n'))
      .toEqual({ memUsedPct: 25, swapUsedMB: 3 })

    mem = 'invalid'
    swap = 'unknown'
    for (let attempt = 1; attempt <= 3; attempt++) {
      at += 5_000
      const { machine } = await sampler.sample()
      expect(machine).toMatchObject({ stale: true, consecutiveFailures: attempt, memUsedPct: 60, cpuBusyPct: 56, swapUsedMB: 512 })
    }
    at = 605_000
    mem = '50'
    swap = 'used = 100M'
    times = cpu(240, 260)
    expect((await sampler.sample()).machine).toMatchObject({ stale: false, consecutiveFailures: 0, swapSurging: false })
    expect(command.mock.calls.filter(([, [option]]) => option === '-sk')).toHaveLength(2)
  })

  // Windows native baseline spec, host admission when optional CIM counters are unavailable.
  it('samples Windows host pressure and keeps dispatch open when CIM is unavailable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'windows-resource-'))
    let at = 0
    let idle = 0
    let bavail = 30 * 1024 ** 2
    const budget = new ResourceBudgetManager(new SystemResourceSampler(root, {
      platform: 'win32', now: () => at, cpu: () => cpu(idle / 4, idle), load: () => 0,
      memory: () => ({ total: 16 * 1024 ** 3, free: 12 * 1024 ** 3 }),
      statfs: async () => ({ bavail, bsize: 4096 }),
      command: async () => { throw new Error('CIM is unavailable') }, readFile: async () => { throw new Error('No /proc on Windows') },
    }))
    try {
      await writeFile(join(root, 'state'), Buffer.alloc(64 * 1024))
      for (let i = 0; i < 4; i++) {
        at += 5_000
        idle += 80
        await budget.sample()
      }
      expect(budget.snapshot().machine).toMatchObject({ rawMemUsedPct: 25, diskFreeGB: 120,
        stale: false, consecutiveFailures: 0, swapUsedMB: null })
      expect(budget.snapshot().machine.rawCpuBusyPct).toBeCloseTo(20)
      expect(budget.admission()).toMatchObject({ open: true, zone: 'green' })
      expect(budget.tryAcquire('pi-worker', worker)?.active).toBe(true)
      await expect.poll(async () => {
        await budget.sample()
        return budget.snapshot().ledger.stateDiskMB
      }).toBe(0.0625)
      bavail = 1024 ** 2
      await budget.sample()
      expect(budget.admission()).toMatchObject({ open: false, reason: 'disk' })
    } finally {
      budget.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('DRC_1c grants equal priority requests in FIFO order within a full window', async () => {
    const budget = new ResourceBudgetManager({ sample: async () => sample() }, undefined, { initialLimit: 1 })
    try {
      await budget.sample()
      // The sample deliberately has a high load average, with plenty of actual CPU for pi.
      const pi = budget.tryAcquire('pi-worker', worker)!
      expect(pi.active).toBe(true)
      expect(budget.snapshot().remaining.cores).toBeCloseTo(2.2)
      const held = budget.tryAcquire('bash', bot)!
      expect(budget.tryAcquire('bash', bot)).toBeUndefined()
      const second = budget.acquire('bash', { ...bot, runId: 'second' })
      const third = budget.acquire('bash', { ...bot, runId: 'third' })
      expect(budget.snapshot().pools.bash).toMatchObject({ active: 1, queued: 2 })
      held.release()
      const lease = await second
      expect(lease.owner.runId).toBe('second')
      expect(budget.snapshot().pools.bash).toMatchObject({ active: 1, queued: 1 })
      lease.release()
      expect((await third).owner.runId).toBe('third')
    } finally { budget.close() }
  })

  it('DRC_1d allows one bash under hard pressure and serializes Router leases when the machine brake clears', async () => {
    let pressure = 90
    const budget = new ResourceBudgetManager({ sample: async () => sample(pressure, pressure) }, undefined, { initialLimit: 4 })
    try {
      await budget.sample()
      const session = budget.tryAcquire('pi-worker', worker)!
      expect(session.active).toBe(true)
      const held = await budget.acquire('bash', bot)
      expect(budget.tryAcquire('bash', bot)).toBeUndefined()
      expect(budget.tryAcquire('bash', router)).toBeUndefined()
      session.release()
      pressure = 79
      await budget.sample()
      const acceptance = budget.tryAcquire('bash', router)!
      expect(acceptance.active).toBe(true)
      expect(budget.tryAcquire('bash', router)).toBeUndefined()
      expect(budget.snapshot().pools.bash.active).toBe(2)
      acceptance.release()
      expect(budget.tryAcquire('bash', router)?.active).toBe(true)
      held.release()
    } finally { budget.close() }
  })

  it.each(['cpu', 'memory'] as const)('keeps one shared Pi and one independent Bash during a %s brake', async reason => {
    const pressure = reason === 'cpu' ? sample(50, 95) : sample(95, 50)
    const budget = new ResourceBudgetManager({ sample: async () => pressure }, undefined, { initialLimit: 8 })
    try {
      await budget.sample()
      expect(budget.admission()).toMatchObject({ open: false, zone: 'brake', reason, limit: 4 })
      const shell = budget.tryAcquire('bash', router)!
      expect(shell.startCi()).toBe(true)
      expect(budget.dispatchCapacity([])).toBe(1)
      const session = budget.tryAcquire('pi-worker', { ...worker, flow: 'intake' })!
      expect(budget.canStartWorker(session)).toBe(true)
      expect(budget.dispatchCapacity([])).toBe(0)
      expect(budget.tryAcquire('bash', worker, 'regular')).toBeUndefined()
      const quick = budget.acquire('bash', worker, { bashClass: 'quick' })
      const nextWorker = budget.acquire('pi-worker', worker)
      const interactive = budget.acquire('reviewer', bot)
      expect(budget.snapshot().pools).toMatchObject({
        'pi-worker': { active: 1, queued: 1 }, reviewer: { active: 0, queued: 1 }, bash: { active: 1, queued: 1 },
      })
      session.release()
      expect(budget.snapshot().pools.reviewer.active).toBe(1)
      expect(budget.tryAcquire('pi-worker', worker)).toBeUndefined()
      shell.release()
      expect((await quick).active).toBe(true)
      expect(budget.tryAcquire('bash', worker)).toBeUndefined()
      const botSession = await interactive
      botSession.release()
      expect((await nextWorker).active).toBe(true)
    } finally { await budget.close() }
  })

  it('drains existing Pi leases before reusing the single CPU brake slot', async () => {
    let cpuBusyPct = 50
    const budget = new ResourceBudgetManager({ sample: async () => sample(50, cpuBusyPct) }, undefined, { initialLimit: 4 })
    try {
      await budget.sample()
      const first = budget.tryAcquire('pi-worker', worker)!
      const second = budget.tryAcquire('reviewer', bot)!
      cpuBusyPct = 90
      await budget.sample()
      expect(budget.canStartWorker(first)).toBe(false)
      second.release()
      expect(budget.canStartWorker(first)).toBe(true)
      expect(budget.tryAcquire('reviewer', bot)).toBeUndefined()
      first.release()
      expect(budget.tryAcquire('reviewer', bot)?.active).toBe(true)
    } finally { await budget.close() }
  })

  it('DRC-QUICK-LANE allows multiple quick commands when normal budget is available', async () => {
    const budget = new ResourceBudgetManager({ sample: async () => sample() }, undefined, { initialLimit: 8, parallelism: 8 })
    const workers: Lease[] = []
    const quick: Lease[] = []
    try {
      await budget.sample()
      workers.push(budget.tryAcquire('pi-worker', worker)!, budget.tryAcquire('pi-worker', worker)!)
      quick.push(
        budget.tryAcquire('bash', worker, 'quick')!,
        budget.tryAcquire('bash', worker, 'quick')!,
        budget.tryAcquire('bash', worker, 'quick')!,
      )
      expect(quick.every(lease => lease.active)).toBe(true)
      expect(budget.snapshot().pools.bash.active).toBe(3)
    } finally {
      quick.forEach(lease => lease.release())
      workers.forEach(lease => lease.release())
      await budget.close()
    }
  })
  it('DRC-CPU-RECOVERY keeps the quick lane after brake returns to open hold', async () => {
    let cpuBusyPct = 50
    const budget = new ResourceBudgetManager({ sample: async () => sample(50, cpuBusyPct) }, undefined, { initialLimit: 8, parallelism: 8 })
    const workers = Array.from({ length: 8 }, () => budget.tryAcquire('pi-worker', worker)!)
    try {
      await budget.sample()
      cpuBusyPct = 90
      await budget.sample()
      expect(budget.admission()).toMatchObject({ open: false, zone: 'brake', reason: 'cpu', limit: 4 })
      const regular = budget.tryAcquire('bash', worker, 'regular')!
      cpuBusyPct = 70
      await budget.sample()
      expect(budget.admission()).toMatchObject({ open: true, zone: 'hold', limit: 4 })
      const quick = budget.tryAcquire('bash', worker, 'quick')
      expect(quick?.active).toBe(true)
      const blockedController = new AbortController()
      const blockedRegular = budget.acquire('bash', worker, { bashClass: 'regular', signal: blockedController.signal })
      expect(budget.snapshot().pools.bash.queued).toBe(1)
      blockedController.abort()
      await expect(blockedRegular).rejects.toMatchObject({ name: 'AbortError' })
      regular.release()
      quick?.release()
    } finally {
      workers.forEach(lease => lease.release())
      await budget.close()
    }
  })

  it('DRC-QUICK-LANE remains bounded at normal full load', async () => {
    const budget = new ResourceBudgetManager({ sample: async () => sample() }, undefined, { initialLimit: 8, parallelism: 8 })
    try {
      await budget.sample()
      const workers = Array.from({ length: 8 }, () => budget.tryAcquire('pi-worker', worker)!)
      const regular = Array.from({ length: 4 }, () => budget.tryAcquire('bash', worker, 'regular')!)
      expect(regular.every(lease => lease.active)).toBe(true)
      const quick = budget.tryAcquire('bash', worker, 'quick')
      expect(quick?.active).toBe(true)
      expect(budget.snapshot().pools.bash.active).toBe(5)
      const blockedRegularController = new AbortController()
      const blockedQuickController = new AbortController()
      const blockedRegular = budget.acquire('bash', worker, { bashClass: 'regular', signal: blockedRegularController.signal })
      const blockedQuick = budget.acquire('bash', worker, { bashClass: 'quick', signal: blockedQuickController.signal })
      expect(budget.snapshot().pools.bash.queued).toBe(2)
      blockedRegularController.abort()
      blockedQuickController.abort()
      await expect(blockedRegular).rejects.toMatchObject({ name: 'AbortError' })
      await expect(blockedQuick).rejects.toMatchObject({ name: 'AbortError' })
      quick?.release()
      regular.forEach(lease => lease.release())
      workers.forEach(lease => lease.release())
    } finally { await budget.close() }
  })

  it('DRC-DISK-BRAKE blocks new Worker intake while allowing existing Workers, Reviewers, Bots and delivery', async () => {
    let diskFreeGB = 45
    const budget = new ResourceBudgetManager({ sample: async () => ({ ...sample(), machine: { ...sample().machine, diskFreeGB } }) }, undefined, { initialLimit: 8 })
    try {
      await budget.sample()
      const existing = budget.tryAcquire('pi-worker', { ...worker, todoId: 'existing-task' })!
      diskFreeGB = 19.999
      await budget.sample()
      expect(budget.admission()).toMatchObject({ open: false, zone: 'brake', reason: 'disk' })
      expect(budget.tryAcquire('pi-worker', { ...worker, flow: 'intake', todoId: 'new-task' })).toBeUndefined()
      expect(budget.canStartWorker(existing)).toBe(true)
      expect(budget.tryAcquire('reviewer', { class: 'reviewer' })?.active).toBe(true)
      expect(budget.tryAcquire('reviewer', { class: 'bot' })?.active).toBe(true)
      const acceptance = budget.tryAcquire('bash', { ...router, ticketKey: 'TICKET-1', todoId: 'existing-task' })!
      expect(acceptance.startCi()).toBe(true)
    } finally { await budget.close() }
  })

  it('keeps new worktrees blocked when CPU pressure masks low disk space', async () => {
    const pressure = sample(50, 95)
    pressure.machine.diskFreeGB = 10
    const budget = new ResourceBudgetManager({ sample: async () => pressure })
    try {
      await budget.sample()
      expect(budget.admission()).toMatchObject({ zone: 'brake', reason: 'cpu', limit: 1 })
      expect(budget.dispatchCapacity([])).toBe(0)
      expect(budget.tryAcquire('pi-worker', { ...worker, flow: 'intake', todoId: 'new-task' })).toBeUndefined()
      const session = budget.tryAcquire('reviewer', bot)!
      expect(budget.tryAcquire('bash', worker)?.active).toBe(true)
      session.release()
      const existing = budget.tryAcquire('pi-worker', { ...worker, todoId: 'existing-task' })!
      expect(budget.canStartWorker(existing)).toBe(true)
    } finally { await budget.close() }
  })

  // Daemon nonblocking drain-first spec, principle 3.
  describe('drain-first admission', () => {
    const exit = { class: 'router', flow: 'exit' } as const
    const dispatch = { class: 'worker', flow: 'intake', todoId: 'abcdef01' } as const
    const planner = { class: 'bot', flow: 'intake' } as const

    async function fixture(initialLimit: number) {
      let load = { memory: 50, cpu: 50 }
      const budget = new ResourceBudgetManager({ sample: async () => sample(load.memory, load.cpu) }, undefined, { initialLimit })
      await budget.sample()
      return { budget, async press(next: Partial<typeof load>) { load = { ...load, ...next }; await budget.sample() } }
    }

    it('pauses both CPU brake slots during event-loop delay and wakes a waiting delivery on recovery', async () => {
      const { budget, press } = await fixture(2)
      try {
        await press({ cpu: 90 })
        for (const sequence of [1, 2]) budget.observeEventLoop({ sequence, sampledAt: performance.now(), count: 100, p99Ms: 900, maxMs: 1_800, elapsedMs: 5_000, lagMs: 0 })
        expect(budget.snapshot()).toMatchObject({ controller: { open: false, reason: 'cpu' }, eventLoop: { reason: 'event_loop_delay' } })
        expect(budget.tryAcquire('reviewer', bot)).toBeUndefined()
        expect(budget.tryAcquire('bash', worker)).toBeUndefined()
        expect(budget.tryAcquire('bash', exit)).toBeUndefined()
        expect(budget.takeWakeup()).toBe(false)
        budget.resetEventLoop()
        expect(budget.takeWakeup()).toBe(true)
        expect(budget.takeWakeup()).toBe(false)
        const delivery = budget.tryAcquire('bash', exit)!
        expect(delivery.startCi()).toBe(true)
        expect(budget.tryAcquire('reviewer', bot)?.active).toBe(true)
        expect(budget.tryAcquire('bash', worker)).toBeUndefined()
      } finally { await budget.close() }
    })

    it.each(['cpu', 'memory'] as const)('gives a waiting delivery the next Bash slot during a %s brake', async reason => {
      const { budget, press } = await fixture(4)
      try {
        const shell = budget.tryAcquire('bash', worker)!
        await press({ [reason]: 90 })
        expect(budget.tryAcquire('bash', exit)).toBeUndefined()
        budget.setExiting(['APP-1'])
        const queued = budget.acquire('bash', worker)
        shell.release()
        expect(budget.takeWakeup()).toBe(true)
        // Router refreshes the exit list before it retries the delivery.
        budget.setExiting(['APP-1'])
        expect(budget.snapshot().pools.bash).toMatchObject({ active: 0, queued: 1 })
        const delivery = budget.tryAcquire('bash', exit)!
        expect(delivery.startCi()).toBe(true)
        expect(budget.snapshot().pools.bash).toMatchObject({ active: 1, queued: 1 })
        delivery.release()
        expect((await queued).active).toBe(true)
      } finally { await budget.close() }
    })

    it('returns the Bash slot to the queue when a delivery skips its retry', async () => {
      const { budget, press } = await fixture(1)
      vi.useFakeTimers()
      try {
        await press({ memory: 95 })
        const shell = budget.tryAcquire('bash', worker)!
        budget.setExiting(['APP-1'])
        expect(budget.tryAcquire('bash', exit)).toBeUndefined()
        const queued = budget.acquire('bash', worker)
        shell.release()
        expect(budget.takeWakeup()).toBe(true)
        vi.advanceTimersByTime(2_000)
        await budget.sample()
        expect(budget.snapshot().pools.bash).toMatchObject({ active: 1, queued: 0 })
        expect((await queued).active).toBe(true)
      } finally { vi.useRealTimers(); await budget.close() }
    })

    it('holds back dispatch and planners for pending deliveries but not the sessions that finish work', async () => {
      const { budget } = await fixture(3)
      try {
        expect(budget.dispatchCapacity([])).toBe(3)
        budget.setExiting(['APP-1', 'APP-2'])
        expect(budget.dispatchCapacity([])).toBe(1)
        // A handoff of a delivering ticket is the same ticket, not a second one.
        expect(budget.dispatchCapacity(['APP-1'])).toBe(1)
        expect(budget.tryAcquire('pi-worker', dispatch)?.active).toBe(true)
        expect(budget.tryAcquire('pi-worker', dispatch)).toBeUndefined()
        const planning = budget.acquire('reviewer', planner)
        expect(budget.snapshot().pools.reviewer.queued).toBe(1)
        expect(budget.tryAcquire('reviewer', bot)?.active).toBe(true)
        budget.setExiting([])
        expect((await planning).active).toBe(true)
      } finally { await budget.close() }
    })

    it('always leaves one place for new work, however many deliveries wait', async () => {
      const { budget } = await fixture(1)
      try {
        budget.setExiting(['APP-1', 'APP-2', 'APP-3'])
        expect(budget.dispatchCapacity([])).toBe(1)
        expect(budget.tryAcquire('pi-worker', dispatch)?.active).toBe(true)
        expect(budget.tryAcquire('bash', exit)?.active).toBe(true)
      } finally { await budget.close() }
    })

    // Cross-project delivery budget reuse: allow exit and router bash concurrency up to 2*limit.
    it('allows concurrent exit and router bash leases up to 2*limit, preserves first-exit guarantee, and falls back to single channel under computeBrake', async () => {
      const { budget, press } = await fixture(4)
      const leases: Lease[] = []
      try {
        // limit = 4 => 2 * limit = 8 units => up to 4 concurrent bash leases (2 units each).
        const exitA = budget.tryAcquire('bash', { ...exit, ticketKey: 'ALPHA-1' })!
        const exitB = budget.tryAcquire('bash', { ...exit, ticketKey: 'BETA-1' })!
        const reviewA = budget.tryAcquire('bash', { ...router, ticketKey: 'ALPHA-2' })!
        const reviewB = budget.tryAcquire('bash', { ...router, ticketKey: 'BETA-2' })!
        leases.push(exitA, exitB, reviewA, reviewB)
        expect(leases.every(lease => lease?.active)).toBe(true)
        expect(budget.snapshot().pools.bash.active).toBe(4)

        // Exceeding 2 * limit is rejected for both exit and non-exit router bash.
        expect(budget.tryAcquire('bash', { ...exit, ticketKey: 'GAMMA-1' })).toBeUndefined()
        expect(budget.tryAcquire('bash', { ...router, ticketKey: 'GAMMA-2' })).toBeUndefined()

        // Active Pi sessions share the same 2 * limit budget pool.
        reviewB.release()
        const pi1 = budget.tryAcquire('pi-worker', worker)!
        const pi2 = budget.tryAcquire('pi-worker', worker)!
        expect(pi1.active && pi2.active).toBe(true)
        // activePi(2) + 2 * bash(3) = 8 == 2 * limit => another exit is rejected.
        expect(budget.tryAcquire('bash', { ...exit, ticketKey: 'GAMMA-1' })).toBeUndefined()
        pi1.release()
        pi2.release()
        const exitC = budget.tryAcquire('bash', { ...exit, ticketKey: 'GAMMA-1' })!
        expect(exitC.active).toBe(true)
        exitC.release()

        // Release all leases and verify first-exit guarantee still works even when 2*limit is already full.
        exitA.release()
        exitB.release()
        reviewA.release()
        const fullWorkers = Array.from({ length: 4 }, () => budget.tryAcquire('pi-worker', worker)!)
        const fullBash = Array.from({ length: 2 }, () => budget.tryAcquire('bash', worker)!)
        // activePi(4) + 2 * bash(2) = 8 == 2 * limit, yet first exit still succeeds to avoid starvation.
        const firstExit = budget.tryAcquire('bash', { ...exit, ticketKey: 'FIRST-1' })!
        expect(firstExit.active).toBe(true)
        // Second exit cannot bypass 2 * limit.
        expect(budget.tryAcquire('bash', { ...exit, ticketKey: 'SECOND-1' })).toBeUndefined()
        firstExit.release()
        fullBash.forEach(lease => lease.release())
        fullWorkers.forEach(lease => lease.release())

        // Under computeBrake (CPU or memory), bash falls back to a single channel even with high limit.
        await press({ cpu: 95 })
        expect(budget.admission()).toMatchObject({ zone: 'brake', reason: 'cpu' })
        const brakeExit = budget.tryAcquire('bash', { ...exit, ticketKey: 'BRAKE-1' })!
        expect(brakeExit.active).toBe(true)
        expect(brakeExit.startCi()).toBe(true)
        expect(budget.tryAcquire('bash', { ...exit, ticketKey: 'BRAKE-2' })).toBeUndefined()
        expect(budget.tryAcquire('bash', { ...router, ticketKey: 'BRAKE-3' })).toBeUndefined()
        brakeExit.release()

        await press({ cpu: 50, memory: 95 })
        expect(budget.admission()).toMatchObject({ zone: 'brake', reason: 'memory' })
        const memExit = budget.tryAcquire('bash', { ...exit, ticketKey: 'MEM-1' })!
        expect(memExit.active).toBe(true)
        expect(budget.tryAcquire('bash', { ...exit, ticketKey: 'MEM-2' })).toBeUndefined()
        memExit.release()
      } finally {
        leases.forEach(lease => lease?.release())
        await budget.close()
      }
    })

    // Active exit deliveries queue on the unified priority queue and support abort without leaking routerWaiting.
    it('queues exit bash requests ahead of equal-priority worker bash and removes aborted waiters cleanly', async () => {
      const { budget } = await fixture(2)
      try {
        // Fill 2 * limit = 4 with one exit and one worker bash.
        const activeExit = budget.tryAcquire('bash', { ...exit, ticketKey: 'ACTIVE-1' })!
        const activeWorkerBash = budget.tryAcquire('bash', worker)!

        // Non-exit router bash remains strictly nonblocking.
        await expect(budget.acquire('bash', router)).rejects.toThrow('Router resource requests must be nonblocking')

        // Queue a regular worker bash first, then an active exit delivery with the same priority.
        const queuedWorker = budget.acquire('bash', { ...worker, priority: 'medium', runId: 'worker-waiter' })
        const queuedExit = budget.acquire('bash', { ...exit, priority: 'medium', ticketKey: 'EXIT-WAITER' })
        const abortController = new AbortController()
        const abortedExit = budget.acquire('bash', { ...exit, priority: 'medium', ticketKey: 'ABORT-WAITER' }, { signal: abortController.signal })
        expect(budget.snapshot().pools.bash).toMatchObject({ active: 2, queued: 3 })

        abortController.abort()
        await expect(abortedExit).rejects.toMatchObject({ name: 'AbortError' })
        expect(budget.snapshot().pools.bash).toMatchObject({ active: 2, queued: 2 })

        // Releasing one slot wakes the exit delivery before the earlier equal-priority worker bash.
        activeWorkerBash.release()
        const grantedExit = await queuedExit
        expect(grantedExit.owner.ticketKey).toBe('EXIT-WAITER')
        expect(budget.snapshot().pools.bash).toMatchObject({ active: 2, queued: 1 })

        activeExit.release()
        const grantedWorker = await queuedWorker
        expect(grantedWorker.owner.runId).toBe('worker-waiter')
        grantedExit.release()
        grantedWorker.release()
      } finally { await budget.close() }
    })
  })

  it.each([
    ['git status --short', 'quick'],
    ['ls -la', 'quick'],
    ['rg TODO apps', 'quick'],
    ['git commit -am save', 'regular'],
    ['ls; sleep 60', 'regular'],
  ] as const)('classifies %s as a %s bash request', (command, expected) => {
    expect(classifyBashCommand(command)).toBe(expected)
  })

  // Dynamic compute resource control spec, §5.5 revision of 2026-12-09: the budget redline follows the memory brake line.
  it('DRC-HR-1 keeps the 80% memory redline on 16 GB and grants headroom down to a 4 GB buffer on 96 GB', async () => {
    let machine = fixedMachine({ memUsedPct: 50, rawMemUsedPct: 50 })
    const budget = new ResourceBudgetManager({ sample: async () => ({ machine, processes: [], stateDiskMB: 0 }) })
    try {
      await budget.sample()
      expect(budget.snapshot().remaining.memMB).toBeCloseTo(4_915.2)
      machine = fixedMachine({ memoryTotalMB: 98_304, memUsedPct: 90, rawMemUsedPct: 90 })
      await budget.sample()
      expect(budget.admission()).toMatchObject({ open: true, zone: 'green' })
      expect(budget.snapshot().remaining.memMB).toBeCloseTo(5_734.4)
      expect(budget.tryAcquire('pi-worker', worker)?.active).toBe(true)
      machine = fixedMachine({ memoryTotalMB: 98_304, memUsedPct: 96, rawMemUsedPct: 96 })
      await budget.sample()
      expect(budget.admission()).toMatchObject({ open: false, zone: 'brake', reason: 'memory' })
      expect(budget.snapshot().remaining.memMB).toBeLessThan(0)
    } finally { budget.close() }
  })

  it('reuses a single resident hidden Windows PowerShell probe and combines swap and process queries', async () => {
    const root = await mkdtemp(join(tmpdir(), 'windows-probe-'))
    let at = 0
    let idle = 0
    const responses = [
      '409600 307200\t0 0 0 1024 0;101 101 1 20480 0;202 202 101 10240 0',
      '409600 204800\t101 101 1 24576 0',
      '\t101 101 1 16384 0',
    ]
    function makeProbe(respond = true) {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: null,
        exitCode: null as number | null, signalCode: null, kill: vi.fn(() => true),
      })
      child.stdin.setEncoding('utf8')
      if (respond) {
        child.stdin.on('data', () => {
          const next = responses.shift() ?? '\t'
          child.stdout.write(`${next}\r\n`)
        })
      }
      child.stdin.once('finish', () => child.emit('close', 0, null))
      return child
    }
    const probes = [makeProbe(), makeProbe()]
    const spawnProbe = vi.fn(() => probes.shift() as unknown as ChildProcess)
    const sampler = new SystemResourceSampler(root, {
      platform: 'win32', now: () => at, cpu: () => cpu(idle / 4, idle), load: () => 0,
      memory: () => ({ total: 16 * 1024 ** 3, free: 12 * 1024 ** 3 }),
      statfs: async () => ({ bavail: 30 * 1024 ** 2, bsize: 4096 }),
      command: vi.fn(async () => { throw new Error('Should not cold-start per-sample commands when resident probe is active') }),
      readFile: async () => { throw new Error('No /proc on Windows') },
      spawn: spawnProbe,
    })
    const budget = new ResourceBudgetManager(sampler)
    try {
      at = 5_000
      idle += 80
      const first = await sampler.sample()
      expect(first.machine).toMatchObject({ swapUsedMB: 100, stale: false })
      expect(first.processes).toEqual([
        { pid: 101, pgid: 101, ppid: 1, memMB: 20, cores: 0 },
        { pid: 202, pgid: 202, ppid: 101, memMB: 10, cores: 0 },
      ])

      at += 60_000
      idle += 80
      const second = await sampler.sample()
      expect(second.machine).toMatchObject({ swapUsedMB: 200, swapSlopeMBPerMin: 100, stale: false })
      expect(second.processes).toEqual([{ pid: 101, pgid: 101, ppid: 1, memMB: 24, cores: 0 }])
      expect(spawnProbe).toHaveBeenCalledTimes(1)
      expect(spawnProbe).toHaveBeenCalledWith('powershell.exe',
        expect.arrayContaining(['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', expect.any(String)]),
        expect.objectContaining({ detached: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }))

      // Unexpected exit rebuilds the resident probe cleanly on the next sample.
      const firstChild = spawnProbe.mock.results[0]!.value as unknown as ReturnType<typeof makeProbe>
      firstChild.emit('close', 1, null)
      at += 5_000
      idle += 80
      const third = await sampler.sample()
      expect(third.machine).toMatchObject({ swapUsedMB: null, stale: false })
      expect(third.processes).toEqual([{ pid: 101, pgid: 101, ppid: 1, memMB: 16, cores: 0 }])
      expect(spawnProbe).toHaveBeenCalledTimes(2)
    } finally {
      await budget.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('kills and rebuilds a timed-out Windows resource probe and merges fallback commands into one query', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const wedged = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: null,
        exitCode: null as number | null, signalCode: null, kill: vi.fn(() => true),
      })
      const healthy = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: null,
        exitCode: null as number | null, signalCode: null, kill: vi.fn(() => true),
      })
      healthy.stdin.on('data', () => healthy.stdout.write('2048 1024\t42 42 1 4096 0\n'))
      healthy.stdin.once('finish', () => healthy.emit('close', 0, null))
      const children = [wedged, healthy]
      const spawnProbe = vi.fn(() => children.shift() as unknown as ChildProcess)
      const probe = new WindowsResourceProbe(spawnProbe)

      const pending = probe.sample()
      const timedOut = pending.catch(error => error)
      await vi.advanceTimersByTimeAsync(WINDOWS_RESOURCE_PROBE_TIMEOUT_MS)
      expect(await timedOut).toBeInstanceOf(Error)
      expect(wedged.kill).toHaveBeenCalledWith('SIGKILL')
      await expect(probe.sample()).resolves.toEqual({
        swapUsedMB: 1,
        processes: [{ pid: 42, pgid: 42, ppid: 1, memMB: 4, cores: 0 }],
      })
      expect(spawnProbe).toHaveBeenCalledTimes(2)
      await probe.close()

      expect(parseWindowsResourceLine('\t55 55 1 2048 0')).toEqual({
        processes: [{ pid: 55, pgid: 55, ppid: 1, memMB: 2, cores: 0 }],
      })

      const command = vi.fn(async () => '\t55 55 1 2048 0\r\n')
      const customSampler = new SystemResourceSampler('/state', {
        platform: 'win32', now: () => 5_000, cpu: () => cpu(20, 80), load: () => 0,
        memory: () => ({ total: 16 * 1024 ** 3, free: 12 * 1024 ** 3 }),
        statfs: async () => ({ bavail: 30 * 1024 ** 2, bsize: 4096 }),
        command, readFile: async () => '',
      })
      const result = await customSampler.sample()
      expect(command).toHaveBeenCalledTimes(1)
      expect(result.processes).toEqual([{ pid: 55, pgid: 55, ppid: 1, memMB: 2, cores: 0 }])
      expect(result.machine.swapUsedMB).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores legacy calibration and never charges a historical peak to a new command', async () => {
    const root = await mkdtemp(join(tmpdir(), 'resource-calibration-'))
    const fakeGroup = 2_147_483_646
    const observed = sample()
    observed.processes = [{ pid: fakeGroup, pgid: fakeGroup, ppid: 1, memMB: 1024, cores: 2 }]
    const budget = new ResourceBudgetManager({ sample: async () => observed })
    const restored = new ResourceBudgetManager({ sample: async () => observed })
    try {
      const path = join(root, 'resource-calibration.json')
      await writeFile(path, JSON.stringify({ memMB: 8000, cores: 8 }))
      await budget.useWorkspace(root)
      const lease = budget.tryAcquire('bash', bot)!
      lease.attach(fakeGroup)
      await budget.sample()
      lease.release()
      await budget.close()
      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ memMB: 8000, cores: 8 })
      await restored.useWorkspace(root)
      expect(restored.tryAcquire('bash', bot)?.weight).toEqual({ memMB: 0, cores: 0 })
    } finally {
      budget.close()
      restored.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})
