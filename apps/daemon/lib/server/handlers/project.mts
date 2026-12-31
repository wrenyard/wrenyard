import { relative, sep } from 'node:path'
import { addGitProject, probeGitProject, suggestProjectName } from '../../core/project/add.mts'
import { discoverProjectsAsync } from '../../core/project/loader.mts'
import { WorktreeLeaseCoordinator } from '../../core/project/lease-coordinator.mts'
import { ProjectManager } from '../../core/project/manager.mts'
import {
  INVALID_PARAMS,
  ProtocolError,
} from '@wrenyard/protocol/common'
import type {
  ProjectCommitResult,
  ProjectDescribeResult,
  ProjectDiffResult,
  ProjectListResult,
  ProjectPullResult,
  ProjectPushResult,
  ProjectProbeResult,
  ProjectRegisterResult,
  ProjectStatusResult,
  ProjectWorktreeCreateResult,
  ProjectWorktreeListResult,
  ProjectWorktreeMergeResult,
  ProjectWorktreeRebaseResult,
  ProjectWorktreeRemoveResult,
} from '../../protocol/registry.mts'
import type { RpcRouter } from '../rpc-router.mts'
import type { ProjectCommitLogResult } from '../../protocol/methods/project.mts'

export interface ProjectRpcHandlerOptions {
  workspaceRoot: string
  workspaceConfigured?: boolean
  onProjectsChanged?: () => Promise<void>
  leaseCoordinator?: WorktreeLeaseCoordinator
}

