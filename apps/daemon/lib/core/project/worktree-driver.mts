import { randomUUID } from 'node:crypto'
import type { SpawnOptions } from 'node:child_process'
import { once } from 'node:events'
import { cp, lstat, mkdir, readFile, readdir, readlink, rename, rm, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { nativeRealpathAsync, sameResolvedPath } from '../../config/worktree-roots.mts'
import type { LastRebaseConflict, RuntimeTodoRecord } from '../router/types.mts'
import type { WorktreeDiskPreflight } from '../router/worktree-disk-preflight.mts'
import { hostname } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { resolveWrenyardStateRoot } from '@wrenyard/paths'
import { ProjectManager, type PoolOccupant } from './manager.mts'
import { BranchBusyError, branchOccupancyRegistry, type BranchOccupancyRegistry } from './branch-occupancy.mts'
import { isPoolParkingBranch, parseWorktreeMetadataRecord, poolParkingBranch } from './checkout-plan.mts'
import { WORKTREE_METADATA_DIR } from '../storage/legacy-state.mts'
import { discoverProjects, discoverProjectsAsync, resolveHostPath, type FmprojConfig, type ProjectNode } from './loader.mts'
import { prewarmCaches, probeCow } from './worktree-cow.mts'
import { classifyWorktreeError, verifySlotUnrecoverableCorruption } from './worktree-errors.mts'
import { abortControlledSequencer, lazyResetPoolSlot, unlinkLinkWithoutFollowing } from './worktree-lazy-reset.mts'
import { TicketError } from '../ticket/types.mts'
import { runGit } from '../vcs/git.mts'
import { withCheckoutWorkersLimit } from '../vcs/git-args.mts'
import { FileMutationQueue, readOptionalText } from '../workspace/file-io.mts'
import { checkGitLocks, gitOperationInProgressAsync, requireIdleGit } from '../vcs/worktree-state.mts'
import { persistAsync } from '../ticket/persistence.mts'
import { GitCommandError } from './git-failure.mts'
import { localBranchAsync, requireLocalBranchAsync } from './local-branch.mts'
import { commitHygiene, describeCommitHygiene, privatePathToken, type CommitMessageRules } from './commit-hygiene.mts'
import { posixGateShell } from '../../adapters/shell/shell.mts'
import { boundWindowsOutputDrain, childHasExited, spawnShellProcess, spawnWindowsGated } from '../../adapters/shell/process.mts'
import { releaseProcessGate } from '@wrenyard/execution'

function git(cwd: string, ...args: string[]): Promise<string> {
  return gitWithOptions(cwd, args)
}

async function gitWithOptions(cwd: string, args: string[], options: { index?: string; input?: string } = {}): Promise<string> {
  const env = { ...process.env, LC_ALL: 'C', ...(options.index && { GIT_INDEX_FILE: options.index }) }
  const { code, stdout, stderr } = await runGit(cwd, args, { env, work: 'git', input: options.input })
  if (code !== 0) throw new GitCommandError(args[0], stderr)
  return stdout.trimEnd()
}

export function resolveProject(ws: string, project: string) {
  return projectCheckout(discoverProjects(ws), project)
}

export async function resolveProjectAsync(ws: string, project: string) {
  return projectCheckout(await discoverProjectsAsync(ws), project)
}

function projectCheckout(projects: Map<string, ProjectNode>, project: string) {
  const node = projects.get(project)
  if (!node) throw new TicketError('unknown_project', `Unknown project '${project}'.`)
  const checkout = resolveHostPath(node.config.hosts, hostname())
  if (!checkout) throw new TicketError('missing_checkout', `No checkout configured for '${project}' on this host.`)
  return { checkout: resolve(checkout), defaultBranch: node.config.git?.default_branch ?? 'main', bootstrap: node.config.worktree?.bootstrap, prewarm: node.config.worktree?.prewarm }
}

function assertInside(root: string, path: string): void {
  const name = relative(root, path)
  if (isAbsolute(name) || name === '..' || name.startsWith(`..${sep}`)) {
    throw new TicketError('invalid_bootstrap_path', 'Worktree bootstrap path escapes its root.')
  }
}

function assertSafeBootstrapEntry(name: string): string {
  const trimmed = name.trim()
  if (!trimmed || trimmed.includes('\0')) {
    throw new TicketError('invalid_bootstrap_path', 'Worktree bootstrap path must be non-empty.')
  }
  const normalized = trimmed.replace(/\\/gu, '/')
  if (isAbsolute(trimmed) || /^[A-Za-z]:/u.test(normalized) || normalized.startsWith('/')) {
    throw new TicketError('invalid_bootstrap_path', 'Worktree bootstrap path must be relative.')
  }
  const segments = normalized.split('/').filter(segment => segment && segment !== '.')
  if (!segments.length || segments.includes('..') || segments.some(segment => segment.toLowerCase() === '.git')) {
    throw new TicketError('invalid_bootstrap_path', 'Worktree bootstrap path escapes its root or targets .git.')
  }
  return segments.join('/')
}

interface BootstrapManifest {
  version: 1
  copy: string[]
  symlink: string[]
}

async function readBootstrapManifest(manifestPath: string | undefined): Promise<BootstrapManifest | undefined> {
  if (!manifestPath) return undefined
  try {
    const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as Partial<BootstrapManifest>
    if (parsed && parsed.version === 1 && Array.isArray(parsed.copy) && Array.isArray(parsed.symlink)) {
      return {
        version: 1,
        copy: parsed.copy.filter((item): item is string => typeof item === 'string'),
        symlink: parsed.symlink.filter((item): item is string => typeof item === 'string'),
      }
    }
  } catch {
    // Missing or unreadable manifest: rebuild from current config.
  }
  return undefined
}

async function writeBootstrapManifest(manifestPath: string | undefined, manifest: BootstrapManifest): Promise<void> {
  if (!manifestPath) return
  await mkdir(dirname(manifestPath), { recursive: true })
  const tempPath = `${manifestPath}.${randomUUID()}.tmp`
  try {
    await writeFile(tempPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    await rename(tempPath, manifestPath)
  } finally {
    await rm(tempPath, { force: true }).catch(() => {})
  }
}

async function copiedEntryMatchesSource(source: string, destination: string): Promise<boolean> {
  const [srcInfo, dstInfo] = await Promise.all([diskEntry(source), diskEntry(destination)])
  if (!srcInfo || !dstInfo) return false
  if (dstInfo.isSymbolicLink()) return false
  if (srcInfo.isFile()) {
    if (!dstInfo.isFile()) return false
    if (srcInfo.size !== dstInfo.size) return false
    const [srcBuf, dstBuf] = await Promise.all([readFile(source), readFile(destination)])
    return srcBuf.equals(dstBuf)
  }
  if (srcInfo.isDirectory()) {
    if (!dstInfo.isDirectory()) return false
    const [srcEntries, dstEntries] = await Promise.all([
      readdir(source, { withFileTypes: true }),
      readdir(destination, { withFileTypes: true }),
    ])
    const dstNames = new Set(dstEntries.map(entry => entry.name))
    for (const entry of srcEntries) {
      if (!dstNames.has(entry.name)) return false
      if (!await copiedEntryMatchesSource(join(source, entry.name), join(destination, entry.name))) return false
    }
    return true
  }
  return false
}

// Check existing ancestors even when the requested leaf does not exist yet.
async function checkedPath(root: string, path: string): Promise<string> {
  assertInside(root, path)
  if (path === root) return root
  const parent = await checkedPath(root, dirname(path))
  const entry = join(parent, basename(path))
  if (!(await diskEntry(entry))?.isSymbolicLink()) return entry
  try {
    const target = await nativeRealpathAsync(entry)
    assertInside(root, target)
    return target
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return checkedPath(root, resolve(parent, await readlink(entry)))
  }
}

async function bootstrapSymlink(source: string, destination: string, directory: boolean): Promise<void> {
  if (process.platform !== 'win32') return symlink(source, destination)
  if (directory) return symlink(source, destination, 'junction')
  try {
    await symlink(source, destination)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    throw new TicketError('bootstrap_failed', 'Creating a file symlink on Windows requires Developer Mode or symbolic link privileges.')
  }
}

/**
 * Safely unlink a previously managed bootstrap symlink inside `destinationRoot`.
 * Validates every ancestor component via `lstat` so missing ancestors are skipped
 * and symlink or non-directory ancestors are never traversed outside the worktree.
 */
async function unlinkOldBootstrapSymlink(destinationRoot: string, rawRel: string): Promise<void> {
  const safeRel = assertSafeBootstrapEntry(rawRel)
  const target = resolve(destinationRoot, safeRel)
  assertInside(destinationRoot, target)

  const segments = safeRel.split('/')
  let current = destinationRoot
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = join(current, segments[i]!)
    const ancestor = await diskEntry(current)
    if (!ancestor) return
    if (ancestor.isSymbolicLink() || !ancestor.isDirectory()) return
  }

  const leafPath = join(current, segments[segments.length - 1]!)
  assertInside(destinationRoot, leafPath)
  const existing = await diskEntry(leafPath)
  if (existing?.isSymbolicLink()) {
    // Never follow link or delete main checkout source directory.
    await unlinkLinkWithoutFollowing(leafPath)
  }
}

export async function bootstrapWorktree(
  checkout: string,
  path: string,
  bootstrap: NonNullable<FmprojConfig['worktree']>['bootstrap'],
  options?: { manifestPath?: string },
): Promise<void> {
  const previousManifest = await readBootstrapManifest(options?.manifestPath)
  if (!bootstrap) {
    if (previousManifest?.symlink.length) {
      const destinationRoot = await nativeRealpathAsync(path)
      for (const oldLink of previousManifest.symlink) {
        await unlinkOldBootstrapSymlink(destinationRoot, oldLink)
      }
      await writeBootstrapManifest(options?.manifestPath, { version: 1, copy: [], symlink: [] })
    }
    return
  }
  try {
    const sourceRoot = await nativeRealpathAsync(checkout)
    const destinationRoot = await nativeRealpathAsync(path)
    const nextManifest: BootstrapManifest = { version: 1, copy: [], symlink: [] }

    // Unbind any previously managed symlink removed from the current bootstrap config
    // without touching the main checkout source directory.
    const nextSymlinks = new Set((bootstrap.symlink ?? []).map(assertSafeBootstrapEntry))
    if (previousManifest) {
      for (const oldLink of previousManifest.symlink) {
        const safeRel = assertSafeBootstrapEntry(oldLink)
        if (nextSymlinks.has(safeRel)) continue
        await unlinkOldBootstrapSymlink(destinationRoot, safeRel)
      }
    }

    for (const hook of ['copy', 'symlink'] as const) {
      for (const rawName of bootstrap[hook] ?? []) {
        const safeRel = assertSafeBootstrapEntry(rawName)
        const source = await checkedPath(sourceRoot, resolve(sourceRoot, safeRel))
        const destination = resolve(destinationRoot, safeRel)
        if (destination === destinationRoot) continue
        assertInside(destinationRoot, destination)
        await checkedPath(destinationRoot, dirname(destination))
        const entry = await diskEntry(source)
        if (!entry) continue

        const existing = await diskEntry(destination)
        if (hook === 'symlink') {
          if (existing) {
            if (existing.isSymbolicLink()) {
              const linkTarget = await readlink(destination)
              const resolvedLink = resolve(dirname(destination), linkTarget)
              const resolvedReal = await nativeRealpathAsync(resolvedLink).catch(() => undefined)
              const sourceReal = await nativeRealpathAsync(source).catch(() => source)
              if (resolvedReal && sameResolvedPath(resolvedReal, sourceReal)) {
                nextManifest.symlink.push(safeRel)
                continue
              }
              // Stale or dangling symlink/junction: unlink ONLY the link itself, never the target!
              await unlinkLinkWithoutFollowing(destination)
            } else {
              throw new TicketError('bootstrap_failed', `Bootstrap symlink destination '${safeRel}' already exists and is not a symlink.`)
            }
          }
          await mkdir(dirname(destination), { recursive: true })
          await bootstrapSymlink(source, destination, entry.isDirectory())
          nextManifest.symlink.push(safeRel)
        } else {
          if (existing) {
            if (existing.isSymbolicLink()) {
              await unlinkLinkWithoutFollowing(destination)
            } else if (await copiedEntryMatchesSource(source, destination)) {
              nextManifest.copy.push(safeRel)
              continue
            } else {
              // Refresh stale copy from current main checkout.
              if (existing.isDirectory()) await rm(destination, { recursive: true, force: true })
              else await unlink(destination)
            }
          }
          await mkdir(dirname(destination), { recursive: true })
          await cp(source, destination, {
            recursive: true,
            force: false,
            async filter(item) {
              if ((await lstat(item)).isSymbolicLink()) {
                await checkedPath(sourceRoot, resolve(dirname(item), await readlink(item)))
              }
              return true
            },
          })
          nextManifest.copy.push(safeRel)
        }
      }
    }
    await writeBootstrapManifest(options?.manifestPath, nextManifest)
  } catch (error) {
    if (error instanceof TicketError) throw error
    throw new TicketError('bootstrap_failed', 'Could not bootstrap the new worktree.')
  }
}

/** Independent per-project gate serializing worktree preparation without blocking the project delivery lock. */
const projectPrepareQueue = new FileMutationQueue()

export async function prepareWorktree(
  manager: ProjectManager,
  project: string,
  id: string,
  branch: string,
  reuse: boolean,
  recover = false,
  occupant?: PoolOccupant,
  targetBranch?: string,
  options?: { diskPreflight?: WorktreeDiskPreflight; minFreeDiskMb?: number },
) {
  manager.assertWorktreeSupported(project)
  return projectPrepareQueue.run(`${manager.workspaceRoot}\0${project}`, () =>
    prepareWorktreeSerial(manager, project, id, branch, reuse, recover, occupant, targetBranch, options))
}

async function prepareWorktreeSerial(
  manager: ProjectManager,
  project: string,
  id: string,
  branch: string,
  reuse: boolean,
  recover = false,
  occupant?: PoolOccupant,
  targetBranch?: string,
  options?: { diskPreflight?: WorktreeDiskPreflight; minFreeDiskMb?: number },
) {
  const { checkout, defaultBranch, bootstrap, prewarm } = await resolveProjectAsync(manager.workspaceRoot, project)
  const startRef = async () => targetBranch ? (await requireLocalBranchAsync(checkout, targetBranch)).head : `refs/heads/${defaultBranch}`
  // A retained checkout can stay in a different managed root after a configuration change.
  const existing = reuse && (await Promise.all((await manager.managedWorktreePaths(id)).map(diskEntry))).some(Boolean)
  const slot = occupant && await manager.readPoolSlotAsync(id)
  if (slot && occupant && (slot.project !== project || slot.occupied_by?.ticket !== occupant.ticket ||
      slot.occupied_by.todo_id !== occupant.todo_id || slot.occupied_by.branch !== branch)) {
    throw new TicketError('worktree_mismatch', 'The pool slot belongs to a different dispatch.')
  }
  let syncFailure: unknown
  let rebuildDiskRelease: (() => void) | undefined
  if (slot?.created_at && occupant && !existing) {
    let prepared: { path: string; branch: string; base_sha: string; created: false } | undefined
    try {
      await manager.assertWorktreeGitRoot(project)
      const initialPath = (await manager.resolvePoolCheckout(slot)).path
      await abortControlledSequencer(initialPath, { preserveTicketSnapshot: false })
      const registration = await manager.withWorktreeLock(project, undefined, async () => {
        const { path } = await manager.resolvePoolCheckout(slot)
        const baseRef = targetBranch ?? defaultBranch
        const base_sha = await git(path, 'rev-parse', '--verify', await startRef())
        await git(path, 'update-ref', `refs/heads/${branch}`, base_sha)
        return { path, baseRef, base_sha }
      })
      await lazyResetPoolSlot(manager, {
        project,
        worktreeId: id,
        worktreePath: registration.path,
        plan: { kind: 'generated', branch, baseRef: registration.baseRef, baseSha: registration.base_sha },
        consumer: 'ticket',
        preserveTicketSnapshot: false,
      })
      prepared = { path: registration.path, branch, base_sha: registration.base_sha, created: false }
    } catch (error) {
      const classified = classifyWorktreeError(error)
      if (!classified.shouldDestroySlot) {
        if (classified.shouldQuarantine) {
          const latestSlot = await manager.readPoolSlotAsync(id)
          if (latestSlot && latestSlot.occupied_by?.todo_id === occupant.todo_id) {
            await manager.writeWorktreeMetadata({
              ...latestSlot,
              quarantined: {
                reason: classified.code,
                since: new Date().toISOString(),
                detail: error instanceof Error ? error.message : String(error),
              },
              ...(latestSlot.lease ? { lease: { ...latestSlot.lease, phase: 'quarantined' } } : {}),
            }).catch(() => {})
          }
        }
        throw error
      }
      // Last-resort rebuild: only after explicitly verifying unrecoverable Git corruption
      // AND passing shared WorktreeDiskPreflight.
      const corruption = await verifySlotUnrecoverableCorruption(checkout, slot.path)
      if (!corruption.corrupt) {
        throw error
      }
      if (options?.diskPreflight) {
        const projectEntry = manager.findProject(project)
        const preflight = await options.diskPreflight.checkAndReserve({
          project,
          worktreeRoot: manager.worktreesRoot(project),
          configuredSizeMb: projectEntry?.worktreeEstimatedSizeMb,
          configuredMinFreeDiskMb: options.minFreeDiskMb,
        })
        if (!preflight.allowed) {
          throw new TicketError(
            'disk_space',
            `Insufficient disk space to rebuild corrupted pool slot '${id}' (${preflight.availableBytes} < ${preflight.requiredBytes}).`,
          )
        }
        rebuildDiskRelease = preflight.release
      }
      syncFailure = error
      await manager.withWorktreeLock(project, undefined, () => manager.destroyPoolSlot(slot, occupant))
    }
    if (prepared) return prepared
  }
  let created = false
  try {
    if (!existing) {
      await manager.createWorktree(project, branch, { id, startRef: await startRef(), recover, occupant })
      created = true
    }
    const path = await manager.resolveWorktreePath(id, project)
    // A retained worktree can be detached until the locked sync aborts the Worker's rebase.
    const current = await git(path, 'branch', '--show-current')
    const rebasing = current ? undefined : await rebaseStart(await git(path, 'rev-parse', '--absolute-git-dir'))
    if (!branch.startsWith('wrenyard/') || (rebasing?.branch ?? current) !== branch) {
      throw new TicketError('worktree_mismatch', 'The worktree is on a different branch.')
    }
    if (created) await bootstrapWorktree(checkout, path, bootstrap, { manifestPath: manager.worktreeBootstrapManifestPath(id) })
    else if (prewarm?.length) {
      const commonDir = await git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir')
      const probe = await probeCow(commonDir, dirname(path), manager.cow.platform)
      await prewarmCaches(manager.cow, probe, {
        checkout,
        worktreePath: path,
        prewarm,
        reused: true,
        fingerprintPath: manager.worktreePrewarmFingerprintPath(id),
      })
    }
    // Uncommitted work in a retained worktree belongs to the Worker that continues there.
    return { path, branch, base_sha: rebasing?.head ?? await worktreeHead(path), created }
  } catch (error) {
    if (created) await manager.withWorktreeLock(project, undefined,
      () => cleanupWorktree(manager, project, id, { branch, mergedBranch: targetBranch ?? defaultBranch, discard: true }))
    if (occupant) manager.cancelPoolReservation(id, occupant)
    throw syncFailure ?? error
  } finally {
    rebuildDiskRelease?.()
  }
}

/** Called under the project delivery lock. Only a bound, damaged checkout may be replaced. */
export async function preflightWorktree(manager: ProjectManager, todo: RuntimeTodoRecord, candidate?: string | null, beforeSync = false) {
  const { project, branch, worktree_id: id } = todo
  const path = manager.recordedWorktreePath(project, id)
  const mismatch = () => new TicketError('worktree_mismatch', 'Worktree recovery requires the original managed binding.')
  if (!path || !branch.startsWith('wrenyard/')) throw mismatch()
  const slot = await manager.readPoolSlotAsync(id)
  if (slot && (slot.occupied_by?.ticket !== todo.ticket_key || slot.occupied_by.todo_id !== todo.id || slot.occupied_by.branch !== branch)) throw mismatch()
  const entry = await diskEntry(path)
  if (entry && (!entry.isDirectory() || !sameResolvedPath(await nativeRealpathAsync(path), path))) throw mismatch()
  const dotGit = join(path, '.git')
  const pointer = entry && await diskEntry(dotGit)
  if (pointer && !pointer.isFile()) throw mismatch()
  const probe = pointer && await run(path, 'rev-parse', '--absolute-git-dir')
  const dir = probe?.code === 0 ? probe.stdout.trimEnd() : undefined
  if (dir) {
    const back = await readOptionalText(join(dir, 'gitdir'))
    if (!back || !sameResolvedPath(await nativeRealpathAsync(resolve(dir, back.trimEnd())), dotGit)) throw mismatch()
    await checkGitLocks(dir, true)
    const rebasing = await diskEntry(join(dir, 'rebase-merge')) || await diskEntry(join(dir, 'rebase-apply'))
    const merging = await diskEntry(join(dir, 'MERGE_HEAD'))
    const snapshot = await diskEntry(join(dir, 'wrenyard', SNAPSHOT, 'state.json'))
    if (beforeSync && snapshot) return // autoRebaseWorktree restores both layers of saved changes.
    let damaged = false
    if (rebasing || merging) {
      const current = await git(path, 'branch', '--show-current')
      const start = rebasing && await rebaseStart(dir).catch(error => {
        if (!(error instanceof TicketError) || error.code !== 'worktree_damaged') throw error
      })
      if (current && current !== branch || start && start.branch !== branch) throw mismatch()
      if (beforeSync && start && !todo.infra_retry) return // The locked rebase emits the abort receipt.
      if (start || current === branch) {
        const abort = await run(path, rebasing ? 'rebase' : 'merge', '--abort')
        if (abort.code !== 0) {
          const error = new GitCommandError('abort', abort.stderr)
          if (error.transient) throw error
          damaged = true
        }
      } else damaged = true
    }
    if (!damaged && !candidate) return
    if (!damaged) {
      const status = await run(path, '--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-unormal')
      if (!status.code && await diskEntry(join(dir, 'index'))) {
        // Ordinary edits, including edits on a detached HEAD, belong to the Worker.
        if (!status.stdout.includes('# branch.head (detached)') || /^[12u?] /m.test(status.stdout)) return
      }
      if (status.code && !/index file (?:corrupt|smaller)|bad index file|bad (?:object|revision) HEAD/i.test(status.stderr)) {
        throw new GitCommandError('status', status.stderr)
      }
    }
    if (snapshot) throw new TicketError('worktree_damaged', 'An interrupted rebase still holds a snapshot.')
  } else if (probe && !/not a git repository|invalid gitfile|not a gitfile/i.test(probe.stderr)) {
    throw new GitCommandError('rev-parse', probe.stderr)
  }
  const { checkout, bootstrap } = await resolveProjectAsync(manager.workspaceRoot, project)
  if (!candidate || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(candidate) ||
      await git(checkout, 'rev-parse', '--verify', `${candidate}^{commit}`) !== candidate) {
    throw new TicketError('worktree_damaged', 'The managed checkout is damaged and has no valid recovery commit.')
  }
  const registrations = await manager.registeredWorktrees(checkout)
  const registered = registrations.find(tree => sameResolvedPath(tree.path, path))
  const tip = await localBranchAsync(checkout, branch)
  if (entry && !registered) throw mismatch()
  if (registered?.branch && registered.branch !== branch || tip && tip.head !== candidate ||
      registrations.some(tree => tree.branch === branch && tree !== registered)) throw mismatch()
  await requireIdleGit()
  // Keep the old files for inspection. Never reset a changed branch or discard uncommitted work.
  if (entry) await rename(path, `${path}.damaged-${randomUUID()}`)
  await git(checkout, 'worktree', 'add', ...(registered ? ['--force'] : []), ...(tip ? [path, branch] : ['-b', branch, path, candidate]))
  await manager.updateWorktreeSubmodules(path)
  await bootstrapWorktree(checkout, path, bootstrap)
  await assertCandidate(path, candidate, branch)
  console.info('Rebuilt the managed worktree at its recovery commit', { id, candidate })
}

export async function repairWorktreeStatus(worktree: string) {
  try { return (await git(worktree, '--no-optional-locks', 'status', '--short', '--branch', '--untracked-files=all')).slice(0, 4000) }
  catch { return undefined } // The assistant can still diagnose a broken git checkout.
}

export async function inspectPatchPrivacy(worktree: string, range: string, privateRoots: CommitMessageRules['privateRoots']) {
  // Every worker commit travels with the branch, including text removed by a later commit.
  const diff = await git(worktree, 'log', '--format=', '--patch', '--diff-merges=first-parent', '--no-ext-diff', '--no-color', '--unified=0', '--output-indicator-new=>', range, '--')
  if (diff.split('\n').some(line => line.startsWith('>') && privatePathToken(line, privateRoots))) {
    return { ok: false, code: 'private_path_leak', detail: 'Added text contains a private path.' } as const
  }
}

export async function inspectHandoff(worktree: string, baseSha: string, targetBranch: string, rules: CommitMessageRules, allowUnchanged = false) {
  const { head: target } = await requireLocalBranchAsync(worktree, targetBranch)
  if (await dirty(worktree)) return { ok: false, code: 'dirty_worktree', detail: 'Uncommitted work remains.' } as const
  const head = await worktreeHead(worktree)
  const range = `${target}..${head}`
  const leak = await inspectPatchPrivacy(worktree, range, rules.privateRoots)
  if (leak) return leak
  const hygiene = await commitHygiene(worktree, head, targetBranch, rules)
  if (hygiene.length) return { ok: false, code: 'commit_hygiene', detail: describeCommitHygiene(hygiene) } as const
  if (!(allowUnchanged && head === baseSha) && await git(worktree, 'rev-list', '--count', range) === '0') {
    return { ok: false, code: 'no_commits', detail: 'Worker produced no commits.' } as const
  }
  return { ok: true, head } as const
}

function dirty(worktree: string): Promise<string> {
  return git(worktree, '--no-optional-locks', 'status', '--porcelain', '-unormal', '--ignore-submodules=none')
}

export async function deliveryHead(worktree: string, target: string, branch?: string): Promise<string> {
  const hint = 'Use ticket_rework to fix the worktree or ticket_close to cancel.'
  if (await dirty(worktree)) throw new TicketError('dirty_worktree', `Uncommitted work remains. ${hint}`)
  if (branch && await managedBranch(worktree) !== branch) throw new TicketError('candidate_changed', 'The worktree is on another branch.')
  const head = await worktreeHead(worktree)
  if (await commitIsMerged(worktree, target, head)) throw new TicketError('no_commits', `No new commits relative to ${target}. ${hint}`)
  return head
}

export async function assertCandidate(worktree: string, candidate: string, branch?: string): Promise<void> {
  if (await dirty(worktree) || branch && await git(worktree, 'branch', '--show-current') !== branch || await worktreeHead(worktree) !== candidate) {
    throw new TicketError('candidate_changed', 'Worktree no longer matches the reviewed candidate.')
  }
}

/** Asserts the managed worktree is clean and on its bound branch, returning its current HEAD commit. */
export async function assertCleanWorktree(worktree: string, branch?: string): Promise<string> {
  if (await dirty(worktree) || branch && await git(worktree, 'branch', '--show-current') !== branch) {
    throw new TicketError('candidate_changed', 'Worktree is dirty or no longer on its bound branch.')
  }
  return worktreeHead(worktree)
}

/** Whether `newHead` has the same patch content as `oldHead` relative to `targetBranch` (conflict-free rebase). */
export async function isPatchEquivalentRebase(
  worktree: string,
  oldHead: string,
  newHead: string,
  targetBranch: string,
): Promise<boolean> {
  if (oldHead === newHead) return true
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(oldHead) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(newHead)) return false
  const target = await localBranchAsync(worktree, targetBranch)
  if (!target) return false
  const [oldBase, newBase] = await Promise.all([
    run(worktree, 'merge-base', oldHead, target.head),
    run(worktree, 'merge-base', newHead, target.head),
  ])
  const oldTarget = oldBase.code === 0 ? oldBase.stdout.trim() : ''
  const newTarget = newBase.code === 0 ? newBase.stdout.trim() : ''
  if (!oldTarget || !newTarget) return false
  const patchId = async (from: string, to: string) => {
    const diff = await run(worktree, 'diff', '--binary', '--no-ext-diff', '--no-color', `${from}..${to}`)
    if (diff.code !== 0 || !diff.stdout) return undefined
    const id = await runGit(worktree, ['patch-id', '--stable'], { env: { ...process.env, LC_ALL: 'C' }, work: 'git', input: diff.stdout })
    return id.code === 0 ? id.stdout.trim().split(/\s+/)[0] || undefined : undefined
  }
  const [oldPatch, newPatch] = await Promise.all([patchId(oldTarget, oldHead), patchId(newTarget, newHead)])
  return Boolean(oldPatch && newPatch && oldPatch === newPatch)
}

