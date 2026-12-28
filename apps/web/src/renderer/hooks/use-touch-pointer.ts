import { useSyncExternalStore } from 'react';

const TOUCH_QUERIES = ['(pointer: coarse)', '(hover: none)'] as const;

function isTouchPointer(): boolean {
  return TOUCH_QUERIES.some(query => globalThis.matchMedia?.(query)?.matches === true);
}

function subscribeTouchPointer(update: () => void) {
  const lists = TOUCH_QUERIES.map(query => globalThis.matchMedia?.(query));
  for (const list of lists) list?.addEventListener?.('change', update);
  return () => {
    for (const list of lists) list?.removeEventListener?.('change', update);
  };
}

export function useTouchPointer(): boolean {
  return useSyncExternalStore(subscribeTouchPointer, isTouchPointer, () => false);
}
