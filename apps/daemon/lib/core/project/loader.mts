import { readFileSync, readdirSync, type Dirent } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { dirname, join, relative, resolve, win32 } from 'node:path'
import { isPortablePathSegment } from '@wrenyard/paths'
import { isNonLocalBranch } from '@wrenyard/protocol/common'
import {
  isValidLocalBranchName,
  isValidPipelineCheckoutBranch,
  isValidPipelineCheckoutRef,
  PIPELINE_NOTIFY_POLICIES,
  PIPELINE_REVIEW_KINDS,
  type PipelineCheckoutConfig,
  type PipelineConfig,
  type PipelineNotifyPolicy,
  type PipelineReviewKind,
  type PipelineTrigger,
} from '@wrenyard/protocol/pipeline'
import { parse as parseYaml } from 'yaml'
import { parseSchedule } from '../../daemon/services/bot-agents/routine-schedule.mts'
import { fileIdentity, fileIdentityAsync } from '../file-identity.mts'
import type { FmprojConfig, ProjectNode } from './types.mts'

export type { FmprojConfig, ProjectNode } from './types.mts'

type UnknownRecord = Record<string, unknown>

const WYPROJ_EXT = '.wyproj'
/** Legacy registration file extension. Still loaded unless a `.wyproj` shares its directory and name. */
const FMPROJ_EXT = '.fmproj'
const PROJECT_FILE_EXTS = [WYPROJ_EXT, FMPROJ_EXT] as const
const FLAT_NAME_RE = /^[A-Za-z0-9._-]+$/u
const ROOT_SCOPE = '__root__'
export const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'out', 'build', 'coverage'])
const ORDINAL_RE = /-\d+$/u
const DISPLAY_NAME_MAX = 80
const warnedAmbiguousCanonicalHosts = new Set<string>()

export function hostDisplayName(hostname: string): string {
  return hostname.trim().replace(/(?:\.local)+$/i, '').trimEnd()
}

export function canonicalize(hostname: string): string {
  let s = hostDisplayName(hostname).toLowerCase()
  if (ORDINAL_RE.test(s)) s = s.slice(0, s.lastIndexOf('-'))
  return s
}

export function resolveHostPath(hosts: Record<string, string> | undefined, hostname: string): string | null {
  if (!hosts) return null
  const key = hostname.trim()
  if (!key) return null

  // Exact match always wins
  const exact = hosts[key]
  if (exact !== undefined) return exact

  // Canonical fallback
  const canonicalHost = canonicalize(key)
  let bestKey: string | null = null
  let bestIsOrdinal = false
  let ambiguousKeys: string[] = []

  for (const hostKey of Object.keys(hosts)) {
    if (canonicalize(hostKey) !== canonicalHost) continue

    const isOrdinal = ORDINAL_RE.test(hostDisplayName(hostKey))

    if (bestKey === null) {
      bestKey = hostKey
      bestIsOrdinal = isOrdinal
      continue
    }

    // Prefer suffix-less (non-ordinal) key
    if (!isOrdinal && bestIsOrdinal) {
      ambiguousKeys.push(bestKey)
      bestKey = hostKey
      bestIsOrdinal = false
    } else {
      ambiguousKeys.push(hostKey)
    }
  }

  if (ambiguousKeys.length > 0) {
    const matchingKeys = [bestKey!, ...ambiguousKeys]
    const matchingPaths = new Set(matchingKeys.map((hostKey) => hosts[hostKey]))

    if (matchingPaths.size > 1 && !warnedAmbiguousCanonicalHosts.has(canonicalHost)) {
      warnedAmbiguousCanonicalHosts.add(canonicalHost)
      console.warn(
        `[wrenyard] ambiguous hostname canonical match for '${key}': ` +
        `keys [${matchingKeys.join(', ')}] all resolve to '${canonicalHost}'. Using '${bestKey}'.`,
      )
    }
  }

  return bestKey !== null ? hosts[bestKey] : null
}

