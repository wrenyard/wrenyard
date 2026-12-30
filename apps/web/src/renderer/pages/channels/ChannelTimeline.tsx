import type { ReactNode } from 'react';
import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ActionSheet, sheetAction } from '../../app/mobile/ActionSheet';
import { userMessageBody, TICKET_IMAGE_TYPES } from '@wrenyard/protocol/common';
import { userMessageLabel } from '../../lib/conversation/describe';
import { useShellLayout } from '../../lib/layout';
import { formatBytes } from '../../lib/format';
import { DEVICE_OFFLINE_NOTICE } from '../../lib/offline-owner';
import { AlertCircle, Check, Copy, Download, Ellipsis, File, FileArchive, FileCode, FileJson, FileSpreadsheet, FileText, FileVideo, Hash, Info, MessageSquareText, MessageSquareReply, Play, type LucideIcon } from 'lucide-react';
import { channelAttachmentUrl, TICKET_BOT_AUTHOR_PREFIX, type ChannelAttachment, type ChannelMessage, type ChannelThreadSummary, type EvidenceCardPayload } from '@wrenyard/protocol/channel';
import type { BotAvatarConfig } from '@wrenyard/protocol/agent';
import { openLightbox, useLightboxItem } from '../../components/lightbox-store';
import { openSidePanel } from '../../lib/side-panel';
import type { TicketLinkSource } from '../../lib/ticket-refs';
import { claimVideoSlot, releaseVideoSlot, useVideoSlot } from '../../lib/active-video-slot';
import { needsClickToStream, useVerifiedMedia } from '../../lib/use-evidence-source';
import { mergeRefs, useInViewport } from '../../lib/use-in-viewport';
import { cn } from 'cn';
import type { BoardTicket } from '../board/model';
import { Avatar } from './Avatar';
import { ChannelMarkdown } from './ChannelMarkdown';
import { normalizeRichCard, RichCard, ticketTarget, type CardHandlers, type ChannelTicket } from './RichCard';
import { copyToClipboard } from './shell-actions';

export type ChannelTickets = ReadonlyMap<string, ChannelTicket>;
type Member = { id: string; name: string; avatar?: BotAvatarConfig; primary?: boolean };

interface TimelineProps extends CardHandlers {
  messages: readonly ChannelMessage[];
  threads?: readonly ChannelThreadSummary[];
  threadRootId?: string;
  readOnly?: boolean;
  members: readonly Member[];
  ticketsByKey: ChannelTickets;
  renderDecisionEvidence?: (key: string, meta?: BoardTicket['meta']) => ReactNode;
  /** The latest acceptance evidence of a ticket as its card thumbnail; the card shows none without it. */
  renderTicketThumbnail?: (key: string, meta?: BoardTicket['meta']) => ReactNode;
  /** One compact thumbnail badge for an evidence card; the card shows none when no preview is available. */
  renderEvidenceThumbnail?: (card: EvidenceCardPayload, meta?: BoardTicket['meta']) => ReactNode;
  /** Message id temporarily highlighted after jumping from a notification or deep link. */
  highlightedMessageId?: string;
  /** The last row of the list, after every message: a Bot at work stands where its reply will appear. */
  tail?: ReactNode;
  /** Invoked when clicking a Bot message's avatar to open that Bot's profile panel. */
  onOpenBotProfile?: (botId: string, botName?: string) => void;
}

const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const dayFormat = new Intl.DateTimeFormat(undefined, { month: 'long', day: 'numeric', weekday: 'short' });
/** Consecutive messages by one author inside this window collapse under one header. */
const GROUP_WINDOW_MS = 5 * 60 * 1000;

