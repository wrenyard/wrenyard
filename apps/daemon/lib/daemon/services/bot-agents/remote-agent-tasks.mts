import { isNodeId, type MeshDirectoryEntry } from '@wrenyard/protocol/mesh'
import { canonicalize } from '../../../core/project/loader.mts'
import type { MeshCallResult, MeshCalls } from '../../../mesh/call.mts'

export const TASK_ID_RE = /^task-[a-f0-9]{32}$/
export const TASK_STATUSES = ['queued', 'running', 'completed', 'failed', 'timed_out', 'cancelled'] as const
export type TaskStatus = typeof TASK_STATUSES[number]

export const REMOTE_TASK_METHODS = {
  start: 'agent.task.start',
  status: 'agent.task.status',
  cancel: 'agent.task.cancel',
} as const

export const REMOTE_POLL_INTERVAL_MS = 5_000
export const REMOTE_POLL_MAX_BACKOFF_MS = 30_000

const ERROR_CODES = ['invalid_params', 'disabled', 'unavailable', 'project_not_found', 'not_found'] as const
export type RemoteTaskErrorCode = typeof ERROR_CODES[number]

export interface KnownDevice {
  nodeId: string
  envName: string
}

export interface AgentTaskMesh {
  directory: {
    entries(): MeshDirectoryEntry[]
    self(): { nodeId: string; envName: string }
  }
  calls: {
    call(nodeId: string, method: string, params?: unknown): Promise<MeshCallResult>
  }
}

export type DeviceSelection =
  | { ok: true; nodeId: string; envName: string; local: boolean }
  | { ok: false; reason: string; candidates?: KnownDevice[] }

export type RemoteStartResponse =
  | { ok: true; taskId: string; status: TaskStatus; timeoutMs?: number }
  | { ok: false; code: RemoteTaskErrorCode; reason: string }

export type RemoteStatusResponse =
  | { ok: true; taskId: string; status: TaskStatus; conclusion?: string }
  | { ok: false; code: RemoteTaskErrorCode; reason: string }

export type RemoteCancelResponse =
  | { ok: true; cancelled: boolean; status: TaskStatus }
  | { ok: false; code: RemoteTaskErrorCode; reason: string }

export interface RemoteTaskHandlers {
  start(params: unknown, caller: { nodeId: string }): Promise<RemoteStartResponse> | RemoteStartResponse
  status(params: unknown, caller: { nodeId: string }): Promise<RemoteStatusResponse> | RemoteStatusResponse
  cancel(params: unknown, caller: { nodeId: string }): Promise<RemoteCancelResponse> | RemoteCancelResponse
}

export function registerRemoteAgentTaskCalls(
  calls: Pick<MeshCalls, 'register'>,
  getHandlers: () => RemoteTaskHandlers,
): void {
  calls.register(REMOTE_TASK_METHODS.start, (params, caller) => getHandlers().start(params, caller))
  calls.register(REMOTE_TASK_METHODS.status, (params, caller) => getHandlers().status(params, caller))
  calls.register(REMOTE_TASK_METHODS.cancel, (params, caller) => getHandlers().cancel(params, caller))
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (TASK_STATUSES as readonly string[]).includes(value)
}

function isErrorCode(value: unknown): value is RemoteTaskErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value)
}

function formatCandidates(devices: readonly KnownDevice[]): string {
  return devices.map(device => `${device.envName} (${device.nodeId})`).join(', ')
}

/**
 * Resolve which device should execute a background task:
 * 1. Explicit `node` (by stable `nodeId` or `envName`), refusing duplicate names or unknown targets.
 * 2. Local checkout when `project` is present on this device.
 * 3. Remote device whose `envName` matches the project's declared `hosts` using loader hostname normalization.
 */