/** Project name stem of a `.wyproj` or legacy `.fmproj` file name; null for any other file. */
export function projectFileStem(fileName: string): string | null {
  for (const ext of PROJECT_FILE_EXTS) {
    if (fileName.endsWith(ext)) return fileName.slice(0, -ext.length)
  }
  return null
}

/** True for a project definition file: `.wyproj`, or the legacy `.fmproj` still loaded during the transition. */
export function isProjectDefinitionFile(fileName: string): boolean {
  return projectFileStem(fileName) !== null
}

// A damaged definition still owns its children's namespace, even without a loaded node.
interface ProjectScope {
  id: string
  node: ProjectNode | null
}

interface Discovery {
  root: string
  projects: Map<string, ProjectNode>
  invalidRoots: Set<string>
  siblingNames: Map<string, Set<string>>
  inputs: Map<string, string | undefined>
}

let cached: Discovery | undefined
let cacheRevision = 0
const pendingDiscoveries = new Map<string, Promise<Map<string, ProjectNode>>>()

function newDiscovery(root: string): Discovery {
  return { root, projects: new Map(), invalidRoots: new Set(), siblingNames: new Map(), inputs: new Map() }
}

/** Only failed definitions at projects/<root>/<root>.* in the current scan. */
export function invalidProjectRoots(workspaceRoot: string): ReadonlySet<string> {
  return cached?.root === resolve(workspaceRoot) ? cached.invalidRoots : new Set()
}

export function discoverProjects(workspaceRoot: string, verify = false): Map<string, ProjectNode> {
  const root = resolve(workspaceRoot)
  if (cached?.root === root && (!verify || [...cached.inputs].every(([path, identity]) => fileIdentity(path) === identity))) {
    return cached.projects
  }
  const discovery = newDiscovery(root)
  scanDirectory(join(root, 'projects'), null, discovery)
  cacheRevision += 1
  cached = discovery
  return discovery.projects
}

/** Share a single asynchronous scan for concurrent project requests on a cold cache. */
export function discoverProjectsAsync(workspaceRoot: string, verify = false): Promise<Map<string, ProjectNode>> {
  const root = resolve(workspaceRoot)
  if (cached?.root === root) return verify ? verifyProjectsAsync(root) : Promise.resolve(cached.projects)
  const existing = pendingDiscoveries.get(root)
  if (existing) return existing

  const revision = cacheRevision
  const discovery = newDiscovery(root)
  const pending = scanDirectoryAsync(join(root, 'projects'), null, discovery).then(() => {
    if (pendingDiscoveries.get(root) !== pending) return discoverProjectsAsync(root, verify)
    pendingDiscoveries.delete(root)
    if (cached?.root === root) return cached.projects
    // A synchronous refresh may have published a different workspace while this scan was in flight.
    if (revision === cacheRevision) cached = discovery
    return discovery.projects
  }, error => {
    if (pendingDiscoveries.get(root) === pending) pendingDiscoveries.delete(root)
    throw error
  })
  pendingDiscoveries.set(root, pending)
  return pending
}

export async function verifyProjectsAsync(workspaceRoot: string): Promise<Map<string, ProjectNode>> {
  const root = resolve(workspaceRoot)
  const snapshot = cached
  if (snapshot?.root === root) {
    for (const [path, identity] of snapshot.inputs) {
      if (await fileIdentityAsync(path) === identity) continue
      if (cached === snapshot) invalidateProjectCache()
      break
    }
  }
  return discoverProjectsAsync(root)
}

export function invalidateProjectCache(): void {
  cached = undefined
  cacheRevision += 1
  pendingDiscoveries.clear()
}

export function findProject(projectId: string): ProjectNode | null {
  const key = projectId.trim()
  if (!key) return null
  return cached?.projects.get(key) ?? null
}

