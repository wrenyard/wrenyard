import type { AvailableModelOption } from '@wrenyard/protocol'
import { readModelSettings, writeModelSettings } from '../../config/model-settings.mts'
import { fetchEndpointModels, type EndpointConfig, type EndpointFetch } from '../../daemon/services/endpoint-models.mts'
import type { RpcRouter } from '../rpc-router.mts'
import { mapServiceError } from './project.mts'

export interface ModelSettingsHandlerOptions {
  refresh?: () => Promise<void>
  fetch?: EndpointFetch
}

async function listAvailableModels(endpoint: EndpointConfig, fetch?: EndpointFetch): Promise<AvailableModelOption[]> {
  if (!fetch) return []
  try {
    const models = await fetchEndpointModels(endpoint, fetch)
    const seen = new Set<string>()
    const available: AvailableModelOption[] = []
    for (const model of models) {
      if (seen.has(model.id)) continue
      seen.add(model.id)
      available.push({ id: model.id, displayName: model.displayName })
    }
    return available
  } catch {
    return []
  }
}

export function registerModelSettingsHandlers(
  router: RpcRouter,
  configPath: string,
  options?: (() => Promise<void>) | ModelSettingsHandlerOptions,
): void {
  const { refresh, fetch } = typeof options === 'function' ? { refresh: options, fetch: undefined } : (options ?? {})

  router.register('config.models.get', async () => {
    const { snapshot, endpoint } = await readModelSettings(configPath)
    return { ...snapshot, availableModels: await listAvailableModels(endpoint, fetch) }
  })
  router.register('config.models.set', async params => {
    try {
      const { snapshot, endpoint } = await writeModelSettings(configPath, params)
      await refresh?.()
      return { ...snapshot, availableModels: await listAvailableModels(endpoint, fetch) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'durability_failed') void refresh?.()
      throw mapServiceError(error, 'config.models', 'config_error')
    }
  })
}
