import type { ComponentProps } from 'react';
import { cn } from 'cn';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/renderer/components/ui/tooltip';
import { pipelineStateLabel, type PipelineVisualState } from './model';

const reduced = 'motion-reduce:animate-none [[data-motion=reduce]_&]:animate-none';

export const PIPELINE_VISUAL_STATES: readonly PipelineVisualState[] = [
  'queued',
  'reviewing',
  'running',
  'succeeded',
  'failed',
  'blocked',
  'skipped',
  'cancelled',
  'disabled',
  'offline',
  'idle',
] as const;

interface GlyphProps {
  size: number;
  className?: string;
}

/** Restrained monochrome dashed ring with orbiting arc and clock hands for `queued`. */
function QueuedGlyph({ size, className }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-status-icon="queued"
      className={cn('pipeline-status-svg pipeline-icon-queued', className)}
    >
      <circle cx="12" cy="12" r="9" opacity="0.45" strokeDasharray="3.4 3.1" />
      <path className="pipeline-queued-arc" d="M12 3a9 9 0 0 1 9 9" />
      <path d="M12 7.5V12l2.75 1.75" />
    </svg>
  );
}

/** Restrained monochrome shield with sweeping scan bar for pre-execution `reviewing`. */
function ReviewingGlyph({ size, className }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-status-icon="reviewing"
      className={cn('pipeline-status-svg pipeline-icon-reviewing', className)}
    >
      <path d="M12 3.25 19 6v5.25c0 4.35-2.95 7.95-7 9.5-4.05-1.55-7-5.15-7-9.5V6l7-2.75Z" />
      <path d="M9 9.75h6M9.5 13.5h5" opacity="0.32" />
      <path className="pipeline-reviewing-scan" d="M8.5 11.75h7" />
    </svg>
  );
}

/** Restrained monochrome progress orbit with centered play glyph for `running`. */
function RunningGlyph({ size, className }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-status-icon="running"
      className={cn('pipeline-status-svg pipeline-icon-running', className)}
    >
      <circle cx="12" cy="12" r="9" opacity="0.28" />
      <path className="pipeline-running-arc" d="M12 3a9 9 0 0 1 9 9" />
      <path className="pipeline-running-core" d="M10.25 9.1 15.1 12l-4.85 2.9V9.1Z" />
    </svg>
  );
}

/** Semantic circle checkmark for `succeeded`. */
function SucceededGlyph({ size, className }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-status-icon="succeeded"
      className={cn('pipeline-status-svg pipeline-icon-succeeded', className)}
    >
      <circle cx="12" cy="12" r="9" />
      <path d="m8.5 12.2 2.3 2.3 4.8-5" />
    </svg>
  );
}

/** Semantic circle cross for `failed`. */
function FailedGlyph({ size, className }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-status-icon="failed"
      className={cn('pipeline-status-svg pipeline-icon-failed', className)}
    >
      <circle cx="12" cy="12" r="9" />
      <path d="m9 9 6 6M15 9l-6 6" />
    </svg>
  );
}

/** Semantic shield alert for pre-execution review `blocked`. */
function BlockedGlyph({ size, className }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-status-icon="blocked"
      className={cn('pipeline-status-svg pipeline-icon-blocked', className)}
    >
      <path d="M12 3.25 19 6v5.25c0 4.35-2.95 7.95-7 9.5-4.05-1.55-7-5.15-7-9.5V6l7-2.75Z" />
      <path d="M12 8.25v4.25" />
      <path d="M12 15.5h.01" />
    </svg>
  );
}

/** Neutral circle with skip-forward glyph for intentional `skipped` runs. */
function SkippedGlyph({ size, className }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-status-icon="skipped"
      className={cn('pipeline-status-svg pipeline-icon-skipped', className)}
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M8.5 9.1 13 12l-4.5 2.9V9.1Z" />
      <path d="M15.25 9.1v5.8" />
    </svg>
  );
}

/** Neutral circle with centered stop square for `cancelled`. */
function CancelledGlyph({ size, className }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-status-icon="cancelled"
      className={cn('pipeline-status-svg pipeline-icon-cancelled', className)}
    >
      <circle cx="12" cy="12" r="9" />
      <rect x="9" y="9" width="6" height="6" rx="1" />
    </svg>
  );
}

/** Subdued circle with diagonal slash for `disabled` pipelines. */
function DisabledGlyph({ size, className }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-status-icon="disabled"
      className={cn('pipeline-status-svg pipeline-icon-disabled', className)}
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M5.64 5.64 18.36 18.36" />
    </svg>
  );
}

