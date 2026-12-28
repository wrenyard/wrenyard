import { lstat, readdir, stat, statfs } from 'node:fs/promises'
import { dirname, join, parse, resolve } from 'node:path'
import { DEFAULT_ROUTER_MIN_FREE_DISK_MB } from '../../config/types.mts'

export const MIB = 1024 * 1024
export const DEFAULT_ESTIMATED_WORKTREE_SIZE_MB = 1024
export const DEFAULT_ESTIMATED_WORKTREE_SIZE_BYTES = DEFAULT_ESTIMATED_WORKTREE_SIZE_MB * MIB
export const DEFAULT_MIN_FREE_DISK_BYTES = DEFAULT_ROUTER_MIN_FREE_DISK_MB * MIB
const DEFAULT_SAMPLE_INTERVAL_MS = 10 * 60_000
const ENTRY_BATCH_SIZE = 64

export interface StatFsLike {
  bavail: number | bigint
  bsize: number | bigint
}

export interface StatLike {
  dev?: number | bigint
}

export interface WorktreeDiskPreflightDeps {
  statfs?: (path: string) => Promise<StatFsLike>
  stat?: (path: string) => Promise<StatLike>
  sampleDirectoryBytes?: (path: string) => Promise<number>
  now?: () => number
  log?: (level: 'info' | 'warn', message: string, meta?: unknown) => void
  sampleIntervalMs?: number
}

export interface DiskPreflightCheckInput {
  project: string
  worktreeRoot: string
  configuredSizeMb?: number
  configuredMinFreeDiskMb?: number
}

export type DiskPreflightResult =
  | {
      allowed: true
      release: () => void
      availableBytes?: number
      requiredBytes?: number
      estimatedBytes: number
      minFreeBytes: number
      inFlightReservedBytes: number
      partitionKey?: string
      fallbackAllowed?: true
    }
  | {
      allowed: false
      waitingReason: 'disk_space'
      availableBytes: number
      requiredBytes: number
      estimatedBytes: number
      minFreeBytes: number
      inFlightReservedBytes: number
      partitionKey: string
    }

interface NearestExisting {
  path: string
  dev?: number | bigint
}

/**
 * Walk a worktree directory asynchronously in bounded batches to estimate its
 * on-disk footprint without blocking the daemon event loop. Never follows
 * symlinks and deduplicates hard links by inode.
 */
export async function measureDirectoryBytesAsync(root: string): Promise<number> {
  let totalBytes = 0
  const seenInodes = new Set<string>()
  const directories: string[] = [root]

  const visitEntry = async (entryPath: string): Promise<string | undefined> => {
    try {
      const info = await lstat(entryPath)
      if (info.isSymbolicLink()) return undefined
      if (info.isDirectory()) return entryPath
      if (!info.isFile()) return undefined
      if (info.nlink > 1) {
        const big = await lstat(entryPath, { bigint: true })
        const inodeKey = `${big.dev}:${big.ino}`
        if (seenInodes.has(inodeKey)) return undefined
        seenInodes.add(inodeKey)
      }
      totalBytes += info.size
      return undefined
    } catch {
      return undefined
    }
  }

  while (directories.length > 0) {
    const dir = directories.pop()!
    let names: string[]
    try {
      names = await readdir(dir)
    } catch {
      continue
    }
    for (let offset = 0; offset < names.length; offset += ENTRY_BATCH_SIZE) {
      const batch = names.slice(offset, offset + ENTRY_BATCH_SIZE)
      const children = await Promise.all(batch.map(name => visitEntry(join(dir, name))))
      for (const child of children) {
        if (child !== undefined) directories.push(child)
      }
    }
  }

  return totalBytes
}

function validDev(dev: number | bigint | undefined): dev is number | bigint {
  return typeof dev === 'bigint' || (typeof dev === 'number' && Number.isFinite(dev))
}

function rootPartitionKey(targetPath: string): string {
  const root = parse(targetPath).root || targetPath
  return `root:${process.platform === 'win32' ? root.toLowerCase() : root}`
}

