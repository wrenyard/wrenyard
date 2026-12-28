import { queryOptions, useQuery, type QueryClient, type QueryKey } from '@tanstack/react-query';
import type { TicketSummaryFilter } from '@wrenyard/protocol/workspace';
import { attachmentEvidence } from '../../ticket-evidence';
import type { WorkspaceBridge } from '../../workspace-bridge';

const eventBatchMs = 80;
const retryMinMs = 45_000;
const retryMaxMs = 300_000;
const onDemand = {
  staleTime: Infinity,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

export function ticketSummaryKey(generation: number, filter: TicketSummaryFilter = {}) {
  return ['workspace', generation, 'ticket-summaries', filter] as const;
}

export function useTicketSummaries(api: WorkspaceBridge['ticket'] | undefined, generation: number, filter: TicketSummaryFilter, enabled = true) {
  return useQuery({ ...onDemand, queryKey: ticketSummaryKey(generation, filter),
    queryFn: ({ signal }) => api!.summaries(filter, signal), enabled: enabled && generation > 0 && Boolean(api) });
}

export function isMissingTicket(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  return ('code' in error && error.code === 'ticket_not_found') ||
    ('data' in error && !!error.data && typeof error.data === 'object' && 'code' in error.data && error.data.code === 'ticket_not_found');
}

export function ticketDetailQuery(api: WorkspaceBridge['ticket'], generation: number, key: string) {
  return queryOptions({ ...onDemand, queryKey: ['workspace', generation, 'ticket', key],
    queryFn: ({ signal }) => api.get({ key }, signal), retry: (attempt, error) => !isMissingTicket(error) && attempt < 1 });
}

export function ticketEvidenceQuery(api: WorkspaceBridge['ticket'] | undefined, generation: number, key: string, enabled: boolean) {
  return queryOptions({ ...onDemand, queryKey: ['workspace', generation, 'ticket-evidence-record', key],
    queryFn: ({ signal }) => api!.attachments.list({ key }, signal).then(attachmentEvidence), enabled: enabled && Boolean(api), retry: false });
}

export function ticketTreeQuery(api: WorkspaceBridge['ticket'], generation: number, includeArchived: boolean) {
  return queryOptions({ ...onDemand, queryKey: ['workspace', generation, 'intent-tree', { includeArchived }] as const,
    queryFn: () => api.tree({ includeArchived }) });
}

export function isOnDemandTicketQuery(key: QueryKey) {
  return key[0] === 'workspace' && (key[2] === 'intent-tree' || key[2] === 'ticket-summaries' || key[2] === 'ticket-evidence-record' || key[2] === 'ticket' && (key.length === 4 || key[4] === 'chat' || key[4] === 'sessions'));
}

/** Invalidate a burst once. Only observed, enabled queries fetch, including during a stream outage. */
export function installTicketRefresh(client: QueryClient, streamsReady: () => boolean) {
  let batch: ReturnType<typeof setTimeout> | undefined;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  let delay = retryMinMs;
  let all = false;
  const keys = new Set<string>();
  const active = () => client.getQueryCache().findAll({ type: 'active', predicate: query => isOnDemandTicketQuery(query.queryKey) }).length > 0;

  function flush() {
    batch = undefined;
    const changed = new Set(keys);
    const everyTicket = all;
    keys.clear();
    all = false;
    const filter = { predicate: ({ queryKey }: { queryKey: QueryKey }) => {
      if (!isOnDemandTicketQuery(queryKey)) return false;
      if (everyTicket || queryKey[2] === 'intent-tree') return true;
      if (queryKey[2] !== 'ticket-summaries') return changed.has(String(queryKey[3]));
      const requested = (queryKey[3] as TicketSummaryFilter | undefined)?.keys;
      return !requested || requested.some(key => changed.has(key));
    } };
    // A response started before the event may contain an earlier revision or details. Cancel even an initial load.
    void client.cancelQueries(filter).then(() => client.invalidateQueries(filter));
  }

  function schedule(key?: string) {
    if (key) keys.add(key);
    else all = true;
    batch ??= setTimeout(flush, eventBatchMs);
  }

  function outageCheck() {
    if (streamsReady() || document.visibilityState === 'hidden' || !active()) {
      clearTimeout(fallback);
      fallback = undefined;
      delay = retryMinMs;
    } else {
      fallback ??= setTimeout(() => {
        fallback = undefined;
        schedule();
        delay = Math.min(delay * 2, retryMaxMs);
        outageCheck();
      }, delay);
    }
  }

  function changed(event: Event) { schedule((event as CustomEvent<string | undefined>).detail); }
  function visible() {
    if (document.visibilityState !== 'hidden') schedule();
    outageCheck();
  }
  window.addEventListener('ticket-data-changed', changed);
  window.addEventListener('ticket-stream-state', outageCheck);
  window.addEventListener('online', visible);
  window.addEventListener('focus', visible);
  window.addEventListener('pageshow', visible);
  document.addEventListener('visibilitychange', visible);
  const unsubscribe = client.getQueryCache().subscribe(event => {
    if (event.type === 'observerAdded' || event.type === 'observerRemoved' || event.type === 'observerOptionsUpdated') outageCheck();
  });
  outageCheck();
  return () => {
    clearTimeout(batch);
    clearTimeout(fallback);
    unsubscribe();
    window.removeEventListener('ticket-data-changed', changed);
    window.removeEventListener('ticket-stream-state', outageCheck);
    window.removeEventListener('online', visible);
    window.removeEventListener('focus', visible);
    window.removeEventListener('pageshow', visible);
    document.removeEventListener('visibilitychange', visible);
  };
}
