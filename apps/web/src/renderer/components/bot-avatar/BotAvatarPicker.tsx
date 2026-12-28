import { useRef, type KeyboardEvent } from 'react';
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  type BotAvatarColor,
  type BotAvatarConfig,
  type BotAvatarShape,
} from '@wrenyard/protocol/agent';
import { cn } from 'cn';
import { BotAvatar } from './BotAvatar';
import { BOT_AVATAR_PALETTES, BOT_AVATAR_PALETTE_LIST } from './palettes';
import { BOT_AVATAR_SHAPE_LABELS, BOT_AVATAR_SHAPE_LIST } from './shapes';

export interface BotAvatarPickerProps {
  value: BotAvatarConfig;
  onChange: (next: BotAvatarConfig) => void;
  /** Optional bot name shown beside the large live preview. */
  previewName?: string;
  /** Whether to show the built-in top preview card (default true). */
  showPreview?: boolean;
  disabled?: boolean;
  className?: string;
}

const SHAPE_GRID_COLUMNS = 6;

function nextGridIndex(current: number, key: string, total: number, columns: number): number | null {
  switch (key) {
    case 'ArrowRight':
      return (current + 1) % total;
    case 'ArrowLeft':
      return (current - 1 + total) % total;
    case 'ArrowDown':
      return (current + columns) % total;
    case 'ArrowUp':
      return (current - columns + total) % total;
    case 'Home':
      return 0;
    case 'End':
      return total - 1;
    default:
      return null;
  }
}

function nextLinearIndex(current: number, key: string, total: number): number | null {
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return (current + 1) % total;
    case 'ArrowLeft':
    case 'ArrowUp':
      return (current - 1 + total) % total;
    case 'Home':
      return 0;
    case 'End':
      return total - 1;
    default:
      return null;
  }
}

/**
 * Interactive Wrenyard themed bot avatar picker:
 * - Top: large live preview with current shape and palette caption
 * - Middle: 6×2 geometric shape grid
 * - Bottom: 10-color circular dot palette
 * Supports keyboard navigation (arrows, Home/End) and screen-reader labels.
 */
export function BotAvatarPicker({
  value,
  onChange,
  previewName,
  showPreview = true,
  disabled = false,
  className,
}: BotAvatarPickerProps) {
  const shapeRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const colorRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const latestRef = useRef(value);
  latestRef.current = value;

  const shapeLabel = BOT_AVATAR_SHAPE_LABELS[value.shape];
  const colorLabel = BOT_AVATAR_PALETTES[value.color].label;

  const selectShape = (shape: BotAvatarShape, focusIndex?: number): void => {
    if (disabled) return;
    const current = latestRef.current;
    if (shape !== current.shape) {
      const next: BotAvatarConfig = { shape, color: current.color };
      latestRef.current = next;
      onChange(next);
    }
    if (focusIndex !== undefined) shapeRefs.current[focusIndex]?.focus();
  };

  const selectColor = (color: BotAvatarColor, focusIndex?: number): void => {
    if (disabled) return;
    const current = latestRef.current;
    if (color !== current.color) {
      const next: BotAvatarConfig = { shape: current.shape, color };
      latestRef.current = next;
      onChange(next);
    }
    if (focusIndex !== undefined) colorRefs.current[focusIndex]?.focus();
  };

  const onShapeKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>): void => {
    const next = nextGridIndex(index, event.key, BOT_AVATAR_SHAPES.length, SHAPE_GRID_COLUMNS);
    if (next === null) return;
    event.preventDefault();
    selectShape(BOT_AVATAR_SHAPES[next]!, next);
  };

  const onColorKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>): void => {
    const next = nextLinearIndex(index, event.key, BOT_AVATAR_COLORS.length);
    if (next === null) return;
    event.preventDefault();
    selectColor(BOT_AVATAR_COLORS[next]!, next);
  };

  return (
    <div data-bot-avatar-picker="" className={cn('flex min-w-0 flex-col gap-3', className)}>
      {showPreview && (
        <div
          data-avatar-picker-preview=""
          className="flex min-w-0 items-center gap-3.5 rounded-lg bg-surface-container-low px-3.5 py-3"
        >
          <BotAvatar
            bot={{ id: 'avatar-preview', avatar: value }}
            size="xl"
            label={`头像预览：${shapeLabel} · ${colorLabel}`}
          />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            {previewName && (
              <span className="truncate text-sm font-semibold text-foreground">{previewName}</span>
            )}
            <span className="truncate text-xs font-medium text-foreground">
              {`${shapeLabel} · ${colorLabel}`}
            </span>
            <span className="truncate text-xs text-muted-foreground">
              选择几何图案与配色，亮暗主题自动适配
            </span>
          </div>
        </div>
      )}

      <div
        role="radiogroup"
        aria-label="选择头像图案"
        data-avatar-shape-grid=""
        className="grid grid-cols-6 gap-1.5"
      >
        {BOT_AVATAR_SHAPE_LIST.map((shape, index) => {
          const selected = value.shape === shape.id;
          return (
            <button
              key={shape.id}
              ref={(node) => { shapeRefs.current[index] = node; }}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={`图案：${shape.label}`}
              title={shape.label}
              tabIndex={selected ? 0 : -1}
              disabled={disabled}
              data-shape-option={shape.id}
              data-selected={selected ? 'true' : undefined}
              onClick={() => selectShape(shape.id)}
              onKeyDown={(event) => onShapeKeyDown(index, event)}
              className={cn(
                'flex h-11 w-full items-center justify-center rounded-lg border transition-colors outline-none',
                'focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-surface-canvas',
                selected
                  ? 'border-primary bg-surface-container'
                  : 'border-transparent bg-surface-container-low/70 hover:bg-surface-container',
                disabled && 'cursor-not-allowed opacity-50',
              )}
            >
              <BotAvatar
                bot={{ id: shape.id, avatar: { shape: shape.id, color: value.color } }}
                size="md"
              />
            </button>
          );
        })}
      </div>

      <div
        role="radiogroup"
        aria-label="选择头像配色"
        data-avatar-color-palette=""
        className="grid grid-cols-5 gap-1.5 min-[360px]:grid-cols-10"
      >
        {BOT_AVATAR_PALETTE_LIST.map((palette, index) => {
          const selected = value.color === palette.id;
          return (
            <button
              key={palette.id}
              ref={(node) => { colorRefs.current[index] = node; }}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={`配色：${palette.label}`}
              title={palette.label}
              tabIndex={selected ? 0 : -1}
              disabled={disabled}
              data-color-option={palette.id}
              data-selected={selected ? 'true' : undefined}
              onClick={() => selectColor(palette.id)}
              onKeyDown={(event) => onColorKeyDown(index, event)}
              className={cn(
                'flex size-8 items-center justify-center justify-self-center rounded-full transition-transform outline-none',
                'hover:scale-105 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-surface-canvas',
                selected && 'ring-2 ring-primary ring-offset-2 ring-offset-surface-canvas',
                disabled && 'cursor-not-allowed opacity-50',
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'block size-5 rounded-full outline-1 -outline-offset-1 outline-foreground/15',
                  palette.swatchClass,
                )}
              />
            </button>
          );
        })}
      </div>
    </div>
  );
}
