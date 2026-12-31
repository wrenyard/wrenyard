import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { access, lstat, mkdir, open, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { hostname as osHostname } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { stringify } from 'yaml'
import { isPortablePathSegment, resolveWrenyardStateRoot } from '@wrenyard/paths'
import { isNonLocalBranch, type ReadScope } from '@wrenyard/protocol/common'
import { loadWorktreeRootConfig } from '../../config/reader.mts'
import { configuredWorktreeRoots, managedWorktreeRoots, managedWorktreeRootsAsync, matchesWorktreePath, nativeRealpath, nativeRealpathAsync, resolveWorktreeRoot, sameResolvedPath, type ManagedWorktreeRoot, type WorktreeRootConfig } from '../../config/worktree-roots.mts'
import { publishGitBranchUpdated } from '../../events/event-bus.mts'
import { canonicalizeNearestExisting } from '../workspace/file-io.mts'
import { WORKTREE_METADATA_DIR } from '../storage/legacy-state.mts'
import { discoverProjects, discoverProjectsAsync, findProject as findFmprojProject, invalidateProjectCache, resolveHostPath } from './loader.mts'
import { hostVisibleProjects, isProjectVisible } from './visibility.mts'
import {
  GitRepository,
  VcsError,
  runGit,
  type GitCommitFilesResult,
  type GitDiffOptions,
  type GitStatus,
} from '../vcs/index.mts'
import { invalidateWorktreeReads, reserveWorktree, RouterStateStore, worktreeRevision } from '../router/state-store.mts'
import { SingleFlight } from '../vcs/single-flight.mts'
import { TicketBoard } from '../ticket/store.mts'
import { persistAsync } from '../ticket/persistence.mts'
import { TicketError } from '../ticket/types.mts'
import { GitCommandError } from './git-failure.mts'
import { cleanupWorktreeProcesses } from '../resources/worktree-processes.mts'
import { listWorkerTemps, removeWorkerTemp } from './worker-temp.mts'
import { localBranchAsync } from './local-branch.mts'
import { branchOccupancyRegistry, type BranchOccupancyRegistry } from './branch-occupancy.mts'
import {
  isPoolParkingBranch,
  isPoolSlotOccupied,
  isPoolSlotQuarantined,
  normalizeWorktreeMetadataForCompare,
  parseWorktreeMetadataRecord,
  poolParkingBranch,
  resolveWorktreeOwnership,
  type BranchOwnership,
  type CheckoutPlan,
  type LegacyPoolOccupant,
  type PersistedPoolSlot,
  type PersistedWorktreeMetadata,
  type WorktreeLease,
  type WorktreeLeasePhase,
  type WorktreeOwner,
  type WorktreeQuarantineRecord,
} from './checkout-plan.mts'
import { cowWorktreeAdd, defaultCowRuntime, finishCowCheckout, planCowCheckout, prewarmCaches, type CheckoutTarget, type CowCheckoutPlan, type CowRuntime } from './worktree-cow.mts'
import type {
  ProjectDetail,
  ProjectEntry,
  ProjectGitPullResult,
  ProjectGitPushResult,
  ProjectManagerOptions,
  ProjectNode,
  ProjectOverview,
  ProjectRegisterResult,
  WorktreeBaseRestore,
  WorktreeCreateResult,
  WorktreeDirtyDetails,
  WorktreeDirtyFile,
  WorktreeInfo,
  WorktreeMergeCommit,
  WorktreeMergeResult,
  WorktreeRebaseCommit,
  WorktreeRebaseResult,
  WorktreeRemoteCheck,
  WorktreeRemoveResult,
  WorktreeUntrackedContent,
} from './types.mts'

export type {
  ProjectDetail,
  ProjectEntry,
  ProjectGitPullResult,
  ProjectGitPushResult,
  ProjectManagerOptions,
  ProjectOverview,
  WorktreeCreateResult,
  WorktreeInfo,
  WorktreeMergeResult,
  WorktreeRebaseResult,
  WorktreeRemoveResult,
} from './types.mts'

export {
  isPoolParkingBranch,
  isPoolSlotOccupied,
  isPoolSlotQuarantined,
  poolParkingBranch,
  resolveWorktreeOwnership,
  type BranchOwnership,
  type CheckoutPlan,
  type WorktreeLease,
  type WorktreeLeasePhase,
  type WorktreeOwner,
  type WorktreeQuarantineRecord,
} from './checkout-plan.mts'

/** Metadata recorded per managed worktree in the worktree metadata directory. */
export type WorktreeMetadata = PersistedWorktreeMetadata

export type PoolOccupant = LegacyPoolOccupant

export type PoolSlot = PersistedPoolSlot

export const WORKTREE_ID_RE = /^[A-Za-z0-9_-]{8}$/u
const MANAGED_WORKTREE_BRANCH_PREFIX = 'wrenyard/'
const PROJECT_ID_SEGMENT_RE = /^[A-Za-z0-9._-]+$/u
const DIRTY_TEXT_LIMIT = 64 * 1024
const creatingWorktrees = new Set<string>()
const worktreeReads = new Map<string, Set<Promise<void>>>()
const WORKTREE_READ_CONCURRENCY = 2
const WORKTREE_LIST_TTL_MS = 5_000

interface CreateWorktreeOptions {
  id?: string
  startRef?: string
  recover?: boolean
  occupant?: PoolOccupant
  signal?: AbortSignal
}

function isSafeStateRootDescendant(stateRoot: string, candidate: string, leafType: 'directory' | 'file'): boolean {
  const rel = relative(stateRoot, resolve(candidate))
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false

  try {
    const rootStats = lstatSync(stateRoot)
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return false
    const components = rel.split(sep)
    let current = stateRoot
    for (let index = 0; index < components.length; index += 1) {
      current = join(current, components[index] as string)
      const stats = lstatSync(current)
      const leaf = index === components.length - 1
      if (stats.isSymbolicLink()) return false
      if (!leaf && !stats.isDirectory()) return false
      if (leaf && (leafType === 'directory' ? !stats.isDirectory() : !stats.isFile())) return false
    }
    return true
  } catch {
    return false
  }
}

async function pathExists(path: string): Promise<boolean> {
  try { await access(path); return true } catch { return false }
}

async function worktreeEntryAsync(path: string) {
  try { return await lstat(path) } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
  }
}

async function safeMetadataFile(stateRoot: string, candidate: string): Promise<boolean> {
  const rel = relative(stateRoot, resolve(candidate))
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
  try {
    let current = stateRoot
    if (!(await lstat(current)).isDirectory()) return false
    const parts = rel.split(sep)
    for (const part of parts.slice(0, -1)) {
      current = join(current, part)
      if (!(await lstat(current)).isDirectory()) return false
    }
    return (await lstat(join(current, parts.at(-1)!))).isFile()
  } catch {
    return false
  }
}

function worktreeEntry(path: string) {
  try {
    return lstatSync(path, { throwIfNoEntry: false })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error
    return undefined
  }
}

const UNTRACKED_TEXT_LIMIT = 8 * 1024
const UNTRACKED_LARGE_LIMIT = 64 * 1024
/** Target commits reported for one failed rebase, capped so the result stays bounded. */
const REBASE_CONFLICT_COMMIT_LIMIT = 20

/** A project registration/host configuration failure carrying a machine-readable `code`. */
export class ProjectConfigError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ProjectConfigError'
    this.code = code
  }
}

export function wrenyardWorkspaceFromEnv(): string | null {
  const workspace = process.env.WRENYARD_WORKSPACE?.trim()
  return workspace ? resolve(workspace) : null
}

/**
 * Read all managed worktree metadata and return a map from absolute
 * worktree path to the registered project id. Equivalent to iterating
 * every JSON file in the worktree metadata directory.
 */
export function listAllManagedWorktreePaths(stateRoot: string): Map<string, string> {
  const root = join(stateRoot, 'worktrees', WORKTREE_METADATA_DIR)
  if (!existsSync(root)) return new Map()
  const result = new Map<string, string>()
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const metadataPath = join(root, entry.name)
    try {
      const metadata = JSON.parse(readFileSync(metadataPath, 'utf-8')) as { id?: unknown; project?: unknown; path?: unknown }
      if (typeof metadata.id === 'string' && typeof metadata.project === 'string' && typeof metadata.path === 'string') {
        result.set(resolve(metadata.path), metadata.project)
      }
    } catch {
      // skip invalid metadata files
    }
  }
  return result
}

export class ProjectManager {
  readonly workspaceRoot: string
  readonly stateRoot: string

  private readonly worktreeLists = new Map<string, { key: string; expires: number; trees: WorktreeInfo[] }>()
  private readonly worktreeFlights = new SingleFlight()
  private readonly readWorktreeConfig: () => WorktreeRootConfig | undefined
  private readonly hostname: string
  private readonly isRetiring: (id: string) => boolean
  private readonly idGenerator: () => string
  readonly gitBin: string
  /** Copy-on-write support of new worktrees; the Router's pool synchronization shares it. */
  readonly cow: CowRuntime

  constructor(options: ProjectManagerOptions = {}) {
    const workspaceRoot = options.workspaceRoot?.trim() || wrenyardWorkspaceFromEnv()
    if (!workspaceRoot) throw new Error('WRENYARD_WORKSPACE is not set')

    this.workspaceRoot = resolve(workspaceRoot)
    this.stateRoot = resolve(options.stateRoot?.trim() || resolveWrenyardStateRoot())
    this.readWorktreeConfig = options.readWorktreeConfig ?? (() => loadWorktreeRootConfig())
    this.isRetiring = options.isRetiring ?? (() => false)
    this.hostname = options.hostname?.trim() || osHostname()
    this.idGenerator = options.idGenerator ?? (() => randomBytes(4).toString('hex'))
    this.gitBin = options.gitBin ?? 'git'
    this.cow = { ...defaultCowRuntime(this.gitBin), ...options.cow }
  }

  listProjects(fmprojProjects = discoverProjects(this.workspaceRoot)): ProjectEntry[] {
    const projects: ProjectEntry[] = []
    for (const [projectId, node] of fmprojProjects) {
      const project = this.projectEntryFromFmproj(projectId, node)
      if (project) {
        projects.push(project)
      }
    }

    return projects
  }

  /** `host` (default) keeps the projects registered on this device; `workspace` keeps every project of the workspace. */
  visibleProjectNodes(scope: ReadScope = 'host', projects = discoverProjects(this.workspaceRoot)): ProjectNode[] {
    const visible = hostVisibleProjects(projects, this.hostname)
    const nodes = [...projects.values()]
    return scope === 'workspace' ? nodes : nodes.filter(node => isProjectVisible(node.id, visible))
  }

  /** Whether the project is registered on this device; the catalog reports it for every project with `scope: 'workspace'`. */
  isProjectOnHost(id: string, projects = discoverProjects(this.workspaceRoot)): boolean {
    return isProjectVisible(id, hostVisibleProjects(projects, this.hostname))
  }

  isNoWorktree(projectName: string): boolean {
    return this.getProject(projectName).noWorktree === true
  }

  private resolvePathFromFmproj(projectName: string): string | null {
    const hostname = this.hostname
    discoverProjects(this.workspaceRoot)
    if (hostname) {
      const node = findFmprojProject(projectName)
      if (node) {
        const path = resolveHostPath(node.config.hosts, hostname)
        if (path) return resolve(path)
        return null
      }
    }
    return null
  }

  resolveBasePath(projectName: string): string {
    const fmprojPath = this.resolvePathFromFmproj(projectName)
    if (fmprojPath) return fmprojPath
    return this.getProject(projectName).path
  }

  getProject(name: string, fmprojProjects = discoverProjects(this.workspaceRoot)): ProjectEntry {
    const projectName = name.trim()
    if (!projectName) throw new Error('project is required')

    const fmprojProject = fmprojProjects.get(projectName)
    if (!fmprojProject) {
      throw new Error(`Project '${projectName}' is not registered`)
    }

    const fmprojEntry = this.projectEntryFromFmproj(projectName, fmprojProject)
    if (fmprojEntry) return fmprojEntry

    const projectFile = relative(this.workspaceRoot, fmprojProject.file).replace(/\\/gu, '/')
    throw new Error(
      `Project '${projectName}' has no host path configured for ${this.hostname}. ` +
      `Add it to ${projectFile} hosts.` +
      hostMappingHint(this.hostname),
    )
  }

  findProject(name: string, fmprojProjects = discoverProjects(this.workspaceRoot)): ProjectEntry | null {
    const projectName = name.trim()
    if (!projectName) return null

    const fmprojProject = fmprojProjects.get(projectName)
    const fmprojEntry = fmprojProject ? this.projectEntryFromFmproj(projectName, fmprojProject) : null
    if (fmprojEntry) return fmprojEntry

    return null
  }

  /**
   * Check if a project exists in `.wyproj` (or legacy `.fmproj`) discovery but has no host path
   * for the current device. Used to distinguish unknown project from
   * known project not available on this device.
   */
  hasProjectButNoLocalCheckout(projectName: string): boolean {
    const node = discoverProjects(this.workspaceRoot).get(projectName.trim())
    if (!node) return false
    return resolveHostPath(node.config.hosts, this.hostname) === null
  }

  findProjectByPath(path: string): ProjectEntry | null {
    const target = normalizePath(path)
    const projects = this.listProjects()
    return projects.find((project) => normalizePath(project.path) === target) ?? null
  }

  private projectEntryFromFmproj(projectName: string, node: ProjectNode): ProjectEntry | null {
    const hostPath = resolveHostPath(node.config.hosts, this.hostname)
    if (!hostPath) return null
    return {
      name: projectName,
      path: resolve(hostPath),
      ...(node.config.displayName ? { displayName: node.config.displayName } : {}),
      ...(node.config.delivery ? { delivery: node.config.delivery } : {}),
      ...(node.config.git?.remote ? { gitRemote: node.config.git.remote } : {}),
      ...(node.config.git?.default_branch ? { defaultBranch: node.config.git.default_branch } : {}),
      ...(!node.config.git ? { noWorktree: true } : {}),
      ...(node.config.worktree?.pool !== undefined ? { worktreePool: node.config.worktree.pool } : {}),
      ...(node.config.worktree?.poolInvalid ? { worktreePoolInvalid: true } : {}),
      ...(node.config.worktree?.estimatedSizeMb !== undefined ? { worktreeEstimatedSizeMb: node.config.worktree.estimatedSizeMb } : {}),
      ...(node.config.worktree?.prewarm ? { prewarm: node.config.worktree.prewarm } : {}),
      implicit: false,
    }
  }

  status(target: { project: string; worktree_id?: string }): Promise<GitStatus>
  status(projectName?: string, signal?: AbortSignal): Promise<ProjectOverview[] | ProjectDetail>
  async status(arg?: string | { project: string; worktree_id?: string }, signal?: AbortSignal): Promise<ProjectOverview[] | ProjectDetail | GitStatus> {
    if (arg && typeof arg === 'object') {
      return new GitRepository(await this.resolveCheckoutCwd(arg)).status()
    }

    const projects = await discoverProjectsAsync(this.workspaceRoot)
    const name = arg?.trim()
    if (name) {
      const project = this.getProject(name, projects)
      return { name: project.name, path: project.path, worktrees: await this.readProjectWorktrees(project, signal) }
    }

    const entries = this.listProjects(projects)
    const gitProjects = new Set(entries.filter(project => !project.noWorktree).map(project => project.name))
    const counts = new Map<string, number>()
    if (gitProjects.size) {
      const roots = await this.managedWorktreeRootsAsync()
      for (const metadata of await this.listWorktreeMetadataAsync()) {
        signal?.throwIfAborted()
        if (gitProjects.has(metadata.project) && await this.existingMetadataDirectoryAsync(metadata, roots)) {
          counts.set(metadata.project, (counts.get(metadata.project) ?? 0) + 1)
        }
      }
    }
    return entries.map(project => ({ name: project.name, path: project.path, worktree_count: counts.get(project.name) ?? 0 }))
  }

