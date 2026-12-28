import { cn } from 'cn';
import { PRIMARY_NAV, primaryPage, type PrimaryPage } from '../nav';
import { WorkCountBadge, workCountDescription } from '../WorkCountBadge';
import type { ShellPage } from '../../../shell-contract';
import type { ShellLayout } from '../../lib/layout';
import type { AutomationNavStatus } from '../../pages/automation/model';

export function shouldRenderTabBar({ layout, keyboardOpen, stackDepth, conversationOpen }: {
  layout: ShellLayout; keyboardOpen: boolean; stackDepth: number; conversationOpen: boolean;
}) { return layout === 'compact' && !keyboardOpen && !stackDepth && !conversationOpen; }
export function MobileTabBar({ page, unfinishedWorkCount = 0, reviewCount = 0, unreadChannels = 0, automationStatus, onSelect }: {
  page: ShellPage; unfinishedWorkCount?: number; reviewCount?: number; unreadChannels?: number;
  automationStatus?: AutomationNavStatus; onSelect?: (page: PrimaryPage) => void;
}) {
  return <nav aria-label="主导航" className="grid h-[calc(var(--mobile-tabbar-height)+var(--safe-bottom))] shrink-0 grid-cols-4 border-t border-border/60 bg-surface-shell/92 pb-[var(--safe-bottom)]">
    {PRIMARY_NAV.map(({ id, label, icon: Icon }) => <button key={id} type="button" aria-current={id === primaryPage(page) ? 'page' : undefined}
      aria-description={id === 'work' ? workCountDescription(unfinishedWorkCount, reviewCount)
        : id === 'channel' && unreadChannels ? `${unreadChannels} 个未读频道`
        : id === 'automation' ? automationStatus?.description : undefined}
      className="group flex min-h-11 flex-col items-center justify-center gap-0.5 text-[10px] text-muted-foreground active:bg-surface-container aria-current:text-primary" onClick={() => onSelect?.(id)}>
      <span className="relative rounded-md px-4 py-0.5 group-aria-current:bg-secondary-container"><Icon size={22} />
        {id === 'work' && <WorkCountBadge unfinishedCount={unfinishedWorkCount} reviewCount={reviewCount} />}
        {id === 'channel' && unreadChannels > 0 && <span data-entry-dot="channel" aria-hidden="true" className="absolute right-2 top-0 size-2 rounded-full bg-destructive" />}
        {id === 'automation' && automationStatus?.dot && (
          <span
            data-entry-dot="automation"
            data-automation-dot={automationStatus.dot}
            aria-hidden="true"
            className={cn(
              'absolute right-2 top-0 size-2 rounded-full',
              automationStatus.dot === 'running' ? 'bg-success animate-pulse' : 'bg-destructive',
            )}
          />
        )}
      </span>{label}
    </button>)}
  </nav>;
}
