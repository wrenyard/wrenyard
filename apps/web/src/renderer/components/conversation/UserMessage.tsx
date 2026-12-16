import { RotateCw } from 'lucide-react';
import { AppMessageText } from '@/renderer/components/app-markdown';
import { MessageFooter as ChatFooter } from '@/renderer/components/chat/MessageFooter';
import { Bubble, BubbleContent } from '@/renderer/components/ui/bubble';
import { Button } from '@/renderer/components/ui/button';
import { Message, MessageContent, MessageFooter } from '@/renderer/components/ui/message';
import { Spinner } from '@/renderer/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/renderer/components/ui/tooltip';
import type { PendingTurn } from '@/renderer/lib/conversation/types';
import type { TicketLinkSource } from '@/renderer/lib/ticket-refs';
import { MediaAttachments, type MediaAttachmentItem } from './MediaAttachments.js';
import { ReplyMenu } from './ReplyMenu.js';

const REPLY_PREFIX = /^> (.*)\n\n/;

/** Prefix a sent message with the quoted message it replies to. */
export function withReplyQuote(quote: string, text: string): string {
  return `> ${quote}\n\n${text}`;
}

/** Split a sent message into its reply quote (if any) and its own body. */
export function splitReplyQuote(text: string): { quote?: string; body: string } {
  const match = REPLY_PREFIX.exec(text);
  return match === null ? { body: text } : { quote: match[1]!, body: text.slice(match[0].length) };
}

export interface UserMessageProps {
  text: string;
  at: string;
  /** Ledger media references attached to the user message. */
  attachments?: MediaAttachmentItem[];
  /** Session id used to resolve ledger media; omitted for optimistic drafts. */
  sessionId?: string;
  /** The optimistic turn backing this message, if it has not been persisted yet. */
  pending?: PendingTurn;
  /** Restore the failed text and drop the optimistic turn. */
  onRetry?: () => void;
  onReply?: () => void;
  /** Resolved speaker label shown as muted metadata beside the bubble. */
  speaker?: string;
  /** Ticket keys in the text link to their ticket on the local board. */
  ticketLinks?: TicketLinkSource;
}

/** The user's own message: a right-aligned primary bubble with a hover time. */
export function UserMessage({ text, at, attachments, sessionId, pending, onRetry, onReply, speaker, ticketLinks }: UserMessageProps) {
  const { quote, body } = splitReplyQuote(text);
  return (
    <Message
      align="end"
      className="group/msg"
    >
      <MessageContent className="gap-1">
        {attachments !== undefined && attachments.length > 0 && (
          <MediaAttachments
            items={attachments}
            align="end"
            {...(sessionId === undefined ? {} : { sessionId })}
          />
        )}
        {(body !== '' || quote !== undefined) && (
          <>
            {speaker !== undefined && (
              <span className="self-end px-1 text-xs text-muted-foreground">{speaker}</span>
            )}
            <div className="flex items-end justify-end gap-2">
              <ReplyMenu text={text} onReply={onReply}>
                <Bubble
                  variant="default"
                  align="end"
                  className="*:data-[slot=bubble-content]:bg-surface-container-high *:data-[slot=bubble-content]:text-foreground"
                >
                  <BubbleContent className="select-text rounded-lg rounded-br-md px-4 py-2.5">
                    {quote !== undefined && (
                      <div className="mb-1 line-clamp-2 rounded-lg bg-foreground/10 px-2 py-1 text-xs opacity-80">{quote}</div>
                    )}
                    <span className="block whitespace-pre-wrap text-pretty"><AppMessageText text={body} ticketLinks={ticketLinks} /></span>
                  </BubbleContent>
                </Bubble>
              </ReplyMenu>
            </div>
          </>
        )}
        <ChatFooter align="right" at={at} text={pending === undefined ? body : undefined} />
        {pending !== undefined && (pending.failed === undefined ? (
          <MessageFooter className="gap-2">
            <Spinner />
            <span>发送中…</span>
          </MessageFooter>
        ) : (
          <MessageFooter className="gap-2 font-normal text-destructive">
            <span>发送失败：{pending.failed}</span>
            <Tooltip>
              <TooltipTrigger
                render={<Button variant="ghost" size="icon-xs" aria-label="重新编辑" />}
                onClick={onRetry}
              >
                <RotateCw />
              </TooltipTrigger>
              <TooltipContent>重新编辑</TooltipContent>
            </Tooltip>
          </MessageFooter>
        ))}
      </MessageContent>
    </Message>
  );
}
