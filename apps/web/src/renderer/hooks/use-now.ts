import { useSyncExternalStore } from 'react';

/**
 * One shared wall-clock ticker for the whole page. Every `Elapsed` and the
 * running timeline subscribe here instead of starting their own interval; the
 * timer stops as soon as the last subscriber unsubscribes.
 */

const subscribers = new Set<() => void>();
let current = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;

function tick(): void {
  current = Date.now();
  for (const notify of [...subscribers]) notify();
}

function subscribe(listener: () => void): () => void {
  subscribers.add(listener);
  if (subscribers.size === 1) {
    current = Date.now();
    timer = setInterval(tick, 1000);
  }
  return () => {
    subscribers.delete(listener);
    if (subscribers.size === 0 && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

function getSnapshot(): number {
  return current;
}

/** Current epoch milliseconds, refreshed once per second while mounted. */
export function useNow(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Current epoch milliseconds, refreshed once a minute and within a second after each of `deadlines` has passed. */
export function useNowPast(deadlines: readonly number[]): number {
  const passed = useSyncExternalStore(subscribe, latestPassed, latestPassed);
  return Math.max(useNowMinute(), passed);

  // The value only moves when a deadline passes, so the caller does not render on every tick.
  function latestPassed() {
    return deadlines.reduce((latest, deadline) => deadline < current && deadline + 1 > latest ? deadline + 1 : latest, 0);
  }
}

/** Minutes from now until `at`, rounded up. Zero once it has passed or without a time. The caller re-renders only when the count changes. */
export function useMinutesUntil(at: string | undefined): number {
  return useSyncExternalStore(subscribe, minutesLeft, minutesLeft);

  function minutesLeft() {
    const left = at ? Date.parse(at) - current : 0;
    return left > 0 ? Math.ceil(left / 60_000) : 0;
  }
}

function getMinute(): number {
  return Math.floor(current / 60_000) * 60_000;
}

/** Current epoch milliseconds rounded down to the minute, so the caller re-renders at most once a minute. */
export function useNowMinute(): number {
  return useSyncExternalStore(subscribe, getMinute, getMinute);
}
