import { cn } from 'cn';
import { Ban, Circle, CircleCheck, CircleDashed, CircleDot, CirclePause, Clock, MessageCircleQuestion, Pause, TriangleAlert } from 'lucide-react';
import { TICKET_STATUS_LABELS } from '@wrenyard/protocol/common';
import { useMinutesUntil } from '../hooks/use-now';
import { diskWaitDetail, type workStatus } from '../pages/board/model';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip';

const reduced = 'motion-reduce:animate-none [[data-motion=reduce]_&]:animate-none';
const workerRing = { icon: CircleDashed, style: `text-foreground animate-spin ${reduced}` };
const botDot = { icon: CircleDot, style: `text-success animate-pulse ${reduced}` };
const statuses = {
  decision: { icon: MessageCircleQuestion, label: '等待决策', style: 'text-warning' },
  blocked: { icon: TriangleAlert, label: TICKET_STATUS_LABELS.blocked, style: 'text-destructive' },
  failed: { icon: TriangleAlert, label: '门禁未通过', style: 'text-destructive' },
  conflict: { icon: TriangleAlert, label: '合入冲突', style: 'text-destructive' },
  stalled: { icon: CirclePause, label: '等待处理', style: 'text-warning' },
  coding: { ...workerRing, label: '正在编码' },
  verifying: { ...workerRing, label: '验收中' },
  delivering: { ...workerRing, label: '正在交付' },
  reviewing: { ...botDot, label: '正在评审' },
  bot_working: { ...botDot, label: '助手处理中' },
  paused: { icon: Pause, label: '限流等待', style: 'text-muted-foreground' },
  working: { icon: CircleDashed, label: '工作中', style: 'text-foreground' },
  waiting: { icon: Clock, label: '等待', style: 'text-muted-foreground' },
  waiting_disk: { icon: Clock, label: '等待磁盘空间', style: 'text-muted-foreground' },
  queued: { icon: Circle, label: '排队中', style: 'text-faint-foreground' },
  done: { icon: CircleCheck, label: TICKET_STATUS_LABELS.done, style: 'text-success' },
  backlog: { icon: CircleDashed, label: TICKET_STATUS_LABELS.backlog, style: 'text-muted-foreground' },
  cancelled: { icon: Ban, label: TICKET_STATUS_LABELS.cancelled, style: 'text-muted-foreground' },
};

type WorkStatus = ReturnType<typeof workStatus> | 'backlog';

function useStatusLabel(status: WorkStatus) {
  const minutes = useMinutesUntil(typeof status === 'object' && status.kind === 'paused' ? status.resumeAt : undefined);
  if (typeof status === 'string') return statuses[status].label;
  const { label } = statuses[status.kind];
  if (status.kind === 'waiting') return `${label} ${status.blockers.join('、')}`;
  if (status.kind === 'waiting_disk') return label;
  return minutes > 0 ? `${label} · ${minutes} 分钟后重试` : label;
}

function statusDetail(status: WorkStatus) {
  return typeof status === 'object' && status.kind === 'waiting_disk' ? diskWaitDetail(status.detail) : undefined;
}

function StatusIcon({ status, className }: { status: WorkStatus; className?: string }) {
  const label = useStatusLabel(status);
  const detail = statusDetail(status);
  const tooltip = detail ? `${label} · ${detail}` : label;
  const { icon: Icon, style } = statuses[typeof status === 'string' ? status : status.kind];
  return <Tooltip>
    <TooltipTrigger render={<span role="img" aria-label={label} className={cn('grid size-5 shrink-0 place-items-center', className)} />}>
      <Icon size={17} aria-hidden="true" className={style} />
    </TooltipTrigger>
    <TooltipContent>{tooltip}</TooltipContent>
  </Tooltip>;
}

export function WorkStatusIcon({ status, className }: { status: WorkStatus | undefined; className?: string }) {
  return status ? <StatusIcon status={status} className={className} /> : <span aria-hidden="true" className={cn('size-5 shrink-0', className)} />;
}

/** The short text next to a `WorkStatusIcon`. */
export function WorkStatusText({ status, title, className }: { status: WorkStatus; title?: string; className?: string }) {
  const label = useStatusLabel(status);
  const detail = statusDetail(status);
  const tooltip = title ?? detail;
  if (detail) {
    return <Tooltip>
      <TooltipTrigger render={<span className={className} />}>{label}</TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>;
  }
  return <span className={className} title={tooltip ?? label}>{label}</span>;
}
