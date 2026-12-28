import { DEFAULT_SHELL_PAGE, isShellPage, type ShellPage } from '../../shell-contract';
import type { DetailEntry } from './side-panel';

const PAGE_ALIASES: Readonly<Partial<Record<string, ShellPage>>> = {
  '/': 'work', '/needs-review': 'work', '/tasks': 'work', '/board': 'projects',
};

const TICKET_KEY = /^[a-z][a-z0-9]{0,9}-[1-9]\d*$/i;

function legacyReviewTicket(url: URL) {
  const id = url.searchParams.get('id');
  return url.pathname.replace(/\/$/, '') === '/needs-review' && id && TICKET_KEY.test(id) ? id : undefined;
}

export function canonicalWorkspaceUrl(url: URL) {
  const page = PAGE_ALIASES[url.pathname.replace(/\/$/, '') || '/'];
  const legacyKey = legacyReviewTicket(url);
  if (legacyKey && !url.searchParams.has('ticket')) {
    url.searchParams.set('ticket', legacyKey);
    url.searchParams.delete('id');
  }
  if (page) url.pathname = `/${page}`;
  return url;
}

export function normalizeWorkspaceAddress() {
  const current = window.location.href;
  const url = canonicalWorkspaceUrl(new URL(current));
  if (url.href !== current) history.replaceState(history.state, '', url);
  return url;
}

export function readWorkspaceRoute(url: URL, sourcePage?: ShellPage) {
  const full = /^\/ticket\/([a-z][a-z0-9]{0,9}-[1-9]\d*)\/?$/i.exec(url.pathname);
  const path = url.pathname.replace(/\/$/, '');
  const name = path.slice(1);
  const key = full?.[1] ?? url.searchParams.get('ticket') ?? legacyReviewTicket(url);
  return {
    page: full ? sourcePage ?? DEFAULT_SHELL_PAGE : PAGE_ALIASES[path || '/'] ?? (isShellPage(name) ? name : DEFAULT_SHELL_PAGE),
    fullscreen: Boolean(full),
    ticketKey: key && TICKET_KEY.test(key) ? key.toUpperCase() : undefined,
    decisionKey: url.searchParams.get('decision') || undefined,
    id: url.searchParams.get('id') ?? undefined,
    thread: url.searchParams.get('thread') ?? undefined,
    message: url.searchParams.get('message') ?? undefined,
    draft: url.searchParams.get('draft') ?? undefined,
  };
}

export function workspacePageUrl(page: ShellPage, current: URL): URL {
  const url = new URL(`/${page}`, current);
  const layout = current.searchParams.get('layout');
  if (layout) url.searchParams.set('layout', layout);
  return url;
}

export function detailBaseUrl(current: URL): URL {
  const url = new URL(current);
  for (const key of ['ticket', 'decision', 'thread', 'message']) url.searchParams.delete(key);
  return url;
}

export function detailUrl(base: string, stack: readonly DetailEntry[], fullscreen: boolean): URL {
  const url = new URL(base);
  const root = stack[0];
  const target = root?.target ?? root?.channelPanel;
  const thread = target?.view === 'thread' && readWorkspaceRoute(url).page === 'channel';
  const ticket = thread ? stack.find(entry => (entry.target ?? entry.channelPanel).view === 'ticket') : root;
  const resource = ticket?.target ?? ticket?.channelPanel;
  const ticketKey = resource?.view === 'ticket' ? 'ticketKey' in resource ? resource.ticketKey : resource.card.ticketKey : undefined;
  if (ticketKey && fullscreen) {
    const full = new URL(`/ticket/${encodeURIComponent(ticketKey)}`, url);
    const layout = url.searchParams.get('layout');
    if (layout) full.searchParams.set('layout', layout);
    return full;
  }
  if (ticketKey) url.searchParams.set('ticket', ticketKey);
  if (target?.view === 'work-decision') url.searchParams.set('decision', target.decisionKey);
  if (thread) {
    url.searchParams.set('id', target.channelId);
    url.searchParams.set('thread', target.threadRootId);
    if (root?.channelPanel?.view === 'thread' && root.channelPanel.messageId) url.searchParams.set('message', root.channelPanel.messageId);
  }
  return url;
}
