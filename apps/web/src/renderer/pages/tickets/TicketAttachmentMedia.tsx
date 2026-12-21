import { createPortal } from 'react-dom';
import { cn } from 'cn';
import type { TicketAttachment } from '@wrenyard/protocol/common';
import { ticketPreviewUrl } from '../../../ticket-evidence';
import type { WorkspaceResult } from '../../../workspace-bridge';
import { openLightbox, useLightboxItem } from '../../components/lightbox-store';
import { LocalMediaLink } from '../../components/local-media-link';
import { ChannelMarkdown } from '../channels/ChannelMarkdown';
import { pushSidePanel } from '../../lib/side-panel';
import { apiFetch } from '../../lib/web-transport';
import { MediaLoading, usePreviewMedia } from './MediaLoading';

export async function downloadTicketFile(path: string, name: string) {
  const response = await apiFetch(path);
  if (!response.ok) throw new Error(`下载附件失败（HTTP ${response.status}）`);
  // Never give a downloaded document an executable blob URL on the app origin.
  const blob = await response.blob();
  const url = URL.createObjectURL(blob.type.startsWith('text/html') ? blob.slice(0, blob.size, 'application/octet-stream') : blob);
  const link = document.createElement('a');
  link.href = url; link.download = name; document.body.append(link);
  try { link.click(); } finally { link.remove(); URL.revokeObjectURL(url); }
}

export function InlineTicketMedia({ source, label, video, thumbnail, fileActions }: {
  source: string; label: string; video?: boolean; thumbnail?: boolean; fileActions?: HTMLElement | null;
}) {
  const { src, originalPath, localUrl, loading, error, onLoad, onError } = usePreviewMedia(source, video ? undefined : thumbnail ? 320 : 1080);
  const ref = useLightboxItem(src && !video && !error ? { src, originalPath, localUrl, name: label } : undefined);
  if (error) return <span className="text-xs text-muted-foreground" role="status">{error}</span>;
  const placeholder = loading && <MediaLoading label={thumbnail ? undefined : '正在加载预览…'}
    className={cn('max-w-full rounded-lg', thumbnail ? 'h-16 w-24' : 'h-32 w-56')} />;
  if (!src) return placeholder;
  return <>
    {fileActions && localUrl && !loading && createPortal(<LocalMediaLink href={localUrl} />, fileActions)}
    {video ? <span className="relative inline-block max-w-full">{placeholder}
      <video controls playsInline preload="metadata" src={src} aria-label={label}
        className={loading ? 'absolute inset-0 size-full opacity-0' : 'max-h-64 max-w-full rounded-lg'} onLoadedMetadata={onLoad} onError={onError} />
    </span> : <button type="button" ref={ref} aria-label={`放大图片 · ${label}`} onClick={event => openLightbox(event.currentTarget)}
        className="relative inline-block max-w-full cursor-zoom-in overflow-hidden rounded-lg align-middle transition-opacity hover:opacity-90">
        {placeholder}
        <img src={src} alt={label} loading="lazy" onLoad={onLoad} onError={onError}
          className={loading ? 'absolute inset-0 size-full opacity-0' : cn('block bg-surface-container', thumbnail ? 'h-16 w-24 object-cover' : 'max-h-64 max-w-full object-contain')} />
      </button>}
  </>;
}

export function TicketDescription({ ticket }: {
  ticket: Pick<WorkspaceResult<'ticket.get'>, 'key' | 'description' | 'attachments'>;
}) {
  const { description, attachments = [], key } = ticket;
  const preview = (item: TicketAttachment, label: string) =>
    <InlineTicketMedia key={item.id} source={ticketPreviewUrl(key, item)} label={label} />;
  if (!description) return null;
  const body = description && <ChannelMarkdown className="min-w-0 text-foreground/90" attachmentImage={(id, alt) => {
    const item = attachments.find(image => image.id === id);
    return item && item.mime !== 'text/html' ? preview(item, alt || item.name) : undefined;
  }}>{description}</ChannelMarkdown>;
  return <div data-lightbox-root="" className="space-y-2.5">{body}</div>;
}

/** Uploaded images of a thread message; delivered evidence rides on its evidence card instead. */
export function TicketMessageMedia({ message, ticketKey, generation, attachments }: {
  message: WorkspaceResult<'ticket.chat.list'>['messages'][number]; ticketKey: string; generation: number; attachments: TicketAttachment[];
}) {
  if (!message.attachments?.length) return null;
  return <div className="mt-2 flex flex-wrap items-start gap-2">
    {message.attachments.map(ref => {
      const file = attachments.find(item => item.id === ref);
      if (file?.mime === 'text/html') return <button key={ref} type="button" className="text-xs text-primary hover:underline"
        onClick={() => pushSidePanel({ view: 'ticket-file', generation, ticketKey, fileId: ref, name: file.name })}>{file.name}</button>;
      return file ? <InlineTicketMedia key={ref} source={ticketPreviewUrl(ticketKey, file)} label={file.name} />
        : <span key={ref} className="text-xs text-muted-foreground">图片无法读取</span>;
    })}
  </div>;
}