export function worktreeHead(worktree: string): Promise<string> {
  return git(worktree, 'rev-parse', 'HEAD')
}

export async function commitDistance(worktree: string, from: string, to: string): Promise<number> {
  const { stdout, code } = await run(worktree, 'rev-list', '--count', `${from}..${to}`)
  return code === 0 ? Number(stdout.trim()) || 0 : 0
}

async function rebaseInProgress(worktree: string): Promise<boolean> {
  const dir = await git(worktree, 'rev-parse', '--absolute-git-dir')
  return Boolean(await diskEntry(join(dir, 'rebase-merge')) || await diskEntry(join(dir, 'rebase-apply')))
}

/** Git records the original branch and tip while HEAD is detached during a rebase. */
async function rebaseStart(gitDir: string): Promise<{ branch: string; head: string } | undefined> {
  for (const state of ['rebase-merge', 'rebase-apply']) {
    const ref = (await readOptionalText(join(gitDir, state, 'head-name')))?.trim()
    if (!ref?.startsWith('refs/heads/wrenyard/') || isPoolParkingBranch(ref.slice('refs/heads/'.length))) continue
    const head = (await readOptionalText(join(gitDir, state, 'orig-head')))?.trim()
    if (!head) throw new TicketError('worktree_damaged', 'The interrupted rebase has no original commit.')
    return { branch: ref.slice('refs/heads/'.length), head }
  }
}

