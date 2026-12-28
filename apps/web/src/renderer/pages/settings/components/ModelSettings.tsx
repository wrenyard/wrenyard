import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Brain, Check, ChevronDown, HelpCircle, RefreshCw, RotateCcw } from 'lucide-react';
import {
  LEGACY_BOT_SLOTS,
  MODEL_CONFIG_SLOTS,
  formatModelDisplayName,
  isDefaultModelId,
  isSelectableThinkingLevel,
  parseModelId,
  slotAllowsModel,
  type ModelChoiceConfig,
  type ModelConfigSlot,
  type ModelDisplayCatalog,
  type ModelSettingsSetParams,
  type ModelSettingsSnapshot,
  type SelectableThinkingLevel,
} from '@wrenyard/protocol';
import { cn } from 'cn';
import { ClientIcon } from '@/renderer/components/ClientIcon';
import { NodeDot, RPC_UNREACHABLE } from '@/renderer/components/node-dot';
import { Button } from '@/renderer/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/renderer/components/ui/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/renderer/components/ui/select';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/renderer/components/ui/tooltip';
import { NO_NODE } from '@/renderer/lib/connection-profiles';
import { shell } from '@/renderer/lib/desktop';
import { formatNodeRoute } from '@/renderer/lib/format';
import { nodeKey } from '@/renderer/lib/node-identity';
import { transport, type NodeState } from '@/renderer/lib/node-transport';
import { MODEL_SETTINGS_STALE_TIME_MS, modelSettingsQuery, useDevices } from '@/renderer/lib/queries';
import { ROLE_LABELS } from '@/renderer/lib/role-labels';
import { listen } from '@/renderer/lib/window-events';
import {
  NON_PI_DISABLED_REASON,
  THINKING_LEVEL_LABELS,
  buildSlotModelOptions,
  filterCatalogModels,
  findCatalogModel,
  normalizeThinkingCandidates,
  parseConfiguredChoice,
  resolveThinkingLevelForModel,
  sameModelChoice,
  type ModelDropdownOption,
} from '../model/model-settings.js';
import { errorMessage } from '../model/settings';

export {
  NON_PI_DISABLED_REASON,
  THINKING_LEVEL_LABELS,
  buildSlotModelOptions,
  formatModelOptionLabel,
  normalizeThinkingCandidates,
  parseConfiguredChoice,
  resolveThinkingLevelForModel,
  type ModelDropdownOption,
} from '../model/model-settings.js';

/** Slot titles. */
const labels: Record<ModelConfigSlot, string> = {
  default: '默认', worker: ROLE_LABELS.worker, reviewer: ROLE_LABELS.reviewer, planner: ROLE_LABELS.planner, bots: 'Bot',
};

/** The settings forms share one look for native select boxes (used by ConnectorSettings). */
export const selectClass = 'h-8 w-full min-w-0 rounded-lg border border-border/60 bg-surface-container-low/80 px-2.5 text-sm outline-none focus-visible:ring-3 focus-visible:ring-primary/20 disabled:opacity-50';

/** The slot an effective model is inherited from: 继承默认, 继承 Bot. */
function inheritedLabel(source: ModelConfigSlot): string {
  return /^[A-Za-z]/.test(labels[source]) ? `继承 ${labels[source]}` : `继承${labels[source]}`;
}

function snapshotSlotChoices(snapshot: ModelSettingsSnapshot): Partial<Record<ModelConfigSlot, ModelChoiceConfig | undefined>> {
  const { slots } = snapshot;
  const needsMigration = LEGACY_BOT_SLOTS.some(slot => Object.hasOwn(slots, slot));
  const mergedBot = needsMigration ? LEGACY_BOT_SLOTS.map(slot => parseConfiguredChoice(slots[slot])).find(Boolean) : undefined;
  const result: Partial<Record<ModelConfigSlot, ModelChoiceConfig | undefined>> = {};
  for (const slot of MODEL_CONFIG_SLOTS) {
    result[slot] = parseConfiguredChoice(slots[slot]) ?? (slot === 'bots' ? mergedBot : undefined);
  }
  return result;
}

