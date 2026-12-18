import { Ban, Circle, CircleCheck, CircleDashed, CirclePause, Clock, FlaskConical, GitBranch, Hourglass, MessageCircleMore, Sparkles, TriangleAlert } from 'lucide-react';
import { TICKET_STATUS_LABELS } from '@wrenyard/protocol/common';
import type { workStatus } from '../pages/board/model';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip';

const pulse = 'animate-pulse motion-reduce:animate-none [[data-motion=reduce]_&]:animate-none';
const runningStyle = `text-success ${pulse}`;
const waitLabel = '等待系统资源 / 目标分支空闲';
const stageLabels = {
  preflight: '正在准备工作树', rebase: '正在变基', merge: '正在合入', cleanup: '正在清理工作树',
  waiting_lock: waitLabel, waiting_backoff: '退避重试中',
};
const statuses = {
  decision: { icon: TriangleAlert, label: '等待我决策', style: 'text-warning' },
  blocked: { icon: Ban, label: '已受阻', style: 'text-destructive' },
  paused: { icon: CirclePause, label: '上游暂停', style: 'text-muted-foreground' },
  ci: { icon: FlaskConical, label: 'CI / 门禁执行中', style: runningStyle },
  preparing: { icon: GitBranch, label: '准备工作树 / 变基 / 合入中', style: runningStyle },
  system_wait: { icon: Hourglass, label: waitLabel, style: `text-muted-foreground ${pulse}` },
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
    { ...statuses[status.kind], label: status.kind === 'waiting' ? `等待 ${status.blockers.join('、')}` : stageLabels[status.stage] };
  return <Tooltip>
    <TooltipTrigger render={<span role="img" aria-label={label} className="grid size-5 shrink-0 place-items-center" />}>
      <Icon size={17} aria-hidden="true" className={style} />
    </TooltipTrigger>
    <TooltipContent>{label}</TooltipContent>
  </Tooltip>;
}
