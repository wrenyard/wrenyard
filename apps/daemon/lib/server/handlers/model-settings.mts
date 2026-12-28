import {
  PI_CLIENT_ID,
  formatModelDisplayName,
  isAcpModel,
  isSelectableThinkingLevel,
  parseModelId,
  type AvailableModelOption,
  type ModelDisplayCatalog,
  type ModelSettingsSnapshot,
} from '@wrenyard/protocol'
import { readModelSettings, writeModelSettings, type ModelSlotSnapshot } from '../../config/model-settings.mts'
import type { PiModelDirectory } from '../../daemon/services/pi-model-directory.mts'
import type { RpcRouter } from '../rpc-router.mts'
import { mapServiceError } from './project.mts'

export interface ModelSettingsHandlerOptions {
  refresh?: () => Promise<void>
  directory: PiModelDirectory
}

export function registerModelSettingsHandlers(router: RpcRouter, configPath: string, { refresh, directory }: ModelSettingsHandlerOptions): void {
  async function withModels(snapshot: ModelSlotSnapshot, reload = false): Promise<ModelSettingsSnapshot> {
    const { models, status, defaultModel, acpClients, refreshing } = await directory.read(reload)
    const rawOptions: AvailableModelOption[] = models.map(({ publicId, displayName, reasoningEfforts }) => {
      const parsed = parseModelId(publicId)
      const acp = isAcpModel(publicId)
      return {
        id: publicId,
        displayName,
        client: parsed?.client ?? PI_CLIENT_ID,
        source: acp ? 'acp' : 'pi',
        reasoningEfforts: [...new Set((reasoningEfforts ?? []).filter(isSelectableThinkingLevel))],
      }
    })
    const displayCatalog: ModelDisplayCatalog = { availableModels: rawOptions, acpClients }
    const availableModels: AvailableModelOption[] = rawOptions.map(option => ({
      ...option,
      displayName: formatModelDisplayName(option.id, displayCatalog) || option.displayName,
    }))
    return {
      ...snapshot, piReady: status === 'ready', piStatus: status, piDefaultModel: defaultModel, availableModels,
      ...(acpClients && { acpClients }),
      refreshing,
    }
  }

  router.register('config.models.get', async params => withModels(await readModelSettings(configPath), params.refresh))
  router.register('config.models.set', async params => {
    try {
      const snapshot = await writeModelSettings(configPath, params)
      await refresh?.()
      return await withModels(snapshot)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'durability_failed') void refresh?.()
      throw mapServiceError(error, 'config.models', 'config_error')
    }
  })
}
