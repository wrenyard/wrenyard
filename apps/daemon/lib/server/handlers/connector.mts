import { INVALID_PARAMS, ProtocolError } from '@wrenyard/protocol/common'
import type { ConnectorManager } from '../../daemon/services/bot-agents/connectors/manager.mts'
import { ConnectorSettingsError } from '../../daemon/services/bot-agents/connectors/settings.mts'
import type { RpcRouter } from '../rpc-router.mts'

export interface ConnectorRpcHandlerOptions {
  connectors: ConnectorManager
}

/** A refused change keeps its reason; the config loader already scrubbed it of credentials. */
function toProtocolError(error: ConnectorSettingsError): ProtocolError {
  return new ProtocolError(
    { code: INVALID_PARAMS.code, message: error.message },
    { code: error.code, ...(error.code === 'connector_not_found' ? { statusCode: 404 } : {}) },
  )
}

/**
 * Register the external connector settings methods over the owner IPC
 * transport. They manage the device-local `connectors.json` and are not Bot
 * tools; no result carries a credential value.
 */
export function registerConnectorHandlers(router: RpcRouter, options: ConnectorRpcHandlerOptions): void {
  const connectors = options.connectors
  const call = async <T,>(context: unknown, method: string, operation: () => T | Promise<T>): Promise<T> => {
    const transport = context && typeof context === 'object' && 'transport' in context
      ? context.transport : undefined
    if (transport !== 'ipc') {
      throw new ProtocolError(
        { code: INVALID_PARAMS.code, message: `${method} is only available over IPC` },
        { code: 'connector_forbidden', statusCode: 403, transport: transport ?? 'unknown' },
      )
    }
    try {
      return await operation()
    } catch (error) {
      if (error instanceof ProtocolError) throw error
      if (error instanceof ConnectorSettingsError) throw toProtocolError(error)
      throw new ProtocolError({
        code: INVALID_PARAMS.code,
        message: error instanceof Error ? error.message : 'Connector request rejected',
      })
    }
  }

  router.register('connector.list', (_params, _message, context) =>
    call(context, 'connector.list', () => ({ connectors: connectors.list() })))
  router.register('connector.save', (params, _message, context) =>
    call(context, 'connector.save', async () => ({ connector: await connectors.save(params) })))
  router.register('connector.setEnabled', (params, _message, context) =>
    call(context, 'connector.setEnabled', async () => ({ connector: await connectors.setEnabled(params) })))
  router.register('connector.delete', (params, _message, context) =>
    call(context, 'connector.delete', async () => {
      await connectors.remove(params.id)
      return { deleted: true as const }
    }))
}