export function resolveProjectPath(projectId: string, hostname: string): string | null {
  const project = findProject(projectId)
  if (!project) return null

  return resolveHostPath(project.config.hosts, hostname)
}

export function getAncestorChain(project: ProjectNode): ProjectNode[] {
  const chain: ProjectNode[] = []
  let current: ProjectNode | null = project

  while (current) {
    chain.unshift(current)
    current = current.parent
  }

  return chain
}

function scanDirectory(dir: string, parent: ProjectScope | null, discovery: Discovery): void {
  const identity = fileIdentity(dir)
  discovery.inputs.set(dir, identity)
  if (identity === undefined) return

  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const definitions = projectDefinitions(dir, entries)
  for (const { file, replacedBy } of definitions) {
    discovery.inputs.set(file, fileIdentity(file))
    if (ignoredLegacyFile(file, replacedBy, discovery.root)) continue
    try {
      loadProjectFromFile(file, readFileSync(file, 'utf-8'), parent, discovery)
    } catch (error) { reportInvalidProject(discovery, file, error) }
  }
  for (const child of childDirectories(dir, entries, definitions, parent, discovery)) scanDirectory(child.path, child.parent, discovery)
}

async function scanDirectoryAsync(dir: string, parent: ProjectScope | null, discovery: Discovery): Promise<void> {
  const identity = await fileIdentityAsync(dir)
  discovery.inputs.set(dir, identity)
  if (identity === undefined) return

  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const definitions = projectDefinitions(dir, entries)
  for (const { file, replacedBy } of definitions) {
    discovery.inputs.set(file, await fileIdentityAsync(file))
    if (ignoredLegacyFile(file, replacedBy, discovery.root)) continue
    try {
      loadProjectFromFile(file, await readFile(file, 'utf-8'), parent, discovery)
    } catch (error) { reportInvalidProject(discovery, file, error) }
  }
  for (const child of childDirectories(dir, entries, definitions, parent, discovery)) await scanDirectoryAsync(child.path, child.parent, discovery)
}

function projectDefinitions(dir: string, entries: Dirent[]) {
  const definitions = entries.flatMap(entry => {
    const stem = entry.isFile() ? projectFileStem(entry.name) : null
    return stem === null ? [] : [{ name: entry.name, stem }]
  })
  const primary = new Set(definitions.filter(({ name }) => name.endsWith(WYPROJ_EXT)).map(({ stem }) => stem))
  return definitions.map(({ name, stem }) => ({
    stem, file: join(dir, name),
    replacedBy: name.endsWith(FMPROJ_EXT) && primary.has(stem) ? join(dir, `${stem}${WYPROJ_EXT}`) : undefined,
  }))
}

function ignoredLegacyFile(file: string, replacement: string | undefined, root: string): boolean {
  if (!replacement) return false
  console.warn(`[wrenyard] ${relative(root, file)} is ignored: ${relative(root, replacement)} replaces the legacy file.`)
  return true
}

function childDirectories(dir: string, entries: Dirent[], definitions: ReturnType<typeof projectDefinitions>, parent: ProjectScope | null, discovery: Discovery) {
  const byName = new Map<string, ProjectScope>()
  for (const { stem, replacedBy } of definitions) {
    if (replacedBy) continue
    const id = buildProjectId(dir, stem, discovery.root)
    byName.set(stem, { id, node: discovery.projects.get(id) ?? parent?.node ?? null })
  }
  const implicitParent = byName.size === 1 ? byName.values().next().value! : parent
  return entries.filter(entry => entry.isDirectory() && !SKIP_DIRS.has(entry.name))
    .map(entry => ({ path: join(dir, entry.name), parent: byName.get(entry.name) ?? implicitParent }))
}

