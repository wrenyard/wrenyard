import { useMemo, useSyncExternalStore } from 'react';

type CollapseState = { collapsedByDefault: boolean; overrides: Readonly<Record<string, boolean>> };

const defaultStorageKey = 'wrenyard.intent-tree-collapse:default';

function readCollapseState(storageKey: string | undefined, fallback: CollapseState): CollapseState {
  if (!storageKey) return fallback;
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage.getItem(storageKey) ?? 'null');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
    const value = parsed as { collapsedByDefault?: unknown; overrides?: unknown };
    if (typeof value.collapsedByDefault !== 'boolean' || !value.overrides || typeof value.overrides !== 'object' || Array.isArray(value.overrides)) {
      return fallback;
    }
    const overrides = Object.fromEntries(Object.entries(value.overrides).map(([key, collapsed]) => {
      if (typeof collapsed !== 'boolean') throw new Error('Invalid collapse override');
      return [key, collapsed];
    }));
    return { collapsedByDefault: value.collapsedByDefault, overrides };
  } catch {
    return fallback;
  }
}

function writeCollapseState(storageKey: string | undefined, state: CollapseState) {
  if (!storageKey) return;
  try { globalThis.localStorage.setItem(storageKey, JSON.stringify(state)); }
  catch { /* Storage may be disabled. */ }
}

function collapseStore(collapsedByDefault: boolean, storageKey?: string) {
  let state: CollapseState = readCollapseState(storageKey, { collapsedByDefault, overrides: {} });
  const listeners = new Set<() => void>();

  function publish(next: CollapseState) {
    state = next;
    writeCollapseState(storageKey, state);
    for (const listener of listeners) listener();
  }

  function setNodeCollapsed(key: string, collapsed: boolean) {
    publish({ ...state, overrides: { ...state.overrides, [key]: collapsed } });
  }

  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    toggleNode(key: string, collapsedByDefault = state.collapsedByDefault) {
      const collapsed = state.overrides[key] ?? collapsedByDefault;
      setNodeCollapsed(key, !collapsed);
    },
    expandPath(keys: string[]) {
      const overrides = { ...state.overrides };
      for (const key of keys) overrides[key] = false;
      publish({ ...state, overrides });
    },
    setAllNodes(collapsed: boolean) {
      publish({ collapsedByDefault: collapsed, overrides: {} });
    },
  };
}

// Regular choices survive page switches, polling and workspace-generation remounts.
const session = collapseStore(true, defaultStorageKey);
export const { toggleNode, setAllNodes } = session;

export function useIntentTreeCollapse(includeArchived: boolean, workspaceId?: string) {
  // Show archived branches expanded without changing the regular tree's choices.
  const storageKey = workspaceId ? `wrenyard.intent-tree-collapse:${workspaceId}` : defaultStorageKey;
  const store = useMemo(() => includeArchived ? collapseStore(false) : workspaceId ? collapseStore(true, storageKey) : session,
    [includeArchived, storageKey, workspaceId]);
  const state = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  return { ...state, toggleNode: store.toggleNode, expandPath: store.expandPath, setAllNodes: store.setAllNodes };
}
