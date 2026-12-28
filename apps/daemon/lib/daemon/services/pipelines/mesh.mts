import {
  DAEMON_UNAVAILABLE,
  INVALID_PARAMS,
  OPERATION_TIMEOUT,
  ProtocolError,
} from '@wrenyard/protocol/common'
import type { MeshDirectoryEntry } from '@wrenyard/protocol/mesh'
import type {
  PipelineListParams,
  PipelineListResult,
  PipelineLogsParams,
  PipelineLogsResult,
  PipelineRunsParams,
  PipelineRunsResult,
  PipelineStopParams,
  PipelineStopResult,
  PipelineToggleParams,
  PipelineToggleResult,
  PipelineTriggerParams,
  PipelineTriggerResult,
} from '@wrenyard/protocol/pipeline'
import type { MeshCallOptions, MeshCallResult, MeshCalls } from '../../../mesh/call.mts'
import { parseMethodParams } from '../../../protocol/validate.mts'
import type { PipelineService } from './service.mts'

export const PIPELINE_MESH_METHODS = {
  list: 'pipeline.list',
  runs: 'pipeline.runs',
  logs: 'pipeline.logs',
  trigger: 'pipeline.trigger',
  stop: 'pipeline.stop',
  toggle: 'pipeline.toggle',
} as const

export type PipelineMeshMethod = typeof PIPELINE_MESH_METHODS[keyof typeof PIPELINE_MESH_METHODS]

export type PipelineMeshErrorCode =
  | 'invalid_params'
  | 'not_found'
  | 'run_not_found'
  | 'not_owner'
  | 'conflict'
  | 'failed'

export type PipelineMeshResponse<T> =
  | { ok: true; result: T }
  | { ok: false; code: PipelineMeshErrorCode; message: string }

/** Minimal Mesh surface required by cross-device pipeline RPC forwarding (satisfied by `MeshRuntime` and unit-test mocks). */
export interface PipelineMesh {
  directory: {
    entries(): MeshDirectoryEntry[]
    self(): { nodeId: string; envName: string }
  }
  calls: {
    call(nodeId: string, method: string, params?: unknown, options?: MeshCallOptions): Promise<MeshCallResult>
  }
  online?(nodeId: string): boolean
  lan?: { online(nodeId: string): boolean }
  gateway?: { online(nodeId: string): boolean }
}

export interface PipelineMeshPeer {
  nodeId: string
  envName: string
  online: boolean
}

