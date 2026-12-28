import { isShellPage, type ShellPage } from '../../shell-contract';
import { useLayoutEffect, useRef } from 'react';
import { canonicalWorkspaceUrl, detailBaseUrl, detailUrl, readWorkspaceRoute, workspacePageUrl } from './detail-route';
import { bindDetailHistory, EMPTY_DETAIL, getSidePanelState, restoreDetail, type DetailTrail } from './side-panel';

export function stackHistoryPlan(previousDepth: number, nextDepth: number) {
  const delta = nextDepth - previousDepth;
  if (delta > 0) return { kind: 'push', count: delta } as const;
  if (delta < 0) return { kind: 'pop', count: -delta } as const;
  return { kind: 'none' } as const;
}

export interface ConversationLocation { page: 'channel' | 'dm'; id: string; messageId?: string; draft?: string }
interface StackBase {
  page: ShellPage;
  generation: number;
  baseUrl: string;
  baseDepth: number;
  conversation?: ConversationLocation;
  category?: string;
}
interface StackLocation extends StackBase { detail: DetailTrail }

function savedAt(generation: number, state = history.state): StackLocation | undefined {
  const saved = state?.wyLocation as StackLocation | undefined;
  if (saved?.generation !== generation || !saved.detail) return undefined;
  // Earlier Web versions stored the notification inspector in the detail trail.
  const previousTarget: { view: string } | undefined = saved.detail.stack[0]?.target;
  const detail = previousTarget?.view === 'activity' ? EMPTY_DETAIL : saved.detail;
  if (isShellPage(saved.page)) return detail === saved.detail ? saved : { ...saved, detail };
  const base = canonicalWorkspaceUrl(new URL(saved.baseUrl));
  return { ...saved, detail, page: readWorkspaceRoute(base).page, baseUrl: base.href };
}

function currentBase(generation: number, conversation?: ConversationLocation): StackBase {
  const url = detailBaseUrl(new URL(window.location.href));
  const { page } = readWorkspaceRoute(url);
  if (conversation?.page === page) {
    url.searchParams.set('id', conversation.id);
    if (conversation.messageId) url.searchParams.set('message', conversation.messageId);
  } else conversation = undefined;
  return { page, generation, baseUrl: url.href, baseDepth: 0, conversation };
}

export function recordDesktopConversation(generation: number, conversation: ConversationLocation) {
  if (getSidePanelState().stack.length) return;
  const route = readWorkspaceRoute(new URL(window.location.href));
  if (route.page !== conversation.page || route.ticketKey || route.thread) return;
  const base = currentBase(generation, conversation);
  if (base.baseUrl !== window.location.href) write(base, EMPTY_DETAIL, true);
}

/** Restore the last detail trail above the new entry's own list or conversation. */
export function resumeDetailHistory(generation: number, detail: DetailTrail, conversation?: ConversationLocation) {
  if (!detail.stack.length) return;
  const base = currentBase(generation, conversation);
  if (conversation) write(base, EMPTY_DETAIL, true);
  writeDetail(base, detail, 0);
}

function detailDepth(detail: DetailTrail) {
  return detail.stack.length + Number(detail.fullscreen && !detail.standalone);
}

function write(base: StackBase, detail: DetailTrail, replace = false) {
  const url = detailUrl(base.baseUrl, detail.stack, detail.fullscreen);
  const state = { wyStack: base.baseDepth + detailDepth(detail), wyLocation: { ...base, detail } };
  if (replace) history.replaceState(state, '', url);
  else history.pushState(state, '', url);
}

// The fullscreen layer sits above the split root and below related objects.
function writeDetail(base: StackBase, detail: DetailTrail, after: number) {
  for (let level = after + 1; level <= detailDepth(detail); level++) {
    const fullscreen = detail.fullscreen && (detail.standalone || level > 1);
    const stack = detail.stack.slice(0, level - Number(fullscreen && !detail.standalone));
    write(base, { stack, fullscreen, standalone: detail.standalone });
  }
  restoreDetail(detail);
}

