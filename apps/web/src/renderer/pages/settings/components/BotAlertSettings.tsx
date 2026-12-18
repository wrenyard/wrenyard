import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BotAlertUpdate } from '@wrenyard/protocol/agent';
import { QueryError } from '@/renderer/components/query-error';
import { Button } from '@/renderer/components/ui/button';
import { Input } from '@/renderer/components/ui/input';
import { Switch } from '@/renderer/components/ui/switch';
import { connectorStatusLine, platformLabel } from '@/renderer/lib/connector-labels';
import { agentRequest } from '@/renderer/lib/desktop';

const alertsKey = ['bot-alerts'] as const;

function ChannelSwitch({ title, detail, checked, disabled, onChange }: {
  title: string; detail: string; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void;
}) {
  return <label className="flex items-center justify-between gap-3 py-2">
    <span className="grid min-w-0 gap-0.5 break-words">
      <span className="font-medium">{title}</span>
      <span className="text-xs text-muted-foreground">{detail}</span>
    </span>
    <Switch aria-label={title} checked={checked} disabled={disabled} onCheckedChange={onChange} />
  </label>;
}

export function BotAlertSettings() {
  const client = useQueryClient();
  const settings = useQuery({ queryKey: alertsKey, queryFn: () => agentRequest('agent.alerts.get') });
  const list = useQuery({ queryKey: ['connectors'], queryFn: () => agentRequest('connector.list') });
  const [draft, setDraft] = useState('');
  const url = draft.trim();
  const test = useMutation({ mutationFn: () => agentRequest('agent.alerts.testBark', url ? { url } : {}) });
  const save = useMutation({
    mutationFn: (change: BotAlertUpdate) => agentRequest('agent.alerts.set', change),
    gcTime: 0,
    onSuccess: (data, change) => {
      client.setQueryData(alertsKey, data);
      if ('barkUrl' in change) { setDraft(''); test.reset(); }
    },
  });
  if (settings.isError) return <QueryError query={settings} title="无法读取告警设置" />;
  if (settings.isPending) return <p className="text-sm text-muted-foreground">正在读取告警设置…</p>;

  const { app, connectors, barkConfigured, barkEnabled } = settings.data;
  const busy = save.isPending || test.isPending;
  const parsedUrl = url ? URL.parse(url) : null;
  const loopback = parsedUrl && (parsedUrl.hostname === 'localhost' || parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === '[::1]');
  const invalid = !!url && (!parsedUrl || !!parsedUrl.username || !!parsedUrl.password || (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && loopback)));
  return <div className="w-full text-sm">
    <div className="divide-y divide-border">
      <ChannelSwitch title="Wrenyard 应用推送" detail="在已开启系统通知的 Web 和 iOS 设备上接收。"
        checked={app} disabled={busy} onChange={app => save.mutate({ app })} />
      {list.isError && <QueryError query={list} title="无法读取外部连接" />}
      {list.isPending && <p className="py-2 text-xs text-muted-foreground">正在读取外部连接…</p>}
      {list.data?.connectors.length === 0 && <p className="py-2 text-xs text-muted-foreground">暂无外部连接。可在 Bot 设置中添加企业微信或 Telegram。</p>}
      {list.data?.connectors.map(connector => {
        const { id, platform, botId, members, enabled, status, account } = connector;
        const connection = enabled ? connectorStatusLine(status, undefined, account) : '连接已停用';
        const recipients = members.length ? `${members.length} 名接收成员` : '请在 Bot 外部连接中添加接收成员';
        return <ChannelSwitch key={id} title={`${platformLabel(platform)} · ${id}`} detail={`${botId} · ${connection} · ${recipients}`}
          checked={connectors[id] === true} disabled={busy} onChange={enabled => save.mutate({ connectorId: id, enabled })} />;
      })}
      <ChannelSwitch title="Bark 推送" detail={barkConfigured ? '地址已保存在本机。关闭推送会保留地址。' : '可选，填写本机 Bark 推送地址后保存并开启。'}
        checked={barkEnabled} disabled={busy || !barkConfigured} onChange={barkEnabled => save.mutate({ barkEnabled })} />
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <Input aria-label="Bark 推送地址" className="min-w-0 flex-[1_1_14rem]" type="password" autoComplete="off"
        placeholder={barkConfigured ? '输入新地址以替换' : 'Bark 推送地址（含设备密钥）'} value={draft} disabled={busy}
        aria-invalid={invalid} onChange={event => { setDraft(event.target.value); test.reset(); save.reset(); }} />
      <Button size="sm" variant="outline" disabled={busy || invalid || !url} onClick={() => save.mutate({ barkUrl: url })}>保存并开启</Button>
      <Button size="sm" variant="outline" disabled={busy || invalid || (!url && !barkConfigured)} onClick={() => test.mutate()}>
        {test.isPending ? '测试中…' : '测试推送'}
      </Button>
      {barkConfigured && <Button size="sm" variant="ghost" disabled={busy} onClick={() => save.mutate({ barkUrl: '' })}>清空地址</Button>}
    </div>
    {invalid && <p role="alert" className="mt-2 text-xs text-destructive">请输入完整的 HTTP 或 HTTPS 地址。</p>}
    {save.isError && <p role="alert" className="mt-2 text-xs text-destructive">保存失败，请检查设置并重试。</p>}
    {test.isError && <p role="alert" className="mt-2 text-xs text-destructive">测试失败，请检查 Bark 地址和网络连接。</p>}
    {test.isSuccess && <p role="status" className="mt-2 text-xs">测试通知已发送，请在 Bark 中查看。</p>}
  </div>;
}
