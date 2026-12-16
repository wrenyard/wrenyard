import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir, type CpuInfo } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ResourceBudgetManager } from '../lib/core/resources/budget-manager.mts'
import { initialMachine, parseLinuxMemory, parseMacSwap, SystemResourceSampler, type ResourceSample, type ResourceSensors } from '../lib/core/resources/sampler.mts'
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
      expect(budget.tryAcquire('pi-worker', worker)).toBeUndefined()
      const held = await budget.acquire('bash', bot)
      expect(budget.tryAcquire('bash', bot)).toBeUndefined()
      expect(budget.tryAcquire('bash', router)).toBeUndefined()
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
