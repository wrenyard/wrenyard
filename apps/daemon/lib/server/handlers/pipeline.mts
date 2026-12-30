import { DAEMON_UNAVAILABLE, INVALID_PARAMS, ProtocolError } from '@wrenyard/protocol/common'
import type {
  PipelineListParams,
  PipelineListResult,
  PipelineLogsParams,
  PipelineLogsResult,
  PipelineRunsParams,
  PipelineRunsResult,
  PipelineRunSummary,
  PipelineStopParams,
  PipelineStopResult,
  PipelineSummary,
  PipelineToggleParams,
  PipelineToggleResult,
  PipelineTriggerParams,
  PipelineTriggerResult,
} from '@wrenyard/protocol/pipeline'
import {
  callRemotePipelineCapability,
  envNamesMatch,
  listMeshPeers,
  PIPELINE_MESH_METHODS,
  protocolErrorFromRemoteFailure,
  resolveRemotePipelineNode,
  type PipelineMesh,
  type PipelineMeshPeer,
} from '../../daemon/services/pipelines/mesh.mts'
import type { PipelineService } from '../../daemon/services/pipelines/service.mts'
import { DEFAULT_RUNS_PAGE_LIMIT, MAX_RUNS_PAGE_LIMIT } from '../../daemon/services/pipelines/store.mts'
import type { RpcRouter } from '../rpc-router.mts'

/** Max time a cold-cache `pipeline.list` request waits for fast online peers before returning immediately. */
export const PIPELINE_LIST_REMOTE_WAIT_BUDGET_MS = 80
/** Hard timeout for `pipeline.list` remote Mesh calls so slow/flapping peers never hang for 30s. */
export const PIPELINE_LIST_REMOTE_CALL_TIMEOUT_MS = 1_500
/** Freshness TTL for cached per-peer remote pipeline snapshots (stale snapshots refresh asynchronously). */
export const PIPELINE_LIST_REMOTE_CACHE_TTL_MS = 15_000
/** Initial failure/timeout cooldown per remote peer (exponential backoff up to max). */
export const PIPELINE_LIST_REMOTE_FAILURE_BACKOFF_MS = 10_000
export const PIPELINE_LIST_REMOTE_MAX_BACKOFF_MS = 60_000

export interface PipelineRpcHandlerOptions {
  pipelines: PipelineService
  mesh?: PipelineMesh
  log?: (level: 'info' | 'warn' | 'error', message: string, meta?: unknown) => void
  now?: () => number
  remoteWaitBudgetMs?: number
  remoteCallTimeoutMs?: number
  remoteCacheTtlMs?: number
  remoteFailureBackoffMs?: number
  remoteMaxBackoffMs?: number
}

interface RemotePeerCacheEntry {
  pipelines?: PipelineSummary[]
  fetchedAt?: number
  backoffUntil?: number
  consecutiveFailures: number
  mutationVersion: number
  inFlight?: Promise<void>
  inFlightTimedOut: boolean
}

