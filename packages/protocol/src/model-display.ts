import { models as builtinModels } from '@wrenyard/models'
import {
  PI_CLIENT_ID,
  parseModelId,
  type AcpClientStatus,
  type AvailableModelOption,
  type ParsedModelId,
} from './model-settings.ts'

/** Human-readable names of the built-in ACP clients, matching `@wrenyard/client-acp`. */
export const BUILTIN_ACP_CLIENT_LABELS: Readonly<Record<string, string>> = {
  agy: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
}

export interface ModelDisplayCatalog {
  readonly availableModels?: readonly AvailableModelOption[]
  readonly acpClients?: readonly AcpClientStatus[]
}

export interface ParsedModelDisplay {
  readonly client: string
  readonly model: string
  readonly label: string
}

const TOKEN_LABELS: Readonly<Record<string, string>> = {
  ai: 'AI',
  api: 'API',
  aws: 'AWS',
  cli: 'CLI',
  deepseek: 'DeepSeek',
  gcp: 'GCP',
  github: 'GitHub',
  glm: 'GLM',
  gpt: 'GPT',
  hy3: 'HY3',
  hy4: 'HY4',
  mimo: 'MiMo',
  minimax: 'MiniMax',
  o1: 'o1',
  o3: 'o3',
  o4: 'o4',
  openai: 'OpenAI',
  opencode: 'OpenCode',
  openrouter: 'OpenRouter',
  oss: 'OSS',
  qwen: 'Qwen',
  swe: 'SWE',
  vl: 'VL',
  xai: 'xAI',
  xl: 'XL',
  xs: 'XS',
}

const RAW_SLUG = /^[a-z0-9._@-]+$/
const CONTEXT_SUFFIX = /@(\d+(?:\.\d+)?[km])$/i
const MAGPIE_MENTION = /\bmagpie\b/i
const ACP_MENTION = /\bacp:/i
const PI_CLIENT_LABEL = 'Pi'
const DEFAULT_MODEL_LABEL = '默认'

const GPT_GENERIC_TOKENS = new Set([
  'audio', 'base', 'chat', 'codex', 'fast', 'flash', 'high', 'image', 'instruct',
  'latest', 'lite', 'low', 'max', 'medium', 'micro', 'mini', 'nano', 'oss',
  'plus', 'preview', 'pro', 'realtime', 'reasoning', 'search', 'thinking', 'turbo', 'ultra',
])

const GEMINI_GENERIC_TOKENS = new Set([
  'audio', 'computer', 'deep', 'embedding', 'exp', 'experimental', 'flash', 'image',
  'latest', 'lite', 'live', 'max', 'mini', 'nano', 'orchestrator', 'plus', 'preview',
  'pro', 'robotics', 'thinking', 'ultra', 'veo', 'vision',
])

const CLAUDE_NON_FAMILY_TOKENS = new Set(['api', 'cli', 'code', 'instant'])

function formatToken(token: string): string {
  const lower = token.toLowerCase()
  const known = TOKEN_LABELS[lower]
  if (known !== undefined) return known
  if (/^qwen\d/i.test(token)) return `Qwen${token.slice(4)}`
  if (/^[a-z]\d+(?:\.\d+)?$/i.test(token)) return `${token[0]!.toUpperCase()}${token.slice(1)}`
  if (/^(?:a\d+b|\d+(?:\.\d+)?[bkmt])$/i.test(token)) return token.toUpperCase()
  // Preserve tokens that already carry intentional mixed casing (e.g. OpenAI, CodeBuddy).
  if (/[A-Z]/.test(token) && /[a-z]/.test(token)) return token
  return `${token[0]!.toUpperCase()}${token.slice(1).toLowerCase()}`
}

function ensureTitleCaseToken(token: string): string {
  return token === token.toLowerCase() ? formatToken(token) : token
}

