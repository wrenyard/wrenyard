import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isReasoningEffort, REASONING_EFFORTS } from '@wrenyard/models';
import {
  LEGACY_BOT_SLOTS, MODEL_CONFIG_SLOTS, type AvailableModelOption, type ModelChoiceConfig, type ModelConfigSlot,
  type ModelSettingsSetParams,
} from '@wrenyard/protocol';
import { Button } from '@/renderer/components/ui/button';
import { shell } from '@/renderer/lib/desktop';
import { modelSettingsQuery } from '@/renderer/lib/queries';
import { errorMessage } from '../model/settings';

/** Slot titles. */
const labels: Record<ModelConfigSlot, string> = {
  default: '默认', worker: 'Worker', reviewer: '评审员', planner: '规划员', bots: 'Bot',
};

/** The slot an effective model is inherited from: 继承默认, 继承 Bot. */
function inheritedLabel(source: ModelConfigSlot): string {
  return /^[A-Za-z]/.test(labels[source]) ? `继承 ${labels[source]}` : `继承${labels[source]}`;
}

const effortLabels = {
  none: '关闭', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高', default: '由模型决定',
} as const;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function configuredChoice(value: unknown): ModelChoiceConfig | undefined {
  const { model, reasoningEffort, vision } = object(value);
  if (typeof model !== 'string' || !model.trim()) return undefined;
  if (reasoningEffort !== undefined && !isReasoningEffort(reasoningEffort)) return undefined;
  return { model: model.trim(), ...(isReasoningEffort(reasoningEffort) && { reasoningEffort }),
    ...(typeof vision === 'boolean' && { vision }) };
}

/** The settings forms share one look for native select boxes. */
export const selectClass = 'h-8 w-full min-w-0 rounded-lg border border-border/60 bg-surface-container-low/80 px-2.5 text-sm outline-none focus-visible:ring-3 focus-visible:ring-primary/20 disabled:opacity-50';

export interface SelectModelOption {
  value: string;
  label: string;
}

export function emptyModelLabel(slot: ModelConfigSlot): string {
  return slot === 'default' ? '未配置' : '继承默认';
}

export function formatAvailableModelLabel(model: AvailableModelOption): string {
  const name = model.displayName.trim();
  return name && name !== model.id ? `${name} (${model.id})` : model.id;
}

export function buildModelSelectOptions(
  availableModels: readonly AvailableModelOption[],
  currentModel: string,
): SelectModelOption[] {
  const options = availableModels.map(model => ({
    value: model.id,
    label: formatAvailableModelLabel(model),
  }));
  const current = currentModel.trim();
  if (current && !options.some(option => option.value === current)) {
    options.unshift({ value: current, label: `${current}（当前配置）` });
  }
  return options;
}

