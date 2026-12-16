import { createContext, createElement, useContext, useLayoutEffect, useSyncExternalStore, type ReactNode } from 'react';

export type ShellLayout = 'regular' | 'compact';
export const COMPACT_MAX_WIDTH = 767;
export function layoutOverrideFromSearch(search: string): ShellLayout | null {
  const layout = new URLSearchParams(search).get('layout');
  return layout === 'compact' || layout === 'regular' ? layout : null;
}
export function resolveShellLayout({ width, override }: { width: number; override?: ShellLayout | null }): ShellLayout {
  return override ?? (width <= COMPACT_MAX_WIDTH ? 'compact' : 'regular');
}
const regular = (): ShellLayout => 'regular';
function currentLayout() {
  return resolveShellLayout({ width: window.innerWidth, override: layoutOverrideFromSearch(location.search) });
}
function subscribe(update: () => void) {
  const media = matchMedia(`(max-width: ${COMPACT_MAX_WIDTH}px)`);
  media.addEventListener('change', update);
  return () => media.removeEventListener('change', update);
}
const fixed = () => () => {};
export const LayoutContext = createContext<ShellLayout>('regular');
export function LayoutProvider({ value, children }: { value?: ShellLayout; children: ReactNode }) {
  const layout = useSyncExternalStore(value ? fixed : subscribe, value ? () => value : currentLayout, value ? () => value : regular);
  useLayoutEffect(() => { document.documentElement.dataset.layout = layout; }, [layout]);
  return createElement(LayoutContext.Provider, { value: layout }, children);
}
export function useShellLayout() { return useContext(LayoutContext); }