function dayKey(time: number) {
  const date = new Date(time);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

export function dayLabel(time: number, now = Date.now()): string {
  const key = dayKey(time);
  if (key === dayKey(now)) return '今天';
  if (key === dayKey(now - 86_400_000)) return '昨天';
  return dayFormat.format(time);
}

export interface TimelineEntry {
  message: ChannelMessage;
  /** Same author as the previous entry within the grouping window: render without a header. */
  continued: boolean;
  /** Set on the first entry of a calendar day. */
  day?: string;
}

function associatedTicket(message: ChannelMessage) {
  const keys = new Set(message.cards?.flatMap(card => card.ticketKey ? [card.ticketKey] : []));
  return message.ticketKey || (keys.size === 1 ? keys.values().next().value : undefined);
}

function channelAuthor(message: ChannelMessage, threadTicket?: string): ChannelMessage {
  const { authorId, authorKind } = message;
  if (authorKind === 'user') {
    const authorName = authorId === 'user' || message.origin ? userMessageLabel(message.origin) : message.authorName;
    return { ...message, text: userMessageBody(message.text), authorName };
  }
  if (authorKind === 'system') return { ...message, authorId: 'system', authorName: undefined };
  const ticketKey = associatedTicket(message);
  if (authorId === 'ticket-bot') {
    const key = ticketKey ?? threadTicket;
    return key ? { ...message, authorId: `${TICKET_BOT_AUTHOR_PREFIX}${key}`, authorKind: 'bot', authorName: undefined }
      : { ...message, authorId: 'system', authorKind: 'system', authorName: undefined };
  }
  if (authorKind === 'bot' && ticketKey === authorId) return { ...message, authorId: `${TICKET_BOT_AUTHOR_PREFIX}${ticketKey}`, authorName: undefined };
  return message;
}

/** Orders a feed by instant and folds consecutive same-author messages, Slack style. */
export function timelineEntries(messages: readonly ChannelMessage[], threadRootId?: string, now = Date.now()): TimelineEntry[] {
  const root = threadRootId ? messages.find(message => message.id === threadRootId) : undefined;
  const threadTicket = root && associatedTicket(root);
  const ordered = messages.filter(message => threadRootId ? message.id === threadRootId || message.threadRootId === threadRootId : !message.threadRootId)
    .map(message => channelAuthor(message, threadTicket)).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  let previous: ChannelMessage | undefined;
  let previousDay: string | undefined;
  return ordered.map(message => {
    const time = Date.parse(message.createdAt);
    const valid = Number.isFinite(time);
    const currentDay = valid ? dayKey(time) : previousDay;
    const day = valid && currentDay !== previousDay ? dayLabel(time, now) : undefined;
    const gap = previous ? time - Date.parse(previous.createdAt) : Infinity;
    const continued = Boolean(previous && !day && previous.authorId === message.authorId && previous.authorKind === message.authorKind
      && previous.authorName === message.authorName
      && gap >= 0 && gap < GROUP_WINDOW_MS && !(threadRootId && previous.id === threadRootId));
    previous = message;
    previousDay = currentDay;
    return { message, continued, ...(day ? { day } : {}) };
  });
}

const actionButton = 'inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-surface-container hover:text-foreground';

export function CopyMessage({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return <button type="button" aria-label="复制消息" title="复制消息" className={actionButton} onClick={() => {
    void copyToClipboard(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1400); }, () => undefined);
  }}>{copied ? <Check className="size-3.5 text-success" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}</button>;
}

export function TimelineDivider({ children, label, className }: { children: ReactNode; label?: string; className?: string }) {
  return <li role={label ? 'separator' : undefined} aria-label={label} className={cn('flex items-center gap-2 px-4 pt-4 pb-1 sm:gap-3 sm:px-5', className)}>
    <span className="h-px flex-1 bg-border/60" aria-hidden="true" />
    {children}
    <span className="h-px flex-1 bg-border/60" aria-hidden="true" />
  </li>;
}

export function DayDivider({ label, className }: { label: string; className?: string }) {
  return <TimelineDivider label={label} className={className}>
    <span className="rounded-md border border-border/70 bg-surface-canvas px-3 py-0.5 text-[11px] font-medium text-muted-foreground">{label}</span>
  </TimelineDivider>;
}

