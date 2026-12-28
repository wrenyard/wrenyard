import { Diamond, Search, Settings } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { cn } from 'cn';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover';
import { shell } from '../lib/desktop';
import { openTicketQuickJump } from '../lib/ticket-quick-jump';
import type { ShellPage } from '../../shell-contract';
import { ActivityBell } from './ActivityBell';
import { ConnectionMenu } from './ConnectionMenu';
import { PRIMARY_NAV, primaryPage, type PrimaryPage } from './nav';
import { WorkCountBadge, workCountDescription } from './WorkCountBadge';
import type { Workspace } from './useWorkspace';

const iconButton = 'relative grid size-8 shrink-0 place-items-center rounded-lg hover:bg-sidebar-accent aria-[current=page]:bg-secondary-container [&_svg]:size-[15px]';

function RailButton({ className, ...props }: ComponentProps<'button'>) {
  return <button type="button" className={cn(iconButton, className)} {...props} />;
}

export function ActivityMenu({ open, setOpen, unread, children }: {
  open: boolean; setOpen: (open: boolean) => void; unread: number; children: ReactNode;
}) {
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger render={<RailButton aria-label="动态" title="动态" aria-description={unread ? `${unread} 条未读` : undefined} />}>
      <ActivityBell unreadCount={unread} />
    </PopoverTrigger>
    <PopoverContent side="right" align="end" sideOffset={12} aria-label="动态" className="max-h-[min(640px,80dvh)] w-[360px] max-w-[calc(100vw-5rem)] gap-0 overflow-auto p-0 *:shrink-0">
      {children}
    </PopoverContent>
  </Popover>;
}

export function IconRail({ page, settingsOpen, workspace, unreadChannels, onSelect, onSettings, activity }: {
  page: ShellPage; settingsOpen: boolean; workspace: Workspace; unreadChannels: number; onSelect: (page: PrimaryPage) => void;
  onSettings: () => void; activity: ReactNode;
}) {
  const searchShortcut = shell.platform === 'darwin' ? '⌘K' : 'Ctrl+K';
  return <nav data-icon-rail="" aria-label="主导航" className="flex w-[52px] shrink-0 flex-col items-center gap-1 bg-surface-shell py-2">
    <RailButton aria-label="啾啾工坊" title="啾啾工坊 · 工作" onClick={() => onSelect('work')}><Diamond /></RailButton>
    <div className="my-1 h-px w-5 bg-border" aria-hidden="true" />
    {PRIMARY_NAV.map(({ id, label, icon: Icon }) => {
      const automation = workspace.automationStatus;
      const description = id === 'work' ? workCountDescription(workspace.unfinishedWorkCount, workspace.reviewCount)
        : id === 'channel' && unreadChannels ? `${unreadChannels} 个未读频道`
        : id === 'automation' ? automation?.description : undefined;
      return <RailButton key={id} aria-label={label} title={description ? `${label} · ${description}` : label} aria-description={description}
        aria-current={primaryPage(page) === id ? 'page' : undefined} onClick={() => onSelect(id)}>
        <Icon aria-hidden="true" />
        {id === 'work' ? <WorkCountBadge unfinishedCount={workspace.unfinishedWorkCount} reviewCount={workspace.reviewCount} />
          : id === 'channel' && unreadChannels > 0 ? <span aria-hidden="true" data-entry-dot="channel" className="absolute right-1 top-1 size-1.5 rounded-full bg-destructive" />
          : id === 'automation' && automation?.dot && (
            <span
              aria-hidden="true"
              data-entry-dot="automation"
              data-automation-dot={automation.dot}
              className={cn(
                'absolute right-1 top-1 size-1.5 rounded-full',
                automation.dot === 'running' ? 'bg-success animate-pulse' : 'bg-destructive',
              )}
            />
          )}
      </RailButton>;
    })}
    <RailButton aria-label="搜索与跳转" aria-haspopup="dialog" title={`搜索与跳转 (${searchShortcut})`} onClick={openTicketQuickJump}><Search /></RailButton>
    <div className="mt-auto flex flex-col items-center gap-1">
      <ConnectionMenu workspace={workspace} rail />
      {activity}
      <RailButton title="设置" aria-label="设置" aria-haspopup="dialog" aria-expanded={settingsOpen}
        className={cn(settingsOpen && 'bg-secondary-container')}
        onClick={onSettings}><Settings /></RailButton>
    </div>
  </nav>;
}
