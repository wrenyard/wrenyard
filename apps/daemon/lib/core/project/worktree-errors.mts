import { lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { nativeRealpathAsync, sameResolvedPath } from '../../config/worktree-roots.mts'
import { TicketError } from '../ticket/types.mts'
import { runGit } from '../vcs/git.mts'
import { readOptionalText } from '../workspace/file-io.mts'
import { GitCommandError } from './git-failure.mts'
import { ProjectConfigError } from './manager.mts'

export type WorktreeErrorCategory =
  | 'non_destructive_fail'
  | 'transient_lock_retry'
  | 'quarantine'
  | 'preserve_slot_fail'
  | 'corrupt_rebuild'

export interface WorktreeErrorClassification {
  readonly category: WorktreeErrorCategory
  readonly shouldDestroySlot: boolean
  readonly shouldQuarantine: boolean
  readonly retryable: boolean
  readonly code: string
}

const NON_DESTRUCTIVE_CODES = new Set([
  'invalid_worktree_pool',
  'invalid_checkout_plan',
  'invalid_branch',
  'worktree_unsupported_group',
  'worktree_not_git_root',
  'worktree_start_ref_missing',
  'missing_target_branch',
  'branch_not_found',
  'branch_in_use',
  'branch_busy',
  'delivery_deferred',
  'checkout_changed',
  'pool_slot_occupied',
  'disk_space',
  'worktree_wait_timeout',
  'cancelled',
  'unknown_project',
  'missing_checkout',
  'external_branch_protected',
])

const PRESERVE_SLOT_CODES = new Set([
  'bootstrap_failed',
  'invalid_bootstrap_path',
  'prewarm_failed',
  'submodule_init_failed',
  'lfs_checkout_incomplete',
])

const QUARANTINE_CODES = new Set([
  'branch_recovery_required',
  'worktree_sequencer_unrecoverable',
  'temp_cleanup_failed',
  'process_exit_unconfirmed',
  'worktree_conflict_quarantined',
  'ownership_unverifiable',
  'invalid_worktree_path',
])

const CORRUPT_PATTERNS = [
  /The Git index is corrupt\./iu,
  /index file (?:corrupt|smaller)/iu,
  /bad index file/iu,
  /index uses .* extension/iu,
  /bad (?:object|revision) HEAD/iu,
  /invalid gitfile|not a gitfile/iu,
  /not a git repository/iu,
  /The checkout is not a Git repository\./iu,
  /The pool slot has no matching Git worktree registration\./iu,
]

const TRANSIENT_LOCK_PATTERNS = [
  /A Git lock is already held/iu,
  /unable to create [^\r\n]*\.lock['"]?: file exists/iu,
  /(?:cannot|unable to) lock ref[^\r\n]*file exists/iu,
  /working tree is locked/iu,
  /Another git process seems to be running/iu,
]

function extractErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code
  }
  if (error instanceof Error && error.name === 'AbortError') return 'cancelled'
  return 'unknown_error'
}

function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '')
}

/**
 * Classify a worktree operation failure into its strict handling policy:
 * - Config / ref / occupancy / disk space / cancellation / wait timeout -> non-destructive fail (NEVER destroy slot)
 * - Transient Git lock conflict -> bounded backoff retry (NEVER destroy slot)
 * - Unresolved file conflict / sensitive cleanup failure / unrecoverable sequencer / unknown owner -> quarantine (NEVER destroy slot)
 * - prewarm / bootstrap failure -> preserve slot directory (NEVER destroy slot)
 * - Explicitly verified unrecoverable Git index / worktree registration corruption -> rebuild after disk preflight (last resort)
 */
export function classifyWorktreeError(error: unknown): WorktreeErrorClassification {
  const code = extractErrorCode(error)
  const message = extractErrorMessage(error)

  if (code === 'AbortError' || code === 'ABORT_ERR' || (error instanceof Error && error.name === 'AbortError')) {
    return { category: 'non_destructive_fail', shouldDestroySlot: false, shouldQuarantine: false, retryable: false, code: 'cancelled' }
  }

  if (error instanceof ProjectConfigError || NON_DESTRUCTIVE_CODES.has(code)) {
    return { category: 'non_destructive_fail', shouldDestroySlot: false, shouldQuarantine: false, retryable: false, code }
  }

  if (error instanceof GitCommandError && error.outOfSpace) {
    return { category: 'non_destructive_fail', shouldDestroySlot: false, shouldQuarantine: false, retryable: false, code: 'disk_space' }
  }

  if (PRESERVE_SLOT_CODES.has(code)) {
    return { category: 'preserve_slot_fail', shouldDestroySlot: false, shouldQuarantine: false, retryable: false, code }
  }

  if (QUARANTINE_CODES.has(code)) {
    return { category: 'quarantine', shouldDestroySlot: false, shouldQuarantine: true, retryable: false, code }
  }

  if (code === 'worktree_corrupt') {
    return { category: 'corrupt_rebuild', shouldDestroySlot: true, shouldQuarantine: false, retryable: false, code }
  }

  // Corrupt Git index is marked transient by GitCommandError for historical reasons,
  // but structurally it belongs to corrupt_rebuild (subject to explicit verification).
  if (CORRUPT_PATTERNS.some(pattern => pattern.test(message))) {
    return { category: 'corrupt_rebuild', shouldDestroySlot: true, shouldQuarantine: false, retryable: false, code }
  }

  if (
    code === 'worktree_busy'
    || (error instanceof GitCommandError && error.transient)
    || TRANSIENT_LOCK_PATTERNS.some(pattern => pattern.test(message))
  ) {
    return { category: 'transient_lock_retry', shouldDestroySlot: false, shouldQuarantine: false, retryable: true, code }
  }

  if (error instanceof TicketError && code === 'worktree_damaged') {
    return { category: 'corrupt_rebuild', shouldDestroySlot: true, shouldQuarantine: false, retryable: false, code }
  }

  // Default fail-safe: preserve the healthy slot directory rather than blindly destroying it.
  return { category: 'preserve_slot_fail', shouldDestroySlot: false, shouldQuarantine: false, retryable: false, code }
}

