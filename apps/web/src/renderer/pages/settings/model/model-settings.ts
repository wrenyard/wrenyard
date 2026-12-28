import {
  PI_CLIENT_ID,
  SELECTABLE_THINKING_LEVELS,
  formatModelDisplayName,
  isDefaultModelId,
  isSelectableThinkingLevel,
  parseModelId,
  slotAllowsClient,
  slotAllowsModel,
  type AcpClientStatus,
  type AvailableModelOption,
  type ModelChoiceConfig,
  type ModelConfigSlot,
  type ModelDisplayCatalog,
  type SelectableThinkingLevel,
} from '@wrenyard/protocol';

/** Tooltip copy shown next to disabled non-Pi model options on Pi-only roles. */
export const NON_PI_DISABLED_REASON = '暂时还不能选择 Pi 以外的客户端';

/** Chinese display labels for selectable thinking levels (matches `@wrenyard/models`). */
export const THINKING_LEVEL_LABELS: Readonly<Record<SelectableThinkingLevel, string>> = {
  none: '关闭',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
};

export interface ModelDropdownOption {
  /** Canonical `<client>:<model>` base id (without `:thinking-level` suffix). */
  readonly id: string;
  /** Formatted `客户端 · 模型名称` (with `(Provider)` disambiguation on same-client collisions). */
  readonly label: string;
  /** Normalized client id (`pi` or ACP client id). */
  readonly client: string;
  /** True when the current role cannot select this model (e.g. non-Pi on Pi-only slots). */
  readonly disabled: boolean;
  /** Tooltip explanation shown next to disabled items. */
  readonly disabledReason?: string;
  /** Supported selectable thinking levels for this model, in ascending canonical order. */
  readonly reasoningEfforts: readonly SelectableThinkingLevel[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * Filter, deduplicate, and canonically order a model's selectable thinking levels.
 * Never returns the out-of-band `default` sentinel.
 */
export function normalizeThinkingCandidates(efforts: readonly string[] | undefined): SelectableThinkingLevel[] {
  if (!efforts?.length) return [];
  const allowed = new Set<SelectableThinkingLevel>();
  for (const effort of efforts) {
    if (isSelectableThinkingLevel(effort)) allowed.add(effort);
  }
  return SELECTABLE_THINKING_LEVELS.filter(level => allowed.has(level));
}

/**
 * Resolve the thinking level when switching to a model with `supported` candidates:
 * - If the model declares no selectable candidates, returns `undefined`.
 * - If `current` is supported by the new model, preserves `current`.
 * - Otherwise presets to `medium` if supported, or the candidate closest to `medium`
 *   on the canonical ladder (tie-breaking toward the lower level).
 */
export function resolveThinkingLevelForModel(
  current: SelectableThinkingLevel | undefined,
  supported: readonly SelectableThinkingLevel[],
): SelectableThinkingLevel | undefined {
  const candidates = normalizeThinkingCandidates(supported);
  if (candidates.length === 0) return undefined;
  if (current !== undefined && candidates.includes(current)) return current;
  if (candidates.includes('medium')) return 'medium';
  const mediumRank = SELECTABLE_THINKING_LEVELS.indexOf('medium');
  let nearest = candidates[0]!;
  let bestDistance = Math.abs(SELECTABLE_THINKING_LEVELS.indexOf(nearest) - mediumRank);
  for (const candidate of candidates.slice(1)) {
    const distance = Math.abs(SELECTABLE_THINKING_LEVELS.indexOf(candidate) - mediumRank);
    if (
      distance < bestDistance
      || (distance === bestDistance && SELECTABLE_THINKING_LEVELS.indexOf(candidate) < SELECTABLE_THINKING_LEVELS.indexOf(nearest))
    ) {
      nearest = candidate;
      bestDistance = distance;
    }
  }
  return nearest;
}

/**
 * Parse a stored slot config entry into a normalized `ModelChoiceConfig` whose `model`
 * is always the canonical `<client>:<model>` base id and whose `reasoningEffort` (when
 * selectable) is extracted from either `reasoningEffort` or an embedded `:thinking` suffix.
 */
export function parseConfiguredChoice(value: unknown): ModelChoiceConfig | undefined {
  const { model, reasoningEffort, vision } = asRecord(value);
  if (typeof model !== 'string' || !model.trim()) return undefined;
  const trimmed = model.trim();
  const parsed = parseModelId(trimmed);
  const baseModel = parsed ? parsed.baseId : trimmed;
  const effort = isSelectableThinkingLevel(reasoningEffort)
    ? reasoningEffort
    : parsed?.thinkingLevel;
  return {
    model: baseModel,
    ...(effort !== undefined && { reasoningEffort: effort }),
    ...(typeof vision === 'boolean' && { vision }),
  };
}

/** Filter out ambiguous `<client>:default` / `default` / `pi-default` catalog entries. */
export function filterCatalogModels(availableModels: readonly AvailableModelOption[]): AvailableModelOption[] {
  const seen = new Set<string>();
  const result: AvailableModelOption[] = [];
  for (const option of availableModels) {
    if (!option.id.trim() || isDefaultModelId(option.id)) continue;
    const parsed = parseModelId(option.id);
    const id = parsed ? parsed.baseId : option.id.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(option.id === id ? option : { ...option, id });
  }
  return result;
}

/** Find a catalog entry matching `modelId` (by exact id or canonical baseId). */
export function findCatalogModel(
  availableModels: readonly AvailableModelOption[],
  modelId: string | undefined,
): AvailableModelOption | undefined {
  if (!modelId?.trim()) return undefined;
  const parsed = parseModelId(modelId);
  const target = parsed ? parsed.baseId : modelId.trim();
  return availableModels.find(option => {
    if (option.id === modelId || option.id === target) return true;
    const candidate = parseModelId(option.id);
    return candidate?.baseId === target;
  });
}

/** Format a model id as `客户端 · 模型名称` (with same-client `(Provider)` disambiguation, never exposing `Magpie`). */
export function formatModelOptionLabel(
  model: Pick<AvailableModelOption, 'id' | 'displayName'>,
  catalog?: ModelDisplayCatalog,
): string {
  const formatted = formatModelDisplayName(model.id, catalog);
  if (formatted) return formatted;
  const fallback = model.displayName.trim();
  return fallback || model.id;
}

/**
 * Build the unified dropdown option list for a role slot.
 * Every role receives the exact same full catalog in identical order (with no `default` entries
 * and no `Magpie` branding). On Pi-only slots (`default`, `planner`, `bots`), non-Pi items stay
 * visible but are marked `disabled: true` with `NON_PI_DISABLED_REASON`.
 * If `currentModel` is configured in `config.json` but absent from the live catalog (e.g. offline
 * or unauthenticated Pi), it is prepended as a preserved current option.
 */
export function buildSlotModelOptions(
  slot: ModelConfigSlot,
  availableModels: readonly AvailableModelOption[],
  currentModel: string,
  acpClients?: readonly AcpClientStatus[],
): ModelDropdownOption[] {
  const catalogModels = filterCatalogModels(availableModels);
  const displayCatalog: ModelDisplayCatalog = { availableModels: catalogModels, acpClients };
  const options: ModelDropdownOption[] = catalogModels.map(option => {
    const parsed = parseModelId(option.id);
    const id = parsed ? parsed.baseId : option.id;
    const client = option.client?.trim().toLowerCase()
      || parsed?.client
      || (option.source === 'acp' ? 'acp' : PI_CLIENT_ID);
    const disabled = !slotAllowsClient(slot, client);
    return {
      id,
      label: formatModelOptionLabel({ id, displayName: option.displayName }, displayCatalog),
      client,
      disabled,
      ...(disabled ? { disabledReason: NON_PI_DISABLED_REASON } : {}),
      reasoningEfforts: normalizeThinkingCandidates(option.reasoningEfforts),
    };
  });

  const currentTrimmed = currentModel.trim();
  if (currentTrimmed && !isDefaultModelId(currentTrimmed)) {
    const parsedCurrent = parseModelId(currentTrimmed);
    const currentBase = parsedCurrent ? parsedCurrent.baseId : currentTrimmed;
    if (!options.some(option => option.id === currentBase)) {
      const client = parsedCurrent?.client ?? PI_CLIENT_ID;
      const disabled = !slotAllowsModel(slot, currentBase);
      const formatted = formatModelDisplayName(currentBase, displayCatalog) || currentBase;
      options.unshift({
        id: currentBase,
        label: `${formatted}（当前配置）`,
        client,
        disabled,
        ...(disabled ? { disabledReason: NON_PI_DISABLED_REASON } : {}),
        reasoningEfforts: [],
      });
    }
  }

  return options;
}

/** Structural equality for two optional `ModelChoiceConfig` values on a slot. */
export function sameModelChoice(a: ModelChoiceConfig | undefined, b: ModelChoiceConfig | undefined): boolean {
  const aModel = a?.model.trim() || '';
  const bModel = b?.model.trim() || '';
  if (!aModel && !bModel) return true;
  return aModel === bModel
    && (a?.reasoningEffort ?? undefined) === (b?.reasoningEffort ?? undefined)
    && (a?.vision ?? undefined) === (b?.vision ?? undefined);
}
