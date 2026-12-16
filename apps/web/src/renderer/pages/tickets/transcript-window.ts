import type { WorkspaceResult } from '../../../workspace-bridge';

type EventPage = WorkspaceResult<'ticket.session.events'>;

export interface TranscriptWindow {
  events: EventPage['events'];
  offsets: number[];
  startCursor: number;
  liveCursor: number;
  atStart: boolean;
}

function liveCursor(page: EventPage) {
  const provisional = page.events.findIndex(event => event.provisional === true);
  return provisional < 0 ? page.nextCursor : Math.min(page.nextCursor, page.offsets[provisional]);
}

export function fromTail(page: EventPage): TranscriptWindow {
  return { events: page.events, offsets: page.offsets, startCursor: page.startCursor, atStart: page.atStart,
    liveCursor: liveCursor(page) };
}

export function prependOlder(window: TranscriptWindow, page: EventPage): TranscriptWindow {
  const known = new Set(window.offsets);
  const rows = page.offsets.flatMap((offset, index) => known.has(offset) ? [] : [{ offset, event: page.events[index] }]);
  if (!rows.length) return { ...window, startCursor: page.startCursor, atStart: page.atStart };
  window.offsets.forEach((offset, index) => rows.push({ offset, event: window.events[index] }));
  rows.sort((a, b) => a.offset - b.offset);
  return { ...window, events: rows.map(row => row.event), offsets: rows.map(row => row.offset),
    startCursor: page.startCursor, atStart: page.atStart };
}

export function appendLive(window: TranscriptWindow, page: EventPage, requestedCursor: number): TranscriptWindow {
  const first = window.offsets.findIndex(offset => offset >= requestedCursor);
  const keep = first < 0 ? window.events.length : first;
  // The first stored line and the snapshot it replaces share a byte offset.
  if (first < 0 && !page.events.length) return page.nextCursor === window.liveCursor ? window : { ...window, liveCursor: page.nextCursor };
  return { ...window, events: [...window.events.slice(0, keep), ...page.events],
    offsets: [...window.offsets.slice(0, keep), ...page.offsets], liveCursor: liveCursor(page) };
}
