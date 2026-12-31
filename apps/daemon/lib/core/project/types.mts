import type { PipelineConfig } from '@wrenyard/protocol/pipeline'
import type { DeliveryCheck } from '@wrenyard/protocol/project'
import type { WorktreeRootConfig } from '../../config/worktree-roots.mts'
import type { CowRuntime } from './worktree-cow.mts'

export interface FmprojConfig {
  name: string
  description: string
  /** Optional authoritative human-facing display label from the top-level
   *  `.wyproj` (or legacy `.fmproj`) `display_name` field. Display metadata only; project name,
   *  id, and path semantics are unchanged. */
  displayName?: string
  git?: { remote: string; default_branch?: string }
  hosts?: Record<string, string>
  delivery?: { checks: DeliveryCheck[] }
  automation?: { pipelines: PipelineConfig[] }
  /** Variables for gate and Worker commands, before inheritance and placeholder expansion. */
  env?: Record<string, string>
  worktree?: { pool?: number; poolInvalid?: boolean; estimatedSizeMb?: number; prewarm?: string[]; bootstrap?: { copy?: string[]; symlink?: string[] } }
}

export interface ProjectNode {
  /** Exact project id derived from the `.wyproj` (or legacy `.fmproj`) path under `projects/`. */
  id: string
  flatName: string
  dirPath: string
  /** Absolute path of the `.wyproj`, or legacy `.fmproj`, that defined this node. */
  file: string
  config: FmprojConfig
  parent: ProjectNode | null
  children: ProjectNode[]
}

export interface ProjectEntry {
  name: string
  path: string
  /** Optional authoritative human-facing display label from the project's
   *  `.wyproj` (or legacy `.fmproj`) `display_name`; display metadata only. */
  displayName?: string
  noWorktree?: boolean
  worktreePool?: number
  worktreePoolInvalid?: boolean
  worktreeEstimatedSizeMb?: number
  prewarm?: string[]
  gitRemote?: string
  defaultBranch?: string
  delivery?: FmprojConfig['delivery']
  implicit?: boolean
}

export interface WorktreeInfo {
  id: string
  path: string
  branch: string | null
  clean: boolean
  pooled: boolean
  state: 'idle' | 'occupied' | null
  ticket: string | null
  created_at: string | null
  expires_in_days: number | null
}

export interface ProjectOverview {
  name: string
  path: string
  worktree_count: number
}

export interface ProjectDetail {
  name: string
  path: string
  worktrees: WorktreeInfo[]
}

export interface WorktreeCreateResult {
  project: string
  worktree_id: string
  path: string
  branch: string
  ref?: string
  branch_ownership?: 'cli_managed' | 'external'
  cow: boolean
  lfs_cow: boolean
  prewarmed: string[]
}

export interface WorktreeRemoveResult {
  worktree_id: string
  removed: boolean
  project?: string
  path?: string
  error?: string
}

export interface WorktreeDirtyFile {
  status: string
  path: string
  original_path?: string
  index_status: string
  worktree_status: string
}

export interface WorktreeUntrackedContent {
  path: string
  size?: number
  content?: string
  omitted?: boolean
  reason?: string
}

export interface WorktreeDirtyDetails {
  dirty: boolean
  status: string[]
  files: string[]
  entries: WorktreeDirtyFile[]
  tracked_diff: string
  staged_diff: string
  untracked_text: WorktreeUntrackedContent[]
}

export interface WorktreeRemoteCheck {
  status: 'checked' | 'skipped' | 'failed'
  remote?: string
  branch?: string
  local_sha?: string
  remote_sha?: string
  remote_ahead_by?: number
  local_ahead_by?: number
  reason?: string
  error?: string
}

export interface WorktreeBaseRestore {
  status: 'restored' | 'not_needed' | 'unavailable' | 'failed'
  ref?: string
  error?: string
}

export interface WorktreeMergeCommit {
  sha: string
  subject: string
}

export interface WorktreeMergeResult {
  project: string
  worktree_id: string
  branch?: string
  target_branch?: string
  worktree_path?: string
  before_sha?: string
  after_sha?: string
  worktree_sha?: string
  prior_base_branch?: string
  prior_base_head?: string
  base_restore?: WorktreeBaseRestore
  commit_count?: number
  commits?: WorktreeMergeCommit[]
  remote_check?: WorktreeRemoteCheck
  merged: boolean
  removed: boolean
  remove_result?: WorktreeRemoveResult
  branch_deleted?: boolean
  dirty?: WorktreeDirtyDetails
  metadata_project?: string
  reason?: string
  error?: string
}

/** One target-branch commit that touched the conflicting paths of a failed rebase. */
export interface WorktreeRebaseCommit {
  sha: string
  subject: string
  files: string[]
}

export interface WorktreeRebaseResult {
  project: string
  worktree_id: string
  rebased: boolean
  target_branch?: string
  before_sha?: string
  head_sha?: string
  /** Unmerged workspace-relative paths; the rebase is aborted before returning. */
  conflicts?: string[]
  /** Target-branch commits since the merge base that touched the conflicting paths (capped). */
  target_commits?: WorktreeRebaseCommit[]
  reason?: string
  error?: string
}

export interface ProjectGitPullResult {
  project: string
  path?: string
  branch?: string
  remote?: string
  pulled: boolean
  reason?: string
  error?: string
  dirty?: WorktreeDirtyDetails
  summary: string
}

export interface ProjectGitPushResult {
  project?: string
  worktree_id?: string
  path?: string
  branch?: string
  remote?: string
  pushed: boolean
  reason?: string
  error?: string
  dirty?: WorktreeDirtyDetails
  summary: string
}

export interface ProjectManagerOptions {
  workspaceRoot?: string
  stateRoot?: string
  readWorktreeConfig?: () => WorktreeRootConfig | undefined
  isRetiring?: (id: string) => boolean
  hostname?: string
  idGenerator?: () => string
  gitBin?: string
  /** Overrides of the copy-on-write runtime; tests inject the platform and the commands. */
  cow?: Partial<CowRuntime>
}

export interface ProjectRegisterResult {
  project: string
  /** Workspace-relative `.wyproj` path with forward slashes. */
  file: string
  /** Absolute checkout path, or null when none was given. */
  path: string | null
  git_remote?: string
  default_branch?: string
  registered: boolean
}
