import { ChevronLeft, Search } from 'lucide-react';
import { useCallback, type ReactNode } from 'react';
import { cn } from 'cn';
import { SHELL_PAGES, type ShellPage } from '../../../shell-contract';
import { ActivityBell } from '../ActivityBell';
import { registerColumnHeaderSlot } from '../../lib/column-header';
import { openTicketQuickJump } from '../../lib/ticket-quick-jump';

function TitleSlot({ page, visible }: { page: ShellPage; visible: boolean }) {
  const register = useCallback((el: HTMLDivElement | null) => registerColumnHeaderSlot(page, 'title', el), [page]);
  return <div ref={register} hidden={!visible} className="min-w-0 truncate" />;
}

function MobileActionSlot({ page, visible }: { page: ShellPage; visible: boolean }) {
  const register = useCallback((el: HTMLDivElement | null) => registerColumnHeaderSlot(page, 'mobileAction', el), [page]);
  return <div ref={register} hidden={!visible} className="flex shrink-0 items-center" />;
}

const touchButton = 'relative grid size-11 shrink-0 place-items-center rounded-md text-muted-foreground active:bg-surface-container';

export function MobileTopBar({ page, canBack, title, action, leading, onBack = () => history.back(), slots = true, scrolled, unreadActivity, onActivity, search }: {
  page?: ShellPage; canBack: boolean; title?: ReactNode; action?: ReactNode; leading?: ReactNode; onBack?: () => void; slots?: boolean; scrolled?: boolean;
  unreadActivity?: number; onActivity?: () => void; search?: boolean;
}) {
  return <header className={cn('mobile-top-bar relative shrink-0 bg-surface-shell pt-(--safe-top)', scrolled && 'after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:border-b after:border-border')}>
    <div className={cn('grid min-h-(--mobile-topbar-height) items-center', search && onActivity
      ? 'grid-cols-[minmax(88px,1fr)_minmax(0,auto)_minmax(88px,1fr)]'
      : 'grid-cols-[minmax(44px,1fr)_minmax(0,auto)_minmax(44px,1fr)]')}>
      <div>{leading}{canBack && <button type="button" aria-label="返回" className={cn(touchButton, 'text-primary')} onClick={onBack}><ChevronLeft size={24} /></button>}</div>
      <div data-mobile-title="" className="min-w-0 truncate text-center text-[17px] font-semibold [&_h1]:justify-center">{title}
        {slots && SHELL_PAGES.map(id => <TitleSlot key={id} page={id} visible={page === id && !title} />)}
      </div>
      <div className="flex min-w-0 justify-end">
        {action}
        {slots && SHELL_PAGES.map(id => <MobileActionSlot key={id} page={id} visible={page === id && !title && !action && !search && !onActivity} />)}
        {search && <button type="button" aria-label="搜索与跳转" aria-haspopup="dialog" className={touchButton} onClick={openTicketQuickJump}><Search size={20} /></button>}
        {onActivity && <button type="button" aria-label="动态" aria-description={unreadActivity ? `${unreadActivity} 条未读` : undefined}
          className={cn(touchButton, '[&_svg]:size-5')} onClick={onActivity}><ActivityBell unreadCount={unreadActivity ?? 0} /></button>}
      </div>
    </div>
  </header>;
}
