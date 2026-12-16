import { existsSync, readFileSync, statSync } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { isMissing, readOptionalText } from '../workspace/file-io.mts'
import { join, resolve } from 'node:path'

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
