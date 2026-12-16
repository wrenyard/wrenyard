import { useState } from 'react';
import { cn } from 'cn';
import type { TicketAttachment } from '@wrenyard/protocol/common';
import { ticketPreviewUrl } from '../../../ticket-evidence';
import type { WorkspaceResult } from '../../../workspace-bridge';
import { openLightbox, useLightboxItem } from '../../components/lightbox-store';
import { useVerifiedMedia } from '../../lib/use-evidence-source';
import { DEVICE_OFFLINE_NOTICE } from '../../lib/offline-owner';
import { ChannelMarkdown } from '../channels/ChannelMarkdown';

function evidenceUnavailable(createdAt: string) {
  return Date.now() - Date.parse(createdAt) >= 7 * 86_400_000 ? '证据已过期（7 天）' : '证据无法读取';
}

export function InlineTicketMedia({ source, label, video, thumbnail, evidenceAt }: {
  source: string; label: string; video?: boolean; thumbnail?: boolean; evidenceAt?: string;
}) {
  const { src, failed, offline } = useVerifiedMedia(source);
  const [broken, setBroken] = useState(false);
  const ref = useLightboxItem(src && !video && !broken ? { src, name: label } : undefined);
  if (offline) return <span className="text-xs text-muted-foreground" role="status">{DEVICE_OFFLINE_NOTICE}</span>;
  if (broken || failed) return <span className="text-xs text-muted-foreground" role="status">{evidenceAt ? evidenceUnavailable(evidenceAt) : '图片无法读取'}</span>;
  if (!src) return <span className="text-xs text-muted-foreground" role="status">正在读取附件…</span>;
  if (video) return <video controls playsInline preload="metadata" src={src} aria-label={label}
    className="max-h-64 max-w-full rounded-lg" onError={() => setBroken(true)} />;
  return <button type="button" ref={ref} aria-label={`放大图片 · ${label}`} onClick={event => openLightbox(event.currentTarget)}
    className="inline-block max-w-full cursor-zoom-in overflow-hidden rounded-lg align-middle transition-opacity hover:opacity-90">
    <img src={src} alt={label} loading="lazy" onError={() => setBroken(true)}
      className={cn('block bg-surface-container', thumbnail ? 'h-16 w-24 object-cover' : 'max-h-64 max-w-full object-contain')} />
  </button>;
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
    return item ? preview(item, alt || item.name) : undefined;
  }}>{description}</ChannelMarkdown>;
  return <div data-lightbox-root="" className="space-y-2.5">{body}</div>;
}

/** Uploaded images of a thread message; delivered evidence rides on its evidence card instead. */
export function TicketMessageMedia({ message, ticketKey, attachments }: {
  message: WorkspaceResult<'ticket.chat.list'>['messages'][number]; ticketKey: string; attachments: TicketAttachment[];
}) {
  if (!message.attachments?.length) return null;
  return <div className="mt-2 flex flex-wrap items-start gap-2">
    {message.attachments.map(ref => {
      const image = attachments.find(item => item.id === ref);
      return image ? <InlineTicketMedia key={ref} source={ticketPreviewUrl(ticketKey, image)} label={image.name} />
        : <span key={ref} className="text-xs text-muted-foreground">图片无法读取</span>;
    })}
  </div>;
}