export async function managedBranch(worktree: string): Promise<string> {
  const branch = await git(worktree, 'branch', '--show-current')
  if (!branch.startsWith('wrenyard/') || isPoolParkingBranch(branch)) throw new TicketError('worktree_mismatch', 'Expected a managed worktree branch.')
  return branch
}

export class RebaseConflict extends TicketError {
  constructor(message: string, readonly conflicts: string[]) {
    super('rebase_conflict', message)
  }
}

export type CheckoutNotReadyReason = 'dirty_overlap' | 'wrong_branch' | 'git_operation_in_progress' | 'branch_busy'

export interface BranchOccupancyCheckOptions {
  occupancy?: BranchOccupancyRegistry
  stateRoot?: string
}

async function isBranchWriteOccupied(
  commonDir: string,
  targetBranch: string,
  attachedWorktree?: string,
  options: BranchOccupancyCheckOptions = {},
): Promise<boolean> {
  const registry = options.occupancy ?? branchOccupancyRegistry
  if (registry.isOccupied(commonDir, targetBranch)) return true
  const stateRoot = options.stateRoot ?? resolveWrenyardStateRoot()
  const canonicalRoot = await nativeRealpathAsync(stateRoot).catch(() => undefined)
  if (!canonicalRoot) return false
  const metadataDir = join(canonicalRoot, 'worktrees', WORKTREE_METADATA_DIR)
  const entries = await readdir(metadataDir, { withFileTypes: true }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  })
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const id = entry.name.slice(0, -'.json'.length)
    const content = await readFile(join(metadataDir, entry.name), 'utf8').catch(() => undefined)
    if (!content) continue
    const metadata = parseWorktreeMetadataRecord(id, content)
    if (!metadata) continue
    const attachedHere = Boolean(attachedWorktree && sameResolvedPath(metadata.path, attachedWorktree))
    const externalLease = metadata.lease?.branch_ownership === 'external' && metadata.lease.branch === targetBranch
    const pipelineLease = (metadata.lease?.owner.kind === 'pipeline' || metadata.owner?.kind === 'pipeline')
      && (metadata.lease?.branch === targetBranch || attachedHere)
    const pooledAttached = metadata.pooled === true && attachedHere
    if (!externalLease && !pipelineLease && !pooledAttached) continue
    if (attachedHere) return true
    if (await diskEntry(metadata.path)) {
      const candidateCommon = await git(metadata.path, 'rev-parse', '--path-format=absolute', '--git-common-dir')
        .then(nativeRealpathAsync)
        .catch(() => undefined)
      if (candidateCommon && sameResolvedPath(candidateCommon, commonDir)) return true
    }
  }
  return false
}