  /** The Router can read the branch for a single managed tree without scanning its siblings. */
  async worktreeBranch(project: string, id: string): Promise<string | null> {
    const metadata = await this.readWorktreeMetadataAsync(id)
    if (metadata?.project !== project || !await this.existingMetadataDirectoryAsync(metadata)) return null
    return this.attachedBranch(metadata.path)
  }

  async listWorktrees(projectName: string, signal?: AbortSignal): Promise<WorktreeInfo[]> {
    const projects = await discoverProjectsAsync(this.workspaceRoot)
    return this.readProjectWorktrees(this.getProject(projectName, projects), signal)
  }

  private async readProjectWorktrees(project: ProjectEntry, signal?: AbortSignal): Promise<WorktreeInfo[]> {
    if (project.noWorktree) return []

    const revision = worktreeRevision(this.workspaceRoot, project.name)
    const key = JSON.stringify([project.name, project.path, revision])
    return this.worktreeFlights.run(key, signal, run => this.scanProjectWorktrees(project, revision, run))
  }

  private async scanProjectWorktrees(project: ProjectEntry, revision: number, signal: AbortSignal): Promise<WorktreeInfo[]> {
    const roots = await this.managedWorktreeRootsAsync()
    const metadata = (await this.listWorktreeMetadataAsync(project.name)).sort((a, b) => a.id.localeCompare(b.id))
    const checkout = await normalizePathAsync(project.path)
    // Recheck membership and directory safety even when the Git results are still fresh.
    const key = JSON.stringify([revision, checkout, metadata])
    const cached = this.worktreeLists.get(project.name)
    const hit = cached?.key === key && cached.expires > Date.now() ? cached : undefined
    const previous = new Map(hit?.trees.map(tree => [tree.id, tree]))
    const results: (WorktreeInfo | undefined)[] = new Array(metadata.length)
    let next = 0
    const read = async () => {
      while (next < metadata.length && !signal.aborted) {
        const index = next++
        const tree = metadata[index]
        if (await this.existingMetadataDirectoryAsync(tree, roots)) {
          results[index] = previous.get(tree.id) ?? await this.describeWorktree(checkout, tree, signal)
        }
      }
    }
    await Promise.all(Array.from({ length: WORKTREE_READ_CONCURRENCY }, read))
    signal.throwIfAborted()
    const trees = results.filter(result => result !== undefined)
    if (revision === worktreeRevision(this.workspaceRoot, project.name)) {
      this.worktreeLists.set(project.name, { key, expires: hit?.expires ?? Date.now() + WORKTREE_LIST_TTL_MS, trees })
    }
    return trees
  }

  assertWorktreeSupported(projectName: string, projects = discoverProjects(this.workspaceRoot)): void {
    // Static capability also applies to registered projects without a local host mapping.
    const name = projectName.trim()
    const project = projects.get(name)
    if (project && !project.config.git) {
      throw new ProjectConfigError('worktree_unsupported_group', `项目 ${name} 没有声明自己的 Git 仓库（git 配置），是纯分组或非 Git 项目，不支持 worktree 配置和命令。请对其下的 Git 子项目操作。`)
    }
  }

  async assertWorktreeGitRoot(projectName: string, signal?: AbortSignal): Promise<ProjectEntry> {
    const projects = await discoverProjectsAsync(this.workspaceRoot)
    this.assertWorktreeSupported(projectName, projects)
    const project = this.getProject(projectName, projects)
    try {
      const root = await this.gitAsync(project.path, ['rev-parse', '--show-toplevel'], { signal })
      const [top, checkout] = await Promise.all([nativeRealpathAsync(root.trimEnd()), nativeRealpathAsync(project.path)])
      if (sameResolvedPath(top, checkout)) return project
    } catch {
      // A missing checkout or failed Git probe has the same capability error.
      signal?.throwIfAborted()
    }
    throw new ProjectConfigError('worktree_not_git_root', `项目 ${project.name} 在本机的路径不是 Git 仓库根目录，不能创建 worktree。`)
  }

  async withWorktreeLock<T>(project: string, signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
    const lock = await new RouterStateStore(this.workspaceRoot).acquireDeliveryLock(project, signal)
    try {
      signal?.throwIfAborted()
      return await action()
    } finally { await lock.release() }
  }

  async createWorktree(projectName: string, branch?: string, options: CreateWorktreeOptions = {}): Promise<WorktreeCreateResult> {
    // Check capability before creating a directory or touching Git registrations.
    const project = await this.assertWorktreeGitRoot(projectName, options.signal)
    const id = options.id
      ? validateWorktreeId(options.id)
      : await this.allocateWorktreeId(project.name, await this.managedWorktreeRootsAsync(), project.path, options.signal)
    const branchName = branch?.trim() ? validateManagedBranchName(branch.trim()) : `${MANAGED_WORKTREE_BRANCH_PREFIX}${id}`
    const creationKey = this.worktreeMetadataPath(id)
    if (creatingWorktrees.has(creationKey)) throw new Error(`Worktree '${id}' is already being created`)
    creatingWorktrees.add(creationKey)
    try {
      return await this.createWorktreeAtId(project, id, branchName, options)
    } finally { creatingWorktrees.delete(creationKey) }
  }

  private async createWorktreeAtId(project: ProjectEntry, id: string, branchName: string, options: CreateWorktreeOptions): Promise<WorktreeCreateResult> {
    const { signal } = options
    const targetPath = this.worktreePath(id, project.name)
    let metadata: WorktreeMetadata | PoolSlot | null = null
    let hasMetadata = false
    let slot: PoolSlot | undefined
    let roots: ManagedWorktreeRoot[] = []
    let managed: ManagedWorktreeRoot[] = []
    let worktreePath = targetPath
    let recorded = false
    let hadBranch = false
    let plan: CowCheckoutPlan | undefined
    let target: CheckoutTarget | undefined
    let prewarmed: string[] = []
    let attemptedAdd = false
    let added = false
    let metadataWritten = false
    let branch = branchName
    let checkoutRef = options.startRef ?? 'HEAD'

    try {
      // Only validate the slot and change shared Git registration while the project lock is held.
      await this.withWorktreeLock(project.name, signal, async () => {
        metadata = await this.readWorktreeMetadataAsync(id)
        hasMetadata = await worktreeEntryAsync(this.worktreeMetadataPath(id)) !== undefined
        slot = metadata?.pooled ? metadata : undefined
        roots = await this.managedWorktreeRootsAsync()
        const poolRoots = slot ? this.poolSlotRoots(slot, roots) : roots
        managed = poolRoots
        const managedPath = (path: string) => this.managedWorktreePath(id, path, managed)
        const paths = this.managedPathsAtId(id, managed)
        const present: string[] = []
        for (const path of paths) {
          if (await worktreeEntryAsync(path)) present.push(path)
        }
        const reserved = slot && options.occupant && slot.project === project.name && slot.created_at === null &&
          slot.occupied_by?.todo_id === options.occupant.todo_id && slot.occupied_by.branch === branchName &&
          slot.occupied_by.ticket === options.occupant.ticket
        const conflict = () => new Error(`Worktree '${id}' already exists`)
        if (hasMetadata && (!metadata || metadata.project !== project.name || slot && !reserved)) throw conflict()
        const registered = (await this.registeredWorktrees(project.path, signal)).filter(entry => managedPath(entry.path))
        if (registered.length > 1 || present.length > 1) throw conflict()
        const [entry] = registered
        const diskPath = present[0]
        const recoveryPath = diskPath ?? (entry && managedPath(entry.path))
        const recordedMetadataPath = metadata && managedPath(metadata.path)
        if (hasMetadata && (!recordedMetadataPath || !sameResolvedPath(recordedMetadataPath, recoveryPath || targetPath))) throw conflict()
        const recovering = options.recover || reserved
        if ((entry || diskPath || hasMetadata && !reserved) && (!recovering ||
            !entry || entry.branch !== branchName || diskPath && (!await this.isSafeManagedDirectoryAsync(diskPath, managed) ||
            !sameResolvedPath(diskPath, managedPath(entry.path)!)))) throw conflict()
        worktreePath = recoveryPath || (reserved ? slot!.path : targetPath)
        recorded = Boolean(diskPath)
        hadBranch = await this.localBranchExists(project.path, branchName)
        const attach = (!options.startRef || recovering) && hadBranch
        const ref = attach ? branchName : options.startRef ?? 'HEAD'
        if (!recorded) {
          const root = dirname(worktreePath)
          await mkdir(root, { recursive: true })
          if (!(await lstat(root)).isDirectory()) throw new Error('Managed worktree root is unsafe')
          const real = await nativeRealpathAsync(root)
          const rootIndex = managed.findIndex(candidate => sameResolvedPath(candidate.path, root) || sameResolvedPath(candidate.real, root))
          if (rootIndex >= 0) managed[rootIndex] = { path: managed[rootIndex]!.path, real }
          const commonDir = (await this.gitAsync(project.path, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { signal })).trimEnd()
          const head = await this.revParse(project.path, ref)
          if (!head) throw new ProjectConfigError('worktree_start_ref_missing', `The worktree start ref '${ref}' could not be resolved.`)
          checkoutRef = head
          target = { checkout: project.path, commonDir, worktreePath, prewarm: project.prewarm, fingerprintPath: this.worktreePrewarmFingerprintPath(id) }
          const checkout = await this.assertWorktreeGitRoot(project.name, signal)
          if (!sameResolvedPath(checkout.path, project.path) ||
              (await this.gitAsync(project.path, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { signal })).trimEnd() !== commonDir ||
              await this.revParse(project.path, ref) !== head || await this.localBranchExists(project.path, branchName) !== hadBranch) {
            throw new ProjectConfigError('worktree_changed', 'The project checkout changed during worktree creation.')
          }
          if (await worktreeEntryAsync(worktreePath) || !sameMetadata(await this.readWorktreeMetadataAsync(id), metadata) ||
              !hasMetadata && await worktreeEntryAsync(this.worktreeMetadataPath(id))) throw conflict()
          signal?.throwIfAborted()
          if (entry) await this.gitAsync(project.path, ['worktree', 'prune', '--expire', 'now'], { work: 'git' })
          const add = cowWorktreeAdd({ attach: Boolean(attach), branch: branchName, path: worktreePath, startRef: options.startRef })
          signal?.throwIfAborted()
          attemptedAdd = true
          const result = await this.cow.git(project.path, add.args, add.env ? { env: { ...process.env, ...add.env } } : undefined)
          if (result.code !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || `git exited with code ${result.code}`)
          added = true
          signal?.throwIfAborted()
          if (options.occupant) {
            const root = await nativeRealpathAsync(dirname(worktreePath))
            await this.writeWorktreeMetadata({
              id,
              project: project.name,
              path: worktreePath,
              pooled: true,
              root,
              created_at: new Date().toISOString(),
              occupied_by: options.occupant,
              ...(slot?.generation !== undefined ? { generation: slot.generation } : {}),
              ...(slot?.owner !== undefined ? { owner: slot.owner } : { owner: { kind: 'ticket', ticket: options.occupant.ticket, todo_id: options.occupant.todo_id } }),
              ...(slot?.lease ? { lease: { ...slot.lease, base_sha: checkoutRef.length >= 7 ? checkoutRef : slot.lease.base_sha } } : {}),
              ...(slot?.parking_branch ? { parking_branch: slot.parking_branch } : {}),
            })
            metadataWritten = true
          } else if (!hasMetadata) {
            await this.createWorktreeMetadata({ id, project: project.name, path: worktreePath }, signal)
            metadataWritten = true
          }
        }
        if (options.occupant && !metadataWritten) {
          const root = await nativeRealpathAsync(dirname(worktreePath))
          await this.writeWorktreeMetadata({
            id,
            project: project.name,
            path: worktreePath,
            pooled: true,
            root,
            created_at: new Date().toISOString(),
            occupied_by: options.occupant,
            ...(slot?.generation !== undefined ? { generation: slot.generation } : {}),
            ...(slot?.owner !== undefined ? { owner: slot.owner } : { owner: { kind: 'ticket', ticket: options.occupant.ticket, todo_id: options.occupant.todo_id } }),
            ...(slot?.lease ? { lease: slot.lease } : {}),
            ...(slot?.parking_branch ? { parking_branch: slot.parking_branch } : {}),
          })
          metadataWritten = true
        }
      })

      signal?.throwIfAborted()
      if (!recorded && target) {
        plan = await planCowCheckout(this.cow, target, checkoutRef)
        await finishCowCheckout(this.cow, plan, target, checkoutRef)
      }
      await this.updateWorktreeSubmodules(worktreePath)
      signal?.throwIfAborted()
      if (plan && target) prewarmed = await prewarmCaches(this.cow, plan.probe, target)
      branch = await this.currentBranch(worktreePath) ?? branchName
    } catch (error) {
      // The expensive phase runs without the project lock. Reacquire it for Git registration cleanup.
      await this.withWorktreeLock(project.name, undefined, async () => {
        const managedPath = (path: string) => this.managedWorktreePath(id, path, managed)
        const partial = attemptedAdd && !added && (await this.registeredWorktrees(project.path)).some(entry =>
          entry.branch === branchName && managedPath(entry.path) === managedPath(worktreePath))
        if (added || partial) {
          await this.destroyManagedWorktree(project.path, id, worktreePath, managed)
          if (!hadBranch && await this.localBranchExists(project.path, branchName)) {
            await this.gitAsync(project.path, ['branch', '-D', branchName])
          }
        }
        if (metadataWritten) {
          if (metadata?.pooled) await this.writeWorktreeMetadata(metadata)
          else if (existsSync(this.worktreeMetadataPath(id))) unlinkSync(this.worktreeMetadataPath(id))
        }
      })
      throw error
    }

    return {
      project: project.name, worktree_id: id, path: worktreePath, branch,
      cow: plan?.probe.supported ?? false,
      lfs_cow: plan !== undefined && plan.mode !== 'standard',
      prewarmed,
    }
  }

  async updateWorktreeSubmodules(path: string, synchronize = false): Promise<void> {
    if ((await runGit(path, ['cat-file', '-e', 'HEAD:.gitmodules'], { gitBin: this.gitBin })).code !== 0) return
    try {
      if (synchronize) await this.gitAsync(path, ['submodule', 'sync', '--recursive'], { work: 'git' })
      await this.gitAsync(path, ['submodule', 'update', '--init', '--recursive', ...(synchronize ? ['--force'] : [])], { work: 'git' })
      if (synchronize) await this.gitAsync(path, ['submodule', 'foreach', '--recursive', 'git clean -ffd'], { work: 'git' })
    } catch {
      throw new ProjectConfigError('submodule_init_failed', 'Could not initialize the worktree submodules.')
    }
  }

  readPoolSlot(id: string): PoolSlot | undefined {
    const metadata = this.readWorktreeMetadata(id)
    return metadata?.pooled ? metadata : undefined
  }