export function TimelineTime({ createdAt }: { createdAt: string }) {
  const time = Date.parse(createdAt);
  return Number.isFinite(time) ? <time dateTime={createdAt} title={new Date(time).toLocaleString()}
    className="ml-auto shrink-0 text-[11px] tabular-nums text-muted-foreground">{clock.format(time)}</time> : null;
}

export type CapsuleTone = 'muted' | 'success' | 'destructive';

/** A system fact uses a lighter version of the date capsule, with time on hover or focus. */
export function TimelineCapsule({ messageId, kind, text, icon: Icon, tone, createdAt, onClick, compact, children }: {
  messageId: string; kind: string; text: string; icon: LucideIcon; tone: CapsuleTone; createdAt: string; onClick?: () => void; compact?: boolean; children?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const time = Date.parse(createdAt);
  const expandable = !onClick && text.includes('\n');
  const click = onClick ?? (expandable ? () => setExpanded(value => !value) : undefined);
  const color = tone === 'destructive' ? 'text-destructive' : 'text-muted-foreground';
  const pill = cn('group/capsule flex min-w-0 max-w-[90%] items-center gap-1.5 px-2.5 py-px text-left text-[11px] leading-5',
    expanded ? 'rounded-lg' : 'rounded-md', click && 'cursor-pointer hover:bg-surface-container focus-visible:bg-surface-container', click && compact && 'min-h-11');
  const body = <>
    <Icon className={cn('size-3.5 shrink-0', tone === 'success' ? 'text-success' : color)} aria-hidden="true" />
    <span className={cn('min-w-0', color, expanded ? 'wrap-anywhere whitespace-pre-wrap' : 'truncate')}>{expanded ? text : text.split('\n')[0]}</span>
    {Number.isFinite(time) && <time dateTime={createdAt} title={new Date(time).toLocaleString()}
      className="shrink-0 tabular-nums text-muted-foreground/70 opacity-0 transition-opacity group-hover/capsule:opacity-100 group-focus-visible/capsule:opacity-100">{clock.format(time)}</time>}
  </>;
  return <li data-capsule={kind} data-message-id={messageId} title={text} className={cn('flex justify-center py-0.5', compact ? 'px-4' : 'px-5')}>
    {click ? <button type="button" aria-expanded={expandable ? expanded : undefined} onClick={click} className={pill}>{body}</button>
      : <div className={pill}>{body}{children}</div>}
  </li>;
}

function ThreadRootText({ text, muted = false, ticketLinks }: { text: string; muted?: boolean; ticketLinks?: TicketLinkSource }) {
  const [expanded, setExpanded] = useState(false);
  const [long, setLong] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    const measure = () => setLong(el.scrollHeight > parseFloat(getComputedStyle(el).lineHeight) * 6 + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text]);
  return <><div ref={ref} className={cn('text-[15px] leading-6', muted ? 'text-muted-foreground' : 'text-foreground/90', !expanded && 'max-h-36 overflow-hidden')}><ChannelMarkdown ticketLinks={ticketLinks}>{text}</ChannelMarkdown></div>
    {long && <button type="button" className="min-h-11 text-primary" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? '收起全文' : '展开全文'}</button>}</>;
}
function ChannelImage({ label, source }: { label: string; source: string }) {
  const { ref: viewportRef, visible } = useInViewport<HTMLElement>();
  const { src, originalPath, localUrl, failed } = useVerifiedMedia(source, 320, { enabled: visible });
  const [broken, setBroken] = useState(false);
  const ref = useLightboxItem(src && !broken ? { src, originalPath, localUrl, name: label } : undefined);
  if (broken || failed) return <p role="status" className="text-xs text-muted-foreground">图片无法读取 · {label}</p>;
  if (!src) return <span ref={viewportRef as (node: HTMLSpanElement | null) => void} role="status" className="grid h-28 w-36 max-w-full place-items-center rounded-lg bg-surface-container text-xs text-muted-foreground">正在读取图片…</span>;
  return <button ref={mergeRefs(viewportRef as (node: HTMLButtonElement | null) => void, ref)} type="button" aria-label={`放大图片 · ${label}`} onClick={event => openLightbox(event.currentTarget)}
    className="block max-w-full cursor-zoom-in overflow-hidden rounded-lg border border-border/60 bg-surface-container hover:opacity-90">
    <img src={src} alt={label} loading="lazy" onError={() => setBroken(true)} className="block h-28 w-36 max-w-full object-cover" />
  </button>;
}

