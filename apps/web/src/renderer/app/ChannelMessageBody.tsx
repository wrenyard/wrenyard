import type { ChannelMessage } from '@wrenyard/protocol/channel';
import { pushSidePanel } from '../lib/side-panel';
import { MessageRow } from '../pages/channels/ChannelTimeline';
import { CardSummary } from '../pages/channels/RichCard';

/** One message of a detached thread view, rendered with the channel feed's row and Markdown. */
export function ChannelMessageBody({ message, generation, continued = false }: { message: ChannelMessage; generation: number; continued?: boolean }) {
  return <MessageRow message={message} author={message.authorName ?? message.authorId} continued={continued}>
    {message.cards && message.cards.length > 0 && <div className="mt-1.5 grid gap-2">{message.cards.map((card, index) => {
      const open = card.kind === 'ticket' ? () => pushSidePanel({ view: 'ticket', ticketKey: card.ticketKey, generation })
        : card.kind === 'evidence' ? () => pushSidePanel({ view: 'evidence', card, generation }) : undefined;
      return <button key={index} type="button" disabled={!open} onClick={open}
        className="block rounded-lg border border-border/70 bg-surface-canvas px-3 py-2 text-left enabled:hover:border-primary/30">
        <CardSummary card={card} />
      </button>;
    })}</div>}
  </MessageRow>;
}
