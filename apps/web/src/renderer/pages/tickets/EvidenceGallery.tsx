import { cn } from 'cn';
import { Maximize2, Play } from 'lucide-react';
import { useCallback, useEffect, useId, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { EvidenceCardPayload } from '@wrenyard/protocol/channel';
import { isReviewMedia } from '@wrenyard/protocol/common';
import type { TicketFile } from '@wrenyard/protocol/workspace';
import { openLightbox, useLightboxItem } from '../../components/lightbox-store';
import { ShareMediaButton } from '../../components/share-media-button';
import { cardSurfaces } from '../../lib/card-surfaces';
import { useShellLayout } from '../../lib/layout';
import { canShareMedia } from '../../lib/share-media';
import { ticketPreviewUrl, webEvidenceUrl, type EvidenceTicket, type TicketArtifact } from '../../../ticket-evidence';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { DEVICE_OFFLINE_NOTICE, isNodeOffline } from '../../lib/offline-owner';
import { claimVideoSlot, releaseVideoSlot, useVideoSlot } from '../../lib/active-video-slot';
import { mediaRouteOffline } from '../../lib/use-evidence-source';
import { useInViewport } from '../../lib/use-in-viewport';
import { useTicketOffline } from '../../lib/queries';
import { ticketEvidenceQuery } from '../../lib/ticket-queries';
import {
  adaptiveDetailMediaLayout,
  classifyGalleryLayout,
  galleryGridClassName,
  MediaLoading,
  usePreviewMedia,
  type GalleryLayoutMode,
} from './MediaLoading';
import { OfflineOwnerNotice } from './OfflineOwnerNotice';

export type GalleryItem = {
  id?: string;
  src?: string;
  sha256?: string;
  label: string;
  mediaType: 'image' | 'video';
  width?: number;
  height?: number;
  capturedAt?: string;
  expired?: boolean;
};

export function evidenceIdentity(item: GalleryItem) {
  return item.sha256 ?? item.src;
}

type GalleryTicket = { key: string; meta?: EvidenceTicket['meta'] };

/** The attachment list includes evidence verified on the owning device before delivery. */
export function useTicketArtifacts(api: WorkspaceBridge['ticket'] | undefined, generation: number, ticket?: GalleryTicket, enabled = true) {
  const meta = ticket?.meta;
  const delivered = meta?.acceptance_evidence ?? [];
  // Details need all attachments. Cards with a known summary only need a lookup for evidence held on the device.
  const needsList = !!ticket && ('files' in ticket || meta === undefined || (!delivered.length && !!meta?.todo_id && !!meta.candidate_commit));
  const record = useQuery(ticketEvidenceQuery(api, generation, ticket?.key ?? '', enabled && needsList));
  return { artifacts: record.data?.artifacts ?? delivered, files: record.data?.attachments, loading: record.isLoading };
}

export function galleryItem(key: string, artifact: TicketArtifact & { captured_at?: string }): GalleryItem {
  const label = artifact.uri.split('/').at(-1) || key;
  // CLI captures include their creation epoch in the archive filename.
  const epoch = /^acceptance-(\d{13})\.png$/.exec(label)?.[1];
  // Historical evidence can reference an artifact recorded under another ticket.
  const owner = /^state:\/\/evidence\/([A-Z][A-Z0-9]+-\d+)\//.exec(artifact.uri)?.[1] ?? key;
  return {
    src: ticketPreviewUrl(owner, artifact),
    sha256: artifact.sha256,
    label,
    mediaType: artifact.kind === 'video' ? 'video' : 'image',
    width: artifact.width,
    height: artifact.height,
    capturedAt: artifact.captured_at?.trim() || (epoch ? new Date(Number(epoch)).toISOString() : undefined),
  };
}

export function ticketFileGalleryItem(key: string, file: TicketFile): GalleryItem {
  const owner = /^state:\/\/evidence\/([A-Z][A-Z0-9]+-\d+)\//.exec(file.uri)?.[1] ?? key;
  const epoch = /^acceptance-(\d{13})\.png$/.exec(file.name)?.[1];
  return {
    id: file.id,
    src: !file.expired && file.sha256 ? ticketPreviewUrl(owner, { sha256: file.sha256 }) : undefined,
    sha256: file.sha256,
    label: file.name,
    mediaType: file.mime.startsWith('video/') ? 'video' : 'image',
    width: file.width,
    height: file.height,
    capturedAt: file.added_at?.trim() || (epoch ? new Date(Number(epoch)).toISOString() : undefined),
    expired: file.expired,
  };
}

function galleryItemKey(item: GalleryItem, index: number) {
  return item.id ?? `${index}-${item.sha256 ?? item.src ?? item.label}`;
}

function GalleryThumbFigure({ item, strip, inset, thumbnails, overflow = 0 }: {
  item: GalleryItem; strip: boolean; inset: boolean; thumbnails: boolean; overflow?: number;
}) {
  const isVideo = item.mediaType === 'video';
  const { ref: viewportRef, visible } = useInViewport<HTMLElement>({ disabled: isVideo });
  const { src, originalPath, localUrl, loading, error, onLoad, onError } = usePreviewMedia(
    isVideo ? undefined : item.src,
    320,
    isVideo ? undefined : { enabled: visible },
  );
  const register = useLightboxItem(
    isVideo
      ? (item.src ? { src: item.src, originalPath: item.src, name: item.label, mediaType: 'video' } : undefined)
      : (src && !error ? { src, originalPath, localUrl, name: item.label } : undefined),
  );
  const placeholder = !isVideo && loading && <MediaLoading className={thumbnails ? 'h-12' : 'aspect-video w-full'} />;
  const className = loading ? 'absolute inset-0 size-full opacity-0'
    : thumbnails ? 'h-12 w-full object-cover'
    : 'aspect-video w-full bg-surface-container-low object-contain';
  const surface = inset ? 'inset' : 'card';
  const thumbError = isVideo ? (!item.src ? '无法加载预览' : undefined) : error;
  return <figure ref={viewportRef} data-surface={surface} className={cn('min-w-0 overflow-hidden', cardSurfaces[surface], strip && 'w-44 shrink-0', thumbnails && (strip ? 'w-16' : 'w-full'))}>
    {thumbError ? <p role="status" className="px-3 py-6 text-center text-xs text-muted-foreground">{thumbError}</p> : isVideo
      ? <button ref={register} type="button" data-video-thumbnail="" className={cn('relative flex w-full cursor-pointer flex-col items-center justify-center gap-1 bg-surface-container-low text-muted-foreground transition-colors hover:bg-surface-container', thumbnails ? 'h-12' : 'aspect-video px-2')} aria-label={`播放视频 · ${item.label}`}
        onClick={event => openLightbox(event.currentTarget)}>
        <span className={cn('grid place-items-center rounded-full bg-background/85 text-foreground shadow-xs', thumbnails ? 'size-6' : 'size-9')}>
          <Play className={cn('translate-x-px fill-current', thumbnails ? 'size-3' : 'size-4')} aria-hidden="true" />
        </span>
        {!thumbnails && <span className="max-w-full truncate text-[11px]">{item.label}</span>}
        {overflow > 0 && <span className="pointer-events-none absolute inset-0 grid place-items-center bg-foreground/55 text-xs font-semibold text-background">+{overflow}</span>}
      </button>
      : !src ? placeholder
      : <button ref={register} type="button" className="relative block w-full cursor-zoom-in bg-surface-container-low transition-opacity hover:opacity-90" aria-label={`放大图片 · ${item.label}`}
        onClick={event => openLightbox(event.currentTarget)}>{placeholder}<img src={src} className={className} alt={item.label} onLoad={onLoad} onError={onError} />{overflow > 0 && <span className="pointer-events-none absolute inset-0 grid place-items-center bg-foreground/55 text-xs font-semibold text-background">+{overflow}</span>}</button>}
  </figure>;
}

function GalleryMediaCard({ item, itemKey, mode, inset, onMeasure }: {
  item: GalleryItem;
  itemKey: string;
  mode: GalleryLayoutMode;
  inset: boolean;
  onMeasure?: (key: string, dimensions: readonly [number, number]) => void;
}) {
  const source = item.expired ? undefined : item.src;
  const isVideo = item.mediaType === 'video';
  const { ref: viewportRef, visible } = useInViewport<HTMLElement>();
  const slotId = useId();
  const hasSlot = useVideoSlot(slotId);
  const playing = isVideo && !!source && hasSlot && visible;
  useEffect(() => {
    if (!visible && hasSlot) releaseVideoSlot(slotId);
  }, [visible, hasSlot, slotId]);
  useEffect(() => () => releaseVideoSlot(slotId), [slotId]);
  const { src, crossOrigin, originalPath, localUrl, loading, error, dimensions, onLoad, onError } = usePreviewMedia(
    isVideo ? (playing ? source : undefined) : source,
    isVideo ? undefined : 1080,
    isVideo ? { stream: true, enabled: playing, userInitiated: hasSlot } : { enabled: visible },
  );
  useEffect(() => {
    if (dimensions && dimensions[0] > 0 && dimensions[1] > 0) onMeasure?.(itemKey, dimensions);
  }, [itemKey, dimensions, onMeasure]);
  const videoOffline = isVideo && !playing && mediaRouteOffline(source);
  const videoUnavailable = isVideo && !playing && !item.expired && !source;
  const cardError = item.expired
    ? '已过期'
    : videoOffline
      ? DEVICE_OFFLINE_NOTICE
      : videoUnavailable
        ? '无法加载预览'
        : (!isVideo || playing)
          ? error
          : undefined;
  const register = useLightboxItem(
    isVideo
      ? (!item.expired && !videoOffline && source
        ? { src: playing && src ? src : source, originalPath: source, localUrl, name: item.label, mediaType: 'video' }
        : undefined)
      : (src && !error && !item.expired
        ? { src, originalPath, localUrl, name: item.label, mediaType: 'image' }
        : undefined),
  );
  const [width, height] = !originalPath && dimensions ? dimensions : [item.width, item.height];
  const compact = useShellLayout() === 'compact';
  const layout = adaptiveDetailMediaLayout({
    width: item.width,
    height: item.height,
    dimensions,
    compact,
    mediaType: item.mediaType,
    mode,
  });
  const placeholder = loading && (
    <MediaLoading label="正在加载预览…" style={layout.placeholderStyle} className={layout.placeholderClassName} />
  );
  const mediaClassName = loading
    ? 'pointer-events-none absolute inset-0 size-full opacity-0'
    : layout.mediaClassName;
  const stagePadding = compact ? 'p-1.5' : 'p-2';
  const surface = inset ? 'inset' : 'card';
  const capturedAt = item.capturedAt?.trim() || undefined;
  const resolution = width != null && width > 0 && height != null && height > 0 ? `${width} × ${height}` : undefined;
  const captionTitle = [item.label, resolution, capturedAt && `采集时间 ${capturedAt}`].filter(Boolean).join(' · ');
  const canShareVideo = Boolean(isVideo && source && !cardError && canShareMedia('video'));

  return <figure
    ref={viewportRef}
    data-surface={surface}
    data-evidence-card=""
    className={cn('group/evidence-card flex min-w-0 flex-col overflow-hidden', cardSurfaces[surface], layout.cardClassName)}
  >
    {cardError
      ? <div role="status" className="grid min-h-36 flex-1 place-items-center bg-surface-container-low px-3 py-6 text-center text-xs text-muted-foreground">{cardError}</div>
      : isVideo
        ? <div className={cn('relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-surface-container-low', stagePadding)}>
            {playing
              ? <>
                  {placeholder}
                  {src && <video src={src} crossOrigin={crossOrigin} style={layout.mediaStyle} className={mediaClassName} controls autoPlay playsInline muted={compact} preload="metadata" aria-label={item.label} onLoadedMetadata={onLoad} onError={onError} />}
                </>
              : <button
                  type="button"
                  data-video-poster=""
                  aria-label={`播放视频 · ${item.label}`}
                  style={layout.placeholderStyle}
                  className={cn(
                    'flex cursor-pointer flex-col items-center justify-center gap-2 rounded-[3px] bg-surface-container/60 text-foreground transition-colors hover:bg-surface-container focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary',
                    layout.placeholderClassName,
                  )}
                  onClick={() => claimVideoSlot(slotId)}
                >
                  <span className="grid size-11 place-items-center rounded-full bg-background/90 text-foreground shadow-sm">
                    <Play className="size-5 translate-x-0.5 fill-current" aria-hidden="true" />
                  </span>
                  <span className="text-xs text-muted-foreground">点击播放视频</span>
                </button>}
            {source && (!playing || (src && !loading)) && <button ref={register} type="button" aria-label={`放大视频 · ${item.label}`} title="全屏播放"
              className={cn(
                'absolute top-2 right-2 grid place-items-center rounded-md bg-background/85 text-foreground transition-opacity hover:bg-background focus-visible:opacity-100',
                compact
                  ? 'size-9 opacity-100'
                  : 'size-7 opacity-100 [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover/evidence-card:opacity-100',
              )}
              onClick={event => openLightbox(event.currentTarget)}>
              <Maximize2 className="size-3.5" aria-hidden="true" />
            </button>}
          </div>
        : <button
            ref={register}
            type="button"
            disabled={!src}
            aria-label={`放大图片 · ${item.label}`}
            className={cn(
              'relative flex min-h-0 flex-1 w-full cursor-zoom-in items-center justify-center overflow-hidden bg-surface-container-low transition-colors hover:bg-surface-container/60 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary',
              stagePadding,
            )}
            onClick={event => openLightbox(event.currentTarget)}
          >
            {placeholder}
            {src && <img src={src} alt={item.label} style={layout.mediaStyle} className={cn(mediaClassName, !loading && 'transition-opacity group-hover/evidence-card:opacity-95')} onLoad={onLoad} onError={onError} />}
          </button>}
    <figcaption
      title={captionTitle}
      className={cn(
        'flex shrink-0 items-center justify-between gap-2 border-t border-border/60 bg-surface-canvas text-[11px] leading-4 text-muted-foreground',
        canShareVideo ? 'py-1 pr-1.5 pl-3' : 'px-3 py-1.5',
      )}
    >
      <span className="min-w-0 flex-1 truncate font-medium text-foreground">{item.label}</span>
      {(resolution || canShareVideo) && (
        <span className="flex shrink-0 items-center gap-1">
          {resolution && <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">{resolution}</span>}
          {canShareVideo && source && (
            <ShareMediaButton
              key={source}
              src={source}
              name={item.label}
              mediaType={item.mediaType}
              subject={item.label}
              credentials={crossOrigin === 'use-credentials' ? 'include' : undefined}
              size={compact ? 'icon-sm' : 'icon-xs'}
              className={cn('text-muted-foreground hover:text-foreground', compact && 'size-8')}
            />
          )}
        </span>
      )}
    </figcaption>
  </figure>;
}

/** Shared adaptive multi-column evidence gallery used by both delivery evidence and AC detail views. */
export function EvidenceMediaGrid({ items, inset = false, ariaLabel }: {
  items: GalleryItem[]; inset?: boolean; ariaLabel?: string;
}) {
  const compact = useShellLayout() === 'compact';
  const [measured, setMeasured] = useState<Record<string, readonly [number, number]>>({});
  const handleMeasure = useCallback((key: string, dimensions: readonly [number, number]) => {
    setMeasured(prev => {
      const current = prev[key];
      if (current && current[0] === dimensions[0] && current[1] === dimensions[1]) return prev;
      return { ...prev, [key]: dimensions };
    });
  }, []);

  if (!items.length) return <p>暂无证据附件</p>;

  const layoutInputs = items.map((item, index) => {
    const dims = measured[galleryItemKey(item, index)];
    return {
      width: item.width && item.width > 0 ? item.width : dims?.[0],
      height: item.height && item.height > 0 ? item.height : dims?.[1],
    };
  });
  const mode = classifyGalleryLayout(layoutInputs);
  const gridClass = galleryGridClassName({ mode, count: items.length, compact });

  return <div className="@container">
    <div data-evidence-gallery-grid={mode} data-lightbox-root="" aria-label={ariaLabel} className={gridClass}>
      {items.map((item, index) => {
        const key = galleryItemKey(item, index);
        return <GalleryMediaCard key={key} item={item} itemKey={key} mode={mode} inset={inset} onMeasure={handleMeasure} />;
      })}
    </div>
  </div>;
}

export function EvidenceGallery({ items, strip = false, inset = false, thumbnails = false, thumbnailGrid = false, ariaLabel }: {
  items: GalleryItem[]; strip?: boolean; inset?: boolean; thumbnails?: boolean; thumbnailGrid?: boolean; ariaLabel?: string;
}) {
  if (!items.length) return <p>暂无证据附件</p>;
  if (!strip && !thumbnails && !thumbnailGrid) {
    return <EvidenceMediaGrid items={items} inset={inset} ariaLabel={ariaLabel} />;
  }
  const visible = thumbnailGrid ? items.slice(0, 4) : items;
  const overflow = thumbnailGrid ? Math.max(0, items.length - visible.length) : 0;
  return <div data-lightbox-root="" aria-label={ariaLabel ?? (strip ? '验收证据' : undefined)} className={thumbnailGrid ? 'grid grid-cols-4 gap-1.5' : 'flex gap-2 overflow-x-auto pb-1'}>
    {visible.map((item, index) => (
      <GalleryThumbFigure
        key={galleryItemKey(item, index)}
        item={item}
        strip={strip}
        inset={inset}
        thumbnails={thumbnails || thumbnailGrid}
        overflow={thumbnailGrid && index === visible.length - 1 ? overflow : 0}
      />
    ))}
  </div>;
}

export function TicketDecisionEvidence({ api, generation, ticket }: {
  api?: WorkspaceBridge['ticket']; generation: number; ticket: GalleryTicket;
}) {
  const offline = useTicketOffline(ticket.key);
  const { artifacts } = useTicketArtifacts(api, generation, ticket, !offline);
  const images = artifacts.filter(item => item.kind === 'screenshot' && isReviewMedia(item.uri)).map(item => galleryItem(ticket.key, item));
  return images.length > 0 && <div className="mt-2"><EvidenceGallery items={images} strip inset /></div>;
}

/** One evidence frame the size of a ticket card thumbnail: a screenshot, or a lightweight video badge that never preloads video bytes. */
function EvidenceThumbnail({ item, count }: { item: GalleryItem; count?: number }) {
  const isVideo = item.mediaType === 'video';
  const { ref: viewportRef, visible } = useInViewport<HTMLSpanElement>({ disabled: isVideo });
  const { src, loading, error, onLoad, onError } = usePreviewMedia(
    isVideo ? undefined : item.src,
    320,
    isVideo ? undefined : { enabled: visible },
  );
  const media = cn('block h-12 w-16 object-cover', loading && 'opacity-0');
  const more = count !== undefined && count > 1 ? count - 1 : 0;
  if (isVideo) {
    return <span data-card-thumbnail="" data-media-type="video" aria-label={item.label} title={item.label}
      className="relative mt-0.5 grid h-12 w-16 shrink-0 place-items-center overflow-hidden rounded-lg bg-surface-container text-muted-foreground">
      <span className="grid size-6 place-items-center rounded-full bg-background/85 text-foreground shadow-xs">
        <Play className="size-3 translate-x-px fill-current" aria-hidden="true" />
      </span>
      {more > 0 && <span data-thumbnail-count={count} className="pointer-events-none absolute right-1 bottom-1 rounded-sm bg-foreground/70 px-1 font-mono text-[10px] leading-4 font-medium tabular-nums text-background">+{more}</span>}
    </span>;
  }
  return <span ref={viewportRef} data-card-thumbnail="" title={error} className="relative mt-0.5 block h-12 w-16 shrink-0 overflow-hidden rounded-lg bg-surface-container-low">
    {loading && <MediaLoading className="absolute inset-0" />}
    {error || !src ? undefined : <img src={src} alt="" loading="lazy" decoding="async" className={media} onLoad={onLoad} onError={onError} />}
    {more > 0 && <span data-thumbnail-count={count} className="pointer-events-none absolute right-1 bottom-1 rounded-sm bg-foreground/70 px-1 font-mono text-[10px] leading-4 font-medium tabular-nums text-background">+{more}</span>}
  </span>;
}

/** The latest visual acceptance evidence of a ticket as its card thumbnail; nothing while the ticket has none. */
export function TicketEvidenceThumbnail({ api, generation, ticket }: {
  api?: WorkspaceBridge['ticket']; generation: number; ticket: GalleryTicket;
}) {
  const offline = useTicketOffline(ticket.key);
  const { artifacts } = useTicketArtifacts(api, generation, ticket, !offline);
  const latest = artifacts.filter(item => isReviewMedia(item.uri)).at(-1);
  return latest && <EvidenceThumbnail item={galleryItem(ticket.key, latest)} />;
}

/** A single compact thumbnail badge for an evidence summary card; nothing when no verifiable preview is available. */
export function EvidenceCardThumbnail({ api, generation, card, meta }: {
  api?: WorkspaceBridge['ticket']; generation: number; card: EvidenceCardPayload; meta?: EvidenceTicket['meta'];
}) {
  const offline = useTicketOffline(card.ticketKey);
  const needsEvidence = card.artifacts.some(({ uri }) => /^(state:|ticket-preview:|\/api\/evidence\/)/.test(uri));
  const cached = useQueryClient().getQueryData<WorkspaceResult<'ticket.get'>>(['workspace', generation, 'ticket', card.ticketKey]);
  const delivered = meta?.acceptance_evidence ?? cached?.meta?.acceptance_evidence ?? [];
  const hasAll = delivered.length > 0 && card.artifacts.every(({ uri }) => delivered.some(a => a.uri === uri || ticketPreviewUrl(card.ticketKey, a) === webEvidenceUrl(uri)));
  const detail = useQuery(ticketEvidenceQuery(api, generation, card.ticketKey, needsEvidence && !hasAll && !offline));
  const artifacts = detail.data?.artifacts ?? delivered;
  const items = evidenceCardItems(card, artifacts);
  const preview = items.find(item => item.mediaType === 'image' && item.src) ?? items.find(item => item.src);
  return preview ? <EvidenceThumbnail item={preview} count={card.artifacts.length} /> : null;
}

export function evidenceCardItems(card: EvidenceCardPayload, artifacts: TicketArtifact[], review = false) {
  return card.artifacts.flatMap(({ uri, mediaType }, index): GalleryItem[] => {
    const record = artifacts.find(a => a.uri === uri || ticketPreviewUrl(card.ticketKey, a) === webEvidenceUrl(uri));
    if (record) return !review || isReviewMedia(record.uri) ? [galleryItem(card.ticketKey, record)] : [];
    const inline = mediaType === 'image' ? /^data:image\/(png|jpeg|webp);base64,/i : /^data:video\/(mp4|webm|quicktime);base64,/i;
    const src = inline.test(uri) ? uri : undefined;
    if (review && (!src || /^data:video\/quicktime/i.test(src))) return [];
    return [{ label: `${card.summary || card.ticketKey} · ${index + 1}`, mediaType, src }];
  });
}

export function EvidencePreview({ api, generation, card, strip = false }: { api: WorkspaceBridge; generation: number; card: EvidenceCardPayload; strip?: boolean }) {
  const compact = useShellLayout() === 'compact';
  const cache = useQueryClient();
  const cached = cache.getQueryData<WorkspaceResult<'ticket.get'>>(['workspace', generation, 'ticket', card.ticketKey]);
  const needsEvidence = card.artifacts.some(({ uri }) => /^(state:|ticket-preview:|\/api\/evidence\/)/.test(uri));
  const offline = useTicketOffline(card.ticketKey);
  const detail = useQuery(ticketEvidenceQuery(api.ticket, generation, card.ticketKey, needsEvidence && !offline));
  const artifacts = detail.data?.artifacts ?? cached?.meta?.acceptance_evidence ?? [];
  const items = evidenceCardItems(card, artifacts, strip);
  const pending = detail.isFetching && !artifacts.length;
  if (strip && pending && !items.length) return <MediaLoading className="aspect-video w-44 rounded-lg" />;
  if (strip) return items.length > 0 && <EvidenceGallery items={items} strip inset />;
  const sectionClass = cn('mx-auto w-full max-w-5xl space-y-4 pt-4 pb-6', compact ? 'px-3' : 'px-5');
  if (offline) return <section className={sectionClass}>
    <header><p className="font-mono text-[11px] text-muted-foreground">{card.ticketKey} · 交付证据</p><h3 className="text-base font-semibold">{card.summary}</h3></header>
    <OfflineOwnerNotice owner={offline} />
  </section>;
  return <section className={sectionClass}>
    <header className="flex items-end justify-between gap-3">
      <div className="min-w-0">
        <p className="font-mono text-[11px] text-muted-foreground">{card.ticketKey} · 交付证据</p>
        <h3 className="text-base font-semibold">{card.summary}</h3>
      </div>
      {!pending && items.length > 0 && <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">{items.length}</span>}
    </header>
    {pending ? <MediaLoading className="h-48 rounded-lg" label="正在读取验收证据…" />
      : detail.isError && !artifacts.length ? <p role="alert">{isNodeOffline(detail.error) ? DEVICE_OFFLINE_NOTICE : '读取验收证据失败'}</p>
      : <EvidenceGallery items={items} />}
  </section>;
}
