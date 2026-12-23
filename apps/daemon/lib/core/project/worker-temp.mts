import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { isPortablePathSegment, resolveWrenyardStateRoot } from '@wrenyard/paths'
import { writeDaemonLog } from '../../daemon/daemon-log.mts'
import { TicketError } from '../ticket/types.mts'
import { isMissing } from '../workspace/file-io.mts'

/**
 * Temporary directories of coding Workers: `<state root>/worker-tmp/<worktree id>`. One ticket holds a worktree
 * at a time, so the directory belongs to that ticket and goes when the worktree is released.
 */
const WORKER_TEMP_DIR = 'worker-tmp'

export function workerTempPath(worktreeId: string, stateRoot = resolveWrenyardStateRoot()): string {
  if (!isPortablePathSegment(worktreeId)) throw new TicketError('invalid_argument', 'Expected a managed worktree id.')
  return join(stateRoot, WORKER_TEMP_DIR, worktreeId)
}

export async function ensureWorkerTemp(worktreeId: string): Promise<string> {
  const dir = workerTempPath(worktreeId)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** POSIX tools read TMPDIR; Windows reads TEMP and TMP. */
export function workerTempEnv(dir: string): Record<string, string> {
  return { TMPDIR: dir, TEMP: dir, TMP: dir }
}

export async function listWorkerTemps(stateRoot: string): Promise<string[]> {
  try { return await readdir(join(stateRoot, WORKER_TEMP_DIR)) } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
}

/** A leftover never holds up the release of its worktree. The next worktree sweep retries it. */
export async function removeWorkerTemp(worktreeId: string, stateRoot: string): Promise<void> {
  try {
    await rm(workerTempPath(worktreeId, stateRoot), { recursive: true, force: true, maxRetries: 3 })
  } catch (error) {
    writeDaemonLog('warn', 'worker temporary directory cleanup failed', { worktreeId, error: String(error) })
  }
}
