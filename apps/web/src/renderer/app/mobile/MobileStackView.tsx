import { Activity, useEffect, useState, type ReactNode } from 'react';
import { cn } from 'cn';
import { backSidePanel, type DetailEntry } from '../../lib/side-panel';
import { detailPresentation } from '../side-panel/SidePanelView';
import { MobileTopBar } from './MobileTopBar';
import { prefersReducedMotion } from '../../lib/motion';

/**
 * Safari's edge swipe and the Android back gesture are history traversals, and
 * the top bar button is one too, so every exit arrives as the same popstate.
 * The view owns no gesture of its own: beside the system's it would traverse twice.
 */
export function MobileStackView({ stack, renderEntry, titleForEntry = tab => detailPresentation(tab).title, topBarTitleForEntry, topBarActionForEntry }: {
  stack: readonly DetailEntry[]; renderEntry: (tab: DetailEntry) => ReactNode; titleForEntry?: (tab: DetailEntry) => string;
  topBarTitleForEntry?: (tab: DetailEntry) => ReactNode;
  topBarActionForEntry?: (tab: DetailEntry) => ReactNode;
}) {
  const top = stack.at(-1);
  const [previous, setPrevious] = useState(top);
  const [enteringId, setEnteringId] = useState(() => prefersReducedMotion() ? undefined : top?.id);
  const [leaving, setLeaving] = useState<DetailEntry>();
  if (previous?.id !== top?.id) {
    setPrevious(top);
    const reduced = prefersReducedMotion();
    const exiting = !reduced && previous && !stack.some(tab => tab.id === previous.id) ? previous : undefined;
    setLeaving(exiting);
    setEnteringId(exiting || reduced ? undefined : top?.id);
  }
  useEffect(() => {
    if (!leaving) return;
    // Also release the exiting page if animations are disabled by a user stylesheet.
    const timer = setTimeout(() => setLeaving(undefined), 160);
    return () => clearTimeout(timer);
  }, [leaving]);
  if (!top && !leaving) return null;
  const layers = leaving ? [...stack, leaving] : stack;
  return <div className="pointer-events-none fixed inset-0 z-50 h-[var(--app-height,100dvh)] overflow-hidden">
    {layers.map((tab, index) => {
      const active = tab === top;
      const exiting = tab === leaving;
      const title = titleForEntry(tab);
      const topBarTitle = topBarTitleForEntry?.(tab) ?? title;
      const view = (tab.channelPanel ?? tab.target).view;
      return <Activity key={`${index}:${tab.id}`} mode={active || exiting ? 'visible' : 'hidden'}><section aria-label={title} aria-hidden={!active} inert={!active}
        data-slide={exiting ? 'out' : active && tab.id === enteringId ? 'in' : undefined}
        onAnimationEnd={event => {
          if (event.currentTarget !== event.target) return;
          if (exiting) setLeaving(undefined);
          else if (active) setEnteringId(undefined);
        }}
        className="mobile-stack-layer absolute inset-0 flex min-w-0 flex-col bg-surface-canvas pl-(--safe-left) pr-(--safe-right) aria-[hidden=false]:pointer-events-auto">
        <MobileTopBar title={topBarTitle} action={topBarActionForEntry?.(tab)} canBack onBack={backSidePanel} slots={false} />
        <div className={cn('min-h-0 flex-1', view === 'bot-profile' ? 'overflow-x-hidden overflow-y-auto' : 'overflow-auto', view === 'ticket' && 'overscroll-none')}>{renderEntry(tab)}</div>
      </section></Activity>;
    })}
  </div>;
}
