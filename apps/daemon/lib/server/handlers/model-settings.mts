import type { AvailableModelOption, ModelEndpointInput, ModelEndpointSummary } from '@wrenyard/protocol'
import { INVALID_PARAMS, ProtocolError } from '@wrenyard/protocol/common'
import { effectiveEndpoint } from '../../config/endpoint.mts'
import { WrenyardConfigManager } from '../../config/manager.mts'
import { normalizeWrenyardEndpointConfig, parseModelEndpointUrl } from '../../config/normalize.mts'
import { readModelSettings, writeModelSettings } from '../../config/model-settings.mts'
import { fetchEndpointModels, type EndpointConfig, type EndpointFetch } from '../../daemon/services/endpoint-models.mts'
import type { RpcRouter } from '../rpc-router.mts'
import { mapServiceError } from './project.mts'

export interface ModelSettingsHandlerOptions {
  refresh?: () => Promise<void>
  fetch?: EndpointFetch
}

function requireEndpointAccess(context: unknown) {
  if ((context as { transport?: string } | undefined)?.transport !== 'ipc') {
    throw new ProtocolError(INVALID_PARAMS, { code: 'endpoint_forbidden', statusCode: 403 })
  }
}

function summary(endpoint?: EndpointConfig): ModelEndpointSummary {
  return { url: endpoint?.url ?? '', tokenConfigured: !!endpoint?.token }
}

function resolveInput(input: ModelEndpointInput, saved: unknown): EndpointConfig {
  const base = parseModelEndpointUrl(input.url)
  if (!base) throw new ProtocolError(INVALID_PARAMS, { code: 'invalid_endpoint_url' })
  const current = normalizeWrenyardEndpointConfig(saved)
  const token = input.token ?? (current?.url === base.url ? current.token : '')
  if (!token && !base.loopback) throw new ProtocolError(INVALID_PARAMS, { code: 'endpoint_token_required' })
  return { url: base.url, token }
}

async function listAvailableModels(endpoint: EndpointConfig, fetch?: EndpointFetch): Promise<AvailableModelOption[]> {
  if (!fetch) return []
  const models = await fetchEndpointModels(endpoint, fetch)
  const seen = new Set<string>()
  const available: AvailableModelOption[] = []
  for (const { id, displayName } of models) {
    if (seen.has(id) || id.includes(endpoint.token) || displayName.includes(endpoint.token)) continue
    seen.add(id)
    available.push({ id, displayName })
  }
  return available
}

export function registerModelSettingsHandlers(
  router: RpcRouter,
  configPath: string,
  options?: (() => Promise<void>) | ModelSettingsHandlerOptions,
): void {
  const { refresh, fetch } = typeof options === 'function' ? { refresh: options, fetch: undefined } : (options ?? {})

  const manager = new WrenyardConfigManager()
  router.register('config.models.endpoint.get', async (_params, _message, context) => {
    requireEndpointAccess(context)
    const { data } = await manager.loadUserDataAsync(configPath)
    return summary(normalizeWrenyardEndpointConfig(data.endpoint))
  })
  router.register('config.models.endpoint.test', async (params, _message, context) => {
    requireEndpointAccess(context)
    const { data } = await manager.loadUserDataAsync(configPath)
    const endpoint = resolveInput(params, data.endpoint)
    try {
      return await listAvailableModels(effectiveEndpoint({ endpoint }), fetch ?? globalThis.fetch)
    } catch {
      // Network errors and invalid response bodies may contain the credential.
      throw new ProtocolError(INVALID_PARAMS, { code: 'endpoint_test_failed' })
    }
  })
  router.register('config.models.endpoint.set', async (params, _message, context) => {
    requireEndpointAccess(context)
    try {
      let saved: EndpointConfig | undefined
      await manager.updateUserDataAsync(configPath, data => {
        saved = resolveInput(params, data.endpoint)
        data.endpoint = { ...data.endpoint, ...saved }
      })
      await refresh?.()
      return summary(saved)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'durability_failed') void refresh?.()
      throw mapServiceError(error, 'config.models.endpoint', 'config_error')
    }
  })

  router.register('config.models.get', async () => {
    const { snapshot, endpoint } = await readModelSettings(configPath)
    return { ...snapshot, availableModels: await listAvailableModels(endpoint, fetch).catch(() => []) }
  })
  router.register('config.models.set', async params => {
    try {
      const { snapshot, endpoint } = await writeModelSettings(configPath, params)
      await refresh?.()
      return { ...snapshot, availableModels: await listAvailableModels(endpoint, fetch).catch(() => []) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'durability_failed') void refresh?.()
      throw mapServiceError(error, 'config.models', 'config_error')
    }
  })
}