function ModelDropdown({
  slot,
  value,
  options,
  placeholder,
  disabled,
  onSelect,
}: {
  slot: ModelConfigSlot;
  value: string;
  options: readonly ModelDropdownOption[];
  placeholder: string;
  disabled: boolean;
  onSelect: (modelId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const selected = options.find(option => option.id === value);

  const moveFocus = (direction: 1 | -1) => {
    const list = listRef.current;
    if (!list) return;
    const enabledItems = Array.from(list.querySelectorAll<HTMLElement>('[role="option"]:not([aria-disabled="true"])'));
    if (enabledItems.length === 0) return;
    const currentIndex = enabledItems.indexOf(document.activeElement as HTMLElement);
    const nextIndex = currentIndex === -1
      ? (direction === 1 ? 0 : enabledItems.length - 1)
      : (currentIndex + direction + enabledItems.length) % enabledItems.length;
    enabledItems[nextIndex]?.focus();
  };

  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveFocus(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveFocus(-1);
    }
  };

  return (
    <Popover open={open && !disabled} onOpenChange={next => { if (!disabled) setOpen(next); }}>
      <PopoverTrigger
        render={
          <button
            type="button"
            role="combobox"
            aria-expanded={open && !disabled}
            aria-haspopup="listbox"
            aria-label={`${labels[slot]} 模型`}
            data-slot-model-select={slot}
            data-selected-model={value}
            disabled={disabled}
            className={cn(
              'flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-md border border-border/60 bg-input/40 px-2.5 text-sm transition-colors outline-none',
              'hover:bg-input/60 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50',
              !selected && 'text-muted-foreground',
            )}
          />
        }
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
          {selected && <ClientIcon client={selected.client} size={14} className="text-muted-foreground" />}
          <span className="min-w-0 flex-1 truncate">
            {selected ? selected.label : placeholder}
          </span>
        </span>
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={4}
        className="w-max min-w-(--anchor-width) max-w-[min(26rem,calc(100vw-2rem))] gap-0 p-1"
      >
        <div
          ref={listRef}
          role="listbox"
          aria-label={`${labels[slot]} 模型列表`}
          onKeyDown={handleListKeyDown}
          className="max-h-72 overflow-y-auto overscroll-contain"
        >
          {options.length === 0 ? (
            <p className="px-2.5 py-4 text-center text-xs text-muted-foreground">暂无可用模型</p>
          ) : (
            options.map(option => {
              const isSelected = option.id === value;
              if (option.disabled) {
                const reason = option.disabledReason ?? NON_PI_DISABLED_REASON;
                return (
                  <div
                    key={option.id}
                    role="option"
                    aria-selected={isSelected}
                    aria-disabled="true"
                    data-model-option={option.id}
                    data-disabled="true"
                    className="flex min-h-8 w-full cursor-not-allowed items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-sm text-muted-foreground/60 select-none"
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <ClientIcon client={option.client} size={14} />
                      <span className="min-w-0 flex-1 truncate">{option.label}</span>
                    </span>
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-label={reason}
                            data-disabled-reason-trigger={option.id}
                            onClick={event => {
                              event.preventDefault();
                              event.stopPropagation();
                            }}
                            className="inline-flex size-5 shrink-0 cursor-help items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                          />
                        }
                      >
                        <HelpCircle className="size-3.5" aria-hidden="true" />
                      </TooltipTrigger>
                      <TooltipContent side="right" sideOffset={6} className="z-[60]">
                        {reason}
                      </TooltipContent>
                    </Tooltip>
                  </div>
                );
              }
              return (
                <div
                  key={option.id}
                  role="option"
                  aria-selected={isSelected}
                  data-model-option={option.id}
                  tabIndex={0}
                  onClick={() => {
                    onSelect(option.id);
                    setOpen(false);
                  }}
                  onKeyDown={event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onSelect(option.id);
                      setOpen(false);
                    }
                  }}
                  className={cn(
                    'flex min-h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-sm text-popover-foreground transition-colors outline-none select-none',
                    'hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground',
                    isSelected && 'bg-accent/60 font-medium',
                  )}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <ClientIcon client={option.client} size={14} className={cn(isSelected ? 'text-foreground' : 'text-muted-foreground')} />
                    <span className="min-w-0 flex-1 truncate">{option.label}</span>
                  </span>
                  {isSelected && <Check className="size-3.5 shrink-0 text-primary" aria-hidden="true" />}
                </div>
              );
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function ThinkingSelect({
  slot,
  value,
  candidates,
  disabled,
  onChange,
}: {
  slot: ModelConfigSlot;
  value: SelectableThinkingLevel | undefined;
  candidates: readonly SelectableThinkingLevel[];
  disabled: boolean;
  onChange: (level: SelectableThinkingLevel) => void;
}) {
  const effectiveValue = value ?? '';
  const isDisabled = disabled || candidates.length <= 1;

  return (
    <Select
      value={effectiveValue}
      onValueChange={next => {
        if (next && isSelectableThinkingLevel(next)) onChange(next);
      }}
      disabled={isDisabled}
    >
      <SelectTrigger
        aria-label={`${labels[slot]} 思考等级`}
        data-slot-thinking-select={slot}
        data-thinking-level={effectiveValue}
        title="思考等级"
        className="w-28 shrink-0 border-border/60 bg-input/40 hover:bg-input/60"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <Brain className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <SelectValue placeholder="—">
            {(selected: string | null) =>
              selected && isSelectableThinkingLevel(selected)
                ? THINKING_LEVEL_LABELS[selected]
                : '—'
            }
          </SelectValue>
        </span>
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false} align="end">
        {candidates.map(level => (
          <SelectItem key={level} value={level} data-thinking-option={level}>
            {THINKING_LEVEL_LABELS[level]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function ModelSettings({ active }: { active: boolean }) {
  const { nodes, settled } = useDevices();
  const [selectedKey, setSelectedKey] = useState<string>();
  const selected = nodes.find(node => nodeKey(node) === selectedKey) ?? transport.primary() ?? nodes[0];
  // Keep the initial target selected even if it goes offline or another route becomes primary.
  useEffect(() => {
    if (active && settled && selected) setSelectedKey(nodeKey(selected));
  }, [active, settled, selected]);

  if (!settled || !selected) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {settled ? NO_NODE : '正在查找节点…'}
      </p>
    );
  }

  return (
    <TooltipProvider delay={0}>
      <div className="flex min-w-0 flex-col gap-3">
        {nodes.length > 1 && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-muted-foreground">节点环境</span>
            <div role="group" aria-label="节点环境" className="flex flex-wrap gap-1.5">
              {nodes.map(node => {
                const duplicate = nodes.some(other => other !== node && other.name === node.name);
                const status = node.rpcUnreachable ? RPC_UNREACHABLE : '在线';
                const route = node.route === 'mesh' ? 'Mesh 转发' : formatNodeRoute(node);
                return (
                  <Button
                    key={nodeKey(node)}
                    type="button"
                    size="sm"
                    variant={node === selected ? 'default' : 'outline'}
                    className="max-w-full"
                    aria-pressed={node === selected}
                    onClick={() => setSelectedKey(nodeKey(node))}
                  >
                    <NodeDot online={node.online} rpcUnreachable={node.rpcUnreachable} />
                    <span className="truncate" title={node.name}>{node.name}</span>
                    {duplicate && node.nodeId && <span className="font-mono text-xs">{node.nodeId.slice(0, 8)}</span>}
                    <span className="text-xs">{node.online && node.route ? `${status} · ${route}` : route}</span>
                  </Button>
                );
              })}
            </div>
          </div>
        )}
        <NodeModelSettings key={nodeKey(selected)} node={selected} active={active} multiNode={nodes.length > 1} />
      </div>
    </TooltipProvider>
  );
}

function NodeModelSettings({ node, active, multiNode }: { node: NodeState; active: boolean; multiNode: boolean }) {
  const client = useQueryClient();
  const key = nodeKey(node);
  const queryKey = [...modelSettingsQuery.queryKey, key] as const;
  const reachable = node.online && !node.rpcUnreachable;
  const query = useQuery({
    queryKey,
    queryFn: async () => {
      const snapshot = await shell.config.models.get({ nodeKey: key });
      const primary = transport.primary();
      if (primary && nodeKey(primary) === key) client.setQueryData(modelSettingsQuery.queryKey, snapshot);
      return snapshot;
    },
    enabled: active && reachable,
    staleTime: MODEL_SETTINGS_STALE_TIME_MS,
  });

  useEffect(() => {
    if (!active || !reachable) return;
    return listen('model-catalog-updated', () => {
      void client.invalidateQueries({ queryKey }, { cancelRefetch: false });
    });
  }, [active, reachable, client, key]);

  const [drafts, setDrafts] = useState<Partial<Record<ModelConfigSlot, ModelChoiceConfig>>>({});
  const serverSlotsRef = useRef<Partial<Record<ModelConfigSlot, ModelChoiceConfig | undefined>>>({});
  const initializedServerRef = useRef(false);

  const serverSlots = useMemo(
    () => (query.data ? snapshotSlotChoices(query.data) : {}),
    [query.data],
  );

  const save = useMutation({
    mutationFn: (params: ModelSettingsSetParams) => shell.config.models.set({ ...params, nodeKey: key }),
    onSuccess: async snapshot => {
      await client.cancelQueries({ queryKey });
      serverSlotsRef.current = snapshotSlotChoices(snapshot);
      initializedServerRef.current = true;
      client.setQueryData(queryKey, snapshot);
      const primary = transport.primary();
      if (primary && nodeKey(primary) === key) {
        client.setQueryData(modelSettingsQuery.queryKey, snapshot);
        void client.invalidateQueries({ queryKey: modelSettingsQuery.queryKey, exact: true });
      }
      setDrafts({});
    },
  });

  useEffect(() => {
    if (!query.data) return;
    if (!initializedServerRef.current) {
      initializedServerRef.current = true;
      serverSlotsRef.current = serverSlots;
      return;
    }
    const previous = serverSlotsRef.current;
    const changedSlots = MODEL_CONFIG_SLOTS.filter(slot => !sameModelChoice(previous[slot], serverSlots[slot]));
    serverSlotsRef.current = serverSlots;
    if (changedSlots.length === 0) return;
    // Drop a draft only if the external config.json edit already converged to that exact choice;
    // otherwise keep unsaved user drafts intact while clean slots sync immediately.
    setDrafts(current => {
      let mutated = false;
      const next = { ...current };
      for (const slot of changedSlots) {
        if (Object.hasOwn(next, slot) && sameModelChoice(next[slot], serverSlots[slot])) {
          delete next[slot];
          mutated = true;
        }
      }
      return mutated ? next : current;
    });
    if (save.isSuccess) save.reset();
  }, [query.data, serverSlots]);

  const refresh = useMutation({
    mutationFn: () => shell.config.models.get({ nodeKey: key, refresh: true }),
    onSuccess: snapshot => {
      client.setQueryData(queryKey, snapshot);
      const primary = transport.primary();
      if (primary && nodeKey(primary) === key) client.setQueryData(modelSettingsQuery.queryKey, snapshot);
    },
  });

  const readOnly = !reachable || query.isError;
  const notice = readOnly && (
    <div className="flex flex-wrap items-center gap-3 text-sm" role="alert">
      <p>
        {!node.online ? '节点已离线' : node.rpcUnreachable ? RPC_UNREACHABLE : '无法读取模型配置'}，暂时无法编辑或保存。
        {reachable && errorMessage(query.error)}
      </p>
      <Button type="button" variant="outline" size="sm" onClick={() => void (node.online ? query.refetch() : transport.refresh())}>
        重试
      </Button>
    </div>
  );

  const isRefreshing = refresh.isPending || query.data?.refreshing === true;
  const scopeRow = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="min-w-0 break-all text-xs text-muted-foreground">
        保存仅对 {node.name} 生效。{multiNode && '切换节点会清除未保存的更改。'}
      </p>
      {query.data && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={readOnly || isRefreshing || save.isPending}
          onClick={() => refresh.mutate()}
        >
          <RefreshCw className={cn(isRefreshing && 'animate-spin')} />
          {isRefreshing ? '正在检测…' : '重新检测'}
        </Button>
      )}
    </div>
  );

  if (!query.data) {
    return (
      <>
        {scopeRow}
        <div className="pt-1">
          {notice || <p role="status" className="text-sm text-muted-foreground">正在读取模型配置…</p>}
        </div>
      </>
    );
  }

  const { slots, effective, availableModels, acpClients, piDefaultModel } = query.data;
  const catalogModels = filterCatalogModels(availableModels);
  const displayCatalog: ModelDisplayCatalog = { availableModels: catalogModels, acpClients };
  const needsMigration = LEGACY_BOT_SLOTS.some(slot => Object.hasOwn(slots, slot));

  const rowValue = (slot: ModelConfigSlot): ModelChoiceConfig =>
    drafts[slot] ?? serverSlots[slot] ?? { model: '' };

  const hasChanges = MODEL_CONFIG_SLOTS.some(slot =>
    Object.hasOwn(drafts, slot) && !sameModelChoice(drafts[slot], serverSlots[slot]),
  );

  const updateRow = (slot: ModelConfigSlot, next: ModelChoiceConfig) => {
    if (save.isSuccess || save.isError) save.reset();
    setDrafts(current => {
      if (sameModelChoice(next, serverSlots[slot])) {
        if (!Object.hasOwn(current, slot)) return current;
        const copy = { ...current };
        delete copy[slot];
        return copy;
      }
      return { ...current, [slot]: next };
    });
  };

  const handleModelSelect = (slot: ModelConfigSlot, nextModelId: string) => {
    if (!nextModelId || isDefaultModelId(nextModelId) || !slotAllowsModel(slot, nextModelId)) return;
    const current = rowValue(slot);
    const catalogEntry = findCatalogModel(catalogModels, nextModelId);
    const candidates = normalizeThinkingCandidates(catalogEntry?.reasoningEfforts);
    const prevThinking = isSelectableThinkingLevel(current.reasoningEffort)
      ? current.reasoningEffort
      : isSelectableThinkingLevel(effective[slot]?.primary.reasoningEffort)
        ? effective[slot]!.primary.reasoningEffort
        : undefined;
    const nextThinking = resolveThinkingLevelForModel(prevThinking, candidates);
    updateRow(slot, {
      model: nextModelId,
      ...(nextThinking !== undefined && { reasoningEffort: nextThinking }),
      ...(typeof current.vision === 'boolean' && { vision: current.vision }),
    });
  };

  const handleThinkingChange = (slot: ModelConfigSlot, level: SelectableThinkingLevel) => {
    const current = rowValue(slot);
    const effectiveModel = effective[slot]?.primary.model;
    const targetModel = current.model
      || (effectiveModel && !isDefaultModelId(effectiveModel) && slotAllowsModel(slot, effectiveModel)
        ? (parseModelId(effectiveModel)?.baseId ?? effectiveModel)
        : '');
    if (!targetModel) return;
    updateRow(slot, {
      ...current,
      model: targetModel,
      reasoningEffort: level,
    });
  };

  const handleClearSlot = (slot: ModelConfigSlot) => {
    updateRow(slot, { model: '' });
  };

  return (
    <>
      {scopeRow}
      {refresh.isError && <p role="alert" className="text-sm text-destructive">{errorMessage(refresh.error)}</p>}
      <form
        className="flex min-w-0 flex-col gap-4"
        onSubmit={event => {
          event.preventDefault();
          if (readOnly || save.isPending) return;
          const models: ModelSettingsSetParams['models'] = {};
          for (const slot of MODEL_CONFIG_SLOTS) {
            const selected = parseConfiguredChoice(rowValue(slot));
            if (selected) models[slot] = selected;
          }
          save.mutate({ models });
        }}
      >
        {notice}
        <div className="divide-y divide-border-soft border-y border-border-soft">
          {MODEL_CONFIG_SLOTS.map(slot => {
            const value = rowValue(slot);
            const effectiveSlot = effective[slot];
            const options = buildSlotModelOptions(slot, catalogModels, value.model, acpClients);

            // Resolve which model supplies the thinking candidates: explicit choice first, else inherited effective model.
            const candidateModelId = value.model
              || (effectiveSlot && effectiveSlot.source !== slot ? effectiveSlot.primary.model : undefined);
            const candidateEntry = findCatalogModel(catalogModels, candidateModelId);
            const thinkingCandidates = normalizeThinkingCandidates(candidateEntry?.reasoningEfforts);

            const hasDraft = Object.hasOwn(drafts, slot);
            const rawThinking = isSelectableThinkingLevel(value.reasoningEffort)
              ? value.reasoningEffort
              : (!hasDraft && isSelectableThinkingLevel(effectiveSlot?.primary.reasoningEffort)
                ? effectiveSlot!.primary.reasoningEffort
                : undefined);
            const displayThinking = candidateEntry !== undefined
              ? (thinkingCandidates.length > 0 ? resolveThinkingLevelForModel(rawThinking, thinkingCandidates) : undefined)
              : rawThinking;

            const inheriting = !value.model && effectiveSlot !== undefined && effectiveSlot.source !== slot;
            const inheritedModelLabel = inheriting
              ? formatModelDisplayName(effectiveSlot.primary.model, displayCatalog)
              : '';
            const piDefaultLabel = slot === 'default' && !value.model && piDefaultModel && !isDefaultModelId(piDefaultModel)
              ? formatModelDisplayName(piDefaultModel, displayCatalog)
              : '';

            const placeholder = slot === 'default'
              ? '选择模型'
              : inheriting
                ? inheritedLabel(effectiveSlot.source)
                : '继承默认';

            const rowDisabled = readOnly || save.isPending;
            const canReset = Boolean(value.model);
            const canEditThinking = !rowDisabled && Boolean(candidateModelId)
              && (Boolean(value.model) || (effectiveSlot !== undefined && slotAllowsModel(slot, effectiveSlot.primary.model)));

            return (
              <fieldset
                key={slot}
                id={`setting-models.${slot}`}
                data-model-slot={slot}
                tabIndex={-1}
                aria-label={labels[slot]}
                disabled={rowDisabled}
                className="m-0 flex min-w-0 flex-col gap-2 border-0 bg-transparent p-0 py-3 @md/main:flex-row @md/main:items-center @md/main:justify-between @md/main:gap-4"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-foreground">{labels[slot]}</div>
                  {slot === 'bots' && needsMigration ? (
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      保存时会把旧的单据 Bot / 频道 Bot 配置合并到 Bot。
                    </p>
                  ) : inheriting && inheritedModelLabel ? (
                    <p
                      className="mt-0.5 truncate text-xs text-muted-foreground"
                      title={`${inheritedLabel(effectiveSlot.source)} · ${inheritedModelLabel}`}
                    >
                      {inheritedLabel(effectiveSlot.source)} · {inheritedModelLabel}
                    </p>
                  ) : piDefaultLabel ? (
                    <p
                      className="mt-0.5 truncate text-xs text-muted-foreground"
                      title={`Pi 默认 · ${piDefaultLabel}`}
                    >
                      Pi 默认 · {piDefaultLabel}
                    </p>
                  ) : null}
                </div>
                <div className="flex min-w-0 items-center gap-2 @md/main:shrink-0">
                  <div className="min-w-0 flex-1 @md/main:w-72 @md/main:flex-none">
                    <ModelDropdown
                      slot={slot}
                      value={value.model}
                      options={options}
                      placeholder={placeholder}
                      disabled={rowDisabled}
                      onSelect={nextModelId => handleModelSelect(slot, nextModelId)}
                    />
                  </div>
                  <ThinkingSelect
                    slot={slot}
                    value={displayThinking}
                    candidates={thinkingCandidates}
                    disabled={!canEditThinking}
                    onChange={level => handleThinkingChange(slot, level)}
                  />
                  <div className="flex w-7 shrink-0 items-center justify-center">
                    {canReset && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={slot === 'default' ? '清除默认模型配置' : `恢复${labels[slot]}继承默认`}
                        title={slot === 'default' ? '清除配置' : '恢复继承默认'}
                        disabled={rowDisabled}
                        onClick={() => handleClearSlot(slot)}
                      >
                        <RotateCcw className="size-3.5" />
                      </Button>
                    )}
                  </div>
                </div>
              </fieldset>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="submit"
            disabled={readOnly || save.isPending || refresh.isPending || (!needsMigration && !hasChanges)}
          >
            {save.isPending ? '正在应用…' : 'Apply'}
          </Button>
          {save.isSuccess && <span role="status" className="text-sm text-muted-foreground">已应用</span>}
          {save.isError && <p role="alert" className="text-sm text-destructive">保存失败。{errorMessage(save.error)}</p>}
        </div>
      </form>
    </>
  );
}
