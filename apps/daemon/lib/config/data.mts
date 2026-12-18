import type { LegacyBotSlot, ModelConfigSlot } from '@wrenyard/protocol'
import type { NodeRegistryConfig, WebConfig, WrenyardServiceConfig, WorkspaceSyncConfig } from './types.mts'

export type ConfigRecord = Record<string, unknown>

export type ServiceConfigData = ConfigRecord & {
  enabled?: boolean
  ipc?: { path?: string }
}

export type WorkspaceConfigData = ConfigRecord & {
  root?: string
}

export type EndpointConfigData = ConfigRecord & {
  /** Complete Chat Base URL. */
  url?: string
  /** Bearer credential for that endpoint. */
  token?: string
}

/** The raw `models` block. A retired `channelBot` / `ticketBot` key stays in the file until the model settings are saved. */
export type ModelsConfigData = ConfigRecord & Partial<Record<ModelConfigSlot | LegacyBotSlot, unknown>>

/** Raw JSON document. Updates preserve keys outside the runtime configuration. */
export type WrenyardConfigData = ConfigRecord & {
  web?: WebConfig
  update?: WrenyardServiceConfig['update']
  service?: ServiceConfigData
  endpoint?: EndpointConfigData
  envName?: string
  models?: ModelsConfigData
  bots?: { turnTimeoutMs?: number }
  botAlerts?: WrenyardServiceConfig['botAlerts']
  workspace?: WorkspaceConfigData
  workspaceSync?: WorkspaceSyncConfig
  nodes?: NodeRegistryConfig
}

export function createDefaultWrenyardConfigData(
  options?: { env?: NodeJS.ProcessEnv },
): WrenyardConfigData {
  const env = options?.env ?? process.env
  return {
    service: {
      enabled: true,
    },
    workspace: {
      root: env.WRENYARD_WORKSPACE,
    },
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mergeConfigValue(defaultValue: unknown, overlayValue: unknown): unknown {
  if (overlayValue === undefined) return defaultValue
  if (isObject(defaultValue) && isObject(overlayValue)) {
    return Object.fromEntries(Object.entries({ ...defaultValue, ...overlayValue }).flatMap(([key]) => {
      const fallback = Object.hasOwn(defaultValue, key) ? defaultValue[key] : undefined
      const overlay = Object.hasOwn(overlayValue, key) ? overlayValue[key] : undefined
      const value = mergeConfigValue(fallback, overlay)
      return value === undefined ? [] : [[key, value]]
    }))
  }
  return overlayValue
}

export function mergeWrenyardConfigData(
  defaults: WrenyardConfigData,
  overlay: WrenyardConfigData,
): WrenyardConfigData {
  const result = mergeConfigValue(defaults, overlay) as WrenyardConfigData
  return result
}
