import { useCallback, useEffect, useRef, useState } from 'react';
import { TOGGLE_ACTIVITY } from '../lib/navigation';
import { listen } from '../lib/window-events';

export function useActivityOverlay(compact: boolean) {
  const [open, setOpen] = useState(() => compact && history.state?.wyActivity === true);
  const afterBack = useRef<() => void>(undefined);
  useEffect(() => {
    function pop(event: PopStateEvent) {
      setOpen(compact && event.state?.wyActivity === true);
      const after = afterBack.current;
      afterBack.current = undefined;
      after?.();
    }
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
  }, [compact]);

  const close = useCallback((after?: () => void) => {
    if (compact && history.state?.wyActivity) {
      afterBack.current = after;
      history.back();
    } else {
      setOpen(false);
      after?.();
    }
  }, [compact]);
  const toggle = useCallback(() => {
    if (open) close();
    else {
      if (compact) history.pushState({ ...history.state, wyActivity: true }, '', window.location.href);
      setOpen(true);
    }
  }, [close, compact, open]);
  useEffect(() => listen(TOGGLE_ACTIVITY, toggle), [toggle]);
  return { open, setOpen, close, toggle };
}
