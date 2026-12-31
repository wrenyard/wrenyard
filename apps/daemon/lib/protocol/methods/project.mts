import { READ_SCOPES } from '@wrenyard/protocol/common'
import type { JsonSchema } from '../jsonrpc.mts'
import type {
  CommitLogEntry,
  ProjectCatalogParams,
  ProjectCommitLogParams,
  ProjectCommitLogResult,
  ProjectCommitParams,
  ProjectCommitResult,
  ProjectDescribeParams,
  ProjectDescribeResult,
  ProjectDiffParams,
  ProjectDiffResult,
  ProjectEntry,
  ProjectListParams,
  ProjectListResult,
  ProjectPullParams,
  ProjectPullResult,
  ProjectPushParams,
  ProjectPushResult,
  ProjectRegisterParams,
  ProjectRegisterResult,
  ProjectStatusParams,
  ProjectStatusResult,
  ProjectWorktreeCreateParams,
  ProjectWorktreeCreateResult,
  ProjectWorktreeListParams,
  ProjectWorktreeListResult,
  ProjectWorktreeMergeParams,
  ProjectWorktreeMergeResult,
  ProjectWorktreeRebaseCommit,
  ProjectWorktreeRebaseParams,
  ProjectWorktreeRebaseResult,
  ProjectWorktreeRemoveParams,
  ProjectWorktreeRemoveResult,
  WorktreeInfo,
} from '@wrenyard/protocol/project'

// Wire DTOs are declared once in @wrenyard/protocol/project and re-exported
// here so every existing daemon import path keeps working. The runtime JSON
// schemas below stay daemon-owned.
export type {
  CommitLogEntry,
  ProjectCatalogParams,
  ProjectCommitLogParams,
  ProjectCommitLogResult,
  ProjectCommitParams,
  ProjectCommitResult,
  ProjectDescribeParams,
  ProjectDescribeResult,
  ProjectDetail,
  ProjectDiffParams,
  ProjectDiffResult,
  ProjectEntry,
  ProjectListParams,
  ProjectListResult,
  ProjectOverview,
  ProjectProbeParams,
  ProjectProbeResult,
  ProjectPullParams,
  ProjectPullResult,
  ProjectPushParams,
  ProjectPushResult,
  ProjectRegisterParams,
  ProjectRegisterResult,
  ProjectStatusParams,
  ProjectStatusResult,
  ProjectWorktreeCreateParams,
  ProjectWorktreeCreateResult,
  ProjectWorktreeListParams,
  ProjectWorktreeListResult,
  ProjectWorktreeMergeParams,
  ProjectWorktreeMergeResult,
  ProjectWorktreeRebaseCommit,
  ProjectWorktreeRebaseParams,
  ProjectWorktreeRebaseResult,
  ProjectWorktreeRemoveParams,
  ProjectWorktreeRemoveResult,
  WorktreeInfo,
} from '@wrenyard/protocol/project'

const nullableStringSchema = {
  anyOf: [
    { type: 'string' },
    { type: 'null' },
  ],
} as const satisfies JsonSchema

const recordSchema = {
  type: 'object',
  additionalProperties: true,
} as const satisfies JsonSchema

