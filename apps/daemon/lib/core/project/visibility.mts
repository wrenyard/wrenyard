import { hostname as osHostname } from 'node:os'
import { discoverProjects, resolveHostPath } from './loader.mts'

/** Null means the workspace has no project definitions and uses unfiltered views. */
export function resolveHostVisibleProjects(workspaceRoot: string, hostname = osHostname()): ReadonlySet<string> | null {
  return hostVisibleProjects(discoverProjects(workspaceRoot), hostname)
}

export function hostVisibleProjects(projects: ReturnType<typeof discoverProjects>, hostname = osHostname()): ReadonlySet<string> | null {
  if (projects.size === 0) return null
  const visible = new Set<string>()
  for (const node of projects.values()) {
    if (!resolveHostPath(node.config.hosts, hostname)) continue
    for (let ancestor: typeof node | null = node; ancestor && !visible.has(ancestor.id); ancestor = ancestor.parent) {
      visible.add(ancestor.id)
    }
  }
  return visible
}

export function isProjectVisible(project: string | null | undefined, visible: ReadonlySet<string> | null): boolean {
  return !project || visible === null || visible.has(project)
}
