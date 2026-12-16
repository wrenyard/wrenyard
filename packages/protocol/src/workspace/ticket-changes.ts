/** Where the changes of a ticket are read from; the daemon picks the first one that applies. */
export const TICKET_CHANGE_SOURCES = ['worktree', 'delivered', 'branch', 'follows_parent', 'none', 'unavailable'] as const
export const TICKET_CHANGE_NOTICES = ['legacy_delivery', 'branch_missing', 'objects_missing', 'not_owner'] as const
export const CHANGE_FILE_STATUSES = ['added', 'modified', 'deleted', 'renamed', 'copied', 'type_changed', 'untracked'] as const
export const TICKET_DIFF_SCOPES = ['all', 'uncommitted', 'commit'] as const
export const TICKET_DIFF_OMISSIONS = ['binary', 'too_large', 'budget', 'submodule'] as const
/** The most paths one `ticket.diff` request names. */
export const TICKET_DIFF_PATHS_LIMIT = 50

export type TicketChangeSource = typeof TICKET_CHANGE_SOURCES[number]
export type TicketChangeNotice = typeof TICKET_CHANGE_NOTICES[number]
export type ChangeFileStatus = typeof CHANGE_FILE_STATUSES[number]
export type TicketDiffScope = typeof TICKET_DIFF_SCOPES[number]
export type TicketDiffOmission = typeof TICKET_DIFF_OMISSIONS[number]

/** One changed file, as `ticket.changes` lists it and `ticket.diff` attaches a patch to it. */
export interface ChangeFile {
  /** Repository-relative. */
  path: string
  /** The former path of a rename or copy. */
  oldPath?: string
  status: ChangeFileStatus
  /** Line counts; absent for a binary file and for an untracked file whose content was not read. */
  additions?: number
  deletions?: number
  binary?: true
  submodule?: true
}

export interface ChangeCommit {
  sha: string
  subject: string
  authoredAt: string
  /** Files of the commit scope, absent on older nodes. */
  changedFiles?: ChangeFile[]
  files: number
  additions: number
  deletions: number
}

export interface TicketChangesParams { key: string }

export interface TicketChangesResult {
  source: TicketChangeSource
  notice?: TicketChangeNotice
  /** The commit the changes start from; absent when the ticket records none. */
  base?: string
  /** The newest commit of the changes. */
  head?: string
  /** The delivery branch the changes are compared with. */
  target?: string
  /** The managed branch of a worktree or a retained branch. */
  branch?: string
  worktree?: { state: 'clean' | 'dirty'; uncommitted: number; untracked: number }
  totals: { files: number; additions: number; deletions: number }
  /** At most the first 1000 files. */
  files: ChangeFile[]
  filesTruncated?: number
  /** Worktree changes against HEAD, including untracked files. */
  uncommittedFiles?: ChangeFile[]
  /** Newest first, at most 200. */
  commits: ChangeCommit[]
  commitsTruncated?: number
  /** Changes whenever `base`, `head` or the uncommitted changes do. */
  fingerprint: string
}

export interface TicketDiffParams {
  key: string
  /** Defaults to `all`. */
  scope?: TicketDiffScope
  /** A commit of `ticket.changes`; required with the `commit` scope. */
  commit?: string
  /** Only these files of the scope; each must be in the file list of the scope. */
  paths?: string[]
}

export interface TicketDiffResult {
  fingerprint: string
  files: (ChangeFile & { patch?: string; omitted?: TicketDiffOmission })[]
  /** How many files carry an `omitted` reason. */
  omittedFiles: number
}
