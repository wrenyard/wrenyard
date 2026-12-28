import { useState } from 'react';
import { ChevronDown, Hash, Pin, PinOff, Plus } from 'lucide-react';
import type { ChannelRecord } from '@wrenyard/protocol/channel';
import { cn } from 'cn';
import type { ShellPage } from '../../shell-contract';
import { BotAvatar } from '../components/bot-avatar';
import { StatusDot } from '../components/status-label';
import type { ConversationLocation } from '../lib/mobile-stack';
import { partitionBotEntries, type BotListEntry } from './bot-list-order';

export type BotRow = BotListEntry;

interface ChannelDirectoryProps {
  page: ShellPage;
  selectedId?: string;
  channels?: readonly ChannelRecord[];
  unreadChannelIds?: readonly string[];
  bots?: readonly BotRow[];
  channelsFailed: boolean;
  botsFailed: boolean;
  onSelect: (target: ConversationLocation) => void;
  onTogglePin?: (botId: string, pinned: boolean) => void;
  pinningBotId?: string;
  onCreateBot?: () => void;
}

const row = cn(
  'group/row relative flex w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-foreground/85 outline-none transition-colors',
  'hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-ring/40',
  'aria-[current=page]:bg-secondary-container aria-[current=page]:font-medium aria-[current=page]:text-on-secondary-container',
);

const unreadDot = 'ml-auto size-2 shrink-0 rounded-full bg-destructive';

function SectionHeader({ label, open, unread, onToggle }: { label: string; open: boolean; unread?: boolean; onToggle: () => void }) {
  return <div className="group/section flex h-8 items-center gap-1 px-1.5">
    <button type="button" className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-1 py-0.5 text-xs font-medium text-muted-foreground hover:text-foreground"
      aria-expanded={open} onClick={onToggle}>
      <ChevronDown className={cn('size-[13px]', !open && '-rotate-90')} aria-hidden="true" />
      <h2>{label}</h2>
      {!open && unread && <span className={unreadDot} role="img" aria-label="有未读频道" />}
    </button>
  </div>;
}

export function ChannelDirectory(props: ChannelDirectoryProps) {
  const [channelsOpen, setChannelsOpen] = useState(true);
  const [botsOpen, setBotsOpen] = useState(true);
  const currentChannelId = props.page === 'channel' ? props.selectedId : undefined;
  const unreadIds = new Set(props.unreadChannelIds);
  if (currentChannelId) unreadIds.delete(currentChannelId);
  const { pinned, unpinned } = partitionBotEntries(props.bots);

  const renderBotRow = (bot: BotRow) => {
    const isPinned = bot.pinned === true;
    const isDisabled = bot.enabled === false || bot.status === 'disabled';
    const isRunning = !isDisabled && bot.status === 'running';
    return (
      <div
        key={bot.id}
        data-bot-row=""
        data-pinned={isPinned ? 'true' : undefined}
        className="group/bot-row relative flex items-center"
      >
        <button
          type="button"
          className={cn(row, 'h-9 min-w-0 flex-1 pr-8')}
          aria-current={props.page === 'dm' && props.selectedId === bot.id ? 'page' : undefined}
          onClick={() => props.onSelect({ page: 'dm', id: bot.id })}
        >
          <BotAvatar bot={{ id: bot.id, name: bot.name, avatar: bot.avatar, primary: bot.primary }} size="sm" />
          <span className={cn('min-w-0 flex-1 truncate', isDisabled && 'text-muted-foreground')}>
            {bot.name}
          </span>
          {isRunning && <StatusDot tone="running" aria-label="运行中" />}
        </button>
        <button
          type="button"
          data-bot-pin-button=""
          aria-label={isPinned ? `取消置顶 ${bot.name}` : `置顶 ${bot.name}`}
          title={isPinned ? '取消置顶' : '置顶'}
          disabled={props.pinningBotId === bot.id}
          onClick={(event) => {
            event.stopPropagation();
            props.onTogglePin?.(bot.id, !isPinned);
          }}
          className={cn(
            'absolute right-1 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded text-muted-foreground transition-opacity outline-none',
            'hover:bg-sidebar-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/40',
            'disabled:pointer-events-none disabled:opacity-40',
            isPinned
              ? 'opacity-55 group-hover/bot-row:opacity-100'
              : 'opacity-0 group-hover/bot-row:opacity-100',
          )}
        >
          {isPinned ? <PinOff className="size-3.5" aria-hidden="true" /> : <Pin className="size-3.5" aria-hidden="true" />}
        </button>
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <nav aria-label="频道目录" data-page-scroller="" className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2 py-2">
        <section aria-label="Channels">
          <SectionHeader label="Channels" open={channelsOpen} unread={props.channels?.some(channel => unreadIds.has(channel.id))}
            onToggle={() => setChannelsOpen(!channelsOpen)} />
          <div className={cn('space-y-0.5', !channelsOpen && 'hidden')}>
            {props.channels?.map(channel => {
              const unread = unreadIds.has(channel.id);
              return <button key={channel.id} type="button" className={cn(row, 'h-9')} data-unread={unread || undefined}
                aria-current={currentChannelId === channel.id ? 'page' : undefined}
                aria-label={unread ? `${channel.name}，有新消息` : channel.name} title={channel.name}
                onClick={() => props.onSelect({ page: 'channel', id: channel.id })}>
                <Hash size={15} className="shrink-0" aria-hidden="true" />
                <span className={cn('min-w-0 flex-1 truncate', unread && 'font-semibold text-foreground')}>{channel.name}</span>
                {unread && <span className={unreadDot} aria-hidden="true" />}
              </button>;
            })}
            {props.channelsFailed && <p role="status" className="px-2.5 py-1 text-xs text-muted-foreground">频道列表暂不可用</p>}
            {props.channels?.length === 0 && <p className="px-2.5 py-1.5 text-xs text-muted-foreground">暂无频道</p>}
          </div>
        </section>
        <section aria-label="机器人">
          <SectionHeader label="机器人" open={botsOpen} onToggle={() => setBotsOpen(!botsOpen)} />
          <div className={cn(!botsOpen && 'hidden')}>
            {pinned.length > 0 && (
              <div data-bot-group="pinned">
                <h3 className="px-2.5 pb-1 pt-0.5 text-[11px] font-medium text-muted-foreground">置顶</h3>
                <div className="space-y-0.5">
                  {pinned.map(renderBotRow)}
                </div>
              </div>
            )}
            {unpinned.length > 0 && (
              <div data-bot-group="unpinned" className={cn('space-y-0.5', pinned.length > 0 && 'mt-3')}>
                {unpinned.map(renderBotRow)}
              </div>
            )}
            {props.botsFailed && <p role="status" className="px-2.5 py-1 text-xs text-muted-foreground">机器人列表暂不可用</p>}
            {props.bots?.length === 0 && <p className="px-2.5 py-1.5 text-xs text-muted-foreground">暂无机器人</p>}
          </div>
        </section>
      </nav>
      <div className="shrink-0 p-2">
        <button
          type="button"
          data-create-bot-trigger=""
          onClick={props.onCreateBot}
          className="flex h-9 w-full items-center gap-2 rounded-md px-2.5 text-left text-sm font-medium text-muted-foreground transition-colors outline-none hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <Plus className="size-4 shrink-0" aria-hidden="true" />
          <span className="truncate">新增机器人</span>
        </button>
      </div>
    </div>
  );
}
