import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { Hash, MoreHorizontal, Pin, PinOff, Plus } from 'lucide-react';
import type { ChannelRecord } from '@wrenyard/protocol/channel';
import { cn } from 'cn';
import { BotAvatar } from '../../components/bot-avatar';
import { StatusDot } from '../../components/status-label';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu';
import type { ConversationLocation } from '../../lib/mobile-stack';
import { partitionBotEntries, type BotListEntry } from '../bot-list-order';

const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_PX = 10;

function channelDetails(channel: ChannelRecord): string {
  return channel.rootProject ? `根项目 ${channel.rootProject}` : `负责机器人 ${channel.ownerBotId}`;
}

export interface MobileChannelListProps {
  channels?: readonly ChannelRecord[];
  bots?: readonly BotListEntry[];
  selectedId?: string;
  selectedPage?: string;
  unreadChannelIds?: readonly string[];
  onSelect: (target: ConversationLocation) => void;
  onTogglePin?: (botId: string, pinned: boolean) => void;
  pinningBotId?: string;
  onCreateBot?: () => void;
  channelsError?: boolean;
  botsError?: boolean;
}

export function MobileChannelList({
  channels,
  bots,
  selectedId,
  selectedPage,
  unreadChannelIds,
  onSelect,
  onTogglePin,
  pinningBotId,
  onCreateBot,
  channelsError,
  botsError,
}: MobileChannelListProps) {
  const [menuBotId, setMenuBotId] = useState<string | null>(null);
  const longPressTimerRef = useRef<number | undefined>(undefined);
  const longPressStartRef = useRef<{ x: number; y: number } | null>(null);
  const suppressClickBotIdRef = useRef<string | null>(null);

  const clearLongPress = () => {
    if (longPressTimerRef.current !== undefined) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = undefined;
    }
    longPressStartRef.current = null;
  };

  useEffect(() => clearLongPress, []);

  const unreadIds = new Set(unreadChannelIds);
  const channelEntries = channels?.map(c => ({ ...c, detail: [channelDetails(c), c.topic].filter(Boolean).join(' · ') }));
  const { pinned, unpinned } = partitionBotEntries(bots);

  const renderBotRow = (bot: BotListEntry) => {
    const isPinned = bot.pinned === true;
    const isDisabled = bot.enabled === false || bot.status === 'disabled';
    const isRunning = !isDisabled && bot.status === 'running';

    const handlePointerDown = (event: PointerEvent<HTMLButtonElement>) => {
      if (event.button !== 0) return;
      clearLongPress();
      longPressStartRef.current = { x: event.clientX, y: event.clientY };
      longPressTimerRef.current = window.setTimeout(() => {
        longPressTimerRef.current = undefined;
        longPressStartRef.current = null;
        suppressClickBotIdRef.current = bot.id;
        setMenuBotId(bot.id);
      }, LONG_PRESS_MS);
    };

    const handlePointerMove = (event: PointerEvent<HTMLButtonElement>) => {
      const start = longPressStartRef.current;
      if (!start) return;
      if (
        Math.abs(event.clientX - start.x) > LONG_PRESS_MOVE_PX
        || Math.abs(event.clientY - start.y) > LONG_PRESS_MOVE_PX
      ) {
        clearLongPress();
      }
    };

    const handleContextMenu = (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      clearLongPress();
      suppressClickBotIdRef.current = bot.id;
      setMenuBotId(bot.id);
    };

    const handleRowClick = () => {
      clearLongPress();
      if (suppressClickBotIdRef.current === bot.id) {
        suppressClickBotIdRef.current = null;
        return;
      }
      onSelect({ page: 'dm', id: bot.id });
    };

    return (
      <div
        key={bot.id}
        data-bot-row=""
        data-pinned={isPinned ? 'true' : undefined}
        className="flex min-h-11 items-center gap-1 rounded-md pr-1"
      >
        <button
          type="button"
          aria-current={selectedId === bot.id && (!selectedPage || selectedPage === 'dm') ? 'page' : undefined}
          className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-md px-2.5 py-2 text-left active:bg-surface-container aria-current:text-primary"
          onClick={handleRowClick}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={clearLongPress}
          onPointerCancel={clearLongPress}
          onPointerLeave={clearLongPress}
          onContextMenu={handleContextMenu}
        >
          <BotAvatar bot={{ id: bot.id, name: bot.name, avatar: bot.avatar, primary: bot.primary }} size="md" />
          <strong className={cn('min-w-0 flex-1 truncate text-[15px] font-normal', isDisabled && 'text-muted-foreground')}>
            {bot.name}
          </strong>
          {isRunning && <StatusDot tone="running" aria-label="运行中" />}
        </button>
        <DropdownMenu
          open={menuBotId === bot.id}
          onOpenChange={(open) => setMenuBotId(open ? bot.id : (current) => (current === bot.id ? null : current))}
        >
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                data-bot-more-trigger=""
                aria-label={`${bot.name} 更多操作`}
                onClick={(event) => event.stopPropagation()}
                className="grid size-9 shrink-0 place-items-center rounded-md text-muted-foreground active:bg-surface-container"
              />
            }
          >
            <MoreHorizontal className="size-4" aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={4}>
            <DropdownMenuItem
              disabled={pinningBotId === bot.id}
              onClick={(event) => {
                event.stopPropagation();
                setMenuBotId(null);
                onTogglePin?.(bot.id, !isPinned);
              }}
            >
              {isPinned ? <PinOff className="size-4" aria-hidden="true" /> : <Pin className="size-4" aria-hidden="true" />}
              <span>{isPinned ? '取消置顶' : '置顶'}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div data-page-scroller="" className="min-h-0 flex-1 space-y-6 overflow-y-auto p-4">
        <section aria-label="频道">
          <h2 className="mb-2 text-sm font-semibold text-muted-foreground">频道</h2>
          <div className="divide-y divide-border-soft rounded-lg bg-surface-container-low">
            {channelEntries?.map(({ id, name, detail }) => {
              const unread = unreadIds.has(id);
              return (
                <button
                  key={id}
                  type="button"
                  data-unread={unread || undefined}
                  aria-current={selectedId === id && (!selectedPage || selectedPage === 'channel') ? 'page' : undefined}
                  className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left active:bg-surface-container aria-current:text-primary"
                  onClick={() => onSelect({ page: 'channel', id })}
                >
                  <Hash size={22} className="shrink-0" />
                  <span className="flex min-h-10 min-w-0 flex-col justify-center">
                    <strong className={cn('truncate text-[15px]', unread ? 'font-bold text-foreground' : 'font-normal')}>{name}</strong>
                    {unread && <span className="sr-only">，有新消息</span>}
                    {detail && <span className="truncate text-[13px] text-muted-foreground">{detail}</span>}
                  </span>
                  {unread && <span className="ml-auto size-2.5 shrink-0 rounded-full bg-destructive" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
          {(channelsError || !channelEntries?.length) && (
            <p role="status" className="text-sm text-muted-foreground">
              {channelsError ? '频道列表暂不可用' : channelEntries ? '暂无频道' : '正在读取…'}
            </p>
          )}
        </section>
        <section aria-label="机器人">
          <h2 className="mb-2 text-sm font-semibold text-muted-foreground">机器人</h2>
          {pinned.length > 0 && (
            <div data-bot-group="pinned" className="space-y-1.5">
              <h3 className="px-1 text-[11px] font-medium text-muted-foreground">置顶</h3>
              <div className="flex flex-col gap-0.5 rounded-lg bg-surface-container-low p-1">
                {pinned.map(renderBotRow)}
              </div>
            </div>
          )}
          {unpinned.length > 0 && (
            <div data-bot-group="unpinned" className={cn(pinned.length > 0 && 'mt-3')}>
              <div className="flex flex-col gap-0.5 rounded-lg bg-surface-container-low p-1">
                {unpinned.map(renderBotRow)}
              </div>
            </div>
          )}
          {(botsError || !bots?.length) && (
            <p role="status" className="text-sm text-muted-foreground">
              {botsError ? '机器人列表暂不可用' : bots ? '暂无机器人' : '正在读取…'}
            </p>
          )}
        </section>
      </div>
      <div className="shrink-0 px-4 pb-4 pt-2">
        <button
          type="button"
          data-create-bot-trigger=""
          onClick={onCreateBot}
          className="flex min-h-11 w-full items-center justify-center gap-2 rounded-full bg-surface-container-low px-4 text-[15px] font-medium text-foreground transition-colors active:bg-surface-container"
        >
          <Plus className="size-4 shrink-0" aria-hidden="true" />
          <span>新增机器人</span>
        </button>
      </div>
    </div>
  );
}