/** An inline player that waits for a tap: the controls are the browser's own and nothing preloads or autoplays. */
function ChannelVideo({ label, source }: { label: string; source: string }) {
  const initialManualStart = needsClickToStream(source);
  const { ref: viewportRef, visible } = useInViewport<HTMLElement>();
  const slotId = useId();
  const hasSlot = useVideoSlot(slotId);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const active = !initialManualStart || hasSlot;
  useEffect(() => {
    if (!visible && hasSlot) releaseVideoSlot(slotId);
  }, [visible, hasSlot, slotId]);
  useEffect(() => {
    if (!hasSlot && videoRef.current && !videoRef.current.paused) videoRef.current.pause();
  }, [hasSlot]);
  useEffect(() => () => releaseVideoSlot(slotId), [slotId]);
  const { src, crossOrigin, failed, requiresClick } = useVerifiedMedia(
    active ? source : undefined,
    undefined,
    { stream: true, enabled: visible && active, userInitiated: hasSlot },
  );
  const manualStart = initialManualStart || requiresClick;
  const [broken, setBroken] = useState(false);
  if (manualStart && !hasSlot) {
    return <button ref={viewportRef as (node: HTMLButtonElement | null) => void} type="button" data-video-poster="" aria-label={`播放视频 · ${label}`}
      onClick={() => claimVideoSlot(slotId)}
      className="flex h-36 w-64 max-w-full cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-border/60 bg-surface-container text-foreground transition-colors hover:bg-surface-container-high">
      <span className="grid size-10 place-items-center rounded-full bg-background/90 text-foreground shadow-xs">
        <Play className="size-4 translate-x-0.5 fill-current" aria-hidden="true" />
      </span>
      <span className="max-w-full truncate px-3 text-xs text-muted-foreground">{label}</span>
    </button>;
  }
  if (broken || failed) return <p role="status" className="text-xs text-muted-foreground">视频无法读取 · {label}</p>;
  if (!src) return <span ref={viewportRef as (node: HTMLSpanElement | null) => void} role="status" className="grid h-28 w-36 max-w-full place-items-center rounded-lg bg-surface-container text-xs text-muted-foreground">正在读取视频…</span>;
  return <video ref={mergeRefs(viewportRef as (node: HTMLVideoElement | null) => void, videoRef)} controls playsInline autoPlay={manualStart} preload="none" src={src} crossOrigin={crossOrigin} aria-label={label}
    onPlay={() => claimVideoSlot(slotId)} onError={() => setBroken(true)}
    className="block max-h-64 max-w-[min(100%,28rem)] rounded-lg border border-border/60 bg-surface-container" />;
}

const imageTypes = new Set<string>(TICKET_IMAGE_TYPES);

/** A raster image, the one kind of attachment shown as a thumbnail; an SVG is a downloadable file. */
export function isChannelImage(mime: string) {
  return imageTypes.has(mime);
}

/** The glyph of a downloadable file: documents, data, spreadsheets, code and archives each keep their own. */
export function channelFileIcon(name: string): LucideIcon {
  switch (/\.([a-z\d]+)$/i.exec(name)?.[1]?.toLowerCase()) {
    case 'json': return FileJson;
    case 'csv': return FileSpreadsheet;
    case 'html': case 'htm': case 'svg': return FileCode;
    case 'zip': return FileArchive;
    case 'mp4': case 'webm': return FileVideo;
    case 'pdf': case 'md': case 'markdown': case 'txt': case 'log': return FileText;
    default: return File;
  }
}

