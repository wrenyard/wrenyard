import { hostname } from 'node:os'
import { resolve } from 'node:path'
import { discoverProjectsAsync, getAncestorChain, resolveHostPath } from './loader.mts'
import { ensureWorkerTemp, workerTempEnv } from './worker-temp.mts'

/** Merge a later layer over an earlier one. Windows variable names ignore case, so `PATH` replaces `Path`. */
export function mergeEnv(base: NodeJS.ProcessEnv, layer: NodeJS.ProcessEnv = {}, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const env = { ...base }
  if (platform !== 'win32') return Object.assign(env, layer)
  for (const [key, value] of Object.entries(layer)) {
    const name = key.toUpperCase()
    for (const existing of Object.keys(env)) if (existing.toUpperCase() === name) delete env[existing]
    env[key] = value
  }
  return env
}

/** Expand a pre-merged project/ancestor env mapping against one workspace, checkout, and execution worktree path. */
export function expandProjectEnv(
  declared: NodeJS.ProcessEnv,
  workspace: string,
  worktree: string,
  checkout?: string | null,
): Record<string, string> {
  const paths = new Map([
    ['worktree', resolve(worktree)],
    ['WRENYARD_WORKTREE_DIR', resolve(worktree)],
    ['workspace', resolve(workspace)],
  ])
  if (checkout) paths.set('checkout', resolve(checkout))
  return Object.fromEntries(Object.entries(declared).map(([key, value]) =>
    [key, value!.replace(/\$\{(\w+)\}/g, (text, name: string) => paths.get(name) ?? text)]))
}

/**
 * The `env` a project and its ancestors declare, expanded for one checkout. An inherited value also
 * resolves its placeholders against the executing project. Any other `${...}` stays literal.
 */
export async function projectEnv(workspace: string, projectId: string | null | undefined, worktree: string,
  platform: NodeJS.Platform = process.platform): Promise<Record<string, string>> {
  const project = projectId && (await discoverProjectsAsync(workspace)).get(projectId)
  if (!project) return {}
  const declared = getAncestorChain(project).reduce<NodeJS.ProcessEnv>((env, node) => mergeEnv(env, node.config.env, platform), {})
  const checkout = resolveHostPath(project.config.hosts, hostname())
  return expandProjectEnv(declared, workspace, worktree, checkout)
}

/** The environment of a gate command: the daemon's own with the temporary directory of the ticket worktree, overridden by the project. */
export async function projectCommandEnv(workspace: string, projectId: string | null | undefined, worktree: string,
  worktreeId?: string | null): Promise<NodeJS.ProcessEnv> {
  const env = { ...await projectEnv(workspace, projectId, worktree), ...(worktreeId && workerTempEnv(await ensureWorkerTemp(worktreeId))) }
  return Object.keys(env).length ? mergeEnv(process.env, env) : process.env
}
