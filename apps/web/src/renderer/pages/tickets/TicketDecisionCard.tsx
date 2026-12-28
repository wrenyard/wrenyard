import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ArrowUp } from 'lucide-react';
import { cn } from 'cn';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { TicketTypeIcon } from '../../components/TicketTypeIcon';
import { cardSurfaces } from '../../lib/card-surfaces';
import { DEVICE_OFFLINE_NOTICE, requestFailure, type OfflineOwner } from '../../lib/offline-owner';
import { openSidePanel } from '../../lib/side-panel';
import type { BoardTicket } from '../board/model';
import { EvidenceGallery } from './EvidenceGallery';
import { TicketFilePicker, uploadTicketFiles, useTicketFiles } from './TicketFilePicker';
import { OfflineOwnerNotice } from './OfflineOwnerNotice';

type Ticket = Omit<BoardTicket, 'comment_count'>;

export function TicketDecisionCard({ ticket, api, generation, refresh, media, inWorkbench, offline }: {
  ticket: Ticket; api: WorkspaceBridge; generation: number; refresh: () => Promise<unknown>; inWorkbench?: boolean;
  media: Parameters<typeof EvidenceGallery>[0]['items'];
  offline?: OfflineOwner;
}) {
  const { key, meta } = ticket;
  const summary = meta?.review_summary;
  const headline = summary?.headline || ticket.title;
  const context = summary?.whatChanged?.trim();
  const question = summary?.reason?.trim();
  const explanation = summary?.question?.trim() ? summary.question : [...new Set([context, question].filter(Boolean))].join('；');
  const [draft, setDraft] = useState('');
  const action = useMutation({ mutationFn: async ({ body, files }: { body: string; files: File[] }) => {
    const uploads = await uploadTicketFiles(api.ticket, files);
    await api.ticket.comment({ key, body, ...(uploads && { uploads }) });
  }, retry: false, onSuccess: () => {
    setDraft('');
    selection.clear();
  }, onSettled: refresh });
  const pending = action.isPending || !!offline;
  const hint = offline ? DEVICE_OFFLINE_NOTICE : undefined;
  const selection = useTicketFiles(pending);
  const canSend = !pending && (!!draft.trim() || !!selection.files.length);
  const surface = inWorkbench ? 'inset' : 'card';
  return <article aria-label="单据决策" data-surface={surface} className={cn('min-w-0 space-y-3 p-4 text-sm', cardSurfaces[surface])}>
    {/* The workbench already names the offline device above the card. */}
    {offline && !inWorkbench && <OfflineOwnerNotice owner={offline} />}
    <header className="flex items-start justify-between gap-2">
      <h3 className="min-w-0 font-semibold wrap-anywhere">{inWorkbench ? headline : <button type="button" className="inline-flex max-w-full items-baseline gap-2 text-left hover:underline" onClick={() =>
        openSidePanel({ view: 'ticket', ticketKey: key, generation })}><TicketTypeIcon type={ticket.type} /><span className="min-w-0">{headline.includes(key) ? headline : `${key} · ${headline}`}</span></button>}</h3>
    </header>
    <p aria-label="验收问题" className="select-text whitespace-pre-wrap wrap-anywhere">{explanation}</p>
    {media.length > 0 && <EvidenceGallery items={media} strip inset />}
    <form className="space-y-1" {...selection.inputEvents} onSubmit={event => {
      event.preventDefault();
      if (canSend) action.mutate({ body: draft.trim(), files: selection.files });
    }}>
      <div className={cn('flex items-center gap-2 rounded-lg bg-surface-container px-2 py-1 focus-within:bg-surface-container-high', selection.over && 'bg-primary/10')}>
        <input aria-label="添加评论" placeholder={offline ? DEVICE_OFFLINE_NOTICE : '添加评论…'} value={draft} disabled={pending} title={hint}
          className="min-w-0 flex-1 bg-transparent px-1 py-2 outline-none disabled:opacity-60" onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }} />
        <button type="submit" aria-label="发送" disabled={!canSend} title={hint}
          className="rounded-lg bg-primary p-2 text-primary-foreground disabled:opacity-40"><ArrowUp size={16} /></button>
      </div>
      <TicketFilePicker selection={selection} disabled={pending} inset />
    </form>
    {action.error && <p role="alert" data-surface="inset" className="rounded-lg bg-surface-container-low px-3 py-1.5 text-xs text-destructive">{requestFailure(action.error, '发送失败：')}</p>}
    {action.isPending ? <p role="status" className="text-xs text-muted-foreground">正在发送评论…</p>
      : meta?.review_reply && <p role="status" className="wrap-anywhere text-xs text-muted-foreground" title={meta.review_reply}>单据 Bot：{meta.review_reply}</p>}
  </article>;
}
