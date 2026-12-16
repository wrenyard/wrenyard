import { useState } from 'react';
import { ChevronDown, Hash } from 'lucide-react';
import type { ChannelRecord } from '@wrenyard/protocol/channel';
import { cn } from 'cn';
import type { AgentBot, ShellPage } from '../../shell-contract';
import { Avatar } from '../pages/channels/Avatar';
import type { ConversationLocation } from '../lib/mobile-stack';

type BotRow = Pick<AgentBot, 'id' | 'name' | 'description' | 'primary'>;
interface ChannelDirectoryProps {
  page: ShellPage;
  selectedId?: string;
  channels?: readonly ChannelRecord[];
  unreadChannelIds?: readonly string[];
  bots?: readonly BotRow[];
  botModel?: string;
  channelsFailed: boolean;
  botsFailed: boolean;
  onSelect: (target: ConversationLocation) => void;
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
  return (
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
      <section aria-label="DM">
        <SectionHeader label="DM" open={botsOpen} onToggle={() => setBotsOpen(!botsOpen)} />
        <div className={cn('space-y-0.5', !botsOpen && 'hidden')}>
          {props.bots?.map(bot => <button key={bot.id} type="button" className={cn(row, 'h-9')}
            aria-current={props.page === 'dm' && props.selectedId === bot.id ? 'page' : undefined}
            title={`${bot.description || (bot.primary ? '主机器人' : '协作机器人')} · ${props.botModel ?? '模型未知'}`}
            onClick={() => props.onSelect({ page: 'dm', id: bot.id })}>
            <Avatar id={bot.id} name={bot.name} kind="bot" size="sm" className="rounded-md" />
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate">{bot.name}</span>
              {bot.primary && <span className="shrink-0 rounded-sm bg-primary/12 px-1 text-[10px] font-semibold leading-4 text-primary">主</span>}
            </span>
          </button>)}
          {props.botsFailed && <p role="status" className="px-2.5 py-1 text-xs text-muted-foreground">机器人列表暂不可用</p>}
          {props.bots?.length === 0 && <p className="px-2.5 py-1.5 text-xs text-muted-foreground">暂无机器人</p>}
        </div>
      </section>
    </nav>
  );
}
