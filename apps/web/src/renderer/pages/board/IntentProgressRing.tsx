import { useState, type ReactNode } from 'react';
import { cn } from 'cn';
import type { IntentNode } from '@wrenyard/protocol/workspace';
import { useTouchPointer } from '../../hooks/use-touch-pointer';
import { useShellLayout } from '../../lib/layout';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../../components/ui/hover-card';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/tooltip';

export type ProgressRingState = 'backlog' | 'planning' | 'in_progress' | 'blocked' | 'awaiting_ac' | 'done' | 'cancelled';

export interface ProgressRingModel {
  state: ProgressRingState;
  label: string;
  ratio: number;
}

const RADIUS = 6;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const MIN_ARC = 0.16;
const MAX_PARTIAL_ARC = 0.92;
const REDUCED_MOTION = 'motion-reduce:animate-none [[data-motion=reduce]_&]:animate-none';

type RingNode = Pick<IntentNode, 'status' | 'progress' | 'ac' | 'syncing' | 'syncState' | 'cancelled_reason'>;

function detailParts(node: RingNode): string[] {
  const parts: string[] = [];
  if (node.progress && node.progress.total > 0) parts.push(`子单 ${node.progress.completed}/${node.progress.total}`);
  if (node.ac && node.ac.total > 0) parts.push(`AC ${node.ac.passed}/${node.ac.total}`);
  return parts;
}

export function resolveProgressRing(node: RingNode, hasBlocked = false): ProgressRingModel {
  const completed = node.progress?.completed ?? 0;
  const total = node.progress?.total ?? 0;
  const acPassed = node.ac?.passed ?? 0;
  const acTotal = node.ac?.total ?? 0;

  if (node.status === 'done') {
    const detail = acTotal > 0
      ? (acPassed === acTotal ? 'AC 全部通过' : `AC ${acPassed}/${acTotal}`)
      : total > 0 ? `子单 ${completed}/${total}` : undefined;
    return { state: 'done', label: detail ? `已完成 · ${detail}` : '已完成', ratio: 1 };
  }

  if (node.status === 'cancelled') {
    const reason = node.cancelled_reason?.trim();
    return { state: 'cancelled', label: reason ? `已取消 · ${reason}` : '已取消', ratio: 0 };
  }

  if (node.status === 'backlog' || node.status === 'todo') {
    const parts = detailParts(node);
    return { state: 'backlog', label: parts.length ? `未启动 · ${parts.join(' · ')}` : '未启动', ratio: 0 };
  }

  if (node.status === 'blocked') {
    const parts = detailParts(node);
    const ratio = total > 0 ? completed / total : 0;
    return { state: 'blocked', label: parts.length ? `受阻 · ${parts.join(' · ')}` : '受阻', ratio };
  }

  // in_progress
  if (total === 0 && (node.syncing || node.syncState === 'syncing')) {
    const parts = detailParts(node);
    return { state: 'planning', label: parts.length ? `规划中 · ${parts.join(' · ')}` : '规划中', ratio: 0 };
  }

  if (hasBlocked) {
    const parts = detailParts(node);
    const ratio = total > 0 ? completed / total : 0;
    return { state: 'blocked', label: parts.length ? `进行中（有受阻） · ${parts.join(' · ')}` : '进行中（有受阻）', ratio };
  }

  if (total > 0 && completed >= total) {
    const parts = detailParts(node);
    return { state: 'awaiting_ac', label: `待验收 · ${parts.join(' · ')}`, ratio: 1 };
  }

  const parts = detailParts(node);
  const ratio = total > 0 ? completed / total : 0;
  return { state: 'in_progress', label: parts.length ? `进行中 · ${parts.join(' · ')}` : '进行中', ratio };
}

