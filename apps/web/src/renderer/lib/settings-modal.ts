import { useSyncExternalStore } from 'react';

export interface SettingsModalTarget {
  category?: string;
  bot?: string;
  target?: string;
}

export interface SettingsModalState {
  open: boolean;
  requestToken: number;
  target?: SettingsModalTarget;
}

let state: SettingsModalState = { open: false, requestToken: 0 };
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function openSettingsModal(target?: SettingsModalTarget): void {
  const nextTarget = target && (target.category || target.bot || target.target)
    ? { ...target }
    : undefined;
  state = {
    open: true,
    requestToken: state.requestToken + 1,
    target: nextTarget,
  };
  emit();
}

export function closeSettingsModal(): void {
  if (!state.open && state.target === undefined) return;
  state = { open: false, requestToken: state.requestToken };
  emit();
}

export function useSettingsModalState(): SettingsModalState {
  return useSyncExternalStore(subscribe, () => state, () => state);
}
