import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import {
  type ConnectorDeleteParams, type ConnectorListResult, type ConnectorMember,
  type ConnectorRecord, type ConnectorSaveParams, type ConnectorSetEnabledParams,
} from '@wrenyard/protocol/agent';
import { confirm } from '@/renderer/components/confirm-host';
import { QueryError } from '@/renderer/components/query-error';
import { StatusLabel } from '@/renderer/components/status-label';
import { Button } from '@/renderer/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/renderer/components/ui/card';
import { Input } from '@/renderer/components/ui/input';
import {
  connectorCredentialFields, connectorPlatforms, connectorStatusLine, connectorStatusView,
  credentialFieldLabel, platformLabel,
} from '@/renderer/lib/connector-labels';
import { agentRequest } from '@/renderer/lib/desktop';
import { errorMessage } from '../model/settings.js';
import { selectClass } from './ModelSettings.js';

const connectorsKey = ['connectors'] as const;

/** What the add and edit form holds. Credential values live here only and are gone once the form closes. */
interface ConnectorForm {
  platform: string;
  /** Empty: every sender wakes the Bot. */
  members: ConnectorMember[];
  enabled: boolean;
  /** Typed credential values; a blank field keeps the stored value. */
  credentials: Record<string, string>;
}

function emptyForm(): ConnectorForm {
  return {
    platform: connectorPlatforms()[0]!,
    members: [],
    enabled: true,
    credentials: {},
  };
}

function formOf(connector: ConnectorRecord): ConnectorForm {
  return {
    platform: connector.platform,
    members: connector.members.map(member => ({ ...member })),
    enabled: connector.enabled,
    credentials: {},
  };
}

/** The save request of one form: blank credentials are left out, so they keep the stored values. */
function buildSaveParams(form: ConnectorForm, botId: string, editingId: string | undefined): ConnectorSaveParams {
  const credentials: Record<string, string> = {};
  for (const [key, value] of Object.entries(form.credentials)) {
    if (value.trim() !== '') credentials[key] = value.trim();
  }
  return {
    ...(editingId === undefined ? {} : { id: editingId }),
    platform: form.platform,
    botId,
    members: form.members.map(member => ({ id: member.id.trim(), displayName: member.displayName.trim() })),
    enabled: form.enabled,
    ...(Object.keys(credentials).length === 0 ? {} : { credentials }),
  };
}

/** What keeps a form from being submitted, in the user's words; empty when it can be saved. */
function formProblem(form: ConnectorForm, editing: boolean): string {
  if (form.members.some(member => member.id.trim() === '' || member.displayName.trim() === '')) return '请填写每个成员的 ID 和显示名，或删掉这一行。';
  if (editing) return '';
  const missing = connectorCredentialFields(form.platform).filter(field => field.required && (form.credentials[field.key]?.trim() ?? '') === '');
  return missing.length > 0 ? `请填写${missing[0]!.label}。` : '';
}

function credentialsText(connector: ConnectorRecord): string {
  const fields = Object.entries(connector.credentialsConfigured);
  if (fields.length === 0) return '未配置';
  return fields.map(([key, configured]) => `${credentialFieldLabel(connector.platform, key)}${configured ? ' 已配置' : ' 未配置'}`).join('、');
}

function membersText(members: readonly ConnectorMember[]): string {
  return members.length === 0 ? '不限' : members.map(member => `${member.displayName} (${member.id})`).join('、');
}

interface FormState {
  /** The connector being edited; undefined while adding one. */
  editing?: ConnectorRecord;
  values: ConnectorForm;
}

