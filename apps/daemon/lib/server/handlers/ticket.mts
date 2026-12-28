import { TicketError } from '../../core/ticket/types.mts'
import type { SyncCaller, TicketChangesMethod, TicketRouterService } from '../../daemon/services/ticket-router-service.mts'
import type { WrenyardServiceConfig } from '../../config/types.mts'
import type { AgentExecutor } from '../../daemon/execution/index.mts'
import { TicketChatService } from '../../daemon/services/ticket-chat-service.mts'
import type { BotAgentKernel } from '../../daemon/services/bot-agents/kernel.mts'
import { TicketSessionService } from '../../daemon/services/ticket-session-service.mts'
import { ticketMethods, type TicketMethod, type TicketParams } from '../../protocol/methods/ticket.mts'
import type { TicketSessionMethod } from '../../protocol/methods/ticket-session.mts'
import type { MethodParams, MethodResult } from '../../protocol/registry.mts'
import type { RpcRouter } from '../rpc-router.mts'
import { resolveEnvName } from '../../config/env-name.mts'
import { TicketChangesService } from '../../daemon/services/ticket-changes-service.mts'
import { mapServiceError } from './project.mts'

export function registerTicketHandlers(router: RpcRouter, service: TicketRouterService, runtime: AgentExecutor,
  readConfig: () => Pick<WrenyardServiceConfig, 'models' | 'router'> & { envName?: string }, deliverMessage?: BotAgentKernel['deliverMessage'],
  sessions = new TicketSessionService(service.workspace, service.engine.projects, runtime, readConfig)): void {
  const chat = new TicketChatService(service, runtime, sessions, deliverMessage)
  // The changes of a ticket are read by its owning device, outside the board lock.
  const changes = new TicketChangesService(service.workspace, service.engine.projects, () => resolveEnvName(readConfig()))
  service.chat = chat
  service.ticketSessions = sessions
  service.engine.ticketBot = chat
  chat.observeChannelReplies()
  sessions.planners.bind(router, service.isRegisteredBot)
  type Context = SyncCaller & { signal?: AbortSignal }
  function register<M extends TicketMethod | TicketSessionMethod>(method: M, action: (p: MethodParams<M>, context?: Context) => MethodResult<M> | Promise<MethodResult<M>>) {
    router.register(method, async (params: MethodParams<M>, _message, context) => {
      try {
        if (params.workspace !== undefined && !await service.matchesWorkspace(params.workspace)) throw new TicketError('workspace_mismatch', 'This daemon serves a different workspace.')
        const caller = context as Context | undefined
        if (['ticket.start', 'ticket.deliver', 'ticket.rework', 'ticket.close', 'ticket.reopen', 'ticket.transition'].includes(method) &&
            'actor' in params && typeof params.actor === 'string' && params.actor.startsWith('bot:') && params.actor !== caller?.actor) {
          throw new TicketError('forbidden_actor', 'Project Bot privileges require an authenticated caller.')
        }
        // An actor supplied in a browser or CLI payload cannot confer Bot privileges.
        if (method === 'ticket.ac.mark' && (!caller?.actor || !('actor' in params) || caller.actor !== params.actor)) {
          throw new TicketError('forbidden_actor', '仅允许已注册的验收 Agent 标记验收标准。')
        }
        return await action(params, caller)
      } catch (error) {
        throw mapServiceError(error, method.split('.')[0], 'invalid_argument')
      }
    })
  }
  function registerBoard<M extends Exclude<TicketMethod, TicketChangesMethod>>(method: M) {
    register(method, async (params: TicketParams[M], context) => await service.operations[method](params, context?.signal, context) as MethodResult<M>)
  }
  const isChangesMethod = (method: TicketMethod): method is TicketChangesMethod => method === 'ticket.changes' || method === 'ticket.diff'
  for (const method of Object.keys(ticketMethods) as TicketMethod[]) if (!isChangesMethod(method)) registerBoard(method)
  register('ticket.changes', (p, context) => changes.changes(p, context?.signal))
  register('ticket.diff', (p, context) => changes.diff(p, context?.signal))
  register('ticket.chat.list', p => chat.list(p.key, { limit: p.limit, before: p.before }))
  register('ticket.chat.send', ({ key, message, attachments, uploads }) => chat.send(key, message, { attachments, uploads }))
  register('ticket.session.start', p => sessions.start(p.key, { message: p.message, ...(p.role && { role: p.role }), ...(p.focus && { focus: p.focus }) }))
  register('ticket.session.send', p => sessions.send(p.key, p.sessionId, p.message))
  register('ticket.session.list', p => sessions.listSummary(p.key))
  register('ticket.session.events', p => sessions.events(p.key, p.sessionId, p.cursor, p.limit, p.direction, p.view))
  register('ticket.session.interrupt', p => sessions.interrupt(p.key, p.sessionId))
}