/** A compact file card: type glyph, name and size. The daemon serves every non-media type as a download. */
function ChannelFile({ file, source }: { file: ChannelAttachment; source: string }) {
  const { src, failed, offline } = useVerifiedMedia(source);
  const Icon = channelFileIcon(file.name);
  const state = offline ? DEVICE_OFFLINE_NOTICE : failed ? '文件无法读取' : src ? '' : '正在读取文件…';
  const body = <>
    <Icon className="size-4 shrink-0" aria-hidden="true" />
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm text-foreground">{file.name}</span>
      <span className="block truncate text-[11px] text-muted-foreground tabular-nums">{state || formatBytes(file.bytes)}</span>
    </span>
    {src && <Download className="size-3.5 shrink-0" aria-hidden="true" />}
  </>;
  // The card never grows past its row, so a phone keeps a long name inside the ellipsis.
  const card = 'flex w-72 max-w-full min-w-0 items-center gap-2.5 rounded-lg border border-border px-3 py-2';
  return src ? <a href={src} download={file.name} title={file.name} className={cn(card, 'transition-colors hover:border-primary/35')}>{body}</a>
    : <span role="status" title={state} className={card}>{body}</span>;
}

function ChannelAttachment({ file, source }: { file: ChannelAttachment; source: string }) {
  if (isChannelImage(file.mime)) return <ChannelImage label={file.name} source={source} />;
  if (file.mime.startsWith('video/')) return <ChannelVideo label={file.name} source={source} />;
  return <ChannelFile file={file} source={source} />;
}

