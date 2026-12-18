import { LEGACY_BOT_SLOTS, MODEL_CONFIG_SLOTS, type ModelSettingsSetParams, type ModelSettingsSnapshot, type ModelSlotInput } from '@wrenyard/protocol'
import { effectiveEndpoint, findModelSlot } from './endpoint.mts'
import { WrenyardConfigManager } from './manager.mts'
import { legacyBotSlot, normalizeWrenyardEndpointConfig, normalizeWrenyardModelsConfig } from './normalize.mts'
import type { WrenyardEndpointConfig } from './types.mts'

export interface ModelSettingsDocument {
  snapshot: ModelSettingsSnapshot
  endpoint: WrenyardEndpointConfig
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function snapshot(raw: Record<string, unknown>): ModelSettingsSnapshot {
  const slots: ModelSettingsSnapshot['slots'] = {}
  for (const key of [...MODEL_CONFIG_SLOTS, ...LEGACY_BOT_SLOTS]) {
    if (!Object.hasOwn(raw, key)) continue
    const value = raw[key]
    if (Object.hasOwn(object(value), 'fallback')) {
      const { fallback: _fallback, ...slot } = object(value)
      slots[key] = slot
    } else slots[key] = value
  }
  const config = { models: normalizeWrenyardModelsConfig(raw) }
  const effective: ModelSettingsSnapshot['effective'] = {}
  for (const role of MODEL_CONFIG_SLOTS) {
    const slot = findModelSlot(config, role)
    if (slot) effective[role] = slot
  }
  return { slots, effective, availableModels: [] }
}

function replaceSlot(previous: unknown, next: ModelSlotInput | undefined): Record<string, unknown> {
  const { model: _model, reasoningEffort: _effort, vision: _vision, fallback: _fallback, ...unknownFields } = object(previous)
  return { ...unknownFields, ...next }
}

/** The Bot model the retired keys still apply to, merged into the Bot slot. Unknown fields of that key are kept. */
function mergedLegacyBotSlot(previous: Record<string, unknown>): Record<string, unknown> | undefined {
  const legacy = legacyBotSlot(previous)
  return legacy ? replaceSlot(previous[legacy.role], legacy.slot) : undefined
}

function document(models: Record<string, unknown>, rawEndpoint: unknown): ModelSettingsDocument {
  const endpoint = normalizeWrenyardEndpointConfig(rawEndpoint)
  return { snapshot: { ...snapshot(models), endpointConfigured: endpoint !== undefined }, endpoint: effectiveEndpoint({ endpoint }) }
}

export async function readModelSettings(configPath: string): Promise<ModelSettingsDocument> {
  const { data } = await new WrenyardConfigManager().loadUserDataAsync(configPath)
  return document(object(data.models), data.endpoint)
}

/**
 * Replace the five slots while retaining unrecognized configuration in the same atomic write.
 * The retired `channelBot` / `ticketBot` keys are removed: a request without the Bot slot first keeps
 * their merged model as the Bot slot, so the effective Bot model is the same before and after.
 */
export async function writeModelSettings(configPath: string, { models }: ModelSettingsSetParams): Promise<ModelSettingsDocument> {
  let saved: Record<string, unknown> = {}
  let endpoint: unknown
  await new WrenyardConfigManager().updateUserDataAsync(configPath, data => {
    const previous = object(data.models)
    saved = { ...previous }
    for (const slot of MODEL_CONFIG_SLOTS) {
      const updated = replaceSlot(previous[slot], models[slot])
      if (Object.keys(updated).length) saved[slot] = updated
      else delete saved[slot]
    }
    const merged = !Object.hasOwn(models, 'bots') && !saved.bots ? mergedLegacyBotSlot(previous) : undefined
    if (merged) saved.bots = merged
    for (const slot of LEGACY_BOT_SLOTS) delete saved[slot]
    data.models = saved
    endpoint = data.endpoint
  })
  return document(saved, endpoint)
}
