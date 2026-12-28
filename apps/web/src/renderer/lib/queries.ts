import { queryOptions } from '@tanstack/react-query';
import { useMemo, useSyncExternalStore } from 'react';
import type { WorkspaceBridge } from '../../workspace-bridge';
import { shell } from '@/renderer/lib/desktop';
import { offlineOwner, type Devices, type OfflineOwner, type OwnedTicket } from './offline-owner';
import { transport, type NodeState } from './node-transport';
import { listen } from './window-events';

/**
 * Shared shell snapshot queries. These are the single cache owners for the
 * daemon bridge reads: the app-level query client
 * invalidates the same keys on push events (see `app/query-client`), so the app
 * and pages consume these options instead of re-declaring the bridge call.
 */
/** Model catalog cache freshness in the renderer (5 minutes); daemon pushes `config.models.updated` on background refresh. */
export const MODEL_SETTINGS_STALE_TIME_MS = 5 * 60_000;

export const modelSettingsQuery = queryOptions({
  queryKey: ['config', 'models'] as const,
  queryFn: () => shell.config.models.get(),
  staleTime: MODEL_SETTINGS_STALE_TIME_MS,
});

export function projectCatalogQuery(project: WorkspaceBridge['project'], generation: number) {
  return queryOptions({ queryKey: ['workspace', generation, 'project-catalog'], queryFn: () => project.catalog() });
}

export const daemonQuery = queryOptions({
  queryKey: ['daemon'] as const,
  queryFn: () => shell.getDaemon(),
  staleTime: 5_000,
});

/**
 * Every node and the route it is on. The transport probes on page load, every 30 s and whenever the page is
 * visible again; the sidebar entry and the settings connection section read the same list.
 */
export function useNodes(): NodeState[] {
  return useSyncExternalStore(transport.subscribe, transport.nodes, transport.nodes);
}

/** Whether the transport finished a probe round; until then no device is known to be online or offline. */
export function useNodesSettled(): boolean {
  return useSyncExternalStore(transport.subscribe, transport.settled, transport.settled);
}

/** The devices as far as the Web knows them; a device that comes back or drops updates every ticket that belongs to it. */
export function useDevices(): Devices {
  const nodes = useNodes();
  const settled = useNodesSettled();
  return useMemo(() => ({ nodes, settled }), [nodes, settled]);
}

/** The offline device an execution ticket belongs to, or undefined while it is online or unknown. */
export function useOfflineOwner(ticket: OwnedTicket | undefined): OfflineOwner | undefined {
  return offlineOwner(ticket, useDevices());
}

/** The same for a view that only knows the ticket key; the transport indexed the ticket's type and device when it was read. */
export function useTicketOffline(ticketKey: string): OfflineOwner | undefined {
  return useOfflineOwner(transport.ticketRef(ticketKey));
}

const subscribePendingTickets = (change: () => void) => listen('web-ticket-pending', change);

export function usePendingTicketPatch() {
  useSyncExternalStore(subscribePendingTickets, transport.pendingVersion, transport.pendingVersion);
  return transport.pendingPatch;
}

/**
 * Full shell settings snapshot. Shared because both the settings page and the
 * status bar read service health and version details, so a single cache owner
 * avoids a second bridge fetch.
 */
export const settingsQueryKey = ['shell', 'settings'] as const;

export const settingsQuery = queryOptions({
  queryKey: settingsQueryKey,
  queryFn: () => shell.getSettings(),
  staleTime: 30_000,
});

/**
 * Browser preferences. Shared
 * because the settings page and the status bar both read the same snapshot; a
 * `preferences-changed` push invalidates this key once at module load.
 */
export const preferencesQueryKey = ['preferences'] as const;

export const preferencesQuery = queryOptions({
  queryKey: preferencesQueryKey,
  queryFn: () => shell.getPreferences(),
  staleTime: 30_000,
});