function splitContextSuffix(value: string): { base: string; contextSuffix?: string } {
  const match = CONTEXT_SUFFIX.exec(value)
  if (!match) return { base: value }
  const base = value.slice(0, match.index).trim()
  if (!base) return { base: value }
  return { base, contextSuffix: match[1]!.toLowerCase() }
}

function simplifyCoreModelName(core: string): string {
  // 1. GPT named codename series: `GPT 6.3 Astra` -> `Astra 6.3`, `GPT 6 Luna` -> `Luna 6`
  const gptMatch = /^GPT\s+(\d+(?:\.\d+)?)\s+([A-Za-z][A-Za-z]*)(?:\s+(.+))?$/i.exec(core)
  if (gptMatch) {
    const [, version, codename, rest] = gptMatch
    if (!GPT_GENERIC_TOKENS.has(codename!.toLowerCase())) {
      const formattedCodename = ensureTitleCaseToken(codename!)
      return rest ? `${formattedCodename} ${version} ${rest}` : `${formattedCodename} ${version}`
    }
  }

  // 2. Gemini named codename series: `Gemini 4 Neon` -> `Neon`, `Gemini Helium` -> `Helium`
  const geminiMatch = /^Gemini(?:\s+\d+(?:\.\d+)?)?\s+([A-Za-z][A-Za-z]*)(?:\s+(.+))?$/i.exec(core)
  if (geminiMatch) {
    const [, codename, rest] = geminiMatch
    if (!GEMINI_GENERIC_TOKENS.has(codename!.toLowerCase())) {
      const formattedCodename = ensureTitleCaseToken(codename!)
      return rest ? `${formattedCodename} ${rest}` : formattedCodename
    }
  }

  // 3. Claude family series: `Claude Opus 5.6` -> `Opus 5.6`, `Claude 3.7 Sonnet` -> `Sonnet 3.7`
  const claudeFamilyFirst = /^Claude\s+([A-Za-z][A-Za-z]*)\s+(\d.*)$/i.exec(core)
  if (claudeFamilyFirst) {
    const [, family, rest] = claudeFamilyFirst
    if (!CLAUDE_NON_FAMILY_TOKENS.has(family!.toLowerCase())) {
      return `${ensureTitleCaseToken(family!)} ${rest}`
    }
  }
  const claudeVersionFirst = /^Claude\s+(\d+(?:\.\d+)?)\s+(Opus|Sonnet|Haiku|Fable)(?:\s+(.+))?$/i.exec(core)
  if (claudeVersionFirst) {
    const [, version, family, rest] = claudeVersionFirst
    const formattedFamily = ensureTitleCaseToken(family!)
    return rest ? `${formattedFamily} ${version} ${rest}` : `${formattedFamily} ${version}`
  }

  return core
}

function simplifyModelDisplayName(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return ''
  const parenMatch = /^(.+?)(\s+\([^()]+\))$/.exec(trimmed)
  if (parenMatch) {
    const core = simplifyCoreModelName(parenMatch[1]!.trim())
    return `${core}${parenMatch[2]!}`
  }
  return simplifyCoreModelName(trimmed)
}

function humanizeSlug(slug: string): string {
  const rawTokens = slug.trim().split(/[-_\s]+/).filter(Boolean)
  if (rawTokens.length === 0) return ''
  const merged: string[] = []
  for (let i = 0; i < rawTokens.length; i += 1) {
    const current = rawTokens[i]!
    const next = rawTokens[i + 1]
    if (next !== undefined && /^\d+$/.test(current) && /^\d$/.test(next)) {
      merged.push(`${current}.${next}`)
      i += 1
      continue
    }
    merged.push(current)
  }
  return merged.map(formatToken).join(' ')
}

function lastPathSegment(value: string): string {
  const segments = value.split('/').map(segment => segment.trim()).filter(Boolean)
  return segments.at(-1) ?? value.trim()
}

