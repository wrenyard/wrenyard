import type { ReasoningEffort } from '@wrenyard/models'
import type { RpcMethod } from './common/methods.ts'

/** Public selectable thinking levels (excluding the out-of-band `default` sentinel). */
export const SELECTABLE_THINKING_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type SelectableThinkingLevel = (typeof SELECTABLE_THINKING_LEVELS)[number]

/** Whether `value` is a public selectable thinking level (`none | low | medium | high | xhigh | max`). */
export function isSelectableThinkingLevel(value: unknown): value is SelectableThinkingLevel {
  return typeof value === 'string' && (SELECTABLE_THINKING_LEVELS as readonly string[]).includes(value)
}

export const MODEL_ROLE_SLOTS = ['worker', 'reviewer', 'planner', 'bots'] as const
export type ModelRoleSlot = (typeof MODEL_ROLE_SLOTS)[number]
export const MODEL_CONFIG_SLOTS = ['default', ...MODEL_ROLE_SLOTS] as const
export type ModelConfigSlot = (typeof MODEL_CONFIG_SLOTS)[number]
/** Retired per-surface Bot slots, in the order they apply to every Bot while `bots` is not configured. */
export const LEGACY_BOT_SLOTS = ['channelBot', 'ticketBot'] as const
export type LegacyBotSlot = (typeof LEGACY_BOT_SLOTS)[number]

/** Canonical client identifier for the local Pi runtime. */
export const PI_CLIENT_ID = 'pi' as const

/** Valid lowercase client identifier format (`pi`, `agy`, `claude`, `codex`, `opencode`, custom). */
export const MODEL_CLIENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** Role capability matrix: Worker and Reviewer accept any client; default, planner and bots accept Pi only. */
export type ModelSlotClientCapability = 'all' | 'pi-only'
export const MODEL_SLOT_CLIENT_CAPABILITY: Readonly<Record<ModelConfigSlot, ModelSlotClientCapability>> = {
  default: 'pi-only',
  worker: 'all',
  reviewer: 'all',
  planner: 'pi-only',
  bots: 'pi-only',
}

/** The slots that may select non-Pi (ACP) client models and a cross-engine fallback chain. */
export const ACP_MODEL_SLOTS = ['worker', 'reviewer'] as const
export type AcpModelSlot = (typeof ACP_MODEL_SLOTS)[number]

/** Parsed representation of a canonical `client:<provider/model>[:thinking-level]` model identifier. */
export interface ParsedModelId {
  /** Normalized lowercase client id (`pi` or an ACP client id). */
  readonly client: string
  /** Client-internal model id without client prefix or thinking suffix. */
  readonly model: string
  /** First path segment of `model` when qualified (`provider/model`), absent for bare model ids. */
  readonly provider?: string
  /** Last path segment of `model` (bare model name). */
  readonly modelName: string
  /** Optional normalized thinking level from the `:thinking-level` suffix. */
  readonly thinkingLevel?: SelectableThinkingLevel
  /** Base canonical id without thinking suffix: `<client>:<model>`. */
  readonly baseId: string
  /** Full canonical id: `<client>:<model>` or `<client>:<model>:<thinking-level>`. */
  readonly id: string
}

const LEGACY_ACP_PREFIX = 'acp:'

function parseThinkingSuffix(token: string): SelectableThinkingLevel | undefined {
  const lower = token.toLowerCase()
  if (lower === 'off') return 'none'
  return isSelectableThinkingLevel(lower) ? lower : undefined
}

function splitModelAndThinking(modelPart: string): { model: string; thinkingLevel?: SelectableThinkingLevel } | undefined {
  if (!modelPart || modelPart.endsWith(':')) return undefined
  const lastColon = modelPart.lastIndexOf(':')
  if (lastColon === 0) return undefined
  if (lastColon > 0) {
    const suffix = modelPart.slice(lastColon + 1)
    const thinkingLevel = parseThinkingSuffix(suffix)
    if (thinkingLevel !== undefined) {
      const model = modelPart.slice(0, lastColon)
      if (!model) return undefined
      return { model, thinkingLevel }
    }
  }
  return { model: modelPart }
}

function buildParsedModelId(client: string, rawModelPart: string): ParsedModelId | undefined {
  const split = splitModelAndThinking(rawModelPart)
  if (!split) return undefined
  const { model, thinkingLevel } = split
  if (!model || model.startsWith('/') || model.endsWith('/') || model.includes('//')) return undefined
  const firstSlash = model.indexOf('/')
  const lastSlash = model.lastIndexOf('/')
  const provider = firstSlash > 0 ? model.slice(0, firstSlash) : undefined
  const modelName = lastSlash >= 0 ? model.slice(lastSlash + 1) : model
  if (!modelName) return undefined
  const baseId = `${client}:${model}`
  const id = thinkingLevel ? `${baseId}:${thinkingLevel}` : baseId
  return {
    client,
    model,
    ...(provider !== undefined && { provider }),
    modelName,
    ...(thinkingLevel !== undefined && { thinkingLevel }),
    baseId,
    id,
  }
}

