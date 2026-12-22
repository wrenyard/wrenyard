import { useQuery } from '@tanstack/react-query';
import { cn } from 'cn';
import { useMemo } from 'react';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { ticketDetailQuery } from '../../lib/ticket-queries';
import { StatusDot } from '../../components/status-label';
import { MediaPreview } from './TicketDetailTabs';

type Ticket = WorkspaceResult<'ticket.get'>;
type Criterion = NonNullable<Ticket['e2e']>[number];
type TicketFile = Ticket['files'][number];

function statusFor(criterion: Criterion) {
  return criterion.status === 'passed'
    ? { tone: 'success' as const, label: '已通过' }
    : criterion.status === 'failed'
      ? { tone: 'danger' as const, label: '未通过' }
      : { tone: 'warning' as const, label: '未完成' };
}

function reviewer(criterion: Criterion) {
  return criterion.checked_by === 'user' || criterion.checked_by === 'human' ? '你'
    : criterion.checked_by === 'ticket-bot' ? '单据助手' : criterion.checked_by;
}

export function TicketEvidenceDetail({ api, generation, ticketKey, criterionId }: {
  api: WorkspaceBridge; generation: number; ticketKey: string; criterionId: string;
}) {
  const detail = useQuery(ticketDetailQuery(api.ticket, generation, ticketKey));
  const criterion = detail.data?.e2e?.find(item => item.id === criterionId);
  const files = useMemo(() => {
    if (!criterion || !detail.data) return [];
    const byId = new Map(detail.data.files.map(file => [file.id, file]));
    return criterion.evidence.map(id => byId.get(id)).filter((file): file is TicketFile => Boolean(file))
      .filter(file => file.mime.startsWith('image/') || file.mime.startsWith('video/'));
  }, [criterion, detail.data]);

  if (detail.isPending) return <p role="status" className="px-5 py-5 text-sm text-muted-foreground">正在读取验收条目…</p>;
  if (detail.isError || !detail.data || !criterion) return <p role="status" className="px-5 py-5 text-sm text-muted-foreground">未找到验收条目</p>;

  const status = statusFor(criterion);
  const judge = reviewer(criterion);
  const note = criterion.note && judge && !criterion.note.startsWith(`${judge}：`) ? `${judge}：${criterion.note}` : criterion.note;
  return <article data-acceptance-evidence-detail="" aria-label="验收条目详情" className="mx-auto w-full max-w-3xl space-y-5 px-5 py-5">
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
    <section aria-label="详情全文" className="space-y-2">
      <h2 className="text-xs font-medium text-muted-foreground">详情</h2>
      <p className="whitespace-pre-wrap wrap-anywhere text-[15px] leading-7">{criterion.description || '暂无详情'}</p>
    </section>
    <section aria-label="评审备注" className="space-y-2">
      <h2 className="text-xs font-medium text-muted-foreground">评审备注</h2>
      <p className={cn('whitespace-pre-wrap wrap-anywhere text-[15px] leading-7', !note && 'text-muted-foreground')}>{note || '暂无评审备注'}</p>
    </section>
    <section aria-label="全部证据" className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-xs font-medium text-muted-foreground">全部证据</h2>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">{files.length}</span>
      </div>
      {files.length ? <div data-lightbox-root="" className="grid grid-cols-1 gap-3 sm:grid-cols-2">{files.map(file => <MediaPreview key={file.id} ticket={detail.data!} file={file} overflow={0} size="detail" />)}</div>
        : <p className="text-sm text-muted-foreground">暂无截图或视频证据</p>}
    </section>
  </article>;
}
