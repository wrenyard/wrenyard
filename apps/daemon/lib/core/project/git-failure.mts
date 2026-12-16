import { TicketError } from '../ticket/types.mts'

function gitFailureReason(stderr: string): string {
  // Paths, refs, identities and remote output can appear anywhere in Git's diagnostics.
  // Match known errors and emit only fixed text.
  if (/unable to create [^\r\n]*\.lock['"]?: file exists|(?:cannot|unable to) lock ref[^\r\n]*file exists|working tree is locked|cannot remove a locked working tree/i.test(stderr)) {
    return 'A Git lock is already held.'
  }
  if (/would be overwritten by (?:merge|checkout|rebase)/i.test(stderr)) return 'Local changes would be overwritten.'
  if (/not possible to fast-forward/i.test(stderr)) return 'Fast-forward is not possible.'
  if (/you have unstaged changes|your index contains uncommitted changes/i.test(stderr)) return 'Uncommitted changes prevent this operation.'
  if (/permission denied|operation not permitted/i.test(stderr)) return 'Permission denied.'
  if (/no space left on device/i.test(stderr)) return 'The device is out of space.'
  if (/not a git repository/i.test(stderr)) return 'The checkout is not a Git repository.'
  if (/could not resolve host(?:name)?|failed to connect|connection timed out/i.test(stderr)) return 'Could not connect to the remote repository.'
  if (/authentication failed|could not read username/i.test(stderr)) return 'Remote authentication failed.'
  if (/\[(?:remote )?rejected\]/i.test(stderr)) return 'The remote rejected the update.'
  return 'Unknown Git error.'
}

export class GitCommandError extends TicketError {
  constructor(command: string, stderr: string, code = 'git_failed') {
    super(code, `Git ${command} failed. ${gitFailureReason(stderr)}`)
  }
}
