import { useEffect, useLayoutEffect, useState } from 'react';

// Only iOS exposes navigator.standalone, even when other platforms match the display mode.
export function bootViewport() {
  const { standalone } = window.navigator as Navigator & { standalone?: boolean };
  if (standalone || (standalone === false && window.matchMedia('(display-mode: standalone)').matches)) {
    document.documentElement.dataset.iosStandalone = '';
  }
}

export const KEYBOARD_THRESHOLD = 120;
const EDITABLE_FIELD_SELECTOR =
  'textarea, input:not([type=button]):not([type=submit]):not([type=reset]):not([type=checkbox]):not([type=radio]), [contenteditable=true]';

export function isEditableField(element: Element | null | undefined): element is HTMLElement {
  return Boolean(element instanceof HTMLElement && element.matches(EDITABLE_FIELD_SELECTOR));
}

export function viewportMetrics({ innerHeight, visualViewport }: {
  innerHeight: number; visualViewport?: { height: number; offsetTop: number } | null;
}) {
  const appHeight = visualViewport ? Math.round(visualViewport.height) : innerHeight;
  const keyboardInset = visualViewport ? Math.max(0, Math.round(innerHeight - visualViewport.height - visualViewport.offsetTop)) : 0;
  return { appHeight, keyboardInset, keyboardOpen: keyboardInset >= KEYBOARD_THRESHOLD };
}

/** Keep a focused editable field visible inside its scrollable sheet without scrolling the document. */
export function scrollFocusedFieldIntoContainer(
  container: HTMLElement,
  target: Element | null = document.activeElement,
) {
  if (!isEditableField(target) || !container.contains(target)) return;
  const containerRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  if (containerRect.height > 0 && targetRect.height > 0) {
    if (container.scrollHeight <= container.clientHeight) return;
    const pad = Math.min(16, Math.max(0, Math.floor((containerRect.height - targetRect.height) / 2)));
    const visibleTop = containerRect.top + pad;
    const visibleBottom = containerRect.bottom - pad;
    if (targetRect.bottom > visibleBottom) {
      container.scrollTop += Math.ceil(targetRect.bottom - visibleBottom);
    } else if (targetRect.top < visibleTop) {
      container.scrollTop -= Math.ceil(visibleTop - targetRect.top);
    }
    return;
  }
  target.scrollIntoView?.({ block: 'nearest' });
}

export function useScrollFocusedIntoContainer(container: HTMLElement | null, enabled: boolean) {
  useEffect(() => {
    if (!enabled || !container) return;
    const vv = window.visualViewport;
    let frame = 0;
    let pendingTarget: Element | null = null;
    function sync() {
      frame = 0;
      const target = pendingTarget ?? document.activeElement;
      pendingTarget = null;
      scrollFocusedFieldIntoContainer(container!, target);
    }
    function schedule(target?: Element | null) {
      if (target !== undefined) pendingTarget = target;
      if (!frame) frame = requestAnimationFrame(sync);
    }
    function handleFocusIn(event: FocusEvent) {
      schedule(event.target instanceof Element ? event.target : null);
    }
    function handleViewportChange() {
      schedule();
    }
    container.addEventListener('focusin', handleFocusIn);
    window.addEventListener('resize', handleViewportChange);
    vv?.addEventListener('resize', handleViewportChange);
    vv?.addEventListener('scroll', handleViewportChange);
    if (document.activeElement && container.contains(document.activeElement)) {
      schedule(document.activeElement);
    }
    return () => {
      cancelAnimationFrame(frame);
      container.removeEventListener('focusin', handleFocusIn);
      window.removeEventListener('resize', handleViewportChange);
      vv?.removeEventListener('resize', handleViewportChange);
      vv?.removeEventListener('scroll', handleViewportChange);
    };
  }, [container, enabled]);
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
      const currentVv = window.visualViewport;
      const editing = isEditableField(document.activeElement);
      if (!editing || restingWidth !== window.innerWidth) {
        restingWidth = window.innerWidth;
        restingHeight = window.innerHeight;
      }
      const { appHeight, keyboardInset, keyboardOpen: overlayKeyboard } = viewportMetrics(window);
      // Chromium can resize both viewports equally. Compare against the unfocused layout in that mode.
      const keyboardOpen = overlayKeyboard || Boolean(editing && restingHeight - window.innerHeight >= KEYBOARD_THRESHOLD);
      if (currentVv) {
        root.style.setProperty('--vv-top', `${currentVv.offsetTop}px`);
        root.style.setProperty('--vv-height', `${currentVv.height}px`);
      }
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
    document.addEventListener('focusin', schedule);
    document.addEventListener('focusout', schedule);
    vv?.addEventListener('resize', schedule);
    vv?.addEventListener('scroll', schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule);
      document.removeEventListener('focusin', schedule);
      document.removeEventListener('focusout', schedule);
      vv?.removeEventListener('resize', schedule);
      vv?.removeEventListener('scroll', schedule);
      root.style.removeProperty('--vv-top');
      root.style.removeProperty('--vv-height');
      root.style.removeProperty('--app-height');
      root.style.removeProperty('--keyboard-inset');
      delete root.dataset.keyboard;
    };
  }, [enabled]);
  return enabled && open;
}