function reportInvalidProject(discovery: Discovery, file: string, error: unknown): void {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
  const path = relative(discovery.root, file).replaceAll('\\', '/')
  const parts = path.split('/')
  if (parts.length === 3 && projectFileStem(parts[2]) === parts[1]) discovery.invalidRoots.add(parts[1])
  console.error(`Skipping invalid project ${path}: ${(error as Error).message}`)
}

function loadProjectFromFile(filePath: string, source: string, scope: ProjectScope | null, discovery: Discovery): void {
  const { root: workspaceRoot, projects, siblingNames } = discovery
  const fileName = filePath.replace(/^.*[\\/]/u, '')
  const expectedName = projectFileStem(fileName)
  const raw: unknown = parseYaml(source, { prettyErrors: false })
  if (!isRecord(raw)) throw new Error('YAML must be an object')

  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  const description = typeof raw.description === 'string' ? raw.description.trim() : ''
  const displayName = parseOptionalDisplayName(fileName, raw.display_name)

  if (!name) throw new Error('missing name')
  if (!description) throw new Error('missing description')
  if (!FLAT_NAME_RE.test(name)) {
    throw new Error(`Invalid project name '${name}' in ${fileName}`)
  }
  if (name !== expectedName) {
    throw new Error(`Project name '${name}' does not match filename '${expectedName}' in ${fileName}`)
  }

  const git = parseGit(raw.git)
  const projectDir = dirname(filePath)
  const projectFile = relative(workspaceRoot, filePath)
  if (raw.worktree !== undefined && !git) {
    console.error(`Ignoring worktree config in ${projectFile}: pure group project has no git config`)
  }
  const worktree = git ? parseWorktree(raw.worktree, projectFile) : undefined
  const delivery = parseDelivery(raw, projectFile)
  const automation = parseAutomation(raw.automation, {
    hasGit: Boolean(git),
    worktreePoolInvalid: Boolean(worktree?.poolInvalid),
    projectFile,
  })
  const env = parseEnv(raw.env, projectFile)
  const parentScope = scope?.id ?? ROOT_SCOPE
  const siblings = siblingNames.get(parentScope) ?? new Set<string>()
  if (siblings.has(name)) {
    throw new Error(`Duplicate project name '${name}' under the same parent`)
  }
  siblings.add(name)
  siblingNames.set(parentScope, siblings)

  const projectId = buildProjectId(projectDir, name, workspaceRoot)
  const config: FmprojConfig = {
    name,
    description,
    ...(displayName ? { displayName } : {}),
    ...(worktree ? { worktree } : {}),
    ...(delivery ? { delivery } : {}),
    ...(automation ? { automation } : {}),
    ...(env ? { env } : {}),
    git,
    hosts: parseHosts(raw.hosts),
  }
  if (!config.hosts) delete config.hosts
  if (!config.git) delete config.git

  const existing = projects.get(projectId)
  if (existing) {
    throw new Error(`Duplicate project '${projectId}' found in ${fileName}`)
  }

  const parent = scope?.node ?? null
  const project: ProjectNode = {
    id: projectId,
    flatName: name,
    dirPath: projectDir,
    file: filePath,
    config,
    parent,
    children: [],
  }

  projects.set(projectId, project)
  if (parent) parent.children.push(project)
}

/** The project id is the directory path under `projects/` when it already ends with the project name. */
function buildProjectId(projectDir: string, projectName: string, workspaceRoot: string): string {
  const projectsRoot = join(workspaceRoot, 'projects')
  const relativePath = relative(projectsRoot, projectDir)
  const normalized = relativePath === '.' ? '' : relativePath.replace(/\\/gu, '/')
  if (!normalized) return projectName
  return normalized.endsWith(`/${projectName}`) || normalized === projectName
    ? normalized
    : `${normalized}/${projectName}`
}

