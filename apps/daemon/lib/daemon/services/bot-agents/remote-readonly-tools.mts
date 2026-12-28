import { resolveEnvName } from '../../../config/env-name.mts'
import { matchesTicketEnv } from '../../../core/ticket/visibility.mts'
import type { MeshCalls } from '../../../mesh/call.mts'
import type { WrenyardMethod } from '../../../protocol/registry.mts'
import type { RpcRouter } from '../../../server/rpc-router.mts'
import { selectTaskDevice, type AgentTaskMesh } from './remote-agent-tasks.mts'

// Both ends use the same closed list. The caller never supplies an RPC method in the payload.
const methods = [
  'ticket.changes', 'ticket.diff', 'ticket.attachments.list', 'ticket.attachments.view', 'ticket.chat.list',
  'project.status', 'project.diff', 'project.worktree.list',
] as const satisfies readonly WrenyardMethod[]
type ReadonlyMethod = typeof methods[number]

export function isReadonlyTool(method: WrenyardMethod): method is ReadonlyMethod {
  return methods.some(value => value === method)
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function registerRemoteReadonlyToolCalls(calls: Pick<MeshCalls, 'register'>, rpc: Pick<RpcRouter, 'invoke'>): void {
  for (const method of methods) {
    calls.register(`readonly.${method}`, async params => {
      try {
        if (!record(params)) throw new Error('Expected an object of read-only tool arguments.')
        let context
        if (method === 'ticket.attachments.view') {
          const { acceptsImages, ...args } = params
          context = { acceptsImages: Boolean(acceptsImages) }
          params = args
        } else if (method === 'ticket.attachments.list') {
          params = { scope: 'workspace', ...params }
        }
        return { ok: true, result: await rpc.invoke(method, params, context) }
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
    })
  }
}

export interface ReadonlyToolDevices {
  mesh?: AgentTaskMesh
  nodeId?: string
  readConfig?: () => { envName?: string }
}

/** Only a local target returns undefined. Failed remote reads must stay failures. */
export function remoteReadonlyInvoker(devices: ReadonlyToolDevices, method: ReadonlyMethod, env: string) {
  const { mesh } = devices
  const self = mesh?.directory.self()
  const localEnvName = self?.envName ?? resolveEnvName(devices.readConfig?.() ?? {})
  const localNodeId = self?.nodeId ?? devices.nodeId
  const localName = matchesTicketEnv(env, localEnvName)
  if (!mesh || !localNodeId) {
    if (env === localNodeId || localName) return
    throw new Error(`mesh_unavailable: Cannot reach "${env}" because device pairing is not configured.`)
  }
  const target = selectTaskDevice({ node: env, localNodeId, localEnvName, devices: mesh.directory.entries(), canonicalNames: true })
  if (!target.ok) throw new Error(`${target.candidates ? 'node_ambiguous' : 'node_not_found'}: ${target.reason}`)
  if (target.local) {
    // Hostname normalization can collapse distinct numbered hosts. It cannot change ticket ownership.
    if (method.startsWith('ticket.') && !localName && env !== localNodeId) throw new Error(`node_not_found: No paired device owns "${env}".`)
    return
  }
  return async (params: Record<string, unknown>) => {
    const reply = await mesh.calls.call(target.nodeId, `readonly.${method}`, params)
    if (!reply.ok) throw new Error(`${reply.error}: ${reply.message}`)
    const response = reply.result
    if (record(response)) {
      if (response.ok === false && typeof response.message === 'string') throw new Error(response.message)
      if (response.ok === true && Object.hasOwn(response, 'result')) return response.result
    }
    throw new Error('upstream_failed: Invalid read-only tool response.')
  }
}