function isPiOrMagpieLabel(label: string): boolean {
  const lower = label.trim().toLowerCase()
  return lower === PI_CLIENT_LABEL.toLowerCase() || MAGPIE_MENTION.test(label)
}

function collectKnownClientLabels(catalog?: ModelDisplayCatalog, extraLabel?: string): Map<string, string> {
  const labels = new Map<string, string>([
    [PI_CLIENT_LABEL.toLowerCase(), PI_CLIENT_LABEL],
    ['magpie', PI_CLIENT_LABEL],
  ])
  for (const label of Object.values(BUILTIN_ACP_CLIENT_LABELS)) {
    labels.set(label.toLowerCase(), label)
  }
  for (const client of catalog?.acpClients ?? []) {
    const trimmed = client.displayName.trim()
    if (trimmed && !MAGPIE_MENTION.test(trimmed) && !ACP_MENTION.test(trimmed)) {
      labels.set(trimmed.toLowerCase(), trimmed)
    }
  }
  if (extraLabel) {
    const trimmed = extraLabel.trim()
    if (trimmed) labels.set(trimmed.toLowerCase(), trimmed)
  }
  return labels
}

function canonicalizeClientLabel(rawClient: string, knownLabels: ReadonlyMap<string, string>): string {
  if (MAGPIE_MENTION.test(rawClient)) return PI_CLIENT_LABEL
  return knownLabels.get(rawClient.toLowerCase()) ?? rawClient
}

function stripClientDecorations(name: string, clientLabel: string, catalog?: ModelDisplayCatalog): string {
  const parts = name.trim().split(' · ').map(part => part.trim()).filter(Boolean)
  if (parts.length <= 1) return parts[0] ?? ''
  const knownLabels = collectKnownClientLabels(catalog, clientLabel)
  while (parts.length > 1 && knownLabels.has(parts[0]!.toLowerCase())) {
    parts.shift()
  }
  while (parts.length > 1 && knownLabels.has(parts.at(-1)!.toLowerCase())) {
    parts.pop()
  }
  return parts.join(' · ')
}

function stripProviderDisambiguation(name: string, providerLabel: string | undefined): string {
  if (!providerLabel) return name
  const suffix = ` (${providerLabel})`
  return name.endsWith(suffix) ? name.slice(0, -suffix.length).trim() : name
}

function stripContextSuffix(name: string, contextSuffix: string | undefined): string {
  if (!contextSuffix) return name
  const lowerName = name.toLowerCase()
  const lowerSuffix = contextSuffix.toLowerCase()
  if (lowerName.endsWith(` ${lowerSuffix}`)) return name.slice(0, -(lowerSuffix.length + 1)).trim()
  if (lowerName.endsWith(`@${lowerSuffix}`)) return name.slice(0, -(lowerSuffix.length + 1)).trim()
  return name
}

function resolveContextSuffix(rawModel: string): string | undefined {
  return splitContextSuffix(lastPathSegment(rawModel)).contextSuffix
}

function isUsableDisplayName(candidate: string): boolean {
  if (!candidate) return false
  if (candidate.includes('/') || ACP_MENTION.test(candidate) || MAGPIE_MENTION.test(candidate)) return false
  return !RAW_SLUG.test(candidate)
}

/** Human-readable provider label for disambiguation, never exposing `Magpie`. */
export function formatProviderLabel(rawModel: string): string | undefined {
  const segments = rawModel.split('/').map(segment => segment.trim()).filter(Boolean)
  if (segments.length < 2) return undefined
  const providerSegments = segments.slice(0, -1).filter(segment => !MAGPIE_MENTION.test(segment) && !ACP_MENTION.test(segment))
  if (providerSegments.length === 0) return undefined
  const label = humanizeSlug(providerSegments[0]!)
  return label && !MAGPIE_MENTION.test(label) ? label : undefined
}