async function optionalLstat(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}

export interface SlotCorruptionCheckResult {
  readonly corrupt: boolean
  readonly reason?: string
}

/**
 * Explicitly verify whether a pool slot has unrecoverable Git index or worktree
 * registration corruption before permitting controlled destruction and rebuild.
 * Healthy slots return `{ corrupt: false }` so transient/config/bootstrap errors
 * can never trigger accidental destruction of a large worktree.
 */
export async function verifySlotUnrecoverableCorruption(
  checkout: string,
  worktreePath: string,
  signal?: AbortSignal,
): Promise<SlotCorruptionCheckResult> {
  const dirEntry = await optionalLstat(worktreePath)
  if (!dirEntry) return { corrupt: true, reason: 'missing_worktree_directory' }
  if (!dirEntry.isDirectory()) return { corrupt: true, reason: 'worktree_not_directory' }

  const dotGit = join(worktreePath, '.git')
  const gitFile = await optionalLstat(dotGit)
  if (!gitFile || !gitFile.isFile()) return { corrupt: true, reason: 'missing_or_invalid_gitfile' }

  const revParse = await runGit(worktreePath, ['rev-parse', '--absolute-git-dir'], {
    env: { ...process.env, LC_ALL: 'C' },
    work: 'git',
    signal,
  })
  if (revParse.code !== 0) {
    if (/not a git repository|invalid gitfile|not a gitfile/iu.test(revParse.stderr)) {
      return { corrupt: true, reason: 'invalid_git_registration' }
    }
    return { corrupt: false }
  }
  const gitDir = revParse.stdout.trimEnd()
  const backlink = (await readOptionalText(join(gitDir, 'gitdir')))?.trim()
  if (!backlink) return { corrupt: true, reason: 'missing_gitdir_backlink' }
  const resolvedBacklink = await nativeRealpathAsync(resolve(gitDir, backlink)).catch(() => undefined)
  const resolvedDotGit = await nativeRealpathAsync(dotGit).catch(() => undefined)
  if (!resolvedBacklink || !resolvedDotGit || !sameResolvedPath(resolvedBacklink, resolvedDotGit)) {
    return { corrupt: true, reason: 'broken_gitdir_backlink' }
  }

  const [slotCommon, mainCommon] = await Promise.all([
    runGit(worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { work: 'git', signal })
      .then(r => (r.code === 0 ? nativeRealpathAsync(r.stdout.trimEnd()) : undefined))
      .catch(() => undefined),
    runGit(checkout, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { work: 'git', signal })
      .then(r => (r.code === 0 ? nativeRealpathAsync(r.stdout.trimEnd()) : undefined))
      .catch(() => undefined),
  ])
  if (!slotCommon || !mainCommon || !sameResolvedPath(slotCommon, mainCommon)) {
    return { corrupt: true, reason: 'common_dir_mismatch' }
  }

  // Probe the Git index directly with `ls-files` / `status` (non-mutating, --no-optional-locks).
  const indexProbe = await runGit(worktreePath, ['--no-optional-locks', 'ls-files', '--stage', '--', '.'], {
    env: { ...process.env, LC_ALL: 'C' },
    work: 'git',
    signal,
  })
  if (indexProbe.code !== 0 && /index file (?:corrupt|smaller)|bad index file|index uses .* extension/iu.test(indexProbe.stderr)) {
    return { corrupt: true, reason: 'corrupt_git_index' }
  }

  const headProbe = await runGit(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}'], {
    env: { ...process.env, LC_ALL: 'C' },
    work: 'git',
    signal,
  })
  if (headProbe.code !== 0 && /bad (?:object|revision)|not a valid object|corrupt/iu.test(headProbe.stderr)) {
    return { corrupt: true, reason: 'corrupt_head_object' }
  }

  return { corrupt: false }
}
