import { useSyncExternalStore } from 'react';
import type { ResolvedAppearance } from '@/shell-contract';
import { onAppearanceChanged, shell } from './desktop.js';

let current: ResolvedAppearance = shell?.initialAppearance ?? { dark: false, reduceMotion: false };
const appearanceListeners = new Set<() => void>();

function applyToDocument(appearance: ResolvedAppearance, switching: boolean): void {
  const root = document.documentElement;
  if (switching) {
    // Suppress transitions for one frame so all colors change together.
    root.dataset.appearanceSwitching = 'true';
    requestAnimationFrame(() => {
      delete root.dataset.appearanceSwitching;
    });
  }
  root.classList.toggle('dark', appearance.dark);
  root.dataset.motion = appearance.reduceMotion ? 'reduce' : 'system';
  const chromeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  const shellColor = getComputedStyle(root).getPropertyValue('--surface-shell').trim();
  if (chromeColor && shellColor) chromeColor.content = shellColor;
}

function publish(next: ResolvedAppearance): void {
  if (next.dark === current.dark && next.reduceMotion === current.reduceMotion) return;
  current = next;
  applyToDocument(next, true);
  for (const listener of appearanceListeners) listener();
}

if (shell) onAppearanceChanged(publish);

function subscribeAppearance(listener: () => void): () => void {
  appearanceListeners.add(listener);
  return () => {
    appearanceListeners.delete(listener);
  };
}

function getAppearance(): ResolvedAppearance {
  return current;
}

export function useAppearance(): ResolvedAppearance {
  return useSyncExternalStore(subscribeAppearance, getAppearance, getAppearance);
}

/** Apply the saved color mode and motion preference before React mounts. */
export function bootAppearance(): void {
  applyToDocument(current, false);
}