/** One slot row: the model, its reasoning effort and whether it supports images. */
function ChoiceFields({ value, availableModels, emptyLabel, onChange }: {
  value: ModelChoiceConfig;
  availableModels: readonly AvailableModelOption[];
  emptyLabel: string;
  onChange: (value: ModelChoiceConfig) => void;
}) {
  const options = buildModelSelectOptions(availableModels, value.model);
  return <div className="grid gap-3 @md/main:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
    <label className="grid min-w-0 gap-1 text-sm">
      模型
      <select className={selectClass} value={value.model}
        onChange={event => onChange({ ...value, model: event.target.value })}>
        <option value="">{emptyLabel}</option>
        {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
    <label className="grid min-w-0 gap-1 text-sm">
      推理强度
      <select className={selectClass} value={value.reasoningEffort ?? ''} disabled={!value.model.trim()}
        onChange={event => {
          const effort = event.target.value;
          onChange({ ...value, reasoningEffort: isReasoningEffort(effort) ? effort : undefined });
        }}>
        <option value="">默认强度</option>
        {REASONING_EFFORTS.map(effort => <option key={effort} value={effort}>{effortLabels[effort]}</option>)}
      </select>
    </label>
    <label className="grid min-w-0 gap-1 text-sm">
      图片支持
      <select className={selectClass} value={value.vision === undefined ? '' : String(value.vision)} disabled={!value.model.trim()}
        onChange={event => onChange({ ...value, vision: event.target.value === '' ? undefined : event.target.value === 'true' })}>
        <option value="">由模型决定</option>
        <option value="true">支持图片</option>
        <option value="false">仅文本</option>
      </select>
    </label>
  </div>;
}

export function ModelSettings({ active }: { active: boolean }) {
  const client = useQueryClient();
  const query = useQuery({ ...modelSettingsQuery, enabled: active });
  const [drafts, setDrafts] = useState<Partial<Record<ModelConfigSlot, ModelChoiceConfig>>>({});
  const save = useMutation({
    mutationFn: (params: ModelSettingsSetParams) => shell.config.models.set(params),
    onSuccess: async snapshot => {
      await client.cancelQueries({ queryKey: modelSettingsQuery.queryKey });
      client.setQueryData(modelSettingsQuery.queryKey, snapshot);
      setDrafts({});
    },
  });
  if (!query.data) return query.isError ? <div className="flex flex-wrap items-center gap-3" role="alert">
    <p>无法读取模型配置。{errorMessage(query.error)}</p>
    <Button variant="outline" onClick={() => void query.refetch()}>重试</Button>
  </div> : <p role="status" className="text-sm text-muted-foreground">正在读取模型配置…</p>;

  const { slots, effective } = query.data;
  const availableModels = query.data.availableModels ?? [];
  const needsMigration = LEGACY_BOT_SLOTS.some(slot => Object.hasOwn(slots, slot));
  // The retired keys merge into the Bot slot on save, in this order: the row shows what saving keeps.
  const mergedBot = needsMigration ? LEGACY_BOT_SLOTS.map(slot => configuredChoice(slots[slot])).find(Boolean) : undefined;
  const rowValue = (slot: ModelConfigSlot) => drafts[slot] ?? configuredChoice(slots[slot]) ?? (slot === 'bots' ? mergedBot : undefined) ?? { model: '' };
  const updateRow = (slot: ModelConfigSlot, next: ModelChoiceConfig) => {
    if (save.isSuccess || save.isError) save.reset();
    setDrafts(current => ({ ...current, [slot]: next }));
  };

  return <form className="grid gap-4" onSubmit={event => {
    event.preventDefault();
    const models: ModelSettingsSetParams['models'] = {};
    for (const slot of MODEL_CONFIG_SLOTS) {
      const selected = configuredChoice(rowValue(slot));
      if (selected) models[slot] = selected;
    }
    save.mutate({ models });
  }}>
    {MODEL_CONFIG_SLOTS.map(slot => {
      const value = rowValue(slot);
      const selected = effective[slot];
      return <fieldset key={slot} id={`setting-models.${slot}`} tabIndex={-1} aria-label={labels[slot]}
        className="min-w-0 space-y-3 rounded-lg border border-border/55 bg-surface-container-low/90 p-4" disabled={save.isPending}>
        <div>
          <h2 className="text-base font-semibold">{labels[slot]}</h2>
          {selected ? <p className="break-all text-sm text-muted-foreground">
            生效模型 <span className="font-medium text-foreground">{selected.primary.model}</span> · {selected.source === slot ? '此槽位配置' : inheritedLabel(selected.source)} · {effortLabels[selected.primary.reasoningEffort]}
            {selected.primary.vision !== undefined && (selected.primary.vision ? ' · 支持图片' : ' · 仅文本')}
          </p> : <p className="text-sm text-muted-foreground">缺少模型配置</p>}
          {slot === 'bots' && needsMigration && <p className="text-sm text-muted-foreground">保存时会把旧的单据 Bot / 频道 Bot 配置合并到 Bot。</p>}
        </div>
        <ChoiceFields value={value} availableModels={availableModels} emptyLabel={emptyModelLabel(slot)}
          onChange={next => updateRow(slot, next)} />
      </fieldset>;
    })}
    <div className="flex flex-wrap items-center gap-3">
      <Button type="submit" disabled={save.isPending || (!needsMigration && !Object.keys(drafts).length)}>
        {save.isPending ? '正在保存…' : '保存模型配置'}
      </Button>
      {save.isSuccess && <span role="status" className="text-sm text-muted-foreground">已保存</span>}
      {save.isError && <p role="alert" className="text-sm text-destructive">保存失败。{errorMessage(save.error)}</p>}
    </div>
  </form>;
}