export function selectTaskDevice(input: {
  node?: string
  canonicalNames?: boolean
  project?: string
  localNodeId: string
  localEnvName: string
  localProjectPath?: string
  projectRegistered?: boolean
  projectHosts?: Record<string, string>
  devices: readonly KnownDevice[]
}): DeviceSelection {
  const { localNodeId, localEnvName, project, localProjectPath, projectRegistered, projectHosts } = input
  const devices = input.devices.some(device => device.nodeId === localNodeId)
    ? input.devices
    : [{ nodeId: localNodeId, envName: localEnvName }, ...input.devices]

  if (input.node !== undefined) {
    const query = input.node.trim()
    if (!query) return { ok: false, reason: 'Target device cannot be empty.' }
    const byId = devices.find(device => device.nodeId === query)
    if (byId) return { ok: true, nodeId: byId.nodeId, envName: byId.envName, local: byId.nodeId === localNodeId }
    if (isNodeId(query as unknown)) return { ok: false, reason: `Device "${query}" was not found.` }

    const exact = devices.filter(device => device.envName.trim() === query)
    if (exact.length === 1) return { ok: true, nodeId: exact[0].nodeId, envName: exact[0].envName, local: exact[0].nodeId === localNodeId }
    if (exact.length > 1) {
      return {
        ok: false,
        candidates: exact,
        reason: `Multiple devices share the name "${query}": ${formatCandidates(exact)}. Specify nodeId instead.`,
      }
    }

    const lowered = query.toLowerCase()
    let folded = devices.filter(device => device.envName.trim().toLowerCase() === lowered)
    if (!folded.length && input.canonicalNames) {
      const host = canonicalize(query)
      folded = devices.filter(device => canonicalize(device.envName) === host)
    }
    if (folded.length === 1) return { ok: true, nodeId: folded[0].nodeId, envName: folded[0].envName, local: folded[0].nodeId === localNodeId }
    if (folded.length > 1) {
      return {
        ok: false,
        candidates: folded,
        reason: `Multiple devices match "${query}": ${formatCandidates(folded)}. Specify nodeId instead.`,
      }
    }

    return { ok: false, reason: `Device "${query}" was not found.` }
  }

  if (!project || localProjectPath) {
    return { ok: true, nodeId: localNodeId, envName: localEnvName, local: true }
  }

  if (!projectRegistered) return { ok: false, reason: `Project "${project}" is not registered.` }
  const hostKeys = Object.keys(projectHosts ?? {})
  if (hostKeys.length === 0) {
    return { ok: false, reason: `Project "${project}" has no local checkout and declares no device hosts.` }
  }

  const remoteDevices = devices.filter(device => device.nodeId !== localNodeId)
  const matched = new Map<string, KnownDevice>()
  for (const hostKey of hostKeys) {
    const foldedHost = hostKey.trim().toLowerCase()
    const exact = remoteDevices.filter(device => device.envName.trim().toLowerCase() === foldedHost)
    if (exact.length > 0) {
      for (const device of exact) matched.set(device.nodeId, device)
      continue
    }
    const canonicalHost = canonicalize(hostKey)
    for (const device of remoteDevices) {
      if (canonicalize(device.envName) === canonicalHost) matched.set(device.nodeId, device)
    }
  }

  const candidates = [...matched.values()].sort((left, right) => left.nodeId.localeCompare(right.nodeId))
  if (candidates.length === 1) {
    return { ok: true, nodeId: candidates[0].nodeId, envName: candidates[0].envName, local: false }
  }
  if (candidates.length > 1) {
    return {
      ok: false,
      candidates,
      reason: `Multiple devices hold project "${project}": ${formatCandidates(candidates)}. Specify node to choose one.`,
    }
  }

  return {
    ok: false,
    reason: `Project "${project}" has no local checkout and no known device matches its hosts (${hostKeys.join(', ')}).`,
  }
}

export function remotePollDelayMs(
  consecutiveFailures: number,
  pollIntervalMs = REMOTE_POLL_INTERVAL_MS,
  maxBackoffMs = REMOTE_POLL_MAX_BACKOFF_MS,
): number {
  if (consecutiveFailures <= 0) return pollIntervalMs
  return Math.min(maxBackoffMs, pollIntervalMs * 2 ** consecutiveFailures)
}

export function parseRemoteStartParams(value: unknown): { taskId: string; task: string; project?: string } | undefined {
  if (!isPlainObject(value)) return undefined
  const { taskId, task, project } = value
  if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId)) return undefined
  if (typeof task !== 'string' || task.trim() === '') return undefined
  if (project !== undefined && (typeof project !== 'string' || project.trim() === '')) return undefined
  return { taskId, task, ...(project !== undefined && { project }) }
}

export function parseRemoteTaskIdParams(value: unknown): string | undefined {
  if (!isPlainObject(value)) return undefined
  return typeof value.taskId === 'string' && TASK_ID_RE.test(value.taskId) ? value.taskId : undefined
}

export function parseRemoteStartResponse(value: unknown): RemoteStartResponse | undefined {
  if (!isPlainObject(value) || typeof value.ok !== 'boolean') return undefined
  if (value.ok) {
    if (typeof value.taskId !== 'string' || !TASK_ID_RE.test(value.taskId) || !isTaskStatus(value.status)) return undefined
    if (value.timeoutMs !== undefined && (typeof value.timeoutMs !== 'number' || !Number.isFinite(value.timeoutMs) || value.timeoutMs <= 0)) {
      return undefined
    }
    return {
      ok: true,
      taskId: value.taskId,
      status: value.status,
      ...(value.timeoutMs !== undefined && { timeoutMs: value.timeoutMs }),
    }
  }
  if (!isErrorCode(value.code) || typeof value.reason !== 'string') return undefined
  return { ok: false, code: value.code, reason: value.reason }
}

export function parseRemoteStatusResponse(value: unknown): RemoteStatusResponse | undefined {
  if (!isPlainObject(value) || typeof value.ok !== 'boolean') return undefined
  if (value.ok) {
    if (typeof value.taskId !== 'string' || !TASK_ID_RE.test(value.taskId) || !isTaskStatus(value.status)) return undefined
    if (value.conclusion !== undefined && typeof value.conclusion !== 'string') return undefined
    return {
      ok: true,
      taskId: value.taskId,
      status: value.status,
      ...(value.conclusion !== undefined && { conclusion: value.conclusion }),
    }
  }
  if (!isErrorCode(value.code) || typeof value.reason !== 'string') return undefined
  return { ok: false, code: value.code, reason: value.reason }
}

export function parseRemoteCancelResponse(value: unknown): RemoteCancelResponse | undefined {
  if (!isPlainObject(value) || typeof value.ok !== 'boolean') return undefined
  if (value.ok) {
    if (typeof value.cancelled !== 'boolean' || !isTaskStatus(value.status)) return undefined
    return { ok: true, cancelled: value.cancelled, status: value.status }
  }
  if (!isErrorCode(value.code) || typeof value.reason !== 'string') return undefined
  return { ok: false, code: value.code, reason: value.reason }
}