/** A declared `git` block makes the project a Git project even without a remote; only an absent or non-object block is a pure group. */
function parseGit(raw: unknown): FmprojConfig['git'] {
  if (!isRecord(raw)) return undefined

  const remote = typeof raw.remote === 'string' ? raw.remote.trim() : ''
  const defaultBranch = typeof raw.default_branch === 'string' ? raw.default_branch.trim() : ''
  if (isNonLocalBranch(defaultBranch)) throw new Error('git.default_branch must name a local branch')
  return {
    remote,
    ...(defaultBranch ? { default_branch: defaultBranch } : {}),
  }
}

function parseDelivery(project: UnknownRecord, file: string): FmprojConfig['delivery'] {
  let raw = project.delivery
  let field = 'delivery.checks'
  if (isRecord(project.automation) && 'ci' in project.automation) {
    console.warn(`[wrenyard] ${file}: automation.ci is deprecated. Use delivery.checks instead. Delivery settings take precedence.`)
    if (raw === undefined) {
      raw = { checks: project.automation.ci }
      field = 'automation.ci'
    }
  }
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new Error('delivery must be an object')
  if (!Array.isArray(raw.checks)) throw new Error(`${field} must be an array`)
  return { checks: raw.checks.map((item: unknown, index) => {
    const path = `${field}[${index}]`
    if (!isRecord(item)) throw new Error(`${path} must be an object`)
    const { command, name } = item
    if (typeof command !== 'string' || !command.trim() || command.includes('\0')) throw new Error(`${path}.command must be a non-empty shell command`)
    if (name !== undefined && (typeof name !== 'string' || !name.trim())) throw new Error(`${path}.name must be a non-empty string`)
    return { command, ...(name !== undefined && { name: name.trim() }) }
  }) }
}

interface ParseAutomationContext {
  hasGit: boolean
  worktreePoolInvalid: boolean
  projectFile: string
}

type ParsedPipelineCheckoutResult =
  | { ok: true; value: PipelineCheckoutConfig | undefined }
  | { ok: false; reason: string }

function parsePipelineCheckout(
  raw: unknown,
  path: string,
  detached: boolean,
  context: ParseAutomationContext,
): ParsedPipelineCheckoutResult {
  if (raw === undefined) {
    return { ok: true, value: undefined }
  }
  if (detached) {
    return { ok: false, reason: `${path}.checkout cannot be combined with detached: true` }
  }
  if (!context.hasGit) {
    return { ok: false, reason: `${path}.checkout requires a Git project with a git block` }
  }
  if (context.worktreePoolInvalid) {
    return { ok: false, reason: `${path}.checkout is rejected because worktree.pool is invalid (no silent downgrade)` }
  }
  if (raw === true) {
    return { ok: true, value: true }
  }
  if (!isRecord(raw)) {
    return { ok: false, reason: `${path}.checkout must be true, {}, { ref }, or { branch }` }
  }

  const keys = Object.keys(raw)
  for (const key of keys) {
    if (key !== 'ref' && key !== 'branch') {
      return { ok: false, reason: `${path}.checkout.${key} is not supported` }
    }
  }
  if (keys.length === 0) {
    // Normalize empty object `{}` to `true`.
    return { ok: true, value: true }
  }
  if ('ref' in raw && 'branch' in raw) {
    return { ok: false, reason: `${path}.checkout cannot specify both ref and branch` }
  }
  if ('ref' in raw) {
    const ref = raw.ref
    if (typeof ref !== 'string' || !ref || ref !== ref.trim() || !isValidPipelineCheckoutRef(ref)) {
      return { ok: false, reason: `${path}.checkout.ref must be a valid local Git branch name` }
    }
    return { ok: true, value: { ref } }
  }
  const branch = raw.branch
  if (typeof branch !== 'string' || !branch || branch !== branch.trim() || !isValidPipelineCheckoutBranch(branch)) {
    if (typeof branch === 'string' && branch.startsWith('wrenyard/')) {
      return { ok: false, reason: `${path}.checkout.branch must not use the reserved 'wrenyard/' namespace` }
    }
    return { ok: false, reason: `${path}.checkout.branch must be a valid external local Git branch name` }
  }
  return { ok: true, value: { branch } }
}