/** Human-readable simplified codename for a bare model id (without client, provider, or context suffixes). */
export function formatBareModelName(rawModel: string): string {
  const trimmed = rawModel.trim()
  if (!trimmed) return ''
  const bareWithContext = lastPathSegment(trimmed)
  if (!bareWithContext) return ''
  const { base: bare } = splitContextSuffix(bareWithContext)
  if (!bare) return ''
  const lower = bare.toLowerCase()
  if (lower === 'default' || lower === 'pi-default') return DEFAULT_MODEL_LABEL
  const registered = builtinModels.displayName(bare) ?? builtinModels.displayName(lower)
  if (registered !== undefined) return simplifyModelDisplayName(registered)
  if (!RAW_SLUG.test(bare) && /\s/.test(bare)) return simplifyModelDisplayName(bare)
  return simplifyModelDisplayName(humanizeSlug(bare))
}

function inferClientFromOption(option: AvailableModelOption | undefined, rawModel: string): string | undefined {
  const name = option?.displayName.trim()
  if (!name || !name.includes(' · ')) return undefined
  const parts = name.split(' · ').map(part => part.trim()).filter(Boolean)
  while (parts.length > 2 && isPiOrMagpieLabel(parts[0]!)) {
    parts.shift()
  }
  if (parts.length !== 2) return undefined
  const [first, second] = parts as [string, string]
  const inferred = first === rawModel || first.toLowerCase().endsWith(' default') ? second : first
  return isPiOrMagpieLabel(inferred) ? undefined : inferred
}

function resolveClientLabel(clientId: string, option: AvailableModelOption | undefined, rawModel: string, catalog?: ModelDisplayCatalog): string {
  if (clientId === PI_CLIENT_ID) return PI_CLIENT_LABEL
  const fromStatus = catalog?.acpClients?.find(client => client.id.toLowerCase() === clientId.toLowerCase())?.displayName.trim()
  if (fromStatus && !MAGPIE_MENTION.test(fromStatus) && !ACP_MENTION.test(fromStatus)) return fromStatus
  const builtin = BUILTIN_ACP_CLIENT_LABELS[clientId.toLowerCase()]
  if (builtin !== undefined) return builtin
  const fromOption = inferClientFromOption(option, rawModel)
  if (fromOption && !MAGPIE_MENTION.test(fromOption) && !ACP_MENTION.test(fromOption)) return fromOption
  return humanizeSlug(clientId) || clientId
}

function findCatalogOption(parsed: ParsedModelId, rawId: string, catalog?: ModelDisplayCatalog): AvailableModelOption | undefined {
  if (!catalog?.availableModels?.length) return undefined
  const exact = catalog.availableModels.find(candidate => candidate.id === rawId || candidate.id === parsed.id || candidate.id === parsed.baseId)
  if (exact) return exact
  return catalog.availableModels.find(candidate => parseModelId(candidate.id)?.baseId === parsed.baseId)
}

function resolveBaseModelName(
  parsed: ParsedModelId,
  clientLabel: string,
  option: AvailableModelOption | undefined,
  providerLabel: string | undefined,
  catalog?: ModelDisplayCatalog,
): string {
  if (parsed.model.toLowerCase() === 'default') return DEFAULT_MODEL_LABEL
  const contextSuffix = resolveContextSuffix(parsed.model)
  const stripped = option
    ? stripContextSuffix(
      stripProviderDisambiguation(stripClientDecorations(option.displayName, clientLabel, catalog), providerLabel),
      contextSuffix,
    )
    : ''
  if (stripped.toLowerCase() === `${clientLabel.toLowerCase()} default` || stripped.toLowerCase() === 'default') {
    return DEFAULT_MODEL_LABEL
  }
  if (isUsableDisplayName(stripped)) return simplifyModelDisplayName(stripped)
  return formatBareModelName(parsed.model)
}

function sameProviderKey(a: string | undefined, b: string | undefined): boolean {
  return (a ?? '').toLowerCase() === (b ?? '').toLowerCase()
}