  async readPoolSlotAsync(id: string): Promise<PoolSlot | undefined> {
    const metadata = await this.readWorktreeMetadataAsync(id)
    return metadata?.pooled ? metadata : undefined
  }

  listPoolSlots(project?: string): PoolSlot[] {
    return this.listWorktreeMetadata().filter((slot): slot is PoolSlot => slot.pooled === true && (!project || slot.project === project))
  }

  async listPoolSlotsAsync(project?: string): Promise<PoolSlot[]> {
    return (await this.listWorktreeMetadataAsync(project)).filter((slot): slot is PoolSlot => slot.pooled === true && !this.isRetiring(slot.id))
  }

  async reservePoolSlot(project: string, id: string, occupant: PoolOccupant, slot?: PoolSlot): Promise<() => Promise<void>> {
    if (!slot && worktreeEntry(this.worktreeMetadataPath(id))) throw new TicketError('worktree_mismatch', 'The pool slot ID is already in use.')
    const owner: WorktreeOwner = { kind: 'ticket', ticket: occupant.ticket, todo_id: occupant.todo_id }
    await this.writeWorktreeMetadata(slot
      ? { ...slot, occupied_by: occupant, owner, lease: null }
      : this.poolReservation(project, id, occupant))
    return async () => {
      if (slot) await this.writeWorktreeMetadata(slot)
      else this.cancelPoolReservation(id, occupant)
    }
  }

  cancelPoolReservation(id: string, occupant: PoolOccupant): void {
    const slot = this.readPoolSlot(id)
    if (slot?.created_at === null && slot.occupied_by?.todo_id === occupant.todo_id && slot.occupied_by.ticket === occupant.ticket) {
      unlinkSync(this.worktreeMetadataPath(id))
    }
  }

  async rollbackUnclaimedPoolSlot(id: string, occupant: PoolOccupant): Promise<void> {
    const slot = this.readPoolSlot(id)
    if (slot?.occupied_by?.todo_id !== occupant.todo_id || slot.occupied_by.ticket !== occupant.ticket) return
    if (slot.created_at === null) this.cancelPoolReservation(id, occupant)
    else await this.writeWorktreeMetadata({ ...slot, occupied_by: null, owner: null, lease: null })
  }

  private poolReservation(project: string, id: string, occupant: PoolOccupant): PoolSlot {
    const path = this.worktreePath(id, project)
    const root = this.managedWorktreeRoots().find(root => matchesWorktreePath(root, id, path))?.real
    return {
      id,
      project,
      path,
      root,
      pooled: true,
      created_at: null,
      occupied_by: occupant,
      owner: { kind: 'ticket', ticket: occupant.ticket, todo_id: occupant.todo_id },
    }
  }

  private poolSlotRegistration(slot: PoolSlot, registrations: Awaited<ReturnType<ProjectManager['registeredWorktrees']>>, roots = this.poolSlotRoots(slot)) {
    const path = this.managedWorktreePath(slot.id, slot.path, roots)
    return path ? registrations.find(entry => this.managedWorktreePath(slot.id, entry.path, roots) === path) : undefined
  }

  poolSlotAvailable(slot: PoolSlot, registrations: Awaited<ReturnType<ProjectManager['registeredWorktrees']>>): boolean {
    return !isPoolSlotQuarantined(slot) && this.existingMetadataDirectory(slot) && this.poolSlotRegistration(slot, registrations) !== undefined
  }

  async resolvePoolCheckout(slot: PoolSlot): Promise<{ path: string; branch?: string }> {
    const project = this.getProject(slot.project, await discoverProjectsAsync(this.workspaceRoot))
    const roots = this.poolSlotRoots(slot, await this.managedWorktreeRootsAsync())
    const entry = this.poolSlotRegistration(slot, await this.registeredWorktrees(project.path), roots)
    const path = await this.resolveWorktreePath(slot.id, slot.project)
    if (entry && !sameResolvedPath(path, await nativeRealpathAsync(project.path)) && (await worktreeEntryAsync(join(path, '.git')))?.isFile()) {
      const top = (await this.gitAsync(path, ['rev-parse', '--show-toplevel'])).trimEnd()
      const common = async (cwd: string) => nativeRealpathAsync((await this.gitAsync(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd())
      if (sameResolvedPath(await nativeRealpathAsync(path), await nativeRealpathAsync(top)) &&
          sameResolvedPath(await common(path), await common(project.path))) return { path, branch: entry.branch }
    }
    throw new TicketError('worktree_mismatch', 'The pool slot has no matching Git worktree registration.')
  }

  poolSlotInCurrentRoot(slot: PoolSlot): boolean {
    const path = this.managedWorktreePath(slot.id, slot.path)
    return path !== null && path === this.managedWorktreePath(slot.id, this.worktreePath(slot.id, slot.project))
  }

  async poolSlotShouldRetire(slot: PoolSlot): Promise<boolean> {
    const limit = this.getProject(slot.project, await discoverProjectsAsync(this.workspaceRoot)).worktreePool
    return !limit || !this.poolSlotInCurrentRoot(slot) || (await this.listPoolSlotsAsync(slot.project)).length > limit
  }

  async releasePoolSlot(slot: PoolSlot, options?: { parkingBranch?: string }): Promise<void> {
    await removeWorkerTemp(slot.id, this.stateRoot)
    const parkingBranch = options?.parkingBranch ?? slot.parking_branch
    await this.writeWorktreeMetadata({
      ...slot,
      occupied_by: null,
      owner: null,
      lease: null,
      ...(parkingBranch ? { parking_branch: parkingBranch } : {}),
      released_at: new Date().toISOString(),
    })
  }

  async destroyPoolSlot(slot: PoolSlot, reserveAgain?: PoolOccupant, retirement?: AbortSignal): Promise<void> {
    const project = await this.assertWorktreeGitRoot(slot.project, retirement)
    const roots = this.poolSlotRoots(slot, await this.managedWorktreeRootsAsync())
    // Background retirement owns this idle slot. Keep process cleanup outside the shared Git lock.
    if (retirement) {
      if (isPoolSlotOccupied(slot) || !sameMetadata(this.readPoolSlot(slot.id), slot) ||
          await TicketBoard.readLatest(this.workspaceRoot, board => board.list().some(ticket => ticket.meta?.worktree_id === slot.id))) return
      if (await this.isSafeManagedDirectoryAsync(slot.path, roots)) await cleanupWorktreeProcesses(slot.path)
    }
    const destroy = async () => {
      if (!sameMetadata(this.readPoolSlot(slot.id), slot)) {
        throw new TicketError('worktree_mismatch', 'The pool slot changed before removal.')
      }
      await this.destroyManagedWorktree(project.path, slot.id, slot.path, roots, !!retirement)
      if (!reserveAgain && (slot.created_at !== null || slot.parking_branch)) {
        await this.deletePoolParkingBranch(project.path, slot.parking_branch ?? poolParkingBranch(slot.id), retirement)
      }
      if (sameMetadata(this.readPoolSlot(slot.id), slot)) {
        await removeWorkerTemp(slot.id, this.stateRoot)
        if (reserveAgain) await this.writeWorktreeMetadata(this.poolReservation(slot.project, slot.id, reserveAgain))
        else {
          unlinkSync(this.worktreeMetadataPath(slot.id))
          if (existsSync(this.worktreePrewarmFingerprintPath(slot.id))) unlinkSync(this.worktreePrewarmFingerprintPath(slot.id))
          if (existsSync(this.worktreeBootstrapManifestPath(slot.id))) unlinkSync(this.worktreeBootstrapManifestPath(slot.id))
        }
      }
    }
    try {
      if (retirement) await this.withWorktreeLock(slot.project, retirement, destroy)
      else await destroy()
    } catch (error) {
      if (retirement?.aborted) throw retirement.reason
      if (error instanceof TicketError) throw error
      throw new GitCommandError('pool slot removal', errorMessage(error), 'cleanup_failed')
    }
  }

  private async deletePoolParkingBranch(checkout: string, branch: string, signal?: AbortSignal): Promise<void> {
    if (!isPoolParkingBranch(branch)) return
    const local = await localBranchAsync(checkout, branch, signal)
    if (!local || local.worktree) return
    await this.gitAsync(checkout, ['update-ref', '-d', `refs/heads/${branch}`, local.head], { signal, work: 'git' })
  }

  async destroyManagedWorktree(checkout: string, id: string, recordedPath: string, roots: ManagedWorktreeRoot[], processesCleaned = false): Promise<void> {
    const managedPath = (path: string) => this.managedWorktreePath(id, path, roots)
    const path = managedPath(recordedPath)
    const mismatch = () => new TicketError('worktree_mismatch', 'The worktree does not identify a safe managed directory.')
    if (!path || await worktreeEntryAsync(path) && !await this.isSafeManagedDirectoryAsync(path, roots)) throw mismatch()
    const registrations = (await this.registeredWorktrees(checkout)).filter(entry => managedPath(entry.path))
    if (registrations.length > 1 || registrations.some(entry => managedPath(entry.path) !== path)) throw mismatch()
    if (path && !processesCleaned) await cleanupWorktreeProcesses(path)
    if (registrations.length && await worktreeEntryAsync(path)) {
      if (!await this.isSafeManagedDirectoryAsync(path, roots)) throw mismatch()
      await this.gitAsync(checkout, ['worktree', 'remove', '--force', registrations[0].path], { work: 'git' })
    } else if (await worktreeEntryAsync(join(path, '.git'))) {
      throw mismatch()
    }
    if (await worktreeEntryAsync(path)) {
      if (!await this.isSafeManagedDirectoryAsync(path, roots)) throw mismatch()
      await rm(path, { recursive: true, force: true })
    }
    await this.gitAsync(checkout, ['worktree', 'prune', '--expire', 'now'], { work: 'git' })
  }

  async removeWorktree(
    worktreeId: string,
    signal?: AbortSignal,
    options: { project?: string; occupancy?: BranchOccupancyRegistry } = {},
  ): Promise<WorktreeRemoveResult> {
    const id = validateWorktreeId(worktreeId)
    const expectedProject = options.project?.trim() || undefined
    const metadata = await this.readWorktreeMetadataAsync(id)
    if (!metadata) return this.removeWorktreeAtId(id, null, signal, options)
    if (expectedProject && metadata.project !== expectedProject) {
      throw new ProjectConfigError('project_mismatch', `Worktree '${id}' belongs to project '${metadata.project}', not '${expectedProject}'.`)
    }
    this.assertWorktreeSupported(metadata.project, await discoverProjectsAsync(this.workspaceRoot))
    if (this.isRetiring(id) || metadata.pooled && isPoolSlotOccupied(metadata)) throw new ProjectConfigError('pool_slot_occupied', '该工作区池槽位正在使用中。')
    if (!metadata.pooled) {
      await this.assertNonPooledWorktreeRemovable(id, metadata)
    }
    const releaseRouter = metadata.pooled ? await new RouterStateStore(this.workspaceRoot).tryRouterLock() : undefined
    if (releaseRouter === null) throw new ProjectConfigError('router_locked', 'Router 正在处理工作区池，请稍后重试。')
    try {
      return await this.withWorktreeLock(metadata.project, signal, () => this.removeWorktreeAtId(id, metadata, signal, options))
    } finally { await releaseRouter?.() }
  }

  private async assertNonPooledWorktreeRemovable(
    id: string,
    metadata: WorktreeMetadata,
    options: { allowBoundTicket?: boolean } = {},
  ): Promise<void> {
    const owner = metadata.lease?.owner ?? metadata.owner
    if (owner?.kind === 'pipeline') {
      throw new ProjectConfigError('worktree_in_use', `Worktree '${id}' has an active pipeline lease (${owner.run_id}) and cannot be removed.`)
    }
    if (!options.allowBoundTicket) {
      if (owner?.kind === 'ticket') {
        throw new ProjectConfigError('worktree_in_use', `Worktree '${id}' is bound to active ticket '${owner.ticket}' and cannot be removed.`)
      }
      const boundTicket = await TicketBoard.readLatest(this.workspaceRoot, board => board.list().find(ticket =>
        ticket.meta?.worktree_id === id
        && (ticket.status !== 'done' && ticket.status !== 'cancelled' || Boolean(ticket.meta.worktree_retained) || Boolean(ticket.meta.pending_cleanup)),
      )).catch(() => undefined)
      if (boundTicket) {
        throw new ProjectConfigError('worktree_in_use', `Worktree '${id}' is bound to active ticket '${boundTicket.key}' and cannot be removed.`)
      }
    }
  }

  private async removeWorktreeAtId(
    id: string,
    expected: WorktreeMetadata | PoolSlot | null,
    signal?: AbortSignal,
    options: { project?: string; occupancy?: BranchOccupancyRegistry; allowBoundTicket?: boolean } = {},
  ): Promise<WorktreeRemoveResult> {
    let canonicalRoot: string
    try {
      canonicalRoot = await nativeRealpathAsync(this.stateRoot)
    } catch {
      return { worktree_id: id, removed: false, error: 'Canonical state root could not be validated' }
    }

    const metadataPath = join(canonicalRoot, 'worktrees', WORKTREE_METADATA_DIR, `${id}.json`)
    if (!await safeMetadataFile(canonicalRoot, metadataPath)) {
      return { worktree_id: id, removed: false, error: 'Managed worktree metadata path is missing or unsafe' }
    }
    const metadata = await this.readWorktreeMetadataAsync(id, canonicalRoot)
    if (!sameMetadata(metadata, expected)) {
      return { worktree_id: id, removed: false, error: 'Worktree metadata changed during removal validation' }
    }
    const expectedProject = options.project?.trim() || undefined
    if (metadata && expectedProject && metadata.project !== expectedProject) {
      throw new ProjectConfigError('project_mismatch', `Worktree '${id}' belongs to project '${metadata.project}', not '${expectedProject}'.`)
    }
    const projects = await discoverProjectsAsync(this.workspaceRoot)
    if (metadata) this.assertWorktreeSupported(metadata.project, projects)
    const slot = metadata?.pooled ? metadata : undefined
    if (slot && isPoolSlotOccupied(slot)) throw new ProjectConfigError('pool_slot_occupied', '该工作区池槽位正在使用中。')
    if (slot) {
      await using reservation = await reserveWorktree(this.workspaceRoot, id)
      const current = await TicketBoard.mutateAsync(this.workspaceRoot, board => {
        const latest = this.readPoolSlot(id)
        if (!latest || latest.project !== slot.project || latest.path !== slot.path) {
          throw new ProjectConfigError('worktree_mismatch', 'The pool slot changed before removal.')
        }
        if (isPoolSlotOccupied(latest) || board.list().some(ticket => ticket.meta?.worktree_id === id)) {
          throw new ProjectConfigError('pool_slot_occupied', '该工作区池槽位正在使用中。')
        }
        return latest
      }, undefined, undefined, undefined, true, reservation.token)
      signal?.throwIfAborted()
      await this.destroyPoolSlot(current)
      return { worktree_id: id, removed: true, project: current.project, path: current.path }
    }
    if (metadata && !metadata.pooled) {
      await this.assertNonPooledWorktreeRemovable(id, metadata, { allowBoundTicket: options.allowBoundTicket })
    }
    const roots = await this.managedWorktreeRootsAsync()
    const managedPath = metadata === null ? null : this.managedWorktreePath(id, metadata.path, roots)
    if (metadata === null || managedPath === null) {
      return { worktree_id: id, removed: false, error: 'Worktree metadata does not identify its exact managed path' }
    }
    if (!await this.isSafeManagedDirectoryAsync(managedPath, roots)) {
      return { worktree_id: id, removed: false, error: 'Managed worktree path is missing or unsafe' }
    }
    const project = this.findProject(metadata.project, projects)
    if (!project) {
      return {
        worktree_id: id,
        removed: false,
        project: metadata.project,
        path: managedPath,
        error: `Worktree '${id}' metadata references missing project '${metadata.project}'`,
      }
    }
    if (
      !await this.isSafeManagedDirectoryAsync(managedPath, roots) ||
      !await safeMetadataFile(canonicalRoot, metadataPath)
    ) {
      return { worktree_id: id, removed: false, project: project.name, error: 'Managed worktree paths changed or became unsafe' }
    }
    if (!sameMetadata(await this.readWorktreeMetadataAsync(id, canonicalRoot), metadata)) {
      return { worktree_id: id, removed: false, project: project.name, error: 'Worktree metadata changed during removal validation' }
    }

    try {
      if (!(await worktreeEntryAsync(join(managedPath, '.git')))?.isFile()) throw new Error(`Worktree '${id}' has no linked Git checkout`)
      const status = await this.gitAsync(managedPath, ['--no-optional-locks', 'status', '--porcelain', '-unormal', '--ignore-submodules=none'], { signal, work: 'git' })
      if (status.trim()) throw new Error(`Worktree '${id}' contains modified or untracked files; commit, stash, or discard changes before removing it`)
      if (!sameMetadata(await this.readWorktreeMetadataAsync(id, canonicalRoot), metadata) ||
          !await this.isSafeManagedDirectoryAsync(managedPath, roots)) throw new Error('Worktree changed during removal validation')
      signal?.throwIfAborted()
      await cleanupWorktreeProcesses(managedPath)
      // Removes only the linked worktree directory; never deletes any Git branch (including external branches).
      await this.gitAsync(project.path, ['worktree', 'remove', '--force', managedPath], { work: 'git' })
    } catch (e) {
      return {
        worktree_id: id,
        removed: false,
        project: project.name,
        path: managedPath,
        error: errorMessage(e),
      }
    }

    try {
      await lstat(managedPath)
      return {
        worktree_id: id,
        removed: false,
        project: project.name,
        path: managedPath,
        error: 'Git reported success but the managed worktree path remains; metadata was retained',
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return {
          worktree_id: id,
          removed: false,
          project: project.name,
          path: managedPath,
          error: 'Managed worktree path could not be confirmed removed; metadata was retained',
        }
      }
    }

    await removeWorkerTemp(id, this.stateRoot)
    if (metadata.lease) {
      (options.occupancy ?? branchOccupancyRegistry).releaseByLeaseId(metadata.lease.lease_id)
    }
    if (!await safeMetadataFile(canonicalRoot, metadataPath)) {
      return {
        worktree_id: id,
        removed: true,
        project: project.name,
        path: managedPath,
        error: 'Worktree removed; metadata was retained because its path became unsafe',
      }
    }
    if (!sameMetadata(await this.readWorktreeMetadataAsync(id, canonicalRoot), metadata)) {
      return {
        worktree_id: id,
        removed: true,
        project: project.name,
        path: managedPath,
        error: 'Worktree removed; changed metadata was retained',
      }
    }
    try {
      await unlink(metadataPath)
      for (const sidecar of [this.worktreePrewarmFingerprintPath(id), this.worktreeBootstrapManifestPath(id)]) {
        await unlink(sidecar).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        })
      }
    } catch {
      return {
        worktree_id: id,
        removed: true,
        project: project.name,
        path: managedPath,
        error: 'Worktree removed; metadata could not be removed',
      }
    }
    invalidateWorktreeReads(this.workspaceRoot, project.name)
    return {
      worktree_id: id,
      removed: true,
      project: project.name,
      path: managedPath,
    }
  }

