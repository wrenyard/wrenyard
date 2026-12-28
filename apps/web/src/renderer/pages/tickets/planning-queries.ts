import { useMutation, useQueryClient } from '@tanstack/react-query';

export function usePlanningMutation<T>(generation: number, mutationFn: (input: T) => Promise<unknown>) {
  const cache = useQueryClient();
  const scope = ['workspace', generation];
  return useMutation({
    mutationFn,
    retry: false,
    onError: async error => (await import('../../lib/notify')).toast(error.message, { level: 'error' }),
    onSuccess: () => Promise.all([
      cache.invalidateQueries({ queryKey: [...scope, 'intent-tree'] }),
      cache.invalidateQueries({ queryKey: [...scope, 'tickets'] }),
      cache.invalidateQueries({ queryKey: [...scope, 'ticket-summaries'] }),
      // A planning change can update an ancestor's lifecycle or completion counts.
      cache.invalidateQueries({ queryKey: [...scope, 'ticket'], predicate: query => query.queryKey.length === 4 }),
    ]),
  });
}
