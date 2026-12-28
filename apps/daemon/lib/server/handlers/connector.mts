import { INVALID_PARAMS, ProtocolError } from '@wrenyard/protocol/common'
import type { BotAlertsConfig } from '../../config/types.mts'
import { WrenyardConfigManager } from '../../config/manager.mts'
import { BarkDeliveryError, parseBarkUrl, testBark, type BarkLog } from '../../daemon/services/bark.mts'
import type { ConnectorManager } from '../../daemon/services/bot-agents/connectors/manager.mts'
import { ConnectorSettingsError } from '../../daemon/services/bot-agents/connectors/settings.mts'
import type { RpcRouter } from '../rpc-router.mts'

export interface ConnectorRpcHandlerOptions {
  connectors: ConnectorManager
  configPath: string
  refreshConfig?: () => Promise<void>
  log?: BarkLog
}

function alertSettings(alerts: BotAlertsConfig = {}) {
  return {
    app: alerts.app !== false,
    connectors: alerts.connectors ?? {},
    barkConfigured: !!alerts.bark?.url,
    barkEnabled: !!alerts.bark?.url && alerts.bark.enabled,
  }
}

function barkAddress(value: string | undefined): string {
  parseBarkUrl(value)
  return value!.trim()
}

/** A refused change keeps its reason; the config loader already scrubbed it of credentials. */
function toProtocolError(error: ConnectorSettingsError): ProtocolError {
  return new ProtocolError(
    { code: INVALID_PARAMS.code, message: error.message },
    { code: error.code, ...(error.code === 'connector_not_found' ? { statusCode: 404 } : {}) },
  )
}

function signalOf(context: unknown): AbortSignal | undefined {
  return context && typeof context === 'object' && 'signal' in context && context.signal instanceof AbortSignal
    ? context.signal : undefined
}

/**
 * Register the external connector and alert settings over the owner IPC
 * transport. They are not Bot tools and never return credentials.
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
      if (error instanceof BarkDeliveryError) {
        throw new ProtocolError(
          { code: INVALID_PARAMS.code, message: error.message },
          { code: error.code, ...(error.status !== undefined ? { status: error.status } : {}) },
        )
      }
      throw new ProtocolError({
        code: INVALID_PARAMS.code,
        message: error instanceof Error ? error.message : 'Connector request rejected',
      })
    }
  }

  const config = new WrenyardConfigManager()
  const readAlerts = async () => (await config.loadServiceConfigAsync(options.configPath)).config.botAlerts
  router.register('agent.alerts.get', (_params, _message, context) =>
    call(context, 'agent.alerts.get', async () => alertSettings(await readAlerts())))
  router.register('agent.alerts.set', (params, _message, context) =>
    call(context, 'agent.alerts.set', async () => {
      await config.updateUserDataAsync(options.configPath, data => {
        const alerts = data.botAlerts ??= {}
        if ('app' in params) {
          alerts.app = params.app
        } else if ('connectorId' in params) {
          if (!connectors.list().some(entry => entry.id === params.connectorId)) throw new Error('Unknown connector')
          alerts.connectors = { ...alerts.connectors, [params.connectorId]: params.enabled }
        } else if ('barkUrl' in params) {
          const url = params.barkUrl === '' ? '' : barkAddress(params.barkUrl)
          alerts.bark = {
            minSeverity: alerts.bark?.minSeverity === 'info' || alerts.bark?.minSeverity === 'critical'
              ? alerts.bark.minSeverity
              : 'warning',
            ...alerts.bark,
            url,
            enabled: !!url,
          }
        } else {
          if (!alerts.bark?.url) throw new Error('未配置 Bark 推送地址，无法开启推送')
          if (params.barkEnabled) barkAddress(alerts.bark.url)
          alerts.bark.enabled = params.barkEnabled
        }
      })
      await options.refreshConfig?.()
      return alertSettings(await readAlerts())
    }))
  router.register('agent.alerts.testBark', (params, _message, context) =>
    call(context, 'agent.alerts.testBark', async () => {
      const rawUrl = params.url ?? (await readAlerts())?.bark?.url
      if (!rawUrl?.trim()) throw new Error('未配置 Bark 推送地址，请先填写或保存推送地址')
      const url = barkAddress(rawUrl)
      await testBark(url, { log: options.log })
      return { sent: true as const }
    }))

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
  router.register('connector.test', (params, _message, context) =>
    call(context, 'connector.test', () => connectors.test(params, signalOf(context))))
}