/**
 * Asynchronous disk-space preflight checker for new worktree creation.
 * Tracks per-partition in-flight reservations to prevent concurrent oversell
 * and maintains an asynchronous low-frequency per-project size sampling cache.
 */
export class WorktreeDiskPreflight {
  private readonly statfsFn: (path: string) => Promise<StatFsLike>
  private readonly statFn: (path: string) => Promise<StatLike>
  private readonly sampleDirectoryBytesFn: (path: string) => Promise<number>
  private readonly now: () => number
  private readonly log: (level: 'info' | 'warn', message: string, meta?: unknown) => void
  private readonly sampleIntervalMs: number

  private readonly reservedByPartition = new Map<string, number>()
  private readonly sampledSizes = new Map<string, { bytes: number; sampledAt: number }>()
  private readonly inFlightSamples = new Set<string>()
  private readonly sampleTasks = new Set<Promise<void>>()

  constructor(deps: WorktreeDiskPreflightDeps = {}) {
    this.statfsFn = deps.statfs ?? (path => statfs(path))
    this.statFn = deps.stat ?? (path => stat(path))
    this.sampleDirectoryBytesFn = deps.sampleDirectoryBytes ?? measureDirectoryBytesAsync
    this.now = deps.now ?? (() => Date.now())
    this.log = deps.log ?? ((level, message, meta) => console[level](message, meta))
    this.sampleIntervalMs = deps.sampleIntervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS
  }

  /**
   * Estimation priority:
   * 1. Explicit `.wyproj` `worktree.estimatedSizeMb`
   * 2. Asynchronous low-frequency sampling cache
   * 3. Default fallback `1024 MiB`
   */
  estimatedBytes(project: string, configuredSizeMb?: number): number {
    if (typeof configuredSizeMb === 'number' && Number.isSafeInteger(configuredSizeMb) && configuredSizeMb >= 1) {
      return configuredSizeMb * MIB
    }
    const cached = this.sampledSizes.get(project)
    if (cached && cached.bytes > 0) return cached.bytes
    return DEFAULT_ESTIMATED_WORKTREE_SIZE_BYTES
  }

  minFreeBytes(configuredMinFreeDiskMb?: number): number {
    if (typeof configuredMinFreeDiskMb === 'number' && Number.isSafeInteger(configuredMinFreeDiskMb) && configuredMinFreeDiskMb >= 0) {
      return configuredMinFreeDiskMb * MIB
    }
    return DEFAULT_MIN_FREE_DISK_BYTES
  }

  inFlightReservedBytes(partitionKey?: string): number {
    if (partitionKey !== undefined) return this.reservedByPartition.get(partitionKey) ?? 0
    let total = 0
    for (const bytes of this.reservedByPartition.values()) total += bytes
    return total
  }

  cachedSampleBytes(project: string): number | undefined {
    return this.sampledSizes.get(project)?.bytes
  }

  /**
   * Schedule a fire-and-forget asynchronous directory sample for `project`.
   * Throttled by `sampleIntervalMs` and deduplicated per project so dispatch
   * hot paths never traverse the filesystem synchronously.
   */
  scheduleSample(project: string, worktreePath: string): void {
    if (this.inFlightSamples.has(project)) return
    const cached = this.sampledSizes.get(project)
    if (cached && this.now() - cached.sampledAt < this.sampleIntervalMs) return
    this.inFlightSamples.add(project)
    const task = this.sampleDirectoryBytesFn(worktreePath).then(
      bytes => {
        if (Number.isFinite(bytes) && bytes > 0) {
          this.sampledSizes.set(project, { bytes: Math.ceil(bytes), sampledAt: this.now() })
        }
      },
      () => undefined,
    ).finally(() => {
      this.inFlightSamples.delete(project)
      this.sampleTasks.delete(task)
    })
    this.sampleTasks.add(task)
  }

  async waitForSamples(): Promise<void> {
    if (this.sampleTasks.size > 0) await Promise.all([...this.sampleTasks])
  }

