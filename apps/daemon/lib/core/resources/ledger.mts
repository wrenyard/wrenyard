import type { ProcessOwner, ResourceLedger, Weight } from '@wrenyard/protocol/workspace'
import type { ProcessResources } from './sampler.mts'

export type { ProcessOwner, ResourceLedger, Weight } from '@wrenyard/protocol/workspace'
export type GroupOwner = Exclude<ProcessOwner, 'daemon'>

export function emptyLedger(): ResourceLedger {
  return { daemon: emptyWeight(), piWorker: emptyWeight(), reviewer: emptyWeight(), bot: emptyWeight(), bash: emptyWeight(), specGate: emptyWeight(),
    stateDiskMB: null, stateDiskStale: true }
}

export function emptyWeight(): Weight { return { memMB: 0, cores: 0 } }

export function addWeight(total: Weight, value: Weight): void {
  total.memMB += value.memMB
  total.cores += value.cores
}

export function attributeProcesses(processes: readonly ProcessResources[], owners: ReadonlyMap<number, GroupOwner>) {
  const ledger = emptyLedger()
  const groups = new Map<number, Weight>()
  const byPid = new Map(processes.map(row => [row.pid, row]))
  const groupByPid = new Map<number, number | null>([[process.pid, 0]])

  function resolveGroup(row: ProcessResources): number | null {
    const path: number[] = []
    let ancestor: ProcessResources | undefined = row
    let group: number | null = null
    while (ancestor) {
      const known = groupByPid.get(ancestor.pid)
      if (known !== undefined) { group = known; break }
      if (owners.has(ancestor.pgid)) { group = ancestor.pgid; break }
      path.push(ancestor.pid)
      // Seed the cache before looking at the parent, in case a PID was recycled during the scan.
      groupByPid.set(ancestor.pid, null)
      ancestor = byPid.get(ancestor.ppid)
    }
    for (const pid of path) groupByPid.set(pid, group)
    return group
  }

  for (const row of processes) {
    const group = resolveGroup(row)
    if (group === null) continue
    if (group === 0) {
      addWeight(ledger.daemon, row)
      continue
    }
    addWeight(ledger[owners.get(group)!], row)
    const weight = groups.get(group) ?? emptyWeight()
    addWeight(weight, row)
    groups.set(group, weight)
  }
  return { ledger, groups }
}