export class CheckoutNotReadyError extends TicketError {
  readonly reason: CheckoutNotReadyReason
  readonly branch: string
  readonly currentBranch?: string
  readonly paths: readonly string[]

  constructor(input: {
    reason: CheckoutNotReadyReason
    branch: string
    currentBranch?: string
    paths?: readonly string[]
    message: string
  }) {
    super('checkout_not_ready', input.message)
    this.reason = input.reason
    this.branch = input.branch
    this.currentBranch = input.currentBranch
    this.paths = input.paths ?? []
  }
}

export interface CheckoutReadyProbeResult {
  readonly ready: boolean
  readonly reason?: CheckoutNotReadyReason
  readonly currentBranch?: string
  readonly paths?: readonly string[]
}

function normalizeGitPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '')
}

/** Computes sorted overlapping paths between incoming changes and uncommitted checkout paths, including file/directory prefix collisions. */
export function pathsOverlap(incomingPaths: readonly string[], dirtyPaths: readonly string[]): string[] {
  if (!incomingPaths.length || !dirtyPaths.length) return []
  const incoming = incomingPaths.map(normalizeGitPath).filter(Boolean)
  const dirtySet = [...new Set(dirtyPaths.map(normalizeGitPath).filter(Boolean))]
  const conflicts = new Set<string>()
  for (const inc of incoming) {
    for (const dirtyPath of dirtySet) {
      if (inc === dirtyPath || inc.startsWith(`${dirtyPath}/`) || dirtyPath.startsWith(`${inc}/`)) {
        conflicts.add(inc === dirtyPath ? inc : dirtyPath)
      }
    }
  }
  return [...conflicts].sort()
}

async function listDirtyPaths(checkoutPath: string): Promise<string[]> {
  const { stdout, code, stderr } = await run(checkoutPath, '--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall', '--no-renames', '--ignore-submodules=none')
  if (code !== 0) throw new GitCommandError('status', stderr)
  const paths = new Set<string>()
  for (const record of splitZ(stdout)) {
    const match = /^.. (.+)$/s.exec(record)
    if (match) {
      const normalized = normalizeGitPath(match[1])
      if (normalized) paths.add(normalized)
    }
  }
  return [...paths].sort()
}

async function listIncomingPaths(cwd: string, before: string, sha: string): Promise<string[]> {
  const { stdout, code, stderr } = await run(cwd, 'diff', '--name-only', '-z', '--no-renames', `${before}..${sha}`)
  if (code !== 0) throw new GitCommandError('diff', stderr)
  return [...new Set(splitZ(stdout).map(normalizeGitPath).filter(Boolean))].sort()
}

function formatCheckoutNotReady(reason: CheckoutNotReadyReason, targetBranch: string, paths: readonly string[] = [], currentBranch?: string): string {
  if (reason === 'branch_busy') {
    return `分支占用 · ${targetBranch} 正被隔离工作区占用，等待释放后自动重试`
  }
  if (reason === 'git_operation_in_progress') {
    return `主目录冲突 · ${targetBranch} 存在未完成的 Git 操作（merge/rebase）`
  }
  if (reason === 'wrong_branch') {
    return `主目录冲突 · 主目录当前位于 ${currentBranch || '分离头指针'}，而非目标分支 ${targetBranch}`
  }
  return paths.length
    ? `主目录冲突 · ${targetBranch} 改动重叠（${listed(paths)}）`
    : `主目录冲突 · ${targetBranch} 存在冲突的未提交改动`
}

/** Silent read-only check of whether a checked-out target branch is ready for lossless fast-forward merge. Never runs preflight, rebase, or mutates Git state. */
export async function probeCheckoutReady(
  ws: string,
  project: string,
  targetBranch: string,
  paths: readonly string[],
  range?: { before: string; head: string },
  options?: BranchOccupancyCheckOptions,
): Promise<CheckoutReadyProbeResult> {
  const { checkout, defaultBranch } = await resolveProjectAsync(ws, project)
  const local = await localBranchAsync(checkout, targetBranch)
  if (!local) return { ready: false }
  const commonDir = await git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir').then(nativeRealpathAsync)
  if (await isBranchWriteOccupied(commonDir, targetBranch, local.worktree, options)) {
    return { ready: false, reason: 'branch_busy' }
  }
  const onDefault = targetBranch === defaultBranch
  const occupied = local.worktree
  const path = onDefault ? checkout : occupied && await diskEntry(occupied) ? occupied : null
  if (!path) return { ready: true }
  if (await gitOperationInProgressAsync(path)) {
    return { ready: false, reason: 'git_operation_in_progress' }
  }
  const currentBranch = await git(path, 'branch', '--show-current')
  if (currentBranch !== targetBranch) {
    return { ready: false, reason: 'wrong_branch', currentBranch }
  }
  let checkPaths = [...paths]
  if (range) {
    try {
      const incoming = await listIncomingPaths(checkout, range.before, range.head)
      checkPaths = [...new Set([...incoming, ...checkPaths])]
    } catch { /* Fall back to recorded conflict paths if commits cannot be diffed. */ }
  }
  const dirtyPaths = await listDirtyPaths(path)
  const overlap = pathsOverlap(checkPaths, dirtyPaths)
  if (overlap.length) {
    return { ready: false, reason: 'dirty_overlap', paths: overlap }
  }
  return { ready: true }
}

export type WorktreeRebaseStatus = 'current' | 'rebased' | 'conflict'

/** Outcome of the rebase the Router runs before a Worker continues in a worktree. */
export interface WorktreeRebaseOutcome {
  readonly status: WorktreeRebaseStatus
  /** The delivery branch the worktree follows. */
  readonly branch: string
  /** Its tip when the Worker was launched. */
  readonly target: string
  /** The worktree tip before the attempt; a conflict leaves the branch there. */
  readonly base: string
  /** The worktree tip after the attempt. */
  readonly head: string
  /** Commits the target gained since the branches diverged. */
  readonly behind: number
  /** Commits the worktree branch has over the target. */
  readonly ahead: number
  /** Uncommitted paths carried through: tracked changes and untracked files. */
  readonly preserved: number
  /** Paths a merge with the target would conflict on (`conflict`), or whose re-application conflicted (`rebased`). */
  readonly conflicts: string[]
  /**
   * Conflicted paths Git could not mark, such as binary files: the working tree holds the target's
   * version and index stage 3 the earlier one. Only after a rebase.
   */
  readonly binary?: string[]
  /** Pre-rebase copies of earlier conflicted paths, kept beside the worktree's Git state until the worktree is removed. */
  readonly copies?: string
  /** Why a rebase stopped without a merge conflict. */
  readonly detail?: string
  /** A rebase the Worker left in progress was aborted before this attempt, which found the branch at `base`. */
  readonly aborted?: true
}

interface UncommittedPath {
  readonly path: string
  /** The index column of `git status`: `A` for a staged addition, `D` for a staged deletion, `?` for an untracked file. */
  readonly index: string
  readonly working: string
  /**
   * A staged deletion whose file is still on disk (`git rm --cached`). An ignore rule hides such a
   * file from the untracked list, so the index column and the disk decide it.
   */
  readonly detached?: true
}

/**
 * The disk copy of a changed path, including a directory that replaced a tracked file.
 */
interface SnapshotEntry { readonly path: string; readonly kind: 'content' | 'deleted' | 'untracked' | 'detached' | 'directory' }

/** Written before the worktree is touched, so a run that stops early can put the changes back. */
interface Snapshot {
  readonly phase: 'snapshotted' | 'rebased'
  readonly head: string
  readonly entries: SnapshotEntry[]
  /** Older snapshots only have working tree copies. */
  readonly savedIndex?: true
}

const splitZ = (output: string) => output.split('\0').filter(Boolean)
export const shortSha = (sha: string) => sha.slice(0, 7)
const listed = (paths: readonly string[]) => paths.length > 5 ? `${paths.slice(0, 5).join('、')} 等 ${paths.length} 个文件` : paths.join('、')

function run(worktree: string, ...args: string[]) {
  return runGit(worktree, args, { env: { ...process.env, LC_ALL: 'C' }, work: 'git' })
}