/**
 * Parse and normalize any supported model identifier into canonical `client:<provider/model>[:thinking-level]`:
 * - Canonical: `pi:openai-codex/gpt-6.2-sol`, `pi:openai-codex/gpt-6.2-sol:high`, `agy:gemini-3-pro`, `opencode:anthropic/claude-opus-5-5:medium`
 * - Legacy ACP: `acp:agy/gemini-3-pro` -> `agy:gemini-3-pro`, `acp:opencode/anthropic/claude-opus-5-5` -> `opencode:anthropic/claude-opus-5-5`
 * - Legacy unprefixed Pi: `openai-codex/gpt-6.2-sol` -> `pi:openai-codex/gpt-6.2-sol`, `magpie/group/worker` -> `pi:magpie/group/worker`
 * - Legacy default sentinels: `default`, `pi-default` -> `pi:default` (identifiable via `isDefaultModelId`)
 *
 * Returns `undefined` for blank or malformed strings.
 */
export function parseModelId(input: string): ParsedModelId | undefined {
  if (typeof input !== 'string') return undefined
  const trimmed = input.trim()
  if (!trimmed || /\s/.test(trimmed)) return undefined

  const lower = trimmed.toLowerCase()
  if (lower === 'default' || lower === 'pi-default') {
    return buildParsedModelId(PI_CLIENT_ID, 'default')
  }

  // Legacy `acp:<client>/<model>[:thinking-level]` syntax (normalized to `<client>:<model>[:thinking-level]`).
  if (lower.startsWith(LEGACY_ACP_PREFIX)) {
    const rest = trimmed.slice(LEGACY_ACP_PREFIX.length)
    const slash = rest.indexOf('/')
    if (slash <= 0 || slash === rest.length - 1) return undefined
    const client = rest.slice(0, slash).toLowerCase()
    if (!MODEL_CLIENT_ID_PATTERN.test(client) || client === 'acp') return undefined
    return buildParsedModelId(client, rest.slice(slash + 1))
  }

  const firstColon = trimmed.indexOf(':')
  const firstSlash = trimmed.indexOf('/')

  // Canonical `<client>:<model>[:thinking-level]` when `:` precedes any `/`.
  if (firstColon === 0) return undefined
  if (firstColon > 0 && (firstSlash === -1 || firstColon < firstSlash)) {
    const client = trimmed.slice(0, firstColon).toLowerCase()
    const afterColon = trimmed.slice(firstColon + 1)
    if (!afterColon || !MODEL_CLIENT_ID_PATTERN.test(client)) return undefined
    if (client === 'pi-default') {
      const thinkingLevel = parseThinkingSuffix(afterColon)
      return thinkingLevel ? buildParsedModelId(PI_CLIENT_ID, `default:${thinkingLevel}`) : undefined
    }
    return buildParsedModelId(client, afterColon)
  }

  // Legacy unprefixed Pi model id (`provider/model`, `provider/group/model`, or bare model name, with optional `:thinking-level`).
  return buildParsedModelId(PI_CLIENT_ID, trimmed)
}

/** Build a canonical `client:<model>[:thinking-level]` identifier. */
export function formatCanonicalModelId(client: string, model: string, thinkingLevel?: ReasoningEffort): string {
  const normalizedClient = client.trim().toLowerCase()
  const normalizedModel = model.trim()
  if (!MODEL_CLIENT_ID_PATTERN.test(normalizedClient) || normalizedClient === 'acp' || !normalizedModel) {
    throw new Error(`Invalid canonical model identifier parts: client=${JSON.stringify(client)}, model=${JSON.stringify(model)}`)
  }
  if (thinkingLevel !== undefined && !isSelectableThinkingLevel(thinkingLevel)) {
    throw new Error(`Invalid thinking level for canonical model identifier: ${JSON.stringify(thinkingLevel)}`)
  }
  const parsed = buildParsedModelId(normalizedClient, thinkingLevel ? `${normalizedModel}:${thinkingLevel}` : normalizedModel)
  if (!parsed) {
    throw new Error(`Invalid canonical model identifier parts: client=${JSON.stringify(client)}, model=${JSON.stringify(model)}`)
  }
  return parsed.id
}

