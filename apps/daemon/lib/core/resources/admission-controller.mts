import { MIN_ADMISSION_DISK_GB, type AdmissionView } from '@wrenyard/protocol/workspace'
import type { MachineResources } from './sampler.mts'

export { ADMISSION_ZONES, PRESSURE_REASONS, type AdmissionView } from '@wrenyard/protocol/workspace'
export const GREEN_WINDOW_MS = 2_000
const BRAKE_COOLDOWN_MS = 60_000
const CRITICAL_BRAKE_MS = 10 * 60_000
const ALERT_COOLDOWN_MS = 30 * 60_000
const MEMORY_REDLINE = 0.8
const MEMORY_FREE_BRAKE_MB = 4096
const MEMORY_FREE_GREEN_MB = 8192

export interface AdmissionState extends Omit<AdmissionView, 'open'> {
  greenSince?: number
  lastDecreaseAt?: number
}

// Admission changedAt also changes when the concurrency limit drops during a continuous brake.
export class AdmissionAlerts {
  private brakeSince?: number
  private previous?: string
  private readonly lastSent = new Map<string, number>()

  observe(state: Pick<AdmissionView, 'zone' | 'reason'>, diskFreeGB: number | null, now: number) {
    if (state.zone !== 'brake') {
      this.brakeSince = undefined
      this.previous = undefined
      this.lastSent.clear()
      return
    }
    this.brakeSince ??= now
    // Other pressure can mask low disk in the controller's single diagnostic reason.
    const reason = diskFreeGB !== null && diskFreeGB < MIN_ADMISSION_DISK_GB ? 'disk' : state.reason
    if (!reason) return
    const critical = reason === 'disk' || now - this.brakeSince > CRITICAL_BRAKE_MS
    const kind = critical ? 'system.resource_brake' : 'system.resource_pressure'
    // Escalation must reach critical-only subscribers even during the pressure cooldown.
    const signature = `${kind}:${reason}`
    if (signature === this.previous) return
    this.previous = signature
    const previous = this.lastSent.get(signature)
    if (previous !== undefined && now - previous < ALERT_COOLDOWN_MS) return
    this.lastSent.set(signature, now)
    return { kind, reason } as const
  }
}

export interface AdmissionDemand {
  backlog: boolean
  running: number
}

type Watermarks = Pick<MachineResources, 'memoryTotalMB' | 'memUsedPct' | 'cpuBusyPct' | 'diskFreeGB' | 'swapSurging' | 'stale' | 'consecutiveFailures'>

/** Used memory in MB at which a host is out of headroom, shared by the brake and the budget redline. */
export function memoryRedlineMB(memoryTotalMB: number): number {
  // A large host brakes once under 4 GB stays free (at least 85% in use); a 16 GB host keeps its 80% line.
  return Math.max(MEMORY_REDLINE * memoryTotalMB, memoryTotalMB - MEMORY_FREE_BRAKE_MB)
}

function freeMemoryMB(machine: Watermarks): number | null {
  return machine.memUsedPct === null ? null : machine.memoryTotalMB * (1 - machine.memUsedPct / 100)
}

/** Memory is green below 60% in use or with at least 8 GB free, so a large host is not locked out at 65%–70%. */
function memoryGreen(machine: Watermarks): boolean {
  return machine.memUsedPct !== null && (machine.memUsedPct < 60
    || machine.memoryTotalMB * (1 - machine.memUsedPct / 100) >= MEMORY_FREE_GREEN_MB)
}

export function initialAdmission(now: number, ceiling: number, limit = 2): AdmissionState {
  return { limit: Math.max(1, Math.min(limit, ceiling)), zone: 'hold', changedAt: now }
}

function pressure(machine: Watermarks, freeMemMB: number | null): AdmissionView['reason'] {
  if (machine.consecutiveFailures >= 3) return 'sampler'
  if (freeMemMB !== null && machine.memoryTotalMB - freeMemMB >= memoryRedlineMB(machine.memoryTotalMB)) return 'memory'
  if (machine.cpuBusyPct !== null && machine.cpuBusyPct >= 80) return 'cpu'
  // Paging file growth is not thrashing while at least 8 GB of physical memory stays free.
  if (machine.swapSurging && (freeMemMB === null || freeMemMB < MEMORY_FREE_GREEN_MB)) return 'swap'
  if (machine.diskFreeGB !== null && machine.diskFreeGB < MIN_ADMISSION_DISK_GB) return 'disk'
  return undefined
}

export function advanceAdmission(state: AdmissionState, machine: Watermarks, now: number, ceiling: number,
  demand?: AdmissionDemand): AdmissionState {
  const freeMemMB = freeMemoryMB(machine)
  const reason = pressure(machine, freeMemMB)
  if (reason) {
    const decrease = reason !== 'disk' && state.limit > 1 && (state.lastDecreaseAt === undefined || now - state.lastDecreaseAt >= BRAKE_COOLDOWN_MS)
    return {
      limit: decrease ? Math.max(1, Math.floor(state.limit / 2)) : state.limit,
      zone: 'brake', reason,
      changedAt: decrease || state.zone !== 'brake' || state.reason !== reason ? now : state.changedAt,
      lastDecreaseAt: decrease ? now : state.lastDecreaseAt,
    }
  }
  if (state.zone === 'brake' && machine.stale) return state
  const green = state.zone !== 'brake' && !machine.stale && memoryGreen(machine) && machine.cpuBusyPct !== null
    && machine.cpuBusyPct < 60 && machine.diskFreeGB !== null
  if (!green) {
    return { limit: state.limit, zone: 'hold', changedAt: state.zone === 'hold' ? state.changedAt : now, lastDecreaseAt: state.lastDecreaseAt }
  }
  const greenSince = state.greenSince ?? now
  const increase = now - greenSince >= GREEN_WINDOW_MS && state.limit < ceiling && !!demand?.backlog && demand.running >= state.limit
  return {
    limit: increase ? state.limit + 1 : state.limit, zone: 'green',
    changedAt: increase || state.zone !== 'green' ? now : state.changedAt,
    greenSince: increase ? now : greenSince,
    lastDecreaseAt: state.lastDecreaseAt,
  }
}