function worktreeFile(worktree: string, path: string): string {
  const name = relative(worktree, resolve(worktree, path))
  if (!name || isAbsolute(name) || name === '..' || name.startsWith(`..${sep}`)) {
    throw new TicketError('invalid_worktree_path', 'A worktree path escapes the worktree.')
  }
  return join(worktree, name)
}

async function diskEntry(path: string) {
  try { return await lstat(path) } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    return undefined
  }
}

async function copyFile(source: string, target: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true })
  if ((await lstat(source)).isSymbolicLink()) {
    await rm(target, { force: true })
    await symlink(await readlink(source), target)
  } else {
    if ((await diskEntry(target))?.isSymbolicLink()) await rm(target)
    await cp(source, target, { recursive: true, force: true, verbatimSymlinks: true })
  }
}

/** Removes a file and the directories that only existed for it. */
async function removeFile(worktree: string, path: string): Promise<void> {
  await rm(worktreeFile(worktree, path), { force: true })
  for (let dir = dirname(path); dir && dir !== '.' && !dir.startsWith('..'); dir = dirname(dir)) {
    try { await rmdir(join(worktree, dir)) } catch { break }
  }
}

async function uncommittedPaths(worktree: string): Promise<UncommittedPath[]> {
  const { stdout, code, stderr } = await run(worktree, '--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall', '--no-renames', '--')
  if (code !== 0) throw new GitCommandError('status', stderr)
  const records = splitZ(stdout).flatMap(record => {
    const match = /^([ A-Z?])([ A-Z?]) (.+)$/s.exec(record)
    return match ? [{ path: match[3].replace(/\/$/, ''), index: match[1], working: match[2] }] : []
  })
  const detached = new Set<string>()
  for (const record of records) {
    if (record.index === 'D' && await diskEntry(worktreeFile(worktree, record.path))) detached.add(record.path)
  }
  // `git rm --cached` can report one path twice, once untracked; the index entry is the one that counts.
  return records.flatMap(record => record.index === '?' && detached.has(record.path) ? []
    : [{ ...record, ...(record.index === 'D' && detached.has(record.path) && { detached: true as const }) }])
}

/** Paths with unmerged entries: a rebase that stopped, or an application that left conflict markers. */
async function unmergedPaths(worktree: string): Promise<string[]> {
  const { stdout, code } = await run(worktree, 'diff', '--name-only', '--diff-filter=U', '-z')
  return code === 0 ? splitZ(stdout) : []
}

/** Blob ids of the unmerged index stages, by path. */
async function unmergedStages(worktree: string) {
  const stages = new Map<string, Map<number, string>>()
  // `<mode> <blob> <stage>\t<path>`, one record per stage of an unmerged path.
  for (const record of splitZ((await run(worktree, 'ls-files', '-u', '-z')).stdout)) {
    const match = /^\d{6} ([0-9a-f]+) (\d)\t(.+)$/s.exec(record)
    if (!match) continue
    const blobs = stages.get(match[3]) ?? new Map<number, string>()
    blobs.set(Number(match[2]), match[1])
    stages.set(match[3], blobs)
  }
  return stages
}

/**
 * Unmerged paths whose working tree copy is still stage 2. Git writes conflict markers into text
 * it cannot merge; for the rest, binaries included, it leaves the applied side in the working
 * tree and the patch's version only in stage 3.
 */
async function binaryConflicts(worktree: string): Promise<string[]> {
  const binary: string[] = []
  for (const [path, blobs] of await unmergedStages(worktree)) {
    if ((await run(worktree, 'hash-object', '--', path)).stdout.trim() === blobs.get(2)) binary.push(path)
  }
  return binary.sort()
}

/**
 * Read-only in-memory merge preflight (`git merge-tree --write-tree`, Git 2.38+).
 * Returns sorted conflict paths when a conflict is confirmed, or `undefined` when clean
 * or when the installed Git does not support `--write-tree` (falls back to physical rebase).
 */
async function preflightMergeConflicts(worktree: string, target: string, head: string): Promise<string[] | undefined> {
  const { stdout, code } = await run(worktree, 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', target, head)
  if (code === 0) return undefined
  const [tree, ...paths] = stdout.split('\0')
  // Status 1 also covers Git launch errors; a conflicted merge emits its tree id followed by the paths.
  return code === 1 && /^[\da-f]{40}(?:[\da-f]{24})?$/.test(tree) ? [...new Set(paths.filter(Boolean))].sort() : undefined
}

/** Files a merge of the worktree branch into the target would conflict on, read without touching either. */
async function mergeConflicts(worktree: string, target: string, head: string): Promise<string[]> {
  return (await preflightMergeConflicts(worktree, target, head)) ?? []
}

/**
 * Lightweight read-only metadata probe to check whether a persisted rebase conflict for
 * `(head, target)` still applies without touching the working tree or index.
 */
export async function probeRebaseConflictCache(
  worktree: string,
  targetBranch: string,
  cached: LastRebaseConflict,
  expectedBranch?: string,
): Promise<WorktreeRebaseOutcome | undefined> {
  if (cached.branch !== targetBranch) return undefined
  const gitDir = await git(worktree, 'rev-parse', '--absolute-git-dir')
  await checkGitLocks(gitDir, true)
  if (await diskEntry(join(gitDir, 'MERGE_HEAD')) ||
      await diskEntry(join(gitDir, 'rebase-merge')) ||
      await diskEntry(join(gitDir, 'rebase-apply')) ||
      await diskEntry(join(gitDir, 'wrenyard', SNAPSHOT))) {
    return undefined
  }
  const branch = await git(worktree, 'branch', '--show-current')
  if (!branch.startsWith('wrenyard/') || (expectedBranch && branch !== expectedBranch)) return undefined
  const [head, targetInfo] = await Promise.all([
    worktreeHead(worktree),
    requireLocalBranchAsync(worktree, targetBranch),
  ])
  if (head !== cached.head || targetInfo.head !== cached.target) return undefined
  const copies = join(gitDir, 'wrenyard', COPIES)
  return {
    status: 'conflict',
    branch: cached.branch,
    target: cached.target,
    base: cached.head,
    head: cached.head,
    behind: cached.behind,
    ahead: cached.ahead ?? 0,
    preserved: 0,
    conflicts: [...cached.conflicts],
    ...(cached.detail && { detail: cached.detail }),
    ...(await diskEntry(copies) && { copies }),
  }
}

/** Untracked paths that would overwrite a file or subtree supplied by the rebased commits. */
async function untrackedCollisions(worktree: string, untracked: readonly string[], target: string): Promise<string[]> {
  if (!untracked.length) return []
  const incoming = splitZ(await git(worktree, 'ls-tree', '-r', '--name-only', '-z', target))
  return untracked.filter(path => incoming.some(file => file === path || file.startsWith(`${path}/`)))
}

/** A closed worktree may still contain generated files from its bootstrap. */
async function onlyBootstrapChanges(checkout: string, worktree: string, bootstrap: NonNullable<FmprojConfig['worktree']>['bootstrap']): Promise<boolean> {
  const status = await git(worktree, '--no-optional-locks', 'status', '--porcelain', '-z', '-uall', '--ignore-submodules=none')
  if (!status) return true
  const changes = splitZ(status)
  if (!bootstrap || changes.some(change => !change.startsWith('?? '))) return false
  const sourceRoot = await nativeRealpathAsync(checkout)
  for (const change of changes) {
    const path = change.slice(3)
    const local = worktreeFile(worktree, path)
    const entry = await diskEntry(local)
    if (bootstrap.symlink?.includes(path) && entry?.isSymbolicLink()) {
      if (await readlink(local) === await checkedPath(sourceRoot, resolve(sourceRoot, path))) continue
    }
    const copied = bootstrap.copy?.find(name => path === name || path.startsWith(`${name}/`))
    if (!copied || !entry?.isFile()) return false
    const source = await checkedPath(sourceRoot, resolve(sourceRoot, path))
    const original = await diskEntry(source)
    if (!original?.isFile() || original.size !== entry.size || (original.mode & 0o111) !== (entry.mode & 0o111)) return false
    const [from, to] = await Promise.all([
      git(checkout, 'hash-object', '--no-filters', '--', source),
      git(worktree, 'hash-object', '--no-filters', '--', local),
    ])
    if (from !== to) return false
  }
  return true
}

/** The worktree's own state inside its Git directory: never part of the working tree, removed with the worktree. */
const SNAPSHOT = 'rebase-snapshot'
/** Never read back by a later run: the branch above it is already rebased. */
const COPIES = join('rebase-conflicts', 'files')

const diffFlags = ['--binary', '--full-index', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '--ita-invisible-in-index']
const INDEX_PATCH = 'index.patch'
const WORKTREE_PATCH = 'worktree.patch'

async function applySnapshotPatch(worktree: string, patch: string) {
  return (await stat(patch)).size ? run(worktree, 'apply', '--3way', '--whitespace=nowarn', patch) : { code: 0, stderr: '' }
}

async function restoreStaged(worktree: string, source: string, paths: string[], index?: string): Promise<void> {
  if (!paths.length) return
  await gitWithOptions(worktree, ['--literal-pathspecs', 'restore', '--staged', `--source=${source}`,
    '--pathspec-from-file=-', '--pathspec-file-nul'], { index, input: paths.join('\0') + '\0' })
}

async function indexPath(worktree: string): Promise<string> {
  return resolve(worktree, await git(worktree, 'rev-parse', '--git-path', 'index'))
}

/**
 * Saves the index and the working tree as two layers. A file staged in one version and left in
 * another keeps both: the staged version is in the index patch, the working version in `files/`.
 */
async function takeSnapshot(worktree: string, dir: string, changes: readonly UncommittedPath[]): Promise<SnapshotEntry[]> {
  await rm(dir, { recursive: true, force: true })
  const files = join(dir, 'files')
  await mkdir(files, { recursive: true })
  const index = join(dir, 'index')
  await cp(await indexPath(worktree), index)
  // Git diff cannot read exclusions from stdin. Omit staged deletions of files still on disk
  // using a disposable index. The working-tree diff already ignores these untracked files.
  const unlinked = changes.filter(change => change.detached).map(change => change.path)
  const patchIndex = unlinked.length ? join(dir, 'patch-index') : undefined
  if (patchIndex) {
    await cp(index, patchIndex)
    await restoreStaged(worktree, 'HEAD', unlinked, patchIndex)
  }
  await gitWithOptions(worktree, ['diff', ...diffFlags, `--output=${join(dir, INDEX_PATCH)}`, '--cached', 'HEAD', '--', '.'], { index: patchIndex })
  await git(worktree, 'diff', ...diffFlags, `--output=${join(dir, WORKTREE_PATCH)}`, '--', '.')
  const entries: SnapshotEntry[] = []
  for (const { path, index, working, detached } of changes) {
    const source = worktreeFile(worktree, path)
    const entry = await diskEntry(source)
    const copy = join(files, path)
    // A tracked file can be replaced by a directory containing both untracked and ignored files.
    // Reset may remove that directory, even when a normal checkout would protect the untracked paths.
    if (index === '?') {
      if (!await diskEntry(copy)) await copyFile(source, copy)
      entries.push({ path, kind: 'untracked' })
    } else if (!entry) entries.push({ path, kind: 'deleted' })
    else {
      await copyFile(source, copy)
      const kind = detached ? 'detached' : working === 'D' && entry.isDirectory() ? 'directory' : 'content'
      entries.push({ path, kind })
    }
  }
  return entries
}

/** Copies a snapshot entry back without following symbolic links in its parent path. */
async function restoreCopy(worktree: string, path: string, copy: string, replaceFile = false): Promise<void> {
  const root = await nativeRealpathAsync(worktree)
  const target = worktreeFile(root, path)
  if (await checkedPath(root, dirname(target)) !== dirname(target)) {
    throw new TicketError('invalid_worktree_path', 'A snapshot path crosses a symbolic link after rebase.')
  }
  const current = await diskEntry(target)
  if (replaceFile && current && !current.isDirectory() && (await lstat(copy)).isDirectory()) await rm(target)
  await copyFile(copy, target)
}

/** Puts back a file that was unlinked from the index: the copy returns and leaves the index again. */
async function restoreDetached(worktree: string, path: string, copy: string): Promise<void> {
  await git(worktree, '--literal-pathspecs', 'rm', '--cached', '--ignore-unmatch', '-q', '--', path)
  await restoreCopy(worktree, path, copy, true)
}

/** Keeps the pre-rebase copies of a conflicted rebase for the Worker, merging them with those of earlier rounds. */
async function preserveCopies(dir: string, copies: string): Promise<void> {
  await mkdir(copies, { recursive: true })
  const files = join(dir, 'files')
  if (await diskEntry(files)) for (const name of await readdir(files)) await copyFile(join(files, name), join(copies, name))
}

async function readSnapshot(worktree: string, dir: string): Promise<Snapshot | undefined> {
  const file = join(dir, 'state.json')
  try { return JSON.parse(await readFile(file, 'utf8')) as Snapshot } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    // An unreadable state still has its file copies: restore them over the current tip.
    const entries: SnapshotEntry[] = []
    const files = join(dir, 'files')
    const walk = async (nested: string): Promise<void> => {
      for (const entry of await readdir(join(files, nested), { withFileTypes: true })) {
        const path = join(nested, entry.name)
        if (entry.isDirectory()) await walk(path)
        else entries.push({ path, kind: 'content' })
      }
    }
    if (await diskEntry(files)) await walk('')
    return { phase: 'snapshotted', head: await worktreeHead(worktree), entries }
  }
}

