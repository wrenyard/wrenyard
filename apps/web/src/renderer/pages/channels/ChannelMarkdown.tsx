import { cn } from 'cn';
import { Markdown } from '../../components/markdown';
import { useAppearance } from '../../lib/appearance';
import { openChannelLink } from './shell-actions';

const BLOCK_START = /^\s*(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|>|\||```|~~~|<)/;

/**
 * Chat text keeps the author's single line breaks (Slack semantics) while the
 * rest of the message stays GFM: a soft break becomes a hard break unless it
 * borders a table, list, heading, quote or fenced block.
 */
export function preserveLineBreaks(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let fenced = false;
  return lines.map((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const next = lines[index + 1];
    if (fenced || next === undefined || !line.trim() || !next.trim()) return line;
    if (/^\s*\|/.test(line) || BLOCK_START.test(next) || /\s{2}$/.test(line)) return line;
    return `${line}  `;
  }).join('\n');
}

/**
 * Markdown surface shared by channel feeds, threads and rich-card details. It
 * binds only the appearance and link opener, so it renders without a query
 * client and never reaches the attachment bridge. A conversation passes its
 * ticket links so the keys it mentions in prose open their ticket.
 */
export function ChannelMarkdown({ children, className, attachmentImage, ticketLinks, attachments, attachmentSessionId, onReadAttachment, onRevealAttachment }: Pick<import('../../components/markdown').MarkdownProps, 'children' | 'className' | 'attachmentImage' | 'ticketLinks' | 'attachments' | 'attachmentSessionId' | 'onReadAttachment' | 'onRevealAttachment'>) {
  const { dark } = useAppearance();
  return <Markdown dark={dark} onOpenExternal={openChannelLink} className={cn('channel-markdown', className)} attachmentImage={attachmentImage} ticketLinks={ticketLinks} attachments={attachments} attachmentSessionId={attachmentSessionId} onReadAttachment={onReadAttachment} onRevealAttachment={onRevealAttachment}>
    {preserveLineBreaks(children)}
  </Markdown>;
}
