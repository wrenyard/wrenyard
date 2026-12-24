import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { advanceAdmission, initialAdmission } from '../lib/core/resources/admission-controller.mts'
import { enforceDaemonAdmission } from '../lib/daemon/daemon.mts'
import { ResourceBudgetManager } from '../lib/core/resources/budget-manager.mts'
import type { MachineResources } from '../lib/core/resources/sampler.mts'
import { registerCoreHandlers } from '../lib/server/handlers/core.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedMachine } from './resource-fixtures.ts'

const green = fixedMachine({ diskFreeGB: 20, loadPerCore: 100 })
const full = { backlog: true, running: 10 }
it.each(['agent.wake', 'routine.run', 'session.send'] as const)('keeps %s open when the state volume reports low or unavailable disk', method => {
  for (const status of ['low', 'unavailable'] as const) {
    expect(() => enforceDaemonAdmission(method, {}, {
      isShuttingDown: () => false,
      blockedDuringShutdown: new Set(),
      blockedDuringSwitch: new Set(),
      lowDiskState: () => ({ status, availableBytes: 0, minimumBytes: 1, error: status === 'unavailable' ? 'sample failed' : null }),
    })).not.toThrow()
  }
})

it('reports the current brake and clears its reason at the disk threshold in daemon.status', async () => {
  const machine = fixedMachine({ diskFreeGB: 19.3 })
  const budget = new ResourceBudgetManager({ sample: async () => ({ machine, processes: [], stateDiskMB: 0 }) })
  const router = new RpcRouter()
  registerCoreHandlers(router, { startedAt: Date.now(), workspaceRoot: '.', resourceSnapshot: () => budget.snapshot() })
  await budget.sample()
  expect(await router.invoke('daemon.status', {})).toMatchObject({ admission: {
    zone: 'brake', reason: 'disk', diskFreeGB: 19.3, memUsedPct: 30, cpuBusyPct: 10,
  } })
  machine.diskFreeGB = 20
  await budget.sample()
  expect(await router.invoke('daemon.status', {})).toMatchObject({ admission: { zone: 'hold', reason: null, diskFreeGB: 20 } })
  await budget.close()
})

