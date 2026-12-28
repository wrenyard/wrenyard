import {
  LEGACY_BOT_SLOTS,
  MODEL_CONFIG_SLOTS,
  isDefaultModelId,
  parseModelId,
  slotAllowsAcp,
  slotAllowsClient,
  type ModelSettingsSetParams,
  type ModelSettingsSnapshot,
  type ModelSlotInput,
} from '@wrenyard/protocol'
import { findModelSlot } from './endpoint.mts'
import { WrenyardConfigManager } from './manager.mts'
import { legacyBotSlot, normalizeWrenyardModelsConfig } from './normalize.mts'

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export type ModelSlotSnapshot = Pick<ModelSettingsSnapshot, 'slots' | 'effective'>

function normalizeStoredSlotView(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(record)) {
    if (key === 'fallback') continue
    if (key === 'model' && typeof field === 'string') {
      const parsed = parseModelId(field)
      out.model = parsed ? parsed.id : field
      continue
    }
    if (key === 'fallbacks' && Array.isArray(field)) {
      out.fallbacks = field.map(item => {
        if (typeof item !== 'string') return item
        const parsed = parseModelId(item)
        return parsed ? parsed.id : item
      })
      continue
    }
    out[key] = field
  }
  return out
}

function snapshot(raw: Record<string, unknown>): ModelSlotSnapshot {
  const slots: ModelSettingsSnapshot['slots'] = {}
  for (const key of [...MODEL_CONFIG_SLOTS, ...LEGACY_BOT_SLOTS]) {
    if (!Object.hasOwn(raw, key)) continue
    slots[key] = normalizeStoredSlotView(raw[key])
  }
  const config = { models: normalizeWrenyardModelsConfig(raw) }
  const effective: ModelSettingsSnapshot['effective'] = {}
  for (const role of MODEL_CONFIG_SLOTS) {
    const slot = findModelSlot(config, role)
    if (slot) effective[role] = slot
  }
  return { slots, effective }
}

function normalizeFallbacksForWrite(fallbacks: readonly unknown[]): string[] {
  const out: string[] = []
  for (const item of fallbacks) {
    if (typeof item !== 'string') continue
    const parsed = parseModelId(item)
    if (!parsed || isDefaultModelId(parsed.id) || out.includes(parsed.id)) continue
    out.push(parsed.id)
  }
  return out
}

/**
 * `fallbacks` is the one known field an omitted value does not clear: the settings page saves every slot from
 * its model picker alone, so a request without the chain keeps the stored one. An explicit list (even empty) replaces it.
 */
function replaceSlot(slot: (typeof MODEL_CONFIG_SLOTS)[number], previous: unknown, next: ModelSlotInput | undefined): Record<string, unknown> {
  const { model: _model, reasoningEffort: _effort, vision: _vision, fallback: _fallback, fallbacks: stored, ...unknownFields } = object(previous)
  const normalizedStored = Array.isArray(stored) ? normalizeFallbacksForWrite(stored) : undefined
  const keepFallbacks = next !== undefined && next.fallbacks === undefined && normalizedStored !== undefined && slotAllowsAcp(slot)
  if (next === undefined) return { ...unknownFields }
  const parsed = parseModelId(next.model)
  const normalizedNext: ModelSlotInput = {
    ...next,
    model: parsed ? parsed.id : next.model.trim(),
    ...(next.fallbacks !== undefined ? { fallbacks: normalizeFallbacksForWrite(next.fallbacks) } : {}),
  }
  return { ...unknownFields, ...(keepFallbacks && { fallbacks: normalizedStored }), ...normalizedNext }
}

/**
 * The per-role guard in front of the RPC schema:
 * - Every slot rejects malformed ids and ambiguous `<client>:default` (including legacy `default`, `pi-default`, `acp:<client>/default`).
 * - Only Worker and Reviewer accept non-Pi client models or a fallback chain.
 * - Inheriting a non-Pi model through `default`, `planner`, or `bots` would hand it to a role without an ACP driver.
 */
export function assertModelSlotAllowed(slot: keyof ModelSettingsSetParams['models'], choice: ModelSlotInput | undefined): void {
  if (!choice) return
  const parsed = parseModelId(choice.model)
  if (!parsed) {
    throw Object.assign(new Error(`models.${slot}.model must be a valid model id`), { code: 'invalid_model_slot' })
  }
  if (isDefaultModelId(parsed.id)) {
    throw Object.assign(new Error(`models.${slot} cannot use ambiguous default model id "${choice.model}"`), { code: 'invalid_model_slot' })
  }
  const acpCapable = slotAllowsAcp(slot as (typeof MODEL_CONFIG_SLOTS)[number])
  if (!slotAllowsClient(slot as (typeof MODEL_CONFIG_SLOTS)[number], parsed.client) || (!acpCapable && choice.fallbacks !== undefined)) {
    throw Object.assign(new Error(`models.${slot} accepts Pi models only`), { code: 'invalid_model_slot' })
  }
  if (choice.fallbacks !== undefined) {
    if (!Array.isArray(choice.fallbacks)) {
      throw Object.assign(new Error(`models.${slot}.fallbacks must be a list of model ids`), { code: 'invalid_model_slot' })
    }
    for (const entry of choice.fallbacks) {
      const parsedFallback = typeof entry === 'string' ? parseModelId(entry) : undefined
      if (!parsedFallback || isDefaultModelId(parsedFallback.id)) {
        throw Object.assign(new Error(`models.${slot}.fallbacks must be a list of explicit non-default model ids`), { code: 'invalid_model_slot' })
      }
    }
  }
}

/** The Bot model the retired keys still apply to, merged into the Bot slot. Unknown fields of that key are kept. */
function mergedLegacyBotSlot(previous: Record<string, unknown>): Record<string, unknown> | undefined {
  const legacy = legacyBotSlot(previous)
  return legacy ? replaceSlot('bots', previous[legacy.role], legacy.slot) : undefined
}

export async function readModelSettings(configPath: string): Promise<ModelSlotSnapshot> {
  const { data } = await new WrenyardConfigManager().loadUserDataAsync(configPath)
  return snapshot(object(data.models))
}

/**
 * Replace the five slots while retaining unrecognized configuration in the same atomic write.
 * Historical unprefixed Pi IDs and legacy `acp:<client>/<model>` IDs are normalized to canonical
 * `client:<provider/model>[:thinking-level]` before persisting.
 * The retired `channelBot` / `ticketBot` keys are removed: a request without the Bot slot first keeps
 * their merged model as the Bot slot, so the effective Bot model is the same before and after.
 */
export async function writeModelSettings(configPath: string, { models }: ModelSettingsSetParams): Promise<ModelSlotSnapshot> {
  for (const slot of MODEL_CONFIG_SLOTS) assertModelSlotAllowed(slot, models[slot])
  let saved: Record<string, unknown> = {}
  await new WrenyardConfigManager().updateUserDataAsync(configPath, data => {
    const previous = object(data.models)
    saved = { ...previous }
    for (const slot of MODEL_CONFIG_SLOTS) {
      const updated = replaceSlot(slot, previous[slot], models[slot])
      if (Object.keys(updated).length) saved[slot] = updated
      else delete saved[slot]
    }
    const merged = !Object.hasOwn(models, 'bots') && !saved.bots ? mergedLegacyBotSlot(previous) : undefined
    if (merged) saved.bots = merged
    for (const slot of LEGACY_BOT_SLOTS) delete saved[slot]
    data.models = saved
  })
  return snapshot(saved)
}
