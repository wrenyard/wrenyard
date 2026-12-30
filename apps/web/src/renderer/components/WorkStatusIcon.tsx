import { cn } from 'cn';
import { Ban, Circle, CircleCheck, CircleDashed, CirclePause, Clock, MessageCircleQuestion, OctagonAlert, TriangleAlert } from 'lucide-react';
import { TICKET_STATUS_LABELS } from '@wrenyard/protocol/common';
import { useMinutesUntil } from '../hooks/use-now';
import { autoResumeDetail, diskWaitDetail, pauseHttpStatus, pauseReasonLabel, type WorkStatus as DerivedWorkStatus } from '../pages/board/model';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip';

const reduced = 'motion-reduce:animate-none [[data-motion=reduce]_&]:animate-none';

type SvgIconProps = { size?: number; className?: string; 'aria-hidden'?: 'true' | boolean };

/** Restrained monochrome wok with rising steam wisps for active coding (`cooking`). */
function CookingIcon({ size = 17, className }: SvgIconProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-status-icon="cooking"
    className={cn('work-status-svg work-icon-cooking', className)}>
    <path className="work-cooking-steam-1" d="M7.3 9.5c-1-1.6 1-3.2 0-4.8" />
    <path className="work-cooking-steam-2" d="M11.7 9.5c-1-1.6 1-3.2 0-4.8" />
    <g className="work-cooking-pan">
      <path d="M4.5 13h10a1.5 1.5 0 0 1 1.5 1.5 6.5 6 0 0 1-13 0A1.5 1.5 0 0 1 4.5 13Z" />
      <path d="M15.8 13.8 21 11.2" />
    </g>
  </svg>;
}

/** Restrained monochrome inspection magnifier sweeping across lines for `reviewing`. */
function ReviewingIcon({ size = 17, className }: SvgIconProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-status-icon="reviewing"
    className={cn('work-status-svg work-icon-reviewing', className)}>
    <path d="M3 6.5h6M3 12h4.5M3 17.5h6" opacity="0.45" />
    <g className="work-reviewing-lens">
      <circle cx="13" cy="11" r="6" />
      <path className="work-reviewing-scan" d="M10.5 11h5" />
      <path d="M17.25 15.25 20.5 18.5" />
    </g>
  </svg>;
}

/** Restrained monochrome branch merging upward into the trunk top node for `merging`. */
function MergingIcon({ size = 17, className }: SvgIconProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-status-icon="merging"
    className={cn('work-status-svg work-icon-merging', className)}>
    <path d="M6 9v6" />
    <circle className="work-merging-node" cx="6" cy="6" r="3" />
    <circle cx="6" cy="18" r="3" />
    <circle cx="18" cy="18" r="3" />
    <path d="M18 15a9 9 0 0 0-9-9" opacity="0.34" />
    <path className="work-merging-flow" d="M18 15a9 9 0 0 0-9-9" strokeDasharray="5.5 14.5" />
  </svg>;
}

/** Lightweight animated waiting ring with pause bars, distinct from the static hollow queued circle. */
function WaitingIcon({ size = 17, className }: SvgIconProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-status-icon="waiting"
    className={cn('work-status-svg work-icon-waiting', className)}>
    <circle cx="12" cy="12" r="10" opacity="0.55" strokeDasharray="3.8 3.18" />
    <path className="work-waiting-arc" d="M12 2a10 10 0 0 1 10 10" />
    <path d="M10 9v6M14 9v6" />
  </svg>;
}

