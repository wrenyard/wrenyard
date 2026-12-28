import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Shield } from 'lucide-react';
import { cn } from 'cn';
import type {
  ConnectorListResult,
  ConnectorRecord,
} from '@wrenyard/protocol/agent';
import type {
  RoutedConnectorDeleteParams,
  RoutedConnectorSaveParams,
  RoutedConnectorSetEnabledParams,
  RoutedConnectorTestParams,
} from '@/shell-contract';
import { agentRequest } from '@/renderer/lib/desktop';

export const connectorsQueryKey = ['connectors'] as const;

export const CONNECTOR_SECURITY_NOTICE = '凭据仅保存在本机，不会同步到工作区';

/** Shared React Query hook for listing connectors, polling faster while any connector is connecting. */
export function useConnectorsQuery() {
  return useQuery({
    queryKey: connectorsQueryKey,
    queryFn: () => agentRequest('connector.list'),
    refetchInterval: query => (query.state.data?.connectors.some(connector => connector.status === 'connecting') ? 1000 : 3000),
  });
}

function sameConnector(
  left: Pick<ConnectorRecord, 'id' | 'nodeKey'>,
  right: Pick<ConnectorRecord, 'id' | 'nodeKey'>,
): boolean {
  if (left.id !== right.id) return false;
  if (left.nodeKey && right.nodeKey) return left.nodeKey === right.nodeKey;
  return true;
}

function upsertConnectorInCache(cache: ReturnType<typeof useQueryClient>, record: ConnectorRecord) {
  cache.setQueryData<ConnectorListResult>(connectorsQueryKey, current => {
    if (!current) return current;
    const exists = current.connectors.some(connector => sameConnector(connector, record));
    return {
      connectors: exists
        ? current.connectors.map(connector => (sameConnector(connector, record) ? record : connector))
        : [...current.connectors, record],
    };
  });
}

function removeConnectorFromCache(
  cache: ReturnType<typeof useQueryClient>,
  connectorId: string,
  nodeKey?: string,
) {
  cache.setQueryData<ConnectorListResult>(connectorsQueryKey, current => {
    if (!current) return current;
    return {
      connectors: current.connectors.filter(connector => !sameConnector(connector, { id: connectorId, nodeKey })),
    };
  });
}

/** Shared mutations for saving, toggling, deleting, and probing connectors. */
export function useConnectorMutations() {
  const cache = useQueryClient();

  const save = useMutation({
    mutationFn: (params: RoutedConnectorSaveParams) => agentRequest('connector.save', params),
    gcTime: 0,
    onSuccess: ({ connector }) => upsertConnectorInCache(cache, connector),
  });

  const toggle = useMutation({
    mutationFn: (params: RoutedConnectorSetEnabledParams) => agentRequest('connector.setEnabled', params),
    onSuccess: ({ connector }) => upsertConnectorInCache(cache, connector),
  });

  const remove = useMutation({
    mutationFn: (params: RoutedConnectorDeleteParams) => agentRequest('connector.delete', params),
    onSuccess: (_result, params) => removeConnectorFromCache(cache, params.id, params.nodeKey),
  });

  const test = useMutation({
    mutationFn: (params: RoutedConnectorTestParams) => agentRequest('connector.test', params),
    gcTime: 0,
  });

  return { save, toggle, remove, test };
}

/** Scrub any typed secret strings from client-side diagnostic or error text before displaying it. */
export function scrubClientSecrets(text: string, secrets: readonly string[]): string {
  let cleaned = text.trim();
  if (!cleaned) return '';
  const nonEmpty = secrets
    .map(secret => secret.trim())
    .filter(secret => secret.length >= 3)
    .sort((left, right) => right.length - left.length);
  for (const secret of nonEmpty) {
    cleaned = cleaned.split(secret).join('••••');
    try {
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret && encoded.length >= 3) {
        cleaned = cleaned.split(encoded).join('••••');
      }
    } catch {
      // Ignore unpaired surrogate encoding errors; raw secret is already scrubbed.
    }
  }
  return cleaned;
}

export function connectorErrorMessage(error: unknown, fallback: string, secrets: readonly string[] = []): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const safe = scrubClientSecrets(raw, secrets);
  return safe || fallback;
}

/** Single-line shield notice reminding users that connector secrets stay strictly local to this device. */
export function ConnectorSecurityBanner({ className }: { className?: string }) {
  return (
    <div
      data-security-notice=""
      className={cn(
        'flex items-center gap-2 rounded-lg border border-border/60 bg-surface-container-low px-3 py-2 text-xs text-muted-foreground',
        className,
      )}
    >
      <Shield className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="truncate">{CONNECTOR_SECURITY_NOTICE}</span>
    </div>
  );
}