/** `botTag` marks every Bot author with the BOT chip, including a ticket Bot that a channel names after its ticket. */
export function MessageRow({ message, author, avatar, primary, continued, actions, children, onOptions, root, botTag = false, layout, ticketLinks, highlighted = false, dmSeq, markdownAttachments, onAvatarClick }: {
  message: ChannelMessage; author: string; avatar?: BotAvatarConfig; primary?: boolean; continued: boolean; actions?: ReactNode; children?: ReactNode; onOptions?: () => void; root?: boolean;
  botTag?: boolean; layout?: 'stacked'; ticketLinks?: TicketLinkSource; highlighted?: boolean;
  /** Secondary `dm-seq:<seq>` anchor for private conversation messages that also carry an alert message id. */
  dmSeq?: string;
  /** Optional session-file attachment resolver forwarded to `ChannelMarkdown`. */
  markdownAttachments?: Pick<import('../../components/markdown').MarkdownProps, 'attachments' | 'attachmentSessionId' | 'onReadAttachment' | 'onRevealAttachment'>;
  /** Invoked when clicking a Bot message's avatar to open its profile page. */
  onAvatarClick?: () => void;
}) {
  const system = message.authorKind === 'system';
  const press = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const origin = useRef({ x: 0, y: 0 });
  const cancel = () => clearTimeout(press.current);
  useEffect(() => cancel, []);
  const time = Date.parse(message.createdAt);
  const valid = Number.isFinite(time);
  const stamp = valid ? clock.format(time) : '';
  const avatarNode = message.authorKind === 'bot' && message.authorName
    ? <span aria-hidden="true" className="inline-flex size-8 items-center justify-center rounded-lg bg-primary/12 text-primary"><Hash size={16} /></span>
    : <Avatar id={message.authorId} name={message.authorKind === 'user' && !message.authorId.startsWith('ext:') ? message.authorId : author}
      avatar={avatar} primary={primary} kind={message.authorKind}
      size={layout === 'stacked' ? 'sm' : 'md'} className={layout === 'stacked' ? 'size-[18px] rounded-sm text-[9px]' : undefined} />;
  const clickableBotAvatar = message.authorKind === 'bot' && onAvatarClick !== undefined;
  return <li data-lightbox-root="" data-message-id={message.id} data-dm-seq={dmSeq} data-highlighted={highlighted ? 'true' : undefined}
    onPointerDown={onOptions && (event => {
      cancel();
      if (!event.isPrimary || event.button !== 0 || (event.target as Element).closest('button,a,input,video')) return;
      origin.current = { x: event.clientX, y: event.clientY };
      press.current = setTimeout(onOptions, 450);
    })}
    onPointerMove={onOptions && (event => { if (Math.hypot(event.clientX - origin.current.x, event.clientY - origin.current.y) > 8) cancel(); })}
    onPointerUp={cancel} onPointerCancel={cancel} onPointerLeave={cancel} data-continued={continued ? 'true' : undefined}
    className={cn('group/message relative flex gap-3 px-5 transition-colors hover:bg-surface-container-low/70 focus-within:bg-surface-container-low/70',
      highlighted && 'bg-primary/10 ring-1 ring-inset ring-primary/30',
      onOptions && 'px-4', layout === 'stacked' && 'flex-col gap-1 px-0', root && 'sticky top-0 z-10 bg-surface-canvas',
      continued ? 'py-0.5' : 'mt-1.5 pt-2 pb-0.5')}>
    <div className={cn('shrink-0', layout === 'stacked' ? [continued || system ? 'hidden' : 'flex items-center gap-2', onOptions && 'pr-11'] : 'w-8')}>
      {system || continued
        ? valid && <time dateTime={message.createdAt} title={new Date(time).toLocaleString()}
          className="block pt-[3px] text-right text-[10px] leading-5 tabular-nums text-muted-foreground opacity-0 transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100">{stamp}</time>
        : clickableBotAvatar
          ? <button
              type="button"
              data-bot-avatar-trigger={message.authorId}
              aria-label={`查看 ${author} 的资料`}
              title={`查看 ${author} 的资料`}
              onClick={onAvatarClick}
              className={cn(
                'inline-flex shrink-0 cursor-pointer transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
                layout === 'stacked' ? 'rounded-sm' : 'rounded-lg',
              )}
            >
              {avatarNode}
            </button>
          : avatarNode}
      {layout === 'stacked' && !continued && !system && <><strong className="truncate text-sm font-semibold text-foreground">{author}</strong>
        {message.authorKind === 'bot' && <span className="rounded-sm bg-surface-container px-1 text-[10px] text-muted-foreground">BOT</span>}
        <TimelineTime createdAt={message.createdAt} /></>}
    </div>
    <div className="min-w-0 flex-1">
      {!continued && !system && layout !== 'stacked' && <div className="flex items-baseline gap-2 leading-5">
        <strong className="truncate text-sm font-semibold text-foreground">{author}</strong>
        {message.authorKind === 'bot' && !message.authorName && (botTag || !message.authorId.startsWith(TICKET_BOT_AUTHOR_PREFIX)) && <span className="rounded-sm bg-surface-container px-1 py-px text-[10px] font-medium leading-none text-muted-foreground">BOT</span>}
        {valid && <time dateTime={message.createdAt} title={new Date(time).toLocaleString()} className="text-[11px] tabular-nums text-muted-foreground">{stamp}</time>}
      </div>}
      {message.text && (root ? <ThreadRootText text={message.text} muted={system} ticketLinks={ticketLinks} />
        : <ChannelMarkdown className={cn('channel-message-text leading-relaxed', system ? 'text-muted-foreground' : 'text-foreground/90')} ticketLinks={ticketLinks} {...markdownAttachments}>{message.text}</ChannelMarkdown>)}
      {message.attachments && message.attachments.length > 0 && <div className="mt-2 flex min-w-0 flex-wrap items-start gap-2" aria-label="附件">
        {message.attachments.map(file => <ChannelAttachment key={file.sha256} file={file}
          source={channelAttachmentUrl(message.channelId, message.id, file.sha256)} />)}
      </div>}
      {message.deliveryError && <p role="status" className="mt-1 inline-flex items-center gap-1 rounded-md bg-destructive/10 px-2 py-0.5 text-xs text-destructive">
        <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
        <span>未送达：{message.deliveryError}</span>
      </p>}
      {children}
    </div>
    {onOptions ? <div data-hover-reveal="" className={layout === 'stacked' ? 'absolute -top-1 right-0' : 'shrink-0 self-start'}><button aria-label="消息操作" type="button" className="grid size-11 place-items-center rounded-md text-muted-foreground active:bg-surface-container" onClick={onOptions}><Ellipsis size={18} /></button></div> : actions && <div role="toolbar" aria-label="消息操作"
      className="pointer-events-none absolute -top-3.5 right-4 z-[2] flex items-center gap-0.5 rounded-lg border border-border/70 bg-surface-canvas p-0.5 opacity-0 shadow-(--shadow-popover) transition-opacity group-hover/message:pointer-events-auto group-hover/message:opacity-100 group-focus-within/message:pointer-events-auto group-focus-within/message:opacity-100">
      {actions}
    </div>}
  </li>;
}

