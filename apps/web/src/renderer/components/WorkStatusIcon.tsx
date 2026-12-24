import { Ban, Circle, CircleCheck, CircleDashed, CircleDot, CirclePause, Clock, MessageCircleQuestion, Pause, TriangleAlert } from 'lucide-react';
import { TICKET_STATUS_LABELS } from '@wrenyard/protocol/common';
import { useMinutesUntil } from '../hooks/use-now';
import type { workStatus } from '../pages/board/model';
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
  return minutes > 0 ? `${label} · ${minutes} 分钟后重试` : label;
}

function StatusIcon({ status }: { status: WorkStatus }) {
  const label = useStatusLabel(status);
  const { icon: Icon, style } = statuses[typeof status === 'string' ? status : status.kind];
  return <Tooltip>
    <TooltipTrigger render={<span role="img" aria-label={label} className="grid size-5 shrink-0 place-items-center" />}>
      <Icon size={17} aria-hidden="true" className={style} />
    </TooltipTrigger>
    <TooltipContent>{label}</TooltipContent>
  </Tooltip>;
}

export function WorkStatusIcon({ status }: { status: WorkStatus | undefined }) {
  return status ? <StatusIcon status={status} /> : <span aria-hidden="true" className="size-5 shrink-0" />;
}

/** The short text next to a `WorkStatusIcon`. */
export function WorkStatusText({ status, title, className }: { status: WorkStatus; title?: string; className?: string }) {
  const label = useStatusLabel(status);
  return <span className={className} title={title ?? label}>{label}</span>;
}