async function restoreSnapshot(worktree: string, dir: string, snapshot: Snapshot): Promise<void> {
  if (await rebaseInProgress(worktree)) await git(worktree, 'rebase', '--abort')
  await git(worktree, 'reset', '-q', '--hard', snapshot.head)
  for (const { path, kind } of snapshot.entries) {
    const copy = join(dir, 'files', path)
    // Older snapshots left untracked paths in place and have no separate copy for them.
    if (kind === 'untracked' && !await diskEntry(copy)) continue
    if (kind === 'deleted') await removeFile(worktree, path)
    else if (kind === 'detached' && !snapshot.savedIndex) await restoreDetached(worktree, path, copy)
    else await restoreCopy(worktree, path, copy, true)
  }
  if (snapshot.savedIndex) {
    const restoredIndex = join(dir, 'restored-index')
    await cp(join(dir, 'index'), restoredIndex)
    await rename(restoredIndex, await indexPath(worktree))
  }
}

/** What the Worker must know about the conflicts a rebase left behind and where their earlier versions are. */
export function worktreeConflictNotes(rebase: WorktreeRebaseOutcome): string {
  const notes: string[] = []
  if (rebase.status === 'rebased') {
    const marked = rebase.conflicts.filter(path => !rebase.binary?.includes(path))
    if (marked.length) notes.push(`the preserved changes carry conflict markers in ${marked.join(', ')}`)
    if (rebase.binary?.length) notes.push(`${rebase.binary.join(', ')} could not be merged as text: the working tree holds the target's version and index stage 3 the earlier one`)
    if (marked.length || rebase.binary?.length) notes.push('resolve them in this round')
  }
  if (rebase.copies) notes.push(`pre-rebase copies of the conflicted paths are kept in ${rebase.copies}`)
  return notes.length ? `; ${notes.join('; ')}` : ''
}

/** The same outcome in the Worker's words. */
export function worktreeRebaseSummary(rebase: WorktreeRebaseOutcome): string {
  const target = `${rebase.branch}@${shortSha(rebase.target)}`
  const kept = rebase.preserved ? `; ${rebase.preserved} uncommitted path${rebase.preserved === 1 ? '' : 's'} preserved` : ''
  switch (rebase.status) {
    case 'current': return `already on ${target}; the target had no new commits${worktreeConflictNotes(rebase)}`
    case 'rebased': return `rebased onto ${target} (${rebase.behind} new commit${rebase.behind === 1 ? '' : 's'}${kept})${worktreeConflictNotes(rebase)}`
    default: return `stopped: target ${target} advanced by ${rebase.behind} commit${rebase.behind === 1 ? '' : 's'}` +
      (rebase.conflicts.length ? ` and conflicts with this branch in ${rebase.conflicts.join(', ')}` : rebase.detail ? ` (${rebase.detail})` : '') +
      `. The branch stays at ${shortSha(rebase.base)} with every uncommitted change intact${worktreeConflictNotes(rebase)}`
  }
}

/** The one-line thread event that tells the user how the automatic rebase went. */
export function worktreeRebaseEvent(rebase: WorktreeRebaseOutcome): string {
  const target = `${rebase.branch}@${shortSha(rebase.target)}`
  const kept = rebase.preserved ? `，保留 ${rebase.preserved} 个未提交文件` : ''
  if (rebase.status === 'rebased') {
    if (!rebase.conflicts.length) return `已自动变基至 ${target}（同步 ${rebase.behind} 个新提交${kept}）`
    const marked = rebase.conflicts.filter(path => !rebase.binary?.includes(path))
    const binary = rebase.binary ?? []
    const parts = [
      ...(marked.length ? [`${listed(marked)} 存在冲突标记`] : []),
      ...(binary.length ? [`${listed(binary)} 无法按文本合并，工作区为目标版本`] : []),
      `${rebase.copies ? '变更前副本已保留，' : ''}待本轮执行员处理`,
    ]
    return `已自动变基至 ${target}（同步 ${rebase.behind} 个新提交${kept}），${parts.join('，')}`
  }
  const cause = rebase.conflicts.length ? `检测到 ${listed(rebase.conflicts)} 冲突` : `自动变基未完成${rebase.detail ? `：${rebase.detail}` : ''}`
  return `目标分支 ${target} 已前进 ${rebase.behind} 个提交，${cause}，工作区改动已原样保留，已交由本轮执行员合并处理`
}

/** The one-line thread event for a rebase that stayed in progress and was aborted before the attempt. */
export function worktreeRebaseAbortEvent(rebase: WorktreeRebaseOutcome): string {
  return `工作树停在变基中途，已中止该变基，分支回到变基前提交 ${shortSha(rebase.base)}`
}

/**
 * Moves a managed worktree onto the tip of the target branch before a Worker runs in it, keeping
 * every uncommitted change. The changes are saved outside the working tree, the branch is rebased
 * and the changes come back with a three-way merge, which leaves conflict markers where the
 * target disagrees. A rebase that stops on a conflict is aborted and the worktree is restored
 * as it was; the conflicting paths are then reported for the Worker to merge itself. A rebase the
 * Worker left in progress is aborted first, which leaves the branch where it was before that rebase.
 */