/** Normalize a canonical or legacy model id into `client:<provider/model>[:thinking-level]`; `undefined` if malformed. */
export function normalizeModelId(input: string): string | undefined {
  return parseModelId(input)?.id
}

/** Whether the model id refers to an ambiguous `<client>:default` (or legacy `default` / `pi-default` / `acp:<client>/default`). */
export function isDefaultModelId(model: string): boolean {
  const parsed = parseModelId(model)
  return parsed !== undefined && parsed.model.toLowerCase() === 'default'
}

/** Whether the model id belongs to the local Pi client (`client === 'pi'`). */
export function isPiModel(model: string): boolean {
  return parseModelId(model)?.client === PI_CLIENT_ID
}

/** Whether the model id belongs to a non-Pi (ACP) client (`client !== 'pi'`). */
export function isAcpModel(model: string): boolean {
  const parsed = parseModelId(model)
  return parsed !== undefined && parsed.client !== PI_CLIENT_ID
}

/** Whether `slot` accepts models from the given `client` according to the role capability matrix. */
export function slotAllowsClient(slot: ModelConfigSlot, client: string): boolean {
  const normalized = client.trim().toLowerCase()
  if (!normalized || !MODEL_CLIENT_ID_PATTERN.test(normalized) || normalized === 'acp') return false
  if (MODEL_SLOT_CLIENT_CAPABILITY[slot] === 'all') return true
  return normalized === PI_CLIENT_ID
}

/** Whether `slot` accepts the given model id according to the role capability matrix. */
export function slotAllowsModel(slot: ModelConfigSlot, model: string): boolean {
  const parsed = parseModelId(model)
  if (!parsed) return false
  return slotAllowsClient(slot, parsed.client)
}

/** Whether `slot` accepts non-Pi (ACP) models and a cross-engine fallback chain. */
export function slotAllowsAcp(slot: ModelConfigSlot): boolean {
  return MODEL_SLOT_CLIENT_CAPABILITY[slot] === 'all'
}

export interface ModelChoiceConfig {
  model: string
  reasoningEffort?: ReasoningEffort
  vision?: boolean
}

export type ModelSlotInput = ModelChoiceConfig & {
  /** Models to try next, Pi or ACP, when the primary fails before producing output. Worker and Reviewer only. */
  fallbacks?: string[]
}

export interface EffectiveModelChoice {
  model: string
  reasoningEffort: ReasoningEffort
  vision?: boolean
  /** The configured fallback chain, when the slot has one. */
  fallbacks?: string[]
}

export interface EffectiveModelSlot {
  source: ModelConfigSlot
  primary: EffectiveModelChoice
}

export interface AvailableModelOption {
  /** Canonical `<client>:<provider/model>` model id. */
  id: string
  /** Unified display name in `客户端 · 模型名称` (with `(Provider)` disambiguation on same-client collisions). */
  displayName: string
  /** Normalized client id (`pi` or an ACP client id). */
  client?: string
  /** `acp` for a non-Pi client option; absent or `pi` for a Pi model. */
  source?: 'pi' | 'acp'
  /** Supported thinking / reasoning effort candidates for this model. */
  reasoningEfforts?: ReasoningEffort[]
}

/** Probe result of one registered ACP client, summarized for the status area. */
export interface AcpClientStatus {
  id: string
  displayName: string
  available: boolean
  modelsCount: number
}

export interface ModelSettingsSnapshot {
  piReady: boolean
  piStatus: 'ready' | 'pi_missing' | 'no_auth' | 'probe_failed'
  piDefaultModel?: string
  /** Saved slots without obsolete fallback data, including a retired `channelBot` / `ticketBot` key while it still exists. */
  slots: Partial<Record<ModelConfigSlot | LegacyBotSlot, unknown>>
  /** Effective choices for the five slots. */
  effective: Partial<Record<ModelConfigSlot, EffectiveModelSlot>>
  /** Authenticated models reported by the local Pi executable, merged with the models of the installed ACP clients. */
  availableModels: AvailableModelOption[]
  /** Every registered ACP client and whether its executable completed the ACP handshake. */
  acpClients?: AcpClientStatus[]
  /** True while a background catalog refresh probe is currently in flight. */
  refreshing?: boolean
}

export interface ModelSettingsSetParams {
  /** Only the five slots are written. A retired Bot key in the request is ignored. */
  models: Partial<Record<ModelConfigSlot, ModelSlotInput>> & Record<string, unknown>
}

export interface ModelSettingsMethods {
  'config.models.get': RpcMethod<{ refresh?: boolean }, ModelSettingsSnapshot>
  'config.models.set': RpcMethod<ModelSettingsSetParams, ModelSettingsSnapshot>
}
