import { useEffect, useId, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { BotAvatarConfig } from '@wrenyard/protocol/agent';
import { CHANNEL_ATTACHMENT_TYPES, MAX_CHANNEL_ATTACHMENT_BYTES, MAX_CHANNEL_VIDEO_BYTES, type ChannelRecord } from '@wrenyard/protocol/channel';
import { useShellLayout, type ShellLayout } from '../../lib/layout';
import { formatBytes } from '../../lib/format';
import { requestFailure } from '../../lib/offline-owner';
import { cn } from 'cn';
import { Avatar } from './Avatar';
import { channelFileIcon, isChannelImage } from './ChannelTimeline';
import { ComposerPicker, ComposerShell } from './ComposerShell';
import { uploadAttachmentFiles, useTicketFiles, type FilePolicy } from '../tickets/TicketFilePicker';

export type ChannelMember = { id: string; name: string; avatar?: BotAvatarConfig; primary?: boolean };
/** What a channel takes: the daemon's own types and size limits. */
const channelFiles: FilePolicy = {
  types: CHANNEL_ATTACHMENT_TYPES, maxBytes: MAX_CHANNEL_ATTACHMENT_BYTES, videoMaxBytes: MAX_CHANNEL_VIDEO_BYTES,
  unsupported: '请选择图片、视频、Markdown、文本、PDF、JSON、CSV、HTML 或 ZIP 文件。',
};
/** The file dialog filters by MIME type or extension; extensions name the types a browser cannot. */
const channelFileAccept = `${CHANNEL_ATTACHMENT_TYPES.join(',')},.md,.markdown,.txt,.log,.pdf,.mp4,.webm,.json,.csv,.html,.htm,.svg,.zip`;

export function channelMembers(channel: ChannelRecord, bots: readonly ChannelMember[]): ChannelMember[] {
  const byId = new Map(bots.map(bot => [bot.id, bot]));
  return channel.memberBotIds
    .filter(id => !channel.rootProject || id !== channel.ownerBotId)
    .map(id => {
      const bot = byId.get(id);
      return {
        id,
        name: bot?.name ?? id,
        ...(bot?.avatar === undefined ? {} : { avatar: bot.avatar }),
        ...(bot?.primary === undefined ? {} : { primary: bot.primary }),
      };
    });
}

export function mentionAt(text: string, caret: number) {
  const match = /(?<![\p{Script=Latin}\p{N}_-])@([\p{L}\p{M}\p{N}_-]*)$/u.exec(text.slice(0, caret));
  if (!match) return null;
  const suffix = /^[\p{Script=Latin}\p{N}_-]*/u.exec(text.slice(caret))![0];
  return { start: match.index, end: caret + suffix.length, query: match[1].toLowerCase() };
}
export function matchingMembers(members: readonly ChannelMember[], query: string) {
  return members.filter(({ id, name }) => id.toLowerCase().includes(query) || name.toLowerCase().includes(query));
}
export function insertMention(text: string, mention: NonNullable<ReturnType<typeof mentionAt>>, id: string) {
  const prefix = `${text.slice(0, mention.start)}@${id} `;
  return { text: prefix + text.slice(mention.end), caret: prefix.length };
}

export function composerEnterAction({ key, shiftKey, isComposing, layout }: {
  key: string; shiftKey: boolean; isComposing: boolean; layout: ShellLayout;
}) {
  if (key !== 'Enter' || isComposing) return 'ignore';
  return shiftKey || layout === 'compact' ? 'newline' : 'send';
}

function PendingImage({ file, disabled, onRemove }: { file: File; disabled: boolean; onRemove: () => void }) {
  const [preview, setPreview] = useState<{ file: File; url: string }>();
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setPreview({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return <li className="relative size-20 shrink-0 overflow-hidden rounded-lg border border-border/70 bg-surface-container" title={file.name}>
    {preview?.file === file && <img src={preview.url} alt={file.name} className="size-full object-cover" />}
    <button type="button" aria-label={`移除 ${file.name}`} disabled={disabled} onClick={onRemove}
      className="absolute top-0 right-0 flex size-11 items-start justify-end p-1.5 disabled:opacity-50">
      <span className="grid size-6 place-items-center rounded-md bg-background/95 text-foreground"><X size={15} aria-hidden="true" /></span>
    </button>
  </li>;
}

/** Any other pending file: a compact card with its type, name and size. */
function PendingFile({ file, disabled, onRemove }: { file: File; disabled: boolean; onRemove: () => void }) {
  const Icon = channelFileIcon(file.name);
  return <li className="flex h-11 min-w-0 max-w-64 shrink-0 items-center gap-2 rounded-lg border border-border/70 bg-surface-canvas pr-1.5 pl-2.5" title={file.name}>
    <Icon className="size-4 shrink-0" aria-hidden="true" />
    <span className="min-w-0">
      <span className="block truncate text-xs text-foreground">{file.name}</span>
      <span className="block text-[11px] text-muted-foreground tabular-nums">{formatBytes(file.size)}</span>
    </span>
    <button type="button" aria-label={`移除 ${file.name}`} disabled={disabled} onClick={onRemove}
      className="grid size-11 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-surface-container disabled:opacity-50"><X size={15} aria-hidden="true" /></button>
  </li>;
}

/**
 * Slack-style composer shared by the channel feed, threads and drawers: a
 * compact single-line field that grows to a full-width box, member mentions
 * and Enter to send. The plus button takes images, videos and documents.
 */
export function ChannelComposer({ members = [], label, placeholder, submitLabel = '发送', compact = false, disabledHint, upload, onSend }: {
  members?: readonly ChannelMember[]; label: string; placeholder?: string; submitLabel?: string; compact?: boolean;
  disabledHint?: string;
  upload: Parameters<typeof uploadAttachmentFiles>[1];
  onSend: (text: string, uploads?: string[]) => Promise<void>;
}) {
  const layout = useShellLayout();
  const mobile = layout === 'compact';
  const [text, setText] = useState('');
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const sendingRef = useRef(false);
  const [sendError, setError] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  const mention = !dismissed && mentionAt(text, caret);
  const matches = mention ? matchingMembers(members, mention.query) : [];
  const index = Math.min(active, matches.length - 1);
  const disabled = Boolean(disabledHint);
  const selection = useTicketFiles(disabled || sending, channelFiles);
  const error = selection.error || sendError;
  const hasDraft = Boolean(text.trim() || selection.files.length);
  function place(next: string, position: number) {
    setText(next);
    setCaret(position);
    input.current?.focus();
    requestAnimationFrame(() => input.current?.setSelectionRange(position, position));
  }
  function choose(id: string) {
    if (!mention) return;
    const next = insertMention(text, mention, id);
    setDismissed(true);
    place(next.text, next.caret);
  }
  async function send() {
    if (sendingRef.current || disabled || !hasDraft) return;
    sendingRef.current = true;
    setSending(true);
    setUploading(selection.files.length > 0);
    setError('');
    try {
      const uploads = await uploadAttachmentFiles(selection.files, upload);
      setUploading(false);
      await onSend(text.trim(), uploads);
      setText('');
      selection.clear();
    } catch (cause) {
      setError(requestFailure(cause, '发送失败：'));
    } finally {
      sendingRef.current = false;
      setUploading(false);
      setSending(false);
    }
  }
  return <ComposerShell form={selection.inputEvents} label={label} placeholder={disabledHint ?? placeholder ?? label} submitLabel={submitLabel} compact={compact}
    disabled={disabled} sending={sending} over={selection.over} ready={hasDraft} text={text} error={error} onSubmit={() => void send()}
    field={{ ref: input, enterKeyHint: mobile ? 'enter' : undefined, readOnly: sending,
      'aria-autocomplete': 'list', 'aria-controls': matches.length ? listId : undefined, 'aria-activedescendant': matches.length ? `${listId}-${index}` : undefined,
      onChange: event => { setText(event.target.value); setCaret(event.target.selectionStart); setActive(0); setDismissed(false); },
      onSelect: event => setCaret(event.currentTarget.selectionStart), onBlur: () => setDismissed(true),
      onKeyDown: event => {
        const isComposing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
        const enter = composerEnterAction({ key: event.key, shiftKey: event.shiftKey, isComposing, layout });
        if (isComposing) return;
        if (matches.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault(); setActive((index + matches.length + (event.key === 'ArrowDown' ? 1 : -1)) % matches.length);
        } else if (matches.length && (event.key === 'Tab' || enter === 'send')) {
          event.preventDefault(); choose(matches[index].id);
        } else if (event.key === 'Escape') setDismissed(true);
      } } }
    above={matches.length > 0 && <div className="absolute inset-x-0 bottom-full z-20 mb-2 overflow-hidden rounded-lg border border-border/70 bg-popover shadow-(--shadow-popover)">
      <p className="border-b border-border/50 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">频道成员{!mobile && ' · Tab / Enter 选择'}</p>
      <ul role="listbox" aria-label="频道成员" id={listId} className={cn('overflow-auto p-1', mobile ? 'max-h-[40dvh] [&>li]:min-h-11' : 'max-h-52')}>
        {matches.map((bot, i) => <li key={bot.id} role="option" id={`${listId}-${i}`} aria-selected={index === i}
          className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm aria-selected:bg-secondary-container aria-selected:text-on-secondary-container"
          onMouseDown={event => event.preventDefault()} onMouseEnter={() => setActive(i)} onClick={() => choose(bot.id)}>
          <Avatar id={bot.id} name={bot.name} avatar={bot.avatar} primary={bot.primary} kind="bot" size="sm" />
          <span className="font-medium">{bot.name}</span> <span className="text-xs text-muted-foreground">@{bot.id}</span>
        </li>)}
      </ul>
    </div>}
    tray={selection.files.length > 0 && <ul aria-label="待发送附件" className="flex items-center gap-2 overflow-x-auto px-3 pt-3">
      {selection.files.map((file, index) => {
        const props = { file, disabled: sending || disabled, onRemove: () => { selection.remove(index); setError(''); } };
        return isChannelImage(file.type) ? <PendingImage key={`${index}-${file.name}`} {...props} /> : <PendingFile key={`${index}-${file.name}`} {...props} />;
      })}
    </ul>}
    picker={<ComposerPicker label="附件" title="添加附件" accept={channelFileAccept} disabled={disabled || sending}
      onChange={files => { selection.add(files); setError(''); }} />}
    status={uploading ? <span role="status" className="ml-1 text-xs text-muted-foreground">正在上传附件…</span> : undefined} />;
}
