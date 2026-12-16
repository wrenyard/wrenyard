import { rootProjectOf } from '@wrenyard/protocol/channel'
import { parseDatedSlug } from '../../core/workspace/doc-paths.mts'
import { TicketBoard } from '../../core/ticket/store.mts'
import type { RpcRouter } from '../../server/rpc-router.mts'
import { openBotTools } from './bot-agents/pi-tools.mts'
import { rpcToolSpec } from './bot-agents/tools.mts'

const methods = {
  ticket_list: 'ticket.list', ticket_show: 'ticket.get', ticket_tree: 'ticket.tree', project_describe: 'project.describe',
  workspace_doc_list: 'workspace.doc.list', workspace_doc_read: 'workspace.doc.read',
  workspace_doc_create: 'workspace.doc.create', workspace_doc_update: 'workspace.doc.update',
  intent_sync_plan: 'ticket.syncPlanned', ticket_proposal_create: 'ticket.proposal.create',
} as const
const tools = Object.entries(methods).map(([name, method]) => rpcToolSpec(name, method))

export function openPlannerTools(rpc: Pick<RpcRouter, 'invoke'>, dir: string, workspace: string, project: string, key: string, sessionId: string) {
  const root = rootProjectOf(project)
  const actor = `planner:${key}`
  return openBotTools(dir, tools, async (call, signal) => {
    const method = methods[call.name as keyof typeof methods]
    const args = JSON.parse(call.arguments)
    if (!args || typeof args !== 'object' || ['actor', 'author', 'reporter', 'workspace'].some(field => field in args)) throw new Error('Invalid planner arguments.')
    const write = method === 'workspace.doc.create' || method === 'workspace.doc.update'
    if (write) {
      if (args.kind !== 'spec' || args.id !== undefined || typeof args.project !== 'string' || rootProjectOf(args.project) !== root ||
          (method === 'workspace.doc.update' && !parseDatedSlug(args.name))) throw new Error('Only workspace Specs in the target project may be written.')
      if (method === 'workspace.doc.update') {
        const { documents } = await rpc.invoke('workspace.doc.list', { project: args.project, kind: 'spec' }, { actor, signal }) as {
          documents: { name: string; path: string }[]
        }
        if (!documents.some(doc => doc.name === args.name && doc.path.startsWith('docs/specs/'))) throw new Error('Select a root library Spec.')
      }
      await TicketBoard.readLatest(workspace, board => {
        const ref = board.view(key).sessions?.find(item => item.sessionId === sessionId)
        if (ref?.status !== 'running' || !ref.planner || Date.parse(ref.planner.deadline) <= Date.now()) throw new Error('Inactive planner session.')
      })
    }
    const result = await rpc.invoke(method, args, { actor, plannerSessionId: sessionId, signal })
    if (write) {
      const { name, change } = result as { name: string; change: 'created' | 'updated' }
      const { date, slug } = parseDatedSlug(name)!
      const path = `docs/specs/${date}/${slug}.md`
      await TicketBoard.mutateAsync(workspace, board => {
        const state = board.view(key).sessions!.find(item => item.sessionId === sessionId)!.planner!
        if (!state.specs.some(spec => spec.path === path)) board.updateSession(key, { sessionId,
          planner: { ...state, specs: [...state.specs, { path, change }] } }, actor)
      }, undefined, undefined, undefined, true)
    }
    return { status: 'done', result: JSON.stringify(result) }
  })
}
