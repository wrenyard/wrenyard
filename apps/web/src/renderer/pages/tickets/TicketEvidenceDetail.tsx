import { ticketAcStatusText } from '@wrenyard/protocol/common';
import { useQuery } from '@tanstack/react-query';
import { cn } from 'cn';
import { criterionMedia } from '../../../ticket-evidence';
import { EvidenceMediaGrid, ticketFileGalleryItem, useTicketArtifacts } from './EvidenceGallery';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { useShellLayout } from '../../lib/layout';
import { useTicketOffline } from '../../lib/queries';
import { ticketDetailQuery } from '../../lib/ticket-queries';
import { StatusDot } from '../../components/status-label';
import { actorRoleLabel } from '../../lib/role-labels';

type Ticket = WorkspaceResult<'ticket.get'>;
type Criterion = NonNullable<Ticket['ac']>[number];

function statusFor(criterion: Criterion) {
  const tone = criterion.status === 'passed' ? 'success' : criterion.status === 'failed' ? 'danger' : criterion.status === 'skipped' ? 'muted' : 'warning';
  return { tone, label: ticketAcStatusText[criterion.status] } as const;
}

function reviewer(criterion: Criterion) {
  return criterion.checked_by === 'user' || criterion.checked_by === 'human' ? '你'
    : criterion.checked_by === 'ticket-bot' ? '单据助手' : criterion.checked_by ? actorRoleLabel(criterion.checked_by) : criterion.checked_by;
}

export function TicketEvidenceDetail({ api, generation, ticketKey, criterionId }: {
  api: WorkspaceBridge; generation: number; ticketKey: string; criterionId: string;
}) {
  const compact = useShellLayout() === 'compact';
  const padding = compact ? 'px-3 py-4' : 'px-5 py-5';
  const detail = useQuery(ticketDetailQuery(api.ticket, generation, ticketKey));
  const criterion = detail.data?.ac?.find(item => item.id === criterionId);
  const offline = useTicketOffline(ticketKey);
  const { files: listed } = useTicketArtifacts(api.ticket, generation, detail.data, !offline);
  const files = criterion ? criterionMedia(listed ?? detail.data?.files ?? [], criterion) : [];

  if (detail.isPending) return <p role="status" className={cn('text-sm text-muted-foreground', padding)}>正在读取验收条目…</p>;
  if (detail.isError || !detail.data || !criterion) return <p role="status" className={cn('text-sm text-muted-foreground', padding)}>未找到验收条目</p>;

  const status = statusFor(criterion);
  const judge = reviewer(criterion);
  const note = criterion.note && judge && !criterion.note.startsWith(`${judge}：`) ? `${judge}：${criterion.note}` : criterion.note;
  const galleryItems = files.map(file => ticketFileGalleryItem(detail.data!.key, file));
  return <article data-acceptance-evidence-detail="" aria-label="验收条目详情" className={cn('mx-auto w-full max-w-5xl space-y-5', padding)}>
    <header className="flex items-start gap-3 border-b border-border/70 pb-4">
      <StatusDot className="mt-2 shrink-0" tone={status.tone} aria-label={status.label} />
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-3">
          <h1 className="min-w-0 flex-1 text-xl leading-7 font-semibold tracking-tight">{criterion.title}</h1>
          <span className="shrink-0 pt-1 text-xs text-muted-foreground">{status.label}</span>
        </div>
        <p className="mt-1 font-mono text-[11px] text-muted-foreground">{ticketKey} · 验收条目详情</p>
      </div>
    </header>
    <section aria-label="详情全文" className="max-w-3xl space-y-2">
      <h2 className="text-xs font-medium text-muted-foreground">详情</h2>
      <p className="whitespace-pre-wrap wrap-anywhere text-[15px] leading-7">{criterion.description || '暂无详情'}</p>
    </section>
    <section aria-label="评审备注" className="max-w-3xl space-y-2">
      <h2 className="text-xs font-medium text-muted-foreground">评审备注</h2>
      <p className={cn('whitespace-pre-wrap wrap-anywhere text-[15px] leading-7', !note && 'text-muted-foreground')}>{note || '暂无评审备注'}</p>
    </section>
    <section aria-label="全部证据" className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-xs font-medium text-muted-foreground">全部证据</h2>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">{galleryItems.length}</span>
      </div>
      {galleryItems.length
        ? <EvidenceMediaGrid items={galleryItems} ariaLabel="全部证据" />
        : <p className="text-sm text-muted-foreground">暂无截图或视频证据</p>}
    </section>
  </article>;
}
