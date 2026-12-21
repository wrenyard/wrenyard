import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { parse, resolve, sep } from 'node:path'
import { writeDaemonLog } from '../../daemon/daemon-log.mts'

const execFileAsync = promisify(execFile)
const TERM_GRACE_MS = 2_000
const POLL_MS = 100
const PROCESS_LIST_MAX_BUFFER = 16 * 1024 * 1024

type Signal = 'SIGTERM' | 'SIGKILL'

export interface WorktreeProcess {
  readonly pid: number
  readonly ppid?: number
  readonly cwd?: string
  readonly command?: string
}

export interface WorktreeProcessCleanupMetrics {
  readonly worktree: string
  readonly scanned: number
  readonly matched: number
  readonly termSent: number
  readonly killSent: number
  readonly exited: number
  readonly failures: number
}

export interface WorktreeProcessCleanupOptions {
  readonly list?: () => Promise<readonly WorktreeProcess[]>
  readonly signal?: (pid: number, signal: Signal) => boolean | Promise<boolean>
  readonly alive?: (pid: number) => boolean | Promise<boolean>
  readonly wait?: (ms: number) => Promise<void>
  readonly now?: () => number
  readonly log?: (level: 'info' | 'warn', message: string, meta?: unknown) => void
  readonly excludePids?: ReadonlySet<number>
}

/** Reclaim processes that escaped a managed process group while working in one worktree. */
export async function cleanupWorktreeProcesses(worktree: string, options: WorktreeProcessCleanupOptions = {}): Promise<WorktreeProcessCleanupMetrics> {
  const log = options.log ?? writeDaemonLog
  if (!isSafeWorktreePath(worktree)) {
    const metrics = emptyMetrics(worktree)
    log('warn', 'worktree process cleanup skipped', { reason: 'empty_or_root_path', ...metrics })
    return metrics
  }
  const resolved = resolve(worktree)
  const canonical = await realpath(worktree).catch(() => resolved)
  if (!isSafeWorktreePath(canonical)) {
    const metrics = emptyMetrics(worktree)
    log('warn', 'worktree process cleanup skipped', { reason: 'unsafe_canonical_path', ...metrics })
    return metrics
  }
  const targets = [...new Set([normalizePath(resolved), normalizePath(canonical)])]
  const processes = await (options.list ?? listProcesses)().catch(error => {
    log('warn', 'worktree process scan failed', { worktree: canonical, error: errorMessage(error) })
    return [] as readonly WorktreeProcess[]
  })
  const excluded = ancestorPids(processes)
  if (options.excludePids?.size) {
    for (const pid of descendantPids(processes, options.excludePids)) excluded.add(pid)
  }
  const candidates = processes.filter(process => safePid(process.pid) && !excluded.has(process.pid) && matchesWorktree(process, targets))
  const metrics = { worktree: canonical, scanned: processes.length, matched: candidates.length, termSent: 0, killSent: 0, exited: 0, failures: 0 }
  const signal = options.signal ?? signalProcess
  const alive = options.alive ?? processAlive
  const wait = options.wait ?? sleep
  const now = options.now ?? Date.now

  for (const process of candidates) {
    try {
      if (!await alive(process.pid)) {
        metrics.exited++
        continue
      }
      if (!await signal(process.pid, 'SIGTERM')) {
        metrics.exited++
        continue
      }
      metrics.termSent++
      if (await waitForExit(process.pid, alive, wait, now)) {
        metrics.exited++
        continue
      }
      if (await signal(process.pid, 'SIGKILL')) metrics.killSent++
      if (await waitForExit(process.pid, alive, wait, now)) metrics.exited++
      else metrics.failures++
    } catch (error) {
      metrics.failures++
      log('warn', 'worktree process cleanup failed', { worktree: canonical, pid: process.pid, error: errorMessage(error) })
    }
  }

  log(metrics.failures ? 'warn' : 'info', 'worktree process cleanup', metrics)
  return metrics
}

export function matchesWorktree(process: WorktreeProcess, worktree: string | readonly string[]): boolean {
  const targets = typeof worktree === 'string' ? [normalizePath(worktree)] : worktree.map(normalizePath)
  // When cwd is known, require the process to be running inside the worktree rather than merely referencing its path.
  if (process.cwd !== undefined) return targets.some(target => pathWithinWorktree(process.cwd!, target))
  return process.command !== undefined && targets.some(target => commandContainsPath(process.command!, target))
}

/** Return the daemon and every parent PID known in a process snapshot. */
export function ancestorPids(processes: readonly WorktreeProcess[], rootPid = process.pid): Set<number> {
  const parents = new Map(processes.flatMap(item => item.ppid === undefined ? [] : [[item.pid, item.ppid] as const]))
  const excluded = new Set<number>()
  let current = rootPid
  while (current > 0 && !excluded.has(current)) {
    excluded.add(current)
    if (current === 1) break
    current = parents.get(current) ?? 1
  }
  return excluded
}

/** Return the given root PIDs and every descendant PID known in a process snapshot. */
export function descendantPids(processes: readonly WorktreeProcess[], roots: ReadonlySet<number>): Set<number> {
  const children = new Map<number, number[]>()
  for (const item of processes) {
    if (item.ppid === undefined || item.ppid <= 0) continue
    const list = children.get(item.ppid)
    if (list) list.push(item.pid)
    else children.set(item.ppid, [item.pid])
  }
  const excluded = new Set<number>()
  const queue = [...roots].filter(pid => pid > 0)
  while (queue.length) {
    const pid = queue.pop()!
    if (excluded.has(pid)) continue
    excluded.add(pid)
    for (const child of children.get(pid) ?? []) if (!excluded.has(child)) queue.push(child)
  }
  return excluded
}

