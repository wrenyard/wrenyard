import { CheckCheck, CircleAlert } from 'lucide-react';
import { ticketOutcomeLabels } from '@wrenyard/protocol/common';
import { TicketTypeIcon } from '../../components/TicketTypeIcon';
import type { ActivityItem } from '@wrenyard/protocol/daemon';
import { cn } from 'cn';
import { Button } from '../../components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/tooltip';
import { formatRelativeUpdated } from '../../lib/format';

// The headline is the event status; the ticket key and title move to the secondary line.
// A plain review without an escalation summary reads "需要关注"; an escalation summary (e.g. a gate failure) is the headline itself.
function statusTitle(item: ActivityItem): string {
  if (item.kind === 'bot.alert') return item.title;
  if (item.kind === 'done') return ticketOutcomeLabels[item.ticketType][item.detail === '已关闭' ? 'closed' : 'done'];
  return item.detail && item.detail !== '待验收' ? item.detail : '需要关注';
}

function ActivityRow({ item, unread, now, onOpen }: { item: ActivityItem; unread: boolean; now: number; onOpen: () => void }) {
  const closed = item.kind === 'done' && item.detail === '已关闭';
  const typeLabel = item.kind === 'done' ? ticketOutcomeLabels[item.ticketType].label : undefined;
  const label = item.kind === 'bot.alert' ? [item.botId, item.ticketKey].filter(Boolean).join(' · ') : item.ticketKey;
  const description = item.kind === 'bot.alert' ? item.detail : item.title;
  const headline = statusTitle(item);
  return <li>
    <button type="button" className="grid min-h-11 w-full grid-cols-[6px_16px_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 rounded-lg px-2.5 py-2.5 text-left hover:bg-surface-container focus-visible:outline-2 focus-visible:outline-ring"
      onClick={onOpen}>
      <span aria-hidden="true" className={cn('size-1.5 rounded-full', unread && 'bg-destructive')} data-unread-dot={unread || undefined} />
      {item.kind === 'done'
        ? <span aria-hidden="true" className={cn('[&>svg]:text-inherit', closed ? 'text-muted-foreground' : 'text-success')}><TicketTypeIcon type={item.ticketType} /></span>
        : <CircleAlert aria-hidden="true" className="size-[13px] text-warning" />}
      <span className="truncate text-sm font-medium" title={headline}>{headline}</span>
      <time dateTime={item.at} className="text-xs tabular-nums text-muted-foreground">{formatRelativeUpdated(item.at, now)}</time>
      <span className="col-span-2 col-start-3 flex min-w-0 items-baseline gap-1.5 text-xs text-muted-foreground" title={`${label} ${description}`}>
        {typeLabel && <span className="shrink-0">{typeLabel}</span>}
        <span className="shrink-0 font-mono text-[11px]">{label}</span>
        <span className="truncate">{description}</span>
      </span>
    </button>
  </li>;
}

export function ActivityFeedView({ items, unreadIds, markRead, markAllRead, onOpen, pending, failed, retry }: {
  items: readonly ActivityItem[]; unreadIds: ReadonlySet<string>; markRead: (id: string) => void; markAllRead: () => void;
  onOpen: (item: ActivityItem) => void; pending: boolean; failed: boolean; retry: () => void;
}) {
  const now = Date.now();
  const today = new Date(now);
  const yesterday = new Date(now);
  yesterday.setDate(today.getDate() - 1);
  const groups = new Map<string, ActivityItem[]>();
  const reviews = items.filter(item => item.kind === 'review');
  if (reviews.length) groups.set(`需要你处理 (${reviews.length})`, reviews);
  const timeline = items
    .filter(item => item.kind !== 'review')
    .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  for (const item of timeline) {
    const at = new Date(item.at);
    const group = at.toDateString() === today.toDateString() ? '今天'
      : at.toDateString() === yesterday.toDateString() ? '昨天' : `${at.getMonth() + 1}月${at.getDate()}日`;
    const rows = groups.get(group) ?? [];
    rows.push(item);
    groups.set(group, rows);
  }
  const canMarkAllRead = items.some(item => item.kind !== 'review' && unreadIds.has(item.id));
  return <div className="min-h-full px-2.5 pb-3 pt-2">
    {failed && <div role="status" className="flex items-center gap-2 px-2.5 py-2 text-sm text-muted-foreground">
      动态加载失败 <Button size="sm" variant="ghost" onClick={retry}>重试</Button>
    </div>}
    {!items.length && !failed && <p className="px-2.5 py-4 text-sm text-muted-foreground">{pending ? '正在加载动态…' : '最近 7 天没有动态'}</p>}
    {[...groups].map(([label, rows], index) => <section key={label} className="border-b border-border/60 py-2.5 first:pt-0 last:border-b-0">
      <div className={cn('flex items-center justify-between gap-2 px-2.5 pb-1.5', index === 0 ? 'min-h-8' : 'pt-0.5')}>
        <h2 className="text-xs font-semibold text-muted-foreground">{label}</h2>
        {index === 0 && (
          <Tooltip>
            <TooltipTrigger render={
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="全部已读"
                title="全部已读"
                disabled={!canMarkAllRead}
                className="text-muted-foreground pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                onClick={markAllRead}
              />
            }>
              <CheckCheck aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent side="bottom">全部已读</TooltipContent>
          </Tooltip>
        )}
      </div>
      <ul className="space-y-0.5">{rows.map(item => <ActivityRow key={item.id} item={item} unread={unreadIds.has(item.id)} now={now} onOpen={() => {
        markRead(item.id);
        onOpen(item);
      }} />)}</ul>
    </section>)}
  </div>;
}
