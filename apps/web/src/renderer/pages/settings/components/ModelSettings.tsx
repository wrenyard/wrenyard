import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isReasoningEffort, REASONING_EFFORTS } from '@wrenyard/models';
import {
  LEGACY_BOT_SLOTS, MODEL_CONFIG_SLOTS, type AvailableModelOption, type ModelChoiceConfig, type ModelConfigSlot,
  type ModelSettingsSetParams,
} from '@wrenyard/protocol';
import { NodeDot, RPC_UNREACHABLE } from '@/renderer/components/node-dot';
import { Button } from '@/renderer/components/ui/button';
import { Input } from '@/renderer/components/ui/input';
import { NO_NODE } from '@/renderer/lib/connection-profiles';
import { shell } from '@/renderer/lib/desktop';
import { formatNodeRoute } from '@/renderer/lib/format';
import { nodeKey } from '@/renderer/lib/node-identity';
import { transport, type NodeState } from '@/renderer/lib/node-transport';
import { modelSettingsQuery, useDevices } from '@/renderer/lib/queries';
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

const endpointPresets = [
  { label: 'OpenRouter', url: 'https://openrouter.ai/api/v1' },
  { label: 'OpenAI', url: 'https://api.openai.com/v1' },
  { label: 'Ollama', url: 'http://127.0.0.1:11434/v1' },
  { label: '自定义 OpenAI 兼容端点', url: '' },
];

function ModelEndpointSettings({ target }: { target: string }) {
  const client = useQueryClient();
  const queryKey = ['config', 'endpoint', target] as const;
  const endpoint = shell.config.models.endpoint;
  const query = useQuery({ queryKey, queryFn: () => endpoint.get({ nodeKey: target }) });
  const [draft, setDraft] = useState<string>();
  const [pending, setPending] = useState<'test' | 'set'>();
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const password = useRef<HTMLInputElement>(null);
  if (query.isError) return <div role="alert" className="flex items-center gap-3 text-sm">
    无法读取模型端点。{errorMessage(query.error)}<Button type="button" variant="outline" onClick={() => void query.refetch()}>重试</Button>
  </div>;
  if (!query.data) return <p role="status" className="text-sm text-muted-foreground">正在读取模型端点…</p>;
  const url = draft ?? query.data.url;
  const configured = query.data.tokenConfigured && url.trim().replace(/\/+$/, '') === query.data.url;
  function changeUrl(next: string) {
    setDraft(next);
    setFeedback(undefined);
  }
  async function submit(action: 'test' | 'set') {
    if (pending || !url.trim()) return;
    // Keep credentials out of query keys, mutation variables and browser preferences.
    const token = password.current?.value.trim();
    const params = { nodeKey: target, url: url.trim(), ...(token && { token }) };
    setPending(action);
    setFeedback(undefined);
    try {
      if (action === 'test') {
        const models = await endpoint.test(params);
        setFeedback({ text: `连接成功，获取到 ${models.length} 个模型` });
      } else {
        const saved = await endpoint.set(params);
        if (password.current) password.current.value = '';
        await client.cancelQueries({ queryKey });
        client.setQueryData(queryKey, saved);
        setDraft(undefined);
        const modelsKey = [...modelSettingsQuery.queryKey, target];
        await client.cancelQueries({ queryKey: modelsKey });
        await client.invalidateQueries({ queryKey: modelsKey });
        const primary = transport.primary();
        if (primary && nodeKey(primary) === target) void client.invalidateQueries({ queryKey: modelSettingsQuery.queryKey, exact: true });
        setFeedback({ text: '模型端点已保存' });
      }
    } catch (error) {
      const code = (error as { code?: string })?.code;
      const text = code === 'invalid_endpoint_url' ? '请输入有效的 Base URL。仅回环地址允许使用 HTTP。'
        : code === 'endpoint_token_required' ? '请填写该端点的 Bearer Token。'
        : action === 'test' ? '连接失败，请检查 Base URL、Token 和 /models 接口。' : '模型端点保存失败，请重试。';
      setFeedback({ text, error: true });
    } finally {
      setPending(undefined);
    }
  }
  return <section aria-label="模型端点" className="grid min-w-0 gap-3 rounded-lg border border-border/55 bg-surface-container-low/90 p-4">
    <h2 className="text-base font-semibold">模型端点</h2>
    <div className="grid gap-3 @md/main:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
      <label className="grid min-w-0 gap-1 text-sm">提供商
        <select className={selectClass} disabled={!!pending} value={endpointPresets.find(preset => preset.url === url)?.url ?? ''}
          onChange={event => changeUrl(event.target.value)}>
          {endpointPresets.map(preset => <option key={preset.label} value={preset.url}>{preset.label}</option>)}
        </select>
      </label>
      <label className="grid min-w-0 gap-1 text-sm">Base URL
        <Input type="url" autoComplete="off" disabled={!!pending} placeholder="https://example.com/v1" value={url}
          onChange={event => changeUrl(event.target.value)} />
      </label>
    </div>
    <label className="grid min-w-0 gap-1 text-sm">Bearer Token{configured && '（已配置）'}
      <Input key={url} ref={password} type="password" autoComplete="off" disabled={!!pending}
        placeholder={configured ? '留空保留现有 Token' : '本机 Ollama 可留空'} onChange={() => setFeedback(undefined)} />
    </label>
    <p className="text-sm text-muted-foreground">远程端点必须使用 HTTPS。更换地址后需重新填写 Token。</p>
    <div className="flex flex-wrap items-center gap-3">
      <Button type="button" variant="outline" disabled={!!pending || !url.trim()} onClick={() => void submit('test')}>
        {pending === 'test' ? '正在测试…' : '测试连接'}
      </Button>
      <Button type="button" disabled={!!pending || !url.trim()} onClick={() => void submit('set')}>
        {pending === 'set' ? '正在保存…' : '保存'}
      </Button>
      {feedback && <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}>{feedback.text}</p>}
    </div>
  </section>;
}

