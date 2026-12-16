import { lstatSync, realpathSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, join, posix, resolve, win32 } from 'node:path'

/**
 * Where managed worktrees are created. `router.worktreeRoot` is the default
 * root of every project; `router.worktreeRoots` overrides it per project name.
 * Without either, worktrees stay under `<state root>/worktrees`.
 */
export interface WorktreeRootConfig {
  worktreeRoot?: string
  worktreeRoots?: Record<string, string>
}

export interface ManagedWorktreeRoot {
  /** The root as configured, or resolved. */
  path: string
  /** Its real path once the directory exists; otherwise `path`. */
  real: string
}

export function sameResolvedPath(left: string, right: string): boolean {
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

export function nativeRealpath(path: string): string {
  return normalizeNativePath(realpathSync.native(path))
}

export async function nativeRealpathAsync(path: string): Promise<string> {
  return normalizeNativePath(await realpath(path))
}

function normalizeNativePath(resolved: string): string {
  if (resolved.startsWith('\\\\?\\UNC\\')) return `\\\\${resolved.slice(8)}`
  if (resolved.startsWith('\\\\?\\')) return resolved.slice(4)
  return resolved
}

/** A non-empty path that is absolute on macOS/Linux (`/srv/worktrees`) or on Windows (`V:\worktrees`, `\\host\share\worktrees`). */
function isAbsoluteWorktreeRoot(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return !trimmed.includes('\0') && (posix.isAbsolute(trimmed) || isWindowsRoot(trimmed))
}

function isWindowsRoot(value: string): boolean {
  return /^(?:[a-z]:[/\\]|[/\\]{2}[^/\\]+[/\\]+[^/\\]+)/i.test(value)
}

/**
 * Resolve a root with the path semantics of its own platform, so a Windows
 * drive path never combines with a POSIX working directory.
 */
function normalizeWorktreeRoot(value: string): string {
  const trimmed = value.trim()
  return isWindowsRoot(trimmed) ? win32.resolve(trimmed) : posix.resolve(trimmed)
}

/**
 * Validate configured roots before choosing a worktree directory. A valid
 * absolute path for another platform is kept for machines that can use it.
 */
export function normalizeWorktreeRootConfig(value: unknown, warn?: (message: string) => void): WorktreeRootConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const router = value as Record<string, unknown>
  const config: WorktreeRootConfig = {}
  const root = (key: string, value: unknown): string => {
    if (!isAbsoluteWorktreeRoot(value)) throw new Error(`${key} must be a non-empty absolute path`)
    const normalized = normalizeWorktreeRoot(value)
    if (!isNativeRoot(normalized)) warn?.(`${key} is not an absolute path on this platform; it has no effect here`)
    return normalized
  }
  if (router.worktreeRoot !== undefined) {
    config.worktreeRoot = root('router.worktreeRoot', router.worktreeRoot)
  }
  const roots = router.worktreeRoots
  if (roots !== undefined) {
    if (typeof roots !== 'object' || roots === null || Array.isArray(roots)) {
      throw new Error('router.worktreeRoots must map project names to absolute paths')
    }
    const entries = Object.entries(roots)
    if (entries.length) {
      config.worktreeRoots = Object.fromEntries(entries.map(([project, value]) => [
        project, root(`router.worktreeRoots['${project}']`, value),
      ]))
    }
  }
  return config
}

function isNativeRoot(path: string): boolean {
  return process.platform === 'win32' ? isWindowsRoot(path) : posix.isAbsolute(path)
}

/** The configured custom roots that are absolute on this platform: the global one first, then the project overrides. */
export function configuredWorktreeRoots(config: WorktreeRootConfig | undefined): string[] {
  const overrides = config?.worktreeRoots ?? {}
  const candidates = [config?.worktreeRoot, ...Object.keys(overrides).sort().map(project => overrides[project])]
  return candidates.filter((root): root is string => typeof root === 'string' && isNativeRoot(root))
    .filter((root, index, all) => all.findIndex(other => sameResolvedPath(other, root)) === index)
}

/** The custom root of one project: its override when usable here, else the global root. */
export function resolveWorktreeRoot(config: WorktreeRootConfig | undefined, project?: string): string | undefined {
  const roots = config?.worktreeRoots
  const override = project !== undefined && roots && Object.hasOwn(roots, project) ? roots[project] : undefined
  if (override !== undefined && isNativeRoot(override)) return override
  const global = config?.worktreeRoot
  return global !== undefined && isNativeRoot(global) ? global : undefined
}

/**
 * Every directory whose direct children are managed worktrees: the default
 * `<state root>/worktrees`, then the configured custom roots. Each is also
 * known by its real path, so a recorded path compares equal under either.
 */
export function managedWorktreeRoots(stateRoot: string, config: WorktreeRootConfig | undefined): ManagedWorktreeRoot[] {
  const defaultRoot = join(resolve(stateRoot), 'worktrees')
  return worktreeRootPaths(defaultRoot, config).map(path => {
    try {
      // Canonicalize the parent without following a link at the managed root itself.
      const real = lstatSync(path, { throwIfNoEntry: false })?.isDirectory()
        ? nativeRealpath(path)
        : sameResolvedPath(path, defaultRoot) ? join(nativeRealpath(dirname(path)), 'worktrees') : path
      return { path, real }
    } catch {
      return { path, real: path }
    }
  })
}

export async function managedWorktreeRootsAsync(stateRoot: string, config: WorktreeRootConfig | undefined): Promise<ManagedWorktreeRoot[]> {
  const defaultRoot = join(resolve(stateRoot), 'worktrees')
  return Promise.all(worktreeRootPaths(defaultRoot, config).map(async path => {
    try {
      const info = await lstat(path).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      const real = info?.isDirectory()
        ? await nativeRealpathAsync(path)
        : sameResolvedPath(path, defaultRoot) ? join(await nativeRealpathAsync(dirname(path)), 'worktrees') : path
      return { path, real }
    } catch {
      return { path, real: path }
    }
  }))
}

function worktreeRootPaths(defaultRoot: string, config: WorktreeRootConfig | undefined): string[] {
  return [defaultRoot, ...configuredWorktreeRoots(config).filter(path => !sameResolvedPath(path, defaultRoot))]
}

export function matchesWorktreePath(root: ManagedWorktreeRoot, id: string, path: string): boolean {
  return isNativeRoot(path) && [root.path, root.real].some(base => sameResolvedPath(join(base, id), path))
}
