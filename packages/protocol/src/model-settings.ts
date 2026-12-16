import type { ReasoningEffort } from '@wrenyard/models'
import type { RpcMethod } from './common/methods.ts'

export const MODEL_ROLE_SLOTS = ['worker', 'reviewer', 'planner', 'bots'] as const
export type ModelRoleSlot = (typeof MODEL_ROLE_SLOTS)[number]
export const MODEL_CONFIG_SLOTS = ['default', ...MODEL_ROLE_SLOTS] as const
export type ModelConfigSlot = (typeof MODEL_CONFIG_SLOTS)[number]
/** Retired per-surface Bot slots, in the order they apply to every Bot while `bots` is not configured. */
export const LEGACY_BOT_SLOTS = ['channelBot', 'ticketBot'] as const
export type LegacyBotSlot = (typeof LEGACY_BOT_SLOTS)[number]

export interface ModelChoiceConfig {
  model: string
  reasoningEffort?: ReasoningEffort
  vision?: boolean
}

export type ModelSlotInput = ModelChoiceConfig

export interface EffectiveModelChoice {
  model: string
  reasoningEffort: ReasoningEffort
  vision?: boolean
}

export interface EffectiveModelSlot {
  source: ModelConfigSlot
  primary: EffectiveModelChoice
}

export interface AvailableModelOption {
  id: string
  displayName: string
}

export interface ModelSettingsSnapshot {
  /** Saved slots without obsolete fallback data, including a retired `channelBot` / `ticketBot` key while it still exists. */
  slots: Partial<Record<ModelConfigSlot | LegacyBotSlot, unknown>>
  /** Effective choices for the five slots. */
  effective: Partial<Record<ModelConfigSlot, EffectiveModelSlot>>
  /** Available models discovered from the configured endpoint, or empty when unreachable. */
  availableModels: AvailableModelOption[]
}

export interface ModelSettingsSetParams {
  /** Only the five slots are written. A retired Bot key in the request is ignored. */
  models: Partial<Record<ModelConfigSlot, ModelSlotInput>> & Record<string, unknown>
}

export interface ModelSettingsMethods {
  'config.models.get': RpcMethod<Record<string, never>, ModelSettingsSnapshot>
  'config.models.set': RpcMethod<ModelSettingsSetParams, ModelSettingsSnapshot>
}
