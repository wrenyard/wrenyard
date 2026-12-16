import { Hash } from 'lucide-react';
import type { ChannelRecord } from '@wrenyard/protocol/channel';
import { cn } from 'cn';
import { Avatar } from '../../pages/channels/Avatar';
import type { ConversationLocation } from '../../lib/mobile-stack';

function channelDetails(channel: ChannelRecord): string {
  return channel.rootProject ? `根项目 ${channel.rootProject}` : `负责机器人 ${channel.ownerBotId}`;
}

type Bot = { id: string; name: string; description?: string };
export function MobileChannelList({ channels, bots, selectedId, selectedPage, unreadChannelIds, onSelect, channelsError, botsError }: {
  channels?: readonly ChannelRecord[]; bots?: readonly Bot[]; selectedId?: string; selectedPage?: string;
  unreadChannelIds?: readonly string[];
  onSelect: (target: ConversationLocation) => void; channelsError?: boolean; botsError?: boolean;
}) {
  const unreadIds = new Set(unreadChannelIds);
  const channelEntries = channels?.map(c => ({ ...c, detail: [channelDetails(c), c.topic].filter(Boolean).join(' · ') }));
  return <div data-page-scroller="" className="min-h-0 flex-1 space-y-6 overflow-y-auto p-4">
    <section aria-label="频道"><h2 className="mb-2 text-sm font-semibold text-muted-foreground">频道</h2>
      <div className="divide-y divide-border-soft rounded-lg bg-surface-container-low">{channelEntries?.map(({ id, name, detail }) => {
        const unread = unreadIds.has(id);
        return <button key={id} type="button" data-unread={unread || undefined}
          aria-current={selectedId === id && (!selectedPage || selectedPage === 'channel') ? 'page' : undefined}
          className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left active:bg-surface-container aria-current:text-primary" onClick={() => onSelect({ page: 'channel', id })}>
          <Hash size={22} className="shrink-0" />
          <span className="flex min-h-10 min-w-0 flex-col justify-center">
            <strong className={cn('truncate text-[15px]', unread ? 'font-bold text-foreground' : 'font-normal')}>{name}</strong>
            {unread && <span className="sr-only">，有新消息</span>}
            {detail && <span className="truncate text-[13px] text-muted-foreground">{detail}</span>}
          </span>
          {unread && <span className="ml-auto size-2.5 shrink-0 rounded-full bg-destructive" aria-hidden="true" />}
        </button>;
      })}</div>
      {(channelsError || !channelEntries?.length) && <p role="status" className="text-sm text-muted-foreground">{channelsError ? '频道列表暂不可用' : channelEntries ? '暂无频道' : '正在读取…'}</p>}
    </section>
    <section aria-label="机器人私聊"><h2 className="mb-2 text-sm font-semibold text-muted-foreground">机器人私聊</h2>
      <div className="divide-y divide-border-soft rounded-lg bg-surface-container-low">{bots?.map(bot => <button key={bot.id} type="button"
        aria-current={selectedId === bot.id && (!selectedPage || selectedPage === 'dm') ? 'page' : undefined}
        className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left active:bg-surface-container aria-current:text-primary" onClick={() => onSelect({ page: 'dm', id: bot.id })}>
        <Avatar id={bot.id} name={bot.name} kind="bot" />
        <span className="flex min-h-10 min-w-0 flex-col justify-center">
          <strong className="truncate text-[15px] font-normal">{bot.name}</strong>
          {bot.description && <span className="truncate text-[13px] text-muted-foreground">{bot.description}</span>}
        </span>
      </button>)}</div>
      {(botsError || !bots?.length) && <p role="status" className="text-sm text-muted-foreground">{botsError ? '机器人私聊列表暂不可用' : bots ? '暂无机器人私聊' : '正在读取…'}</p>}
    </section>
  </div>;
}
