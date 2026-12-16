import { Bubble, BubbleContent } from '@/renderer/components/ui/bubble';
import { Message, MessageContent } from '@/renderer/components/ui/message';
import { MessageFooter } from '@/renderer/components/chat/MessageFooter';
import { AppMarkdown as Markdown } from '@/renderer/components/app-markdown';
import type { ReplyModel, SessionFile, TurnModel } from '@/renderer/lib/conversation/types';
import type { TicketLinkSource } from '@/renderer/lib/ticket-refs';
import { ReplyMenu } from './ReplyMenu.js';

export interface AssistantMessageProps {
  turn: TurnModel;
  /** The reply to render: a recorded publication, or the closing reply the turn derived on read. */
  reply: ReplyModel;
  /** A contextual reference to an earlier message separated by other turns. */
  reference?: { author: string; text: string; onJump: () => void };
  onReply?: () => void;
  /** Every task file the session produced, so the reply's references resolve. */
  attachmentFiles?: readonly SessionFile[];
  /** Ledger session id, used to authorize attachment media reads and reveals. */
  sessionId?: string;
  /** Display name of the model that wrote this reply. */
  model?: string;
  /** Ticket keys in the reply link to their ticket on the local board. */
  ticketLinks?: TicketLinkSource;
}

/**
 * One committed communication reply, including the closing reply a turn
 * derived on read. Raw reason/thinking output is never shown here (it lives in
 * the transcript view only).
 */
export function AssistantMessage({ turn, reply, reference, onReply, attachmentFiles, sessionId, model, ticketLinks }: AssistantMessageProps) {
  const at = reply.at || turn.endedAt;
  // Only the turn's final reply shows the time/copy/model footer; progress
  // replies stay bare so no reserved footer space shows under them.
  const finalReply = turn.replies.at(-1) === reply;
  return (
    <Message className="group/msg">
      <MessageContent>
        <div className="flex items-end gap-2">
          <ReplyMenu text={reply.text} onReply={onReply}>
            <Bubble variant={reply.tone === 'destructive' ? 'destructive' : reply.tone === 'muted' ? 'outline' : 'muted'}>
              <BubbleContent className="rounded-lg px-3 py-1.5">
                {reference !== undefined && (
                  <button
                    type="button"
                    className="mb-1 flex w-full min-w-0 flex-col rounded-lg bg-foreground/5 px-2 py-1 text-left text-xs hover:bg-foreground/10"
                    aria-label={`查看引用的${reference.author}消息：${reference.text}`}
                    onClick={reference.onJump}
                  >
                    <span className="text-muted-foreground">{reference.author}</span>
                    <span className="line-clamp-2 text-muted-foreground">{reference.text}</span>
                  </button>
                )}
                <Markdown
                  {...(attachmentFiles === undefined ? {} : { attachments: attachmentFiles })}
                  {...(sessionId === undefined ? {} : { sessionId })}
                  {...(ticketLinks === undefined ? {} : { ticketLinks })}
                >
                  {reply.text}
                </Markdown>
              </BubbleContent>
            </Bubble>
          </ReplyMenu>
        </div>
        {finalReply && <MessageFooter align="left" at={at} text={reply.text} model={model} />}
      </MessageContent>
    </Message>
  );
}