export async function autoRebaseWorktree(worktree: string, targetBranch: string, validate?: () => Promise<void>,
  holdProcess?: (pid: number) => void | Promise<void>, expectedBranch?: string): Promise<WorktreeRebaseOutcome> {
  const gitDir = await git(worktree, 'rev-parse', '--absolute-git-dir')
  await checkGitLocks(gitDir, true)
  if (await diskEntry(join(gitDir, 'MERGE_HEAD')) && !await rebaseInProgress(worktree)) {
    if (expectedBranch && await managedBranch(worktree) !== expectedBranch) throw new TicketError('worktree_mismatch', 'The interrupted merge belongs to another branch.')
    await validate?.()
    await git(worktree, 'merge', '--abort')
  }
  const root = join(gitDir, 'wrenyard')
  const dir = join(root, SNAPSHOT)
  const copies = join(root, COPIES)
  const discard = async () => {
    await rm(dir, { recursive: true, force: true })
    try { await rmdir(root) } catch { /* The copies of an earlier conflict live beside it. */ }
  }
  // A run that stopped between its snapshot and its restore left the only copy of the changes here.
  const interrupted = await readSnapshot(worktree, dir)
  if (interrupted) {
    const current = await git(worktree, 'branch', '--show-current')
    if (expectedBranch && current !== expectedBranch && (current || !await rebaseInProgress(worktree))) {
      throw new TicketError('worktree_mismatch', 'The interrupted worktree is on a different branch.')
    }
    await validate?.()
    await restoreSnapshot(worktree, dir, interrupted)
    await discard()
  }
  // Only discard a partial conflict resolution when the rebase belongs to this ticket.
  const rebasing = interrupted ? undefined : await rebaseStart(gitDir)
  if (rebasing) {
    if (expectedBranch && rebasing.branch !== expectedBranch) {
      throw new TicketError('worktree_mismatch', 'The interrupted worktree is on a different branch.')
    }
    await validate?.()
    const abort = await run(worktree, 'rebase', '--abort')
    if (abort.code) throw new TicketError('worktree_damaged', new GitCommandError('rebase --abort', abort.stderr).message)
  }
  const branch = await managedBranch(worktree)
  if (expectedBranch && branch !== expectedBranch) throw new TicketError('worktree_mismatch', 'The worktree is on a different branch.')
  const base = await worktreeHead(worktree)
  const { head: target } = await requireLocalBranchAsync(worktree, targetBranch)
  const behind = Number(await git(worktree, 'rev-list', '--count', `${base}..${target}`))
  const ahead = Number(await git(worktree, 'rev-list', '--count', `${target}..${base}`))
  const changes = await uncommittedPaths(worktree)
  const outcome = { branch: targetBranch, target, base, head: base, ahead, preserved: changes.length, conflicts: [] as string[],
    ...(rebasing && { aborted: true as const }), ...(await diskEntry(copies) && { copies }) }
  if (!behind) return { ...outcome, status: 'current', behind }
  const pending = await unmergedPaths(worktree)
  if (pending.length) return { ...outcome, status: 'conflict', behind, conflicts: pending }
  const preflightConflicts = await preflightMergeConflicts(worktree, target, base)
  if (preflightConflicts !== undefined) {
    return { ...outcome, status: 'conflict', behind, conflicts: preflightConflicts }
  }
  const hasChanges = changes.length > 0
  let snapshot: Snapshot | undefined
  if (hasChanges) {
    try {
      snapshot = { phase: 'snapshotted', head: base, entries: await takeSnapshot(worktree, dir, changes), savedIndex: true }
    } catch (error) {
      await discard()
      if (error instanceof GitCommandError && error.transient || !(error instanceof TicketError)) throw error
      return { ...outcome, status: 'conflict', behind, detail: 'Could not safely snapshot the uncommitted changes.' }
    }
  }
  try {
    await validate?.()
    if (await managedBranch(worktree) !== branch || await worktreeHead(worktree) !== base) {
      throw new TicketError('candidate_changed', 'The worktree changed while taking its rebase snapshot.')
    }
    if (snapshot) await persistAsync(dir, { 'state.json': snapshot })
  } catch (error) {
    if (snapshot) await discard()
    throw error
  }
  const entries = snapshot?.entries ?? []
  const untracked = entries.filter(entry => entry.kind === 'untracked').map(entry => entry.path)
  const rollback = async (): Promise<void> => {
    if (snapshot) {
      await restoreSnapshot(worktree, dir, snapshot)
      await discard()
      return
    }
    if (await rebaseInProgress(worktree)) {
      const abort = await run(worktree, 'rebase', '--abort')
      if (abort.code !== 0) await git(worktree, 'reset', '-q', '--hard', base)
    }
    if (await git(worktree, 'branch', '--show-current') !== branch) {
      await git(worktree, 'checkout', '-q', '-f', branch)
    }
    if (await worktreeHead(worktree) !== base) {
      await git(worktree, 'reset', '-q', '--hard', base)
    }
  }
  const conflict = async (conflicts: string[], detail?: string): Promise<WorktreeRebaseOutcome> => {
    // Until this succeeds the snapshot is the only copy of the changes, so it must outlive a failure.
    await rollback()
    return { ...outcome, status: 'conflict', behind, conflicts: [...new Set(conflicts)].sort(), ...(detail && { detail }) }
  }
  try {
    if (hasChanges) await git(worktree, 'reset', '-q', '--hard', 'HEAD')
    const args = ['rebase', target, '--empty=drop']
    try {
      if (holdProcess) await runLockedGit(worktree, args, holdProcess)
      else await git(worktree, ...args)
    } catch (error) {
      if (!(error instanceof GitCommandError) || error.transient) throw error
      const stopped = await unmergedPaths(worktree)
      return conflict([...await mergeConflicts(worktree, target, base), ...stopped, ...await untrackedCollisions(worktree, untracked, target)])
    }
    const head = await worktreeHead(worktree)
    if (!snapshot) return { ...outcome, status: 'rebased', behind, head, conflicts: [] }
    const collisions = await untrackedCollisions(worktree, untracked, head)
    if (collisions.length) return conflict(collisions)
    await persistAsync(dir, { 'state.json': { ...snapshot, phase: 'rebased' } })
    const staged = await applySnapshotPatch(worktree, join(dir, INDEX_PATCH))
    if (staged.code !== 0) return conflict(await unmergedPaths(worktree), 'Could not safely replay the staged changes.')
    const stagedTree = await git(worktree, 'write-tree')
    const applied = await applySnapshotPatch(worktree, join(dir, WORKTREE_PATCH))
    const marked = await unmergedPaths(worktree)
    // Keep conflict markers only when they do not replace a separate staged version.
    const stagedPaths = new Set(changes.filter(change => change.index !== ' ' && change.index !== '?').map(change => change.path))
    if (applied.code !== 0 && (!marked.length || /^error:/m.test(applied.stderr) || marked.some(path => stagedPaths.has(path)))) {
      return conflict(marked, 'Could not safely replay the unstaged changes.')
    }
    // Three-way apply stages clean results. Restore only those index entries to the staged layer.
    const replayed = splitZ(await git(worktree, 'diff', '--cached', '--name-only', '--no-renames', '--diff-filter=u', '-z', stagedTree, '--'))
    await restoreStaged(worktree, stagedTree, replayed)
    for (const { path, kind } of entries) {
      const copy = join(dir, 'files', path)
      if (kind === 'detached') await restoreDetached(worktree, path, copy)
      if (kind !== 'untracked' && kind !== 'directory') continue
      if (kind === 'directory' && await diskEntry(worktreeFile(worktree, path))) return conflict([path])
      try { await restoreCopy(worktree, path, copy) } catch { return conflict([path]) }
    }
    if (marked.length) await preserveCopies(dir, copies)
    const binary = marked.length ? await binaryConflicts(worktree) : []
    await discard()
    return { ...outcome, status: 'rebased', behind, head, conflicts: marked.sort(), ...(marked.length && { binary, copies }) }
  } catch (error) {
    if (error instanceof GitCommandError && error.transient || !(error instanceof TicketError) || error.code === 'delivery_deferred') {
      await rollback()
      throw error
    }
    return conflict(await mergeConflicts(worktree, target, base), error.message)
  }
}

export async function runLockedGit(cwd: string, args: string[], holdProcess: (pid: number) => void | Promise<void>,
  signal?: AbortSignal) {
  signal?.throwIfAborted()
  const gitArgs = [...withCheckoutWorkersLimit(args)]
  // Git waits for the lock to record its process tree before touching the repository.
  const shell = posixGateShell()
  const options: SpawnOptions = { cwd, detached: process.platform !== 'win32', windowsHide: true, env: { ...process.env, LC_ALL: 'C' },
    stdio: ['pipe', 'ignore', 'pipe'] }
  const { child, gated, release } = shell ? (() => {
    const child = spawnShellProcess(shell, ['-c', 'IFS= read -r start && [ "$start" = start ] && exec git "$@"', 'integration', ...gitArgs], options)
    return { child, gated: true, release: () => releaseProcessGate(child, 'git') }
  })() : await spawnWindowsGated('git', gitArgs, options, { work: 'git', beforeFallback: () => signal?.throwIfAborted() })
  boundWindowsOutputDrain(child)
  const closed = once(child, 'close').catch(() => [null])
  let stderr = ''
  // Keep the tail, where Git reports fatal errors after progress output.
  child.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-16 * 1024) })
  child.stdin?.on('error', () => {})
  try {
    if (child.pid) {
      try { await holdProcess(child.pid) } catch (error) {
        if (gated || !childHasExited(child)) throw error
      }
    }
    release()
    const [code] = await closed
    if (code !== 0) throw new GitCommandError(args[0], stderr)
  } catch (error) {
    child.stdin?.end()
    await closed
    throw error
  }
}

