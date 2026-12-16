/**
 * Ticket keys in message prose: which ones a message mentions, and how the
 * Markdown and plain-text surfaces turn the ones the local board holds into
 * links that open the ticket detail.
 */

/** A board ticket key as written in prose: project prefix, hyphen and sequence number, never inside a longer word. Case-insensitive. */
export const TICKET_KEY_PATTERN = /(?<![A-Za-z0-9])[A-Z][A-Z0-9]{1,9}-[1-9]\d*(?![A-Za-z0-9])/gi;

/** What a surface needs to link ticket keys: the tickets the local board holds, and how one opens. */
export interface TicketLinkSource {
  /** Tickets present on the local board by key; a key outside this map stays plain text. */
  tickets: ReadonlyMap<string, { title: string; status: string }>;
  /** Opens the detail of one ticket. */
  open: (ticketKey: string) => void;
}

const REF_PREFIX = 'https://ticket-ref.invalid/';

/** The href the Markdown plugin gives a ticket key in prose. */
export function ticketRefUrl(ticketKey: string): string {
  return REF_PREFIX + ticketKey;
}

/** The key behind a href the Markdown plugin created, or undefined for any other link. */
export function ticketRefKey(href: unknown): string | undefined {
  return typeof href === 'string' && href.startsWith(REF_PREFIX) ? href.slice(REF_PREFIX.length) : undefined;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const INLINE_LINK = /\[[^\]]*\]\([^)]*\)|\[[^\]]+\]\[[^\]]*\]|<[a-z][a-z\d+.-]*:[^\s>]*>|(?:https?:\/\/|www\.)[^\s<>"']*/gi;

/** Drops fenced code blocks, line by line: a fence opens with ``` or ~~~ and closes with a run of the same character. */
function withoutFencedCode(text: string): string {
  const kept: string[] = [];
  let fence: string | undefined;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const marker = FENCE.exec(line)?.[1];
    if (fence === undefined) {
      if (marker) fence = marker;
      else kept.push(line);
    } else if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
  }
  return kept.join('\n');
}

/** Drops inline code spans within one paragraph. A backtick string closes with a run of the same length; one that never closes is literal text. */
function withoutInlineCode(paragraph: string): string {
  const kept: string[] = [];
  let inside: string[] = [];
  let open = 0;
  const parts = paragraph.split(/(`+)/);
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if (index % 2 === 0) (open ? inside : kept).push(part);
    else if (!open) { open = part.length; inside.push(part); }
    else if (part.length === open) { open = 0; inside = []; }
    else inside.push(part);
  }
  // Text after an unclosed backtick string was never code.
  return kept.concat(inside).join('');
}

/** The prose of a message: everything outside fenced code, inline code and existing links. */
export function ticketProse(text: string): string {
  return withoutFencedCode(text).split(/\n[ \t]*\n/).map(withoutInlineCode).join('\n').replace(INLINE_LINK, '');
}

/** Candidate ticket keys a message mentions in prose: outside code and links, uppercase, in order of first appearance. */
export function ticketMentions(text: string): string[] {
  const keys = new Set<string>();
  for (const [key] of ticketProse(text).matchAll(TICKET_KEY_PATTERN)) keys.add(key.toUpperCase());
  return [...keys];
}

export type TicketRefSegment = { kind: 'text'; text: string } | { kind: 'ticket'; ticketKey: string };

/** Plain text split around the ticket keys written in it. Whether a key links is decided against the board by the renderer. */
export function ticketRefSegments(text: string): TicketRefSegment[] {
  const segments: TicketRefSegment[] = [];
  const pieces = text.split(new RegExp(`(${TICKET_KEY_PATTERN.source})`, 'gi'));
  for (let index = 0; index < pieces.length; index++) {
    const piece = pieces[index]!;
    if (!piece) continue;
    segments.push(index % 2 ? { kind: 'ticket', ticketKey: piece.toUpperCase() } : { kind: 'text', text: piece });
  }
  return segments;
}
