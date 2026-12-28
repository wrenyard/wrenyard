import type { BotAvatarConfig } from '@wrenyard/protocol/agent';
import type { BotActivity } from '@wrenyard/protocol/common';
import { botActivityLabel } from '@wrenyard/protocol/common';
import { Hash, X } from 'lucide-react';
import { useShellLayout } from '../../lib/layout';
import { cn } from 'cn';
import { Avatar } from './Avatar';
import { StatusDot } from '../../components/status-label';

type ActivityRun = Pick<BotActivity, 'botId' | 'startedAt' | 'updatedAt'> & {
  status: string;
  error?: string;
  threadRootId?: string;
  replyToMessageId?: string;
};

export function failureKey(run: ActivityRun) {
  return JSON.stringify([run.botId, run.threadRootId, run.replyToMessageId, run.updatedAt]);
}

/**
 * One working or failed Bot as the last row of a message list, shared by
 * channels, threads, direct messages and ticket discussions. Any status other
 * than `failed` (including legacy phase values from older peers) displays as
 * typing with no phase or elapsed time. The reply takes the place of the row.
 */
export function BotActivityRow<T extends ActivityRun>({ run, name, avatar, primary, onDismiss, onAvatarClick }: {
  run: T; name: string; avatar?: BotAvatarConfig; primary?: boolean; onDismiss?: (run: T) => void; onAvatarClick?: () => void;
}) {
  const compact = useShellLayout() === 'compact';
  const failed = run.status === 'failed';
  const label = botActivityLabel(run);
  // A root project Owner is named after its channel and gets the channel tile, as its messages do.
  const channel = name.startsWith('#');
  const avatarNode = channel
    ? <span aria-hidden="true" className="inline-flex size-8 items-center justify-center rounded-lg bg-primary/12 text-primary"><Hash size={16} /></span>
    : <Avatar id={run.botId} name={name} avatar={avatar} primary={primary} kind="bot" />;
  return <li data-bot-activity={run.botId} className={cn('mt-1.5 flex gap-3 pt-2 pb-0.5', compact ? 'px-4' : 'px-5')}>
    <div className="w-8 shrink-0">{onAvatarClick ? (
      <button
        type="button"
        data-bot-avatar-trigger={run.botId}
        aria-label={`查看 ${name} 的资料`}
        title={`查看 ${name} 的资料`}
        onClick={onAvatarClick}
        className="inline-flex shrink-0 cursor-pointer rounded-lg transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
      >
        {avatarNode}
      </button>
    ) : avatarNode}</div>
    <div className="min-w-0 flex-1">
      <div className="flex items-baseline gap-2 leading-5">
        <strong className="truncate text-sm font-semibold text-foreground">{name}</strong>
        <span className="rounded-sm bg-surface-container px-1 py-px text-[10px] font-medium leading-none text-muted-foreground">BOT</span>
      </div>
      <div role={failed ? 'alert' : 'status'} aria-live="polite" aria-label={`${name} ${label}`} className={`flex min-h-6 items-center gap-2 text-sm ${failed ? 'text-destructive' : 'text-muted-foreground'}`}>
        <StatusDot tone={failed ? 'danger' : 'running'} />
        <span>{label}</span>
        {failed && onDismiss && <button type="button" aria-label={`关闭 ${name} 的失败提示`} className="-mr-2 ml-auto inline-flex size-11 shrink-0 items-center justify-center" onClick={() => onDismiss(run)}><X size={16} /></button>}
      </div>
    </div>
  </li>;
}
