import { useMemo, useSyncExternalStore } from 'react';

type CollapseState = { collapsedByDefault: boolean; overrides: Readonly<Record<string, boolean>> };

function collapseStore(collapsedByDefault: boolean) {
  let state: CollapseState = { collapsedByDefault, overrides: {} };
  const listeners = new Set<() => void>();

  function publish(next: CollapseState) {
    state = next;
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

// Unfiltered choices survive page switches, polling and workspace-generation remounts.
const session = collapseStore(true);
export const { toggleNode, setAllNodes } = session;

export function useIntentTreeCollapse(filter?: string) {
  // Each new filter starts expanded so matches are visible. Collapsing a filtered
  // branch leaves the original choices intact when the filter is cleared.
  const store = useMemo(() => filter === undefined ? session : collapseStore(false), [filter]);
  const state = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  return { ...state, toggleNode: store.toggleNode, expandPath: store.expandPath, setAllNodes: store.setAllNodes };
}
