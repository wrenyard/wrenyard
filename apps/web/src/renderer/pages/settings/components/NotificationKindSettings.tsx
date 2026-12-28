import { notificationKindGroups, notificationKinds, type NotificationKind } from '@wrenyard/protocol/web-push';
import { Switch } from '@/renderer/components/ui/switch';

const groups: { title: string; description: string; kinds: readonly NotificationKind[] }[] = [
  { title: '需要我决策', description: '出现决策卡、单据升级或需要我验收时提醒', kinds: notificationKindGroups.decisions },
  { title: '系统严重故障', description: '工作区同步失败、磁盘空间不足、任务调度长时间暂停或自动更新失败时提醒', kinds: notificationKindGroups.system_critical },
  { title: '成果与缺陷完成', description: '用户故事完成或独立缺陷修复时提醒', kinds: notificationKindGroups.outcomes },
  { title: '系统性能瓶颈', description: '交换空间用量增长过快、内存或 CPU 负载过高、资源采样异常时提醒', kinds: notificationKindGroups.system_performance },
  { title: '单据动态', description: '任务完成、故事下的缺陷修复、史诗完成或单据阻塞时提醒', kinds: notificationKindGroups.tickets },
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
