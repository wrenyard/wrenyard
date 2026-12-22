import { cn } from 'cn';
import { LocalMediaLink } from '../../components/local-media-link';
import { cardSurfaces } from '../../lib/card-surfaces';
import { useShellLayout } from '../../lib/layout';
import { Fragment, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { EvidenceCardPayload } from '@wrenyard/protocol/channel';
import { isReviewMedia } from '@wrenyard/protocol/common';
import { ticketArtifacts, ticketPreviewUrl, webEvidenceUrl, type TicketArtifact } from '../../../ticket-evidence';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { DEVICE_OFFLINE_NOTICE, isNodeOffline } from '../../lib/offline-owner';
import { useTicketOffline } from '../../lib/queries';
import { ticketEvidenceQuery } from '../../lib/ticket-queries';
import { MediaLoading, usePreviewMedia } from './MediaLoading';
import { OfflineOwnerNotice } from './OfflineOwnerNotice';

export type GalleryItem = { src?: string; sha256?: string; label: string; mediaType: 'image' | 'video'; width?: number; height?: number; capturedAt?: string };

export function evidenceIdentity(item: GalleryItem) {
  return item.sha256 ?? item.src;
}

type EvidenceTicket = Pick<WorkspaceResult<'ticket.evidence'>, 'key' | 'meta'>;
type TicketRuntime = WorkspaceBridge['ticket']['runtime'];

/** The evidence of a delivery: what the workspace recorded, or — until then — what the device of the ticket holds. */
export function useTicketArtifacts(readTodo: Parameters<typeof ticketArtifacts>[1] | undefined, generation: number, ticket?: EvidenceTicket, enabled = true) {
  const meta = ticket?.meta;
  const delivered = meta?.acceptance_evidence ?? [];
  const held = useQuery({ queryKey: ['workspace', generation, 'ticket-evidence', ticket?.key, meta?.todo_id, meta?.candidate_commit],
    enabled: enabled && !delivered.length && Boolean(readTodo && meta?.todo_id && meta.candidate_commit),
    queryFn: () => ticketArtifacts(ticket!, readTodo!), refetchInterval: 3000 });
  return { artifacts: delivered.length ? delivered : held.data ?? [], error: held.error, loading: held.isLoading };
}

export function galleryItem(key: string, artifact: TicketArtifact & { captured_at?: string }): GalleryItem {
  const label = artifact.uri.split('/').at(-1) || key;
  // CLI captures include their creation epoch in the archive filename.
  const epoch = /^acceptance-(\d{13})\.png$/.exec(label)?.[1];
  // Historical evidence can reference an artifact recorded under another ticket.
  const owner = /^state:\/\/evidence\/([A-Z][A-Z0-9]+-\d+)\//.exec(artifact.uri)?.[1] ?? key;
  return { src: ticketPreviewUrl(owner, artifact), sha256: artifact.sha256, label, mediaType: artifact.kind === 'video' ? 'video' : 'image',
    width: artifact.width, height: artifact.height,
    capturedAt: artifact.captured_at?.trim() || (epoch ? new Date(Number(epoch)).toISOString() : undefined) };
}

function ExpandedImage({ source, label, zoom }: { source: string; label: string; zoom: boolean }) {
  const { src, loading, error, onLoad, onError } = usePreviewMedia(source);
  if (error) return <p role="status" className="p-6 text-center text-xs text-muted-foreground">{error}</p>;
  return <div className="relative max-h-[80vh] overflow-auto">
    {loading && <MediaLoading className="h-48 w-[min(32rem,80vw)]" label="正在加载预览…" />}
    {src && <img src={src} alt={label} onLoad={onLoad} onError={onError}
      className={loading ? 'absolute inset-0 opacity-0' : zoom ? 'max-w-none' : 'mx-auto max-h-[80vh] max-w-full object-contain'} />}
  </div>;
}

function GalleryFigure({ item, strip, inset, thumbnails, overflow = 0 }: { item: GalleryItem; strip: boolean; inset: boolean; thumbnails: boolean; overflow?: number }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [zoom, setZoom] = useState(false);
  const previewWidth = item.mediaType === 'video' ? undefined : strip || thumbnails ? 320 : 1080;
  const { src, originalPath, localUrl, loading, error, dimensions, onLoad, onError } = usePreviewMedia(item.src, previewWidth);
  const [width, height] = !originalPath && dimensions ? dimensions : [item.width, item.height];
  const compact = useShellLayout() === 'compact';
  const placeholder = loading && <MediaLoading label={strip ? undefined : '正在加载预览…'}
    className={thumbnails ? 'h-12' : strip ? 'aspect-video w-full' : compact ? 'h-48' : 'h-64'} />;
  const className = loading ? 'absolute inset-0 size-full opacity-0'
    : thumbnails ? 'h-12 w-full object-cover'
    : strip ? 'aspect-video w-full bg-surface-container-low object-contain'
    : compact ? 'max-h-48 w-full rounded-lg object-cover'
    : 'mx-auto max-h-80 max-w-full bg-surface-container-low object-contain';
  const surface = inset ? 'inset' : 'card';
  return <figure data-surface={surface} className={cn('min-w-0 overflow-hidden', cardSurfaces[surface], strip && 'w-44 shrink-0', thumbnails && (strip ? 'w-16' : 'w-full'))}>
    {error ? <p role="status" className="px-3 py-6 text-center text-xs text-muted-foreground">{error}</p> : !src ? placeholder : item.mediaType === 'video'
      ? <div className="relative">{placeholder}<video src={src} className={className} controls playsInline muted={compact} preload="metadata" aria-label={item.label} onLoadedMetadata={onLoad} onError={onError} />{overflow > 0 && <span className="pointer-events-none absolute inset-0 grid place-items-center bg-foreground/55 text-xs font-semibold text-background">+{overflow}</span>}</div>
      : <>
        <button type="button" className="relative block w-full cursor-zoom-in bg-surface-container-low transition-opacity hover:opacity-90" aria-label={`放大图片 · ${item.label}`} onClick={() => {
          setExpanded(true);
          dialog.current?.showModal();
        }}>{placeholder}<img src={src} className={className} alt={item.label} onLoad={onLoad} onError={onError} />{overflow > 0 && <span className="pointer-events-none absolute inset-0 grid place-items-center bg-foreground/55 text-xs font-semibold text-background">+{overflow}</span>}</button>
        <dialog ref={dialog} className="m-auto max-h-[95vh] max-w-[95vw] rounded-lg bg-popover p-3 text-popover-foreground backdrop:bg-(--overlay)"
          aria-label={item.label} onClose={() => { setExpanded(false); setZoom(false); }}>
          <div className="mb-2 flex items-center gap-2 text-xs">
            <button type="button" className="mr-auto rounded-lg bg-surface-container-high px-2.5 py-1 hover:bg-surface-container" aria-pressed={zoom} onClick={() => setZoom(!zoom)}>
              {zoom ? '适应窗口' : '原始大小'}</button>
            {expanded && dimensions && localUrl && <LocalMediaLink href={localUrl} />}
            <button type="button" className="rounded-lg bg-surface-container-high px-2.5 py-1 hover:bg-surface-container" onClick={() => dialog.current?.close()}>关闭</button>
          </div>
          {expanded && <ExpandedImage key={src} source={originalPath ?? src} label={item.label} zoom={zoom} />}
        </dialog>
      </>}
    {!strip && !thumbnails && <figcaption className="space-y-0.5 break-all border-t border-border/60 px-3 py-2 text-[11px] text-muted-foreground [&_strong]:block [&_strong]:text-xs [&_strong]:text-foreground"><strong>{item.label}</strong>
      {width != null && width > 0 && height != null && height > 0 && <p>分辨率 · {width} × {height}</p>}
      {item.capturedAt?.trim() && <p>采集时间 · <time dateTime={item.capturedAt}>{item.capturedAt}</time></p>}
    </figcaption>}
  </figure>;
}

export function EvidenceGallery({ items, strip = false, inset = false, thumbnails = false, thumbnailGrid = false, ariaLabel }: {
  items: GalleryItem[]; strip?: boolean; inset?: boolean; thumbnails?: boolean; thumbnailGrid?: boolean; ariaLabel?: string;
}) {
  if (!items.length) return <p>暂无证据附件</p>;
  const visible = thumbnailGrid ? items.slice(0, 4) : items;
  const overflow = thumbnailGrid ? Math.max(0, items.length - visible.length) : 0;
  return <div aria-label={ariaLabel ?? (strip ? '验收证据' : undefined)} className={thumbnailGrid ? 'grid grid-cols-4 gap-1.5' : strip ? 'flex gap-2 overflow-x-auto pb-1' : 'grid gap-3'}>{visible.map((item, index) => <Fragment key={`${index}-${item.src}`}>
    {!strip && !thumbnailGrid && index > 0 && <hr className="mx-auto w-10 border-border/70" />}
    <GalleryFigure item={item} strip={strip} inset={inset} thumbnails={thumbnails || thumbnailGrid} overflow={thumbnailGrid && index === visible.length - 1 ? overflow : 0} />
  </Fragment>)}</div>;
}

export function TicketDecisionEvidence({ runtime, api, generation, ticket }: {
  runtime?: TicketRuntime; api?: WorkspaceBridge['ticket']; generation: number; ticket: { key: string; meta?: EvidenceTicket['meta'] };
}) {
  const offline = useTicketOffline(ticket.key);
  const record = useQuery(ticketEvidenceQuery(api, generation, ticket.key, ticket.meta === undefined));
  const { artifacts } = useTicketArtifacts(runtime && (id => runtime.get({ id })), generation,
    record.data ?? { key: ticket.key, meta: ticket.meta ?? null }, !offline);
  const images = artifacts.filter(item => item.kind === 'screenshot' && isReviewMedia(item.uri)).map(item => galleryItem(ticket.key, item));
  return images.length > 0 && <div className="mt-2"><EvidenceGallery items={images} strip inset /></div>;
}

/** One evidence frame the size of a ticket card thumbnail: a screenshot, or the first frame of a recording. */
function EvidenceThumbnail({ item }: { item: GalleryItem }) {
  const { src, loading, error, onLoad, onError } = usePreviewMedia(item.src, item.mediaType === 'image' ? 320 : undefined);
  const media = cn('block h-12 w-16 object-cover', loading && 'opacity-0');
  return <span data-card-thumbnail="" title={error} className="relative mt-0.5 block h-12 w-16 shrink-0 overflow-hidden rounded-lg bg-surface-container-low">
    {loading && <MediaLoading className="absolute inset-0" />}
    {error || !src ? undefined : item.mediaType === 'video'
      ? <video src={src} muted playsInline preload="metadata" aria-label={item.label} className={media} onLoadedMetadata={onLoad} onError={onError} />
      : <img src={src} alt="" loading="lazy" decoding="async" className={media} onLoad={onLoad} onError={onError} />}
  </span>;
}

/** The latest visual acceptance evidence of a ticket as its card thumbnail; nothing while the ticket has none. */
export function TicketEvidenceThumbnail({ runtime, api, generation, ticket }: {
  runtime?: TicketRuntime; api?: WorkspaceBridge['ticket']; generation: number; ticket: { key: string; meta?: EvidenceTicket['meta'] };
}) {
  const offline = useTicketOffline(ticket.key);
  const record = useQuery(ticketEvidenceQuery(api, generation, ticket.key, ticket.meta === undefined));
  const { artifacts } = useTicketArtifacts(runtime && (id => runtime.get({ id })), generation,
    record.data ?? { key: ticket.key, meta: ticket.meta ?? null }, !offline);
  const latest = artifacts.filter(item => isReviewMedia(item.uri)).at(-1);
  return latest && <EvidenceThumbnail item={galleryItem(ticket.key, latest)} />;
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
  const cache = useQueryClient();
  const cached = cache.getQueryData<WorkspaceResult<'ticket.get'>>(['workspace', generation, 'ticket', card.ticketKey]);
  const needsEvidence = card.artifacts.some(({ uri }) => /^(state:|ticket-preview:|\/api\/evidence\/)/.test(uri));
  const detail = useQuery({ ...ticketEvidenceQuery(api.ticket, generation, card.ticketKey, needsEvidence),
    initialData: cached && { key: cached.key, type: cached.type, env: cached.env, meta: cached.meta } });
  const offline = useTicketOffline(card.ticketKey);
  const { artifacts, loading, error } = useTicketArtifacts(id => api.ticket.runtime.get({ id }), generation, detail.data, !offline);
  const items = evidenceCardItems(card, artifacts, strip);
  const pending = detail.isLoading || loading || (detail.isFetching && needsEvidence && !artifacts.length);
  if (strip && pending && !items.length) return <MediaLoading className="aspect-video w-44 rounded-lg" />;
  if (strip) return items.length > 0 && <EvidenceGallery items={items} strip inset />;
  if (offline) return <section className="space-y-4 px-5 pt-4 pb-6">
    <header><p className="font-mono text-[11px] text-muted-foreground">{card.ticketKey} · 交付证据</p><h3 className="text-base font-semibold">{card.summary}</h3></header>
    <OfflineOwnerNotice owner={offline} />
  </section>;
  return <section className="space-y-4 px-5 pt-4 pb-6">
    <header><p className="font-mono text-[11px] text-muted-foreground">{card.ticketKey} · 交付证据</p><h3 className="text-base font-semibold">{card.summary}</h3></header>
    {pending ? <MediaLoading className="h-48 rounded-lg" label="正在读取验收证据…" />
      : (detail.isError || error) && !artifacts.length ? <p role="alert">{isNodeOffline(error ?? detail.error) ? DEVICE_OFFLINE_NOTICE : '读取验收证据失败'}</p>
      : <EvidenceGallery items={items} />}
  </section>;
}
