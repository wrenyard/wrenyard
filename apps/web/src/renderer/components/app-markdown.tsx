import { useCallback } from 'react';
import type { SessionFile } from '@wrenyard/protocol';
import { shell } from '@/renderer/lib/desktop';
import { getSessionBridge } from '@/renderer/lib/session';
import { useAppearance } from '@/renderer/lib/appearance';
import { Markdown as PureMarkdown, type MarkdownProps } from '@/renderer/components/markdown';
import { TicketLink } from '@/renderer/components/ticket-link';
import { ticketRefSegments, type TicketLinkSource } from '@/renderer/lib/ticket-refs';

export interface AppMarkdownProps extends Omit<
  MarkdownProps,
  'dark' | 'onOpenExternal' | 'attachments' | 'onReadAttachment' | 'onRevealAttachment'
> {
  /** Task files the message may reference; only their exact reference URLs render in place. */
  attachments?: readonly SessionFile[];
  /** Ledger session id authorizing attachment media reads and reveals. */
  sessionId?: string;
}

/** The message body with every ticket key the board holds as a link; the rest stays text. */
export function AppMessageText({ text, ticketLinks }: { text: string; ticketLinks?: TicketLinkSource }) {
  if (!ticketLinks) return text;
  return ticketRefSegments(text).map((segment, index) => {
    if (segment.kind === 'text') return segment.text;
    const ticket = ticketLinks.tickets.get(segment.ticketKey);
    return ticket ? <TicketLink key={index} ticketKey={segment.ticketKey} title={ticket.title} status={ticket.status} onOpen={ticketLinks.open} /> : segment.ticketKey;
  });
}

/**
 * Main-app embedder for the pure Markdown renderer: binds the resolved
 * appearance, the shell external-link opener and the session attachment bridge
 * so the renderer itself stays free of shell and appearance module side effects.
 */
export function AppMarkdown({ attachments, sessionId, ...props }: AppMarkdownProps) {
  const { dark } = useAppearance();
  const onOpenExternal = useCallback((href: string) => {
    void shell.openExternal(href);
  }, []);
  const onReadAttachment = useCallback(async (file: SessionFile): Promise<string | undefined> => {
    if (sessionId === undefined || sessionId === '') return undefined;
    try {
      const result = await getSessionBridge().mediaRead({ sessionId, path: file.path });
      return result.dataUrl;
    } catch {
      return undefined;
    }
  }, [sessionId]);
  const onRevealAttachment = useCallback((file: SessionFile): void => {
    if (sessionId === undefined || sessionId === '') return;
    void getSessionBridge().revealMedia({ sessionId, path: file.path }).catch(() => undefined);
  }, [sessionId]);

  return (
    <PureMarkdown
      {...props}
      {...(attachments === undefined ? {} : { attachments })}
      dark={dark}
      onOpenExternal={onOpenExternal}
      onReadAttachment={onReadAttachment}
      onRevealAttachment={onRevealAttachment}
      {...(sessionId === undefined || sessionId === '' ? {} : { attachmentSessionId: sessionId })}
    />
  );
}
