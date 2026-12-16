import type { WrenyardConfigData } from './data.mts'
import { WrenyardConfigManager } from './manager.mts'
import type { WrenyardServiceConfig } from './types.mts'
import { normalizeWorktreeRootConfig, type WorktreeRootConfig } from './worktree-roots.mts'

export {
  resolveWrenyardConfigPath,
  resolveDefaultWrenyardConfigPath,
  resolveWrenyardConfigRoot,
} from '@wrenyard/paths'

export interface LoadWrenyardServiceConfigOptions {
  env?: NodeJS.ProcessEnv
  configPath?: string
  warn?: (message: string) => void
}

export function loadWrenyardServiceConfig(
  configPath?: string,
  options: LoadWrenyardServiceConfigOptions = {},
): WrenyardServiceConfig {
  const manager = new WrenyardConfigManager(options.env ? { env: options.env } : undefined)
  return manager.loadServiceConfig(configPath ?? options.configPath, options.warn).config
}

export function loadWrenyardConfigData(
  configPath?: string,
  options?: LoadWrenyardServiceConfigOptions,
): WrenyardConfigData {
  const manager = new WrenyardConfigManager(options?.env ? { env: options.env } : undefined)
  return manager.loadData(configPath).data
}

export function loadWrenyardUserConfigData(
  configPath?: string,
  options?: LoadWrenyardServiceConfigOptions,
): WrenyardConfigData {
  const manager = new WrenyardConfigManager(options?.env ? { env: options.env } : undefined)
  return manager.loadUserData(configPath).data
}

/**
 * The managed worktree roots of the config file at `configPath`, or at the
 * current Wrenyard config location. Managed worktree operations read it for
 * every path they resolve, so an edited config applies without a restart.
 */
export function loadWorktreeRootConfig(configPath?: string): WorktreeRootConfig {
  const { router } = loadWrenyardUserConfigData(configPath)
  return normalizeWorktreeRootConfig(router)
}
