import type { WrenyardConfigData } from './data.mts'
import { WrenyardConfigManager } from './manager.mts'

export type WrenyardConfigDataUpdater = (data: WrenyardConfigData) => void

export function updateWrenyardConfigData(
  configPath: string | undefined,
  update: WrenyardConfigDataUpdater,
  options?: { env?: NodeJS.ProcessEnv },
): void {
  const manager = new WrenyardConfigManager(options?.env ? { env: options.env } : undefined)
  manager.updateUserData(configPath, update)
}
