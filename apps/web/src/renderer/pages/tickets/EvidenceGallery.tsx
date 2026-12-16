import { cn } from 'cn';
import { cardSurfaces } from '../../lib/card-surfaces';
import { useShellLayout } from '../../lib/layout';
import { useVerifiedMedia } from '../../lib/use-evidence-source';
import { Fragment, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { EvidenceCardPayload } from '@wrenyard/protocol/channel';
import { isReviewMedia } from '@wrenyard/protocol/common';
import { ticketArtifacts, ticketPreviewUrl, webEvidenceUrl, type TicketArtifact } from '../../../ticket-evidence';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { DEVICE_OFFLINE_NOTICE, isNodeOffline } from '../../lib/offline-owner';
import { useTicketOffline } from '../../lib/queries';
import { ticketEvidenceQuery } from '../../lib/ticket-queries';
import { OfflineOwnerNotice } from './OfflineOwnerNotice';

type GalleryItem = { src?: string; sha256?: string; label: string; mediaType: 'image' | 'video'; width?: number; height?: number; capturedAt?: string };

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

function GalleryFigure({ item, strip, inset, thumbnails }: { item: GalleryItem; strip: boolean; inset: boolean; thumbnails: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [zoom, setZoom] = useState(false);
  const [failed, setFailed] = useState(false);
  const [dimensions, setDimensions] = useState<[number, number]>();
  const [width, height] = dimensions ?? [item.width, item.height];
  const { src, failed: notLoaded, offline } = useVerifiedMedia(item.src);
  const compact = useShellLayout() === 'compact';
  const media = { src, className: thumbnails ? 'h-12 w-full object-cover' : strip ? 'aspect-video w-full bg-surface-container-low object-contain' : compact ? 'max-h-48 w-full rounded-lg object-cover' : 'mx-auto max-h-80 max-w-full bg-surface-container-low object-contain', onError: () => setFailed(true) };
  const surface = inset ? 'inset' : 'card';
  return <figure data-surface={surface} className={cn('min-w-0 overflow-hidden', cardSurfaces[surface], strip && 'w-44 shrink-0', thumbnails && 'w-16')}>
    {!src || failed || notLoaded ? <p role="status" className="px-3 py-6 text-center text-xs text-muted-foreground">{offline ? DEVICE_OFFLINE_NOTICE : '无法加载预览'}</p> : item.mediaType === 'video'
      ? <video {...media} controls playsInline muted={compact} preload="metadata" aria-label={item.label} onLoadedMetadata={({ currentTarget }) =>
        setDimensions([currentTarget.videoWidth, currentTarget.videoHeight])} />
      : <>
        <button type="button" className="block w-full cursor-zoom-in bg-surface-container-low transition-opacity hover:opacity-90" aria-label={`放大截图 · ${item.label}`} onClick={() => {
          setExpanded(true);
          dialog.current?.showModal();
        }}><img {...media} alt={item.label} onLoad={({ currentTarget }) => setDimensions([currentTarget.naturalWidth, currentTarget.naturalHeight])} /></button>
        <dialog ref={dialog} className="m-auto max-h-[95vh] max-w-[95vw] rounded-lg bg-popover p-3 text-popover-foreground backdrop:bg-(--overlay)"
          aria-label={item.label} onClose={() => { setExpanded(false); setZoom(false); }}>
          <div className="mb-2 flex items-center justify-between gap-4 text-xs"><button type="button" className="rounded-lg bg-surface-container-high px-2.5 py-1 hover:bg-surface-container" aria-pressed={zoom} onClick={() => setZoom(!zoom)}>
            {zoom ? '适应窗口' : '原始大小'}</button><button type="button" className="rounded-lg bg-surface-container-high px-2.5 py-1 hover:bg-surface-container" onClick={() => dialog.current?.close()}>关闭</button></div>
          {expanded && <div className="max-h-[80vh] overflow-auto"><img src={src} alt={item.label}
            className={zoom ? 'max-w-none' : 'mx-auto max-h-[80vh] max-w-full object-contain'} /></div>}
        </dialog>
      </>}
    {!strip && <figcaption className="space-y-0.5 break-all border-t border-border/60 px-3 py-2 text-[11px] text-muted-foreground [&_strong]:block [&_strong]:text-xs [&_strong]:text-foreground"><strong>{item.label}</strong>
      {width != null && width > 0 && height != null && height > 0 && <p>分辨率 · {width} × {height}</p>}
      {item.capturedAt?.trim() && <p>采集时间 · <time dateTime={item.capturedAt}>{item.capturedAt}</time></p>}
    </figcaption>}
  </figure>;
}

export function EvidenceGallery({ items, strip = false, inset = false, thumbnails = false }: { items: GalleryItem[]; strip?: boolean; inset?: boolean; thumbnails?: boolean }) {
  if (!items.length) return <p>暂无证据附件</p>;
  return <div aria-label={strip ? '验收证据' : undefined} className={strip ? 'flex gap-2 overflow-x-auto pb-1' : 'grid gap-3'}>{items.map((item, index) => <Fragment key={`${index}-${item.src}`}>
    {!strip && index > 0 && <hr className="mx-auto w-10 border-border/70" />}
    <GalleryFigure item={item} strip={strip} inset={inset} thumbnails={thumbnails} />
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
  const { src } = useVerifiedMedia(item.src);
  const media = 'block h-12 w-16 object-cover';
  return <span data-card-thumbnail="" className="mt-0.5 block h-12 w-16 shrink-0 overflow-hidden rounded-lg bg-surface-container-low">
    {!src ? undefined : item.mediaType === 'video'
      ? <video src={src} muted playsInline preload="metadata" aria-label={item.label} className={media} />
      : <img src={src} alt="" loading="lazy" decoding="async" className={media} />}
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
  if (strip) return items.length > 0 && <EvidenceGallery items={items} strip inset />;
  if (offline) return <section className="space-y-4 px-5 pt-4 pb-6">
    <header><p className="font-mono text-[11px] text-muted-foreground">{card.ticketKey} · 交付证据</p><h3 className="text-base font-semibold">{card.summary}</h3></header>
    <OfflineOwnerNotice owner={offline} />
  </section>;
  return <section className="space-y-4 px-5 pt-4 pb-6">
    <header><p className="font-mono text-[11px] text-muted-foreground">{card.ticketKey} · 交付证据</p><h3 className="text-base font-semibold">{card.summary}</h3></header>
    {detail.isLoading || loading ? <p role="status" className="text-xs text-muted-foreground">正在读取验收证据…</p> : <EvidenceGallery items={items} />}
    {(detail.isError || error) && <p role="alert">{isNodeOffline(error ?? detail.error) ? DEVICE_OFFLINE_NOTICE : '读取验收证据失败'}</p>}
  </section>;
}