export function ConnectorsSection(props: { botId: string }) {
  const cache = useQueryClient();
  const list = useQuery({
    queryKey: connectorsKey,
    queryFn: () => agentRequest('connector.list'),
    // A connecting connector settles within seconds, so the status line follows it closely; afterwards a slow poll is enough.
    refetchInterval: query => (query.state.data?.connectors.some(connector => connector.status === 'connecting') ? 1000 : 3000),
  });
  const connectors = (list.data?.connectors ?? []).filter(connector => connector.botId === props.botId);
  const [form, setForm] = useState<FormState | null>(null);
  const [problem, setProblem] = useState('');

  const store = (record: ConnectorRecord) => cache.setQueryData<ConnectorListResult>(connectorsKey, current => ({
    connectors: current?.connectors.some(connector => connector.id === record.id)
      ? current.connectors.map(connector => (connector.id === record.id ? record : connector))
      : [...(current?.connectors ?? []), record],
  }));
  const save = useMutation({
    mutationFn: (params: ConnectorSaveParams) => agentRequest('connector.save', params),
    onSuccess: ({ connector }) => { store(connector); setForm(null); },
  });
  const toggle = useMutation({
    mutationFn: (params: ConnectorSetEnabledParams) => agentRequest('connector.setEnabled', params),
    onSuccess: ({ connector }) => store(connector),
  });
  const remove = useMutation({
    mutationFn: (params: ConnectorDeleteParams) => agentRequest('connector.delete', params),
    onSuccess: (_result, params) => cache.setQueryData<ConnectorListResult>(connectorsKey, current => ({
      connectors: current?.connectors.filter(connector => connector.id !== params.id) ?? [],
    })),
  });

  const open = (state: FormState) => { setProblem(''); setForm(state); };
  /** Every edit clears the last form problem; the next submit checks the form again. */
  const patch = (values: ConnectorForm) => { setProblem(''); setForm(current => (current === null ? current : { ...current, values })); };

  const requestRemove = (connector: ConnectorRecord): void => {
    void confirm({
      title: `删除 ${platformLabel(connector.platform)} 连接？`,
      description: '删除后该平台的消息不再进入工坊，已保存的凭据会一并清除。',
      confirmLabel: '删除',
      destructive: true,
    }).then((confirmed) => { if (confirmed) remove.mutate({ id: connector.id }); });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!form || save.isPending) return;
    const issue = formProblem(form.values, form.editing !== undefined);
    if (issue !== '') { setProblem(issue); return; }
    save.mutate(buildSaveParams(form.values, props.botId, form.editing?.id));
  };

  // A stored platform outside the offered ones (e.g. the simulated one) stays selectable so the entry can still be edited.
  const platformOptions = form === null || connectorPlatforms().includes(form.values.platform)
    ? connectorPlatforms() : [form.values.platform, ...connectorPlatforms()];

  return (
    <Card data-section="external-connectors">
      <CardHeader>
        <CardTitle>外部连接</CardTitle>
        <CardDescription>把 Telegram 或企业微信账号接到这个 Bot，消息按它自己的权限处理。凭据只保存在本机，保存后立即生效。</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {list.isError && <QueryError query={list} title="外部连接" />}
        {list.isPending && <p className="text-sm text-muted-foreground">正在加载外部连接…</p>}
        {list.isSuccess && connectors.length === 0 && form === null && (
          <p className="text-sm text-muted-foreground">还没有外部连接。</p>
        )}
        {connectors.length > 0 && (
          <div className="divide-y divide-border">
            {connectors.map((connector) => {
              const status = connectorStatusView(connector.status);
              // The switch shows the chosen state at once and falls back if the daemon refuses it.
              const toggling = toggle.isPending && toggle.variables.id === connector.id;
              const enabled = toggling ? toggle.variables.enabled : connector.enabled;
              return (
                <div key={connector.id} data-connector-id={connector.id} className="flex flex-col gap-1.5 py-2.5 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium">{platformLabel(connector.platform)}</span>
                      <span className="font-mono text-xs text-muted-foreground">{connector.id}</span>
                    </div>
                    <div className="flex items-center gap-1">
                      <label className="mr-1 flex items-center gap-1.5 text-xs">
                        <input type="checkbox" aria-label={`启用 ${platformLabel(connector.platform)} 连接`} className="size-3.5 accent-primary"
                          checked={enabled} disabled={toggle.isPending}
                          onChange={event => toggle.mutate({ id: connector.id, enabled: event.target.checked })} />
                        启用
                      </label>
                      <Button variant="ghost" size="xs" onClick={() => open({ editing: connector, values: formOf(connector) })}>编辑</Button>
                      <Button variant="ghost" size="xs" className="text-destructive" disabled={remove.isPending} onClick={() => requestRemove(connector)}>删除</Button>
                    </div>
                  </div>
                  <p role="status" className="text-xs">
                    <StatusLabel tone={status.tone} label={connectorStatusLine(connector.status, connector.reason, connector.account)} />
                  </p>
                  <p className="text-xs text-muted-foreground">
                    凭据：{credentialsText(connector)}
                    {' · 成员：'}{membersText(connector.members)}
                  </p>
                  {connector.lastRejectedMemberId && (
                    <p className="text-xs text-muted-foreground">
                      最近被拒成员标识：
                      <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">{connector.lastRejectedMemberId}</code>
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {toggle.isError && <p role="alert" className="text-xs text-destructive">更新启用状态失败。{errorMessage(toggle.error)}</p>}
        {remove.isError && <p role="alert" className="text-xs text-destructive">删除失败。{errorMessage(remove.error)}</p>}
        {form === null ? (
          <div>
            <Button variant="outline" size="sm" onClick={() => open({ values: emptyForm() })}>添加外部连接</Button>
          </div>
        ) : (
          <form aria-label={form.editing === undefined ? '添加外部连接' : '编辑外部连接'} onSubmit={submit}
            className="flex flex-col gap-3 rounded-lg border border-border/55 bg-surface-container-low/90 p-4">
              <label className="grid min-w-0 gap-1 text-sm">
                平台
                <select className={selectClass} aria-label="平台" value={form.values.platform} disabled={form.editing !== undefined}
                  onChange={event => patch({ ...form.values, platform: event.target.value, credentials: {} })}>
                  {platformOptions.map(platform => <option key={platform} value={platform}>{platformLabel(platform)}</option>)}
                </select>
              </label>
              {connectorCredentialFields(form.values.platform).map((field) => {
                const configured = form.editing?.credentialsConfigured[field.key] === true;
                return (
                  <label key={field.key} className="grid min-w-0 gap-1 text-sm">
                    <span>
                      {field.label}
                      {form.editing !== undefined && (
                        <span className="ml-2 text-xs font-normal text-muted-foreground">{configured ? '已配置' : '未配置'}</span>
                      )}
                    </span>
                    <Input type={field.secret ? 'password' : 'text'} autoComplete="off" value={form.values.credentials[field.key] ?? ''}
                      placeholder={configured ? '留空保持不变' : field.required ? '必填' : '可选'}
                      aria-label={field.label}
                      onChange={event => patch({ ...form.values, credentials: { ...form.values.credentials, [field.key]: event.target.value } })} />
                    {field.hint && <span className="text-xs font-normal text-muted-foreground">{field.hint}</span>}
                  </label>
                );
              })}
              <fieldset className="flex flex-col gap-1.5">
                <legend className="mb-1 text-sm">成员名单（可选）</legend>
                <p className="text-xs text-muted-foreground">留空时不限制发信人；填写后只有名单内的人能唤醒 Bot。</p>
                {form.values.members.map((member, index) => (
                  <div key={index} className="flex gap-2">
                    <Input aria-label={`成员 ${index + 1} 的 ID`} placeholder="平台用户 ID" className="max-w-56" value={member.id}
                      onChange={event => patch({ ...form.values, members: form.values.members.map((item, at) => (at === index ? { ...item, id: event.target.value } : item)) })} />
                    <Input aria-label={`成员 ${index + 1} 的显示名`} placeholder="显示名" value={member.displayName}
                      onChange={event => patch({ ...form.values, members: form.values.members.map((item, at) => (at === index ? { ...item, displayName: event.target.value } : item)) })} />
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={`删除成员 ${index + 1}`}
                      onClick={() => patch({ ...form.values, members: form.values.members.filter((_item, at) => at !== index) })}><X /></Button>
                  </div>
                ))}
                <div>
                  <Button type="button" variant="outline" size="xs"
                    onClick={() => patch({ ...form.values, members: [...form.values.members, { id: '', displayName: '' }] })}>添加成员</Button>
                </div>
              </fieldset>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" className="size-4 accent-primary" checked={form.values.enabled}
                  onChange={event => patch({ ...form.values, enabled: event.target.checked })} />
                启用这个连接
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" size="sm" disabled={save.isPending}>{save.isPending ? '正在保存…' : '保存'}</Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => setForm(null)}>取消</Button>
                {problem !== '' && <p role="alert" className="text-xs text-destructive">{problem}</p>}
                {save.isError && <p role="alert" className="text-xs text-destructive">保存失败。{errorMessage(save.error)}</p>}
              </div>
            </form>
        )}
      </CardContent>
    </Card>
  );
}
