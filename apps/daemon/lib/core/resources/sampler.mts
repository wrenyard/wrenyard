import { execFile } from 'node:child_process'
import { lstat, opendir, readdir, readFile, statfs } from 'node:fs/promises'
import { availableParallelism, cpus, freemem, loadavg, totalmem, type CpuInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { execBatchFile } from '@wrenyard/execution'
import type { MachineResources } from '@wrenyard/protocol/workspace'

export type { MachineResources } from '@wrenyard/protocol/workspace'

const exec = promisify(execFile)
export const MB = 1024 ** 2
const GB = 1024 ** 3
export const SAMPLE_INTERVAL_MS = 1_000
const DISK_INTERVAL_MS = 600_000
const SWAP_WINDOW_MS = 60_000
const EWMA_ALPHA = 0.4

export interface ProcessResources {
  pid: number
  pgid: number
  ppid: number
  memMB: number
  cores: number
}

export interface ResourceSample {
  machine: MachineResources
  processes: readonly ProcessResources[]
  stateDiskMB: number | null
  stateDiskStale?: boolean
}

export interface ResourceSampler {
  sample(): Promise<ResourceSample>
}

export function initialMachine(memoryTotalMB = totalmem() / MB, cores = cpus().length || availableParallelism()): MachineResources {
  return { sampledAt: null, memoryTotalMB, cores, memUsedPct: null, cpuBusyPct: null,
    rawMemUsedPct: null, rawCpuBusyPct: null, loadPerCore: 0, swapUsedMB: null, swapSlopeMBPerMin: null,
    swapSurging: false, diskFreeGB: null, stale: true, consecutiveFailures: 0 }
}

function finite(value: number, min = 0, max = Infinity): number {
  if (!Number.isFinite(value) || value < min || value > max) throw new Error('Invalid resource measurement')
  return value
}

export function parseMacMemoryFree(text: string): number {
  return 100 - finite(text.trim() ? Number(text.trim()) : NaN, 0, 100)
}

export function parseMacSwap(text: string): number {
  const used = /\bused\s*=\s*([\d.]+)\s*([KMGT])\b/i.exec(text)
  if (!used) throw new Error('Missing swap usage')
  const unit = 'KMGT'.indexOf(used[2].toUpperCase())
  return finite(Number(used[1]) * 1024 ** (unit - 1))
}

export function parseLinuxMemory(text: string): { memUsedPct: number; swapUsedMB: number } {
  const values = new Map([...text.matchAll(/^(\w+):\s+(\d+) kB$/gm)].map(([, key, value]) => [key, Number(value)]))
  const total = finite(values.get('MemTotal') ?? NaN, 1)
  const available = finite(values.get('MemAvailable') ?? NaN, 0, total)
  const swapTotal = finite(values.get('SwapTotal') ?? NaN)
  const swapFree = finite(values.get('SwapFree') ?? NaN, 0, swapTotal)
  return { memUsedPct: 100 * (1 - available / total), swapUsedMB: (swapTotal - swapFree) / 1024 }
}

type CpuTimes = { total: number; idle: number; cores: number }
function cpuTimes(info: CpuInfo[]): CpuTimes {
  return info.reduce((sum, { times }) => ({ total: sum.total + times.user + times.nice + times.sys + times.idle + times.irq,
    idle: sum.idle + times.idle, cores: info.length }), { total: 0, idle: 0, cores: 0 })
}

function smooth(previous: number | null, current: number): number {
  return previous === null ? current : previous + EWMA_ALPHA * (current - previous)
}

async function systemCommand(file: string, args: string[], timeout = 3_000, work?: 'disk'): Promise<string> {
  const options = { timeout, maxBuffer: 4 * MB, env: { ...process.env, LC_ALL: 'C' } }
  const { stdout } = work ? await execBatchFile(file, args, options, work) : await exec(file, args, { ...options, windowsHide: true })
  return stdout
}

export function parseProcessTable(text: string): ProcessResources[] {
  if (!text.trim()) throw new Error('Empty process table')
  return text.trim().split(/\r?\n/).map(line => {
    const [pid, pgid, ppid, rss, pcpu] = line.trim().split(/\s+/).map(Number)
    return { pid: finite(pid, 1), pgid: finite(pgid), ppid: finite(ppid), memMB: finite(rss) / 1024, cores: finite(pcpu) / 100 }
  })
}

interface LinuxProcess {
  pid: number
  pgid: number
  ppid: number
  ticks: number
  started: number
  memMB: number
}

async function linuxProcess(pid: number): Promise<LinuxProcess | undefined> {
  try {
    const [stat, status] = await Promise.all([readFile(`/proc/${pid}/stat`, 'utf8'), readFile(`/proc/${pid}/status`, 'utf8')])
    // comm is parenthesized and can contain spaces or parentheses.
    const info = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)
    const rss = /^VmRSS:\s+(\d+) kB$/m.exec(status)
    return { pid, ppid: finite(Number(info[1])), pgid: finite(Number(info[2])),
      ticks: finite(Number(info[11]) + Number(info[12])), started: finite(Number(info[19])), memMB: rss ? Number(rss[1]) / 1024 : 0 }
  } catch (error) {
    // A process can exit between listing /proc and reading either file.
    if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined
    throw error
  }
}

