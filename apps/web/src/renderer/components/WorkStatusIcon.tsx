import { Ban, Circle, CircleCheck, CircleDashed, CirclePause, Clock, FlaskConical, MessageCircleMore, Sparkles, TriangleAlert } from 'lucide-react';
import { TICKET_STATUS_LABELS } from '@wrenyard/protocol/common';
import type { workStatus } from '../pages/board/model';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip';

const runningStyle = 'text-success animate-pulse motion-reduce:animate-none [[data-motion=reduce]_&]:animate-none';
const statuses = {
  decision: { icon: TriangleAlert, label: '等待我决策', style: 'text-warning' },
  blocked: { icon: Ban, label: '已受阻', style: 'text-destructive' },
  paused: { icon: CirclePause, label: '上游暂停', style: 'text-muted-foreground' },
  ci: { icon: FlaskConical, label: 'CI / 门禁执行中', style: runningStyle },
  bot: { icon: MessageCircleMore, label: 'Bot 正在回复', style: runningStyle },
  agent: { icon: Sparkles, label: 'Agent 正在干活', style: runningStyle },
  working: { icon: CircleDashed, label: '工作中', style: 'text-foreground' },
  waiting: { icon: Clock, style: 'text-muted-foreground' },
  queued: { icon: Circle, label: '排队中', style: 'text-muted-foreground' },
  done: { icon: CircleCheck, label: '已完成', style: 'text-success' },
  backlog: { icon: CircleDashed, label: TICKET_STATUS_LABELS.backlog, style: 'text-muted-foreground' },
  cancelled: { icon: Ban, label: TICKET_STATUS_LABELS.cancelled, style: 'text-muted-foreground' },
};

export function WorkStatusIcon({ status }: { status: ReturnType<typeof workStatus> | 'backlog' | undefined }) {
  if (!status) return <span aria-hidden="true" className="size-5 shrink-0" />;
  const { icon: Icon, label, style } = typeof status === 'string' ? statuses[status] :
    { ...statuses[status.kind], label: `等待 ${status.blockers.join('、')}` };
  return <Tooltip>
    <TooltipTrigger render={<span role="img" aria-label={label} className="grid size-5 shrink-0 place-items-center" />}>
      <Icon size={17} aria-hidden="true" className={style} />
    </TooltipTrigger>
    <TooltipContent>{label}</TooltipContent>
  </Tooltip>;
}
