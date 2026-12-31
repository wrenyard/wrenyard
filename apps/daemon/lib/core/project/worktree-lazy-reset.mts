import { randomUUID } from 'node:crypto'
import { cp, lstat, mkdir, readdir, readlink, rename, rm, rmdir, symlink, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { nativeRealpathAsync, sameResolvedPath } from '../../config/worktree-roots.mts'
import { TicketError } from '../ticket/types.mts'
import { runGit } from '../vcs/git.mts'
import { checkGitLocks, gitOperationInProgressAsync, type IdleGitProbeOptions } from '../vcs/worktree-state.mts'
import { readOptionalText } from '../workspace/file-io.mts'
import { assertCheckoutPlan, type CheckoutPlan } from './checkout-plan.mts'
import { GitCommandError } from './git-failure.mts'
import type { ProjectManager } from './manager.mts'
import { checkoutPoolSlot, prewarmCaches, type CowProbe } from './worktree-cow.mts'
import { bootstrapWorktree, resolveProjectAsync } from './worktree-driver.mts'
import { classifyWorktreeError } from './worktree-errors.mts'

export type LazyResetConsumer = 'pipeline' | 'ticket'

export interface ManagedTempCleanupResult {
  readonly ok: boolean
  readonly removed: string[]
  readonly failed: Array<{ path: string; reason: string }>
}

export interface ControlledSequencerAbortOptions {
  /** Preserve `wrenyard/rebase-snapshot` belonging to a retained ticket. */
  preserveTicketSnapshot?: boolean
  /** Max retries for transient Git lock conflicts (default 3). */
  maxLockRetries?: number
  /** Base backoff in ms between transient lock retries (default 100). */
  lockRetryBackoffMs?: number
  idleProbe?: IdleGitProbeOptions
  signal?: AbortSignal
}

export interface LazyResetPoolSlotInput {
  project: string
  worktreeId: string
  worktreePath: string
  plan: CheckoutPlan
  consumer: LazyResetConsumer
  /** Preserve `wrenyard/rebase-snapshot` when true (never set when handing off to a new lease). */
  preserveTicketSnapshot?: boolean
  maxLockRetries?: number
  lockRetryBackoffMs?: number
  idleProbe?: IdleGitProbeOptions
  signal?: AbortSignal
}

export interface LazyResetPoolSlotResult {
  readonly branch: string
  readonly head: string
  readonly isolatedCollisions: string[]
  readonly isolatedUntracked: string[]
  readonly prewarmed: string[]
  readonly probe: CowProbe
}

const DEFAULT_MAX_LOCK_RETRIES = 3
const DEFAULT_LOCK_RETRY_BACKOFF_MS = 100

async function optionalLstat(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}

async function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  const result = await runGit(cwd, args, { env: { ...process.env, LC_ALL: 'C' }, work: 'git', signal })
  signal?.throwIfAborted()
  if (result.code !== 0) throw new GitCommandError(args[0] ?? 'git', result.stderr)
  return result.stdout.trimEnd()
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return
  await new Promise<void>((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('Aborted'))
    }
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function withTransientLockRetry<T>(
  action: () => Promise<T>,
  options: { maxRetries?: number; backoffMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_LOCK_RETRIES)
  const backoffMs = Math.max(0, options.backoffMs ?? DEFAULT_LOCK_RETRY_BACKOFF_MS)
  let attempt = 0
  while (true) {
    options.signal?.throwIfAborted()
    try {
      return await action()
    } catch (error) {
      const classified = classifyWorktreeError(error)
      if (classified.category !== 'transient_lock_retry' || attempt >= maxRetries) {
        throw error
      }
      attempt += 1
      await sleep(backoffMs * attempt, options.signal)
    }
  }
}

function splitSegments(relPath: string): string[] {
  return relPath.replace(/\\/gu, '/').split('/').filter(Boolean)
}

function hasForbiddenGitSegment(relPath: string): boolean {
  return splitSegments(relPath).some(segment => segment.toLowerCase() === '.git')
}

function normalizeRelativeInside(root: string, rawPath: string): string | null {
  if (!rawPath || rawPath.includes('\0')) return null
  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath)
  const rel = relative(root, candidate)
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
  if (hasForbiddenGitSegment(rel)) return null
  return rel
}

