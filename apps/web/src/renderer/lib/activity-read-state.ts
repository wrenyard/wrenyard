import { ACTIVITY_READ_IDS_LIMIT, type ActivityReadState } from '@wrenyard/protocol/daemon';

/** The browser's cache of the read cursor: the marks made here merged by the transport with the cursors of the nodes. */
const readStateKey = 'wrenyard.feed.readState';
/** A window event carrying the merged cursor whenever an activity read advanced it. */
export const READ_STATE_EVENT = 'activity-read-state';

const DAY_MS = 86_400_000;

/** Nothing was ever read: everything is unread. A node that stored no cursor returns it, and so does a browser whose storage is unavailable. */
export const ALL_UNREAD: ActivityReadState = { lastReadAt: new Date(0).toISOString(), readIds: [] };

/** The cursor of a browser that never saved one: only the last day starts unread. */
export function initialReadState(now = Date.now()): ActivityReadState {
  return { lastReadAt: new Date(now - DAY_MS).toISOString(), readIds: [] };
}

/** The cursor saved in this browser; undefined while it never saved one or cannot read it. */
export function savedReadState(): ActivityReadState | undefined {
  try { return parseReadState(JSON.parse(localStorage.getItem(readStateKey) ?? 'null')); } catch { return undefined; }
}

/**
 * The cursor this browser shows: the saved one, else the last day as unread, or everything when storage fails.
 * A saved cursor without a cutoff (nobody pressed "全部已读" on any device) keeps this browser's own starting
 * baseline; the cutoff that is shared and cached is left as it is.
 */
export function loadReadState(): ActivityReadState {
  try {
    const saved = localStorage.getItem(readStateKey);
    if (saved === null) return initialReadState();
    const cursor = parseReadState(JSON.parse(saved)) ?? ALL_UNREAD;
    return Date.parse(cursor.lastReadAt) === 0 ? { ...initialReadState(), readIds: cursor.readIds } : cursor;
  } catch { return ALL_UNREAD; }
}

/** Cache a cursor; false when browser storage refuses it. */
export function saveReadState(state: ActivityReadState): boolean {
  try {
    localStorage.setItem(readStateKey, JSON.stringify(state));
    return true;
  } catch { return false; }
}

/** A cursor as it arrives from a node or a request; undefined when it is not one. */
export function parseReadState(value: unknown): ActivityReadState | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { lastReadAt, readIds } = value as Partial<ActivityReadState>;
  if (typeof lastReadAt !== 'string' || !Number.isFinite(Date.parse(lastReadAt))) return undefined;
  if (!Array.isArray(readIds) || !readIds.every(id => typeof id === 'string')) return undefined;
  return { lastReadAt, readIds: readIds.slice(-ACTIVITY_READ_IDS_LIMIT) };
}

/** The monotonic merge of two cursors: the later time and the union of the read ids, the newest kept. Writing either again changes nothing. */
export function mergeReadState(a: ActivityReadState, b: ActivityReadState): ActivityReadState {
  const lastReadAt = Date.parse(a.lastReadAt) >= Date.parse(b.lastReadAt) ? a.lastReadAt : b.lastReadAt;
  const readIds = [...a.readIds];
  for (const id of b.readIds) if (!readIds.includes(id)) readIds.push(id);
  return { lastReadAt, readIds: readIds.slice(-ACTIVITY_READ_IDS_LIMIT) };
}

/** Whether `merged` holds anything `state` lacks: a later cutoff or a read id. */
export function readStateIsBehind(state: ActivityReadState, merged: ActivityReadState): boolean {
  return Date.parse(merged.lastReadAt) > Date.parse(state.lastReadAt) || merged.readIds.some(id => !state.readIds.includes(id));
}
