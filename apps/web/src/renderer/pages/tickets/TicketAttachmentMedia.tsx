import { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Play } from 'lucide-react';
import { cn } from 'cn';
import type { TicketAttachment } from '@wrenyard/protocol/common';
import { ticketPreviewUrl } from '../../../ticket-evidence';
import type { WorkspaceResult } from '../../../workspace-bridge';
import { openLightbox, useLightboxItem } from '../../components/lightbox-store';
import { LocalMediaLink } from '../../components/local-media-link';
import { ShareMediaButton } from '../../components/share-media-button';
import { ChannelMarkdown } from '../channels/ChannelMarkdown';
import { claimVideoSlot, releaseVideoSlot, useVideoSlot } from '../../lib/active-video-slot';
import { useShellLayout } from '../../lib/layout';
import { pushSidePanel } from '../../lib/side-panel';
import { isCrossOriginMedia, needsClickToStream } from '../../lib/use-evidence-source';
import { mergeRefs, useInViewport } from '../../lib/use-in-viewport';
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
  const lazyVideoThumb = Boolean(video && thumbnail);
  const initialManualStart = Boolean(video && !thumbnail && needsClickToStream(source));
  const { ref: viewportRef, visible } = useInViewport<HTMLElement>({ disabled: lazyVideoThumb || !isCrossOriginMedia(source) });
  const slotId = useId();
  const hasSlot = useVideoSlot(slotId);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const shouldStream = Boolean(video && !thumbnail && (!initialManualStart || hasSlot));
  useEffect(() => {
    if (!visible && hasSlot) releaseVideoSlot(slotId);
  }, [visible, hasSlot, slotId]);
  useEffect(() => {
    if (!hasSlot && videoRef.current && !videoRef.current.paused) videoRef.current.pause();
  }, [hasSlot]);
  useEffect(() => () => releaseVideoSlot(slotId), [slotId]);
  const { src, crossOrigin, originalPath, localUrl, loading, error, requiresClick, onLoad, onError } = usePreviewMedia(
    lazyVideoThumb || (video && !shouldStream) ? undefined : source,
    video ? undefined : thumbnail ? 320 : 1080,
    video ? { stream: true, enabled: visible && shouldStream, userInitiated: hasSlot } : { enabled: visible },
  );
  const compact = useShellLayout() === 'compact';
  const manualVideoStart = initialManualStart || requiresClick;
  const waitingForPlay = Boolean(video && !thumbnail && manualVideoStart && !hasSlot);
  const ref = useLightboxItem(
    lazyVideoThumb
      ? { src: source, originalPath: source, name: label, mediaType: 'video' }
      : (src && !video && !error ? { src, originalPath, localUrl, name: label } : undefined),
  );
  const headerActions = fileActions && !thumbnail && (waitingForPlay || !error)
    ? createPortal(
        <span className="inline-flex items-center">
          {localUrl && !loading && <LocalMediaLink href={localUrl} />}
          <ShareMediaButton
            key={source}
            src={source}
            name={label}
            mediaType={video ? 'video' : 'image'}
            credentials={crossOrigin === 'use-credentials' ? 'include' : undefined}
            className={cn(
              'text-muted-foreground hover:text-foreground',
              compact && 'size-11 [&_svg]:size-5',
            )}
          />
        </span>,
        fileActions,
      )
    : null;
  if (lazyVideoThumb) {
    return <button type="button" ref={ref} data-video-thumbnail="" aria-label={`播放视频 · ${label}`} onClick={event => openLightbox(event.currentTarget)}
      className="relative inline-grid h-16 w-24 cursor-pointer place-items-center overflow-hidden rounded-lg bg-surface-container text-muted-foreground align-middle transition-colors hover:bg-surface-container-high">
      <span className="grid size-7 place-items-center rounded-full bg-background/85 text-foreground shadow-xs">
        <Play className="size-3.5 translate-x-px fill-current" aria-hidden="true" />
      </span>
    </button>;
  }
  if (waitingForPlay) {
    return <>
      {headerActions}
      <button type="button" ref={viewportRef as (node: HTMLButtonElement | null) => void} data-video-poster="" aria-label={`播放视频 · ${label}`}
        onClick={() => claimVideoSlot(slotId)}
        className="flex h-36 w-64 max-w-full cursor-pointer flex-col items-center justify-center gap-2 rounded-lg bg-surface-container text-foreground transition-colors hover:bg-surface-container-high">
        <span className="grid size-10 place-items-center rounded-full bg-background/90 text-foreground shadow-xs">
          <Play className="size-4 translate-x-0.5 fill-current" aria-hidden="true" />
        </span>
        <span className="text-xs text-muted-foreground">点击播放视频</span>
      </button>
    </>;
  }
  if (error) return <span className="text-xs text-muted-foreground" role="status">{error}</span>;
  const placeholder = loading && <MediaLoading label={thumbnail ? undefined : '正在加载预览…'}
    className={cn('max-w-full rounded-lg', thumbnail ? 'h-16 w-24' : 'h-32 w-56')} />;
  if (!src) return <>{headerActions}<span ref={viewportRef as (node: HTMLSpanElement | null) => void} className="inline-block max-w-full align-middle">{placeholder}</span></>;
  return <>
    {headerActions}
    {video ? <span ref={viewportRef as (node: HTMLSpanElement | null) => void} className="relative inline-block max-w-full">{placeholder}
      <video ref={videoRef} controls playsInline autoPlay={manualVideoStart} preload="metadata" src={src} crossOrigin={crossOrigin} aria-label={label}
        onPlay={() => claimVideoSlot(slotId)}
        className={loading ? 'absolute inset-0 size-full opacity-0' : 'max-h-64 max-w-full rounded-lg'} onLoadedMetadata={onLoad} onError={onError} />
    </span> : <button type="button" ref={mergeRefs(viewportRef as (node: HTMLButtonElement | null) => void, ref)} aria-label={`放大图片 · ${label}`} onClick={event => openLightbox(event.currentTarget)}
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