  /** A sweep rechecks the kind of candidate before removing it. The Router proves ownership of leftovers. */
  async removeTicketWorktree(projectName: string, worktreeId: string, expectedBranch?: string, head?: string,
    recovery?: { kind: 'registered' | 'leftover'; path: string }, generatedOnly?: (path: string) => Promise<boolean>): Promise<string> {
    const id = validateWorktreeId(worktreeId)
    const project = this.getProject(projectName, await discoverProjectsAsync(this.workspaceRoot))
    const root = await nativeRealpathAsync(this.stateRoot)
    const roots = await this.managedWorktreeRootsAsync()
    const managedPath = (path: string) => this.managedWorktreePath(id, path, roots)
    const registrations = (await this.registeredWorktrees(project.path)).filter(worktree => managedPath(worktree.path))
    const [registered] = registrations
    const metadataPath = join(root, 'worktrees', WORKTREE_METADATA_DIR, `${id}.json`)
    const hasMetadata = await worktreeEntryAsync(metadataPath) !== undefined
    const metadata = hasMetadata && await safeMetadataFile(root, metadataPath) && await this.readWorktreeMetadataAsync(id, root)
    const recordedPaths = [registered?.path, metadata ? metadata.path : undefined, recovery?.path]
      .filter((value): value is string => value !== undefined)
    const path = recordedPaths.length ? managedPath(recordedPaths[0]) : null
    const hasPath = !!path && await worktreeEntryAsync(path) !== undefined
    const pathsAgree = recordedPaths.every(value => {
      const resolved = managedPath(value)
      return path && resolved && sameResolvedPath(resolved, path)
    })
    if (project.noWorktree || registrations.length > 1 || hasMetadata && (!metadata || metadata.project !== project.name) ||
        !pathsAgree || hasPath && !await this.isSafeManagedDirectoryAsync(path, roots) ||
        !path && (await Promise.all(this.managedPathsAtId(id, roots).map(worktreeEntryAsync))).some(Boolean)) {
      throw new TicketError('worktree_mismatch', 'The ticket does not identify a safe managed worktree.')
    }
    // Pruning an earlier candidate can already have cleared this candidate's missing directory from Git.
    if (recovery?.kind === 'leftover' && registered || recovery?.kind === 'registered' && !registered && hasPath) {
      throw new TicketError('worktree_mismatch', 'The Git registration changed before cleanup.')
    }
    const branch = expectedBranch ?? registered?.branch ?? `${MANAGED_WORKTREE_BRANCH_PREFIX}${id}`
    if (!branch.startsWith(MANAGED_WORKTREE_BRANCH_PREFIX)) throw new TicketError('worktree_mismatch', 'Expected a managed worktree branch.')
    if (registered && registered.branch !== branch) throw new TicketError('worktree_mismatch', 'The managed worktree branch changed before cleanup.')
    if (path) await cleanupWorktreeProcesses(path)
    if (registered) {
      // Git allows force for initialized submodules, generated bootstrap files and missing directories.
      // For ordinary worktrees let Git enforce cleanliness again when removal starts.
      let force = !hasPath
      if (hasPath) {
        const dir = (await this.gitAsync(path, ['rev-parse', '--absolute-git-dir'])).trim()
        force = !!await worktreeEntryAsync(join(dir, 'modules'))
        if ((await this.gitAsync(path, ['--no-optional-locks', 'status', '--porcelain', '-unormal', '--ignore-submodules=none'], { work: 'git' })).trim()) {
          if (head || !generatedOnly || !await generatedOnly(path)) {
            throw new TicketError('dirty_worktree', 'Uncommitted work remains in the managed worktree.')
          }
          force = true
        }
        if (head && (await this.gitAsync(path, ['rev-parse', 'HEAD'])).trim() !== head) {
          throw new TicketError('candidate_changed', 'The worktree changed before cleanup.')
        }
      }
      try { await this.gitAsync(project.path, ['worktree', 'remove', ...(force ? ['--force'] : []), registered.path], { work: 'git' }) }
      catch (error) { throw new GitCommandError('worktree removal', errorMessage(error), 'cleanup_failed') }
    } else if (hasPath && (recovery?.kind !== 'leftover' && !metadata || await worktreeEntryAsync(join(path, '.git')))) {
      throw new TicketError('worktree_mismatch', 'The managed directory has no matching Git worktree registration.')
    }
    if (hasPath && await worktreeEntryAsync(path)) {
      if (!await this.isSafeManagedDirectoryAsync(path, roots)) throw new TicketError('worktree_mismatch', 'The managed directory changed during cleanup.')
      await rm(path, { recursive: true, force: true })
    }
    await this.gitAsync(project.path, ['worktree', 'prune', '--expire', 'now'], { work: 'git' })
    if (hasMetadata && await safeMetadataFile(root, metadataPath)) {
      const current = await this.readWorktreeMetadataAsync(id, root)
      if (metadata && current?.project === metadata.project && current.path === metadata.path) await unlink(metadataPath)
    }
    await removeWorkerTemp(id, this.stateRoot)
    return branch
  }

  /** Remove the temporary directories whose worktree is gone, such as after an interrupted cleanup. */
  async sweepWorkerTemps(): Promise<void> {
    const ids = (await listWorkerTemps(this.stateRoot)).filter(id => WORKTREE_ID_RE.test(id))
    if (!ids.length) return
    const roots = await this.managedWorktreeRootsAsync()
    const held = await TicketBoard.readLatest(this.workspaceRoot, board => new Set(board.list().flatMap(ticket =>
      ticket.meta?.worktree_id !== undefined && (ticket.meta.merged_branch == null || ticket.meta.worktree_retained)
        ? [ticket.meta.worktree_id] : [])))
    for (const id of ids) {
      const records = [this.worktreeMetadataPath(id), ...this.managedPathsAtId(id, roots)]
      if (held.has(id) || (await Promise.all(records.map(worktreeEntryAsync))).some(Boolean)) continue
      await removeWorkerTemp(id, this.stateRoot)
    }
  }

  /** Remove temporary directories left by workers that have exited while their worktree and ticket remain active. */
  async sweepInactiveWorkerTemps(activeTodoIds: ReadonlySet<string>, activeTicketKeys: ReadonlySet<string> = new Set()): Promise<void> {
    const ids = (await listWorkerTemps(this.stateRoot)).filter(id => WORKTREE_ID_RE.test(id))
    if (!ids.length) return
    const roots = await this.managedWorktreeRootsAsync()
    const activeWorktrees = await TicketBoard.readLatest(this.workspaceRoot, board => new Set(board.list().flatMap(ticket => {
      const meta = ticket.meta
      const active = (typeof meta?.todo_id === 'string' && activeTodoIds.has(meta.todo_id)) || activeTicketKeys.has(ticket.key)
      return active && meta?.worktree_id ? [meta.worktree_id] : []
    })))
    const unfinished = await TicketBoard.readLatest(this.workspaceRoot, board => new Set(board.list({ status: ['todo', 'in_progress', 'in_review', 'blocked'] }).flatMap(ticket => {
      const id = ticket.meta?.worktree_id
      return id ? [id] : []
    })))
    for (const id of ids) {
      if (activeWorktrees.has(id) || !unfinished.has(id)) continue
      const records = [this.worktreeMetadataPath(id), ...this.managedPathsAtId(id, roots)]
      if ((await Promise.all(records.map(worktreeEntryAsync))).some(Boolean)) await removeWorkerTemp(id, this.stateRoot)
    }
  }

  /** Git registrations, including missing on-disk directories. */
  async registeredWorktrees(checkout: string, signal?: AbortSignal): Promise<{ path: string; branch?: string }[]> {
    return (await this.gitAsync(checkout, ['worktree', 'list', '--porcelain', '-z'], { signal })).split('\0\0').filter(Boolean).map(record => {
      const [path, ...fields] = record.split('\0')
      return { path: path.slice('worktree '.length), branch: fields.find(field => field.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length) }
    })
  }

  async mergeWorktree(projectName: string, worktreeId: string, signal?: AbortSignal): Promise<WorktreeMergeResult> {
    const projects = await discoverProjectsAsync(this.workspaceRoot)
    this.assertWorktreeSupported(projectName, projects)
    return this.withWorktreeLock(projectName.trim(), signal, () => this.mergeWorktreeLocked(projectName, worktreeId, signal))
  }