function hasSameProviderContextCollision(
  target: ParsedModelId,
  targetClientLabel: string,
  targetBaseName: string,
  targetProvider: string | undefined,
  targetContext: string | undefined,
  catalog?: ModelDisplayCatalog,
): boolean {
  if (!targetContext || !catalog?.availableModels?.length) return false
  const targetKey = targetBaseName.toLowerCase()
  const seenBaseIds = new Set<string>([target.baseId])
  for (const option of catalog.availableModels) {
    const other = parseModelId(option.id)
    if (!other || other.client !== target.client || seenBaseIds.has(other.baseId)) continue
    seenBaseIds.add(other.baseId)
    const otherProvider = formatProviderLabel(other.model)
    if (!sameProviderKey(targetProvider, otherProvider)) continue
    const otherContext = resolveContextSuffix(other.model)
    if (otherContext === targetContext) continue
    const otherBaseName = resolveBaseModelName(other, targetClientLabel, option, otherProvider, catalog)
    if (otherBaseName.toLowerCase() === targetKey) return true
  }
  return false
}

function resolveModelNameWithContext(
  parsed: ParsedModelId,
  clientLabel: string,
  option: AvailableModelOption | undefined,
  providerLabel: string | undefined,
  catalog?: ModelDisplayCatalog,
): string {
  const baseName = resolveBaseModelName(parsed, clientLabel, option, providerLabel, catalog)
  const contextSuffix = resolveContextSuffix(parsed.model)
  if (contextSuffix && hasSameProviderContextCollision(parsed, clientLabel, baseName, providerLabel, contextSuffix, catalog)) {
    return `${baseName} ${contextSuffix}`
  }
  return baseName
}

function hasSameClientNameCollision(
  target: ParsedModelId,
  targetClientLabel: string,
  targetNameWithContext: string,
  catalog?: ModelDisplayCatalog,
): boolean {
  if (!catalog?.availableModels?.length) return false
  const targetKey = targetNameWithContext.toLowerCase()
  const seenBaseIds = new Set<string>([target.baseId])
  for (const option of catalog.availableModels) {
    const other = parseModelId(option.id)
    if (!other || other.client !== target.client || seenBaseIds.has(other.baseId)) continue
    seenBaseIds.add(other.baseId)
    const otherProvider = formatProviderLabel(other.model)
    const otherName = resolveModelNameWithContext(other, targetClientLabel, option, otherProvider, catalog)
    if (otherName.toLowerCase() === targetKey) return true
  }
  return false
}

function formatParsedModelId(parsed: ParsedModelId, rawId: string, catalog?: ModelDisplayCatalog): ParsedModelDisplay {
  const option = findCatalogOption(parsed, rawId, catalog)
  const client = resolveClientLabel(parsed.client, option, parsed.model, catalog)
  const providerLabel = formatProviderLabel(parsed.model)
  const nameWithContext = resolveModelNameWithContext(parsed, client, option, providerLabel, catalog)
  const needsDisambiguation = providerLabel !== undefined && hasSameClientNameCollision(parsed, client, nameWithContext, catalog)
  const model = needsDisambiguation ? `${nameWithContext} (${providerLabel})` : nameWithContext
  return { client, model, label: `${client} · ${model}` }
}

