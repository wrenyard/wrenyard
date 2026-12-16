import { StatusDot } from '@/renderer/components/status-label';
import { Bubble, BubbleContent } from '@/renderer/components/ui/bubble';
import { Message, MessageContent } from '@/renderer/components/ui/message';
import type { TurnModel } from '@/renderer/lib/conversation/types';

export interface TurnStatusProps {
  turn: TurnModel;
}

/** Require an active reply call so gaps between steps never look like typing. */
export function isWritingReply(turn: TurnModel): boolean {
  return turn.status === 'running'
    && turn.phase === 'replying'
    && turn.calls.some((call) => call.role === 'reply' && call.status === 'running');
}

/** A compact typing bubble, visible only while a reply is being written. */
export function TurnStatus({ turn }: TurnStatusProps) {
  if (!isWritingReply(turn)) return null;
  return (
    <Message>
      <MessageContent>
        <Bubble variant="muted" role="status" aria-label="正在撰写回复">
          <BubbleContent className="px-4 py-3">
            <span className="flex h-2 items-center"><StatusDot tone="running" /></span>
          </BubbleContent>
        </Bubble>
      </MessageContent>
    </Message>
  );
}
