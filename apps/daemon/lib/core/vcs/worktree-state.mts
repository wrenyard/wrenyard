import { existsSync, readFileSync, statSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { access, lstat, readdir, stat, unlink } from 'node:fs/promises'
import { GitCommandError } from '../project/git-failure.mts'
import { TicketError } from '../ticket/types.mts'
import { isMissing, readOptionalText } from '../workspace/file-io.mts'
import { basename, join, resolve } from 'node:path'

const run = promisify(execFile)

/** Only probe the process table when there is state to repair. Fail closed on an unavailable probe. */
export async function requireIdleGit(): Promise<void> {
  const windows = process.platform === 'win32'
  const result = await run(windows ? 'tasklist' : 'ps', windows ? ['/FO', 'CSV', '/NH'] : ['-A', '-o', 'comm='],
    { windowsHide: true, timeout: 5000 }).catch(() => undefined)
  if (!result?.stdout.trim() || /(?:^\s*|[/\\"])(?:git|git-[\w-]+)(?:\.exe)?(?:"|\s|$)/im.test(result.stdout)) {
    throw new TicketError('worktree_busy', 'Cannot confirm that Git is idle. Worktree recovery deferred.')
  }
}

/** Never follow a lock symlink, or unlink a replacement created during the process probe. */
export async function checkGitLocks(dir: string, checkOperation = false): Promise<void> {
  const names = await readdir(dir)
  const locks = names.filter(name => name.endsWith('.lock'))
  const operating = checkOperation && names.some(name => ['rebase-merge', 'rebase-apply', 'MERGE_HEAD'].includes(name))
  if (!locks.length && !operating) return
  const entries = await Promise.all(locks.map(async name => {
    const path = join(dir, name)
    const info = await lstat(path).catch(error => { if (!isMissing(error)) throw error })
    if (!info) return
    if (!info.isFile() || Date.now() - info.mtimeMs < 120_000) throw new GitCommandError('preflight', 'A Git lock is already held.')
    return { path, info }
  }))
  await requireIdleGit()
  for (const entry of entries) {
    if (!entry) continue
    const { path, info } = entry
    const latest = await lstat(path).catch(error => { if (!isMissing(error)) throw error })
    if (!latest) continue
    if (info.ino !== latest.ino || info.dev !== latest.dev || info.ctimeMs !== latest.ctimeMs || info.mtimeMs !== latest.mtimeMs) {
      throw new TicketError('worktree_busy', 'The Git lock changed during preflight.')
    }
    await unlink(path).catch(error => { if (!isMissing(error)) throw error })
    console.info('Removed a stale Git lock', basename(path))
  }
}

const operationMarks = ['index.lock', 'rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer']

/** Git uses a directory in a primary checkout and a pointer file in a linked worktree. */
export function gitOperationInProgress(workspace: string): boolean {
  const dotGit = join(workspace, '.git')
  let gitDir = dotGit
  if (statSync(dotGit, { throwIfNoEntry: false })?.isFile()) {
    const target = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m)?.[1]
    if (!target) return false
    gitDir = resolve(workspace, target)
  }
  return operationMarks.some(mark => existsSync(join(gitDir, mark)))
}

export async function gitOperationInProgressAsync(workspace: string): Promise<boolean> {
  const dotGit = join(workspace, '.git')
  const entry = await stat(dotGit).catch(error => { if (!isMissing(error)) throw error })
  if (!entry) return false
  let gitDir = dotGit
  if (entry.isFile()) {
    const target = (await readOptionalText(dotGit))?.match(/^gitdir:\s*(.+?)\s*$/m)?.[1]
    if (!target) return false
    gitDir = resolve(workspace, target)
  }
  return (await Promise.all(operationMarks.map(mark => access(join(gitDir, mark)).then(() => true, () => false)))).some(Boolean)
}