export type RemotePipelineNodeResolution =
  | { ok: true; nodeId: string; envName: string }
  | { ok: false; code: 'node_offline' | 'node_ambiguous'; message: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function envNamesMatch(left: string, right: string): boolean {
  const a = left.trim()
  const b = right.trim()
  return a === b || a.toLowerCase() === b.toLowerCase()
}

export function isMeshPeerOnline(mesh: PipelineMesh, nodeId: string): boolean {
  if (typeof mesh.online === 'function') return mesh.online(nodeId)
  if (mesh.lan || mesh.gateway) {
    return Boolean(mesh.lan?.online(nodeId) || mesh.gateway?.online(nodeId))
  }
  // Mock meshes that expose only directory + calls defer reachability to `calls.call()`.
  return true
}

export function listMeshPeers(mesh: PipelineMesh): PipelineMeshPeer[] {
  const selfId = mesh.directory.self().nodeId
  const peers: PipelineMeshPeer[] = []
  for (const entry of mesh.directory.entries()) {
    if (entry.nodeId === selfId) continue
    peers.push({
      nodeId: entry.nodeId,
      envName: entry.envName,
      online: isMeshPeerOnline(mesh, entry.nodeId),
    })
  }
  return peers
}

export function resolveRemotePipelineNode(
  mesh: PipelineMesh | undefined,
  targetEnv: string,
): RemotePipelineNodeResolution {
  if (!mesh) {
    return {
      ok: false,
      code: 'node_offline',
      message: `目标设备 "${targetEnv}" 离线或未配置 Mesh，无法转发执行流水线操作`,
    }
  }
  const peers = listMeshPeers(mesh)
  const exact = peers.filter(peer => peer.envName.trim() === targetEnv.trim())
  const matched = exact.length > 0
    ? exact
    : peers.filter(peer => envNamesMatch(peer.envName, targetEnv))

  if (matched.length === 0) {
    return {
      ok: false,
      code: 'node_offline',
      message: `目标设备 "${targetEnv}" 离线或未加入 Mesh，无法转发执行流水线操作`,
    }
  }

  const online = matched.filter(peer => peer.online)
  if (online.length === 1) {
    return { ok: true, nodeId: online[0]!.nodeId, envName: online[0]!.envName }
  }
  if (online.length > 1) {
    const ids = online.map(peer => `${peer.envName} (${peer.nodeId})`).join(', ')
    return {
      ok: false,
      code: 'node_ambiguous',
      message: `存在多个同名在线设备 "${targetEnv}": ${ids}，无法确定转发目标`,
    }
  }
  return {
    ok: false,
    code: 'node_offline',
    message: `目标设备 "${targetEnv}" 当前离线，无法转发执行流水线操作`,
  }
}

export function parsePipelineMeshResponse<T>(value: unknown): PipelineMeshResponse<T> | undefined {
  if (!isRecord(value) || typeof value.ok !== 'boolean') return undefined
  if (value.ok) {
    if (!Object.hasOwn(value, 'result')) return undefined
    return { ok: true, result: value.result as T }
  }
  if (typeof value.code !== 'string' || typeof value.message !== 'string') return undefined
  return { ok: false, code: value.code as PipelineMeshErrorCode, message: value.message }
}

export type RemoteMeshInvocationOutcome<T> =
  | { ok: true; result: T }
  | { ok: false; transportError: true; error: string; message: string }
  | { ok: false; transportError: false; code: PipelineMeshErrorCode; message: string }

export async function callRemotePipelineCapability<T>(
  mesh: PipelineMesh,
  nodeId: string,
  method: PipelineMeshMethod,
  params: unknown,
  options?: MeshCallOptions,
): Promise<RemoteMeshInvocationOutcome<T>> {
  const reply = options !== undefined
    ? await mesh.calls.call(nodeId, method, params, options)
    : await mesh.calls.call(nodeId, method, params)
  if (!reply.ok) {
    return { ok: false, transportError: true, error: reply.error, message: reply.message }
  }
  const parsed = parsePipelineMeshResponse<T>(reply.result)
  if (!parsed) {
    return {
      ok: false,
      transportError: true,
      error: 'upstream_failed',
      message: '远端设备返回了无效的流水线响应',
    }
  }
  if (!parsed.ok) {
    return { ok: false, transportError: false, code: parsed.code, message: parsed.message }
  }
  return { ok: true, result: parsed.result }
}

export function protocolErrorFromRemoteFailure(
  targetEnv: string,
  failure: Extract<RemoteMeshInvocationOutcome<unknown>, { ok: false }>,
): ProtocolError {
  if (failure.transportError) {
    if (failure.error === 'node_offline') {
      return new ProtocolError(
        { code: DAEMON_UNAVAILABLE.code, message: `目标设备 "${targetEnv}" 当前离线，无法转发执行流水线操作` },
        { code: 'node_offline', env: targetEnv },
      )
    }
    if (failure.error === 'timeout') {
      return new ProtocolError(
        { code: OPERATION_TIMEOUT.code, message: `转发到目标设备 "${targetEnv}" 超时` },
        { code: 'timeout', env: targetEnv },
      )
    }
    return new ProtocolError(
      { code: DAEMON_UNAVAILABLE.code, message: `远端设备 "${targetEnv}" 调用失败 (${failure.error}): ${failure.message}` },
      { code: failure.error, env: targetEnv },
    )
  }

  return new ProtocolError(
    { code: INVALID_PARAMS.code, message: failure.message },
    { code: failure.code, env: targetEnv },
  )
}

function classifyLocalError(error: unknown): { code: PipelineMeshErrorCode; message: string } {
  if (error instanceof ProtocolError) {
    const dataCode = isRecord(error.data) && typeof error.data.code === 'string'
      ? error.data.code
      : undefined
    const code: PipelineMeshErrorCode = dataCode === 'not_found'
      || dataCode === 'run_not_found'
      || dataCode === 'not_owner'
      || dataCode === 'conflict'
      || dataCode === 'invalid_params'
      ? dataCode
      : error.code === INVALID_PARAMS.code
        ? 'invalid_params'
        : 'failed'
    return { code, message: error.message }
  }
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('未找到流水线运行记录')) return { code: 'run_not_found', message }
  if (message.includes('未找到流水线')) return { code: 'not_found', message }
  if (message.includes('无权执行')) return { code: 'not_owner', message }
  if (message.includes('正在执行中')) return { code: 'conflict', message }
  return { code: 'failed', message }
}