/** Subdued crossed signal icon for `offline` owning device. */
function OfflineGlyph({ size, className }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-status-icon="offline"
      className={cn('pipeline-status-svg pipeline-icon-offline', className)}
    >
      <path d="M2.5 8.8a14.5 14.5 0 0 1 3.7-2.3" />
      <path d="M10.7 5.1c3.8-.3 7.7.9 10.8 3.7" />
      <path d="M5.3 12.8a9.8 9.8 0 0 1 4.9-2.5" />
      <path d="M16.7 11.2a9.8 9.8 0 0 1 2 1.6" />
      <path d="M8.6 16.3a5 5 0 0 1 6.8 0" />
      <path d="M12 19.5h.01" />
      <path d="m3 3 18 18" />
    </svg>
  );
}

/** Subdued hollow dashed circle for `idle` pipelines with no runs yet. */
function IdleGlyph({ size, className }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-status-icon="idle"
      className={cn('pipeline-status-svg pipeline-icon-idle', className)}
    >
      <circle cx="12" cy="12" r="9" strokeDasharray="3.6 3.2" />
    </svg>
  );
}

const STATE_GLYPHS: Record<PipelineVisualState, {
  glyph: (props: GlyphProps) => React.JSX.Element;
  style: string;
}> = {
  queued: { glyph: QueuedGlyph, style: `text-muted-foreground ${reduced}` },
  reviewing: { glyph: ReviewingGlyph, style: `text-muted-foreground ${reduced}` },
  running: { glyph: RunningGlyph, style: `text-muted-foreground ${reduced}` },
  succeeded: { glyph: SucceededGlyph, style: 'text-success' },
  failed: { glyph: FailedGlyph, style: 'text-destructive' },
  blocked: { glyph: BlockedGlyph, style: 'text-destructive' },
  skipped: { glyph: SkippedGlyph, style: 'text-muted-foreground' },
  cancelled: { glyph: CancelledGlyph, style: 'text-muted-foreground' },
  disabled: { glyph: DisabledGlyph, style: 'text-faint-foreground' },
  offline: { glyph: OfflineGlyph, style: 'text-faint-foreground' },
  idle: { glyph: IdleGlyph, style: 'text-faint-foreground' },
};

export interface PipelineStatusIconProps extends Omit<ComponentProps<'span'>, 'children'> {
  state: PipelineVisualState;
  label?: string;
  size?: number;
  iconClassName?: string;
  /** When true, marks the slot decorative (`aria-hidden`) for use beside visible status text. */
  decorative?: boolean;
  /** Whether to wrap non-decorative icons with a hover tooltip (defaults to true). */
  tooltip?: boolean;
}

export function PipelineStatusIcon({
  state,
  label,
  size = 16,
  className,
  iconClassName,
  decorative = false,
  tooltip = true,
  ...props
}: PipelineStatusIconProps) {
  const resolvedLabel = label ?? pipelineStateLabel(state);
  const { glyph: Glyph, style } = STATE_GLYPHS[state];
  const slotClass = cn('inline-grid size-4 shrink-0 place-items-center', className);
  const glyph = <Glyph size={size} className={cn(style, iconClassName)} />;

  if (decorative) {
    return (
      <span
        {...props}
        aria-hidden="true"
        data-pipeline-status={state}
        className={slotClass}
      >
        {glyph}
      </span>
    );
  }

  const slot = (
    <span
      {...props}
      role="img"
      aria-label={resolvedLabel}
      data-pipeline-status={state}
      className={slotClass}
    >
      {glyph}
    </span>
  );

  if (!tooltip) return slot;

  return (
    <Tooltip>
      <TooltipTrigger render={slot} />
      <TooltipContent>{resolvedLabel}</TooltipContent>
    </Tooltip>
  );
}

export interface PipelineStatusLabelProps {
  state: PipelineVisualState;
  label?: string;
  size?: number;
  className?: string;
}

export function PipelineStatusLabel({
  state,
  label,
  size = 15,
  className,
}: PipelineStatusLabelProps) {
  const resolvedLabel = label ?? pipelineStateLabel(state);
  return (
    <span
      data-pipeline-status-label={state}
      className={cn(
        'inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground',
        className,
      )}
    >
      <PipelineStatusIcon state={state} size={size} decorative />
      <span className="truncate">{resolvedLabel}</span>
    </span>
  );
}
