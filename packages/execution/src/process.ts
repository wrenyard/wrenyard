import { execFile } from 'node:child_process'
const PROCESS_TREE_KILL_GRACE_MS = 10_000
const PROCESS_TREE_KILL_POLL_MS = 100

/**
 * Terminate the process tree rooted at `pid`. An explicitly supplied `pgid`
 * targets only that Unix process group; if it is absent, no PID fallback is
 * attempted. Without `pgid`, Unix cleanup retains the root-PID fallback.
 */
export async function killProcessTree(pid: number, pgid?: number): Promise<void> {
  if (!isPositiveInteger(pid)) return

  if (process.platform === 'win32') {
    if (!isSafeProcessId(pid)) throw new Error(`killProcessTree refused unsafe PID ${pid}`)
    if (!await signalProcessTree(pid, 'SIGKILL')) {
      if (!processExists(pid)) return
      throw new Error(`killProcessTree could not terminate the Windows tree for PID ${pid}`)
    }
    if (await waitForProcessExit(pid, PROCESS_TREE_KILL_GRACE_MS)) return
    throw new Error(`killProcessTree timed out waiting for PID ${pid} to exit`)
  }

  if (!isSafeProcessId(pid)) throw new Error(`killProcessTree refused unsafe PID ${pid}`)
  const explicitPgid = pgid !== undefined
  const targetPgid = pgid ?? pid
  if (!isSafeProcessId(targetPgid)) throw new Error(`killProcessTree refused unsafe PGID ${targetPgid}`)

  const termSent = signalUnixProcessGroup(targetPgid, 'SIGTERM')
  if (!termSent) {
    if (explicitPgid) return
    await terminateUnixProcess(pid)
    return
  }

  if (await waitForUnixProcessGroupExit(targetPgid, PROCESS_TREE_KILL_GRACE_MS)) return
  signalUnixProcessGroup(targetPgid, 'SIGKILL')
  if (!(await waitForUnixProcessGroupExit(targetPgid, PROCESS_TREE_KILL_GRACE_MS))) {
    throw new Error(`killProcessTree timed out waiting for process group ${targetPgid} to exit after SIGKILL`)
  }
}

/**
 * Signal a detached Unix group or wait for Windows taskkill. A caller can
 * supply a fallback that still owns the child or revalidates its identity.
 */
export async function signalProcessTree(pid: number, signal: NodeJS.Signals,
  fallback?: () => boolean | Promise<boolean>): Promise<boolean> {
  if (!isSafeProcessId(pid)) throw new Error(`signalProcessTree refused unsafe PID ${pid}`)
  if (process.platform !== 'win32') {
    try {
      signalPid(-pid, signal)
      return true
    } catch (error) {
      if (fallback) return fallback()
      throw error
    }
  }
  if (!processExists(pid) || await taskkillProcessTree(pid)) return true
  return fallback ? fallback() : false
}

function isSafeProcessId(value: number): boolean {
  return Number.isSafeInteger(value) && value > 1 && value !== process.pid
}

function isPositiveInteger(value: number): boolean {
  return Number.isInteger(value) && value > 0
}

function signalPid(pid: number, signal: NodeJS.Signals | 0): boolean {
  try { return process.kill(pid, signal) } catch (error) {
    if (isErrno(error, 'ESRCH')) return false
    throw error
  }
}

async function terminateUnixProcess(pid: number): Promise<void> {
  if (!signalUnixProcess(pid, 'SIGTERM')) return
  if (await waitForProcessExit(pid, PROCESS_TREE_KILL_GRACE_MS)) return
  signalUnixProcess(pid, 'SIGKILL')
  if (!(await waitForProcessExit(pid, PROCESS_TREE_KILL_GRACE_MS))) {
    throw new Error(`killProcessTree timed out waiting for PID ${pid} to exit after SIGKILL`)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForUnixProcessGroupExit(pgid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!unixProcessGroupExists(pgid)) return true
    await sleep(Math.min(PROCESS_TREE_KILL_POLL_MS, deadline - Date.now()))
  }
  return !unixProcessGroupExists(pgid)
}

function unixProcessGroupExists(pgid: number): boolean {
  return processExists(-pgid)
}

function processExists(pid: number): boolean {
  try { return signalPid(pid, 0) } catch { return true }
}

async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processExists(pid)) return true
    await sleep(Math.min(PROCESS_TREE_KILL_POLL_MS, deadline - Date.now()))
  }
  return !processExists(pid)
}

function taskkillPath(): string {
  const root = process.env.SystemRoot
  return root ? `${root}\\System32\\taskkill.exe` : 'taskkill.exe'
}

function taskkillArgs(pid: number): string[] {
  return ['/PID', String(pid), '/T', '/F']
}

function taskkillProcessTree(pid: number): Promise<boolean> {
  return new Promise(resolve => {
    execFile(taskkillPath(), taskkillArgs(pid), {
      windowsHide: true, timeout: PROCESS_TREE_KILL_GRACE_MS, killSignal: 'SIGKILL',
    }, error => resolve(!error))
  })
}

function signalUnixProcessGroup(pgid: number, signal: NodeJS.Signals): boolean {
  try {
    return signalPid(-pgid, signal)
  } catch (error) {
    throw new Error(`killProcessTree failed to send ${signal} to process group ${pgid}: ${errorMessage(error)}`)
  }
}

function signalUnixProcess(pid: number, signal: NodeJS.Signals): boolean {
  try {
    return signalPid(pid, signal)
  } catch (error) {
    throw new Error(`killProcessTree failed to send ${signal} to PID ${pid}: ${errorMessage(error)}`)
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && (error as NodeJS.ErrnoException).code === code
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
