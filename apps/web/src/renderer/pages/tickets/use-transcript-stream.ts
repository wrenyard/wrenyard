import { useQuery } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { useTicketOffline } from '../../lib/queries';
import { appendLive, fromTail, prependOlder, type TranscriptWindow } from './transcript-window';

export interface TranscriptTarget {
  api: WorkspaceBridge;
  generation: number;
  ticketKey: string;
  sessionId: string;
}

export function transcriptTailQuery({ api, generation, ticketKey, sessionId }: TranscriptTarget) {
  return {
    queryKey: ['workspace', generation, 'ticket', ticketKey, 'transcript-tail', sessionId],
    queryFn: () => api.ticket.session.events({ key: ticketKey, sessionId, direction: 'backward', view: 'transcript' }),
    staleTime: Infinity, gcTime: 0, retry: false,
  };
}

const interval = 1000;

export function useTranscriptStream(target: TranscriptTarget) {
  const { api, generation, ticketKey, sessionId } = target;
  // The transcript is the live record of the device of the ticket: it is neither read nor followed while that device is offline.
  const offline = useTicketOffline(ticketKey);
  const tail = useQuery({ ...transcriptTailQuery(target), enabled: !offline });
  const sessions = useQuery({
    queryKey: ['workspace', generation, 'ticket', ticketKey, 'sessions'],
    queryFn: () => api.ticket.session.list({ key: ticketKey }),
    enabled: !offline,
    refetchInterval: query => query.state.data?.find(ref => ref.sessionId === sessionId)?.status === 'running' ||
      query.state.data?.find(ref => ref.sessionId === sessionId)?.status === 'queued' ? 2000 : false,
  });
  const session = sessions.data?.find(ref => ref.sessionId === sessionId);
  const running = session?.status === 'running';
  const inFlight = running || session?.status === 'queued';
  const initial = useMemo(() => tail.data && fromTail(tail.data), [tail.data]);
  const [merged, setMerged] = useState<TranscriptWindow>();
  const window = merged ?? initial;
  const ready = window !== undefined;
  const current = useRef(window);
  const active = useRef(false);
  const olderRequest = useRef(false);
  const liveRequest = useRef(false);
  const followed = useRef(false);
  const [olderPending, setOlderPending] = useState(false);
  const [olderError, setOlderError] = useState(false);
  const [liveError, setLiveError] = useState(false);
  const [liveUpdate, setLiveUpdate] = useState<{ cursor: number }>();

  useLayoutEffect(() => { current.current = window; }, [window]);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  async function loadOlder(beforePrepend: () => void) {
    const base = current.current;
    if (!base || base.atStart || olderRequest.current || offline) return;
    olderRequest.current = true;
    setOlderPending(true);
    setOlderError(false);
    try {
      const page = await api.ticket.session.events({ key: ticketKey, sessionId, direction: 'backward', view: 'transcript', cursor: base.startCursor });
      if (active.current) {
        beforePrepend();
        setMerged(previous => prependOlder(previous ?? base, page));
      }
    } catch {
      if (active.current) setOlderError(true);
    } finally {
      olderRequest.current = false;
      if (active.current) setOlderPending(false);
    }
  }

  const readLive = useEffectEvent(async () => {
    const base = current.current;
    if (!base || liveRequest.current) return false;
    liveRequest.current = true;
    try {
      const page = await api.ticket.session.events({ key: ticketKey, sessionId, direction: 'forward', view: 'transcript', cursor: base.liveCursor });
      if (active.current) {
        setMerged(previous => appendLive(previous ?? base, page, base.liveCursor));
        setLiveError(false);
        setLiveUpdate({ cursor: base.liveCursor });
      }
      return !page.hasMore || page.nextCursor <= base.liveCursor;
    } catch {
      if (active.current) setLiveError(true);
      return false;
    } finally { liveRequest.current = false; }
  });

  useEffect(() => {
    if (!ready || offline || (!inFlight && !followed.current)) return;
    if (inFlight) followed.current = true;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const drained = await readLive();
      if (cancelled) return;
      if (inFlight || !drained) timer = setTimeout(poll, interval);
      else followed.current = false;
    }
    timer = setTimeout(poll, inFlight ? interval : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [ready, inFlight, offline]);

  return { window, session, running, tail, loadOlder, olderPending, olderError, liveError, liveUpdate, offline };
}