  private async mergeWorktreeLocked(projectName: string, worktreeId: string, signal?: AbortSignal): Promise<WorktreeMergeResult> {
    const requestedProject = projectName.trim()
    let id: string
    try {
      id = validateWorktreeId(worktreeId)
    } catch (error) {
      return {
        project: requestedProject,
        worktree_id: worktreeId.trim(),
        merged: false,
        removed: false,
        reason: 'invalid_worktree_id',
        error: errorMessage(error),
      }
    }

    const metadata = await this.readWorktreeMetadataAsync(id)
    if (metadata?.pooled && metadata.project === requestedProject) {
      throw new ProjectConfigError('pool_slot_managed', '该工作区池槽位由 Router 管理。')
    }
    const requestedBase = (extra: Partial<WorktreeMergeResult> = {}): WorktreeMergeResult => ({
      project: requestedProject,
      worktree_id: id,
      merged: false,
      removed: false,
      ...extra,
    })

    let project: ProjectEntry
    try {
      project = this.getProject(projectName, await discoverProjectsAsync(this.workspaceRoot))
    } catch (error) {
      if (metadata && metadata.project === requestedProject) {
        return requestedBase({
          worktree_path: metadata.path,
          metadata_project: metadata.project,
          reason: 'metadata_project_missing',
          error: `Worktree '${id}' metadata references missing project '${metadata.project}'`,
        })
      }
      return requestedBase({
        reason: 'project_missing',
        error: errorMessage(error),
      })
    }
    const base = (extra: Partial<WorktreeMergeResult> = {}): WorktreeMergeResult => ({
      project: project.name,
      worktree_id: id,
      merged: false,
      removed: false,
      ...extra,
    })

    if (project.noWorktree) {
      return base({
        reason: 'project_unsupported',
        error: `Project '${project.name}' does not support worktrees`,
      })
    }
    if (!await pathExists(project.path)) {
      return base({
        reason: 'project_path_missing',
        error: `Project path does not exist: ${project.path}`,
      })
    }

    if (!metadata) {
      return base({
        reason: 'worktree_metadata_missing',
        error: `Worktree '${id}' metadata was not found`,
      })
    }

    const worktreeBase = (extra: Partial<WorktreeMergeResult> = {}): WorktreeMergeResult => base({
      worktree_path: metadata.path,
      ...extra,
    })
    if (metadata.project !== project.name) {
      return worktreeBase({
        metadata_project: metadata.project,
        reason: 'project_mismatch',
        error: `Worktree '${id}' belongs to project '${metadata.project}', not '${project.name}'`,
      })
    }
    if (!await this.existingMetadataDirectoryAsync(metadata)) {
      return worktreeBase({
        reason: 'worktree_path_missing',
        error: `Managed worktree path does not exist: ${metadata.path}`,
      })
    }

    if (metadata.lease?.branch_ownership === 'external') {
      return worktreeBase({
        branch: metadata.lease.branch,
        reason: 'external_branch_protected',
        error: `Worktree '${id}' checks out an external branch and cannot be merged or deleted automatically`,
      })
    }

    const branch = await this.attachedBranch(metadata.path)
    if (!branch) {
      return worktreeBase({
        reason: 'detached_head',
        error: `Worktree '${id}' is not on an attached branch`,
      })
    }

    const worktreeHead = await this.revParse(metadata.path, 'HEAD')
    const dirty = await this.dirtyDetails(metadata.path)
    if (dirty.dirty) {
      return worktreeBase({
        branch,
        dirty,
        reason: 'worktree_dirty',
        error: `Worktree '${id}' has uncommitted changes`,
      })
    }

    const targetBranch = await this.resolveTargetBranch(project)
    if (!targetBranch) {
      return worktreeBase({
        branch,
        reason: 'target_branch_missing',
        error: 'No local target branch found. Expected .wyproj (or legacy .fmproj) git.default_branch, main, or master.',
      })
    }

    const targetBase = (extra: Partial<WorktreeMergeResult> = {}): WorktreeMergeResult => worktreeBase({
      branch,
      target_branch: targetBranch,
      ...extra,
    })
    const priorBaseBranch = await this.attachedBranch(project.path) ?? undefined
    const priorBaseHead = await this.revParse(project.path, 'HEAD') ?? undefined
    const baseDirty = await this.dirtyDetails(project.path)
    if (baseDirty.dirty) {
      return targetBase({
        dirty: baseDirty,
        reason: 'base_dirty',
        error: `Base checkout for '${project.name}' has uncommitted changes`,
      })
    }

    const remoteCheck = await this.checkRemoteTarget(project.path, targetBranch)
    if (remoteCheck.status === 'failed') {
      const reason = remoteCheck.reason === 'remote_ahead'
        ? 'target_branch_remote_ahead'
        : remoteCheck.reason === 'count_unavailable'
          ? 'target_branch_remote_count_unavailable'
          : 'target_branch_stale'
      return targetBase({
        remote_check: remoteCheck,
        reason,
        error: remoteCheck.error ?? `Local target branch '${targetBranch}' is not current with origin/${targetBranch}`,
      })
    }

    const beforeSha = await this.revParse(project.path, `refs/heads/${targetBranch}`) ?? undefined
    const worktreeSha = worktreeHead ?? undefined
    const commitCount = await this.revListCount(project.path, `${targetBranch}..${branch}`)
    if (commitCount === null) {
      return targetBase({
        before_sha: beforeSha,
        worktree_sha: worktreeSha,
        remote_check: remoteCheck,
        reason: 'commit_count_failed',
        error: `Could not count commits on '${branch}' that are not on '${targetBranch}'`,
      })
    }
    const commits = await this.commitList(project.path, `${targetBranch}..${branch}`)
    if (commitCount === 0) {
      return targetBase({
        before_sha: beforeSha,
        worktree_sha: worktreeSha,
        commit_count: commitCount,
        commits,
        remote_check: remoteCheck,
        reason: 'no_unique_commits',
        error: `Worktree branch '${branch}' has no commits to merge into '${targetBranch}'`,
      })
    }

    if (!await this.worktreeBindingMatches(metadata, branch, worktreeHead)) {
      return targetBase({ reason: 'worktree_changed', error: `Worktree '${id}' changed during validation` })
    }
    if ((await this.revParse(project.path, `refs/heads/${targetBranch}`) ?? undefined) !== beforeSha) {
      return targetBase({ reason: 'target_branch_stale', error: `Target branch '${targetBranch}' changed during validation` })
    }
    signal?.throwIfAborted()
    try {
      await this.gitAsync(metadata.path, ['rebase', targetBranch], { work: 'git' })
    } catch (error) {
      try {
        await this.gitAsync(metadata.path, ['rebase', '--abort'], { work: 'git' })
      } catch {
        // Best effort cleanup; the failure result still preserves the original rebase error.
      }
      return targetBase({
        before_sha: beforeSha,
        worktree_sha: worktreeSha,
        commit_count: commitCount,
        commits,
        remote_check: remoteCheck,
        reason: 'rebase_failed',
        error: errorMessage(error),
      })
    }

    const rebasedSha = await this.revParse(metadata.path, 'HEAD') ?? undefined
    if (!await this.isAncestor(project.path, targetBranch, rebasedSha ?? branch)) {
      return targetBase({
        before_sha: beforeSha,
        worktree_sha: rebasedSha,
        commit_count: commitCount,
        commits,
        remote_check: remoteCheck,
        reason: 'non_fast_forward',
        error: `Target branch '${targetBranch}' cannot fast-forward to '${branch}'`,
      })
    }

    if ((await this.revParse(project.path, `refs/heads/${targetBranch}`) ?? undefined) !== beforeSha) {
      return targetBase({ reason: 'target_branch_stale', error: `Target branch '${targetBranch}' changed during rebase` })
    }
    if ((await this.attachedBranch(project.path) ?? undefined) !== priorBaseBranch ||
        (await this.revParse(project.path, 'HEAD') ?? undefined) !== priorBaseHead || !await this.isClean(project.path)) {
      return targetBase({ reason: 'base_dirty', error: `Base checkout for '${project.name}' changed during rebase` })
    }
    let checkedOutTarget = false
    try {
      await this.gitAsync(project.path, ['checkout', targetBranch], { work: 'git' })
      checkedOutTarget = true
      await this.gitAsync(project.path, ['merge', '--ff-only', rebasedSha ?? branch], { work: 'git' })
    } catch (error) {
      const restore = checkedOutTarget
        ? await this.restoreBaseCheckout(project.path, targetBranch, priorBaseBranch, priorBaseHead)
        : undefined
      return targetBase({
        before_sha: beforeSha,
        worktree_sha: rebasedSha,
        ...(checkedOutTarget
          ? { prior_base_branch: priorBaseBranch, prior_base_head: priorBaseHead, base_restore: restore }
          : {}),
        commit_count: commitCount,
        commits,
        remote_check: remoteCheck,
        reason: 'merge_failed',
        error: errorMessage(error),
      })
    }

    const afterSha = await this.revParse(project.path, `refs/heads/${targetBranch}`) ?? undefined
    void publishGitBranchUpdated({
      workspace: this.workspaceRoot,
      project: project.name,
      branch: targetBranch,
      beforeSha,
      afterSha,
    }, 'project-merge')
    const removeResult = await this.removeWorktreeAtId(id, metadata, undefined, { allowBoundTicket: true })
    if (!removeResult.removed) {
      return targetBase({
        before_sha: beforeSha,
        after_sha: afterSha,
        worktree_sha: rebasedSha,
        commit_count: commitCount,
        commits,
        remote_check: remoteCheck,
        merged: true,
        removed: false,
        remove_result: removeResult,
        reason: 'remove_failed',
        error: removeResult.error ?? `Worktree '${id}' merged but could not be removed`,
      })
    }

    // Delete the merged feature branch from the main checkout. Never force:
    // 'git branch -d' refuses if the branch is not fully merged.
    let branchDeleted = true
    let branchDeleteError: string | undefined
    if (branch !== targetBranch) {
      try {
        await this.gitAsync(project.path, ['branch', '-d', branch])
      } catch (error) {
        branchDeleted = false
        branchDeleteError = errorMessage(error)
      }
    }
    if (!branchDeleted) {
      return targetBase({
        before_sha: beforeSha,
        after_sha: afterSha,
        worktree_sha: rebasedSha,
        commit_count: commitCount,
        commits,
        remote_check: remoteCheck,
        merged: true,
        removed: true,
        remove_result: removeResult,
        branch_deleted: false,
        reason: 'branch_delete_failed',
        error: branchDeleteError ?? `Merged branch '${branch}' could not be deleted`,
      })
    }

    return targetBase({
      before_sha: beforeSha,
      after_sha: afterSha,
      worktree_sha: rebasedSha,
      commit_count: commitCount,
      commits,
      remote_check: remoteCheck,
      merged: true,
      removed: true,
      remove_result: removeResult,
      branch_deleted: true,
    })
  }

  /**
   * Rebase one clean worktree onto its resolved target branch, in the worktree
   * only. It never checks out or moves the base checkout and never touches the
   * target branch: a worktree whose head already contains the target head is
   * reported rebased without running git, and a conflicting rebase is aborted
   * before returning, together with the conflicting paths and the target-branch
   * commits that touched them.
   */
  async rebaseWorktree(projectName: string, worktreeId: string, signal?: AbortSignal): Promise<WorktreeRebaseResult> {
    const projects = await discoverProjectsAsync(this.workspaceRoot)
    this.assertWorktreeSupported(projectName, projects)
    return this.withWorktreeLock(projectName.trim(), signal, () => this.rebaseWorktreeLocked(projectName, worktreeId, signal))
  }

  private async rebaseWorktreeLocked(projectName: string, worktreeId: string, signal?: AbortSignal): Promise<WorktreeRebaseResult> {
    const requestedProject = projectName.trim()
    let id: string
    try {
      id = validateWorktreeId(worktreeId)
    } catch (error) {
      return {
        project: requestedProject,
        worktree_id: worktreeId.trim(),
        rebased: false,
        reason: 'invalid_worktree_id',
        error: errorMessage(error),
      }
    }

    const metadata = await this.readWorktreeMetadataAsync(id)
    if (metadata?.pooled && metadata.project === requestedProject) {
      throw new ProjectConfigError('pool_slot_managed', '该工作区池槽位由 Router 管理。')
    }
    const requestedBase = (extra: Partial<WorktreeRebaseResult> = {}): WorktreeRebaseResult => ({
      project: requestedProject,
      worktree_id: id,
      rebased: false,
      ...extra,
    })

    let project: ProjectEntry
    try {
      project = this.getProject(projectName, await discoverProjectsAsync(this.workspaceRoot))
    } catch (error) {
      if (metadata && metadata.project === requestedProject) {
        return requestedBase({
          reason: 'metadata_project_missing',
          error: `Worktree '${id}' metadata references missing project '${metadata.project}'`,
        })
      }
      return requestedBase({
        reason: 'project_missing',
        error: errorMessage(error),
      })
    }
    const base = (extra: Partial<WorktreeRebaseResult> = {}): WorktreeRebaseResult => ({
      project: project.name,
      worktree_id: id,
      rebased: false,
      ...extra,
    })

    if (project.noWorktree) {
      return base({
        reason: 'project_unsupported',
        error: `Project '${project.name}' does not support worktrees`,
      })
    }
    if (!await pathExists(project.path)) {
      return base({
        reason: 'project_path_missing',
        error: `Project path does not exist: ${project.path}`,
      })
    }
    if (!metadata) {
      return base({
        reason: 'worktree_metadata_missing',
        error: `Worktree '${id}' metadata was not found`,
      })
    }
    if (metadata.project !== project.name) {
      return base({
        reason: 'project_mismatch',
        error: `Worktree '${id}' belongs to project '${metadata.project}', not '${project.name}'`,
      })
    }
    if (!await this.existingMetadataDirectoryAsync(metadata)) {
      return base({
        reason: 'worktree_path_missing',
        error: `Managed worktree path does not exist: ${metadata.path}`,
      })
    }

    if (metadata.lease?.branch_ownership === 'external') {
      return base({
        reason: 'external_branch_protected',
        error: `Worktree '${id}' checks out an external branch and cannot be rebased automatically`,
      })
    }

    const branch = await this.attachedBranch(metadata.path)
    if (!branch) {
      return base({
        reason: 'detached_head',
        error: `Worktree '${id}' is not on an attached branch`,
      })
    }

    const worktreeHead = await this.revParse(metadata.path, 'HEAD')
    const dirty = await this.dirtyDetails(metadata.path)
    if (dirty.dirty) {
      return base({
        reason: 'worktree_dirty',
        error: `Worktree '${id}' has uncommitted changes`,
      })
    }

    const targetBranch = await this.resolveTargetBranch(project)
    if (!targetBranch) {
      return base({
        reason: 'target_branch_missing',
        error: 'No local target branch found. Expected .wyproj (or legacy .fmproj) git.default_branch, main, or master.',
      })
    }

    const targetBase = (extra: Partial<WorktreeRebaseResult> = {}): WorktreeRebaseResult => base({
      target_branch: targetBranch,
      ...extra,
    })

    const beforeSha = worktreeHead ?? undefined
    const targetSha = await this.revParse(project.path, `refs/heads/${targetBranch}`) ?? undefined
    if (targetSha !== undefined && beforeSha !== undefined && await this.isAncestor(metadata.path, targetSha, beforeSha)) {
      return targetBase({
        rebased: true,
        before_sha: beforeSha,
        head_sha: beforeSha,
      })
    }

    if (!await this.worktreeBindingMatches(metadata, branch, worktreeHead)) {
      return targetBase({ reason: 'worktree_changed', error: `Worktree '${id}' changed during validation` })
    }
    if ((await this.revParse(project.path, `refs/heads/${targetBranch}`) ?? undefined) !== targetSha) {
      return targetBase({ reason: 'target_branch_stale', error: `Target branch '${targetBranch}' changed during validation` })
    }
    signal?.throwIfAborted()
    try {
      await this.gitAsync(metadata.path, ['rebase', targetBranch], { work: 'git' })
    } catch (error) {
      const conflicts = await this.unmergedPaths(metadata.path)
      try {
        await this.gitAsync(metadata.path, ['rebase', '--abort'], { work: 'git' })
      } catch {
        // Best effort cleanup; the failure result still reports the conflict.
      }
      return targetBase({
        before_sha: beforeSha,
        reason: 'rebase_conflict',
        conflicts,
        target_commits: await this.conflictTargetCommits(project.path, beforeSha, targetBranch, conflicts),
        error: errorMessage(error),
      })
    }

    const headSha = await this.revParse(metadata.path, 'HEAD') ?? undefined
    return targetBase({
      rebased: true,
      ...(beforeSha === undefined ? {} : { before_sha: beforeSha }),
      ...(headSha === undefined ? {} : { head_sha: headSha }),
    })
  }

  /**
   * Lightweight read-only ancestry probe for the bot rebase step: true when the
   * target branch head is already an ancestor of the worktree head. Resolves to
   * false on any missing input and never touches the base checkout or target.
   */
  async worktreeContainsTarget(projectName: string, worktreeId: string): Promise<boolean> {
    let id: string
    try {
      id = validateWorktreeId(worktreeId)
    } catch {
      return false
    }
    const project = this.findProject(projectName, await discoverProjectsAsync(this.workspaceRoot))
    if (!project || project.noWorktree) return false
    const metadata = await this.readWorktreeMetadataAsync(id)
    if (!metadata || metadata.project !== project.name || !await this.existingMetadataDirectoryAsync(metadata)) return false
    const targetBranch = await this.resolveTargetBranch(project)
    if (!targetBranch) return false
    const targetSha = await this.revParse(project.path, `refs/heads/${targetBranch}`)
    const head = await this.revParse(metadata.path, 'HEAD')
    if (!targetSha || !head) return false
    return this.isAncestor(metadata.path, targetSha, head)
  }

  /**
   * Read-only probe for cleanup eligibility: true only when the worktree HEAD
   * is fully merged into the target branch (worktree HEAD is an ancestor of
   * the target branch head). Fails closed on invalid or missing inputs.
   */
  async worktreeIsMergedIntoTarget(projectName: string, worktreeId: string): Promise<boolean> {
    let id: string
    try {
      id = validateWorktreeId(worktreeId)
    } catch {
      return false
    }
    const project = this.findProject(projectName, await discoverProjectsAsync(this.workspaceRoot))
    if (!project || project.noWorktree) return false
    const metadata = await this.readWorktreeMetadataAsync(id)
    if (!metadata || metadata.project !== project.name || !await this.existingMetadataDirectoryAsync(metadata)) return false
    const targetBranch = await this.resolveTargetBranch(project)
    if (!targetBranch) return false
    const targetSha = await this.revParse(project.path, `refs/heads/${targetBranch}`)
    const worktreeHead = await this.revParse(metadata.path, 'HEAD')
    if (!targetSha || !worktreeHead) return false
    return this.isAncestor(metadata.path, worktreeHead, targetSha)
  }