/**
 * Unlink a symlink or Windows directory junction without ever following it or
 * modifying the target directory.
 */
export async function unlinkLinkWithoutFollowing(linkPath: string): Promise<void> {
  const info = await optionalLstat(linkPath)
  if (!info) return
  if (!info.isSymbolicLink()) {
    throw new TicketError('invalid_worktree_path', 'Expected a symbolic link or junction.')
  }
  try {
    await unlink(linkPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return
    // On Windows, a directory junction can require rmdir instead of unlink.
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EISDIR')) {
      await rmdir(linkPath)
      return
    }
    throw error
  }
}

/**
 * Recursively remove a directory strictly without following any symlink or
 * junction inside it. Any nested link is unlinked itself while its target stays untouched.
 */
async function removeTreeNoFollow(targetPath: string): Promise<void> {
  const info = await optionalLstat(targetPath)
  if (!info) return
  if (info.isSymbolicLink()) {
    await unlinkLinkWithoutFollowing(targetPath)
    return
  }
  if (!info.isDirectory()) {
    await unlink(targetPath)
    return
  }
  const entries = await readdir(targetPath, { withFileTypes: true })
  for (const entry of entries) {
    const child = join(targetPath, entry.name)
    if (entry.isSymbolicLink()) {
      await unlinkLinkWithoutFollowing(child)
    } else if (entry.isDirectory()) {
      await removeTreeNoFollow(child)
    } else {
      await unlink(child)
    }
  }
  await rmdir(targetPath)
}

/**
 * Deterministically delete sensitive temporary paths inside a worktree without
 * ever following symlinks or junctions into the main checkout or outside the
 * worktree boundary. Used on both normal lease release and crash recovery.
 */
