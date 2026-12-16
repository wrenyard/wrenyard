/** Formatting helpers shared across the renderer. All output is product UI copy. */

import type { NodeState } from './node-transport';

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** `12s`, `3m 12s`, `1h 03m`. */
export function formatElapsedMs(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${total % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${pad2(minutes % 60)}m`;
}

export function elapsedBetween(start: string, end: string | undefined, now: number): number {
  const from = Date.parse(start);
  const to = end === undefined ? now : Date.parse(end);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 0;
  return Math.max(0, to - from);
}

/** `HH:mm` in local time. */
export function formatClock(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** `HH:mm:ss` in local time. */
export function formatClockSeconds(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** Full local date-time, for tooltips. */
export function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} `
    + `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** `09-30 22:31`, the compact snapshot stamp shown in the session title card. */
export function formatSnapshotStamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/**
 * Build-time stamp in the local timezone with second precision; `undefined`
 * (or empty) renders as an em dash. An optional IANA timezone converts the
 * displayed instant, and unparseable input stays inspectable verbatim.
 */
export function formatBuildTime(value: string | undefined, timeZone?: string): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    ...(timeZone ? { timeZone } : {}),
  }).format(date);
}

function trimOneDecimal(value: number): string {
  return String(Math.round(value * 10) / 10);
}

/** `42`, `45.1k`, `1.2M`; `undefined` renders as an em dash. */
export function formatTokenCount(value: number | undefined): string {
  if (value === undefined) return '—';
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${trimOneDecimal(value / 1000)}k`;
  if (value < 1_000_000_000) return `${trimOneDecimal(value / 1_000_000)}M`;
  return `${trimOneDecimal(value / 1_000_000_000)}B`;
}

/** `42%` from a 0–1 ratio; `undefined` or non-finite renders as an em dash. */
export function formatRatio(ratio: number | undefined): string {
  if (ratio === undefined || !Number.isFinite(ratio)) return '—';
  return `${Math.round(ratio * 100)}%`;
}

/** Grouped integer, e.g. `1,234`; used for the small counts in the title card. */
export function formatCount(value: number): string {
  return value.toLocaleString();
}

/** `12 B`, `4.5 KB`, `30 MB`, `1.2 GB`: 1024-based, one decimal below 10. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value < 10 ? trimOneDecimal(value) : Math.round(value)} ${units[index]}`;
}

export type DateGroup = '今天' | '昨天' | `day:${number}` | '更早';

function startOfDay(timestamp: number): number {
  const date = new Date(timestamp);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * Relative update time: `刚刚`, `N 分钟前`, `N 小时前`, `昨天`, `N 天前`, then
 * `M月D日` with the year only when it is not the current year.
 */
export function formatRelativeUpdated(value: string, now: number): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return '—';
  const delta = Math.max(0, now - timestamp);
  if (delta < 60_000) return '刚刚';
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`;
  const days = Math.round((startOfDay(now) - startOfDay(timestamp)) / 86_400_000);
  if (days <= 1) return '昨天';
  if (days < 7) return `${days} 天前`;
  const date = new Date(timestamp);
  const year = date.getFullYear() === new Date(now).getFullYear() ? '' : `${date.getFullYear()}年`;
  return `${year}${date.getMonth() + 1}月${date.getDate()}日`;
}

/** Session-list bucket for an `updatedAt` stamp. */
export function dateGroupOf(value: string, now: number): DateGroup {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return '更早';
  const days = Math.round((startOfDay(now) - startOfDay(timestamp)) / 86_400_000);
  if (days <= 0) return '今天';
  if (days === 1) return '昨天';
  if (days < 7) return `day:${startOfDay(timestamp)}`;
  return '更早';
}

/** Display label for a `DateGroup`: `day:<ms>` keys render as `10月17日`. */
export function dateGroupLabel(group: DateGroup): string {
  if (group === '今天' || group === '昨天' || group === '更早') return group;
  const date = new Date(Number(group.slice(4)));
  return WEEKDAY[date.getDay()];
}

/** Sidebar order: 今天 < 昨天 < per-day keys newest first < 更早. */
export function compareDateGroups(a: DateGroup, b: DateGroup): number {
  const rank = (group: DateGroup): number => {
    if (group === '今天') return 0;
    if (group === '昨天') return 1;
    if (group === '更早') return 3;
    return 2;
  };
  const order = rank(a) - rank(b);
  if (order !== 0) return order;
  if (rank(a) === 2) return Number(b.slice(4)) - Number(a.slice(4));
  return 0;
}

const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

/**
 * Chat divider stamp: `今天 18:32`, `昨天 09:05`, `周二 14:20`, `9月30日 08:00`.
 * The weekday form covers the last seven calendar days; older stamps fall back
 * to the absolute month-day.
 */
export function formatDivider(value: string, now: number): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const days = Math.round((startOfDay(now) - startOfDay(date.getTime())) / 86_400_000);
  if (days <= 0) return `今天 ${clock}`;
  if (days === 1) return `昨天 ${clock}`;
  if (days < 7) return `${WEEKDAY[date.getDay()]} ${clock}`;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
}

const NODE_ROUTE_LABEL = { local: '本机直连', lan: '局域网直连', direct: '公网直连', mesh: '节点转发' } as const;

/** The route a node is reached by, in the words the interface uses; an offline node reads `离线`. */
export function formatNodeRoute(node: Pick<NodeState, 'online' | 'route'>): string {
  if (!node.online) return '离线';
  return node.route ? NODE_ROUTE_LABEL[node.route] : '在线';
}

/** `v2.0.30` whatever prefix the node reported; an absent or blank version stays undefined. */
export function formatNodeVersion(version: string | undefined): string | undefined {
  const value = version?.trim();
  return value ? `v${value.replace(/^v/i, '')}` : undefined;
}
