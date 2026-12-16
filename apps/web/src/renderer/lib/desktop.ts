import { useSyncExternalStore } from 'react';
import { DEFAULT_SHELL_PAGE, type AgentMethod, type AgentMethodMap, type WebPreferences, type ResolvedAppearance,
  type ShellPage, type WrenyardShellApi } from '../../shell-contract';
import { createWebBridge } from './web-bridge';

export const shell = (typeof window === 'undefined' ? undefined : createWebBridge()) as WrenyardShellApi;

export async function copyText(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
}

/* ------------------------------------------------------------------ */
/* Bot agents bridge                                                   */
/* ------------------------------------------------------------------ */

/** Forward a typed bot or routine request. */
export function agentRequest<M extends AgentMethod>(
  method: M,
  params?: AgentMethodMap[M]['params'],
): Promise<AgentMethodMap[M]['result']> {
  return shell.agent(method, params);
}

/* ------------------------------------------------------------------ */
/* Bridge subscriptions                                                */
/* ------------------------------------------------------------------ */


export function onDaemonChanged(listener: () => void): () => void {
  return shell.onDaemonChanged(listener);
}

export function onViewChanged(listener: (page: ShellPage) => void): () => void {
  return shell.onViewChanged(listener);
}

export function onAppearanceChanged(listener: (appearance: ResolvedAppearance) => void): () => void {
  return shell.onAppearanceChanged(listener);
}

export function onPreferencesChanged(listener: (preferences: WebPreferences) => void): () => void {
  return shell.onPreferencesChanged(listener);
}

/* ------------------------------------------------------------------ */
/* Shell page navigation                                               */
/* ------------------------------------------------------------------ */

let shellPage: ShellPage = DEFAULT_SHELL_PAGE;
const pageListeners = new Set<() => void>();

function publishShellPage(page: ShellPage): void {
  if (page === shellPage) return;
  shellPage = page;
  for (const listener of pageListeners) listener();
}

// Keep the store in sync with navigation and browser history.
if (shell) shell.onViewChanged(publishShellPage);

function subscribeShellPage(listener: () => void): () => void {
  pageListeners.add(listener);
  return () => {
    pageListeners.delete(listener);
  };
}

function getShellPage(): ShellPage {
  return shellPage;
}

/** Current shell page, kept in sync by the bridge `view-changed` push. */
export function useShellPage(): ShellPage {
  return useSyncExternalStore(subscribeShellPage, getShellPage, getShellPage);
}