/** A copied address has no in-app predecessor. Supply one before restoring its detail. */
export function seedDetailHistory(generation: number, page: ShellPage, detail: DetailTrail,
  conversation?: ConversationLocation, mobileConversation = false) {
  const current = new URL(window.location.href);
  const baseUrl = readWorkspaceRoute(current).fullscreen ? workspacePageUrl(page, current) : detailBaseUrl(current);
  if (conversation) {
    baseUrl.searchParams.set('id', conversation.id);
    if (conversation.messageId) baseUrl.searchParams.set('message', conversation.messageId);
  }
  const base: StackBase = { generation, page, baseUrl: baseUrl.href, baseDepth: Number(mobileConversation), conversation };
  if (mobileConversation) {
    const directory = new URL(baseUrl);
    directory.searchParams.delete('id');
    directory.searchParams.delete('message');
    history.replaceState(null, '', directory);
    write(base, EMPTY_DETAIL);
  } else if (detail.stack.length) {
    history.replaceState(null, '', baseUrl);
  }
  writeDetail(base, detail, 0);
}

/** Both layouts use native history for traversal. Only the compact shell adds directory levels. */
export function useStackHistory(generation: number, options: {
  conversation?: ConversationLocation;
  restoreBase?: (saved: StackBase | undefined) => void;
} = {}) {
  const latest = useRef(options);
  latest.current = options;
  useLayoutEffect(() => {
    let pending: { depth: number; baseUrl: string; apply?: () => void } | undefined;
    function pop(event: PopStateEvent) {
      const saved = savedAt(generation, event.state);
      const request = pending;
      pending = undefined;
      if (saved && request?.apply && request.depth === event.state?.wyStack && request.baseUrl === saved.baseUrl) {
        request.apply();
        return;
      }
      restoreDetail(saved?.detail);
      latest.current.restoreBase?.(saved);
    }
    window.addEventListener('popstate', pop);
    const saved = savedAt(generation);
    if (saved) {
      restoreDetail(saved.detail);
      latest.current.restoreBase?.(saved);
    } else if (generation && history.state?.wyLocation) {
      const base = currentBase(generation);
      history.replaceState(null, '', workspacePageUrl(base.page, new URL(base.baseUrl)));
      restoreDetail();
    }
    const unbind = bindDetailHistory((action, next) => {
      if (pending) return;
      const saved = savedAt(generation);
      const base = saved ?? currentBase(generation, latest.current.conversation);
      const previous = saved?.detail ?? EMPTY_DETAIL;
      const depth = detailDepth(previous);
      function travel(keep: number, apply?: () => void) {
        pending = { depth: base.baseDepth + keep, baseUrl: base.baseUrl, apply };
        history.go(keep - depth);
      }
      if (action === 'close' || action === 'back') {
        const keep = action === 'close' ? 0 : detailDepth(next);
        if (keep < depth) travel(keep);
        else restoreDetail(next);
      } else if (action === 'push') {
        writeDetail(base, next, depth);
      } else if (action === 'fullscreen') {
        if (depth === 1) writeDetail(base, next, 1);
        else if (!next.fullscreen && next.stack.length === 1) travel(1);
        else travel(1, () => writeDetail(base, next, 1));
      } else if (depth) {
        function replaceRoot() {
          const root = { ...next, fullscreen: Boolean(next.standalone) };
          write(base, root, true);
          writeDetail(base, next, 1);
        }
        if (depth > 1) travel(1, replaceRoot);
        else replaceRoot();
      } else {
        const standalone = base.page === 'settings' || base.page === 'agents' || base.page === 'routines';
        if (!saved && base.conversation) write(base, EMPTY_DETAIL, true);
        writeDetail(base, { ...next, fullscreen: standalone, standalone }, 0);
      }
    });
    return () => {
      unbind();
      window.removeEventListener('popstate', pop);
    };
  }, [generation]);
}

/** The phone directory sits one entry below the selected conversation or settings category. */
export function recordMobileDestination(generation: number, page: ShellPage, conversation?: ConversationLocation, category?: string) {
  const activeConversation = conversation?.page === page ? conversation : undefined;
  const activeCategory = page === 'settings' ? category : undefined;
  if (getSidePanelState().stack.length || (!activeConversation && !activeCategory)) return;
  const saved = savedAt(generation);
  if (saved?.conversation?.id === activeConversation?.id && saved?.conversation?.messageId === activeConversation?.messageId && saved?.category === activeCategory && saved?.page === page && saved.baseDepth) return;
  const base = { ...currentBase(generation, activeConversation), page, baseDepth: 1, category: activeCategory };
  const previous = saved?.baseDepth ?? Number(history.state?.wyStack ?? 0);
  write(base, EMPTY_DETAIL, stackHistoryPlan(previous, 1).kind === 'none');
}