const requiredProjectParamsSchema = {
  type: 'object',
  required: ['project'],
  properties: {
    project: { type: 'string', minLength: 1, description: 'Registered project name.' },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

export const projectListParamsSchema = {
  type: 'object',
  additionalProperties: true,
} as const satisfies JsonSchema

export const projectCatalogParamsSchema = {
  type: 'object',
  properties: {
    scope: { type: 'string', enum: [...READ_SCOPES], description: 'host (default) lists the projects registered on this device; workspace lists every project in the workspace.' },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

export const projectEntrySchema = {
  type: 'object',
  required: ['name', 'path'],
  properties: {
    name: { type: 'string', minLength: 1 },
    path: { type: 'string', minLength: 1 },
    displayName: { type: 'string' },
    noWorktree: { type: 'boolean' },
    worktreePool: { type: 'integer', minimum: 1, maximum: 16 },
    gitRemote: { type: 'string' },
    defaultBranch: { type: 'string' },
    delivery: { type: 'object', required: ['checks'], additionalProperties: false, properties: {
      checks: { type: 'array', items: { type: 'object', required: ['command'], additionalProperties: false, properties: {
        command: { type: 'string', pattern: '\\S' }, name: { type: 'string', pattern: '\\S' },
      } } },
    } },
    implicit: { type: 'boolean' },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

export const projectListResultSchema = {
  type: 'array',
  items: projectEntrySchema,
} as const satisfies JsonSchema

export const projectCatalogResultSchema = {
  type: 'array',
  items: { type: 'object', required: ['name'], properties: {
    name: { type: 'string' }, displayName: { type: 'string' },
    hostVisible: { type: 'boolean', description: 'Present with scope workspace: whether the project is registered on this device.' },
  }, additionalProperties: false },
} as const satisfies JsonSchema

export const projectDeliverySettingsResultSchema = {
  type: 'array',
  items: {
    type: 'object',
    required: ['name', 'defaultBranch'],
    properties: {
      name: { type: 'string', minLength: 1 },
      defaultBranch: { type: 'string', minLength: 1 },
    },
    additionalProperties: false,
  },
} as const satisfies JsonSchema

export const projectDescribeParamsSchema = requiredProjectParamsSchema
export const projectDescribeResultSchema = projectEntrySchema
export const projectStatusParamsSchema = {
  type: 'object',
  properties: {
    project: { type: 'string', minLength: 1, description: 'Project to inspect; omitted lists every project and its worktree count.' },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

export const worktreeInfoSchema = {
  type: 'object',
  required: ['id', 'path', 'branch', 'clean', 'pooled', 'state', 'ticket', 'created_at', 'expires_in_days'],
  properties: {
    id: { type: 'string', minLength: 1, description: 'Managed worktree id.' },
    path: { type: 'string', minLength: 1, description: 'Absolute filesystem path of the worktree.' },
    branch: { ...nullableStringSchema, description: 'Branch the worktree is on, or null on a detached HEAD.' },
    clean: { type: 'boolean', description: 'True when the worktree has no uncommitted changes.' },
    pooled: { type: 'boolean' },
    state: { enum: ['idle', 'occupied', null] },
    ticket: nullableStringSchema,
    created_at: nullableStringSchema,
    expires_in_days: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }] },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

export const projectDetailSchema = {
  type: 'object',
  required: ['name', 'path', 'worktrees'],
  properties: {
    name: { type: 'string', minLength: 1, description: 'Registered project name.' },
    path: { type: 'string', minLength: 1, description: 'Absolute filesystem path of the project checkout.' },
    worktrees: {
      type: 'array',
      items: worktreeInfoSchema,
      description: 'Managed worktrees of the project, sorted by id.',
    },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

export const projectOverviewSchema = {
  type: 'object',
  required: ['name', 'path', 'worktree_count'],
  properties: {
    name: { type: 'string', minLength: 1, description: 'Registered project name.' },
    path: { type: 'string', minLength: 1, description: 'Absolute filesystem path of the project checkout.' },
    worktree_count: { type: 'integer', minimum: 0, description: 'Number of managed worktrees the project currently has.' },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

export const projectStatusResultSchema = {
  anyOf: [
    projectDetailSchema,
    {
      type: 'array',
      items: projectOverviewSchema,
    },
  ],
} as const satisfies JsonSchema

export const projectPullParamsSchema = requiredProjectParamsSchema

export const projectPullResultSchema = {
  type: 'object',
  required: ['project', 'pulled', 'summary'],
  properties: {
    project: { type: 'string', minLength: 1, description: 'Project the pull targeted.' },
    path: { type: 'string', description: 'Absolute checkout path the pull ran in.' },
    branch: { type: 'string', description: 'Current branch that was pulled.' },
    remote: { type: 'string', description: 'Remote pulled from; always origin.' },
    pulled: { type: 'boolean', description: 'True when the fast-forward pull succeeded.' },
    reason: { type: 'string', description: 'Machine-readable failure reason when pulled is false.' },
    error: { type: 'string', description: 'Human-readable failure message when pulled is false.' },
    dirty: recordSchema,
    summary: { type: 'string', description: 'One-line human-readable outcome.' },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

export const projectPushParamsSchema = {
  type: 'object',
  anyOf: [
    { required: ['project'] },
    { required: ['worktree_id'] },
  ],
  properties: {
    project: { type: 'string', minLength: 1, description: 'Project whose base checkout is pushed; provide this or worktree_id.' },
    worktree_id: { type: 'string', minLength: 1, description: 'Managed worktree to push; provide this or project.' },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

export const projectPushResultSchema = {
  type: 'object',
  required: ['pushed', 'summary'],
  properties: {
    project: { type: 'string', description: 'Project the push targeted.' },
    worktree_id: { type: 'string', description: 'Worktree the push targeted, when one was given.' },
    path: { type: 'string', description: 'Absolute checkout path the push ran in.' },
    branch: { type: 'string', description: 'Current branch that was pushed.' },
    remote: { type: 'string', description: 'Remote pushed to; always origin.' },
    pushed: { type: 'boolean', description: 'True when the clean-checkout push succeeded.' },
    reason: { type: 'string', description: 'Machine-readable failure reason when pushed is false.' },
    error: { type: 'string', description: 'Human-readable failure message when pushed is false.' },
    dirty: recordSchema,
    summary: { type: 'string', description: 'One-line human-readable outcome.' },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

export const projectWorktreeListParamsSchema = requiredProjectParamsSchema

export const projectWorktreeListResultSchema = {
  type: 'array',
  items: worktreeInfoSchema,
} as const satisfies JsonSchema

export const projectWorktreeCreateParamsSchema = {
  type: 'object',
  required: ['project'],
  properties: {
    project: { type: 'string', minLength: 1, description: 'Project to create the worktree for.' },
    worktree_id: { type: 'string', minLength: 1, description: 'Optional fixed worktree id; omitted ids are generated.' },
    ref: { type: 'string', minLength: 1, description: 'Existing local base branch to create a new wrenyard/<id> branch from; mutually exclusive with branch.' },
    branch: { type: 'string', minLength: 1, description: 'Existing local branch to attach directly (or legacy managed wrenyard/... branch); mutually exclusive with ref.' },
  },
  not: {
    required: ['ref', 'branch'],
  },
  additionalProperties: false,
} as const satisfies JsonSchema

export const projectWorktreeCreateResultSchema = {
  type: 'object',
  required: ['project', 'worktree_id', 'path', 'branch', 'cow', 'lfs_cow', 'prewarmed'],
  properties: {
    project: { type: 'string', minLength: 1, description: 'Project the worktree belongs to.' },
    worktree_id: { type: 'string', minLength: 1, description: 'Id of the created worktree.' },
    path: { type: 'string', minLength: 1, description: 'Absolute filesystem path of the created worktree.' },
    branch: { type: 'string', minLength: 1, description: 'Branch the created worktree is on.' },
    ref: { type: 'string', minLength: 1, description: 'Local base branch used to create a generated wrenyard/<id> branch.' },
    branch_ownership: { type: 'string', enum: ['cli_managed', 'external'], description: 'Ownership classification of the checked-out branch.' },
    cow: { type: 'boolean' },
    lfs_cow: { type: 'boolean' },
    prewarmed: { type: 'array', items: { type: 'string' } },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

export const projectWorktreeMergeParamsSchema = {
  type: 'object',
  required: ['project', 'worktree_id'],
  properties: {
    project: { type: 'string', minLength: 1, description: 'Project that owns the worktree to merge.' },
    worktree_id: { type: 'string', minLength: 1, description: 'Managed worktree to rebase, merge, and remove.' },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

export const projectWorktreeMergeResultSchema = {
  type: 'object',
  required: ['project', 'worktree_id', 'merged', 'removed'],
  properties: {
    project: { type: 'string', minLength: 1, description: 'Project the merge targeted.' },
    worktree_id: { type: 'string', minLength: 1, description: 'Worktree that was merged.' },
    branch: { type: 'string', description: 'Feature branch of the worktree.' },
    target_branch: { type: 'string', description: 'Target branch the worktree was rebased onto and fast-forwarded.' },
    worktree_path: { type: 'string', description: 'Absolute path of the merged worktree.' },
    before_sha: { type: 'string', description: 'Target branch head before the fast-forward.' },
    after_sha: { type: 'string', description: 'Target branch head after the fast-forward.' },
    worktree_sha: { type: 'string', description: 'Rebased worktree head that was merged.' },
    commit_count: { type: 'integer', minimum: 0, description: 'Number of commits the worktree added over the target.' },
    merged: { type: 'boolean', description: 'True when the target branch was fast-forwarded.' },
    removed: { type: 'boolean', description: 'True when the worktree was removed after merging.' },
    branch_deleted: { type: 'boolean', description: 'True when the merged feature branch was deleted.' },
    reason: { type: 'string', description: 'Machine-readable failure or refusal reason.' },
    error: { type: 'string', description: 'Human-readable failure message.' },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

export const projectWorktreeRebaseParamsSchema = {
  type: 'object',
  required: ['project', 'worktree_id'],
  properties: {
    project: { type: 'string', minLength: 1, description: 'Project that owns the worktree to rebase.' },
    worktree_id: { type: 'string', minLength: 1, description: 'Managed worktree to rebase onto its target branch.' },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

export const projectWorktreeRebaseCommitSchema = {
  type: 'object',
  required: ['sha', 'subject', 'files'],
  properties: {
    sha: { type: 'string', minLength: 1, description: 'Target-branch commit sha.' },
    subject: { type: 'string', description: 'Commit subject line.' },
    files: {
      type: 'array',
      items: { type: 'string', minLength: 1, description: 'Conflicting workspace-relative path this commit touched.' },
      description: 'The conflicting paths this target-branch commit changed.',
    },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

export const projectWorktreeRebaseResultSchema = {
  type: 'object',
  required: ['project', 'worktree_id', 'rebased'],
  properties: {
    project: { type: 'string', minLength: 1, description: 'Project the rebase targeted.' },
    worktree_id: { type: 'string', minLength: 1, description: 'Worktree that was rebased.' },
    rebased: { type: 'boolean', description: 'True when the worktree head contains the target branch head afterwards.' },
    target_branch: { type: 'string', description: 'Target branch the worktree was rebased onto.' },
    before_sha: { type: 'string', description: 'Worktree head before the rebase.' },
    head_sha: { type: 'string', description: 'Worktree head after a successful rebase.' },
    conflicts: {
      type: 'array',
      items: { type: 'string', minLength: 1, description: 'Unmerged workspace-relative path.' },
      description: 'Conflicting paths when the rebase stopped; the rebase is aborted before returning.',
    },
    target_commits: {
      type: 'array',
      items: projectWorktreeRebaseCommitSchema,
      description: 'Target-branch commits since the merge base that touched the conflicting paths (capped at 20).',
    },
    reason: { type: 'string', description: 'Machine-readable failure reason when rebased is false.' },
    error: { type: 'string', description: 'Human-readable failure message when rebased is false.' },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

export const projectWorktreeRemoveParamsSchema = {
  type: 'object',
  required: ['worktree_id'],
  properties: {
    worktree_id: { type: 'string', minLength: 1, description: 'Managed worktree id to remove.' },
    project: { type: 'string', minLength: 1, description: 'Optional owning project to validate before removing.' },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

export const projectWorktreeRemoveResultSchema = {
  type: 'object',
  required: ['worktree_id', 'removed'],
  properties: {
    worktree_id: { type: 'string', minLength: 1, description: 'Worktree the removal targeted.' },
    removed: { type: 'boolean', description: 'True when the worktree was removed.' },
    project: { type: 'string', description: 'Owning project, when it could be resolved.' },
    path: { type: 'string', description: 'Absolute path of the removed worktree.' },
    error: { type: 'string', description: 'Human-readable failure message when removed is false.' },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

// ─── project.commitLog ─────────────────────────────────────────────────

export const commitLogEntrySchema = {
  type: 'object',
  required: ['sha', 'authored_at', 'author_name', 'subject'],
  properties: {
    sha: { type: 'string', minLength: 1 },
    authored_at: { type: 'string', minLength: 1 },
    author_name: { type: 'string', minLength: 1 },
    subject: { type: 'string' },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

export const projectCommitLogParamsSchema = {
  type: 'object',
  required: ['project'],
  properties: {
    project: { type: 'string', minLength: 1 },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

export const projectCommitLogResultSchema = {
  type: 'object',
  required: ['project', 'commits'],
  properties: {
    project: { type: 'string', minLength: 1 },
    commits: {
      type: 'array',
      items: commitLogEntrySchema,
    },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

// ─── project.diff / project.commit ─────────────────────────────────────

export const projectDiffParamsSchema = {
  type: 'object',
  required: ['project'],
  properties: {
    project: { type: 'string', minLength: 1, description: 'Registered project name whose checkout is diffed.' },
    worktree_id: { type: 'string', minLength: 1, description: 'Managed worktree id; omitted diffs the base project checkout.' },
    paths: {
      type: 'array',
      items: { type: 'string', minLength: 1, description: 'Workspace-relative path to limit the diff to.' },
      description: 'Optional workspace-relative paths to limit the diff to.',
    },
    staged: { type: 'boolean', description: 'Diff the staged index (git diff --cached) rather than the working tree.' },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

export const projectDiffResultSchema = {
  type: 'object',
  required: ['project', 'diff'],
  properties: {
    project: { type: 'string', minLength: 1, description: 'Project the diff was taken from.' },
    worktree_id: { type: 'string', minLength: 1, description: 'Worktree the diff was taken from, when one was targeted.' },
    diff: { type: 'string', description: 'Unified diff text; empty when there are no changes.' },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

export const projectCommitParamsSchema = {
  type: 'object',
  required: ['project', 'message', 'files'],
  properties: {
    project: { type: 'string', minLength: 1, description: 'Registered project name whose checkout is committed.' },
    worktree_id: { type: 'string', minLength: 1, description: 'Managed worktree id; omitted commits in the base project checkout.' },
    message: { type: 'string', minLength: 1, description: 'Commit message; must not be empty.' },
    files: {
      type: 'array',
      minItems: 1,
      items: { type: 'string', minLength: 1, description: 'Workspace-relative file path to commit.' },
      description: 'Exactly the workspace-relative files to commit; no other path is staged.',
    },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

export const projectCommitResultSchema = {
  type: 'object',
  required: ['project', 'hash', 'branch', 'files', 'shortstat'],
  properties: {
    project: { type: 'string', minLength: 1, description: 'Project the commit landed in.' },
    worktree_id: { type: 'string', minLength: 1, description: 'Worktree the commit landed in, when one was targeted.' },
    hash: { type: 'string', minLength: 1, description: 'Commit hash of the created commit.' },
    branch: {
      anyOf: [{ type: 'string' }, { type: 'null' }],
      description: 'Branch the commit landed on, or null on a detached HEAD.',
    },
    files: {
      type: 'array',
      items: { type: 'string', minLength: 1, description: 'Committed workspace-relative file path.' },
      description: 'The exact files committed.',
    },
    shortstat: { type: 'string', description: 'git show --shortstat summary line for the commit.' },
  },
  additionalProperties: true,
} as const satisfies JsonSchema

// ─── project.register ──────────────────────────────────────────────────

export const projectProbeParamsSchema = {
  type: 'object', required: ['checkout_path'], additionalProperties: false,
  properties: { checkout_path: { type: 'string', minLength: 1 } },
} as const satisfies JsonSchema

export const projectProbeResultSchema = {
  type: 'object', required: ['checkout_path', 'project', 'default_branch', 'ci'], additionalProperties: false,
  properties: {
    ...projectProbeParamsSchema.properties,
    project: { type: 'string', minLength: 1 },
    default_branch: { type: 'string' },
    ci: { type: 'array', items: { type: 'string', minLength: 1 } },
  },
} as const satisfies JsonSchema

export const projectRegisterParamsSchema = {
  type: 'object',
  required: ['project', 'description'],
  properties: {
    project: {
      type: 'string',
      minLength: 1,
      description: "Project id: the path under projects/ and may be nested such as 'gol/arts'. Each '/'-separated segment matches [A-Za-z0-9._-]. This writes projects/<id>/<last segment>.wyproj and refuses an id that already exists, whether as a .wyproj or as a legacy .fmproj.",
    },
    description: {
      type: 'string',
      minLength: 1,
      description: 'Human-readable project description; required and must be non-empty.',
    },
    display_name: {
      type: 'string',
      description: 'Optional human-facing display label written to the .wyproj display_name field.',
    },
    checkout_path: {
      type: 'string',
      description: "Optional absolute path of this device's checkout; must already exist as a directory.",
    },
    git_remote: {
      type: 'string',
      description: 'Optional git remote URL; detected from the checkout origin when omitted.',
    },
    default_branch: {
      type: 'string',
      description: 'Optional default branch; detected from the checkout when omitted.',
    },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

export const projectRegisterResultSchema = {
  type: 'object',
  required: ['project', 'file', 'path', 'registered'],
  properties: {
    project: { type: 'string', minLength: 1, description: 'Project id that was registered.' },
    file: { type: 'string', minLength: 1, description: "Workspace-relative .wyproj path with forward slashes, e.g. 'projects/gol/arts/arts.wyproj'." },
    path: { ...nullableStringSchema, description: 'Absolute checkout path that was written, or null when none was given.' },
    git_remote: { type: 'string', description: 'Git remote URL recorded, when one was given or detected.' },
    default_branch: { type: 'string', description: 'Default branch recorded, when one was given or detected.' },
    registered: { type: 'boolean', description: 'True when the project was written.' },
  },
  additionalProperties: false,
} as const satisfies JsonSchema