  private async worktreeBindingMatches(metadata: WorktreeMetadata | PoolSlot, branch: string, head: string | null): Promise<boolean> {
    return sameMetadata(await this.readWorktreeMetadataAsync(metadata.id), metadata) &&
      await this.existingMetadataDirectoryAsync(metadata) && await this.attachedBranch(metadata.path) === branch &&
      await this.revParse(metadata.path, 'HEAD') === head && await this.isClean(metadata.path)
  }

  /** Unmerged paths recorded by an in-progress rebase, or an empty list. */
  private async unmergedPaths(path: string): Promise<string[]> {
    try {
      return (await this.gitAsync(path, ['diff', '--name-only', '--diff-filter=U']))
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean)
    } catch {
      return []
    }
  }

  /**
   * The target-branch commits since the merge base that touched the given paths,
   * with the paths each of them changed. Capped so the result stays bounded; a
   * git failure yields an empty list rather than failing the rebase result.
   */
  private async conflictTargetCommits(
    repoPath: string,
    worktreeHead: string | undefined,
    targetBranch: string,
    paths: string[],
  ): Promise<WorktreeRebaseCommit[]> {
    if (paths.length === 0) return []
    const anchor = worktreeHead ?? targetBranch
    let mergeBase: string
    try {
      mergeBase = (await this.gitAsync(repoPath, ['merge-base', anchor, targetBranch])).trim()
    } catch {
      return []
    }
    if (!mergeBase) return []
    let commits: Array<{ sha: string; subject: string }>
    try {
      commits = (await this.gitAsync(repoPath, ['log', '--format=%H%x09%s', `${mergeBase}..${targetBranch}`, '--', ...paths], { work: 'git' }))
        .split(/\r?\n/u)
        .filter(Boolean)
        .map((line) => {
          const [sha, subject = ''] = line.split('\t')
          return { sha, subject }
        })
    } catch {
      return []
    }
    const result: WorktreeRebaseCommit[] = []
    for (const commit of commits) {
      if (result.length >= REBASE_CONFLICT_COMMIT_LIMIT) break
      let files: string[] = []
      try {
        files = (await this.gitAsync(repoPath, ['diff-tree', '--no-commit-id', '--name-only', '-r', commit.sha, '--', ...paths], { work: 'git' }))
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .filter(Boolean)
      } catch {
        files = []
      }
      result.push({ sha: commit.sha, subject: commit.subject, files })
    }
    return result
  }

  async pushProject(options: { project?: string; worktreeId?: string }): Promise<ProjectGitPushResult> {
    const projects = await discoverProjectsAsync(this.workspaceRoot)
    const requestedProject = options.project?.trim() ?? ''
    const rawWorktreeId = options.worktreeId?.trim() ?? ''

    if (!requestedProject && !rawWorktreeId) {
      return {
        pushed: false,
        reason: 'target_missing',
        error: 'project or worktree_id is required',
        summary: 'Push failed: no project or worktree id was provided.',
      }
    }

    if (rawWorktreeId) {
      let id: string
      try {
        id = validateWorktreeId(rawWorktreeId)
      } catch (error) {
        return this.gitPushFailure({
          project: requestedProject || undefined,
          worktree_id: rawWorktreeId,
          reason: 'invalid_worktree_id',
          error: errorMessage(error),
        })
      }

      const metadata = await this.readWorktreeMetadataAsync(id)
      if (!metadata) {
        return this.gitPushFailure({
          project: requestedProject || undefined,
          worktree_id: id,
          reason: 'worktree_metadata_missing',
          error: `Worktree '${id}' metadata was not found`,
        })
      }
      if (requestedProject && metadata.project !== requestedProject) {
        return this.gitPushFailure({
          project: requestedProject,
          worktree_id: id,
          path: metadata.path,
          reason: 'project_mismatch',
          error: `Worktree '${id}' belongs to project '${metadata.project}', not '${requestedProject}'`,
        })
      }

      const project = this.findProject(metadata.project, projects)
      if (!project) {
        return this.gitPushFailure({
          project: metadata.project,
          worktree_id: id,
          path: metadata.path,
          reason: 'metadata_project_missing',
          error: `Worktree '${id}' metadata references missing project '${metadata.project}'`,
        })
      }
      if (!await this.existingMetadataDirectoryAsync(metadata)) {
        return this.gitPushFailure({
          project: project.name,
          worktree_id: id,
          path: metadata.path,
          reason: 'worktree_path_missing',
          error: `Managed worktree path does not exist: ${metadata.path}`,
        })
      }

      return this.pushGitCheckout(project.name, metadata.path, id)
    }

    let project: ProjectEntry
    try {
      project = this.getProject(requestedProject, projects)
    } catch (error) {
      return this.gitPushFailure({
        project: requestedProject,
        reason: 'project_missing',
        error: errorMessage(error),
      })
    }
    if (!await pathExists(project.path)) {
      return this.gitPushFailure({
        project: project.name,
        path: project.path,
        reason: 'project_path_missing',
        error: `Project path does not exist: ${project.path}`,
      })
    }

    return this.pushGitCheckout(project.name, project.path)
  }

  async pullProject(projectName: string): Promise<ProjectGitPullResult> {
    const projects = await discoverProjectsAsync(this.workspaceRoot)
    const requestedProject = projectName.trim()
    let project: ProjectEntry
    try {
      project = this.getProject(requestedProject, projects)
    } catch (error) {
      return this.gitPullFailure({
        project: requestedProject,
        reason: 'project_missing',
        error: errorMessage(error),
      })
    }

    const base = {
      project: project.name,
      path: project.path,
    }

    if (!await pathExists(project.path)) {
      return this.gitPullFailure({
        ...base,
        reason: 'project_path_missing',
        error: `Project path does not exist: ${project.path}`,
      })
    }

    const result = await new GitRepository(project.path).pull()
    if (result.pulled) {
      invalidateWorktreeReads(this.workspaceRoot, project.name)
      return {
        ...base,
        branch: result.branch,
        remote: result.remote,
        pulled: true,
        summary: `Pulled ${project.name} branch ${result.branch} from origin.`,
      }
    }

    if (result.reason === 'dirty') {
      return this.gitPullFailure({
        ...base,
        branch: result.branch,
        dirty: await this.dirtyDetails(project.path),
        reason: result.reason,
        error: result.error,
      })
    }
    if (result.reason === 'pull_failed') {
      return this.gitPullFailure({
        ...base,
        branch: result.branch,
        remote: 'origin',
        reason: result.reason,
        error: result.error,
      })
    }
    if (result.reason === 'origin_missing') {
      return this.gitPullFailure({
        ...base,
        branch: result.branch,
        reason: result.reason,
        error: result.error,
      })
    }
    return this.gitPullFailure({
      ...base,
      reason: result.reason,
      error: result.error,
    })
  }

  /**
   * Resolve a `{ project, worktree_id? }` target to its checkout working
   * directory, reusing the managed-worktree metadata checks. A worktree target
   * resolves through `resolveWorktreePath`; a project target resolves to its
   * base checkout.
   */
  async resolveCheckoutCwd(target: { project: string; worktree_id?: string }): Promise<string> {
    const project = target.project?.trim() ?? ''
    if (!project) throw new Error('project is required')
    const entry = this.getProject(project, await discoverProjectsAsync(this.workspaceRoot))
    const worktreeId = target.worktree_id?.trim() ?? ''
    if (worktreeId) {
      return this.resolveWorktreePath(worktreeId, project)
    }
    if (!await pathExists(entry.path)) throw new Error(`Project path does not exist: ${entry.path}`)
    return entry.path
  }

  /** Working-tree status of a project or worktree checkout. */
  async diff(target: { project: string; worktree_id?: string }, options: GitDiffOptions = {}): Promise<string> {
    return new GitRepository(await this.resolveCheckoutCwd(target)).diff(options)
  }

  /** Commit exactly the named files in a project or worktree checkout. */
  async commit(
    target: { project: string; worktree_id?: string },
    input: { message: string; files: string[] },
  ): Promise<GitCommitFilesResult> {
    const project = target.project?.trim() ?? ''
    if (project && !target.worktree_id?.trim()) {
      const entry = this.getProject(project, await discoverProjectsAsync(this.workspaceRoot))
      if (entry.noWorktree !== true) {
        throw new Error(`commit must target a managed worktree for project '${entry.name}'`)
      }
    }
    const result = await new GitRepository(await this.resolveCheckoutCwd(target)).commitFiles(input)
    invalidateWorktreeReads(this.workspaceRoot, project)
    return result
  }

  async resolveWorktreePath(worktreeId: string, projectName: string, binding?: { ticket: string; checkoutRoot: string }): Promise<string> {
    const id = validateWorktreeId(worktreeId)
    const projects = await discoverProjectsAsync(this.workspaceRoot)
    const requestedProject = projectName.trim()
    if (!requestedProject) throw new Error('project is required')

    const project = this.getProject(requestedProject, projects)
    this.assertWorktreeSupported(project.name, projects)
    if (!await pathExists(project.path)) throw new Error(`Project path does not exist: ${project.path}`)

    const metadata = await this.readWorktreeMetadataAsync(id)
    if (!metadata) throw new Error(`Worktree '${id}' was not found`)
    if (binding && metadata.pooled && metadata.occupied_by?.ticket !== binding.ticket) throw new Error('Worktree belongs to another ticket.')
    if (!await pathExists(metadata.path)) throw new Error(`Managed worktree path does not exist: ${metadata.path}`)
    const currentRoots = await this.managedWorktreeRootsAsync()
    const roots = metadata.pooled ? this.poolSlotRoots(metadata, currentRoots) : currentRoots
    const managedPath = this.managedWorktreePath(id, metadata.path, roots)
    if (managedPath === null || !await this.isSafeManagedDirectoryAsync(managedPath, roots)) {
      throw new Error(`Worktree '${id}' has an unsafe managed path`)
    }
    if (metadata.project !== project.name) {
      throw new Error(`Worktree '${id}' belongs to project '${metadata.project}', not '${project.name}'`)
    }

    // The metadata path is the git worktree root used for merge/remove. For
    // execution, a monorepo project runs inside its registered component
    // directory mirrored beneath that same worktree root. Realpath both sides
    // so a tracked or locally substituted symlink component cannot redirect
    // task execution outside the managed worktree root.
    const mainTop = await normalizePathAsync(binding?.checkoutRoot ?? (await this.gitAsync(project.path, ['rev-parse', '--show-toplevel'])).trim())
    const projectRoot = await normalizePathAsync(project.path)
    const component = relative(mainTop, projectRoot)
    if (isAbsolute(component) || component.split(/[/\\]/u).includes('..')) {
      throw new Error(`Project '${project.name}' path '${project.path}' is not inside git top-level '${mainTop}'`)
    }

    const worktreeRoot = await normalizePathAsync(metadata.path)
    const componentPath = component === '.' ? metadata.path : join(metadata.path, component)
    if (!await pathExists(componentPath)) {
      throw new Error(`Managed worktree component path does not exist: ${componentPath}`)
    }
    const normalizedComponent = await normalizePathAsync(componentPath)
    const componentRelative = relative(worktreeRoot, normalizedComponent)
    if (isAbsolute(componentRelative) || componentRelative.split(/[/\\]/u).includes('..')) {
      throw new Error(
        `Managed worktree component '${componentPath}' escapes the managed worktree root '${worktreeRoot}'`,
      )
    }
    return normalizedComponent
  }

  private async describeWorktree(checkout: string, metadata: WorktreeMetadata | PoolSlot, signal?: AbortSignal): Promise<WorktreeInfo> {
    let pending = worktreeReads.get(checkout)
    while (pending && pending.size >= WORKTREE_READ_CONCURRENCY) {
      await Promise.race(pending)
      pending = worktreeReads.get(checkout)
    }
    signal?.throwIfAborted()
    const reads = pending ?? new Set<Promise<void>>()
    worktreeReads.set(checkout, reads)
    const reading = this.readWorktreeStatus(metadata, signal)
    const finished = reading.then(() => {}, () => {}).finally(() => {
      reads.delete(finished)
      if (!reads.size) worktreeReads.delete(checkout)
    })
    reads.add(finished)
    return reading
  }

  private async readWorktreeStatus(metadata: WorktreeMetadata | PoolSlot, signal?: AbortSignal): Promise<WorktreeInfo> {
    const slot = metadata.pooled ? metadata : undefined
    return {
      id: metadata.id,
      path: metadata.path,
      branch: await this.attachedBranch(metadata.path, signal),
      clean: await this.isClean(metadata.path, signal),
      pooled: slot !== undefined,
      state: slot ? (isPoolSlotOccupied(slot) ? 'occupied' : 'idle') : null,
      ticket: slot?.occupied_by?.ticket ?? (slot?.owner?.kind === 'ticket' ? slot.owner.ticket : null),
      created_at: slot?.created_at ?? null,
      expires_in_days: null,
    }
  }

  async allocateUniqueWorktreeId(projectName: string, checkout?: string, signal?: AbortSignal): Promise<string> {
    return this.allocateWorktreeId(projectName, await this.managedWorktreeRootsAsync(), checkout, signal)
  }

  private async allocateWorktreeId(
    projectName: string,
    roots: ManagedWorktreeRoot[],
    checkout?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const id = validateWorktreeId(this.idGenerator())
      const metadata = this.worktreeMetadataPath(id)
      if (creatingWorktrees.has(metadata)) continue
      const present = await Promise.all([metadata, ...this.managedPathsAtId(id, roots)].map(worktreeEntryAsync))
      if (present.some(Boolean) || creatingWorktrees.has(metadata)) continue
      if (checkout) {
        const existingBranch = await localBranchAsync(checkout, `${MANAGED_WORKTREE_BRANCH_PREFIX}${id}`, signal, this.gitBin)
        if (existingBranch) continue
      }
      return id
    }
    throw new Error(`Could not allocate a unique worktree id for project '${projectName}'`)
  }

  /**
   * Every directory whose direct children are managed worktrees: the default
   * `<stateRoot>/worktrees`, then the configured custom roots. Each is also
   * known by its real path.
   */
  managedWorktreeRoots(): ManagedWorktreeRoot[] {
    return managedWorktreeRoots(this.stateRoot, this.readWorktreeConfig())
  }

  managedWorktreeRootsAsync(): Promise<ManagedWorktreeRoot[]> {
    return managedWorktreeRootsAsync(this.stateRoot, this.readWorktreeConfig())
  }

  privateWorktreeRoots(): string[] {
    const config = this.readWorktreeConfig()
    return [...new Set(configuredWorktreeRoots(config).flatMap(path => {
      try { return [path, nativeRealpath(path)] } catch { return [path] }
    }))]
  }

  /** Where a project's worktrees are created: its configured root, else the global one, else `<stateRoot>/worktrees`. */
  worktreesRoot(projectName?: string): string {
    return resolveWorktreeRoot(this.readWorktreeConfig(), projectName) ?? join(this.stateRoot, 'worktrees')
  }

  worktreePath(worktreeId: string, projectName?: string): string {
    return join(this.worktreesRoot(projectName), validateWorktreeId(worktreeId))
  }

  /** The path recorded locally for this project, including a tree already removed from disk. */
  recordedWorktreePath(project: string, id: string): string | null {
    const metadata = this.readWorktreeMetadata(id)
    if (!metadata || metadata.project !== project) return null
    return this.managedWorktreePath(id, metadata.path, metadata.pooled ? this.poolSlotRoots(metadata) : undefined)
  }

  /** The possible locations of an ID, with aliases of the same root counted once. */
  async managedWorktreePaths(worktreeId: string): Promise<string[]> {
    const id = validateWorktreeId(worktreeId)
    const [slot, roots] = await Promise.all([this.readPoolSlotAsync(id), this.managedWorktreeRootsAsync()])
    return this.managedPathsAtId(id, slot ? this.poolSlotRoots(slot, roots) : roots)
  }

  private managedPathsAtId(id: string, roots: ManagedWorktreeRoot[]): string[] {
    return roots.map(root => join(root.real, id))
      .filter((path, index, all) => all.findIndex(other => sameResolvedPath(other, path)) === index)
  }

  /** The recorded path of a worktree when it is `<managed root>/<id>`, else null. */
  private managedWorktreePath(id: string, path: string, roots = this.managedWorktreeRoots()): string | null {
    if (!WORKTREE_ID_RE.test(id)) return null
    const root = roots.find(root => matchesWorktreePath(root, id, path))
    return root ? join(root.real, id) : null
  }

  private poolSlotRoots(slot: PoolSlot, managed = this.managedWorktreeRoots()): ManagedWorktreeRoot[] {
    if (!slot.root || this.managedWorktreePath(slot.id, slot.path, managed)) return managed
    // The creation record lets a registered slot retire after its root is removed from the configuration.
    return [...managed, { path: dirname(slot.path), real: slot.root }]
  }

  private existingMetadataDirectory(metadata: WorktreeMetadata | PoolSlot, managed = this.managedWorktreeRoots()): boolean {
    const roots = metadata.pooled ? this.poolSlotRoots(metadata, managed) : managed
    const path = this.managedWorktreePath(metadata.id, metadata.path, roots)
    return path !== null && this.isSafeManagedDirectory(path, roots)
  }

  private async existingMetadataDirectoryAsync(metadata: WorktreeMetadata | PoolSlot, managed?: ManagedWorktreeRoot[]): Promise<boolean> {
    managed ??= await this.managedWorktreeRootsAsync()
    const roots = metadata.pooled ? this.poolSlotRoots(metadata, managed) : managed
    const path = this.managedWorktreePath(metadata.id, metadata.path, roots)
    return path !== null && this.isSafeManagedDirectoryAsync(path, roots)
  }

  private async isSafeManagedDirectoryAsync(path: string, roots: ManagedWorktreeRoot[]): Promise<boolean> {
    try {
      const parent = dirname(path)
      const root = roots.find(root => sameResolvedPath(parent, root.real))
      return root !== undefined && (await lstat(parent)).isDirectory() && (await lstat(path)).isDirectory() &&
        sameResolvedPath(await nativeRealpathAsync(path), join(root.real, basename(path)))
    } catch {
      return false
    }
  }

  /** Verify the directory and its root at their canonical paths. */
  private isSafeManagedDirectory(path: string, roots = this.managedWorktreeRoots()): boolean {
    try {
      const parent = dirname(path)
      return lstatSync(parent).isDirectory() && lstatSync(path).isDirectory() &&
        roots.some(root => sameResolvedPath(parent, root.real) &&
          sameResolvedPath(nativeRealpath(path), join(root.real, basename(path))))
    } catch {
      return false
    }
  }

  private worktreeMetadataRoot(): string {
    return join(this.stateRoot, 'worktrees', WORKTREE_METADATA_DIR)
  }

  worktreePrewarmFingerprintPath(worktreeId: string): string {
    return join(this.worktreeMetadataRoot(), `${validateWorktreeId(worktreeId)}.prewarm.json`)
  }

  worktreeBootstrapManifestPath(worktreeId: string): string {
    return join(this.worktreeMetadataRoot(), `${validateWorktreeId(worktreeId)}.bootstrap.json`)
  }

  worktreeMetadataPath(worktreeId: string): string {
    return join(this.worktreeMetadataRoot(), `${validateWorktreeId(worktreeId)}.json`)
  }

  async writeWorktreeMetadata(metadata: WorktreeMetadata | PoolSlot): Promise<void> {
    const root = this.worktreeMetadataRoot()
    await mkdir(dirname(root), { recursive: true })
    if (!(await lstat(dirname(root))).isDirectory()) throw new Error('Managed worktree metadata path is unsafe')
    await mkdir(root, { recursive: true })
    if (!(await lstat(root)).isDirectory()) throw new Error('Managed worktree metadata path is unsafe')
    await persistAsync(root, { [`${validateWorktreeId(metadata.id)}.json`]: metadata })
    invalidateWorktreeReads(this.workspaceRoot, metadata.project)
  }

  async deleteWorktreeMetadata(worktreeId: string, project?: string): Promise<void> {
    for (const path of [
      this.worktreeMetadataPath(worktreeId),
      this.worktreePrewarmFingerprintPath(worktreeId),
      this.worktreeBootstrapManifestPath(worktreeId),
    ]) {
      try {
        await unlink(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    if (project) invalidateWorktreeReads(this.workspaceRoot, project)
  }

  private async createWorktreeMetadata(metadata: WorktreeMetadata, signal?: AbortSignal): Promise<void> {
    const root = this.worktreeMetadataRoot()
    await mkdir(dirname(root), { recursive: true })
    if (!(await lstat(dirname(root))).isDirectory()) throw new Error('Managed worktree metadata path is unsafe')
    await mkdir(root, { recursive: true })
    if (!(await lstat(root)).isDirectory()) throw new Error('Managed worktree metadata path is unsafe')
    signal?.throwIfAborted()
    const path = this.worktreeMetadataPath(metadata.id)
    const file = await open(path, 'wx')
    try {
      try { await file.writeFile(`${JSON.stringify(metadata, null, 2)}\n`, 'utf-8') }
      finally { await file.close() }
    } catch (error) {
      await unlink(path)
      throw error
    }
  }

  readWorktreeMetadata(worktreeId: string, path?: string): WorktreeMetadata | PoolSlot | null {
    if (!WORKTREE_ID_RE.test(worktreeId)) return null
    try {
      const root = nativeRealpath(this.stateRoot)
      path ??= join(root, 'worktrees', WORKTREE_METADATA_DIR, `${worktreeId}.json`)
      if (!isSafeStateRootDescendant(root, path, 'file')) return null
      return parseWorktreeMetadata(worktreeId, readFileSync(path, 'utf-8'))
    } catch {
      return null
    }
  }

  async readWorktreeMetadataAsync(id: string, root?: string): Promise<WorktreeMetadata | PoolSlot | null> {
    if (!WORKTREE_ID_RE.test(id)) return null
    try {
      root ??= await nativeRealpathAsync(this.stateRoot)
      const path = join(root, 'worktrees', WORKTREE_METADATA_DIR, `${id}.json`)
      if (!await safeMetadataFile(root, path)) return null
      return parseWorktreeMetadata(id, await readFile(path, 'utf-8'))
    } catch {
      return null
    }
  }

  async listRawWorktreeMetadataEntriesAsync(): Promise<Array<{ id: string; path: string; metadata: WorktreeMetadata | PoolSlot | null }>> {
    const root = await nativeRealpathAsync(this.stateRoot).catch(() => undefined)
    if (!root) return []
    const dir = join(root, 'worktrees', WORKTREE_METADATA_DIR)
    const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return []
    })
    const result: Array<{ id: string; path: string; metadata: WorktreeMetadata | PoolSlot | null }> = []
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const id = entry.name.slice(0, -'.json'.length)
      if (!WORKTREE_ID_RE.test(id)) continue
      const fullPath = join(dir, entry.name)
      const metadata = await this.readWorktreeMetadataAsync(id, root)
      result.push({ id, path: fullPath, metadata })
    }
    return result
  }

  async listWorktreeMetadataAsync(project?: string): Promise<(WorktreeMetadata | PoolSlot)[]> {
    const root = await nativeRealpathAsync(this.stateRoot).catch(() => undefined)
    if (!root) return []
    const dir = join(root, 'worktrees', WORKTREE_METADATA_DIR)
    const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return []
    })
    const result: (WorktreeMetadata | PoolSlot)[] = []
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const metadata = await this.readWorktreeMetadataAsync(entry.name.slice(0, -'.json'.length), root)
      if (metadata && (project === undefined || metadata.project === project)) result.push(metadata)
    }
    return result
  }

  private listWorktreeMetadata(): (WorktreeMetadata | PoolSlot)[] {
    const root = this.worktreeMetadataRoot()
    if (!existsSync(root)) return []
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => this.readWorktreeMetadata(entry.name.slice(0, -'.json'.length)))
      .filter(metadata => metadata !== null)
  }

  private async currentBranch(path: string): Promise<string | null> {
    try {
      const branch = (await this.gitAsync(path, ['branch', '--show-current'])).trim()
      if (branch) return branch
      const head = (await this.gitAsync(path, ['rev-parse', '--short', 'HEAD'])).trim()
      return head || null
    } catch {
      return null
    }
  }

  private async attachedBranch(path: string, signal?: AbortSignal): Promise<string | null> {
    try {
      const branch = (await this.gitAsync(path, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal })).trim()
      return branch || null
    } catch {
      signal?.throwIfAborted()
      return null
    }
  }

  private async isClean(path: string, signal?: AbortSignal): Promise<boolean> {
    try {
      return (await this.gitAsync(path, ['--no-optional-locks', 'status', '--porcelain', '-unormal'], { signal, work: 'git' })).trim() === ''
    } catch {
      signal?.throwIfAborted()
      return false
    }
  }

  private async localBranchExists(path: string, branch: string): Promise<boolean> {
    try {
      await this.gitAsync(path, ['rev-parse', '--verify', `refs/heads/${branch}`])
      return true
    } catch {
      return false
    }
  }

  private async resolveTargetBranch(project: ProjectEntry): Promise<string | null> {
    const candidates = [
      project.defaultBranch,
      'main',
      'master',
    ].filter((branch): branch is string => Boolean(branch?.trim()))

    for (const branch of candidates) {
      if (await this.localBranchExists(project.path, branch)) return branch
    }
    return null
  }

  private async dirtyDetails(path: string): Promise<WorktreeDirtyDetails> {
    const entries = parsePorcelainStatus(await this.gitAsync(path, ['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all'], { work: 'git' }))
    const files = unique(entries.flatMap((entry) => entry.original_path ? [entry.original_path, entry.path] : [entry.path]))
    const untracked: WorktreeUntrackedContent[] = []
    for (const entry of entries) {
      if (entry.status === '??') untracked.push(await this.untrackedContent(path, entry.path))
    }
    return {
      dirty: entries.length > 0,
      status: entries.map(formatDirtyStatus),
      files,
      entries,
      tracked_diff: boundedText(await this.gitAsync(path, ['diff', '--'], { work: 'git' }), DIRTY_TEXT_LIMIT),
      staged_diff: boundedText(await this.gitAsync(path, ['diff', '--cached', '--'], { work: 'git' }), DIRTY_TEXT_LIMIT),
      untracked_text: untracked,
    }
  }

  private async untrackedContent(root: string, relativePath: string): Promise<WorktreeUntrackedContent> {
    const path = join(root, relativePath)
    try {
      const info = await stat(path)
      if (!info.isFile()) {
        return { path: relativePath, omitted: true, reason: 'not_file' }
      }
      if (info.size > UNTRACKED_LARGE_LIMIT) {
        return { path: relativePath, size: info.size, omitted: true, reason: 'large' }
      }
      const buffer = await readFile(path)
      if (buffer.includes(0)) {
        return { path: relativePath, size: info.size, omitted: true, reason: 'binary' }
      }
      return {
        path: relativePath,
        size: info.size,
        content: boundedText(buffer.toString('utf-8'), UNTRACKED_TEXT_LIMIT),
        ...(buffer.length > UNTRACKED_TEXT_LIMIT ? { omitted: true, reason: 'truncated' } : {}),
      }
    } catch (error) {
      return { path: relativePath, omitted: true, reason: `read_error: ${errorMessage(error)}` }
    }
  }

  private async checkRemoteTarget(path: string, branch: string): Promise<WorktreeRemoteCheck> {
    if (!await this.remoteExists(path, 'origin')) {
      return { status: 'skipped', remote: 'origin', branch, reason: 'origin remote not configured' }
    }

    const remoteRef = `refs/remotes/origin/${branch}`
    const remoteShaBeforeFetch = await this.revParse(path, remoteRef) ?? undefined
    try {
      await this.gitAsync(path, ['fetch', 'origin', branch], { work: 'git' })
    } catch (error) {
      const message = errorMessage(error)
      if (!remoteShaBeforeFetch && message.match(/couldn't find remote ref|could not find remote ref/iu)) {
        return { status: 'skipped', remote: 'origin', branch, reason: `origin/${branch} was not found` }
      }
      return {
        status: 'failed',
        remote: 'origin',
        branch,
        error: message,
      }
    }

    const localSha = await this.revParse(path, `refs/heads/${branch}`) ?? undefined
    const remoteSha = await this.revParse(path, remoteRef) ?? undefined
    if (!remoteSha) {
      return { status: 'skipped', remote: 'origin', branch, local_sha: localSha, reason: `origin/${branch} was not found` }
    }
    if (localSha === remoteSha) {
      return { status: 'checked', remote: 'origin', branch, local_sha: localSha, remote_sha: remoteSha }
    }
    if (!localSha) {
      return {
        status: 'failed',
        remote: 'origin',
        branch,
        remote_sha: remoteSha,
        reason: 'count_unavailable',
        error: `Local target branch '${branch}' could not be resolved; refusing to allow merge without ancestry counts`,
      }
    }

    // Compute both ancestry counts from the exact captured SHAs so a concurrent
    // fetch mutating refs/remotes/origin/<branch> cannot skew the decision.
    const remoteAheadBy = await this.revListCount(path, `${localSha}..${remoteSha}`)
    const localAheadBy = await this.revListCount(path, `${remoteSha}..${localSha}`)
    if (remoteAheadBy === null || localAheadBy === null) {
      return {
        status: 'failed',
        remote: 'origin',
        branch,
        local_sha: localSha,
        remote_sha: remoteSha,
        ...(remoteAheadBy !== null ? { remote_ahead_by: remoteAheadBy } : {}),
        ...(localAheadBy !== null ? { local_ahead_by: localAheadBy } : {}),
        reason: 'count_unavailable',
        error: `Could not compute ancestry counts between local '${branch}' and origin/${branch}; refusing to allow merge`,
      }
    }
    if (remoteAheadBy > 0) {
      return {
        status: 'failed',
        remote: 'origin',
        branch,
        local_sha: localSha,
        remote_sha: remoteSha,
        remote_ahead_by: remoteAheadBy,
        ...(localAheadBy > 0 ? { local_ahead_by: localAheadBy } : {}),
        reason: 'remote_ahead',
        error: `Local main checkout branch '${branch}' is behind origin/${branch} by ${remoteAheadBy} commit(s). Orchestrator agent must update the main checkout from remote before retrying worktree_merge.`,
      }
    }
    if (remoteAheadBy === 0 && localAheadBy > 0) {
      // Local target is strictly ahead of origin and not behind it; allow the merge.
      return {
        status: 'checked',
        remote: 'origin',
        branch,
        local_sha: localSha,
        remote_sha: remoteSha,
        remote_ahead_by: remoteAheadBy,
        local_ahead_by: localAheadBy,
      }
    }
    return {
      status: 'failed',
      remote: 'origin',
      branch,
      local_sha: localSha,
      remote_sha: remoteSha,
      remote_ahead_by: remoteAheadBy,
      local_ahead_by: localAheadBy,
      reason: 'sha_mismatch',
      error: `Local target branch '${branch}' is stale relative to origin/${branch}`,
    }
  }

  private async pushGitCheckout(project: string, path: string, worktreeId?: string): Promise<ProjectGitPushResult> {
    const base = {
      project,
      ...(worktreeId ? { worktree_id: worktreeId } : {}),
      path,
    }

    const result = await new GitRepository(path).push({ requireClean: true })
    if (result.pushed) {
      return {
        ...base,
        branch: result.branch,
        remote: result.remote,
        pushed: true,
        summary: `Pushed ${project}${worktreeId ? ` worktree ${worktreeId}` : ''} branch ${result.branch} to origin.`,
      }
    }

    if (result.reason === 'dirty') {
      return this.gitPushFailure({
        ...base,
        branch: result.branch,
        dirty: await this.dirtyDetails(path),
        reason: result.reason,
        error: result.error,
      })
    }
    if (result.reason === 'push_failed') {
      return this.gitPushFailure({
        ...base,
        branch: result.branch,
        remote: 'origin',
        reason: result.reason,
        error: result.error,
      })
    }
    if (result.reason === 'origin_missing') {
      return this.gitPushFailure({
        ...base,
        branch: result.branch,
        reason: result.reason,
        error: result.error,
      })
    }
    return this.gitPushFailure({
      ...base,
      reason: result.reason,
      error: result.error,
    })
  }

  private gitPushFailure(result: Omit<ProjectGitPushResult, 'pushed' | 'summary'> & { summary?: string }): ProjectGitPushResult {
    const target = result.worktree_id
      ? `worktree ${result.worktree_id}`
      : result.project
        ? `project ${result.project}`
        : 'target'
    return {
      ...result,
      pushed: false,
      summary: result.summary ?? `Push failed for ${target}: ${result.reason ?? 'unknown'}.`,
    }
  }

  private gitPullFailure(result: Omit<ProjectGitPullResult, 'pulled' | 'summary'> & { summary?: string }): ProjectGitPullResult {
    return {
      ...result,
      pulled: false,
      summary: result.summary ?? `Pull failed for project ${result.project}: ${result.reason ?? 'unknown'}.`,
    }
  }

  private async remoteExists(path: string, remote: string): Promise<boolean> {
    try {
      await this.gitAsync(path, ['remote', 'get-url', remote])
      return true
    } catch {
      return false
    }
  }

  private async revParse(path: string, ref: string): Promise<string | null> {
    try {
      return (await this.gitAsync(path, ['rev-parse', '--verify', ref])).trim() || null
    } catch {
      return null
    }
  }

  private async revListCount(path: string, range: string): Promise<number | null> {
    try {
      const value = (await this.gitAsync(path, ['rev-list', '--count', range])).trim()
      const count = Number(value)
      return Number.isInteger(count) ? count : null
    } catch {
      return null
    }
  }

  private async commitList(path: string, range: string): Promise<WorktreeMergeCommit[]> {
    try {
      return (await this.gitAsync(path, ['log', '--format=%H%x00%s', range], { work: 'git' }))
        .split(/\r?\n/u)
        .filter(Boolean)
        .map((line) => {
          const [sha, subject = ''] = line.split('\0')
          return { sha, subject }
        })
    } catch {
      return []
    }
  }

  private async isAncestor(path: string, ancestor: string, descendant: string): Promise<boolean> {
    try {
      await this.gitAsync(path, ['merge-base', '--is-ancestor', ancestor, descendant])
      return true
    } catch {
      return false
    }
  }

  private async restoreBaseCheckout(path: string, targetBranch: string, priorBranch?: string, priorHead?: string): Promise<WorktreeBaseRestore> {
    const ref = priorBranch ?? priorHead
    if (!ref) return { status: 'unavailable' }
    if (priorBranch === targetBranch) return { status: 'not_needed', ref: priorBranch }

    try {
      if (priorBranch) {
        await this.gitAsync(path, ['checkout', priorBranch], { work: 'git' })
        return { status: 'restored', ref: priorBranch }
      }
      await this.gitAsync(path, ['checkout', '--detach', priorHead as string], { work: 'git' })
      return { status: 'restored', ref: priorHead }
    } catch (error) {
      return {
        status: 'failed',
        ref,
        error: errorMessage(error),
      }
    }
  }

  private async gitAsync(cwd: string, args: string[], options?: { signal?: AbortSignal; work?: 'git' }): Promise<string> {
    const signal = options?.signal
    signal?.throwIfAborted()
    const result = await runGit(cwd, args, { gitBin: this.gitBin, ...options })
    signal?.throwIfAborted()
    if (result.code !== 0) {
      throw new Error(result.stderr.trim() || result.stdout.trim() || `git exited with code ${result.code}`)
    }
    return result.stdout
  }

  /** Run git and return its trimmed stdout, or null when the command fails. */
  private async gitOutputAsync(cwd: string, args: string[]): Promise<string | null> {
    const result = await runGit(cwd, args, { gitBin: this.gitBin })
    if (result.code !== 0) return null
    return result.stdout.trim() || null
  }

  async commitLog(projectName: string, limit: number): Promise<{ project: string; commits: Array<{ sha: string; authored_at: string; author_name: string; subject: string }> }> {
    const l = Number.isInteger(limit) && limit >= 1 && limit <= 100 ? Math.floor(limit) : 20
    const project = this.getProject(projectName, await discoverProjectsAsync(this.workspaceRoot))
    const args = ['log', `--max-count=${l}`, '--format=%H%x1f%aI%x1f%an%x1f%s']
    const output = await this.gitAsync(project.path, args)
    const lines = output.split(/\r?\n/u).filter(Boolean)
    const commits = lines.map((line) => {
      const [sha, authored_at, author_name, ...subjectParts] = line.split('\x1f')
      return {
        sha: sha ?? '',
        authored_at: authored_at ?? '',
        author_name: author_name ?? '',
        subject: subjectParts.join('\x1f'),
      }
    })
    return { project: project.name, commits }
  }

  /**
   * Register a new project by writing its `.wyproj` metadata. Refuses an id
   * that is already discovered or whose `.wyproj` or legacy `.fmproj` already
   * exists, and never writes any file other than the one `.wyproj`.
   */
  async registerProject(input: {
    project: string
    description: string
    display_name?: string
    checkout_path?: string
    git_remote?: string
    default_branch?: string
  }): Promise<ProjectRegisterResult> {
    const project = input.project?.trimStart() ?? ''
    const segments = project.split('/')
    const validId = segments.every(segment => PROJECT_ID_SEGMENT_RE.test(segment) && isPortablePathSegment(segment))
    if (!validId) {
      throw new ProjectConfigError(
        'invalid_project_id',
        `Project id '${input.project}' is invalid: use one or more '/'-separated segments of ` +
        `[A-Za-z0-9._-] without Windows device names or trailing dots or spaces.`,
      )
    }

    const description = input.description?.trim() ?? ''
    if (!description) {
      throw new ProjectConfigError('invalid_description', 'A non-empty project description is required.')
    }

    const lastSegment = segments[segments.length - 1] as string
    const projectsDir = join(this.workspaceRoot, 'projects')
    const projectDir = join(projectsDir, ...segments)
    // Discovery uses the spelling on disk, including any existing parent directories.
    const [realRoot, realDir] = await Promise.all([
      canonicalizeNearestExisting(projectsDir), canonicalizeNearestExisting(projectDir),
    ])
    const actualId = relative(realRoot, realDir).split(sep).join('/')
    if (actualId !== project && actualId.toLowerCase() === project.toLowerCase()) {
      throw new ProjectConfigError('invalid_project_id', `Project id '${project}' differs in case from the directory. Use '${actualId}'.`)
    }
    const filePath = join(projectDir, `${lastSegment}.wyproj`)
    const legacyFilePath = join(projectDir, `${lastSegment}.fmproj`)

    const discovered = await discoverProjectsAsync(this.workspaceRoot)
    if (discovered.has(project) || await pathExists(filePath) || await pathExists(legacyFilePath)) {
      throw new ProjectConfigError('project_exists', `Project '${project}' is already registered.`)
    }

    let checkoutPath: string | undefined
    if (input.checkout_path !== undefined) {
      const raw = input.checkout_path.trim()
      if (!isAbsolute(raw)) {
        throw new ProjectConfigError('not_absolute', `Checkout path '${input.checkout_path}' must be an absolute path.`)
      }
      if (!await pathExists(raw) || !(await stat(raw)).isDirectory()) {
        throw new ProjectConfigError('checkout_missing', `Checkout path '${raw}' does not exist or is not a directory.`)
      }
      checkoutPath = resolve(raw)
    }

    let gitRemote = input.git_remote?.trim() || undefined
    let defaultBranch = input.default_branch?.trim() || undefined
    if (checkoutPath !== undefined) {
      const isWorkTree = await this.gitOutputAsync(checkoutPath, ['rev-parse', '--is-inside-work-tree']) === 'true'
      if (isWorkTree) {
        const repository = new GitRepository(checkoutPath)
        if (gitRemote === undefined) {
          gitRemote = (await repository.remoteUrl('origin')) ?? undefined
        }
        if (defaultBranch === undefined) {
          defaultBranch = (await repository.defaultBranch()) ?? undefined
        }
      }
    }

    if (defaultBranch && isNonLocalBranch(defaultBranch)) {
      throw new ProjectConfigError('invalid_branch', 'Choose a local Git branch.')
    }
    const yamlValue: Record<string, unknown> = { name: project.slice(project.lastIndexOf('/') + 1) }
    const displayName = input.display_name?.trim()
    if (displayName) yamlValue.display_name = displayName
    yamlValue.description = description
    if (gitRemote !== undefined || defaultBranch !== undefined) {
      yamlValue.git = {
        ...(gitRemote !== undefined ? { remote: gitRemote } : {}),
        ...(defaultBranch !== undefined ? { default_branch: defaultBranch } : {}),
      }
    }
    if (checkoutPath !== undefined) {
      yamlValue.hosts = { [this.hostname]: checkoutPath }
    }

    await mkdir(projectDir, { recursive: true })
    try {
      await writeFile(filePath, stringify(yamlValue), { encoding: 'utf-8', flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      throw new ProjectConfigError('project_exists', `Project '${project}' is already registered.`)
    }
    invalidateProjectCache()

    return {
      project,
      file: relative(this.workspaceRoot, filePath).replace(/\\/gu, '/'),
      path: checkoutPath ?? null,
      ...(gitRemote !== undefined ? { git_remote: gitRemote } : {}),
      ...(defaultBranch !== undefined ? { default_branch: defaultBranch } : {}),
      registered: true,
    }
  }

}

function sameMetadata(left: WorktreeMetadata | PoolSlot | null | undefined, right: WorktreeMetadata | PoolSlot | null): boolean {
  return JSON.stringify(normalizeWorktreeMetadataForCompare(left)) === JSON.stringify(normalizeWorktreeMetadataForCompare(right))
}

function parseWorktreeMetadata(id: string, content: string): WorktreeMetadata | PoolSlot | null {
  return parseWorktreeMetadataRecord(id, content)
}

function preferredHostKey(hostname: string): string | null {
  const trimmed = hostname.trim()
  if (!trimmed) return null

  const hasLocalSuffix = trimmed.toLowerCase().endsWith('.local')
  const withoutLocal = hasLocalSuffix
    ? trimmed.slice(0, -'.local'.length)
    : trimmed
  const suffixless = withoutLocal.replace(/-\d+$/u, '')
  const strippedOrdinal = suffixless !== withoutLocal

  if (!hasLocalSuffix && !strippedOrdinal) return null

  if (!suffixless) return null
  return `${suffixless}.local`
}

function hostMappingHint(hostname: string): string {
  const preferred = preferredHostKey(hostname)
  if (!preferred || preferred === hostname.trim()) return ''

  return ` Host matching ignores trailing -<digits> and .local; prefer suffix-less host key '${preferred}' when configuring this machine.`
}

function validateWorktreeId(value: string): string {
  const id = value.trim()
  if (!WORKTREE_ID_RE.test(id)) {
    throw new Error('worktree id must be 8 letters, numbers, underscores, or dashes')
  }
  return id
}

function validateManagedBranchName(value: string): string {
  const name = value.trim()
  if (!name) throw new Error('branch must not be empty')
  if (isNonLocalBranch(name)) {
    throw new Error(`branch '${name}' must not be a remote-tracking or fully qualified ref`)
  }
  if (name === 'main' || name === 'master') {
    throw new Error(`branch '${name}' is protected and cannot be used for a managed worktree`)
  }
  if (
    /\s/u.test(name) ||
    !/^[A-Za-z0-9._/-]+$/u.test(name) ||
    name.includes('..') ||
    name.includes('@{') ||
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.endsWith('.') ||
    name.endsWith('.lock')
  ) {
    throw new Error(`branch '${name}' is not a valid branch name`)
  }
  if (!name.startsWith(MANAGED_WORKTREE_BRANCH_PREFIX) || isPoolParkingBranch(name)) {
    throw new Error(`branch '${name}' must be under the managed prefix '${MANAGED_WORKTREE_BRANCH_PREFIX}'`)
  }
  return name
}

function normalizePath(path: string): string {
  try {
    return nativeRealpath(path)
  } catch {
    return resolve(path)
  }
}

async function normalizePathAsync(path: string): Promise<string> {
  try { return await nativeRealpathAsync(path) } catch { return resolve(path) }
}

function parsePorcelainStatus(output: string): WorktreeDirtyFile[] {
  return output
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => {
      const status = line.slice(0, 2)
      const rawPath = line.length > 3 ? line.slice(3) : ''
      const renameIndex = rawPath.indexOf(' -> ')
      const originalPath = renameIndex >= 0 ? decodeGitPath(rawPath.slice(0, renameIndex)) : undefined
      const path = decodeGitPath(renameIndex >= 0 ? rawPath.slice(renameIndex + ' -> '.length) : rawPath)
      return {
        status,
        path,
        ...(originalPath ? { original_path: originalPath } : {}),
        index_status: status[0] ?? ' ',
        worktree_status: status[1] ?? ' ',
      }
    })
}

function decodeGitPath(path: string): string {
  const trimmed = path.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const decoded = JSON.parse(trimmed) as unknown
      if (typeof decoded === 'string') return decoded
    } catch {
      return trimmed
    }
  }
  return trimmed
}

function formatDirtyStatus(entry: WorktreeDirtyFile): string {
  return entry.original_path
    ? `${entry.status} ${entry.original_path} -> ${entry.path}`
    : `${entry.status} ${entry.path}`
}

function unique(values: string[]): string[] {
  return [...new Set(values)]
}

function boundedText(value: string, limit: number): string {
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}\n[truncated ${value.length - limit} chars]`
}

function errorMessage(error: unknown): string {
  if (!error || typeof error !== 'object') return String(error)
  const err = error as Error & { stderr?: unknown; stdout?: unknown }
  const parts = [err.message || String(error)]
  const stderr = bufferText(err.stderr).trim()
  const stdout = bufferText(err.stdout).trim()
  if (stderr) parts.push(stderr)
  if (stdout) parts.push(stdout)
  return parts.join('\n')
}

function bufferText(value: unknown): string {
  if (Buffer.isBuffer(value)) return value.toString('utf-8')
  if (typeof value === 'string') return value
  return ''
}
