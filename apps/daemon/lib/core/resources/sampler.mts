import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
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
  close?(): Promise<void> | void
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

export const WINDOWS_RESOURCE_PROBE_TIMEOUT_MS = 3_000

const WINDOWS_RESOURCE_QUERY_BODY =
  "$swap = ''; " +
  'try { $o = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop; $swap = "$($o.SizeStoredInPagingFiles) $($o.FreeSpaceInPagingFiles)" } catch {}; ' +
  "$procs = ''; " +
  'try { $procs = (Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { "$($_.ProcessId) $($_.ProcessId) $($_.ParentProcessId) $([math]::Floor($_.WorkingSetSize / 1024)) 0" }) -join \';\' } catch {}; ' +
  '[Console]::Out.WriteLine("$swap`t$procs"); ' +
  '[Console]::Out.Flush()'

const WINDOWS_RESOURCE_PROBE_SCRIPT =
  `$ErrorActionPreference = 'Stop'; while ($null -ne ($line = [Console]::ReadLine())) { ${WINDOWS_RESOURCE_QUERY_BODY} }`

const WINDOWS_RESOURCE_SINGLE_SHOT_SCRIPT =
  `$ErrorActionPreference = 'Stop'; ${WINDOWS_RESOURCE_QUERY_BODY}`

export interface WindowsResourceSnapshot {
  swapUsedMB?: number
  processes?: ProcessResources[]
}

export function parseWindowsResourceLine(line: string): WindowsResourceSnapshot {
  const tab = line.indexOf('\t')
  const swapText = (tab === -1 ? line : line.slice(0, tab)).trim()
  const procText = tab === -1 ? '' : line.slice(tab + 1).trim()
  const snapshot: WindowsResourceSnapshot = {}
  if (swapText) {
    const [total, free] = swapText.split(/\s+/).map(Number)
    if (Number.isFinite(total) && Number.isFinite(free) && total >= 0 && free >= 0 && total >= free) {
      snapshot.swapUsedMB = finite(total - free) / 1024
    }
  }
  if (procText) {
    const lines = procText.split(';').map(entry => entry.trim()).filter(entry => entry && !/^0\s/.test(entry))
    if (lines.length) {
      try { snapshot.processes = parseProcessTable(lines.join('\n')) } catch { /* Ignore malformed process rows. */ }
    }
  }
  return snapshot
}

type ProbeSpawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

interface WindowsResourceRequest {
  resolve: (value: WindowsResourceSnapshot) => void
  reject: (error: unknown) => void
  timer?: ReturnType<typeof setTimeout>
}

export class WindowsResourceProbe {
  private child?: ChildProcess
  private generation = 0
  private output = ''
  private active?: WindowsResourceRequest
  private readonly queue: WindowsResourceRequest[] = []
  private closed = false
  private closing?: Promise<void>

  constructor(
    private readonly spawnProcess: ProbeSpawn = (command, args, options) => spawn(command, args, options),
    private readonly timeoutMs = WINDOWS_RESOURCE_PROBE_TIMEOUT_MS,
  ) {}

  sample(): Promise<WindowsResourceSnapshot> {
    if (this.closed) return Promise.reject(new Error('Windows resource probe closed'))
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject })
      this.pump()
    })
  }

  async close(): Promise<void> {
    this.closed = true
    const error = new Error('Windows resource probe closed')
    if (this.active) {
      const active = this.active
      this.active = undefined
      this.reject(active, error)
    }
    for (const request of this.queue.splice(0)) this.reject(request, error)
    const child = this.child
    if (!child) return
    this.child = undefined
    this.generation++
    this.output = ''
    this.closing ??= new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); resolve() }
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* The probe may have exited already. */ }
        done()
      }, 1_000)
      timer.unref?.()
      child.once('close', done)
    })
    child.stdin?.end()
    await this.closing
  }

  private clear(request: WindowsResourceRequest): void {
    if (request.timer) clearTimeout(request.timer)
  }

  private resolve(request: WindowsResourceRequest, value: WindowsResourceSnapshot): void {
    this.clear(request)
    request.resolve(value)
  }

  private reject(request: WindowsResourceRequest, error: unknown): void {
    this.clear(request)
    request.reject(error)
  }

  private pump(): void {
    if (this.closed || this.active || !this.queue.length) return
    let child = this.child
    if (!child) {
      try { child = this.start() } catch (error) {
        this.reject(this.queue.shift()!, error)
        return
      }
    }
    const request = this.queue.shift()!
    this.active = request
    request.timer = setTimeout(() => this.timeout(request), this.timeoutMs)
    try {
      if (!child.stdin || child.stdin.destroyed) throw new Error('Windows resource probe stdin is unavailable')
      child.stdin.write('sample\n')
    } catch (error) {
      this.fail(this.generation, error)
    }
  }

  private start(): ChildProcess {
    const child = this.spawnProcess('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_RESOURCE_PROBE_SCRIPT],
      { detached: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    const generation = ++this.generation
    this.child = child
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', chunk => {
      if (generation !== this.generation) return
      this.output += String(chunk)
      let end
      while ((end = this.output.indexOf('\n')) !== -1) {
        const line = this.output.slice(0, end).replace(/\r$/, '')
        this.output = this.output.slice(end + 1)
        const request = this.active
        if (!request) continue
        this.active = undefined
        this.resolve(request, parseWindowsResourceLine(line))
        this.pump()
      }
    })
    child.stdin?.on('error', error => this.fail(generation, error))
    child.once('error', error => this.fail(generation, error))
    child.once('close', () => this.fail(generation, new Error('Windows resource probe exited')))
    return child
  }

  private timeout(request: WindowsResourceRequest): void {
    if (this.active !== request) return
    this.active = undefined
    this.reject(request, new Error('Windows resource probe timed out'))
    const child = this.child
    this.child = undefined
    this.generation++
    this.output = ''
    child?.stdin?.destroy()
    try { child?.kill('SIGKILL') } catch { /* The probe may have exited already. */ }
    if (!this.closed) this.pump()
  }

  private fail(generation: number, error: unknown): void {
    if (generation !== this.generation) return
    const child = this.child
    this.child = undefined
    this.generation++
    this.output = ''
    const request = this.active
    this.active = undefined
    if (request) this.reject(request, error)
    child?.stdin?.destroy()
    try { child?.kill('SIGKILL') } catch { /* The probe may have exited already. */ }
    if (!this.closed) this.pump()
  }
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
  spawn?: ProbeSpawn
}