async function directoryBytes(root: string): Promise<number> {
  let bytes = 0
  for await (const entry of await opendir(root)) {
    const path = join(root, entry.name)
    try {
      if (entry.isDirectory()) bytes += await directoryBytes(path)
      else if (entry.isFile()) bytes += (await lstat(path)).size
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return bytes
}

export interface ResourceSensors {
  now(): number
  platform: NodeJS.Platform
  cpu(): CpuInfo[]
  memory?(): { total: number; free: number }
  load(): number
  statfs(path: string): Promise<{ bavail: number; bsize: number }>
  command(file: string, args: string[], timeout?: number, work?: 'disk'): Promise<string>
  readFile(path: string): Promise<string>
}

const systemMemory = () => ({ total: totalmem(), free: freemem() })
const systemSensors: ResourceSensors = {
  now: Date.now, platform: process.platform, cpu: cpus, memory: systemMemory,
  load: () => loadavg()[0], statfs,
  command: systemCommand, readFile: path => readFile(path, 'utf8'),
}

export class SystemResourceSampler implements ResourceSampler {
  private machine: MachineResources
  private previousCpu?: CpuTimes
  private readonly swapHistory: { at: number; used: number }[] = []
  private processes: ProcessResources[] = []
  private linuxPrevious = new Map<number, LinuxProcess>()
  private linuxSampleAt?: number
  private linuxHz?: number
  private diskMeasuredAt = -Infinity
  private diskPending = false
  private stateDiskMB: number | null = null
  private stateDiskStale = true

  constructor(private readonly stateRoot: string, private readonly sensors: ResourceSensors = systemSensors) {
    this.machine = initialMachine()
    try { this.previousCpu = cpuTimes(sensors.cpu()) } catch { /* A later sample can establish the baseline. */ }
  }

  async sample(): Promise<ResourceSample> {
    const at = this.sensors.now()
    this.measureStateDisk(at)
    const windows = this.sensors.platform === 'win32'
    const [memory, swap, cpu, disk, processes] = await Promise.allSettled([
      ...this.memoryAndSwap(), this.cpuBusy(), this.diskFree(), this.processTable(at),
    ])
    const machine = { ...this.machine }
    if (memory.status === 'fulfilled') {
      machine.rawMemUsedPct = memory.value
      machine.memUsedPct = smooth(machine.memUsedPct, memory.value)
    }
    if (swap.status === 'fulfilled') {
      machine.swapUsedMB = swap.value
      this.updateSwapSlope(machine, at, swap.value)
    } else if (windows) {
      this.swapHistory.length = 0
      machine.swapUsedMB = machine.swapSlopeMBPerMin = null
      machine.swapSurging = false
    }
    if (cpu.status === 'fulfilled') {
      machine.rawCpuBusyPct = cpu.value
      if (cpu.value !== null) machine.cpuBusyPct = smooth(machine.cpuBusyPct, cpu.value)
    }
    if (this.previousCpu?.cores) machine.cores = this.previousCpu.cores
    if (disk.status === 'fulfilled') machine.diskFreeGB = disk.value
    if (processes.status === 'fulfilled') this.processes = processes.value
    machine.sampledAt = at
    try { machine.loadPerCore = this.sensors.load() / machine.cores } catch { /* Load is display-only. */ }
    // On Windows, CIM process and paging data are optional. Admission uses the native host counters.
    machine.stale = [memory, cpu, disk].some(metric => metric.status === 'rejected') || machine.cpuBusyPct === null
      || (!windows && (swap.status === 'rejected' || processes.status === 'rejected'))
    machine.consecutiveFailures = machine.stale ? machine.consecutiveFailures + 1 : 0
    this.machine = machine
    return { machine, processes: this.processes, stateDiskMB: this.stateDiskMB, stateDiskStale: this.stateDiskStale }
  }

  private memoryAndSwap(): [Promise<number>, Promise<number>] {
    if (this.sensors.platform === 'darwin') {
      return [this.sensors.command('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_level']).then(parseMacMemoryFree),
        this.sensors.command('/usr/sbin/sysctl', ['-n', 'vm.swapusage']).then(parseMacSwap)]
    }
    if (this.sensors.platform === 'win32') {
      const memory = async () => {
        const { total, free } = (this.sensors.memory ?? systemMemory)()
        return 100 * (1 - finite(free, 0, finite(total, 1)) / total)
      }
      const swap = this.sensors.command('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '$o = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop; "$($o.SizeStoredInPagingFiles) $($o.FreeSpaceInPagingFiles)"'])
        .then(text => {
          const [total, free] = text.trim().split(/\s+/).map(Number)
          return finite(total - free) / 1024
        })
      return [memory(), swap]
    }
    const values = this.sensors.readFile('/proc/meminfo').then(parseLinuxMemory)
    return [values.then(result => result.memUsedPct), values.then(result => result.swapUsedMB)]
  }

  private async cpuBusy(): Promise<number | null> {
    const current = cpuTimes(this.sensors.cpu())
    const previous = this.previousCpu
    if (!current.cores) throw new Error('Missing CPU times')
    this.previousCpu = current
    if (!previous || previous.cores !== current.cores) return null
    const elapsed = current.total - previous.total
    if (elapsed === 0) {
      if (this.sensors.platform === 'win32') return this.machine.rawCpuBusyPct
      if (this.machine.cpuBusyPct !== null) throw new Error('CPU times did not advance')
      return null
    }
    const idle = finite(current.idle - previous.idle, 0, finite(elapsed, 1))
    return 100 * (1 - idle / elapsed)
  }

  private async diskFree(): Promise<number> {
    // On Windows libuv uses GetDiskFreeSpaceW and GetDiskFreeSpaceExW for this volume.
    const { bavail, bsize } = await this.sensors.statfs(this.stateRoot)
    return finite(bavail) * finite(bsize, 1) / GB
  }

  private updateSwapSlope(machine: MachineResources, at: number, used: number): void {
    const last = this.swapHistory.at(-1)
    if (last && last.at > at) {
      this.swapHistory.length = 0
      machine.swapSlopeMBPerMin = null
      machine.swapSurging = false
    }
    const cutoff = at - SWAP_WINDOW_MS
    while (this.swapHistory.length > 1 && this.swapHistory[1].at <= cutoff) this.swapHistory.shift()
    const oldest = this.swapHistory[0]
    if (oldest && oldest.at < at) {
      const next = this.swapHistory[1] ?? { at, used }
      const start = Math.max(cutoff, oldest.at)
      const baseline = oldest.used + (next.used - oldest.used) * (start - oldest.at) / (next.at - oldest.at)
      const growth = used - baseline
      machine.swapSlopeMBPerMin = growth * SWAP_WINDOW_MS / (at - start)
      machine.swapSurging = growth >= 256
    }
    if (!this.swapHistory.length || this.swapHistory.at(-1)!.at < at) this.swapHistory.push({ at, used })
  }

  private async processTable(at: number): Promise<ProcessResources[]> {
    if (this.sensors.platform === 'darwin') {
      return parseProcessTable(await this.sensors.command('/bin/ps', ['-axo', 'pid=,pgid=,ppid=,rss=,pcpu=']))
    }
    if (this.sensors.platform !== 'linux') {
      // Windows has no Unix process groups. Use the PID and parent tree.
      const output = await this.sensors.command('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ProcessId) $($_.ParentProcessId) $([math]::Floor($_.WorkingSetSize / 1024)) 0" }'])
      return parseProcessTable(output.split(/\r?\n/).filter(line => !/^0\s/.test(line)).join('\n'))
    }
    this.linuxHz ??= finite(Number((await this.sensors.command('getconf', ['CLK_TCK'])).trim()), 1)
    const pids = (await readdir('/proc')).filter(name => /^\d+$/.test(name)).map(Number)
    const rows: ProcessResources[] = []
    const interval = this.linuxSampleAt === undefined ? 0 : (at - this.linuxSampleAt) / 1000
    const current = new Map<number, LinuxProcess>()
    for (let start = 0; start < pids.length; start += 64) {
      for (const entry of await Promise.all(pids.slice(start, start + 64).map(linuxProcess))) {
        if (!entry) continue
        const previous = this.linuxPrevious.get(entry.pid)
        const cores = previous?.started === entry.started && interval > 0
          ? Math.max(0, entry.ticks - previous.ticks) / this.linuxHz / interval : 0
        current.set(entry.pid, entry)
        rows.push({ pid: entry.pid, pgid: entry.pgid, ppid: entry.ppid, memMB: entry.memMB, cores })
      }
    }
    if (!rows.some(row => row.pid === process.pid)) throw new Error('Missing daemon process')
    this.linuxPrevious = current
    this.linuxSampleAt = at
    return rows
  }

  private measureStateDisk(at: number): void {
    if (this.diskPending || at - this.diskMeasuredAt < DISK_INTERVAL_MS) return
    this.diskMeasuredAt = at
    this.diskPending = true
    const diskUsage = this.sensors.platform === 'win32' ? directoryBytes(this.stateRoot).then(bytes => bytes / MB)
      : this.sensors.command('/usr/bin/du', ['-sk', this.stateRoot], 120_000, 'disk')
        .then(text => finite(Number(/^\s*(\d+)\s/.exec(text)?.[1])) / 1024)
    void diskUsage.then(size => {
      this.stateDiskMB = size
      this.stateDiskStale = false
    }).catch(() => { this.stateDiskStale = true }).finally(() => { this.diskPending = false })
  }
}
