import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import type { WorkspaceSnapshot } from '@wrenyard/protocol/session'
import { discoverProjectsAsync, resolveHostPath } from '../../core/project/loader.mts'
import { hostVisibleProjects, isProjectVisible } from '../../core/project/visibility.mts'
import { readOptionalText } from '../../core/workspace/file-io.mts'
import { runGit } from '../../core/vcs/git.mts'
import type { WorkspaceDocService } from './workspace-doc-service.mts'
import { readWorkspaceMemoryIndex } from './workspace-memory.mts'

async function readGitHead(checkoutPath: string): Promise<{ branch?: string; head?: string }> {
  // SIGKILL ensures Git cannot ignore the timeout and block IPC.
  const options = { timeout: 1_000, killSignal: 'SIGKILL' } as const
  try {
    const [branchResult, headResult] = await Promise.all([
      runGit(checkoutPath, ['rev-parse', '--abbrev-ref', 'HEAD'], options),
      runGit(checkoutPath, ['rev-parse', '--short', 'HEAD'], options),
    ])
    if (branchResult.code !== 0 || headResult.code !== 0) return {}
    const branch = branchResult.stdout.trim()
    const head = headResult.stdout.trim()
    return { ...(branch && branch !== 'HEAD' ? { branch } : {}), ...(head ? { head } : {}) }
  } catch {
    return {}
  }
}

export async function workspaceSnapshot(workspaceRoot: string, docs: WorkspaceDocService): Promise<WorkspaceSnapshot> {
  const now = new Date()
  const today = Date.parse(now.toISOString().slice(0, 10))
  const deviceName = hostname()
  const catalog = await discoverProjectsAsync(workspaceRoot)
  const visible = hostVisibleProjects(catalog, deviceName)
  const projects: WorkspaceSnapshot['projects'] = []
  for (const { id, config } of catalog.values()) {
    if (!isProjectVisible(id, visible)) continue
    const hostPath = resolveHostPath(config.hosts, deviceName)
    const checkoutPath = hostPath ? resolve(hostPath) : undefined
    const recentDocs = (await docs.listDocuments({ project: id })).documents.flatMap(doc => {
      const age = today - Date.parse(doc.name.slice(0, 10))
      if (!(age >= 0 && age < 7 * 86400000)) return []
      return [{ path: doc.path, title: doc.title }]
    })
    projects.push({ id, displayName: config.displayName, workspaceDir: `projects/${id}`, checkoutPath,
      gitRemote: config.git?.remote || undefined, defaultBranch: config.git?.default_branch,
      ...checkoutPath && await readGitHead(checkoutPath), tasks: [], recentDocs })
  }
  return {
    takenAt: now.toISOString(), deviceName,
    agents: await readOptionalText(join(workspaceRoot, 'AGENTS.md')) ?? '',
    memoryIndex: await readWorkspaceMemoryIndex(workspaceRoot),
    builtinTasks: [], projects,
  }
}
