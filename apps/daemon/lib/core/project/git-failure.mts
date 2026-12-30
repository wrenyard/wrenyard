import { TicketError } from '../ticket/types.mts'

export function isDiskSpaceGitStderr(stderr: string): boolean {
  return /no space left on device/i.test(stderr)
}

export function transientGitReason(stderr: string): string | undefined {
  if (/A Git lock is already held|unable to create [^\r\n]*\.lock['"]?: file exists|(?:cannot|unable to) lock ref[^\r\n]*file exists|working tree is locked|cannot remove a locked working tree/i.test(stderr)) {
    return 'A Git lock is already held.'
  }
  if (/rebase-(?:merge|apply) directory|rebase (?:is )?in progress|concluded your merge|MERGE_HEAD exists/i.test(stderr)) return 'A Git operation is unfinished.'
  if (/index file (?:corrupt|smaller)|bad index file|index uses .* extension/i.test(stderr)) return 'The Git index is corrupt.'
  if (/resource temporarily unavailable|device or resource busy|too many open files|input\/output error|unable to unlink old/i.test(stderr)) return 'Git encountered a temporary I/O error.'
  if (/could not resolve host(?:name)?|failed to connect|connection timed out/i.test(stderr)) return 'Could not connect to the remote repository.'
}

function gitFailureReason(stderr: string): string {
  // Paths, refs, identities and remote output can appear anywhere in Git's diagnostics.
  // Match known errors and emit only fixed text.
  if (isDiskSpaceGitStderr(stderr)) return 'The device is out of space.'
  if (/would be overwritten by (?:merge|checkout|rebase)/i.test(stderr)) return 'Local changes would be overwritten.'
  if (/not possible to fast-forward/i.test(stderr)) return 'Fast-forward is not possible.'
  if (/you have unstaged changes|your index contains uncommitted changes/i.test(stderr)) return 'Uncommitted changes prevent this operation.'
  if (/permission denied|operation not permitted/i.test(stderr)) return 'Permission denied.'
  if (/not a git repository/i.test(stderr)) return 'The checkout is not a Git repository.'
  if (/authentication failed|could not read username/i.test(stderr)) return 'Remote authentication failed.'
  if (/\[(?:remote )?rejected\]/i.test(stderr)) return 'The remote rejected the update.'
  return 'Unknown Git error.'
}

export class GitCommandError extends TicketError {
  readonly transient: boolean
  readonly outOfSpace: boolean

  constructor(command: string, stderr: string, code = 'git_failed') {
    const outOfSpace = isDiskSpaceGitStderr(stderr)
    const reason = outOfSpace ? undefined : transientGitReason(stderr)
    super(code, `Git ${command} failed. ${reason ?? gitFailureReason(stderr)}`)
    this.transient = !!reason
    this.outOfSpace = outOfSpace
  }
}
