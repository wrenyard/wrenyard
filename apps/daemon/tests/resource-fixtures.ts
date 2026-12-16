import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveWrenyardRouterDir } from '@wrenyard/paths'
import { ResourceBudgetManager } from '../lib/core/resources/budget-manager.mts'
import { initialMachine, type MachineResources } from '../lib/core/resources/sampler.mts'

export function fixedMachine(overrides: Partial<MachineResources> = {}): MachineResources {
  return { ...initialMachine(16_384, 10), sampledAt: Date.now(), stale: false, memUsedPct: 30, rawMemUsedPct: 30,
    cpuBusyPct: 10, rawCpuBusyPct: 10, diskFreeGB: 40, swapUsedMB: 0, swapSlopeMBPerMin: 0, ...overrides }
}

// Only the test daemon entry point reads this environment variable.
export const resourceFixtureEnv = { WRENYARD_TEST_RESOURCE_SAMPLE: JSON.stringify(fixedMachine({ sampledAt: null })) }

export async function fixedBudget(initialLimit = 2): Promise<ResourceBudgetManager> {
  const budget = new ResourceBudgetManager({ sample: async () => ({ machine: fixedMachine(), processes: [], stateDiskMB: 0 }) },
    undefined, { initialLimit, parallelism: 10 })
  await budget.sample()
  return budget
}

export function seedAdmissionLimit(workspace: string, state: string, limit: number): void {
  const dir = resolveWrenyardRouterDir(workspace, { WRENYARD_STATE_HOME: state })
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'controller.json'), JSON.stringify({ limit, zone: 'hold', changedAt: Date.now() }))
}