export async function openIntegration(ws: string, project: string, worktree: string, holdProcess: (pid: number) => void | Promise<void>,
  signal?: AbortSignal, branch?: string, occupancyOptions?: BranchOccupancyCheckOptions) {
  const { checkout, defaultBranch } = await resolveProjectAsync(ws, project)
  const targetBranch = branch ?? defaultBranch
  const target = `refs/heads/${targetBranch}`
  const onDefault = targetBranch === defaultBranch
  const targetHead = async () => (await requireLocalBranchAsync(checkout, targetBranch, signal)).head
  const commonDir = (path: string) => git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir').then(nativeRealpathAsync)
  const repository = await commonDir(checkout)
  const repositoryInfo = await stat(repository, { bigint: true })
  const checkRepository = async () => {
    const [targetDir, candidateDir, info] = await Promise.all([commonDir(checkout), commonDir(worktree), stat(repository, { bigint: true })])
    if (targetDir !== repository || candidateDir !== repository || info.dev !== repositoryInfo.dev || info.ino !== repositoryInfo.ino) {
      throw new TicketError('worktree_mismatch', 'The delivery repository changed.')
    }
  }
  const integrationCheckout = async (incomingPaths: readonly string[]) => {
    const occupied = (await requireLocalBranchAsync(checkout, targetBranch, signal)).worktree
    const path = onDefault ? checkout : occupied && await diskEntry(occupied) ? occupied : null
    if (path) {
      // The shared checkout may belong to a person. Never abort their merge or rebase.
      await checkGitLocks(await git(path, 'rev-parse', '--absolute-git-dir'))
      const [operating, currentBranch, dirtyPaths] = await Promise.all([
        gitOperationInProgressAsync(path),
        git(path, 'branch', '--show-current'),
        listDirtyPaths(path),
      ])
      if (operating) {
        throw new CheckoutNotReadyError({
          reason: 'git_operation_in_progress',
          branch: targetBranch,
          message: formatCheckoutNotReady('git_operation_in_progress', targetBranch),
        })
      }
      if (currentBranch !== targetBranch) {
        throw new CheckoutNotReadyError({
          reason: 'wrong_branch',
          branch: targetBranch,
          currentBranch,
          message: formatCheckoutNotReady('wrong_branch', targetBranch, [], currentBranch),
        })
      }
      const overlap = pathsOverlap(incomingPaths, dirtyPaths)
      if (overlap.length) {
        throw new CheckoutNotReadyError({
          reason: 'dirty_overlap',
          branch: targetBranch,
          paths: overlap,
          message: formatCheckoutNotReady('dirty_overlap', targetBranch, overlap),
        })
      }
    }
    return path
  }
  const contains = async (head: string, commit: string) => await git(checkout, 'merge-base', head, commit) === commit
  const runIntegrationGit = (cwd: string, args: string[]) => runLockedGit(cwd, args, holdProcess, signal)
  // A rebase can finish before its receipt is durable. Prove the current tip came from the saved candidate.
  const isRebasedCandidate = async (branch: string, head: string, candidate: string) => {
    const log = await git(worktree, 'reflog', 'show', '-2', '--format=%H %gs', `refs/heads/${branch}`)
    const [latest, previous] = log.split('\n')
    return latest?.startsWith(`${head} rebase (finish):`) && previous?.startsWith(`${candidate} `)
  }
  return {
    targetBranch, targetHead,
    async contains(sha: string) {
      const local = await localBranchAsync(checkout, targetBranch, signal)
      return !!local && contains(local.head, sha)
    },
    async matches(sha: string, branch: string) {
      return !await dirty(worktree) && await git(worktree, 'branch', '--show-current') === branch && await worktreeHead(worktree) === sha
    },
    async rebase(candidate: string, before: string, branch: string, validate: () => Promise<void>) {
      await checkRepository()
      if (await targetHead() !== before) throw new TicketError('delivery_deferred', `Branch '${targetBranch}' changed before rebase.`)
      await assertCandidate(worktree, candidate, branch)
      await validate()
      try {
        await runIntegrationGit(worktree, ['rebase', before])
      } catch (error) {
        signal?.throwIfAborted()
        let conflicts: string[]
        try { conflicts = await unmergedPaths(worktree) }
        catch { conflicts = [] }
        try { if (await rebaseInProgress(worktree)) await runIntegrationGit(worktree, ['rebase', '--abort']) } catch {
          if (conflicts.length) throw new RebaseConflict('Rebase failed and could not be aborted.', conflicts)
        }
        if (conflicts.length) throw new RebaseConflict(`Worktree could not be rebased onto '${targetBranch}'.`, conflicts)
        throw error
      }
      const head = await worktreeHead(worktree)
      if (head !== candidate && !await isRebasedCandidate(branch, head, candidate)) {
        throw new TicketError('candidate_changed', 'The worktree changed during rebase.')
      }
      await assertCandidate(worktree, head, branch)
      return head
    },
    // Returns the managed worktree to the candidate's tracked content after a failed gate. Files written by
    // the failed command are discarded; ignored dependency and runtime data stay. The result must satisfy:
    // managed branch, HEAD === candidate and an empty `git status --porcelain -unormal`.
    async restore(candidate: string, branch: string, gateFailed = false, expectedHead?: string | null) {
      await checkRepository()
      const current = await git(worktree, 'branch', '--show-current')
      const rebaseActive = await rebaseInProgress(worktree)
      if (current !== branch && (current || !rebaseActive)) return false
      if (!rebaseActive && !gateFailed && await dirty(worktree)) return false
      if (rebaseActive) await runIntegrationGit(worktree, ['rebase', '--abort'])
      if (await managedBranch(worktree) !== branch) return false
      const head = await worktreeHead(worktree)
      if (expectedHead !== undefined && head !== candidate && head !== expectedHead &&
          (expectedHead !== null || !await isRebasedCandidate(branch, head, candidate))) return false
      if (gateFailed) {
        // A failed gate may have left the worktree rebased, dirty or both. `reset --merge` keeps
        // overlapping edits, `reset --mixed` keeps every edit, and neither removes untracked output,
        // so finish with a hard reset and a clean of untracked files regardless of the entry state.
        await runIntegrationGit(worktree, ['reset', '--hard', candidate])
        // CI can create nested repositories; one -f deliberately leaves those directories behind.
        await runIntegrationGit(worktree, ['clean', '-ffd'])
      } else if (head !== candidate) await runIntegrationGit(worktree, ['reset', '--keep', candidate])
      return await git(worktree, 'branch', '--show-current') === branch && !await dirty(worktree) && await worktreeHead(worktree) === candidate
    },
    async apply(sha: string, before: string, branch: string) {
      await checkRepository()
      const initialLocal = await requireLocalBranchAsync(checkout, targetBranch, signal)
      if (await isBranchWriteOccupied(repository, targetBranch, initialLocal.worktree, occupancyOptions)) {
        throw new BranchBusyError(targetBranch)
      }
      if (initialLocal.head !== before) throw new TicketError('delivery_deferred', `Branch '${targetBranch}' changed during verification.`)
      if (!await contains(sha, before)) throw new TicketError('delivery_deferred', `Branch '${targetBranch}' cannot fast-forward to the tested commit.`)
      await assertCandidate(worktree, sha, branch)
      const incomingPaths = await listIncomingPaths(worktree, before, sha)
      const path = await integrationCheckout(incomingPaths)
      const latestLocal = await requireLocalBranchAsync(checkout, targetBranch, signal)
      if (await isBranchWriteOccupied(repository, targetBranch, latestLocal.worktree, occupancyOptions)) {
        throw new BranchBusyError(targetBranch)
      }
      if (latestLocal.head !== before) throw new TicketError('delivery_deferred', `Branch '${targetBranch}' changed during verification.`)
      try {
        if (path) await runIntegrationGit(path, ['merge', '--ff-only', '--no-overwrite-ignore', sha])
        else await runIntegrationGit(checkout, ['update-ref', target, sha, before])
      } catch (error) {
        if (await targetHead() !== before) throw new TicketError('delivery_deferred', `Branch '${targetBranch}' changed during integration.`)
        if (path && error instanceof GitCommandError && /Local changes would be overwritten|Uncommitted changes prevent this operation/i.test(error.message)) {
          const dirtyPaths = await listDirtyPaths(path).catch(() => [])
          const overlap = pathsOverlap(incomingPaths, dirtyPaths)
          throw new CheckoutNotReadyError({
            reason: 'dirty_overlap',
            branch: targetBranch,
            paths: overlap,
            message: formatCheckoutNotReady('dirty_overlap', targetBranch, overlap),
          })
        }
        throw error
      }
      if (await targetHead() !== sha) throw new TicketError('delivery_deferred', `Branch '${targetBranch}' changed during integration.`)
    },
  }
}

export async function commitIsMerged(checkout: string, branch: string, commit: string): Promise<boolean> {
  const { head } = await requireLocalBranchAsync(checkout, branch)
  const result = await runGit(checkout, ['merge-base', '--is-ancestor', commit, head])
  if (result.code > 1) throw new GitCommandError('merge-base', result.stderr)
  return result.code === 0
}

export async function cleanupWorktree(manager: ProjectManager, project: string, id: string,
  expected: { branch?: string; head?: string; mergedBranch?: string; discard?: true; retainChangesAt?: string; recovery?: { kind: 'registered' | 'leftover'; path: string } }): Promise<string | null> {
  const { checkout, bootstrap } = await resolveProjectAsync(manager.workspaceRoot, project)
  const { head, mergedBranch } = expected
  const slot = await manager.readPoolSlotAsync(id)
  const safeToRemove = async (path: string) => {
    if (await onlyBootstrapChanges(checkout, path, bootstrap)) return true
    if (!expected.retainChangesAt || head) return false
    // Direct close releases the checkout, but preserves staged, unstaged and untracked work.
    const changes = await uncommittedPaths(path)
    if (!changes.length) return false
    const dir = join(expected.retainChangesAt, randomUUID())
    const base = await worktreeHead(path)
    const entries = await takeSnapshot(path, dir, changes)
    await persistAsync(dir, { 'state.json': { head: base, entries, savedIndex: true } })
    return await worktreeHead(path) === base && await managedBranch(path) === expected.branch
  }
  if (!slot) {
    const branch = await manager.removeTicketWorktree(project, id, expected.branch, head, expected.recovery, bootstrap || expected.retainChangesAt ? safeToRemove : undefined)
    return retainWorktreeBranch(checkout, branch, mergedBranch, head)
  }
  const branch = expected.branch
  if (slot.project !== project || !branch?.startsWith('wrenyard/') || slot.occupied_by && slot.occupied_by.branch !== branch) {
    throw new TicketError('worktree_mismatch', 'The pool slot does not match the ticket branch.')
  }
  if (expected.discard || slot.created_at === null) {
    await manager.destroyPoolSlot(slot)
    return retainWorktreeBranch(checkout, branch, mergedBranch, head)
  }
  const { path, branch: registeredBranch } = await manager.resolvePoolCheckout(slot)
  const parked = registeredBranch === poolParkingBranch(slot.id)
  // A retry can find the slot already detached or parked after an interrupted cleanup.
  if (registeredBranch && !parked && (registeredBranch !== branch || !slot.occupied_by)) {
    throw new TicketError('worktree_mismatch', 'The pool slot branch changed before cleanup.')
  }
  if (head) await assertCandidate(path, head, parked ? undefined : registeredBranch)
  else if (!await safeToRemove(path)) throw new TicketError('dirty_worktree', 'Uncommitted work remains in the pool checkout.')
  if (slot.occupied_by) {
    await abortControlledSequencer(path, { preserveTicketSnapshot: false })
    await git(path, 'checkout', '--force', '--detach')
  }
  const retained = await retainWorktreeBranch(checkout, branch, mergedBranch, head)
  if (await manager.poolSlotShouldRetire(slot)) await manager.destroyPoolSlot(slot)
  else if (slot.occupied_by) await manager.releasePoolSlot(slot)
  return retained
}

export async function retainWorktreeBranch(checkout: string, branch: string, mergedBranch?: string, head?: string): Promise<string | null> {
  const local = await localBranchAsync(checkout, branch)
  if (!local) return null
  if (!mergedBranch || local.worktree || head && local.head !== head) return branch
  const target = await localBranchAsync(checkout, mergedBranch)
  if (!target) return branch
  const merged = await runGit(checkout, ['merge-base', '--is-ancestor', local.head, target.head])
  if (merged.code > 1) throw new GitCommandError('merge-base', merged.stderr)
  if (merged.code !== 0) return branch
  const current = await localBranchAsync(checkout, branch)
  if (!current || current.worktree || current.head !== local.head) return current ? branch : null
  // Check both refs in the same transaction. A moving branch or target invalidates the ancestry check.
  const input = `verify refs/heads/${mergedBranch} ${target.head}\ndelete refs/heads/${branch} ${local.head}\n`
  const deletion = await runGit(checkout, ['update-ref', '--stdin'], { input, work: 'git' })
  if (deletion.code === 0) return null
  const remaining = await localBranchAsync(checkout, branch)
  if (!remaining) return null
  if (remaining.head !== local.head || (await localBranchAsync(checkout, mergedBranch))?.head !== target.head) return branch
  throw new GitCommandError('update-ref', deletion.stderr)
}