function parseAutomation(raw: unknown, context: ParseAutomationContext): FmprojConfig['automation'] {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new Error('automation must be an object')
  if (raw.pipelines === undefined) return undefined
  if (!Array.isArray(raw.pipelines)) throw new Error('automation.pipelines must be an array')

  const seenIds = new Set<string>()
  const pipelines: PipelineConfig[] = []
  for (let index = 0; index < raw.pipelines.length; index++) {
    const item: unknown = raw.pipelines[index]
    const path = `automation.pipelines[${index}]`
    if (!isRecord(item)) throw new Error(`${path} must be an object`)

    if (typeof item.id !== 'string' || !item.id || item.id !== item.id.trim() || !isPortablePathSegment(item.id)) {
      throw new Error(`${path}.id must be a non-empty portable path segment`)
    }
    const id = item.id
    const normalizedId = id.toLowerCase()
    if (seenIds.has(normalizedId)) {
      throw new Error(`Duplicate pipeline id '${id}' at ${path}.id`)
    }
    seenIds.add(normalizedId)

    const name = typeof item.name === 'string' ? item.name.trim() : ''
    if (!name || /[\r\n\0]/u.test(name)) {
      throw new Error(`${path}.name must be a non-empty single-line string`)
    }

    const env = typeof item.env === 'string' ? item.env.trim() : ''
    if (!env || /[\r\n\0]/u.test(env)) {
      throw new Error(`${path}.env must be a non-empty single-line string`)
    }

    if (item.enabled !== undefined && typeof item.enabled !== 'boolean') {
      throw new Error(`${path}.enabled must be a boolean`)
    }
    const enabled = item.enabled ?? true

    const trigger = parsePipelineTrigger(item.trigger, `${path}.trigger`)

    const review = parsePipelineReview(item.review, `${path}.review`)

    if (typeof item.command !== 'string' || !item.command.trim() || item.command.includes('\0')) {
      throw new Error(`${path}.command must be a non-empty shell command`)
    }
    const command = item.command

    if (item.detached !== undefined && typeof item.detached !== 'boolean') {
      throw new Error(`${path}.detached must be a boolean`)
    }
    const detached = item.detached ?? false

    if (item.notify !== undefined && (typeof item.notify !== 'string' || !(PIPELINE_NOTIFY_POLICIES as readonly string[]).includes(item.notify))) {
      throw new Error(`${path}.notify must be 'failure', 'always', or 'none'`)
    }
    const notify = (item.notify ?? 'failure') as PipelineNotifyPolicy

    if (item.escalate_on_failure !== undefined && typeof item.escalate_on_failure !== 'boolean') {
      throw new Error(`${path}.escalate_on_failure must be a boolean`)
    }
    const escalateOnFailure = item.escalate_on_failure

    const parsedCheckout = parsePipelineCheckout(item.checkout, path, detached, context)
    if (!parsedCheckout.ok) {
      // Drop only the invalid pipeline entry so sibling valid pipelines and Router keep loading.
      console.error(`Skipping invalid pipeline '${id}' in ${context.projectFile}: ${parsedCheckout.reason}`)
      continue
    }

    pipelines.push({
      id,
      name,
      env,
      enabled,
      trigger,
      review,
      command,
      ...(parsedCheckout.value !== undefined ? { checkout: parsedCheckout.value } : {}),
      detached,
      notify,
      ...(escalateOnFailure !== undefined ? { escalate_on_failure: escalateOnFailure } : {}),
    })
  }

  return { pipelines }
}

