import { INVALID_PARAMS, ProtocolError } from '@wrenyard/protocol/common'
import { BotAgentError, type BotAgentKernel } from '../../daemon/services/bot-agents/kernel.mts'
import type { RpcRouter } from '../rpc-router.mts'

export interface AgentRpcHandlerOptions {
  kernel: BotAgentKernel
}

/** Map kernel BotAgentError codes to protocol status codes, preserving the code. */
function toProtocolError(error: BotAgentError): ProtocolError {
  const statusCode = error.code === 'agent_not_found' ? 404
    : error.code === 'agent_protected' ? 403
    : error.code === 'agent_disabled' || error.code === 'agent_invalid' ? 409
    : undefined
  return new ProtocolError(
    { code: INVALID_PARAMS.code, message: error.message },
    statusCode === undefined ? undefined : { code: error.code, statusCode },
  )
}

/**
 * Register bot agent methods over the owner IPC transport.
 */
export function registerAgentHandlers(router: RpcRouter, options: AgentRpcHandlerOptions): void {
  const kernel = options.kernel
  const call = async <T,>(context: unknown, method: string, operation: () => T | Promise<T>): Promise<T> => {
    const transport = context && typeof context === 'object' && 'transport' in context
      ? context.transport : undefined
    if (transport !== 'ipc') {
      throw new ProtocolError(
        { code: INVALID_PARAMS.code, message: `${method} is only available over IPC` },
        { code: 'agent_forbidden', statusCode: 403, transport: transport ?? 'unknown' },
      )
    }
    try {
      return await operation()
    } catch (error) {
      if (error instanceof ProtocolError) throw error
      if (error instanceof BotAgentError) throw toProtocolError(error)
      throw new ProtocolError({
        code: INVALID_PARAMS.code,
        message: error instanceof Error ? error.message : 'Agent request rejected',
      })
    }
  }

  router.register('agent.list', (_params, _message, context) =>
    call(context, 'agent.list', () => ({ bots: kernel.list() })))
  router.register('agent.permissions.list', (_params, _message, context) =>
    call(context, 'agent.permissions.list', () => ({ bots: kernel.listPermissions() })))
  router.register('agent.permissions.update', (params, _message, context) =>
    call(context, 'agent.permissions.update', async () => ({ permissions: await kernel.updatePermission(params) })))
  router.register('agent.get', (params, _message, context) =>
    call(context, 'agent.get', () => kernel.get(params.id)))
  router.register('agent.create', (params, _message, context) =>
    call(context, 'agent.create', async () => ({
      bot: await kernel.create({
        ...(params.id === undefined ? {} : { id: params.id }),
        name: params.name,
        ...(params.icon === undefined ? {} : { icon: params.icon }),
        ...(params.avatar === undefined ? {} : { avatar: params.avatar }),
        ...(params.location === undefined ? {} : { location: params.location }),
      }),
    })))
  router.register('agent.update', (params, _message, context) =>
    call(context, 'agent.update', async () => ({
      bot: await kernel.update(params),
    })))
  router.register('agent.delete', (params, _message, context) =>
    call(context, 'agent.delete', () => kernel.delete(params.id)))
  router.register('agent.memory.list', (params, _message, context) =>
    call(context, 'agent.memory.list', async () => ({ files: await kernel.memory(params.id) })))
  router.register('agent.wake', (params, _message, context) =>
    call(context, 'agent.wake', () => kernel.wake(params.id, params.text, params.origin, params.mentions)))
  router.register('agent.group.events', (params, _message, context) =>
    call(context, 'agent.group.events', () => kernel.groupEvents({
      ...(params.afterSeq === undefined ? {} : { afterSeq: params.afterSeq }),
      ...(params.beforeSeq === undefined ? {} : { beforeSeq: params.beforeSeq }),
      ...(params.latest === undefined ? {} : { latest: params.latest }),
      ...(params.limit === undefined ? {} : { limit: params.limit }),
    })))
  router.register('agent.group.send', (params, _message, context) =>
    call(context, 'agent.group.send', () => kernel.groupSend(params.text, params.origin)))
  router.register('agent.events', (params, _message, context) =>
    call(context, 'agent.events', () => kernel.events(params.id, params.afterSeq, params.limit)))
  router.register('agent.searchMessages', (params, _message, context) =>
    call(context, 'agent.searchMessages', () => kernel.searchMessages(params.id, params.query, params.limit)))
}
