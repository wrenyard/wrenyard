import { useEffect, useState } from 'react';

/** Whether motion is reduced by the OS or by an explicit `data-motion="reduce"`. */
export function prefersReducedMotion(): boolean {
  if (typeof document === 'undefined') return false;
  return document.documentElement.dataset.motion === 'reduce' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

/** Lifecycle phases of a presence-animated element. */
export type AnimatedPresenceState = 'entering' | 'open' | 'exiting' | 'closed';

/**
 * Mount/unmount wrapper that keeps an element in the DOM for its exit
 * transition. Consumers render while `mounted` and mirror `state` onto a
 * `data-presence` attribute; the CSS motion classes do the animating.
 */
export function useAnimatedPresence(open: boolean): {
  mounted: boolean;
  state: AnimatedPresenceState;
} {
  const [mounted, setMounted] = useState(open);
  const [state, setState] = useState<AnimatedPresenceState>(
    open ? 'entering' : 'closed',
  );

  useEffect(() => {
    if (open) {
      setMounted(true);
      if (prefersReducedMotion()) {
        setState('open');
        return;
      }
      setState('entering');
      // Promote to `open` only after the entering styles have painted twice,
      // so the transition from the collapsed width actually runs.
      let secondFrame = 0;
      const firstFrame = requestAnimationFrame(() => {
        secondFrame = requestAnimationFrame(() => setState('open'));
      });
      return () => {
        cancelAnimationFrame(firstFrame);
        cancelAnimationFrame(secondFrame);
      };
    }

    setState((current) => (current === 'closed' ? 'closed' : 'exiting'));
    if (prefersReducedMotion()) {
      setMounted(false);
      setState('closed');
      return;
    }
    const timer = window.setTimeout(() => {
      setMounted(false);
      setState('closed');
    }, 120);
    return () => window.clearTimeout(timer);
  }, [open]);

  return { mounted, state };
}