export async function cleanupManagedTempPaths(
  worktreePath: string,
  paths: readonly string[] | undefined,
): Promise<ManagedTempCleanupResult> {
  if (!paths?.length) return { ok: true, removed: [], failed: [] }

  const canonicalRoot = await nativeRealpathAsync(worktreePath).catch(() => undefined)
  if (!canonicalRoot) {
    return {
      ok: false,
      removed: [],
      failed: paths.map(path => ({ path, reason: 'worktree_root_missing' })),
    }
  }

  const removed: string[] = []
  const failed: Array<{ path: string; reason: string }> = []

  for (const rawPath of paths) {
    const rel = normalizeRelativeInside(canonicalRoot, rawPath)
    if (!rel) {
      failed.push({ path: rawPath, reason: 'unsafe_or_escaping_path' })
      continue
    }

    const parts = rel.split(sep).filter(Boolean)
    let current = canonicalRoot
    let traversalUnsafe = false
    let missing = false

    // Walk every ancestor component via lstat to ensure no intermediate symlink/junction.
    for (let i = 0; i < parts.length - 1; i += 1) {
      current = join(current, parts[i]!)
      const info = await optionalLstat(current)
      if (!info) {
        missing = true
        break
      }
      if (info.isSymbolicLink() || !info.isDirectory()) {
        traversalUnsafe = true
        break
      }
    }

    if (traversalUnsafe) {
      failed.push({ path: rawPath, reason: 'symlink_parent_traversal' })
      continue
    }
    if (missing) {
      removed.push(rawPath)
      continue
    }

    const leafPath = join(current, parts[parts.length - 1]!)
    try {
      const leaf = await optionalLstat(leafPath)
      if (!leaf) {
        removed.push(rawPath)
        continue
      }
      if (leaf.isSymbolicLink()) {
        await unlinkLinkWithoutFollowing(leafPath)
      } else if (leaf.isDirectory()) {
        await removeTreeNoFollow(leafPath)
      } else {
        await unlink(leafPath)
      }
      // Verify deterministic removal.
      if (await optionalLstat(leafPath)) {
        failed.push({ path: rawPath, reason: 'still_present_after_delete' })
      } else {
        removed.push(rawPath)
      }
    } catch (error) {
      failed.push({
        path: rawPath,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return { ok: failed.length === 0, removed, failed }
}

/**
 * Controlled abort of any genuine in-progress Git sequencer (`rebase-merge`,
 * `rebase-apply` including `git am`, `MERGE_HEAD`, `CHERRY_PICK_HEAD`,
 * `REVERT_HEAD`, `sequencer`). Never unconditionally deletes `.lock` files and
 * never discards a `wrenyard/rebase-snapshot` belonging to a retained ticket.
 */
export async function abortControlledSequencer(
  worktreePath: string,
  options: ControlledSequencerAbortOptions = {},
): Promise<{ aborted: string[] }> {
  const aborted: string[] = []

  await withTransientLockRetry(async () => {
    const gitDir = await git(worktreePath, ['rev-parse', '--absolute-git-dir'], options.signal)
    // Never unconditionally delete `.lock` files; checkGitLocks verifies age + idle Git + inode stability.
    await checkGitLocks(gitDir, true, options.idleProbe)

    const has = (name: string) => optionalLstat(join(gitDir, name))

    if (await has('rebase-merge')) {
      await git(worktreePath, ['rebase', '--abort'], options.signal)
      aborted.push('rebase-merge')
    } else if (await has('rebase-apply')) {
      // Distinguish `git am` (`rebase-apply/applying`) from `git rebase --apply`.
      const isAm = Boolean(await has(join('rebase-apply', 'applying')))
      if (isAm) {
        await git(worktreePath, ['am', '--abort'], options.signal)
        aborted.push('am')
      } else {
        await git(worktreePath, ['rebase', '--abort'], options.signal)
        aborted.push('rebase-apply')
      }
    }

    if (await has('MERGE_HEAD')) {
      await git(worktreePath, ['merge', '--abort'], options.signal)
      aborted.push('merge')
    }

    if (await has('CHERRY_PICK_HEAD')) {
      await git(worktreePath, ['cherry-pick', '--abort'], options.signal)
      aborted.push('cherry-pick')
    }

    if (await has('REVERT_HEAD')) {
      await git(worktreePath, ['revert', '--abort'], options.signal)
      aborted.push('revert')
    }

    if (await has('sequencer')) {
      const todoText = (await readOptionalText(join(gitDir, 'sequencer', 'todo'))) ?? ''
      const firstLine = todoText.split(/\r?\n/u).find(line => line.trim() && !line.trim().startsWith('#')) ?? ''
      const command = /^\s*revert\b/iu.test(firstLine) ? 'revert' : 'cherry-pick'
      await git(worktreePath, [command, '--abort'], options.signal)
      aborted.push(`sequencer:${command}`)
    }

    if (!options.preserveTicketSnapshot) {
      await rm(join(gitDir, 'wrenyard'), { recursive: true, force: true })
    }
  }, {
    maxRetries: options.maxLockRetries,
    backoffMs: options.lockRetryBackoffMs,
    signal: options.signal,
  })

  // Re-probe after abort; if a sequencer still lingers, quarantine rather than destroying the slot.
  if (await gitOperationInProgressAsync(worktreePath)) {
    throw new TicketError(
      'worktree_sequencer_unrecoverable',
      'A Git sequencer remained active in the pool slot after controlled abort.',
    )
  }

  return { aborted }
}

/**
 * Move one path (file, symlink, or directory) from the worktree into a managed
 * isolation directory outside the worktree without following symlinks and
 * without running `git clean -x`.
 */
async function movePathToIsolation(
  worktreeRoot: string,
  relPath: string,
  isolationRoot: string,
): Promise<boolean> {
  const safeRel = normalizeRelativeInside(worktreeRoot, relPath)
  if (!safeRel) return false
  const source = join(worktreeRoot, safeRel)
  const info = await optionalLstat(source)
  if (!info) return false

  const target = join(isolationRoot, safeRel)
  await mkdir(dirname(target), { recursive: true })
  try {
    await rename(source, target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    // Cross-device fallback: copy without following symlinks, then remove without following.
    if (info.isSymbolicLink()) {
      await symlink(await readlink(source), target)
      await unlinkLinkWithoutFollowing(source)
    } else if (info.isDirectory()) {
      await cp(source, target, { recursive: true, force: true, verbatimSymlinks: true })
      await removeTreeNoFollow(source)
    } else {
      await cp(source, target, { force: true })
      await unlink(source)
    }
  }
  // Clean up any now-empty parent directories inside the worktree.
  for (let dir = dirname(safeRel); dir && dir !== '.' && !dir.startsWith('..'); dir = dirname(dir)) {
    try {
      await rmdir(join(worktreeRoot, dir))
    } catch {
      break
    }
  }
  return true
}

/**
 * Detect paths tracked in `targetSha` that collide with existing untracked or
 * ignored files/directories in the worktree (including file/directory prefix
 * collisions), and move ONLY those colliding paths to an isolation directory.
 */
async function isolateTargetTrackedCollisions(
  worktreePath: string,
  targetSha: string,
  isolationRoot: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const canonicalRoot = await nativeRealpathAsync(worktreePath)
  // List all tracked paths in target commit and all currently tracked paths in HEAD.
  const [targetTreeOut, currentTrackedOut] = await Promise.all([
    git(worktreePath, ['ls-tree', '-r', '--name-only', '-z', targetSha], signal),
    git(worktreePath, ['ls-files', '-z'], signal),
  ])
  const currentTracked = new Set(currentTrackedOut.split('\0').filter(Boolean))
  const newTargetPaths = targetTreeOut.split('\0').filter(path => path && !currentTracked.has(path))
  if (!newTargetPaths.length) return []

  // Also check if any untracked/ignored file blocks a directory prefix needed by a new tracked path,
  // or if an untracked/ignored directory blocks a new tracked file.
  const isolated: string[] = []
  const alreadyChecked = new Set<string>()

  for (const targetRel of newTargetPaths) {
    const parts = splitSegments(targetRel)
    let prefix = ''
    let collided = false
    for (let i = 0; i < parts.length; i += 1) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i]!
      if (alreadyChecked.has(prefix)) continue
      const candidate = join(canonicalRoot, prefix)
      const info = await optionalLstat(candidate)
      if (!info) break
      const isLeaf = i === parts.length - 1
      // An existing file/symlink at a parent directory component blocks creating children.
      if (!isLeaf && !info.isDirectory()) {
        if (!currentTracked.has(prefix)) {
          alreadyChecked.add(prefix)
          if (await movePathToIsolation(canonicalRoot, prefix, isolationRoot)) {
            isolated.push(prefix)
          }
          collided = true
        }
        break
      }
      // At the leaf itself, any untracked/ignored entry collides with the newly tracked target path.
      if (isLeaf && !currentTracked.has(prefix)) {
        alreadyChecked.add(prefix)
        if (await movePathToIsolation(canonicalRoot, prefix, isolationRoot)) {
          isolated.push(prefix)
        }
        collided = true
      }
    }
    if (collided) continue
  }

  return isolated
}

/**
 * Isolate lingering non-ignored untracked files before handing a reused pool
 * slot to a new Task Worker. Never touches `.gitignore`-covered caches and
 * never executes `git clean -x`.
 */
export async function isolateNonIgnoredUntrackedFiles(
  worktreePath: string,
  isolationRoot: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const canonicalRoot = await nativeRealpathAsync(worktreePath)
  const out = await git(
    worktreePath,
    ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '-unormal', '--ignore-submodules=none'],
    signal,
  )
  const untracked = out
    .split('\0')
    .filter(Boolean)
    .flatMap(record => (record.startsWith('?? ') ? [record.slice(3).replace(/\/$/u, '')] : []))

  if (!untracked.length) return []

  const isolated: string[] = []
  for (const relPath of untracked) {
    if (await movePathToIsolation(canonicalRoot, relPath, isolationRoot)) {
      isolated.push(relPath)
    }
  }
  return isolated
}

/**
 * Verify that a worktree prepared for a Pipeline consumer satisfies all tracked
 * source, HEAD, index, sequencer, and submodule invariants while explicitly
 * allowing non-conflicting normal untracked files.
 */
export async function assertPipelineCheckoutReady(
  worktreePath: string,
  plan: CheckoutPlan,
  signal?: AbortSignal,
): Promise<{ branch: string; head: string }> {
  assertCheckoutPlan(plan)
  const expectedSha = plan.kind === 'generated' ? plan.baseSha : plan.expectedHead

  if (await gitOperationInProgressAsync(worktreePath)) {
    throw new TicketError('worktree_sequencer_unrecoverable', 'Pipeline worktree has an active Git sequencer.')
  }

  const [branch, head, unmerged, trackedStatus, submodules] = await Promise.all([
    git(worktreePath, ['branch', '--show-current'], signal),
    git(worktreePath, ['rev-parse', 'HEAD'], signal),
    git(worktreePath, ['diff', '--name-only', '--diff-filter=U', '-z'], signal),
    // `-uno` checks tracked/staged/index modifications and submodule dirtiness while allowing untracked files.
    git(worktreePath, ['--no-optional-locks', 'status', '--porcelain', '-uno', '--ignore-submodules=none'], signal),
    git(worktreePath, ['submodule', 'status', '--recursive'], signal),
  ])

  if (branch !== plan.branch || head !== expectedSha) {
    throw new TicketError(
      'worktree_mismatch',
      `Pipeline worktree HEAD (${branch || 'detached'}@${head.slice(0, 7)}) does not match checkout plan (${plan.branch}@${expectedSha.slice(0, 7)}).`,
    )
  }

  if (unmerged.split('\0').some(Boolean)) {
    throw new TicketError('worktree_conflict_quarantined', 'Pipeline worktree has unresolved index conflicts.')
  }

  if (trackedStatus.trim()) {
    throw new TicketError('worktree_mismatch', 'Pipeline worktree has modified tracked files or dirty index.')
  }

  if (submodules.split('\n').some(line => /^[-+U]/u.test(line))) {
    throw new TicketError('submodule_init_failed', 'Pipeline worktree submodules do not match HEAD.')
  }

  return { branch, head }
}

async function assertTicketCheckoutClean(
  worktreePath: string,
  plan: CheckoutPlan,
  signal?: AbortSignal,
): Promise<{ branch: string; head: string }> {
  assertCheckoutPlan(plan)
  const expectedSha = plan.kind === 'generated' ? plan.baseSha : plan.expectedHead

  if (await gitOperationInProgressAsync(worktreePath)) {
    throw new TicketError('worktree_sequencer_unrecoverable', 'Task Worker worktree has an active Git sequencer.')
  }

  const [branch, head, status, submodules] = await Promise.all([
    git(worktreePath, ['branch', '--show-current'], signal),
    git(worktreePath, ['rev-parse', 'HEAD'], signal),
    git(worktreePath, ['--no-optional-locks', 'status', '--porcelain', '-unormal', '--ignore-submodules=none'], signal),
    git(worktreePath, ['submodule', 'status', '--recursive'], signal),
  ])

  if (branch !== plan.branch || head !== expectedSha) {
    throw new TicketError(
      'worktree_mismatch',
      `Task Worker worktree HEAD (${branch || 'detached'}@${head.slice(0, 7)}) does not match checkout plan.`,
    )
  }

  if (status.trim()) {
    throw new TicketError('worktree_conflict_quarantined', 'Task Worker worktree is not strictly clean after isolation.')
  }

  if (submodules.split('\n').some(line => /^[-+U]/u.test(line))) {
    throw new TicketError('submodule_init_failed', 'Task Worker worktree submodules do not match HEAD.')
  }

  return { branch, head }
}

async function synchronizeSubmodulesForConsumer(
  manager: ProjectManager,
  worktreePath: string,
  consumer: LazyResetConsumer,
  signal?: AbortSignal,
): Promise<void> {
  const hasGitmodules = await runGit(worktreePath, ['cat-file', '-e', 'HEAD:.gitmodules'], { signal })
  if (hasGitmodules.code !== 0) return
  if (consumer === 'ticket') {
    await manager.updateWorktreeSubmodules(worktreePath, true)
    return
  }
  // For Pipeline consumer: align submodule commits without stripping non-conflicting untracked files.
  try {
    await git(worktreePath, ['submodule', 'sync', '--recursive'], signal)
    await git(worktreePath, ['submodule', 'update', '--init', '--recursive', '--force'], signal)
  } catch {
    throw new TicketError('submodule_init_failed', 'Could not synchronize worktree submodules.')
  }
}

/**
 * Consumer-aware Lazy Reset for a reused pool slot:
 * 1. Controlled Git sequencer abort (never unconditionally deletes `.lock`, never
 *    discards retained ticket rebase snapshots).
 * 2. Isolates only untracked/ignored paths that collide with newly tracked paths
 *    in the target commit, then performs a single `checkout --force` (no redundant
 *    `reset --hard`, NEVER `git clean -x`).
 * 3. Aligns submodules.
 * 4. Consumer-specific cleanliness:
 *    - `pipeline`: preserves non-conflicting normal untracked files and verifies via
 *      `assertPipelineCheckoutReady()`.
 *    - `ticket`: isolates lingering non-ignored untracked files outside the worktree
 *      so `dirty()` / `inspectHandoff()` remain strictly clean while preserving ignored caches.
 * 5. Runs incremental `prewarmCaches` (verifying required target directories) and
 *    hardened `bootstrapWorktree` (verifying existing copies/links against main checkout).
 */
export async function lazyResetPoolSlot(
  manager: ProjectManager,
  input: LazyResetPoolSlotInput,
): Promise<LazyResetPoolSlotResult> {
  assertCheckoutPlan(input.plan)
  const targetSha = input.plan.kind === 'generated' ? input.plan.baseSha : input.plan.expectedHead
  const { checkout, bootstrap, prewarm } = await resolveProjectAsync(manager.workspaceRoot, input.project)

  await abortControlledSequencer(input.worktreePath, {
    preserveTicketSnapshot: input.preserveTicketSnapshot,
    maxLockRetries: input.maxLockRetries,
    lockRetryBackoffMs: input.lockRetryBackoffMs,
    idleProbe: input.idleProbe,
    signal: input.signal,
  })

  const isolationBase = join(manager.stateRoot, 'worktrees', 'isolated', input.worktreeId, `${Date.now()}-${randomUUID().slice(0, 8)}`)
  const isolatedCollisions = await isolateTargetTrackedCollisions(
    input.worktreePath,
    targetSha,
    join(isolationBase, 'collisions'),
    input.signal,
  )

  // Single `checkout --force` performance contract (no redundant `reset --hard` before it).
  const probe = await withTransientLockRetry(
    () => checkoutPoolSlot(manager.cow, input.worktreePath, input.plan.branch, targetSha),
    {
      maxRetries: input.maxLockRetries,
      backoffMs: input.lockRetryBackoffMs,
      signal: input.signal,
    },
  )

  await synchronizeSubmodulesForConsumer(manager, input.worktreePath, input.consumer, input.signal)

  let isolatedUntracked: string[] = []
  let verified: { branch: string; head: string }

  if (input.consumer === 'ticket') {
    isolatedUntracked = await isolateNonIgnoredUntrackedFiles(
      input.worktreePath,
      join(isolationBase, 'untracked'),
      input.signal,
    )
    verified = await assertTicketCheckoutClean(input.worktreePath, input.plan, input.signal)
  } else {
    verified = await assertPipelineCheckoutReady(input.worktreePath, input.plan, input.signal)
  }

  const prewarmed = await prewarmCaches(manager.cow, probe, {
    checkout,
    worktreePath: input.worktreePath,
    prewarm,
    reused: true,
    fingerprintPath: manager.worktreePrewarmFingerprintPath(input.worktreeId),
  })

  await bootstrapWorktree(checkout, input.worktreePath, bootstrap, {
    manifestPath: manager.worktreeBootstrapManifestPath(input.worktreeId),
  })

  return {
    branch: verified.branch,
    head: verified.head,
    isolatedCollisions,
    isolatedUntracked,
    prewarmed,
    probe,
  }
}

/**
 * Verify that `worktreePath` is still pointing to the same canonical Git
 * repository as `checkout`.
 */
export async function verifyWorktreeRepoIdentity(
  checkout: string,
  worktreePath: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const [mainCommon, wtCommon] = await Promise.all([
      git(checkout, ['rev-parse', '--path-format=absolute', '--git-common-dir'], signal).then(nativeRealpathAsync),
      git(worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir'], signal).then(nativeRealpathAsync),
    ])
    return sameResolvedPath(mainCommon, wtCommon)
  } catch {
    return false
  }
}
