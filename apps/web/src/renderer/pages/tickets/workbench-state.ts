import type { TicketDiffScope } from '@wrenyard/protocol/workspace';

export type DetailTab = 'discussion' | 'sessions' | 'verification' | 'changes' | 'attachments' | 'related';

export interface TicketViewState {
  draft: string;
  tab: DetailTab;
  checks: Map<string, boolean>;
  showAll: boolean;
}

// The shell remounts the detail when entering mobile mode. A fresh navigation gets a new target.
const views = new WeakMap<object, TicketViewState>();

export function ticketViewState(target?: object & { tab?: DetailTab }): TicketViewState {
  const saved = target && views.get(target);
  if (saved) return saved;
  const view: TicketViewState = { draft: '', tab: target?.tab ?? 'discussion', checks: new Map(), showAll: false };
  if (target) views.set(target, view);
  return view;
}

export interface TicketDiffState {
  /** The scope the diff view shows; the entry's own scope until the reader picks another. */
  selection: { scope: TicketDiffScope; commit?: string };
  /** Files the reader collapsed or expanded, by scope and path. */
  open: Map<string, boolean>;
  /** Folders of the file tree the reader folded, by path. */
  folded: Set<string>;
}

const diffs = new WeakMap<object, TicketDiffState>();

/** The diff view keeps its selected scope and collapsed files the same way, across the same remounts. */
export function ticketDiffState(target?: object, selection?: { scope?: TicketDiffScope; commit?: string }): TicketDiffState {
  const saved = target && diffs.get(target);
  if (saved) return saved;
  const state: TicketDiffState = { selection: { scope: selection?.scope ?? 'all', ...(selection?.commit && { commit: selection.commit }) }, open: new Map(), folded: new Set() };
  if (target) diffs.set(target, state);
  return state;
}