function RingGlyph({ state, ratio }: { state: ProgressRingState; ratio: number }) {
  if (state === 'done') {
    return <svg viewBox="0 0 16 16" width={16} height={16} aria-hidden="true" className="size-4 shrink-0 text-success">
      <circle cx="8" cy="8" r="7" fill="currentColor" />
      <path d="M5.1 8.2L7.1 10.2L11.1 6" fill="none" stroke="white" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>;
  }

  if (state === 'cancelled') {
    return <svg viewBox="0 0 16 16" width={16} height={16} aria-hidden="true" className="size-4 shrink-0 text-muted-foreground/50">
      <circle cx="8" cy="8" r={RADIUS} fill="none" stroke="currentColor" strokeWidth="1.5" />
      <line x1="5.3" y1="8" x2="10.7" y2="8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>;
  }

  if (state === 'backlog') {
    return <svg viewBox="0 0 16 16" width={16} height={16} aria-hidden="true" className="size-4 shrink-0 text-muted-foreground/60">
      <circle cx="8" cy="8" r={RADIUS} fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.5 2.5" strokeLinecap="round" />
    </svg>;
  }

  if (state === 'planning') {
    return <svg viewBox="0 0 16 16" width={16} height={16} aria-hidden="true" className="size-4 shrink-0 text-blue-500 dark:text-blue-400">
      <circle cx="8" cy="8" r={RADIUS} fill="none" stroke="currentColor" strokeWidth="1.75" strokeOpacity="0.18" />
      <circle cx="8" cy="8" r={RADIUS} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round"
        strokeDasharray={`${(0.72 * CIRCUMFERENCE).toFixed(2)} ${(0.28 * CIRCUMFERENCE).toFixed(2)}`}
        className={cn('origin-center animate-[spin_2.2s_linear_infinite]', REDUCED_MOTION)} />
    </svg>;
  }

  if (state === 'awaiting_ac') {
    return <svg viewBox="0 0 16 16" width={16} height={16} aria-hidden="true" className="size-4 shrink-0 text-success">
      <circle cx="8" cy="8" r={RADIUS} fill="none" stroke="currentColor" strokeWidth="1.75" />
      <circle cx="8" cy="8" r="2.25" fill="currentColor" className={cn('animate-pulse', REDUCED_MOTION)} />
    </svg>;
  }

  const arc = ratio <= 0 ? MIN_ARC : Math.min(MAX_PARTIAL_ARC, Math.max(MIN_ARC, ratio));
  const offset = CIRCUMFERENCE * (1 - arc);
  const tone = state === 'blocked' ? 'text-warning' : 'text-blue-500 dark:text-blue-400';

  return <svg viewBox="0 0 16 16" width={16} height={16} aria-hidden="true" className={cn('size-4 shrink-0', tone)}>
    <circle cx="8" cy="8" r={RADIUS} fill="none" stroke="currentColor" strokeWidth="1.75" strokeOpacity="0.2" />
    <circle cx="8" cy="8" r={RADIUS} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round"
      strokeDasharray={CIRCUMFERENCE.toFixed(2)} strokeDashoffset={offset.toFixed(2)}
      transform="rotate(-90 8 8)" className="transition-[stroke-dashoffset] duration-300 ease-out motion-reduce:transition-none" />
  </svg>;
}

export function IntentProgressRing({ node, hasBlocked = false, preview, className }: {
  node: RingNode;
  hasBlocked?: boolean;
  preview?: ReactNode;
  className?: string;
}) {
  const compact = useShellLayout() === 'compact';
  const touchPointer = useTouchPointer();
  const touchMode = compact || touchPointer;
  const [open, setOpen] = useState(false);
  const model = resolveProgressRing(node, hasBlocked);
  const hasPreview = Boolean(preview && model.state !== 'done' && model.state !== 'cancelled' && model.state !== 'awaiting_ac');

  if (touchMode) {
    return <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        type="button"
        aria-label={model.label}
        data-progress-ring=""
        data-ring-state={model.state}
        onClick={event => event.stopPropagation()}
        className={cn(
          'relative z-1 grid shrink-0 place-items-center rounded-md outline-none transition-colors active:bg-surface-container aria-expanded:bg-surface-container focus-visible:ring-2 focus-visible:ring-ring/30',
          compact ? '-mx-2.5 size-11' : '-m-1 size-9',
          className,
        )}
      >
        <RingGlyph state={model.state} ratio={model.ratio} />
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={compact ? 4 : 6}
        onClick={event => {
          event.stopPropagation();
          if ((event.target as Element | null)?.closest('button, a')) setOpen(false);
        }}
        className={hasPreview
          ? 'w-80 max-w-[min(20rem,calc(100vw-1.5rem))] max-h-(--available-height) gap-2 overflow-y-auto p-3 text-xs'
          : 'w-fit max-w-[min(18rem,calc(100vw-1.5rem))] gap-0 px-3 py-2 text-xs'}
      >
        <p className="font-medium text-foreground">{model.label}</p>
        {hasPreview && preview}
      </PopoverContent>
    </Popover>;
  }

  const trigger = <span
    role="img"
    aria-label={model.label}
    data-progress-ring=""
    data-ring-state={model.state}
    tabIndex={0}
    className={cn(
      'grid size-7 shrink-0 place-items-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/30',
      className,
    )}
  >
    <RingGlyph state={model.state} ratio={model.ratio} />
  </span>;

  if (hasPreview) {
    return <HoverCard open={open} onOpenChange={setOpen}>
      <HoverCardTrigger render={trigger} delay={150} />
      <HoverCardContent align="end" alignOffset={0} sideOffset={8} className="w-80 max-w-(--available-width) space-y-2 text-xs"
        onClick={() => setOpen(false)}>
        <p className="font-medium text-foreground">{model.label}</p>
        {preview}
      </HoverCardContent>
    </HoverCard>;
  }

  return <Tooltip>
    <TooltipTrigger render={trigger} />
    <TooltipContent side="left" sideOffset={6}>{model.label}</TooltipContent>
  </Tooltip>;
}
