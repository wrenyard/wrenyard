export const MIN_ADMISSION_DISK_GB = 20
export const ADMISSION_ZONES = ['green', 'hold', 'brake'] as const
export const PRESSURE_REASONS = ['memory', 'cpu', 'swap', 'disk', 'sampler'] as const

export interface AdmissionView {
  open: boolean
  limit: number
  zone: typeof ADMISSION_ZONES[number]
  reason?: typeof PRESSURE_REASONS[number]
  changedAt: number
}

export interface MachineResources {
  sampledAt: number | null
  memoryTotalMB: number
  cores: number
  memUsedPct: number | null
  cpuBusyPct: number | null
  rawMemUsedPct: number | null
  rawCpuBusyPct: number | null
  loadPerCore: number
  swapUsedMB: number | null
  swapSlopeMBPerMin: number | null
  swapSurging: boolean
  diskFreeGB: number | null
  stale: boolean
  consecutiveFailures: number
}

export interface AdmissionStatus extends Pick<MachineResources, 'diskFreeGB' | 'memUsedPct' | 'cpuBusyPct'> {
  zone: AdmissionView['zone']
  reason: NonNullable<AdmissionView['reason']> | null
}

export function admissionStatus({ controller, machine }: Pick<ResourceSnapshot, 'controller' | 'machine'>): AdmissionStatus {
  const { diskFreeGB, memUsedPct, cpuBusyPct } = machine
  return { zone: controller.zone, reason: controller.reason ?? null, diskFreeGB, memUsedPct, cpuBusyPct }
}

export interface Weight { memMB: number; cores: number }

export type ProcessOwner = 'daemon' | 'piWorker' | 'reviewer' | 'bot' | 'bash' | 'specGate'
export type ResourceLedger = Record<ProcessOwner, Weight> & { stateDiskMB: number | null; stateDiskStale: boolean }

export type PoolName = 'pi-worker' | 'reviewer' | 'bash'

interface PoolResources {
  active: number
  queued: number
  /** Age of the oldest pending request, excluding execution time. */
  oldestWaitMs?: number
  /** AIMD scheduling units charged at admission. */
  units?: number
  weight: Weight
  reserved: Weight
}

export interface ResourceSnapshot {
  controller: AdmissionView
  eventLoop?: { sampleAgeMs: number | null; reason?: 'event_loop_delay' }
  machine: MachineResources
  ledger: ResourceLedger
  pools: Record<PoolName, PoolResources>
  remaining: Weight
}
