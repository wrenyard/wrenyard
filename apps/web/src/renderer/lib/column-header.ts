/** Slots for column tools and compact page titles, scoped to each retained page. */
import { createContext, createElement, useContext, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import type { ShellPage } from '@/shell-contract';

export type ColumnHeaderSlotKind = 'title' | 'subtitle' | 'actions' | 'mobileAction';

type ColumnHeaderSlotEntry = Record<ColumnHeaderSlotKind, HTMLElement | null>;

const slots = new Map<ShellPage, ColumnHeaderSlotEntry>();
const slotListeners = new Set<() => void>();

function slotEntry(page: ShellPage): ColumnHeaderSlotEntry {
  let entry = slots.get(page);
  if (!entry) {
    entry = { title: null, subtitle: null, actions: null, mobileAction: null };
    slots.set(page, entry);
  }
  return entry;
}

/** Register (or clear, with `null`) one slot element for a page. */
export function registerColumnHeaderSlot(
  page: ShellPage,
  kind: ColumnHeaderSlotKind,
  element: HTMLElement | null,
): void {
  const entry = slotEntry(page);
  if (entry[kind] === element) return;
  entry[kind] = element;
  for (const listener of slotListeners) listener();
}

function subscribeSlots(listener: () => void): () => void {
  slotListeners.add(listener);
  return () => {
    slotListeners.delete(listener);
  };
}

function getSlot(page: ShellPage | null, kind: ColumnHeaderSlotKind): HTMLElement | null {
  if (page === null) return null;
  return slots.get(page)?.[kind] ?? null;
}

/** The DOM element a page should portal its title or actions into. */
export function useColumnHeaderSlot(page: ShellPage | null, kind: ColumnHeaderSlotKind): HTMLElement | null {
  return useSyncExternalStore(subscribeSlots, () => getSlot(page, kind), () => null);
}

/* ------------------------------------------------------------------ */
/* Page context                                                        */
/* ------------------------------------------------------------------ */

const ColumnPageContext = createContext<ShellPage | null>(null);

/** Marks the subtree as belonging to one shell page (one per `Activity`). */
export function ColumnPageProvider({ page, children }: { page: ShellPage; children: ReactNode }) {
  return createElement(ColumnPageContext.Provider, { value: page }, children);
}

/** The shell page the calling component belongs to, even while hidden. */
export function useColumnPage(): ShellPage | null {
  return useContext(ColumnPageContext);
}
