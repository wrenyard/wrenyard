import type { QueryClient } from '@tanstack/react-query';
import { act } from 'react';

export async function actOnMutation(client: QueryClient, action: () => void) {
  // Keep the workspace write and its refresh inside React's act scope.
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const unsubscribe = client.getMutationCache().subscribe(event => {
    if (event.type !== 'updated') return;
    if (event.action.type === 'success') resolve();
    if (event.action.type === 'error') reject(event.action.error);
  });
  try {
    await act(async () => { action(); await promise; });
  } finally {
    unsubscribe();
  }
}