export function registerProjectHandlers(router: RpcRouter, options: ProjectRpcHandlerOptions, manager = new ProjectManager({ workspaceRoot: options.workspaceRoot })): void {
  const leaseCoordinator = options.leaseCoordinator ?? new WorktreeLeaseCoordinator({ manager })

  const projects = () => discoverProjectsAsync(manager.workspaceRoot)
  router.register('project.list', async () => {
    return projectJsonResult<ProjectListResult>(async () => manager.listProjects(await projects()))
  })
  // Scope defaults to the projects registered on this device; `workspace` lists every project and marks the local ones.
  router.register('project.catalog', async (params) => {
    const nodes = await projects()
    return manager.visibleProjectNodes(params.scope, nodes).map(({ id, config }) => ({
      name: id, ...(config.displayName && { displayName: config.displayName }),
      ...(params.scope === 'workspace' && { hostVisible: manager.isProjectOnHost(id, nodes) }),
    }))
  })
  router.register('project.deliverySettings', async () => {
    return Array.from(await projects(), ([name, { config }]) => ({
      name,
      defaultBranch: config.git?.default_branch ?? 'main',
    }))
  })
  router.register('project.describe', async (params) => {
    return projectJsonResult<ProjectDescribeResult>(async () => manager.getProject(params.project, await projects()))
  })
  router.register('project.status', async (params, _message, context) => {
    return projectJsonResult<ProjectStatusResult>(() => manager.status(params.project, requestSignal(context)))
  })
  router.register('project.pull', async (params) => {
    return projectJsonResult<ProjectPullResult>(() => manager.pullProject(params.project))
  })
  router.register('project.push', async (params) => {
    return projectJsonResult<ProjectPushResult>(() => manager.pushProject({
      project: params.project,
      worktreeId: params.worktree_id,
    }))
  })
  router.register('project.diff', async (params) => {
    return projectJsonResult<ProjectDiffResult>(async () => {
      const diff = await manager.diff(
        { project: params.project, worktree_id: params.worktree_id },
        { paths: params.paths, staged: params.staged },
      )
      return {
        project: params.project,
        ...(params.worktree_id === undefined ? {} : { worktree_id: params.worktree_id }),
        diff,
      }
    })
  })
  router.register('project.commit', async (params) => {
    return projectJsonResult<ProjectCommitResult>(async () => {
      const result = await manager.commit(
        { project: params.project, worktree_id: params.worktree_id },
        { message: params.message, files: params.files },
      )
      return {
        project: params.project,
        ...(params.worktree_id === undefined ? {} : { worktree_id: params.worktree_id }),
        ...result,
      }
    })
  })
  router.register('project.worktree.list', async (params, _message, context) => {
    return projectJsonResult<ProjectWorktreeListResult>(async () => {
      manager.assertWorktreeSupported(params.project, await projects())
      return manager.listWorktrees(params.project, requestSignal(context))
    })
  })
  router.register('project.worktree.create', async (params, _message, context) => {
    const signal = requestSignal(context)
    return projectJsonResult<ProjectWorktreeCreateResult>(() => leaseCoordinator.createCliWorktree({
      project: params.project,
      ref: params.ref,
      branch: params.branch,
      worktreeId: params.worktree_id,
      signal,
    }))
  })
  router.register('project.worktree.remove', async (params, _message, context) => {
    return projectJsonResult<ProjectWorktreeRemoveResult>(async () => {
      if (params.project) {
        const nodes = await projects()
        manager.assertWorktreeSupported(params.project, nodes)
        manager.getProject(params.project, nodes)
      }
      return manager.removeWorktree(params.worktree_id, requestSignal(context), {
        project: params.project,
        occupancy: leaseCoordinator.occupancy,
      })
    })
  })
  router.register('project.worktree.merge', async (params, _message, context) => {
    return projectJsonResult<ProjectWorktreeMergeResult>(() => manager.mergeWorktree(params.project, params.worktree_id, requestSignal(context)))
  })
  router.register('project.worktree.rebase', async (params, _message, context) => {
    return projectJsonResult<ProjectWorktreeRebaseResult>(() => manager.rebaseWorktree(params.project, params.worktree_id, requestSignal(context)))
  })
  router.register('project.commitLog', async (params) => {
    return projectJsonResult<ProjectCommitLogResult>(() => manager.commitLog(params.project, params.limit ?? 20))
  })
  router.register('project.probe', async (params) => {
    return projectJsonResult<ProjectProbeResult>(async () => {
      const { checkout_path, project, default_branch, ci } = await probeGitProject(params.checkout_path)
      return { checkout_path, project: suggestProjectName(project), default_branch, ci }
    })
  })
  router.register('project.add', async (params) => {
    return projectJsonResult<ProjectRegisterResult>(async () => {
      if (options.workspaceConfigured === false) throw new Error('请先选择工作区。')
      const { project, file, path, default_branch } = await addGitProject(manager.workspaceRoot, params)
      await options.onProjectsChanged?.()
      return { project, file: relative(manager.workspaceRoot, file).split(sep).join('/'), path, default_branch, registered: true }
    })
  })
  router.register('project.register', async (params) => {
    return projectJsonResult<ProjectRegisterResult>(async () => {
      const result = await manager.registerProject(params)
      await options.onProjectsChanged?.()
      return result
    })
  })
}

function requestSignal(context: unknown): AbortSignal | undefined {
  return (context as { signal?: AbortSignal } | undefined)?.signal
}

async function projectJsonResult<T>(operation: () => unknown | Promise<unknown>): Promise<T> {
  try {
    return toJsonShape(await operation()) as T
  } catch (error) {
    throw mapServiceError(error, 'project', 'project_error')
  }
}

/**
 * Map a thrown service error to a ProtocolError carrying INVALID_PARAMS and
 * data { service, code }, where `code` is the thrown error's string `code`
 * property (e.g. VcsError) when present, otherwise `fallback`.
 */
export function mapServiceError(error: unknown, service: string, fallback: string): ProtocolError {
  if (error instanceof ProtocolError) return error
  return new ProtocolError(
    { code: INVALID_PARAMS.code, message: error instanceof Error ? error.message : String(error) },
    {
      service,
      ...(error instanceof Error && 'story' in error && typeof error.story === 'string' && { story: error.story }),
      code: errorCode(error) ?? fallback,
    },
  )
}

/** Preserve a thrown error's string `code` (e.g. VcsError) in the error data. */
function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

function toJsonShape<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}