async function waitWithBudget(promises: readonly Promise<unknown>[], budgetMs: number): Promise<boolean> {
  if (promises.length === 0) return true
  if (budgetMs <= 0) return false
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const all = Promise.allSettled(promises).then(() => {
    settled = true
  })
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, budgetMs)
    timer.unref?.()
  })
  try {
    await Promise.race([all, timeout])
    return settled
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function pipelineKey(project: string, pipelineId: string): string {
  return `${project}\0${pipelineId}`
}

function normalizeLocalError(error: unknown): ProtocolError {
  if (error instanceof ProtocolError) return error
  return new ProtocolError({
    code: INVALID_PARAMS.code,
    message: error instanceof Error ? error.message : String(error),
  })
}

function resolveOnlineTargetOrThrow(mesh: PipelineMesh | undefined, targetEnv: string): { nodeId: string; envName: string } {
  const resolution = resolveRemotePipelineNode(mesh, targetEnv)
  if (!resolution.ok) {
    throw new ProtocolError(
      {
        code: resolution.code === 'node_offline' ? DAEMON_UNAVAILABLE.code : INVALID_PARAMS.code,
        message: resolution.message,
      },
      { code: resolution.code, env: targetEnv },
    )
  }
  return { nodeId: resolution.nodeId, envName: resolution.envName }
}

/**
 * Collect distinct remote `env` names declared in local `.wyproj` pipeline definitions
 * (optionally narrowed by `project`) that are currently unreachable/offline.
 */
function findOfflineRemoteEnvs(
  pipelines: PipelineService,
  mesh: PipelineMesh | undefined,
  onlinePeers: readonly PipelineMeshPeer[],
  failedOnlineNodeIds: ReadonlySet<string>,
  project?: string,
): string[] {
  const allDefs = pipelines.list({
    ...(project !== undefined ? { project } : {}),
    includeDisabled: true,
  }).pipelines
  const remoteEnvs = new Set<string>()
  for (const summary of allDefs) {
    if (!summary.local) remoteEnvs.add(summary.config.env)
  }
  if (remoteEnvs.size === 0) return []
  if (!mesh) return [...remoteEnvs].sort()

  const reachablePeers = onlinePeers.filter(peer => !failedOnlineNodeIds.has(peer.nodeId))
  const offline: string[] = []
  for (const env of remoteEnvs) {
    const hasReachablePeer = reachablePeers.some(peer => envNamesMatch(peer.envName, env))
    if (!hasReachablePeer) offline.push(env)
  }
  return offline.sort()
}

function extractAllowedProjects(context: unknown): ((project: string) => boolean) | undefined {
  const candidate = (context as { allowedProjects?: unknown } | undefined)?.allowedProjects
  return typeof candidate === 'function' ? candidate as (project: string) => boolean : undefined
}

function assertPipelineProjectAllowed(allowedProjects: ((project: string) => boolean) | undefined, project: string): void {
  if (allowedProjects && !allowedProjects(project)) {
    throw new ProtocolError(
      { code: INVALID_PARAMS.code, message: `Project '${project}' is outside this Bot's authorized project scope.` },
      { code: 'forbidden_project', project },
    )
  }
}

/**
 * Register the 6 `pipeline.*` RPC handlers (`pipeline.list`, `pipeline.runs`,
 * `pipeline.logs`, `pipeline.trigger`, `pipeline.stop`, `pipeline.toggle`) on the
 * daemon RPC router, with automatic cross-device Mesh aggregation and forwarding.
 */
export function registerPipelineHandlers(router: RpcRouter, options: PipelineRpcHandlerOptions): void {
  const { pipelines, mesh, log } = options
  const getNow = options.now ?? Date.now
  const remoteWaitBudgetMs = Math.max(0, options.remoteWaitBudgetMs ?? PIPELINE_LIST_REMOTE_WAIT_BUDGET_MS)
  const remoteCallTimeoutMs = Math.max(1, options.remoteCallTimeoutMs ?? PIPELINE_LIST_REMOTE_CALL_TIMEOUT_MS)
  const remoteCacheTtlMs = Math.max(0, options.remoteCacheTtlMs ?? PIPELINE_LIST_REMOTE_CACHE_TTL_MS)
  const remoteFailureBackoffMs = Math.max(0, options.remoteFailureBackoffMs ?? PIPELINE_LIST_REMOTE_FAILURE_BACKOFF_MS)
  const remoteMaxBackoffMs = Math.max(remoteFailureBackoffMs, options.remoteMaxBackoffMs ?? PIPELINE_LIST_REMOTE_MAX_BACKOFF_MS)
  const remoteCache = new Map<string, RemotePeerCacheEntry>()

  function getOrCreateCacheEntry(nodeId: string): RemotePeerCacheEntry {
    let entry = remoteCache.get(nodeId)
    if (!entry) {
      entry = { consecutiveFailures: 0, mutationVersion: 0, inFlightTimedOut: false }
      remoteCache.set(nodeId, entry)
    }
    return entry
  }

  function recordPeerFailure(entry: RemotePeerCacheEntry): void {
    entry.consecutiveFailures += 1
    if (remoteFailureBackoffMs > 0) {
      const backoffMs = Math.min(
        remoteFailureBackoffMs * (2 ** (entry.consecutiveFailures - 1)),
        remoteMaxBackoffMs,
      )
      entry.backoffUntil = getNow() + backoffMs
    }
  }

  function ensurePeerRefresh(peer: PipelineMeshPeer, entry: RemotePeerCacheEntry): Promise<void> {
    if (entry.inFlight) return entry.inFlight
    const currentMesh = mesh!
    const startedMutationVersion = entry.mutationVersion
    let task: Promise<void> | undefined
    task = (async () => {
      try {
        const outcome = await callRemotePipelineCapability<PipelineListResult>(
          currentMesh,
          peer.nodeId,
          PIPELINE_MESH_METHODS.list,
          { includeDisabled: true },
          { timeoutMs: remoteCallTimeoutMs },
        )
        if (remoteCache.get(peer.nodeId) !== entry) return
        if (!outcome.ok) {
          recordPeerFailure(entry)
          log?.('warn', `pipeline.list skipped remote peer ${peer.envName} (${peer.nodeId}): ${outcome.message}`)
          return
        }
        entry.consecutiveFailures = 0
        entry.backoffUntil = undefined
        if (entry.mutationVersion !== startedMutationVersion) {
          // A newer local mutation wrote through while this snapshot was in flight; keep it stale for next refresh.
          entry.fetchedAt = undefined
          return
        }
        entry.pipelines = outcome.result.pipelines.filter(
          remoteSummary => remoteSummary.local || envNamesMatch(remoteSummary.config.env, peer.envName),
        )
        entry.fetchedAt = getNow()
      } catch (error) {
        if (remoteCache.get(peer.nodeId) !== entry) return
        recordPeerFailure(entry)
        log?.('warn', 'pipeline.list remote mesh aggregation failed', error)
      } finally {
        if (entry.inFlight === task) {
          entry.inFlight = undefined
          entry.inFlightTimedOut = false
        }
      }
    })()
    entry.inFlight = task
    entry.inFlightTimedOut = false
    return task
  }

  function upsertCachedRemoteSummary(nodeId: string, summary: PipelineSummary): void {
    const entry = remoteCache.get(nodeId)
    if (!entry?.pipelines) return
    const key = pipelineKey(summary.project, summary.config.id)
    const next = entry.pipelines.slice()
    const idx = next.findIndex(item => pipelineKey(item.project, item.config.id) === key)
    if (idx >= 0) next[idx] = summary
    else next.push(summary)
    entry.pipelines = next
    entry.mutationVersion += 1
    entry.fetchedAt = getNow()
  }

  function patchCachedRemoteRun(nodeId: string, run: PipelineRunSummary, active: boolean): void {
    const entry = remoteCache.get(nodeId)
    if (!entry?.pipelines) return
    const key = pipelineKey(run.project, run.pipelineId)
    const idx = entry.pipelines.findIndex(item => pipelineKey(item.project, item.config.id) === key)
    if (idx < 0) {
      entry.mutationVersion += 1
      entry.fetchedAt = undefined
      return
    }
    const existing = entry.pipelines[idx]!
    const updated: PipelineSummary = {
      ...existing,
      lastRun: run,
    }
    if (active) {
      updated.activeRunId = run.runId
    } else if (updated.activeRunId === run.runId) {
      delete updated.activeRunId
    }
    const next = entry.pipelines.slice()
    next[idx] = updated
    entry.pipelines = next
    entry.mutationVersion += 1
    // Mark stale so the next list returns updated state immediately and refreshes asynchronously.
    entry.fetchedAt = undefined
  }

  router.register('pipeline.list', async (params: PipelineListParams, _message, context): Promise<PipelineListResult> => {
    const allowedProjects = extractAllowedProjects(context)
    if (params.project !== undefined) assertPipelineProjectAllowed(allowedProjects, params.project)
    const currentEnv = pipelines.getCurrentEnvName()
    const includeDisabled = params.includeDisabled ?? true
    const localSnapshot = pipelines.list({
      ...(params.project !== undefined ? { project: params.project } : {}),
      ...(params.env !== undefined ? { env: params.env } : {}),
      includeDisabled: true,
    })

    const byKey = new Map<string, PipelineSummary>()
    for (const summary of localSnapshot.pipelines) {
      byKey.set(pipelineKey(summary.project, summary.config.id), summary)
    }

    const shouldQueryRemote = Boolean(mesh) && (params.env === undefined || !envNamesMatch(params.env, currentEnv))
    if (shouldQueryRemote && mesh) {
      const allPeers = listMeshPeers(mesh)
      const onlineNodeIds = new Set<string>()
      for (const peer of allPeers) {
        if (peer.online) onlineNodeIds.add(peer.nodeId)
      }
      for (const cachedNodeId of remoteCache.keys()) {
        if (!onlineNodeIds.has(cachedNodeId)) {
          remoteCache.delete(cachedNodeId)
        }
      }

      const candidatePeers = allPeers.filter(peer => {
        if (!peer.online) return false
        if (params.env !== undefined && !envNamesMatch(peer.envName, params.env)) return false
        return true
      })

      if (candidatePeers.length > 0) {
        const now = getNow()
        const coldWaits: Array<{ entry: RemotePeerCacheEntry; task: Promise<void> }> = []

        for (const peer of candidatePeers) {
          const entry = getOrCreateCacheEntry(peer.nodeId)
          const hasSnapshot = entry.pipelines !== undefined
          const isFresh = hasSnapshot && entry.fetchedAt !== undefined && (now - entry.fetchedAt) < remoteCacheTtlMs
          const inBackoff = entry.backoffUntil !== undefined && now < entry.backoffUntil

          if (isFresh || inBackoff) continue

          if (hasSnapshot) {
            // Stale-while-revalidate: return cached snapshot immediately and refresh in the background.
            void ensurePeerRefresh(peer, entry)
            continue
          }

          // Cold cache: if an in-flight probe already exceeded the foreground wait budget, don't block again.
          if (entry.inFlight && entry.inFlightTimedOut) continue

          const task = ensurePeerRefresh(peer, entry)
          coldWaits.push({ entry, task })
        }

        if (coldWaits.length > 0) {
          const completed = await waitWithBudget(coldWaits.map(item => item.task), remoteWaitBudgetMs)
          if (!completed) {
            for (const { entry, task } of coldWaits) {
              if (entry.inFlight === task) {
                entry.inFlightTimedOut = true
              }
            }
          }
        }

        for (const peer of candidatePeers) {
          const cached = remoteCache.get(peer.nodeId)?.pipelines
          if (!cached) continue
          for (const remoteSummary of cached) {
            if (!remoteSummary.local && !envNamesMatch(remoteSummary.config.env, peer.envName)) continue
            if (params.project !== undefined && remoteSummary.project !== params.project) continue
            if (params.env !== undefined && !envNamesMatch(remoteSummary.config.env, params.env)) continue
            const normalized: PipelineSummary = {
              ...remoteSummary,
              local: remoteSummary.config.env === currentEnv,
            }
            byKey.set(pipelineKey(normalized.project, normalized.config.id), normalized)
          }
        }
      }
    }

    const merged = [...byKey.values()]
      .filter(summary => (includeDisabled || summary.enabled) && (!allowedProjects || allowedProjects(summary.project)))
      .sort((a, b) => a.project.localeCompare(b.project) || a.config.id.localeCompare(b.config.id))

    return { pipelines: merged }
  })

  router.register('pipeline.runs', async (params: PipelineRunsParams): Promise<PipelineRunsResult> => {
    // When a specific (project, pipelineId) is requested, route directly to its owning device.
    if (params.project !== undefined && params.pipelineId !== undefined) {
      const def = pipelines.getPipelineDefinition(params.project, params.pipelineId)
      if (def) {
        if (def.local) {
          return pipelines.runs(params)
        }
        const target = resolveOnlineTargetOrThrow(mesh, def.config.env)
        const outcome = await callRemotePipelineCapability<PipelineRunsResult>(
          mesh!,
          target.nodeId,
          PIPELINE_MESH_METHODS.runs,
          params,
        )
        if (!outcome.ok) throw protocolErrorFromRemoteFailure(def.config.env, outcome)
        return outcome.result
      }
    }

    const limit = Math.min(
      Math.max(1, Math.floor(params.limit ?? DEFAULT_RUNS_PAGE_LIMIT)),
      MAX_RUNS_PAGE_LIMIT,
    )
    const localResult = pipelines.runs({ ...params, limit })
    if (!mesh) return localResult

    const onlinePeers = listMeshPeers(mesh).filter(peer => peer.online)
    if (onlinePeers.length === 0) return localResult

    // If narrowed to a project, prefer online peers that own pipelines in that project when known.
    let targetPeers = onlinePeers
    if (params.project !== undefined) {
      const projectRemoteEnvs = new Set(
        pipelines.list({ project: params.project, includeDisabled: true }).pipelines
          .filter(summary => !summary.local)
          .map(summary => summary.config.env),
      )
      if (projectRemoteEnvs.size > 0) {
        targetPeers = onlinePeers.filter(peer =>
          [...projectRemoteEnvs].some(env => envNamesMatch(peer.envName, env)),
        )
      }
    }

    if (targetPeers.length === 0) return localResult

    const settled = await Promise.allSettled(
      targetPeers.map(async (peer) => ({
        peer,
        outcome: await callRemotePipelineCapability<PipelineRunsResult>(
          mesh,
          peer.nodeId,
          PIPELINE_MESH_METHODS.runs,
          { ...params, limit },
        ),
      })),
    )

    const runsById = new Map<string, PipelineRunSummary>()
    for (const run of localResult.runs) {
      runsById.set(run.runId, run)
    }
    let anyPeerHasMore = false
    for (const entry of settled) {
      if (entry.status !== 'fulfilled') continue
      const { peer, outcome } = entry.value
      if (!outcome.ok) {
        log?.('warn', `pipeline.runs skipped remote peer ${peer.envName} (${peer.nodeId}): ${outcome.message}`)
        continue
      }
      if (outcome.result.hasMore) anyPeerHasMore = true
      for (const run of outcome.result.runs) {
        if (!runsById.has(run.runId)) {
          runsById.set(run.runId, run)
        }
      }
    }

    const merged = [...runsById.values()].sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.runId.localeCompare(b.runId),
    )
    const hasMore = merged.length > limit || localResult.hasMore || anyPeerHasMore
    return {
      runs: merged.slice(0, limit),
      hasMore,
    }
  })

  router.register('pipeline.logs', async (params: PipelineLogsParams, _message, context): Promise<PipelineLogsResult> => {
    const allowedProjects = extractAllowedProjects(context)
    if (params.project !== undefined) assertPipelineProjectAllowed(allowedProjects, params.project)
    if (params.project !== undefined && params.pipelineId !== undefined) {
      const def = pipelines.getPipelineDefinition(params.project, params.pipelineId)
      if (def) {
        if (!def.local) {
          const target = resolveOnlineTargetOrThrow(mesh, def.config.env)
          const outcome = await callRemotePipelineCapability<PipelineLogsResult>(
            mesh!,
            target.nodeId,
            PIPELINE_MESH_METHODS.logs,
            params,
          )
          if (!outcome.ok) throw protocolErrorFromRemoteFailure(def.config.env, outcome)
          return outcome.result
        }
        const localRun = pipelines.getRun(params.runId)
        if (!localRun) {
          throw new ProtocolError(
            { code: INVALID_PARAMS.code, message: `未找到流水线运行记录 "${params.runId}"` },
            { code: 'run_not_found' },
          )
        }
        if (localRun.project !== params.project || localRun.pipelineId !== params.pipelineId) {
          throw new ProtocolError(
            { code: INVALID_PARAMS.code, message: `运行记录 "${params.runId}" 不属于流水线 "${params.project}/${params.pipelineId}"` },
            { code: 'run_not_found' },
          )
        }
        try {
          return await pipelines.logs(params)
        } catch (error) {
          throw normalizeLocalError(error)
        }
      }
    }

    const localRun = pipelines.getRun(params.runId)
    if (localRun) {
      assertPipelineProjectAllowed(allowedProjects, localRun.project)
      if (params.project !== undefined && localRun.project !== params.project) {
        throw new ProtocolError(
          { code: INVALID_PARAMS.code, message: `运行记录 "${params.runId}" 不属于项目 "${params.project}"` },
          { code: 'run_not_found' },
        )
      }
      if (params.pipelineId !== undefined && localRun.pipelineId !== params.pipelineId) {
        throw new ProtocolError(
          { code: INVALID_PARAMS.code, message: `运行记录 "${params.runId}" 不属于流水线 "${params.pipelineId}"` },
          { code: 'run_not_found' },
        )
      }
      try {
        return await pipelines.logs(params)
      } catch (error) {
        throw normalizeLocalError(error)
      }
    }

    if (allowedProjects && params.project === undefined) {
      throw new ProtocolError(
        { code: INVALID_PARAMS.code, message: `未找到流水线运行记录 "${params.runId}"` },
        { code: 'run_not_found' },
      )
    }

    const onlinePeers = mesh ? listMeshPeers(mesh).filter(peer => peer.online) : []
    const failedOnlineNodeIds = new Set<string>()
    let nonNotFoundError: ProtocolError | undefined

    if (mesh && onlinePeers.length > 0) {
      const settled = await Promise.allSettled(
        onlinePeers.map(async (peer) => ({
          peer,
          outcome: await callRemotePipelineCapability<PipelineLogsResult>(
            mesh,
            peer.nodeId,
            PIPELINE_MESH_METHODS.logs,
            params,
          ),
        })),
      )

      for (const entry of settled) {
        if (entry.status !== 'fulfilled') continue
        const { peer, outcome } = entry.value
        if (outcome.ok) return outcome.result
        if (outcome.transportError) {
          failedOnlineNodeIds.add(peer.nodeId)
          continue
        }
        if (outcome.code !== 'run_not_found' && !nonNotFoundError) {
          nonNotFoundError = protocolErrorFromRemoteFailure(peer.envName, outcome)
        }
      }
    }

    if (nonNotFoundError) throw nonNotFoundError

    const offlineEnvs = findOfflineRemoteEnvs(pipelines, mesh, onlinePeers, failedOnlineNodeIds, params.project)
    if (offlineEnvs.length > 0) {
      throw new ProtocolError(
        {
          code: DAEMON_UNAVAILABLE.code,
          message: `未在本机及在线节点找到运行记录 "${params.runId}"；远端设备 (${offlineEnvs.join(', ')}) 当前离线`,
        },
        { code: 'node_offline', offlineEnvs },
      )
    }

    throw new ProtocolError(
      { code: INVALID_PARAMS.code, message: `未找到流水线运行记录 "${params.runId}"` },
      { code: 'run_not_found' },
    )
  })

  router.register('pipeline.trigger', async (params: PipelineTriggerParams, _message, context): Promise<PipelineTriggerResult> => {
    const allowedProjects = extractAllowedProjects(context)
    assertPipelineProjectAllowed(allowedProjects, params.project)
    const def = pipelines.getPipelineDefinition(params.project, params.pipelineId)
    if (!def) {
      throw new ProtocolError(
        { code: INVALID_PARAMS.code, message: `未找到流水线 "${params.project}/${params.pipelineId}"` },
        { code: 'not_found' },
      )
    }
    if (def.local) {
      try {
        return await pipelines.trigger(params)
      } catch (error) {
        throw normalizeLocalError(error)
      }
    }

    const target = resolveOnlineTargetOrThrow(mesh, def.config.env)
    const outcome = await callRemotePipelineCapability<PipelineTriggerResult>(
      mesh!,
      target.nodeId,
      PIPELINE_MESH_METHODS.trigger,
      params,
    )
    if (!outcome.ok) throw protocolErrorFromRemoteFailure(def.config.env, outcome)
    patchCachedRemoteRun(target.nodeId, outcome.result.run, true)
    return outcome.result
  })

  router.register('pipeline.stop', async (params: PipelineStopParams): Promise<PipelineStopResult> => {
    if (params.project !== undefined && params.pipelineId !== undefined) {
      const def = pipelines.getPipelineDefinition(params.project, params.pipelineId)
      if (def) {
        if (!def.local) {
          const target = resolveOnlineTargetOrThrow(mesh, def.config.env)
          const outcome = await callRemotePipelineCapability<PipelineStopResult>(
            mesh!,
            target.nodeId,
            PIPELINE_MESH_METHODS.stop,
            params,
          )
          if (!outcome.ok) throw protocolErrorFromRemoteFailure(def.config.env, outcome)
          patchCachedRemoteRun(target.nodeId, outcome.result.run, false)
          return outcome.result
        }
        try {
          return await pipelines.stopRun(params)
        } catch (error) {
          throw normalizeLocalError(error)
        }
      }
    }

    if (pipelines.hasRun(params.runId)) {
      try {
        return await pipelines.stopRun(params)
      } catch (error) {
        throw normalizeLocalError(error)
      }
    }

    const onlinePeers = mesh ? listMeshPeers(mesh).filter(peer => peer.online) : []
    const failedOnlineNodeIds = new Set<string>()
    let nonNotFoundError: ProtocolError | undefined

    if (mesh && onlinePeers.length > 0) {
      const settled = await Promise.allSettled(
        onlinePeers.map(async (peer) => ({
          peer,
          outcome: await callRemotePipelineCapability<PipelineStopResult>(
            mesh,
            peer.nodeId,
            PIPELINE_MESH_METHODS.stop,
            params,
          ),
        })),
      )

      for (const entry of settled) {
        if (entry.status !== 'fulfilled') continue
        const { peer, outcome } = entry.value
        if (outcome.ok) {
          patchCachedRemoteRun(peer.nodeId, outcome.result.run, false)
          return outcome.result
        }
        if (outcome.transportError) {
          failedOnlineNodeIds.add(peer.nodeId)
          continue
        }
        if (outcome.code !== 'run_not_found' && !nonNotFoundError) {
          nonNotFoundError = protocolErrorFromRemoteFailure(peer.envName, outcome)
        }
      }
    }

    if (nonNotFoundError) throw nonNotFoundError

    const offlineEnvs = findOfflineRemoteEnvs(pipelines, mesh, onlinePeers, failedOnlineNodeIds, params.project)
    if (offlineEnvs.length > 0) {
      throw new ProtocolError(
        {
          code: DAEMON_UNAVAILABLE.code,
          message: `未在本机及在线节点找到运行记录 "${params.runId}"；远端设备 (${offlineEnvs.join(', ')}) 当前离线`,
        },
        { code: 'node_offline', offlineEnvs },
      )
    }

    throw new ProtocolError(
      { code: INVALID_PARAMS.code, message: `未找到流水线运行记录 "${params.runId}"` },
      { code: 'run_not_found' },
    )
  })

  router.register('pipeline.toggle', async (params: PipelineToggleParams): Promise<PipelineToggleResult> => {
    const def = pipelines.getPipelineDefinition(params.project, params.pipelineId)
    if (!def) {
      throw new ProtocolError(
        { code: INVALID_PARAMS.code, message: `未找到流水线 "${params.project}/${params.pipelineId}"` },
        { code: 'not_found' },
      )
    }
    if (def.local) {
      try {
        return await pipelines.toggle(params)
      } catch (error) {
        throw normalizeLocalError(error)
      }
    }

    const target = resolveOnlineTargetOrThrow(mesh, def.config.env)
    const outcome = await callRemotePipelineCapability<PipelineToggleResult>(
      mesh!,
      target.nodeId,
      PIPELINE_MESH_METHODS.toggle,
      params,
    )
    if (!outcome.ok) throw protocolErrorFromRemoteFailure(def.config.env, outcome)
    upsertCachedRemoteSummary(target.nodeId, outcome.result.pipeline)
    const currentEnv = pipelines.getCurrentEnvName()
    return {
      pipeline: {
        ...outcome.result.pipeline,
        local: outcome.result.pipeline.config.env === currentEnv,
      },
    }
  })
}