  async checkAndReserve(input: DiskPreflightCheckInput): Promise<DiskPreflightResult> {
    const estimatedBytes = this.estimatedBytes(input.project, input.configuredSizeMb)
    const minFreeBytes = this.minFreeBytes(input.configuredMinFreeDiskMb)
    const targetPath = resolve(input.worktreeRoot)

    const probe = await this.probeDisk(targetPath, input.project)
    if (!probe.ok) {
      return {
        allowed: true,
        release: () => undefined,
        estimatedBytes,
        minFreeBytes,
        inFlightReservedBytes: 0,
        fallbackAllowed: true,
      }
    }

    // Read and update the partition reservation synchronously after the async
    // statfs probe so concurrent dispatches cannot oversell the same partition.
    const inFlightReservedBytes = this.reservedByPartition.get(probe.partitionKey) ?? 0
    const requiredBytes = estimatedBytes + minFreeBytes + inFlightReservedBytes
    if (probe.availableBytes - inFlightReservedBytes - estimatedBytes < minFreeBytes) {
      return {
        allowed: false,
        waitingReason: 'disk_space',
        availableBytes: probe.availableBytes,
        requiredBytes,
        estimatedBytes,
        minFreeBytes,
        inFlightReservedBytes,
        partitionKey: probe.partitionKey,
      }
    }

    this.reservedByPartition.set(probe.partitionKey, inFlightReservedBytes + estimatedBytes)
    let released = false
    const release = () => {
      if (released) return
      released = true
      const current = this.reservedByPartition.get(probe.partitionKey) ?? 0
      const next = current - estimatedBytes
      if (next > 0) this.reservedByPartition.set(probe.partitionKey, next)
      else this.reservedByPartition.delete(probe.partitionKey)
    }

    return {
      allowed: true,
      release,
      availableBytes: probe.availableBytes,
      requiredBytes,
      estimatedBytes,
      minFreeBytes,
      inFlightReservedBytes,
      partitionKey: probe.partitionKey,
    }
  }

  private async readAvailableBytes(path: string): Promise<number> {
    const info = await this.statfsFn(path)
    const bavail = Number(info.bavail)
    const bsize = Number(info.bsize)
    const availableBytes = bavail * bsize
    if (!Number.isFinite(availableBytes) || availableBytes < 0) {
      throw new Error(`Invalid statfs metrics for ${path}`)
    }
    return Math.floor(availableBytes)
  }

  private async nearestExisting(start: string): Promise<NearestExisting | undefined> {
    let current = start
    while (true) {
      try {
        const info = await this.statFn(current)
        return { path: current, dev: info?.dev }
      } catch {
        const parent = dirname(current)
        if (parent === current) return undefined
        current = parent
      }
    }
  }

  private partitionKey(targetPath: string, existing?: NearestExisting): string {
    if (existing && validDev(existing.dev)) return `dev:${existing.dev.toString()}`
    return rootPartitionKey(targetPath)
  }

  private async probeDisk(
    targetPath: string,
    project: string,
  ): Promise<{ ok: true; availableBytes: number; partitionKey: string } | { ok: false }> {
    try {
      const availableBytes = await this.readAvailableBytes(targetPath)
      const existing = await this.nearestExisting(targetPath)
      return { ok: true, availableBytes, partitionKey: this.partitionKey(targetPath, existing) }
    } catch (primaryError) {
      const parent = dirname(targetPath)
      const fallback = parent !== targetPath ? await this.nearestExisting(parent) : undefined
      if (fallback) {
        try {
          const availableBytes = await this.readAvailableBytes(fallback.path)
          return { ok: true, availableBytes, partitionKey: this.partitionKey(targetPath, fallback) }
        } catch (fallbackError) {
          this.log('warn', 'Worktree disk preflight statfs failed on target and parent; allowing dispatch', {
            project,
            path: targetPath,
            fallbackPath: fallback.path,
            error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
          })
          return { ok: false }
        }
      }
      this.log('warn', 'Worktree disk preflight statfs failed; allowing dispatch', {
        project,
        path: targetPath,
        error: primaryError instanceof Error ? primaryError.message : String(primaryError),
      })
      return { ok: false }
    }
  }
}
