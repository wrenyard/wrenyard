import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ActivityItem, ActivityReadState, TicketActivityResult } from '@wrenyard/protocol/daemon';
import { shell } from '../lib/desktop';
import { ALL_UNREAD, loadReadState, mergeReadState, READ_STATE_EVENT, savedReadState, saveReadState } from '../lib/activity-read-state';
import { listen } from '../lib/window-events';

/**
 * Which activity items are unread. The cursor this browser shows is its own starting cursor merged with the cursors
 * of the nodes: a read marked here is written to every online node at once, and a read marked on another device
 * arrives as a merged cursor, so the red dots follow the person across devices.
 */
export function useActivityReadState(items: readonly ActivityItem[]) {
  const [state, setState] = useState(loadReadState);
  // The transport announces the merged cursor of the nodes whenever an activity read advanced it.
  useEffect(() => listen<ActivityReadState>(READ_STATE_EVENT, merged => setState(current => mergeReadState(current, merged))), []);
  const readIds = new Set(state.readIds);
  const unreadIds = new Set(items.filter(item => !readIds.has(item.id) &&
    (item.kind === 'review' || Date.parse(item.at) > Date.parse(state.lastReadAt))).map(item => item.id));

  /**
   * This browser shows the mark at once, and every online node then holds it for the other devices. Only what the
   * person marked is shared: the saved cursor plus this mark, never the starting cursor of a browser that saved none.
   */
  function commit(mark: ActivityReadState) {
    const next = mergeReadState(savedReadState() ?? ALL_UNREAD, mark);
    if (saveReadState(next)) setState(current => mergeReadState(current, next));
    else setState(ALL_UNREAD);
    void shell.ticket.activity.markRead(next).catch(() => undefined);
  }

  function markRead(id: string) {
    if (unreadIds.has(id)) commit({ lastReadAt: ALL_UNREAD.lastReadAt, readIds: [id] });
  }

  function markTicketRead(ticketKey: string) {
    const ids = items
      .filter(item => item.kind !== 'review' && item.ticketKey === ticketKey && unreadIds.has(item.id))
      .map(item => item.id);
    if (ids.length) commit({ lastReadAt: ALL_UNREAD.lastReadAt, readIds: ids });
  }

  function markAllRead() {
    const latest = items.reduce((at, item) => Math.max(at, Date.parse(item.at)), Date.parse(savedReadState()?.lastReadAt ?? ALL_UNREAD.lastReadAt));
    // Acknowledged review items stay read after the chronological cutoff advances.
    commit({ lastReadAt: new Date(latest).toISOString(), readIds: state.readIds.filter(id => id.split(':', 2)[1] === 'review') });
  }

  return { unreadIds, markRead, markTicketRead, markAllRead };
}

function visibleActivity({ items }: TicketActivityResult): TicketActivityResult {
  // Older daemons may still return start entries. Filter once before rendering or counting.
  return { items: items.filter(item => item.kind === 'review' || item.kind === 'done' || item.kind === 'bot.alert') };
}

export function useTicketActivity(generation: number, enabled: boolean, open: boolean) {
  const query = useQuery({ queryKey: ['ticket-activity', generation], queryFn: () => shell.ticket.activity(),
    select: visibleActivity, enabled, refetchInterval: 30_000 });
  const { refetch } = query;
  useEffect(() => {
    if (!enabled) return;
    if (open) void refetch();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = shell.onTicketActivityChanged?.(() => {
      clearTimeout(timer);
      timer = setTimeout(() => { void refetch({ cancelRefetch: false }); }, 120);
    });
    return () => { off?.(); clearTimeout(timer); };
  }, [enabled, open, refetch]);
  return query;
}
