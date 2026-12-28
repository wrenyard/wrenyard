import type { RpcRouter } from '../../server/rpc-router.mts'
import { openBotTools } from './bot-agents/tool-bridge.mts'
import { rpcToolSpec } from './bot-agents/tools.mts'
import { botRead, boundedText, readOptions } from './bot-agents/bot-reads.mts'

const methods = {
  ticket_list: 'ticket.list', ticket_show: 'ticket.get', ticket_tree: 'ticket.tree', project_describe: 'project.describe',
  intent_sync_plan: 'ticket.syncPlanned',
} as const
const tools = Object.entries(methods).map(([name, method]) => rpcToolSpec(name, method))

export function openPlannerTools(rpc: Pick<RpcRouter, 'invoke'>, workspace: string, _project: string, key: string, sessionId: string) {
  const actor = `planner:${key}`
  return openBotTools(tools, async (call, signal) => {
    const method = methods[call.name as keyof typeof methods]
    const args = JSON.parse(call.arguments)
    if (!args || typeof args !== 'object' || ['actor', 'author', 'reporter', 'workspace'].some(field => field in args)) throw new Error('Invalid planner arguments.')
    const invoke = (params: Record<string, unknown>) => rpc.invoke(method, params, { actor, plannerSessionId: sessionId, signal })
    const result = readOptions[method] ? await botRead(method, args, workspace, invoke) : await invoke(args)
    return { status: 'done', result: boundedText(JSON.stringify(result), readOptions[method] ? args.resultCursor : null) }
  })
}