export function ModelSettings({ active }: { active: boolean }) {
  const { nodes, settled } = useDevices();
  const [selectedKey, setSelectedKey] = useState<string>();
  const selected = nodes.find(node => nodeKey(node) === selectedKey) ?? transport.primary() ?? nodes[0];
  // Keep the initial target selected even if it goes offline or another route becomes primary.
  useEffect(() => {
    if (active && settled && selected) setSelectedKey(nodeKey(selected));
  }, [active, settled, selected]);

  if (!settled || !selected) return <p role="status" className="text-sm text-muted-foreground">
    {settled ? NO_NODE : '正在查找节点…'}
  </p>;
  return <div className="grid min-w-0 gap-4">
    <div className="grid gap-2">
      <h2 className="text-sm font-medium">节点环境</h2>
      <div role="group" aria-label="节点环境" className="flex flex-wrap gap-2">
        {nodes.map(node => {
          const duplicate = nodes.some(other => other !== node && other.name === node.name);
          const status = node.rpcUnreachable ? RPC_UNREACHABLE : '在线';
          const route = node.route === 'mesh' ? 'Mesh 转发' : formatNodeRoute(node);
          return <Button key={nodeKey(node)} type="button" variant={node === selected ? 'default' : 'outline'}
            className="max-w-full" aria-pressed={node === selected} onClick={() => setSelectedKey(nodeKey(node))}>
            <NodeDot online={node.online} rpcUnreachable={node.rpcUnreachable} />
            <span className="truncate" title={node.name}>{node.name}</span>
            {duplicate && node.nodeId && <span className="font-mono text-xs">{node.nodeId.slice(0, 8)}</span>}
            <span className="text-xs">{node.online && node.route ? `${status} · ${route}` : route}</span>
          </Button>;
        })}
      </div>
      <p className="text-sm break-all text-muted-foreground">保存仅对 {selected.name} 生效。{nodes.length > 1 && '切换节点会清除未保存的更改。'}</p>
    </div>
    {active && selected.online && !selected.rpcUnreachable && <ModelEndpointSettings key={`endpoint:${nodeKey(selected)}`} target={nodeKey(selected)} />}
    <NodeModelSettings key={nodeKey(selected)} node={selected} active={active} />
  </div>;
}

function NodeModelSettings({ node, active }: { node: NodeState; active: boolean }) {
  const client = useQueryClient();
  const key = nodeKey(node);
  const queryKey = [...modelSettingsQuery.queryKey, key] as const;
  const reachable = node.online && !node.rpcUnreachable;
  const query = useQuery({ queryKey, queryFn: () => shell.config.models.get({ nodeKey: key }), enabled: active && reachable });
  const [drafts, setDrafts] = useState<Partial<Record<ModelConfigSlot, ModelChoiceConfig>>>({});
  const save = useMutation({
    mutationFn: (params: ModelSettingsSetParams) => shell.config.models.set({ ...params, nodeKey: key }),
    onSuccess: async snapshot => {
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, snapshot);
      const primary = transport.primary();
      if (primary && nodeKey(primary) === key) void client.invalidateQueries({ queryKey: modelSettingsQuery.queryKey, exact: true });
      setDrafts({});
    },
  });
  const readOnly = !reachable || query.isError;
  const notice = readOnly && <div className="flex flex-wrap items-center gap-3 text-sm" role="alert">
    <p>{!node.online ? '节点已离线' : node.rpcUnreachable ? RPC_UNREACHABLE : '无法读取模型配置'}，暂时无法编辑或保存。
      {reachable && errorMessage(query.error)}</p>
    <Button type="button" variant="outline" onClick={() => void (node.online ? query.refetch() : transport.refresh())}>重试</Button>
  </div>;
  if (!query.data) return notice || <p role="status" className="text-sm text-muted-foreground">正在读取模型配置…</p>;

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
    if (readOnly || save.isPending) return;
    const models: ModelSettingsSetParams['models'] = {};
    for (const slot of MODEL_CONFIG_SLOTS) {
      const selected = configuredChoice(rowValue(slot));
      if (selected) models[slot] = selected;
    }
    save.mutate({ models });
  }}>
    {notice}
    {MODEL_CONFIG_SLOTS.map(slot => {
      const value = rowValue(slot);
      const selected = effective[slot];
      return <fieldset key={slot} id={`setting-models.${slot}`} tabIndex={-1} aria-label={labels[slot]}
        className="min-w-0 space-y-3 rounded-lg border border-border/55 bg-surface-container-low/90 p-4" disabled={readOnly || save.isPending}>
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
      <Button type="submit" disabled={readOnly || save.isPending || (!needsMigration && !Object.keys(drafts).length)}>
        {save.isPending ? '正在保存…' : '保存模型配置'}
      </Button>
      {save.isSuccess && <span role="status" className="text-sm text-muted-foreground">已保存</span>}
      {save.isError && <p role="alert" className="text-sm text-destructive">保存失败。{errorMessage(save.error)}</p>}
    </div>
  </form>;
}