const systemMemory = () => ({ total: totalmem(), free: freemem() })
const systemSensors: ResourceSensors = {
  now: Date.now,
  get platform() { return process.platform },
  cpu: cpus,
  memory: systemMemory,
  load: () => loadavg()[0],
  statfs,
  command: systemCommand,
  readFile: path => readFile(path, 'utf8'),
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
  private windowsProbe?: WindowsResourceProbe

  constructor(private readonly stateRoot: string, private readonly sensors: ResourceSensors = systemSensors) {
    this.machine = initialMachine()
    try { this.previousCpu = cpuTimes(sensors.cpu()) } catch { /* A later sample can establish the baseline. */ }
  }

  async close(): Promise<void> {
    const probe = this.windowsProbe
    this.windowsProbe = undefined
    await probe?.close()
  }

  async sample(): Promise<ResourceSample> {
    const at = this.sensors.now()
    this.measureStateDisk(at)
    const windows = this.sensors.platform === 'win32'
    const winSnapshot = windows ? this.windowsSnapshot() : undefined
    const [memory, swap, cpu, disk, processes] = await Promise.allSettled([
      ...this.memoryAndSwap(winSnapshot), this.cpuBusy(), this.diskFree(), this.processTable(at, winSnapshot),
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

  private windowsSnapshot(): Promise<WindowsResourceSnapshot> {
    if (this.sensors === systemSensors || this.sensors.spawn) {
      this.windowsProbe ??= new WindowsResourceProbe(this.sensors.spawn)
      return this.windowsProbe.sample()
    }
    return this.sensors.command('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_RESOURCE_SINGLE_SHOT_SCRIPT])
      .then(output => parseWindowsResourceLine(output.split(/\r?\n/, 1)[0] ?? ''))
  }

  private memoryAndSwap(winSnapshot?: Promise<WindowsResourceSnapshot>): [Promise<number>, Promise<number>] {
    if (this.sensors.platform === 'darwin') {
      return [this.sensors.command('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_level']).then(parseMacMemoryFree),
        this.sensors.command('/usr/sbin/sysctl', ['-n', 'vm.swapusage']).then(parseMacSwap)]
    }
    if (this.sensors.platform === 'win32') {
      const memory = async () => {
        const { total, free } = (this.sensors.memory ?? systemMemory)()
        return 100 * (1 - finite(free, 0, finite(total, 1)) / total)
      }
      const swap = (winSnapshot ?? this.windowsSnapshot()).then(snapshot => {
        if (snapshot.swapUsedMB === undefined) throw new Error('Missing Windows paging file usage')
        return snapshot.swapUsedMB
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

  private async processTable(at: number, winSnapshot?: Promise<WindowsResourceSnapshot>): Promise<ProcessResources[]> {
    if (this.sensors.platform === 'darwin') {
      return parseProcessTable(await this.sensors.command('/bin/ps', ['-axo', 'pid=,pgid=,ppid=,rss=,pcpu=']))
    }
    if (this.sensors.platform !== 'linux') {
      // Windows has no Unix process groups. Use the PID and parent tree.
      const snapshot = await (winSnapshot ?? this.windowsSnapshot())
      if (!snapshot.processes) throw new Error('Missing Windows process table')
      return snapshot.processes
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
