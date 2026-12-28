import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** Windows device names remain reserved even when followed by a file extension. */
export function isPortablePathSegment(segment: string): boolean {
  return segment.length > 0
    && !/[<>:"/\\|?*\u0000-\u001f\u007f]|[. ]$/u.test(segment)
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(segment)
}

/**
 * Shared WRENYARD directory resolution.
 *
 * These are the single source of truth for the Wrenyard config and state roots
 * used by the daemon and client packages. An explicit
 * WRENYARD_CONFIG_HOME / WRENYARD_STATE_HOME (when non-blank, after trimming)
 * names a private application root and is resolved as-is; otherwise the
 * conventional `~/.config/wrenyard` and `~/.local/state/wrenyard` roots are
 * used. There are no XDG/CODEX/CLAUDE fallbacks and no filesystem side effects.
 */
export function resolveWrenyardConfigRoot(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  joinFn: typeof join = join,
): string {
  const override = env.WRENYARD_CONFIG_HOME?.trim()
  if (override) return resolve(override)
  return joinFn(home, '.config', 'wrenyard')
}

export function resolveWrenyardStateRoot(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  joinFn: typeof join = join,
): string {
  const override = env.WRENYARD_STATE_HOME?.trim()
  if (override) return resolve(override)
  return joinFn(home, '.local', 'state', 'wrenyard')
}

/**
 * Whether this process keeps its state in a private root but reads the regular configuration: a temporary
 * process of this device, such as a test or a second daemon started with `WRENYARD_STATE_HOME` alone. It has an
 * identity of its own, so it must not join the mesh under the regular configuration and appear as another device.
 */
export function isTransientWrenyardRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env.WRENYARD_STATE_HOME?.trim() && !env.WRENYARD_CONFIG_HOME?.trim()
}

export function workspaceHash(workspaceRoot: string): string {
  let path = resolve(workspaceRoot)
  try {
    path = realpathSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return createHash('sha256').update(path).digest('hex').slice(0, 12)
}

export function resolveWrenyardTodosDir(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveWrenyardStateRoot(env), 'todos', workspaceHash(workspaceRoot))
}

export function resolveWrenyardRouterDir(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveWrenyardStateRoot(env), 'router', workspaceHash(workspaceRoot))
}

export function resolveWrenyardEvidenceDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveWrenyardStateRoot(env), 'evidence')
}

/** Ticket attachments of one workspace: `<state root>/attachments/<wsHash>/<KEY>/`. The workspace hash keeps same-numbered tickets of different workspaces apart. */
export function resolveWrenyardAttachmentsDir(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveWrenyardStateRoot(env), 'attachments', workspaceHash(workspaceRoot))
}

/** Local automation pipelines state and logs of one workspace: `<state root>/pipelines/<wsHash>/`. */
export function resolveWrenyardPipelinesDir(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveWrenyardStateRoot(env), 'pipelines', workspaceHash(workspaceRoot))
}

/** Unified diagnostic log directory: `<state root>/logs`. */
export function resolveWrenyardLogsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveWrenyardStateRoot(env), 'logs')
}