function parsePipelineTrigger(raw: unknown, path: string): PipelineTrigger {
  if (!isRecord(raw)) throw new Error(`${path} must be an object`)
  const { kind } = raw
  if (kind === 'branch_change') {
    for (const key of Object.keys(raw)) {
      if (key !== 'kind' && key !== 'branch' && key !== 'on_rewrite') {
        throw new Error(`${path}.${key} is not supported for branch_change trigger`)
      }
    }
    if (typeof raw.branch !== 'string' || !isValidLocalBranchName(raw.branch)) {
      throw new Error(`${path}.branch must be a valid local Git branch name`)
    }
    if (raw.on_rewrite !== undefined && raw.on_rewrite !== 'run' && raw.on_rewrite !== 'ignore') {
      throw new Error(`${path}.on_rewrite must be 'run' or 'ignore'`)
    }
    return {
      kind: 'branch_change',
      branch: raw.branch,
      on_rewrite: raw.on_rewrite ?? 'run',
    }
  }
  if (kind === 'schedule') {
    if ('intervalMinutes' in raw || 'window' in raw) {
      throw new Error(`${path} only supports 'at' or 'cron' schedules`)
    }
    for (const key of Object.keys(raw)) {
      if (key !== 'kind' && key !== 'at' && key !== 'cron' && key !== 'days') {
        throw new Error(`${path}.${key} is not supported for schedule trigger`)
      }
    }
    let parsed: ReturnType<typeof parseSchedule>
    try {
      parsed = parseSchedule({ at: raw.at, cron: raw.cron, days: raw.days })
    } catch (error) {
      throw new Error(`${path}: ${(error as Error).message}`)
    }
    return {
      kind: 'schedule',
      ...(parsed.at !== undefined ? { at: Array.isArray(parsed.at) ? parsed.at : [parsed.at] } : {}),
      ...(parsed.days !== undefined ? { days: parsed.days } : {}),
      ...(parsed.cron !== undefined ? { cron: parsed.cron } : {}),
    }
  }
  if (kind === 'manual') {
    for (const key of Object.keys(raw)) {
      if (key !== 'kind') {
        throw new Error(`${path}.${key} is not supported for manual trigger`)
      }
    }
    return { kind: 'manual' }
  }
  throw new Error(`${path}.kind must be 'branch_change', 'schedule', or 'manual'`)
}

function parsePipelineReview(raw: unknown, path: string): PipelineReviewKind[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error(`${path} must be an array`)
  const seen = new Set<PipelineReviewKind>()
  for (let index = 0; index < raw.length; index++) {
    const value = raw[index]
    if (typeof value !== 'string' || !(PIPELINE_REVIEW_KINDS as readonly string[]).includes(value)) {
      throw new Error(`${path}[${index}] must be 'security' or 'privacy'`)
    }
    seen.add(value as PipelineReviewKind)
  }
  return [...seen]
}

/** A bad entry is dropped on its own, so a typo cannot take the project offline. Values may be private and are never logged. */
function parseEnv(raw: unknown, projectFile: string): FmprojConfig['env'] {
  if (raw === undefined || raw === null) return undefined
  if (!isRecord(raw)) {
    console.error(`Ignoring env in ${projectFile}: must be a mapping of names to strings`)
    return undefined
  }
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    const reason = !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? 'invalid variable name'
      : /^(?:WRENYARD|PI)_/i.test(key) ? 'WRENYARD_ and PI_ names are reserved'
        : typeof value !== 'string' || value.includes('\0') ? 'the value must be a string without NUL' : undefined
    if (reason) console.error(`Ignoring env ${JSON.stringify(key)} in ${projectFile}: ${reason}`)
    else env[key] = value as string
  }
  return env
}

function normalizeWorktreePath(value: unknown): string {
  const path = typeof value === 'string' ? value.trim() : ''
  const parts = path.split(/[\\/]/u).filter(part => part && part !== '.')
  const normalized = parts.join('/')
  if (path.includes('\0') || win32.parse(path).root || win32.parse(normalized).root || parts.includes('..')) return ''
  return normalized
}

