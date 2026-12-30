import { useCallback, useContext, useSyncExternalStore } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import {
  formatModelDisplayName,
  formatModelDisplayParts,
  parseModelId,
  type ModelDisplayCatalog,
  type ModelSettingsSnapshot,
  type ParsedModelDisplay,
} from '@wrenyard/protocol';
import { resolveClientIconId, type ClientIconId } from '../components/ClientIcon';
import { modelSettingsQuery } from './queries';

export { formatBareModelName, formatModelDisplayName, formatModelDisplayParts, type ModelDisplayCatalog } from '@wrenyard/protocol';

export interface FormattedModelDisplay extends ParsedModelDisplay {
  /** Normalized client id (`pi`, `agy`, `claude`, `codex`, `opencode`, or custom client id). */
  readonly clientId: string;
  /** Resolved monochrome icon key for `<ClientIcon />`. */
  readonly clientIcon: ClientIconId;
}

const noopSubscribe = () => () => {};

/**
 * Reads the cached model settings snapshot without initiating a fetch or requiring a `QueryClientProvider`.
 * When `useWorkspace` loads or refreshes `config.models.get`, subscribers update automatically.
 */
export function useModelDisplayCatalog(): ModelDisplayCatalog | undefined {
  const client = useContext(QueryClientContext);
  const subscribe = useCallback((onStoreChange: () => void) => {
    if (!client) return noopSubscribe();
    return client.getQueryCache().subscribe(event => {
      if (event.query.queryKey[0] === modelSettingsQuery.queryKey[0] && event.query.queryKey[1] === modelSettingsQuery.queryKey[1]) {
        onStoreChange();
      }
    });
  }, [client]);
  const getSnapshot = useCallback(
    () => client?.getQueryData<ModelSettingsSnapshot>(modelSettingsQuery.queryKey),
    [client],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Resolve a canonical or formatted model id into client id, icon key, client label, model name, and combined label. */
export function resolveModelDisplayParts(
  modelId: string | undefined,
  catalog?: ModelDisplayCatalog,
): FormattedModelDisplay | undefined {
  if (!modelId) return undefined;
  const parts = formatModelDisplayParts(modelId, catalog);
  if (!parts) return undefined;
  const parsed = parseModelId(modelId);
  const byLabel = resolveClientIconId(parts.client);
  const byParsed = parsed ? resolveClientIconId(parsed.client) : 'unknown';
  const clientIcon = byLabel !== 'unknown' ? byLabel : byParsed;
  const clientId = clientIcon !== 'unknown' ? clientIcon : (parsed?.client ?? parts.client);
  return { ...parts, clientId, clientIcon };
}

/** Format a canonical model id (`acp:agy/gemini-helium`, `magpie/group/astra-6.3`, …) into display parts and client icon key. */
export function useFormattedModelParts(modelId: string | undefined): FormattedModelDisplay | undefined {
  const catalog = useModelDisplayCatalog();
  return resolveModelDisplayParts(modelId, catalog);
}

/** Label shown beside `<ClientIcon />`: model codename only for known client icons, or full `客户端 · 模型` fallback. */
export function compactModelLabel(parts: FormattedModelDisplay): string {
  return parts.clientIcon !== 'unknown' ? parts.model : parts.label;
}

/** Format a canonical model id (`acp:agy/gemini-helium`, `magpie/group/astra-6.3`, …) as `客户端 · 模型名称`. */
export function useFormattedModelName(modelId: string | undefined): string {
  const catalog = useModelDisplayCatalog();
  return modelId ? formatModelDisplayName(modelId, catalog) : '';
}