const BROAD_DIRS = new Set([
  normalizePath(homedir()),
  normalizePath(tmpdir()),
  '/tmp',
  '/private/tmp',
  '/var/tmp',
  '/private/var/tmp',
])

export function isSafeWorktreePath(worktree: string): boolean {
  if (!worktree.trim()) return false
  const resolved = resolve(worktree)
  const { root } = parse(resolved)
  if (root === resolved) return false
  const normalized = normalizePath(resolved)
  if (BROAD_DIRS.has(normalized)) return false
  const relative = resolved.slice(root.length)
  const segments = relative.split(/[\\/]+/u).filter(Boolean)
  return segments.length >= 2
}

async function listProcesses(): Promise<readonly WorktreeProcess[]> {
  if (process.platform === 'win32') return listWindowsProcesses()
  const processes = await unixProcessCommands()
  let cwd = new Map<number, string>()
  try { cwd = await unixProcessCwds() } catch { /* Command-line matching remains available when cwd probing is unavailable. */ }
  return processes.map(item => ({ ...item, cwd: cwd.get(item.pid) }))
}

async function unixProcessCommands(): Promise<WorktreeProcess[]> {
  const result = await execFileAsync('ps', ['-axo', 'pid=,ppid=,command='], {
    encoding: 'utf8', timeout: 3_000, maxBuffer: PROCESS_LIST_MAX_BUFFER,
  })
  return result.stdout.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }] : []
  })
}

async function unixProcessCwds(): Promise<Map<number, string>> {
  const result = await execFileAsync('lsof', ['-a', '-d', 'cwd', '-Fpn'], {
    encoding: 'utf8', timeout: 3_000, maxBuffer: PROCESS_LIST_MAX_BUFFER,
  })
  const cwd = new Map<number, string>()
  let pid: number | undefined
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (pid !== undefined && line.startsWith('n')) cwd.set(pid, line.slice(1))
  }
  return cwd
}

async function listWindowsProcesses(): Promise<readonly WorktreeProcess[]> {
  const script = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'
  const result = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', timeout: 3_000, maxBuffer: PROCESS_LIST_MAX_BUFFER, windowsHide: true,
  })
  return parseWindowsProcesses(result.stdout)
}

export function parseWindowsProcesses(output: string): WorktreeProcess[] {
  if (!output.trim()) return []
  const parsed: unknown = JSON.parse(output)
  const entries = Array.isArray(parsed) ? parsed : [parsed]
  return entries.flatMap(entry => {
    if (!entry || typeof entry !== 'object') return []
    const value = entry as { ProcessId?: unknown; ParentProcessId?: unknown; CommandLine?: unknown }
    return typeof value.ProcessId === 'number'
      ? [{ pid: value.ProcessId, ...(typeof value.ParentProcessId === 'number' && { ppid: value.ParentProcessId }),
        ...(typeof value.CommandLine === 'string' && { command: value.CommandLine }) }]
      : []
  })
}

async function waitForExit(pid: number, alive: (pid: number) => boolean | Promise<boolean>, wait: (ms: number) => Promise<void>, now: () => number): Promise<boolean> {
  const deadline = now() + TERM_GRACE_MS
  while (now() < deadline) {
    if (!await alive(pid)) return true
    await wait(Math.min(POLL_MS, deadline - now()))
  }
  return !await alive(pid)
}

function signalProcess(pid: number, signal: Signal): boolean {
  try { return process.kill(pid, signal) } catch (error) {
    if (isErrno(error, 'ESRCH')) return false
    throw error
  }
}

function processAlive(pid: number): boolean {
  try { return process.kill(pid, 0) } catch (error) {
    if (isErrno(error, 'ESRCH')) return false
    throw error
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function safePid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid
}

function pathWithinWorktree(value: string, target: string): boolean {
  const candidate = normalizePath(value)
  return candidate === target || candidate.startsWith(`${target}/`)
}

function commandContainsPath(command: string, target: string): boolean {
  const normalized = (process.platform === 'win32' ? command.toLowerCase() : command).replaceAll('\\', '/')
  let start = normalized.indexOf(target)
  while (start >= 0) {
    const before = start === 0 ? '' : normalized[start - 1]
    const after = normalized[start + target.length] ?? ''
    const beforeOk = !before || ' \t\n\r"\'=:( '.includes(before)
    const afterOk = !after || ' \t\n\r"\'/:,)'.includes(after)
    if (beforeOk && afterOk) return true
    start = normalized.indexOf(target, start + 1)
  }
  return false
}

function normalizePath(value: string): string {
  const normalized = value.replaceAll('\\', '/')
  const target = resolve(normalized).replaceAll(sep, '/')
  const result = target.length > 1 ? target.replace(/\/$/u, '') : target
  return process.platform === 'win32' ? result.toLowerCase() : result
}

function emptyMetrics(worktree: string): WorktreeProcessCleanupMetrics {
  return { worktree, scanned: 0, matched: 0, termSent: 0, killSent: 0, exited: 0, failures: 0 }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as NodeJS.ErrnoException).code === code
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
