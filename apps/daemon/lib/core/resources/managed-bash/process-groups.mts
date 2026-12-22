import type { ChildProcess } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { signalProcessTree } from '@wrenyard/execution'
import { childHasExited, signalChildFallback } from '../../../adapters/shell/process.mts'
import { persistFile, underRuntimeLock } from '../../ticket/persistence.mts'

const FILE = 'bash-pgids.json'
interface ProcessGroup { pgid: number; daemonPid: number }

function hasPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

async function readGroups(dir: string): Promise<ProcessGroup[]> {
  try {
    const records: unknown = JSON.parse(await readFile(join(dir, FILE), 'utf8'))
    if (!Array.isArray(records) || !records.every(record => hasPid(record?.pgid) && record.pgid > 1 && hasPid(record.daemonPid))) {
      throw new Error('Invalid managed bash process group journal.')
    }
    return records
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/** Returns false when the target has already exited. */
export function signalPid(pid: number, signal: NodeJS.Signals | 0): boolean {
  try { return process.kill(pid, signal) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

export function processGroupExists(pgid: number): boolean {
  try { return signalPid(process.platform === 'win32' ? pgid : -pgid, 0) } catch { return true }
}

export async function signalGroup(pgid: number, signal: NodeJS.Signals,
  fallback?: () => boolean | Promise<boolean>): Promise<boolean> {
  if (!hasPid(pgid) || pgid <= 1 || pgid === process.pid) throw new Error('Invalid managed process group')
  if (signal === 'SIGKILL' && process.platform === 'darwin') {
    // Best-effort freeze before SIGKILL; EPERM on an exiting/reaped group must not skip termination.
    try { signalPid(-pgid, 'SIGSTOP') } catch { /* fall through to SIGKILL */ }
  }
  return signalProcessTree(pgid, signal, fallback)
}

export function signalChildGroup(child: ChildProcess, signal: NodeJS.Signals): Promise<boolean> {
  if (!child.pid || (process.platform === 'win32' && childHasExited(child))) return Promise.resolve(true)
  return signalGroup(child.pid, signal, () => signalChildFallback(child, signal))
}

/** Older journals lack start times. Keep any group whose absence cannot be confirmed. */
export async function recoverLegacyGroups(routerRoot: string): Promise<void> {
  let dirs
  try { dirs = await readdir(routerRoot, { withFileTypes: true }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  for (const entry of dirs) {
    if (!entry.isDirectory() || !/^[a-f0-9]{12}$/.test(entry.name)) continue
    const dir = join(routerRoot, entry.name)
    if (!(await readGroups(dir)).length) continue
    await underRuntimeLock(dir, async () => {
      const records = await readGroups(dir)
      const retained = records.filter(({ daemonPid, pgid }) => {
        try { if (signalPid(daemonPid, 0)) return true } catch { return true }
        return processGroupExists(pgid)
      })
      if (retained.length !== records.length) await persistFile(join(dir, FILE), retained)
    })
  }
}