// Dynamic compute resource control spec, §5.5 and DRC_3a–DRC_3d.
describe('AIMD admission', () => {
  it('DRC_3a adds one per two seconds of green with a backlog and a full window, up to available parallelism', () => {
    let state = initialAdmission(0, 4)
    expect(initialAdmission(0, 1).limit).toBe(1)
    state = advanceAdmission(state, green, 0, 4, full)
    state = advanceAdmission(state, green, 1_999, 4, full)
    expect(state).toMatchObject({ zone: 'green', limit: 2 })
    state = advanceAdmission(state, green, 30_000, 4, { backlog: false, running: 2 })
    expect(state.limit).toBe(2)
    state = advanceAdmission(state, green, 35_000, 4, { backlog: true, running: 1 })
    expect(state.limit).toBe(2)
    state = advanceAdmission(state, green, 40_000, 4, { backlog: true, running: 2 })
    expect(state.limit).toBe(3)
    state = advanceAdmission(state, green, 41_999, 4, full)
    expect(state.limit).toBe(3)
    state = advanceAdmission(state, green, 42_000, 4, full)
    expect(state.limit).toBe(4)
    expect(advanceAdmission(state, green, 500_000, 4, full).limit).toBe(4)
  })

  it('DRC_3b holds at 60%–80% and restarts the green window after crossing the deadband', () => {
    let state = advanceAdmission(initialAdmission(0, 8), green, 0, 8, full)
    for (const [index, [memUsedPct, cpuBusyPct]] of [[60, 50], [50, 79.999], [75, 59], [40, 60]].entries()) {
      state = advanceAdmission(state, { ...green, memUsedPct, cpuBusyPct }, 30_000 + index * 5_000, 8, full)
      expect(state).toMatchObject({ limit: 2, zone: 'hold' })
    }
    state = advanceAdmission(state, green, 50_000, 8, full)
    expect(advanceAdmission(state, green, 51_999, 8, full).limit).toBe(2)
    expect(advanceAdmission(state, green, 52_000, 8, full).limit).toBe(3)
  })

  it.each([
    ['memory', { memUsedPct: 80 }], ['cpu', { cpuBusyPct: 80 }],
    ['swap', { swapSurging: true, swapSlopeMBPerMin: 256, memUsedPct: 60 }], ['disk', { diskFreeGB: 19.999 }],
  ] as const)('DRC_3c brakes immediately for %s, halves at most once per minute and stops at one', (reason, trigger) => {
    const pressure = { ...green, ...trigger }
    let state = advanceAdmission(initialAdmission(0, 10, 9), pressure, 0, 10)
    const expectedLimit = reason === 'disk' ? 9 : 4
    expect(state).toMatchObject({ limit: expectedLimit, zone: 'brake', reason })
    state = advanceAdmission(state, pressure, 59_999, 10)
    expect(state.limit).toBe(expectedLimit)
    state = advanceAdmission(state, pressure, 60_000, 10)
    expect(state.limit).toBe(reason === 'disk' ? 9 : 2)
    state = advanceAdmission(state, pressure, 120_000, 10)
    expect(state.limit).toBe(reason === 'disk' ? 9 : 1)
    expect(advanceAdmission(state, pressure, 180_000, 10).limit).toBe(reason === 'disk' ? 9 : 1)
  })

  it('DRC_3d requires all pressure to clear, reopening in hold before starting a new green window', () => {
    let state = advanceAdmission(initialAdmission(0, 8, 8), { ...green, memUsedPct: 80, swapSurging: true }, 0, 8)
    state = advanceAdmission(state, { ...green, memUsedPct: 60, swapSurging: true }, 5_000, 8)
    expect(state).toMatchObject({ limit: 4, zone: 'brake', reason: 'swap' })
    state = advanceAdmission(state, green, 10_000, 8, full)
    expect(state).toMatchObject({ limit: 4, zone: 'hold' })
    state = advanceAdmission(state, { ...green, cpuBusyPct: 80 }, 15_000, 8, full)
    expect(state).toMatchObject({ limit: 4, zone: 'brake', reason: 'cpu' })
    state = advanceAdmission(state, green, 20_000, 8, full)
    state = advanceAdmission(state, green, 25_000, 8, full)
    expect(state).toMatchObject({ limit: 4, zone: 'green', greenSince: 25_000 })
  })

  it('DRC_3d closes admission after three consecutive failed samples and reopens after a fresh sample', async () => {
    let failing = false
    const budget = new ResourceBudgetManager({ sample: async () => {
      if (failing) throw new Error('sample unavailable')
      return { machine: fixedMachine(), processes: [], stateDiskMB: 0 }
    } }, undefined, { parallelism: 8, initialLimit: 4 })
    await budget.sample()
    failing = true
    for (let i = 1; i <= 2; i++) {
      await budget.sample()
      expect(budget.admission()).toMatchObject({ open: true, limit: 4 })
      expect(budget.snapshot().machine).toMatchObject({ stale: true, consecutiveFailures: i, memUsedPct: 30 })
    }
    await budget.sample()
    expect(budget.admission()).toMatchObject({ open: false, limit: 2, zone: 'brake', reason: 'sampler' })
    failing = false
    await budget.sample()
    expect(budget.admission()).toMatchObject({ open: true, limit: 2, zone: 'hold' })
    budget.close()
  })

  it('samples live demand and restores the limit and braking cooldown after a restart or workspace switch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-'))
    const other = join(dir, 'other')
    mkdirSync(other)
    const epoch = Date.now()
    const clock = vi.spyOn(Date, 'now')
    let memory = 30
    let hasBacklog = false
    const sampler = { sample: async () => ({ machine: fixedMachine({ memUsedPct: memory }), processes: [], stateDiskMB: 0 }) }
    const create = () => new ResourceBudgetManager(sampler, undefined, { parallelism: 8 })
    const budget = create()
    const restored = create()
    const read = () => JSON.parse(readFileSync(join(dir, 'controller.json'), 'utf8'))
    try {
      clock.mockReturnValue(epoch)
      writeFileSync(join(dir, 'controller.json'), JSON.stringify({ limit: 4, zone: 'hold', changedAt: epoch }))
      await budget.useWorkspace(dir, () => ({ backlog: hasBacklog, running: 4 }))
      await budget.sample()
      clock.mockReturnValue(epoch + 30_000)
      await budget.sample()
      expect(budget.admission().limit).toBe(4)
      hasBacklog = true
      await budget.sample()
      expect(read()).toMatchObject({ limit: 5, zone: 'green', changedAt: epoch + 30_000 })
      memory = 80
      clock.mockReturnValue(epoch + 125_000)
      await budget.sample()
      expect(read()).toMatchObject({ limit: 2, zone: 'brake' })
      await budget.close()
      await restored.useWorkspace(dir)
      expect(restored.admission()).toMatchObject({ open: false, limit: 2, zone: 'brake' })
      clock.mockReturnValue(epoch + 130_000)
      await restored.sample()
      expect(restored.admission().limit).toBe(2)
      memory = 70
      clock.mockReturnValue(epoch + 135_000)
      await restored.sample()
      await restored.useWorkspace(other)
      expect(restored.admission()).toMatchObject({ limit: 2, open: true, zone: 'hold' })
      await restored.useWorkspace(dir)
      expect(restored.admission()).toMatchObject({ limit: 2, open: true, zone: 'hold' })
      memory = 80
      clock.mockReturnValue(epoch + 140_000)
      await restored.sample()
      expect(restored.admission()).toMatchObject({ limit: 2, open: false, zone: 'brake' })
      clock.mockReturnValue(epoch + 185_000)
      await restored.sample()
      expect(restored.admission().limit).toBe(1)
    } finally {
      await budget.close()
      await restored.close()
      clock.mockRestore()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // Dynamic compute resource control spec, §5.5 revision of 2026-12-09 (large-memory workstations), DRC-HR-1.
  const workstation = (memUsedPct: number, overrides: Partial<MachineResources> = {}) =>
    fixedMachine({ memoryTotalMB: 98_304, memUsedPct, ...overrides })

  it('DRC-HR-1 recovers a 96 GB workstation from one slot at 65%–70% memory after two seconds of green despite a paging file surge', () => {
    let state = advanceAdmission(initialAdmission(0, 10, 1), workstation(65, { cpuBusyPct: 80 }), 0, 10, full)
    expect(state).toMatchObject({ limit: 1, zone: 'brake', reason: 'cpu' })
    state = advanceAdmission(state, workstation(70, { swapSurging: true, swapSlopeMBPerMin: 400 }), 5_000, 10, full)
    expect(state).toMatchObject({ limit: 1, zone: 'hold' })
    state = advanceAdmission(state, workstation(70, { swapSurging: true }), 10_000, 10, full)
    expect(state).toMatchObject({ limit: 1, zone: 'green' })
    expect(advanceAdmission(state, workstation(70, { swapSurging: true }), 11_999, 10, full).limit).toBe(1)
    state = advanceAdmission(state, workstation(70, { swapSurging: true }), 40_000, 10, full)
    expect(state).toMatchObject({ limit: 2, zone: 'green' })
    expect(advanceAdmission(state, workstation(70), 70_000, 10, full).limit).toBe(3)
  })

  it('DRC-HR-1 brakes a 96 GB workstation only once under 4 GB stays free, or Swap surges under 8 GB free', () => {
    const zoneOf = (machine: MachineResources) => advanceAdmission(initialAdmission(0, 8), machine, 0, 8, full)
    expect(zoneOf(workstation(85))).toMatchObject({ zone: 'green' })
    expect(zoneOf(workstation(94))).toMatchObject({ zone: 'hold' })
    expect(zoneOf(workstation(95))).toMatchObject({ zone: 'hold' })
    expect(zoneOf(workstation(96))).toMatchObject({ zone: 'brake', reason: 'memory' })
    expect(zoneOf(workstation(92, { swapSurging: true }))).toMatchObject({ zone: 'brake', reason: 'swap' })
    expect(zoneOf(workstation(91, { swapSurging: true }))).toMatchObject({ zone: 'green' })
  })

  it('DRC-HR-1 keeps the 16 GB lines: 80% still brakes, 60% is not green and Swap counts under 8 GB free', () => {
    const zoneOf = (overrides: Partial<MachineResources>) => advanceAdmission(initialAdmission(0, 8), { ...green, ...overrides }, 0, 8, full)
    expect(zoneOf({ memUsedPct: 79.999 })).toMatchObject({ zone: 'hold' })
    expect(zoneOf({ memUsedPct: 80 })).toMatchObject({ zone: 'brake', reason: 'memory' })
    expect(zoneOf({ memUsedPct: 60 })).toMatchObject({ zone: 'hold' })
    expect(zoneOf({ memUsedPct: 59.999 })).toMatchObject({ zone: 'green' })
    expect(zoneOf({ memUsedPct: 50, swapSurging: true })).toMatchObject({ zone: 'green' })
    expect(zoneOf({ memUsedPct: 50.001, swapSurging: true })).toMatchObject({ zone: 'brake', reason: 'swap' })
  })
})
