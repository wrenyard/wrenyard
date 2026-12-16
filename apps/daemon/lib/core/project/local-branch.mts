import { runGit, runGitSync, type GitRunResult } from '../vcs/git.mts'
import { TicketError } from '../ticket/types.mts'
import { GitCommandError } from './git-failure.mts'

export class MissingTargetBranch extends TicketError {
  constructor(branch: string) {
    super('missing_target_branch', `交付目标分支 ${branch} 不存在。请在项目仓库中恢复该分支，再把单据转回待办。`)
  }
}

function branchArgs(ref: string): string[] {
  return ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(worktreepath)%00', ref]
}

export function localBranch(checkout: string, branch: string) {
  const ref = `refs/heads/${branch}`
  return parseBranch(ref, runGitSync(checkout, branchArgs(ref)))
}

export async function localBranchAsync(checkout: string, branch: string, signal?: AbortSignal) {
  const ref = `refs/heads/${branch}`
  const result = await runGit(checkout, branchArgs(ref), { signal })
  signal?.throwIfAborted()
  return parseBranch(ref, result)
}

function parseBranch(ref: string, { code, stdout, stderr }: GitRunResult): { head: string; worktree: string } | undefined {
  if (code !== 0) throw new GitCommandError('for-each-ref', stderr)
  const fields = stdout.split('\0')
  // Ref lookups on case-insensitive filesystems can resolve a differently cased name.
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (fields[i].trimStart() === ref) return { head: fields[i + 1], worktree: fields[i + 2] }
  }
}

export function requireLocalBranch(checkout: string, branch: string) {
  const local = localBranch(checkout, branch)
  if (!local) throw new MissingTargetBranch(branch)
  return local
}

export async function requireLocalBranchAsync(checkout: string, branch: string, signal?: AbortSignal) {
  const local = await localBranchAsync(checkout, branch, signal)
  if (!local) throw new MissingTargetBranch(branch)
  return local
}
