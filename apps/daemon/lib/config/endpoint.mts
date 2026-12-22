import { DEFAULT_ENDPOINT_TOKEN, DEFAULT_ENDPOINT_URL, ROLE_DEFAULT_REASONING_EFFORT, type ReasoningEffort } from '@wrenyard/models'
import { LEGACY_BOT_SLOTS, type EffectiveModelSlot, type ModelConfigSlot } from '@wrenyard/protocol'
import { INTERNAL_ERROR, ProtocolError } from '@wrenyard/protocol/common'
import type { WrenyardEndpointConfig, WrenyardServiceConfig, ModelChoice } from './types.mts'

export { MODEL_ROLE_SLOTS, type ModelRoleSlot } from '@wrenyard/protocol'

type ModelConfig = Pick<WrenyardServiceConfig, 'models'>

export function effectiveEndpoint(config: Pick<WrenyardServiceConfig, 'endpoint'>): WrenyardEndpointConfig {
  // Pi requires a nonempty key even for a loopback server without authentication.
  return { url: config.endpoint?.url ?? DEFAULT_ENDPOINT_URL, token: config.endpoint?.token || DEFAULT_ENDPOINT_TOKEN }
}

/** The slots a role without its own model runs on, most specific first. Only the reviewer still shares the Bot slot. */
const INHERITED_SLOTS: Record<ModelConfigSlot, readonly ModelConfigSlot[]> = {
  default: [], worker: ['default'], reviewer: ['bots', 'default'], planner: ['default'], bots: ['default'],
}
/** The keys that configure each role, including the retired Bot keys the daemon merges on read. */
const CONFIGURABLE_SLOTS: Record<ModelConfigSlot, readonly string[]> = {
  default: ['default'], worker: ['worker', 'default'], reviewer: ['reviewer', 'bots', 'default'],
  planner: ['planner', 'default'], bots: ['bots', ...LEGACY_BOT_SLOTS, 'default'],
}

export function findModelSlot({ models }: ModelConfig, role: ModelConfigSlot): EffectiveModelSlot | undefined {
  const source = [role, ...INHERITED_SLOTS[role]].find(slot => models?.[slot]) ?? 'default'
  const slot = models?.[source]
  if (!slot) return undefined
  return { source, primary: { ...slot, reasoningEffort: source === role ? slot.reasoningEffort ?? ROLE_DEFAULT_REASONING_EFFORT[role] : ROLE_DEFAULT_REASONING_EFFORT[role] } }
}

export class MissingModelConfigurationError extends ProtocolError {
  constructor(role: ModelConfigSlot) {
    const others = CONFIGURABLE_SLOTS[role].slice(0, -1).map(slot => `models.${slot}`)
    const last = `models.${CONFIGURABLE_SLOTS[role].at(-1)}`
    const keys = others.length ? `${others.join(', ')}${others.length > 1 ? ',' : ''} or ${last}` : last
    super({ ...INTERNAL_ERROR, message: `Missing model configuration for ${role}. Configure ${keys}.` }, { code: 'model_not_configured' })
  }
}

export function resolveModelSlot(config: ModelConfig, role: ModelConfigSlot): EffectiveModelSlot {
  const selected = findModelSlot(config, role)
  if (!selected) throw new MissingModelConfigurationError(role)
  return selected
}

export function resolveRoleModel(config: ModelConfig, role: ModelConfigSlot): ModelChoice {
  return resolveModelSlot(config, role).primary
}

export interface RoleLaunchOverrides {
  readonly model?: string
  readonly reasoningEffort?: ReasoningEffort
}

/** The model one launch runs on: the role's effective choice, or the explicit model pinned to it. */
export function resolveRoleLaunchModel(config: ModelConfig, role: ModelConfigSlot, overrides: RoleLaunchOverrides = {}): ModelChoice {
  const explicitModel = overrides.model?.trim()
  if (explicitModel) {
    const configured = findModelSlot(config, role)?.primary
    const reasoningEffort = overrides.reasoningEffort ?? configured?.reasoningEffort ?? ROLE_DEFAULT_REASONING_EFFORT[role]
    const vision = explicitModel === configured?.model ? configured.vision : undefined
    return { model: explicitModel, reasoningEffort, ...(vision === undefined ? {} : { vision }) }
  }
  const { primary } = resolveModelSlot(config, role)
  return { ...primary, reasoningEffort: overrides.reasoningEffort ?? primary.reasoningEffort }
}