export const EDGE_SWIPE_GUARD_PX = 24;
const EDGE_TAP_SLOP_PX = 8;
const INTERACTIVE_TAP_SELECTOR = 'button, a, [role="button"], label, input, select, textarea';

export function isLeftEdgeTouch(clientX: number, threshold = EDGE_SWIPE_GUARD_PX): boolean {
  return clientX >= 0 && clientX <= threshold;
}

/**
 * Block browser left-edge back swipes on compact primary root pages, even when
 * prior entries remain in browser history. Inactive on secondary views so native
 * edge-swipe back continues to traverse conversations, details, settings and overlays.
 */
export function usePrimaryEdgeSwipeGuard(active: boolean): void {
  useLayoutEffect(() => {
    if (!active) return;
    const root = document.documentElement;
    root.dataset.mobilePrimaryRoot = 'true';
    let edgeTouch: { id: number; x: number; y: number; target: EventTarget | null; moved: boolean } | null = null;

    function onTouchStart(event: TouchEvent) {
      if (event.touches.length !== 1) {
        edgeTouch = null;
        return;
      }
      const touch = event.touches[0];
      if (!touch || !isLeftEdgeTouch(touch.clientX)) {
        edgeTouch = null;
        return;
      }
      if (event.cancelable) event.preventDefault();
      edgeTouch = event.cancelable
        ? { id: touch.identifier ?? 0, x: touch.clientX, y: touch.clientY, target: event.target, moved: false }
        : null;
    }

    function onTouchMove(event: TouchEvent) {
      if (!edgeTouch) return;
      const touch = Array.from(event.touches).find(candidate => (candidate.identifier ?? 0) === edgeTouch!.id) ?? event.touches[0];
      if (!touch) return;
      const dx = Math.abs(touch.clientX - edgeTouch.x);
      const dy = Math.abs(touch.clientY - edgeTouch.y);
      if (dx > EDGE_TAP_SLOP_PX || dy > EDGE_TAP_SLOP_PX) edgeTouch.moved = true;
      if (dx >= dy && event.cancelable) event.preventDefault();
    }

    function onTouchEnd(event: TouchEvent) {
      if (!edgeTouch) return;
      const ended = Array.from(event.changedTouches ?? []).find(candidate => (candidate.identifier ?? 0) === edgeTouch!.id) ?? event.changedTouches?.[0];
      const current = edgeTouch;
      edgeTouch = null;
      if (!ended || current.moved) return;
      const dx = Math.abs(ended.clientX - current.x);
      const dy = Math.abs(ended.clientY - current.y);
      if (dx > EDGE_TAP_SLOP_PX || dy > EDGE_TAP_SLOP_PX) return;
      const target = current.target;
      if (!target || typeof (target as Element).closest !== 'function') return;
      const interactive = (target as Element).closest<HTMLElement>(INTERACTIVE_TAP_SELECTOR);
      if (!interactive || !interactive.isConnected) return;
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(interactive.tagName)) interactive.focus();
      interactive.click();
    }

    function onTouchCancel() {
      edgeTouch = null;
    }

    window.addEventListener('touchstart', onTouchStart, { passive: false, capture: true });
    window.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
    window.addEventListener('touchend', onTouchEnd, { passive: true, capture: true });
    window.addEventListener('touchcancel', onTouchCancel, { passive: true, capture: true });
    return () => {
      delete root.dataset.mobilePrimaryRoot;
      window.removeEventListener('touchstart', onTouchStart, { capture: true });
      window.removeEventListener('touchmove', onTouchMove, { capture: true });
      window.removeEventListener('touchend', onTouchEnd, { capture: true });
      window.removeEventListener('touchcancel', onTouchCancel, { capture: true });
    };
  }, [active]);
}
