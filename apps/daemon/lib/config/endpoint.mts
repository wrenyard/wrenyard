import { ROLE_DEFAULT_REASONING_EFFORT, type ReasoningEffort } from '@wrenyard/models'
import { isAcpModel, MODEL_ROLE_SLOTS, parseModelId, type EffectiveModelSlot, type ModelConfigSlot, type ModelRoleSlot } from '@wrenyard/protocol'
import type { ModelSlotConfig, WrenyardModelsConfig, WrenyardServiceConfig, ModelChoice } from './types.mts'

export { MODEL_ROLE_SLOTS, type ModelRoleSlot } from '@wrenyard/protocol'

/** Display value for unconfigured roles. Pi chooses the actual model at launch. */
export const PI_DEFAULT_MODEL = 'pi-default'

type ModelConfig = Pick<WrenyardServiceConfig, 'models'>

const INHERITED_SLOTS: Record<ModelConfigSlot, readonly ModelConfigSlot[]> = {
  default: [], worker: ['default'], reviewer: ['bots', 'default'], planner: ['default'], bots: ['default'],
}

export function findModelSlot({ models }: ModelConfig, role: ModelConfigSlot): EffectiveModelSlot | undefined {
  for (const source of [role, ...INHERITED_SLOTS[role]]) {
    const slot = models?.[source]
    if (!slot?.model.trim()) continue
    const parsed = parseModelId(slot.model)
    const effort = source === role ? (slot.reasoningEffort ?? parsed?.thinkingLevel) : undefined
    return { source, primary: { ...slot, reasoningEffort: effort ?? ROLE_DEFAULT_REASONING_EFFORT[role] } }
  }
}

export function resolveRoleModel(config: ModelConfig, role: ModelConfigSlot): ModelChoice {
  return findModelSlot(config, role)?.primary ?? { model: PI_DEFAULT_MODEL, reasoningEffort: ROLE_DEFAULT_REASONING_EFFORT[role] }
}

export interface RoleLaunchOverrides {
  readonly model?: string
  readonly reasoningEffort?: ReasoningEffort
}

/** Preserve slot overrides such as vision only when launching the configured model. */
export function resolveRoleLaunchModel(config: ModelConfig, role: ModelConfigSlot, overrides: RoleLaunchOverrides = {}): ModelChoice {
  const primary = resolveRoleModel(config, role)
  const rawOverride = overrides.model?.trim()
  const model = rawOverride || primary.model
  const parsedOverride = rawOverride ? parseModelId(rawOverride) : undefined
  const reasoningEffort = overrides.reasoningEffort ?? parsedOverride?.thinkingLevel ?? primary.reasoningEffort
  return model === primary.model ? { ...primary, reasoningEffort } : { model, reasoningEffort }
}

/** The slots whose runs may use the ACP driver; every other role stays on Pi. */
export const ACP_LAUNCH_ROLES: readonly ModelRoleSlot[] = ['worker', 'reviewer']

/** Whether a run of this role may dispatch a non-Pi (ACP) client model. */
export function roleAllowsAcp(role: ModelConfigSlot | undefined): boolean {
  return role !== undefined && (ACP_LAUNCH_ROLES as readonly string[]).includes(role)
}

/** The models of a slot's configured fallback chain, Pi or ACP, as the user ordered them. */
function slotFallbacks(config: ModelConfig, role: ModelConfigSlot, source: ModelConfigSlot): string[] {
  const chain = config.models?.[source]?.fallbacks ?? []
  return chain.filter(model => model.trim() && model !== resolveRoleModel(config, role).model)
}

/**
 * The models one launch of a role tries, in order: the primary, then the slot's fallback chain, then the implicit
 * Pi safety net. Only an ACP primary walks a chain: it tries each fallback in turn and always ends with the first Pi
 * model of the inheritance chain (or the Pi default), so a missing client or a quota cannot stop a run. A Pi primary
 * runs on its own, as it always did.
 */
export function resolveRoleLaunchChain(config: ModelConfig, role: ModelConfigSlot, overrides: RoleLaunchOverrides = {}): ModelChoice[] {
  const primary = resolveRoleLaunchModel(config, role, overrides)
  const chain: ModelChoice[] = [primary]
  if (!isAcpModel(primary.model) || !roleAllowsAcp(role)) return chain
  const slot = findModelSlot(config, role)
  const fallbacks = overrides.model?.trim() ? [] : slot ? slotFallbacks(config, role, slot.source) : []
  for (const model of fallbacks) {
    if (chain.some(candidate => candidate.model === model)) continue
    chain.push({ model, reasoningEffort: parseModelId(model)?.thinkingLevel ?? primary.reasoningEffort })
  }
  // The implicit net is the first Pi model the role inherits, the Pi default when it inherits none. A Pi model already
  // in the chain is that net.
  if (chain.some(candidate => !isAcpModel(candidate.model))) return chain
  const net = resolveRoleModel({ models: piOnlyModels(config) }, role)
  chain.push({ model: net.model, reasoningEffort: primary.reasoningEffort })
  return chain
}

/** The config with every ACP model removed, so resolving a role through it yields a Pi model. */
function piOnlyModels(config: ModelConfig): WrenyardModelsConfig {
  const models: WrenyardModelsConfig = {}
  for (const [slot, value] of Object.entries(config.models ?? {}) as [ModelConfigSlot, ModelSlotConfig][]) {
    if (!isAcpModel(value.model)) models[slot] = value
  }
  return models
}