const statuses = {
  decision: { icon: MessageCircleQuestion, label: '等待决策', style: 'text-warning' },
  dirty_target: { icon: TriangleAlert, label: '主目录冲突', style: 'text-warning' },
  conflict: { icon: TriangleAlert, label: '合入冲突', style: 'text-warning' },
  disk_space: { icon: TriangleAlert, label: '磁盘不足', style: 'text-warning' },
  agent_unavailable: { icon: TriangleAlert, label: '模型不可用', style: 'text-warning' },
  blocked_warning: { icon: TriangleAlert, label: TICKET_STATUS_LABELS.blocked, style: 'text-warning' },
  stalled: { icon: CirclePause, label: '停滞待查', style: 'text-warning' },
  worktree_damaged: { icon: OctagonAlert, label: '工作树异常', style: 'text-destructive' },
  system_error: { icon: OctagonAlert, label: '系统异常', style: 'text-destructive' },
  gate_failed: { icon: OctagonAlert, label: '严重门禁失败', style: 'text-destructive' },
  blocked: { icon: OctagonAlert, label: TICKET_STATUS_LABELS.blocked, style: 'text-destructive' },
  cooking: { icon: CookingIcon, label: '编码中', style: `text-muted-foreground ${reduced}` },
  reviewing: { icon: ReviewingIcon, label: '验收中', style: `text-muted-foreground ${reduced}` },
  merging: { icon: MergingIcon, label: '交付中', style: `text-muted-foreground ${reduced}` },
  paused: { icon: WaitingIcon, label: '等待设备计算资源', style: `text-muted-foreground ${reduced}` },
  working: { icon: CircleDashed, label: '工作中', style: 'text-muted-foreground' },
  waiting: { icon: Clock, label: '等待', style: 'text-muted-foreground' },
  queued: { icon: Circle, label: '排队中', style: 'text-faint-foreground' },
  done: { icon: CircleCheck, label: TICKET_STATUS_LABELS.done, style: 'text-success' },
  backlog: { icon: CircleDashed, label: TICKET_STATUS_LABELS.backlog, style: 'text-muted-foreground' },
  cancelled: { icon: Ban, label: TICKET_STATUS_LABELS.cancelled, style: 'text-muted-foreground' },
};

export type WorkStatus = DerivedWorkStatus | 'backlog';

function statusKey(status: WorkStatus): keyof typeof statuses {
  return typeof status === 'string' ? status : status.kind;
}

function useStatusLabel(status: WorkStatus) {
  const minutes = useMinutesUntil(typeof status === 'object' && status.kind === 'paused' ? status.resumeAt : undefined);
  if (typeof status === 'string') return statuses[status].label;
  if (status.kind === 'waiting') return `等待 ${status.blockers.join('、')}`;
  if (status.kind === 'paused') {
    const base = status.cause === 'quota'
      ? '模型限流'
      : status.cause === 'unavailable'
        ? '模型暂不可用'
        : minutes > 0
          ? '等待继续'
          : '等待设备计算资源';
    return minutes > 0 ? `${base} · ${minutes} 分钟后重试` : base;
  }
  return statuses[status.kind].label;
}

function useStatusDetail(status: WorkStatus) {
  const minutes = useMinutesUntil(typeof status === 'object' && status.kind === 'paused' ? status.resumeAt : undefined);
  if (typeof status === 'string') return undefined;
  switch (status.kind) {
    case 'disk_space':
      return diskWaitDetail(status.detail) ?? status.reason;
    case 'dirty_target':
      return (status.branch ? autoResumeDetail({ kind: 'checkout_ready', branch: status.branch, paths: [...(status.paths ?? [])] }) : undefined) ?? status.reason;
    case 'paused': {
      if (!status.pause) return undefined;
      const http = pauseHttpStatus(status.pause);
      if (!http) return undefined;
      const base = pauseReasonLabel(status.pause);
      return minutes > 0 ? `${base} (${http}) · ${minutes} 分钟后重试` : `${base} (${http})`;
    }
    case 'conflict':
    case 'agent_unavailable':
    case 'blocked_warning':
    case 'worktree_damaged':
    case 'system_error':
    case 'gate_failed':
      return status.reason;
    case 'waiting':
      return undefined;
  }
}

function statusTooltip(status: WorkStatus, label: string, detail: string | undefined): string {
  if (!detail || detail === label) return label;
  if (typeof status === 'object' && status.kind === 'paused') return detail;
  if (detail.startsWith(label)) return detail;
  return `${label} · ${detail}`;
}

function StatusIcon({ status, className }: { status: WorkStatus; className?: string }) {
  const label = useStatusLabel(status);
  const detail = useStatusDetail(status);
  const tooltip = statusTooltip(status, label, detail);
  const { icon: Icon, style } = statuses[statusKey(status)];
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
  const detail = useStatusDetail(status);
  const tooltip = title ?? detail;
  if (tooltip && tooltip !== label) {
    return <Tooltip>
      <TooltipTrigger render={<span className={className} title={tooltip} />}>{label}</TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>;
  }
  return <span className={className} title={tooltip ?? label}>{label}</span>;
}
