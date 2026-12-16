import { notificationKindGroups, notificationKinds, type NotificationKind } from '@wrenyard/protocol/web-push';
import { Switch } from '@/renderer/components/ui/switch';

const groups: { title: string; description: string; kinds: readonly NotificationKind[] }[] = [
  { title: '需要我决策', description: '决策卡弹出、单据升级需拍板或系统异常需处理时提醒', kinds: notificationKindGroups.decisions },
  { title: '单据动态', description: '单据完成、进入待验收或阻塞时提醒', kinds: notificationKindGroups.tickets },
  { title: 'Bot 与频道动态', description: '频道中 Bot 回复或汇报进展时提醒', kinds: notificationKindGroups.channel },
];

export function NotificationKindSettings({ filters, disabled, onChange }: {
  filters: readonly NotificationKind[]; disabled: boolean; onChange: (filters: NotificationKind[]) => void;
}) {
  return <div role="group" aria-label="通知类型" className="w-full divide-y divide-border">
    {groups.map(({ title, description, kinds }) => <label key={title} className="flex items-center justify-between gap-3 py-2">
      <span className="grid gap-0.5">
        <span className="font-medium">{title}</span>
        <span className="text-xs text-muted-foreground">{description}</span>
      </span>
      <Switch aria-label={title} disabled={disabled} checked={kinds.every(kind => filters.includes(kind))}
        onCheckedChange={checked => onChange(notificationKinds.filter(kind => kinds.includes(kind) ? checked : filters.includes(kind)))} />
    </label>)}
  </div>;
}