export function ChannelTimeline({ messages, threads, threadRootId, readOnly, members, ticketsByKey, renderDecisionEvidence, renderTicketThumbnail, renderEvidenceThumbnail, onOpen, onAction, onOpenBotProfile, highlightedMessageId, tail }: TimelineProps) {
  const compact = useShellLayout() === 'compact';
  const [selected, setSelected] = useState<ChannelMessage | null>(null);
  // A ticket key in prose opens its ticket through the same target as its card.
  const ticketLinks = useMemo<TicketLinkSource>(() => ({ tickets: ticketsByKey, open: key => {
    const ticket = ticketsByKey.get(key);
    if (ticket) onOpen(ticketTarget(key, ticket));
  } }), [ticketsByKey, onOpen]);
  const counts = new Map(threads?.map(thread => [thread.threadRootId, thread]));
  const entries = timelineEntries(messages, threadRootId);
  const replies = threadRootId ? entries.length - 1 : 0;
  return <><ol aria-label={threadRootId ? 'Thread 消息' : '频道消息'} className="pb-3">
    {entries.map(({ message, continued, day }, index) => {
      const system = message.authorKind === 'system';
      const ticketBot = message.authorKind === 'bot' && message.authorId.startsWith(TICKET_BOT_AUTHOR_PREFIX);
      const member = message.authorKind === 'bot' ? members.find(bot => bot.id === message.authorId) : undefined;
      const author = ticketBot ? `${message.authorId.slice(TICKET_BOT_AUTHOR_PREFIX.length)} Bot`
        : message.authorName ?? member?.name ?? message.authorId;
      const summary = counts.get(message.id);
      // A plain system notice is a capsule of the timeline; one that carries a card or a Thread is an event row without a sender.
      const capsule = system && !message.cards?.length && !message.attachments?.length && !!message.text.trim()
        && threadRootId !== message.id && !summary;
      const openThread = () => onOpen({ view: 'thread', threadRootId: message.id });
      const actions = <>
        {!threadRootId && !readOnly && <button type="button" aria-label="在 Thread 中回复" title="在 Thread 中回复" onClick={openThread} className={actionButton}>
          <MessageSquareReply className="size-4" aria-hidden="true" />
        </button>}
        {message.text && <CopyMessage text={message.text} />}
      </>;
      const canOpenBotProfile = message.authorKind === 'bot' && !ticketBot && !message.authorId.startsWith('ext:');
      const handleOpenBotProfile = canOpenBotProfile
        ? () => {
          if (onOpenBotProfile) onOpenBotProfile(message.authorId, author);
          else openSidePanel({ view: 'bot-profile', botId: message.authorId, botName: author, generation: 0 });
        }
        : undefined;
      // One keyed fragment per message: an earlier page prepends entries without remounting the rows already shown.
      return <Fragment key={message.id}>
        {day && <DayDivider label={day} />}
        {capsule && <TimelineCapsule messageId={message.id} kind="notice" text={message.text} icon={Info} tone="muted" createdAt={message.createdAt} compact={compact} />}
        {!capsule && <MessageRow message={message} author={author} avatar={member?.avatar} primary={member?.primary} continued={continued} actions={actions} ticketLinks={ticketLinks}
          highlighted={highlightedMessageId === message.id}
          onAvatarClick={handleOpenBotProfile}
          onOptions={compact ? () => setSelected(message) : undefined} root={compact && threadRootId === message.id}>
          {message.cards && message.cards.length > 0 && <div className="mt-1.5 grid max-w-xl gap-2">
            {message.cards.map((rawCard, cardIndex) => {
              const card = normalizeRichCard(rawCard);
              const key = card.ticketKey?.toUpperCase();
              const ticket = key ? ticketsByKey.get(key) : undefined;
              const displayCard = card.kind === 'ticket' && !card.ticketType && ticket ? { ...card, ticketType: ticket.type } : card;
              return <RichCard key={cardIndex} card={displayCard} channelId={message.channelId} messageId={message.id} cardIndex={cardIndex}
                status={ticket?.status} text={card.kind === 'decision' ? message.text : undefined}
                thumbnail={displayCard.kind === 'ticket' && key ? renderTicketThumbnail?.(key, ticket?.meta) || undefined
                  : displayCard.kind === 'evidence' ? renderEvidenceThumbnail?.(displayCard, ticket?.meta) || undefined : undefined}
                evidence={card.kind === 'decision' && key && renderDecisionEvidence?.(key, ticket?.meta)} onOpen={onOpen} onAction={onAction} />;
            })}
          </div>}
          {!threadRootId && summary && <button type="button" onClick={openThread}
            className={cn(compact && 'min-h-11', 'group/thread mt-1.5 inline-flex h-7 items-center gap-2 rounded-lg border border-border/60 bg-surface-canvas/70 px-2 text-xs transition-colors hover:border-primary/35 hover:bg-surface-canvas')}>
            <MessageSquareText className="size-3.5 text-primary" aria-hidden="true" />
            <span className="font-semibold text-primary">查看 Thread · {summary.replyCount} 条回复</span>
            <span className="inline-grid text-muted-foreground">
              {Number.isFinite(Date.parse(summary.lastReplyAt)) && <span className="col-start-1 row-start-1 group-hover/thread:invisible">最后回复 {clock.format(Date.parse(summary.lastReplyAt))}</span>}
              <span className="invisible col-start-1 row-start-1 group-hover/thread:visible">打开 →</span>
            </span>
          </button>}
        </MessageRow>}
        {threadRootId && index === 0 && <li role="separator" className="mx-5 my-2 flex items-center gap-2 text-[11px] font-medium text-muted-foreground">
          {replies > 0 ? `${replies} 条回复` : '还没有回复'}<span className="h-px flex-1 bg-border/60" />
        </li>}
      </Fragment>;
    })}
    {tail}
  </ol>{selected && <ActionSheet title="消息操作" open onOpenChange={open => { if (!open) setSelected(null); }}>
    {!threadRootId && !readOnly && <button className={sheetAction} onClick={() => { setSelected(null); onOpen({ view: 'thread', threadRootId: selected.id }); }}>在 Thread 中回复</button>}
    {selected.text && <button className={sheetAction} onClick={() => { void copyToClipboard(selected.text!, '已复制消息').catch(() => undefined); setSelected(null); }}>复制消息</button>}
    <button className={sheetAction} onClick={() => {
      const url = new URL('/channel', location.origin);
      url.searchParams.set('id', selected.channelId);
      if (threadRootId) url.searchParams.set('thread', threadRootId);
      url.hash = encodeURIComponent(selected.id);
      void copyToClipboard(url.href, '已复制链接').catch(() => undefined); setSelected(null);
    }}>复制链接</button>
  </ActionSheet>}</>;
}
