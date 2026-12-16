import { useLayoutEffect, useState } from 'react';

// Safari exposes navigator.standalone on iOS. Keep its installed web app
// within the system viewport so the status bar's scroll-edge effect stays above the shell.
export function bootViewport() {
  const { standalone } = window.navigator as Navigator & { standalone?: boolean };
  if (standalone || (standalone === false && window.matchMedia('(display-mode: standalone)').matches)) {
    document.documentElement.dataset.iosStandalone = '';
    return;
  }

  const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (viewport) viewport.content = viewport.content.replace('viewport-fit=contain', 'viewport-fit=cover');
}

export const KEYBOARD_THRESHOLD = 120;
export function viewportMetrics({ innerHeight, visualViewport }: {
  innerHeight: number; visualViewport?: { height: number; offsetTop: number } | null;
}) {
  const appHeight = visualViewport ? Math.round(visualViewport.height) : innerHeight;
  const keyboardInset = visualViewport ? Math.max(0, Math.round(innerHeight - visualViewport.height - visualViewport.offsetTop)) : 0;
  return { appHeight, keyboardInset, keyboardOpen: keyboardInset >= KEYBOARD_THRESHOLD };
}
export function useVisualViewport(enabled: boolean) {
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (!enabled) return;
    const root = document.documentElement;
    const vv = window.visualViewport;
    let frame = 0;
    let restingHeight = window.innerHeight;
    let restingWidth = window.innerWidth;
    function update() {
      frame = 0;
      const editing = document.activeElement?.matches('textarea, input:not([type=button]):not([type=submit]), [contenteditable=true]');
      if (!editing || restingWidth !== window.innerWidth) {
        restingWidth = window.innerWidth;
        restingHeight = window.innerHeight;
      }
      const { appHeight, keyboardInset, keyboardOpen: overlayKeyboard } = viewportMetrics(window);
      // Chromium can resize both viewports equally. Compare against the unfocused layout in that mode.
      const keyboardOpen = overlayKeyboard || Boolean(editing && restingHeight - window.innerHeight >= KEYBOARD_THRESHOLD);
      root.style.setProperty('--app-height', `${appHeight}px`);
      root.style.setProperty('--keyboard-inset', `${keyboardInset}px`);
      if (keyboardOpen) root.dataset.keyboard = 'open';
      else delete root.dataset.keyboard;
      if (keyboardOpen && window.scrollY) window.scrollTo(0, 0);
      setOpen(keyboardOpen);
    }
    function schedule() { if (!frame) frame = requestAnimationFrame(update); }
    update();
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule);
    document.addEventListener('focusout', schedule);
    vv?.addEventListener('resize', schedule);
    vv?.addEventListener('scroll', schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule);
      document.removeEventListener('focusout', schedule);
      vv?.removeEventListener('resize', schedule);
      vv?.removeEventListener('scroll', schedule);
      root.style.removeProperty('--app-height');
      root.style.removeProperty('--keyboard-inset');
      delete root.dataset.keyboard;
    };
  }, [enabled]);
  return enabled && open;
}
