import { readFileSync, readdirSync, type Dirent } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { dirname, join, relative, resolve, win32 } from 'node:path'
import { parse as parseYaml } from 'yaml'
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

interface Discovery {
  root: string
  projects: Map<string, ProjectNode>
  siblingNames: Map<string, Set<string>>
  inputs: Map<string, string | undefined>
}

let cached: Discovery | undefined
let cacheRevision = 0
const pendingDiscoveries = new Map<string, Promise<Map<string, ProjectNode>>>()

function newDiscovery(root: string): Discovery {
  return { root, projects: new Map(), siblingNames: new Map(), inputs: new Map() }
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

function scanDirectory(dir: string, parent: ProjectNode | null, discovery: Discovery): void {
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
  const nodes: ProjectNode[] = []
  for (const { file, replacedBy } of projectDefinitions(dir, entries)) {
    discovery.inputs.set(file, fileIdentity(file))
    if (ignoredLegacyFile(file, replacedBy, discovery.root)) continue
    try {
      const node = loadProjectFromFile(file, readFileSync(file, 'utf-8'), parent, discovery)
      if (node) nodes.push(node)
    } catch (error) { reportInvalidProject(file, error) }
  }
  for (const child of childDirectories(dir, entries, nodes, parent)) scanDirectory(child.path, child.parent, discovery)
}

async function scanDirectoryAsync(dir: string, parent: ProjectNode | null, discovery: Discovery): Promise<void> {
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
  const nodes: ProjectNode[] = []
  for (const { file, replacedBy } of projectDefinitions(dir, entries)) {
    discovery.inputs.set(file, await fileIdentityAsync(file))
    if (ignoredLegacyFile(file, replacedBy, discovery.root)) continue
    try {
      const node = loadProjectFromFile(file, await readFile(file, 'utf-8'), parent, discovery)
      if (node) nodes.push(node)
    } catch (error) { reportInvalidProject(file, error) }
  }
  for (const child of childDirectories(dir, entries, nodes, parent)) await scanDirectoryAsync(child.path, child.parent, discovery)
}

function projectDefinitions(dir: string, entries: Dirent[]) {
  const definitions = entries.flatMap(entry => {
    const stem = entry.isFile() ? projectFileStem(entry.name) : null
    return stem === null ? [] : [{ name: entry.name, stem }]
  })
  const primary = new Set(definitions.filter(({ name }) => name.endsWith(WYPROJ_EXT)).map(({ stem }) => stem))
  return definitions.map(({ name, stem }) => ({
    file: join(dir, name),
    replacedBy: name.endsWith(FMPROJ_EXT) && primary.has(stem) ? join(dir, `${stem}${WYPROJ_EXT}`) : undefined,
  }))
}

function ignoredLegacyFile(file: string, replacement: string | undefined, root: string): boolean {
  if (!replacement) return false
  console.warn(`[wrenyard] ${relative(root, file)} is ignored: ${relative(root, replacement)} replaces the legacy file.`)
  return true
}

function childDirectories(dir: string, entries: Dirent[], nodes: ProjectNode[], parent: ProjectNode | null) {
  const byName = new Map(nodes.map(node => [node.flatName, node]))
  const implicitParent = nodes.length === 1 ? nodes[0] : parent
  return entries.filter(entry => entry.isDirectory() && !SKIP_DIRS.has(entry.name))
    .map(entry => ({ path: join(dir, entry.name), parent: byName.get(entry.name) ?? implicitParent }))
}

function reportInvalidProject(file: string, error: unknown): void {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
  console.error(`Skipping invalid project ${file}: ${(error as Error).message}`)
}

function loadProjectFromFile(filePath: string, source: string, parent: ProjectNode | null, discovery: Discovery): ProjectNode | null {
  const { root: workspaceRoot, projects, siblingNames } = discovery
  const fileName = filePath.replace(/^.*[\\/]/u, '')
  const expectedName = projectFileStem(fileName)
  let raw: unknown
  try {
    raw = parseYaml(source)
  } catch (error) {
    throw new Error(`Failed to parse ${filePath}: ${(error as Error).message}`)
  }
  if (!isRecord(raw)) {
    console.error(`Skipping invalid project ${fileName} (YAML must be an object)`)
    return null
  }

  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  const description = typeof raw.description === 'string' ? raw.description.trim() : ''
  const displayName = parseOptionalDisplayName(fileName, raw.display_name)

  if (!name) {
    console.error(`Skipping invalid project ${fileName} (missing name)`)
    return null
  }
  if (!description) {
    console.error(`Skipping invalid project ${fileName} (missing description)`)
    return null
  }
  if (!FLAT_NAME_RE.test(name)) {
    throw new Error(`Invalid project name '${name}' in ${fileName}`)
  }
  if (name !== expectedName) {
    console.error(`Project name '${name}' does not match filename '${expectedName}' in ${fileName}`)
    return null
  }

  const git = parseGit(raw.git)
  const projectDir = dirname(filePath)
  const projectFile = relative(workspaceRoot, filePath)
  if (raw.worktree !== undefined && !git) {
    console.error(`Ignoring worktree config in ${projectFile}: pure group project has no git config`)
  }
  const worktree = git ? parseWorktree(raw.worktree, projectFile) : undefined
  const automation = parseAutomation(raw.automation)
  const env = parseEnv(raw.env, projectFile)
  const parentScope = parent ? parent.id : ROOT_SCOPE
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
  return project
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
  return {
    remote,
    ...(defaultBranch ? { default_branch: defaultBranch } : {}),
  }
}

function parseAutomation(raw: unknown): FmprojConfig['automation'] {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new Error('automation must be an object')
  if (!Array.isArray(raw.ci)) throw new Error('automation.ci must be an array')
  return { ci: raw.ci.map((item: unknown, index) => {
    const path = `automation.ci[${index}]`
    if (!isRecord(item)) throw new Error(`${path} must be an object`)
    const { command, name } = item
    if (typeof command !== 'string' || !command.trim() || command.includes('\0')) throw new Error(`${path}.command must be a non-empty shell command`)
    if (name !== undefined && (typeof name !== 'string' || !name.trim())) throw new Error(`${path}.name must be a non-empty string`)
    return { command, ...(name !== undefined && { name: name.trim() }) }
  }) }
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
      if (!path) {
        throw new Error(`worktree.bootstrap.${hook} requires non-empty relative paths without traversal`)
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
