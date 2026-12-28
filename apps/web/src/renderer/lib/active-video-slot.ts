import { useSyncExternalStore } from 'react';

let activeSlot: string | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function snapshot() {
  return activeSlot;
}

/** Claim the single active inline video slot; any previously playing inline video yields its player and decoder. */
export function claimVideoSlot(id: string): void {
  if (activeSlot === id) return;
  activeSlot = id;
  notify();
}

/** Release the inline video slot if this player currently holds it. */
export function releaseVideoSlot(id: string): void {
  if (activeSlot !== id) return;
  activeSlot = null;
  notify();
}

/** Release whichever inline video player is currently active (e.g. when opening the lightbox). */
export function clearVideoSlot(): void {
  if (activeSlot === null) return;
  activeSlot = null;
  notify();
}

export function useVideoSlot(id: string): boolean {
  return useSyncExternalStore(subscribe, snapshot, snapshot) === id;
}
