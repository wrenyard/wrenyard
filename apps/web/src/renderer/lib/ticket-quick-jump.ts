import { useSyncExternalStore } from 'react';
import { columnLabels, workingAgents, type BoardTicket } from '../pages/board/model';
import { matchesTicketSearch, ticketSearchDimension, type TicketQueueRow } from '@wrenyard/protocol/workspace';

let open = false;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setOpen(next: boolean): void {
  if (open === next) return;
  open = next;
  for (const listener of listeners) listener();
}

export function openTicketQuickJump(): void {
  setOpen(true);
}

export function closeTicketQuickJump(): void {
  setOpen(false);
}

export function toggleTicketQuickJump(): void {
  setOpen(!open);
}

export function useTicketQuickJumpOpen(): boolean {
  return useSyncExternalStore(subscribe, () => open, () => false);
}

const RECENT_STORAGE_KEY = 'wrenyard.quickJump.recent';
const RECENT_LIMIT = 10;

export function readRecentTicketKeys(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(RECENT_STORAGE_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((key): key is string => typeof key === 'string').slice(0, RECENT_LIMIT) : [];
  } catch {
    return [];
  }
}

export function recordRecentTicketKey(key: string): void {
  const normalized = key.toUpperCase();
  const recent = readRecentTicketKeys();
  if (recent[0] === normalized) return;
  try {
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify([normalized, ...recent.filter(entry => entry !== normalized)].slice(0, RECENT_LIMIT)));
  } catch { /* Shortcuts still work when storage is unavailable. */ }
}

const sequencePattern = /^[1-9]\d*$/;

export function parseCandidateTicketKey(rawQuery: string, knownPrefixes?: ReadonlySet<string>): string | null {
  const query = rawQuery.trim().replace(/^#/, '').trim().toUpperCase();
  const separated = /^([A-Z][A-Z0-9]{1,9})[-\s]+([1-9]\d*)$/.exec(query);
  if (separated) return `${separated[1]}-${separated[2]}`;

  const prefixes = [...(knownPrefixes ?? [])].sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    const upper = prefix.toUpperCase();
    const rest = query.slice(upper.length);
    if (query.startsWith(upper) && sequencePattern.test(rest)) return `${upper}-${rest}`;
  }

  const compact = /^([A-Z]{2,10})([1-9]\d*)$/.exec(query);
  return compact ? `${compact[1]}-${compact[2]}` : null;
}

export type QuickJumpTicket = Pick<TicketQueueRow, 'key' | 'type' | 'title' | 'project' | 'status' | 'syncState' | 'labels' | 'updated_at'> &
  (Pick<BoardTicket, 'sessions' | 'meta'> | Pick<TicketQueueRow, 'activeSessions' | 'automation'>);

const statusLabels: Readonly<Record<string, string>> = { ...columnLabels, cancelled: '已取消' };
const activeOrder: Readonly<Record<string, number>> = { in_progress: 1, in_review: 2, blocked: 3, todo: 4, backlog: 5 };
const keyOrder = new Intl.Collator(undefined, { numeric: true });

export function quickJumpStatusLabel(status: string): string {
  return statusLabels[status] ?? status;
}

function isActive(ticket: QuickJumpTicket): boolean {
  const status: string = ticket.status;
  return status !== 'done' && status !== 'cancelled';
}

function activeRank(ticket: QuickJumpTicket): number {
  return workingAgents(ticket).length ? 0 : activeOrder[ticket.status] ?? 6;
}

function byUpdate<T extends QuickJumpTicket>(a: T, b: T): number {
  return b.updated_at.localeCompare(a.updated_at) || keyOrder.compare(a.key, b.key);
}

function rankRecommendations(tickets: readonly QuickJumpTicket[], recentKeys: readonly string[]) {
  const visible = new Map(tickets.map(ticket => [ticket.key.toUpperCase(), ticket]));
  const recent = [...new Set(recentKeys)].flatMap(key => visible.get(key) ?? []).slice(0, 6);
  const active = tickets.filter(ticket => isActive(ticket) && !recent.includes(ticket))
    .map(ticket => ({ ticket, rank: activeRank(ticket) }))
    .sort((a, b) => a.rank - b.rank || byUpdate(a.ticket, b.ticket))
    .slice(0, 20).map(({ ticket }) => ticket);
  if (recent.length || active.length) return { recent, active };
  return { recent, active: [], history: tickets.toSorted(byUpdate).slice(0, 15) };
}

export function rankQuickJumpTickets(tickets: readonly QuickJumpTicket[], rawQuery: string, recentKeys: readonly string[]) {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return rankRecommendations(tickets, recentKeys);

  const prefixes = new Set(tickets.map(ticket => ticket.key.split('-')[0]));
  const candidate = parseCandidateTicketKey(rawQuery, prefixes);
  const number = query.replace(/^#/, '').trim();
  const numeric = sequencePattern.test(number);
  const tokens = query.split(/\s+/);
  const hasFilters = tokens.some(token => ticketSearchDimension.test(token));
  const recent = new Set(recentKeys);
  function score(ticket: QuickJumpTicket): number {
    const key = ticket.key.toLowerCase();
    if (candidate === key.toUpperCase()) return 1000;
    const seq = key.split('-')[1];
    if (numeric && seq === number) return 900;
    const compact = key.replace('-', '');
    const keys = [key, compact, `#${key}`, `#${compact}`];
    if (keys.some(value => value.startsWith(query)) || (numeric && seq?.startsWith(number))) return 800;
    const title = ticket.title.toLowerCase();
    if (!hasFilters && title.startsWith(query)) return 700;
    if (!hasFilters && title.includes(query)) return 600;
    return matchesTicketSearch(ticket, tokens) ? 500 : 0;
  }

  const matches = tickets.map(ticket => ({ ticket, score: score(ticket) })).filter(row => row.score > 0)
    .sort((a, b) => b.score - a.score || Number(isActive(b.ticket)) - Number(isActive(a.ticket))
      || Number(recent.has(b.ticket.key.toUpperCase())) - Number(recent.has(a.ticket.key.toUpperCase()))
      || byUpdate(a.ticket, b.ticket))
    .slice(0, 40).map(({ ticket }) => ticket);
  return { matches, candidate };
}
