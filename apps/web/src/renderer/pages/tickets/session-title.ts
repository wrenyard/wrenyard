import { queryOptions } from '@tanstack/react-query';
import { TICKET_REVIEW_FOCUS_LABELS, ticketSessionTitle } from '@wrenyard/protocol/common';
import type { TicketSessionSummary } from '@wrenyard/protocol/workspace';
import type { TranscriptTarget } from './use-transcript-stream';
import { firstUserMessage } from './transcript-model';

export function sessionTitle(session: TicketSessionSummary, ticketTitle?: string, prompt?: string) {
  const title = ticketTitle?.trim();
  switch (session.kind) {
    case 'router-worker':
    case 'worker': {
      const round = session.continuations?.length || (ticketSessionTitle(session) === 'Worker 返工'
        ? Number(/-r(\d+)$/.exec(session.sessionId)?.[1] ?? 1) : 0);
      if (title) return `${round ? '返工' : '编码'} · ${title}`;
      return round ? `第 ${round} 轮返工` : '编码实施';
    }
    case 'reviewer': {
      const focus = session.focus && TICKET_REVIEW_FOCUS_LABELS[session.focus];
      if (title) return `评审 · ${focus || title}`;
      return !focus || session.focus === 'evidence' ? '验收复核' : `${focus}评审`;
    }
    case 'planner': return title ? `规划同步 · ${title}` : '规划同步';
    case 'manual': {
      const chars = Array.from(prompt?.trim().replace(/\s+/g, ' ') ?? '');
      return chars.length ? chars.slice(0, 30).join('') + (chars.length > 30 ? '…' : '') : '手动会话';
    }
    case 'story-bot': return ticketSessionTitle(session);
  }
}

// A tail page may start several prompts into the session. Cache just the first user message.
export function manualPromptQuery({ api, generation, ticketKey, sessionId }: TranscriptTarget, enabled: boolean) {
  return queryOptions({
    queryKey: ['workspace', generation, 'ticket', ticketKey, 'first-prompt', sessionId],
    enabled, staleTime: Infinity, retry: false,
    queryFn: async () => {
      let cursor = 0;
      while (true) {
        const page = await api.ticket.session.events({ key: ticketKey, sessionId, direction: 'forward', view: 'transcript', cursor, limit: 5 });
        const first = firstUserMessage(page.events);
        if (first !== undefined) return first;
        if (!page.hasMore || page.nextCursor <= cursor) return '';
        cursor = page.nextCursor;
      }
    },
  });
}