function parseFormattedDisplay(trimmed: string, catalog?: ModelDisplayCatalog): ParsedModelDisplay | undefined {
  if (!trimmed.includes(' · ')) return undefined
  const parts = trimmed.split(' · ').map(part => part.trim()).filter(Boolean)
  if (parts.length < 2) return undefined

  const knownLabels = collectKnownClientLabels(catalog)

  // Collapse redundant leading/trailing client prefixes (e.g. `Pi · Antigravity · Gemini Helium`,
  // `Antigravity · Antigravity · Gemini Helium`, `Antigravity · Gemini Helium · Antigravity`).
  while (parts.length > 2) {
    const first = parts[0]!
    const second = parts[1]!
    const last = parts.at(-1)!
    if (isPiOrMagpieLabel(first)) {
      parts.shift()
      continue
    }
    if (first.toLowerCase() === second.toLowerCase()) {
      parts.shift()
      continue
    }
    if (knownLabels.has(first.toLowerCase()) && isPiOrMagpieLabel(second)) {
      parts.splice(1, 1)
      continue
    }
    if (knownLabels.has(first.toLowerCase()) && knownLabels.has(second.toLowerCase())) {
      parts.shift()
      continue
    }
    if (last.toLowerCase() === first.toLowerCase() || knownLabels.has(last.toLowerCase())) {
      parts.pop()
      continue
    }
    break
  }

  if (parts.length !== 2) return undefined
  let [rawClient, rawModel] = parts as [string, string]
  if (
    !knownLabels.has(rawClient.toLowerCase())
    && knownLabels.has(rawModel.toLowerCase())
    && (RAW_SLUG.test(rawClient) || rawClient.includes('/') || rawClient.toLowerCase().endsWith(' default'))
  ) {
    ;[rawClient, rawModel] = [rawModel, rawClient]
  }

  // Unwrap a spurious `Pi · ` prefix around a canonical/legacy non-Pi model id (e.g. `Pi · agy:gemini-helium`).
  if (isPiOrMagpieLabel(rawClient)) {
    const embedded = parseModelId(rawModel)
    if (embedded && embedded.client !== PI_CLIENT_ID) {
      return formatParsedModelId(embedded, rawModel, catalog)
    }
  }

  const client = canonicalizeClientLabel(rawClient, knownLabels)
  const model = rawModel.toLowerCase() === `${client.toLowerCase()} default` || rawModel.toLowerCase() === 'default'
    ? DEFAULT_MODEL_LABEL
    : isUsableDisplayName(rawModel)
      ? simplifyModelDisplayName(rawModel)
      : formatBareModelName(rawModel)
  if (!client || !model) return undefined
  return { client, model, label: `${client} · ${model}` }
}

/**
 * Split a canonical or legacy model id (`pi:openai-codex/gpt-6.2-sol`, `agy:gemini-helium`,
 * `acp:agy/gemini-helium`, `magpie/group/astra-6.3`, `pi:anthropic/claude-sonnet-4-6:high`, …)
 * into `{ client, model, label }` following the unified `客户端 · 模型名称` convention without
 * exposing `acp:` prefixes or `Magpie`. When the same client has multiple models sharing the same
 * formatted display name, appends ` (Provider)` for disambiguation.
 */
export function formatModelDisplayParts(modelId: string, catalog?: ModelDisplayCatalog): ParsedModelDisplay | undefined {
  const trimmed = modelId.trim()
  if (!trimmed) return undefined

  // Idempotent for already-formatted `客户端 · 模型名称` values (collapses stacked client prefixes & sanitizes `Magpie`).
  const formatted = parseFormattedDisplay(trimmed, catalog)
  if (formatted) return formatted

  const parsed = parseModelId(trimmed)
  if (!parsed) {
    // Graceful fallback for malformed legacy `acp:<client>` strings.
    if (trimmed.toLowerCase().startsWith('acp:')) {
      const stripped = trimmed.slice(4).trim()
      if (!stripped) return undefined
      const client = resolveClientLabel(stripped, undefined, 'default', catalog)
      return { client, model: DEFAULT_MODEL_LABEL, label: `${client} · ${DEFAULT_MODEL_LABEL}` }
    }
    return undefined
  }

  return formatParsedModelId(parsed, trimmed, catalog)
}

/** Format a canonical or legacy model id as `客户端 · 模型名称` (with `(Provider)` on same-client collisions). */
export function formatModelDisplayName(modelId: string, catalog?: ModelDisplayCatalog): string {
  return formatModelDisplayParts(modelId, catalog)?.label ?? ''
}