async function handleMeshCapability<T>(operation: () => T | Promise<T>): Promise<PipelineMeshResponse<T>> {
  try {
    return { ok: true, result: await operation() }
  } catch (error) {
    const { code, message } = classifyLocalError(error)
    return { ok: false, code, message }
  }
}

/**
 * Register the 6 `pipeline.*` cross-device Mesh capabilities on `MeshCalls`.
 *
 * Every capability executes strictly locally on `getPipelines()` and never re-forwards
 * over Mesh, preventing forwarding loops.
 */
export function registerPipelineMeshCalls(
  calls: Pick<MeshCalls, 'register'>,
  getPipelines: () => PipelineService,
): void {
  calls.register(PIPELINE_MESH_METHODS.list, (rawParams) =>
    handleMeshCapability<PipelineListResult>(() => {
      const params = parseMethodParams('pipeline.list', rawParams ?? {}) as PipelineListParams
      const service = getPipelines()
      const ownEnv = service.getCurrentEnvName()
      if (params.env !== undefined && !envNamesMatch(params.env, ownEnv)) {
        return { pipelines: [] }
      }
      return service.list({
        ...(params.project !== undefined ? { project: params.project } : {}),
        env: ownEnv,
        ...(params.includeDisabled !== undefined ? { includeDisabled: params.includeDisabled } : {}),
      })
    }),
  )

  calls.register(PIPELINE_MESH_METHODS.runs, (rawParams) =>
    handleMeshCapability<PipelineRunsResult>(() => {
      const params = parseMethodParams('pipeline.runs', rawParams ?? {}) as PipelineRunsParams
      return getPipelines().runs(params)
    }),
  )

  calls.register(PIPELINE_MESH_METHODS.logs, (rawParams) =>
    handleMeshCapability<PipelineLogsResult>(async () => {
      const params = parseMethodParams('pipeline.logs', rawParams) as PipelineLogsParams
      const service = getPipelines()
      const run = service.getRun(params.runId)
      if (!run) {
        throw new ProtocolError(
          { code: INVALID_PARAMS.code, message: `未找到流水线运行记录 "${params.runId}"` },
          { code: 'run_not_found' },
        )
      }
      if (params.project !== undefined && run.project !== params.project) {
        throw new ProtocolError(
          { code: INVALID_PARAMS.code, message: `运行记录 "${params.runId}" 不属于项目 "${params.project}"` },
          { code: 'run_not_found' },
        )
      }
      if (params.pipelineId !== undefined && run.pipelineId !== params.pipelineId) {
        throw new ProtocolError(
          { code: INVALID_PARAMS.code, message: `运行记录 "${params.runId}" 不属于流水线 "${params.pipelineId}"` },
          { code: 'run_not_found' },
        )
      }
      return service.logs(params)
    }),
  )

  calls.register(PIPELINE_MESH_METHODS.trigger, (rawParams) =>
    handleMeshCapability<PipelineTriggerResult>(async () => {
      const params = parseMethodParams('pipeline.trigger', rawParams) as PipelineTriggerParams
      return getPipelines().trigger(params)
    }),
  )

  calls.register(PIPELINE_MESH_METHODS.stop, (rawParams) =>
    handleMeshCapability<PipelineStopResult>(async () => {
      const params = parseMethodParams('pipeline.stop', rawParams) as PipelineStopParams
      const service = getPipelines()
      if (!service.hasRun(params.runId)) {
        throw new ProtocolError(
          { code: INVALID_PARAMS.code, message: `未找到流水线运行记录 "${params.runId}"` },
          { code: 'run_not_found' },
        )
      }
      return service.stopRun(params)
    }),
  )

  calls.register(PIPELINE_MESH_METHODS.toggle, (rawParams) =>
    handleMeshCapability<PipelineToggleResult>(async () => {
      const params = parseMethodParams('pipeline.toggle', rawParams) as PipelineToggleParams
      const service = getPipelines()
      const def = service.getPipelineDefinition(params.project, params.pipelineId)
      if (!def) {
        throw new ProtocolError(
          { code: INVALID_PARAMS.code, message: `未找到流水线 "${params.project}/${params.pipelineId}"` },
          { code: 'not_found' },
        )
      }
      if (!def.local) {
        throw new ProtocolError(
          {
            code: INVALID_PARAMS.code,
            message: `流水线 "${params.project}/${params.pipelineId}" 归属设备 "${def.config.env}"，当前设备 "${service.getCurrentEnvName()}" 无权切换`,
          },
          { code: 'not_owner' },
        )
      }
      return service.toggle(params)
    }),
  )
}
