/** Current renderer location and coordination for the active page's sidebar. */
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { DEFAULT_SHELL_PAGE, type NavigateOptions, type ShellPage } from '@/shell-contract';
import { onViewChanged, shell, useShellPage } from '@/renderer/lib/desktop';
import { useColumnPage } from './column-header';

export interface NavLocation {
  page: ShellPage;
  /** Page-defined position (for example `{ category }`); the page interprets it. */
  state?: Record<string, string>;
}

let location: NavLocation | undefined;
let activePage: ShellPage = DEFAULT_SHELL_PAGE;
let pendingRestore: { page: ShellPage; state: Record<string, string> } | null = null;
let restoreToken = 0;

type SettingsNavigator = (state?: Record<string, string>) => boolean;
let settingsInterceptor: SettingsNavigator | null = null;

/**
 * Intercept `settings` navigation when the desktop shell displays settings
 * inside a floating modal rather than switching the page route.
 */
export function registerSettingsInterceptor(handler: SettingsNavigator | null): () => void {
  settingsInterceptor = handler;
  return () => {
    if (settingsInterceptor === handler) settingsInterceptor = null;
  };
}

export function interceptSettingsNavigation(state?: Record<string, string>): boolean {
  return settingsInterceptor?.(state) === true;
}

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function sameState(a?: Record<string, string>, b?: Record<string, string>): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) if (a[key] !== b[key]) return false;
  return true;
}

function setLocation(next: NavLocation, restore = false): void {
  if (!restore && location?.page === next.page && sameState(location.state, next.state)) return;
  location = next;
  emit();
}

/** Navigate to a page, optionally with an initial page-defined position. */
export async function navigate(
  page: ShellPage,
  state?: Record<string, string>,
  options?: NavigateOptions,
): Promise<void> {
  if (page === 'settings' && interceptSettingsNavigation(state)) return;
  const request = state ? { page, state: { ...state } } : null;
  pendingRestore = request;
  if (request) restoreToken += 1;
  setLocation(request ?? { page }, request !== null);
  if (page !== activePage) await (options ? shell.navigate(page, options) : shell.navigate(page));
}

/* The bridge remains authoritative for page switches, including browser history. */
onViewChanged((page) => {
  if (page !== activePage && pendingRestore?.page !== page) pendingRestore = null;
  activePage = page;
  if (location?.page !== page) setLocation({ page });
});

/** The current page and its page-defined selection. */
export function getCurrentLocation() { return location; }

export function useCurrentLocation() {
  return useSyncExternalStore(subscribe, getCurrentLocation, () => undefined);
}

function stateKey(state: Record<string, string>): string {
  const keys = Object.keys(state).sort();
  let key = '';
  for (const name of keys) key += `${name}=${state[name]}\u0000`;
  return key;
}

/** Publish the active page's position and handle explicit restoration requests. */
export function useNavLocation(
  state: Record<string, string>,
  restore: (state: Record<string, string>) => boolean | void,
): void {
  const shellPage = useShellPage();
  const page = useColumnPage() ?? shellPage;
  const latest = useRef({ state, restore });
  latest.current = { state, restore };
  const key = stateKey(state);
  const token = useSyncExternalStore(subscribe, () => restoreToken, () => restoreToken);

  useEffect(() => {
    if (page !== shellPage || page !== activePage || (location && location.page !== page)) return;
    const { state, restore } = latest.current;
    if (pendingRestore?.page === page) {
      const request = pendingRestore;
      pendingRestore = null;
      let accepted: boolean | void;
      try {
        accepted = restore({ ...request.state });
      } catch {
        accepted = false;
      }
      if (accepted !== false || location !== request) return;
    }
    setLocation({ page, state: { ...state } });
  }, [key, page, shellPage, token]);
}

export const TOGGLE_LEFT_COLUMN = 'shell-toggle-left-column';
export const TOGGLE_ACTIVITY = 'shell-toggle-activity';
