// L3 half of resource-budget.spec.ts: these tests start real child processes (sh, ps, sysctl). The in-process cases stay in
// resource-budget.spec.ts. docs/development.md describes the test tiers.
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ResourceBudgetManager, groupExists } from '../lib/core/resources/budget-manager.mts'
import { initialMachine, SystemResourceSampler, type ResourceSample } from '../lib/core/resources/sampler.mts'

function sample(memUsedPct = 50, cpuBusyPct = 50): ResourceSample {
  return { machine: { ...initialMachine(16_384, 8), sampledAt: Date.now(), stale: false, memUsedPct, cpuBusyPct,
    rawMemUsedPct: memUsedPct, rawCpuBusyPct: cpuBusyPct, diskFreeGB: 45, swapUsedMB: 0, loadPerCore: 10_000 }, processes: [], stateDiskMB: 0 }
}

async function startGroup(): Promise<ChildProcess> {
  const child = spawn('/bin/sh', ['-c', 'sleep 60 & wait'], { detached: true, stdio: 'ignore' })
  await once(child, 'spawn')
  return child
}

async function stopGroup(child: ChildProcess) {
  if (!groupExists(child.pid!)) return
  const closed = child.exitCode === null && child.signalCode === null ? once(child, 'close') : undefined
  process.kill(-child.pid!, 'SIGKILL')
  await closed
}

const bot = { class: 'bot' } as const
const router = { class: 'router' } as const
const worker = { class: 'worker' } as const

// Dynamic compute resource control spec, DRC_1a–DRC_1e.
describe('resource sampling and budget leases', () => {

  it.skipIf(!['darwin', 'linux'].includes(process.platform))('DRC_1b attributes RSS by real PGID and reports the daemon separately', async () => {
    const root = await mkdtemp(join(tmpdir(), 'resource-ledger-'))
    const sampler = new SystemResourceSampler(root)
    let observed: ResourceSample
    const budget = new ResourceBudgetManager({ sample: async () => (observed = await sampler.sample()) }, undefined, { initialLimit: 3 })
    const children: ChildProcess[] = []
    try {
      await writeFile(join(root, 'state'), Buffer.alloc(64 * 1024, 42))
      const pi = await startGroup()
      children.push(pi)
      const shell = await startGroup()
      children.push(shell)
      const botPi = await startGroup()
      children.push(botPi)
      const acceptance = await startGroup()
      children.push(acceptance)
      budget.tryAcquire('pi-worker', worker)!.attach(pi.pid!)
      budget.tryAcquire('bash', bot)!.attach(shell.pid!)
      budget.trackGroup(botPi.pid!, 'bot')
      budget.tryAcquire('bash', router)!.attach(acceptance.pid!)
      await budget.useWorkspace(root)
      await expect.poll(async () => {
        await budget.sample()
        return children.map(child => observed.processes.filter(row => row.pgid === child.pid).length)
      }).toEqual([2, 2, 2, 2])
      const snapshot = budget.snapshot()
      const byGroup = (pid: number) => observed.processes.filter(row => row.pgid === pid).reduce((rss, row) => rss + row.memMB, 0)
      expect(snapshot.ledger.piWorker.memMB).toBe(byGroup(pi.pid!))
      expect(snapshot.ledger.bash.memMB).toBe(byGroup(shell.pid!))
      expect(snapshot.ledger.bot.memMB).toBe(byGroup(botPi.pid!))
      expect(snapshot.ledger.specGate.memMB).toBe(byGroup(acceptance.pid!))
      expect(snapshot.ledger.daemon.memMB).toBeGreaterThanOrEqual(observed!.processes.find(row => row.pid === process.pid)!.memMB)
      expect(snapshot.ledger.stateDiskMB).toBeGreaterThan(0)
      expect(snapshot.pools.bash.reserved.memMB).toBe(0)
      expect(snapshot.pools['pi-worker'].reserved.memMB).toBeCloseTo(Math.max(0, 200 - byGroup(pi.pid!)))
    } finally {
      await budget.close()
      await Promise.all(children.map(stopGroup))
      await rm(root, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('DRC_1e reclaims a killed PGID within the next sample and cancels queued requests', async () => {
    const budget = new ResourceBudgetManager({ sample: async () => sample(90, 90) })
    const child = spawn('/bin/sh', ['-c', 'exec sleep 60'], { detached: true, stdio: 'ignore' })
    try {
      await once(child, 'spawn')
      await budget.start()
      const held = budget.tryAcquire('bash', bot)!
      held.attach(child.pid!)
      const controller = new AbortController()
      const cancelled = budget.acquire('bash', bot, { signal: controller.signal })
      const rejected = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
      const next = budget.acquire('bash', bot)
      controller.abort()
      await rejected
      expect(budget.snapshot().pools.bash).toMatchObject({ active: 1, queued: 1 })
      await stopGroup(child)
      await expect.poll(() => budget.snapshot().pools.bash.queued, { timeout: 6_000 }).toBe(0)
      const replacement = await next
      expect(held.active).toBe(false)
      held.release()
      expect(replacement.active).toBe(true)
      replacement.release()
      replacement.release()
      expect(budget.snapshot().pools.bash).toMatchObject({ active: 0, queued: 0 })
    } finally {
      budget.close()
      await stopGroup(child)
    }
  }, 10_000)
})