function parseWorktree(raw: unknown, projectFile: string): FmprojConfig['worktree'] {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new Error('worktree must be an object')
  const worktree: NonNullable<FmprojConfig['worktree']> = {}
  if (raw.pool !== undefined) {
    if (typeof raw.pool === 'number' && Number.isInteger(raw.pool) && raw.pool >= 1 && raw.pool <= 16) {
      worktree.pool = raw.pool
    } else {
      console.error(`Ignoring worktree.pool in ${projectFile}: must be an integer from 1 to 16`)
      worktree.poolInvalid = true
    }
  }
  if (raw.estimatedSizeMb !== undefined) {
    if (typeof raw.estimatedSizeMb === 'number' && Number.isSafeInteger(raw.estimatedSizeMb) && raw.estimatedSizeMb >= 1) {
      worktree.estimatedSizeMb = raw.estimatedSizeMb
    } else {
      console.error(`Ignoring worktree.estimatedSizeMb in ${projectFile}: must be a positive integer`)
    }
  }
  if (raw.prewarm !== undefined) {
    if (!Array.isArray(raw.prewarm)) throw new Error('worktree.prewarm must be an array of relative paths')
    const paths = new Set<string>()
    for (const value of raw.prewarm) {
      const normalized = normalizeWorktreePath(value)
      if (!normalized || normalized.toLowerCase().split('/').includes('.git')) {
        throw new Error('worktree.prewarm requires non-empty relative paths without traversal or .git')
      }
      paths.add(normalized)
    }
    worktree.prewarm = [...paths]
  }
  if (raw.bootstrap === undefined) return worktree
  if (!isRecord(raw.bootstrap)) throw new Error('worktree.bootstrap must be an object')

  const bootstrap: { copy?: string[]; symlink?: string[] } = {}
  for (const hook of ['copy', 'symlink'] as const) {
    const paths = raw.bootstrap[hook]
    if (paths === undefined) continue
    if (!Array.isArray(paths)) throw new Error(`worktree.bootstrap.${hook} must be an array`)
    bootstrap[hook] = paths.map((value: unknown) => {
      const path = normalizeWorktreePath(value)
      if (!path || path.toLowerCase().split('/').includes('.git')) {
        throw new Error(`worktree.bootstrap.${hook} requires non-empty relative paths without traversal or .git`)
      }
      return path
    })
  }
  return { ...worktree, bootstrap }
}

function parseHosts(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined
  const hosts: Record<string, string> = {}
  let hasHost = false

  for (const [hostname, value] of Object.entries(raw)) {
    if (typeof value !== 'string') continue
    const key = hostname.trim()
    const hostPath = value.trim()
    if (!key || !hostPath) continue
    hosts[key] = hostPath
    hasHost = true
  }

  return hasHost ? hosts : undefined
}

/**
 * Parse and validate the optional top-level `.wyproj` (or legacy `.fmproj`) `display_name` field.
 * It is authoritative display metadata only: trimmed, non-empty, single-line,
 * at most 80 UTF-16 code units. Returns `undefined` when the field is absent
 * (backwards compatible) and throws a precise validation error for invalid
 * values. It is never derived from `description` and never renames a project.
 */
function parseOptionalDisplayName(fileName: string, raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') {
    throw new Error(`Invalid display_name in ${fileName}: must be a string when present`)
  }
  const displayName = raw.trim()
  if (displayName.length === 0) {
    throw new Error(`Invalid display_name in ${fileName}: must be a non-empty string after trimming whitespace`)
  }
  if (/[\r\n]/u.test(displayName)) {
    throw new Error(`Invalid display_name in ${fileName}: must not contain CR or LF line breaks`)
  }
  if (displayName.length > DISPLAY_NAME_MAX) {
    throw new Error(`Invalid display_name in ${fileName}: must not exceed ${DISPLAY_NAME_MAX} UTF-16 code units`)
  }
  return displayName
}

function isRecord(value: unknown): value is UnknownRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
