import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { shell } from '@/renderer/lib/desktop';
import { toast } from '@/renderer/lib/notify';
import type { WebPreferences, PreferenceId, StorageUsageSnapshot } from '@/shell-contract';
import {
  daemonQuery,
  modelSettingsQuery,
  preferencesQuery,
  preferencesQueryKey,
  settingsQuery,
  settingsQueryKey,
} from '@/renderer/lib/queries';
import { applyLocalPreference, errorMessage } from './model/settings.js';

/**
 * Page-scoped queries for the Settings page. The daemon, preferences
 * and settings snapshots are shared shell queries owned by
 * `lib/queries` and refreshed by the app-level push subscriptions (see
 * `app/query-client`).
 */

export { settingsQueryKey };

export function useSettingsQuery() {
  return useQuery(settingsQuery);
}

export function useDaemonQuery() {
  return useQuery(daemonQuery);
}

export function usePreferencesQuery() {
  return useQuery(preferencesQuery);
}

/**
 * The one preference write path shared by settings rows and custom controls:
 * it optimistically applies the value, persists it through the bridge, rolls
 * back and notifies on error, and adopts the authoritative snapshot on success.
 */
export function usePreferenceMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: PreferenceId; value: unknown }) => shell.setPreference(input.id, input.value),
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: preferencesQueryKey });
      const previous = queryClient.getQueryData<WebPreferences>(preferencesQueryKey);
      if (previous) {
        queryClient.setQueryData(preferencesQueryKey, applyLocalPreference(previous, input.id, input.value));
      }
      return { previous };
    },
    onError: (error, _input, context) => {
      if (context?.previous) queryClient.setQueryData(preferencesQueryKey, context.previous);
      toast(`偏好保存失败：${errorMessage(error)}`, { level: 'error' });
    },
    onSuccess: (next) => queryClient.setQueryData(preferencesQueryKey, next),
  });
}

const STORAGE_SCAN_POLL_MS = 1_000;

export const storageUsageQueryKey = ['storage', 'usage'] as const;

export function useStorageUsageQuery(enabled: boolean) {
  const queryClient = useQueryClient();
  const scanning = queryClient.getQueryData<StorageUsageSnapshot>(storageUsageQueryKey)?.status === 'scanning';
  return useQuery({
    queryKey: storageUsageQueryKey,
    queryFn: () => shell.getStorageUsage(false),
    enabled,
    // A plain value (not a function) so a snapshot written by the refresh
    // mutation re-arms polling on the next render.
    refetchInterval: enabled && scanning ? STORAGE_SCAN_POLL_MS : false,
  });
}

/** Every page query key, used by the header refresh action; node state is refreshed through the transport itself. */
export const SETTINGS_QUERY_KEYS = [
  settingsQueryKey,
  daemonQuery.queryKey,
  modelSettingsQuery.queryKey,
  preferencesQueryKey,
] as const;
