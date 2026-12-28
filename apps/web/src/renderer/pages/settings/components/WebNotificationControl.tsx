import { useEffect, useState, type ReactNode } from 'react';
import { ticketOutcomeLabels } from '@wrenyard/protocol/common';
import { taskFlowLabels, type WebPushDelivery, type WebPushStatus } from '@wrenyard/protocol/web-push';
import { Button } from '@/renderer/components/ui/button';
import { Checkbox } from '@/renderer/components/ui/checkbox';
import { notificationFilters, readWebPushStatus, requestPermission, saveFilters, sendWebPushTest, syncPush, webPermission } from '@/renderer/lib/web-notifications';
import { listen } from '@/renderer/lib/web-transport';

import { NotificationKindSettings } from './NotificationKindSettings';

const notificationKindLabels = {
  ...taskFlowLabels,
  review: '需要你处理',
  'ticket.escalated': '需要处理（升级）',
  'workspace_sync.failed': '工作区同步失败',
  'system.resource_brake': '资源不足，已暂停新任务',
  'system.resource_pressure': '系统性能瓶颈',
  'rsi_update.failed': '更新失败',
  'story.done': ticketOutcomeLabels.story.done,
  'bug.done': ticketOutcomeLabels.bug.done,
  done: '单据完成',
  'bot.alert': 'Bot 主动提醒',
  'channel.bot_message': '频道 Bot 消息',
};
const permissions = { granted: '已允许', denied: '已拒绝', default: '尚未授权', unsupported: '当前浏览器不支持' };
const outcomes = { accepted: '推送服务已接收，请查看系统通知', failed: '推送发送失败', expired: '推送订阅已失效，请关闭后重新开启系统通知', online: '已交给在线页面' };

function lastDelivery(delivery: WebPushDelivery | undefined) {
  if (!delivery) return '暂无记录';
  const event = delivery.kind === 'test' ? '测试通知' : notificationKindLabels[delivery.kind];
  const detail = delivery.status ? `（HTTP ${delivery.status}）` : delivery.code ? `（${delivery.code}）` : '';
  return `${event} · ${outcomes[delivery.outcome]}${detail} · ${new Date(delivery.at).toLocaleTimeString()}`;
}

export function WebNotificationControl({ label = '开启系统通知', reset, enabled, disabled, onChange }: {
  label?: ReactNode; reset?: ReactNode;
  enabled: boolean; disabled: boolean; onChange: (value: boolean) => void;
}) {
  const [filters, setFilters] = useState(notificationFilters);
  const [status, setStatus] = useState<(WebPushStatus & { error?: string }) | undefined>();
  const [permission, setPermission] = useState(webPermission);
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (busy) return;
    let request = 0;
    function refresh() {
      const current = ++request;
      setPermission(webPermission());
      void readWebPushStatus().then(value => {
        if (current !== request) return;
        setStatus(value); setReadError('');
      }, error => {
        if (current !== request) return;
        setStatus(undefined); setReadError(String(error instanceof Error ? error.message : error));
      });
    }
    function storage() { setFilters(notificationFilters()); refresh(); }
    refresh();
    const interval = window.setInterval(refresh, 5000);
    const off = listen('web-push-change', refresh);
    const offOnline = listen<string>('web-push-error', setActionError);
    window.addEventListener('focus', refresh);
    window.addEventListener('storage', storage);
    return () => {
      request++;
      window.clearInterval(interval);
      off(); offOnline();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('storage', storage);
    };
  }, [enabled, busy]);

  async function change(next: ReturnType<typeof notificationFilters>) {
    setBusy(true); setActionError('');
    try {
      saveFilters(next); setFilters(next);
      if (enabled) await syncPush();
    } catch (error) { setActionError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  async function toggle(checked: boolean) {
    setActionError('');
    if (!checked) { onChange(false); return; }
    // Safari requires requesting permission during the original user gesture.
    setBusy(true);
    try { await requestPermission(); onChange(true); }
    catch (error) { setActionError(error instanceof Error ? error.message : String(error)); }
    finally { setPermission(webPermission()); setBusy(false); }
  }

  async function test() {
    setBusy(true); setActionError('');
    try { setStatus(await sendWebPushTest()); }
    catch (error) { setActionError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  const error = actionError || readError || status?.error;
  return <div className="flex w-full flex-col divide-y divide-border text-sm">
    <div className="flex items-center justify-between gap-3 pb-3">
      {label}
      {reset}
      <Checkbox aria-label="开启系统通知" checked={enabled} disabled={busy || disabled} onCheckedChange={checked => void toggle(checked)} />
    </div>
    <NotificationKindSettings filters={filters} disabled={busy || disabled} onChange={next => void change(next)} />
    <div className="flex flex-col items-start gap-3 pt-3 @md/field-group:flex-row @md/field-group:items-center @md/field-group:justify-between">
      <div aria-live="polite" className="min-w-0 space-y-1 text-on-surface-variant">
        <p>浏览器权限 · {permissions[permission]}</p>
        <p>Daemon 订阅 · {status ? status.registered ? '已登记' : '未登记' : '待确认'}</p>
        <p>最近投递 · {lastDelivery(status?.lastDelivery)}</p>
        {error && <p role="status">{error}</p>}
      </div>
      <Button size="sm" variant="outline" disabled={!enabled || disabled || busy} onClick={() => void test()}>发送测试通知</Button>
    </div>
  </div>;
}
