import { afterEach, describe, expect, it, vi } from 'vitest'
import { ResourceBudgetManager } from '../lib/core/resources/budget-manager.mts'
import { fixedMachine } from './resource-fixtures.ts'

// Unified execution scheduler spec. Use real lease release and a simulated host clock.
describe('shared execution window', () => {
  afterEach(() => vi.useRealTimers())

  it('caps mixed roles at eight and drains a decrease without revoking running sessions', async () => {
    let cpuBusyPct = 10
    const budget = new ResourceBudgetManager({ sample: async () => ({ machine: fixedMachine({ cpuBusyPct }), processes: [], stateDiskMB: 0 }) },
      undefined, { initialLimit: 32, parallelism: 32 })
    const active = Array.from({ length: 8 }, (_, i) => i % 2 ? budget.tryAcquire('reviewer', { class: 'bot' })! : budget.tryAcquire('pi-worker', { class: 'worker' })!)
    expect(budget.activePi).toBe(8)
    expect(budget.tryAcquire('pi-worker', { class: 'worker', todoId: 'continuation' })).toBeUndefined()
    expect(budget.tryAcquire('reviewer', { class: 'reviewer' })).toBeUndefined()
    cpuBusyPct = 90
    await budget.sample()
    expect(budget.admission().limit).toBe(4)
    expect(active.every(lease => lease.active)).toBe(true)
    cpuBusyPct = 10
    await budget.sample()
    expect(budget.availableWorkerSlots()).toBe(0)
    await budget.close()
  })

  it.each(['bash', 'pi-worker'] as const)('orders %s by urgency and ages an older waiter ahead of new urgent work', async pool => {
    vi.useFakeTimers()
    const budget = new ResourceBudgetManager({ sample: async () => ({ machine: fixedMachine(), processes: [], stateDiskMB: 0 }) }, undefined, { initialLimit: 1 })
    const held = budget.tryAcquire(pool, { class: 'worker' })!
    const old = budget.acquire(pool, { class: 'worker', priority: 'low' })
    const urgent = budget.acquire(pool === 'bash' ? pool : 'reviewer', { class: 'bot', priority: 'urgent' })
    held.release()
    const first = await urgent
    vi.advanceTimersByTime(90_000)
    const late = budget.acquire(pool, { class: 'worker', priority: 'urgent' })
    first.release()
    const aged = await old
    expect(aged.queuedMs).toBe(90_000)
    aged.release()
    expect((await late).active).toBe(true)
    await budget.close()
  })

  it('keeps the last place through handoff and counts each Pi lease once', async () => {
    const budget = new ResourceBudgetManager({ sample: async () => ({ machine: fixedMachine(), processes: [], stateDiskMB: 0 }) }, undefined, { initialLimit: 2 })
    const first = await budget.acquire('pi-worker', { class: 'worker', ticketKey: 'first' })
    const second = await budget.acquire('pi-worker', { class: 'worker', ticketKey: 'second' })
    second.release()
    expect(budget.canDispatch(['first', 'second'])).toBe(false)
    const review = await budget.acquire('reviewer', { class: 'bot', ticketKey: 'second' })
    expect(budget.activePi).toBe(2)
    first.release()
    expect(budget.dispatchCapacity(['second'])).toBe(1)
    review.release()
    expect(budget.dispatchCapacity([])).toBe(2)
    await budget.close()
  })

  it('admits another command after two idle seconds without a Router backlog or a release', async () => {
    vi.useFakeTimers()
    const budget = new ResourceBudgetManager({ sample: async () => ({ machine: fixedMachine(), processes: [], stateDiskMB: 0 }) }, undefined, { initialLimit: 1, parallelism: 8 })
    await budget.start()
    await budget.acquire('bash', { class: 'worker' })
    const pending = budget.acquire('bash', { class: 'worker' })
    await vi.advanceTimersByTimeAsync(2_000)
    expect((await pending).queuedMs).toBe(2_000)
    await budget.close()
  })
})
