import { useState, type CSSProperties, type SyntheticEvent } from 'react';
import { cn } from 'cn';
import { Spinner } from '../../components/ui/spinner';
import { DEVICE_OFFLINE_NOTICE } from '../../lib/offline-owner';
import { useVerifiedMedia, type VerifiedMediaOptions } from '../../lib/use-evidence-source';

const PORTRAIT_RATIO_THRESHOLD = 0.9;
const PORTRAIT_MAJORITY_RATIO = 0.7;

export type GalleryLayoutMode = 'single' | 'portrait' | 'landscape';

export interface AdaptiveDetailMediaLayout {
  mediaClassName: string;
  mediaStyle?: CSSProperties;
  placeholderClassName: string;
  placeholderStyle?: CSSProperties;
  cardClassName?: string;
  maxHeightClass: string;
}

/**
 * Choose gallery layout mode from the collection's known dimensions:
 * - Single item: centered showcase bounded by viewport height.
 * - Portrait-dominant (>=70% with width/height < 0.9): dense portrait grid.
 * - Landscape-dominant, mixed, or unknown: balanced 2-column desktop / 1-column mobile grid.
 */
export function classifyGalleryLayout(
  items: ReadonlyArray<{ width?: number; height?: number }>,
): GalleryLayoutMode {
  if (items.length <= 1) return 'single';
  let known = 0;
  let portrait = 0;
  for (const item of items) {
    if (item.width && item.width > 0 && item.height && item.height > 0) {
      known++;
      if (item.width / item.height < PORTRAIT_RATIO_THRESHOLD) portrait++;
    }
  }
  return known > 0 && portrait / known >= PORTRAIT_MAJORITY_RATIO ? 'portrait' : 'landscape';
}

export function galleryGridClassName({ mode, count, compact }: {
  mode: GalleryLayoutMode;
  count: number;
  compact: boolean;
}): string {
  if (mode === 'single') return 'grid grid-cols-1 justify-items-center';
  if (compact) {
    return mode === 'portrait' ? 'grid grid-cols-2 gap-2.5' : 'grid grid-cols-1 gap-3';
  }
  if (mode === 'portrait') {
    return count >= 3
      ? 'grid grid-cols-1 gap-3 @[420px]:grid-cols-2 @[720px]:grid-cols-3'
      : 'grid grid-cols-1 gap-3 @[420px]:grid-cols-2';
  }
  return 'grid grid-cols-1 gap-3 @[560px]:grid-cols-2';
}

/**
 * Modern photo-gallery sizing for unified evidence previews:
 * - Never upscales images beyond their known original/decoded pixel width.
 * - Never crops media (`object-contain` throughout, never `object-cover`).
 * - Bounds media height to viewport-safe ceilings so multi-item views show complete cards per screen.
 */
export function adaptiveDetailMediaLayout({ width, height, dimensions, compact, mediaType, mode = 'single' }: {
  width?: number;
  height?: number;
  dimensions?: readonly [number, number];
  compact: boolean;
  mediaType: 'image' | 'video';
  mode?: GalleryLayoutMode;
}): AdaptiveDetailMediaLayout {
  const aspectWidth = dimensions?.[0] && dimensions[0] > 0 ? dimensions[0] : width && width > 0 ? width : undefined;
  const aspectHeight = dimensions?.[1] && dimensions[1] > 0 ? dimensions[1] : height && height > 0 ? height : undefined;
  const hasDimensions = aspectWidth !== undefined && aspectHeight !== undefined;

  const intrinsicWidth = width && width > 0
    ? (dimensions?.[0] && dimensions[0] > 0 ? Math.min(width, dimensions[0]) : width)
    : dimensions?.[0] && dimensions[0] > 0 ? dimensions[0] : undefined;

  const maxHeightClass = mode === 'single'
    ? (compact ? 'max-h-[60dvh]' : 'max-h-[65vh]')
    : compact
      ? 'max-h-[45dvh]'
      : mode === 'portrait'
        ? 'max-h-[44vh]'
        : 'max-h-[40vh]';

  const boundedMaxWidth = intrinsicWidth !== undefined ? `min(100%, ${intrinsicWidth}px)` : undefined;

  const mediaStyle: CSSProperties | undefined = boundedMaxWidth !== undefined
    ? { maxWidth: boundedMaxWidth }
    : undefined;

  const mediaClassName = mediaType === 'video'
    ? cn('mx-auto block h-auto w-auto max-w-full rounded-[3px] bg-surface-container-low object-contain', maxHeightClass)
    : cn('mx-auto block h-auto w-auto max-w-full rounded-[3px] object-contain', maxHeightClass);

  const placeholderClassName = hasDimensions
    ? cn('mx-auto w-full rounded-[3px]', maxHeightClass)
    : cn('w-full rounded-[3px]', mode === 'single' ? (compact ? 'h-48' : 'h-64') : compact ? 'h-36' : 'h-44');

  const placeholderStyle: CSSProperties | undefined = hasDimensions
    ? { aspectRatio: `${aspectWidth} / ${aspectHeight}`, ...(boundedMaxWidth !== undefined ? { maxWidth: boundedMaxWidth } : {}) }
    : undefined;

  const isPortraitSingle = mode === 'single' && hasDimensions && aspectWidth / aspectHeight < PORTRAIT_RATIO_THRESHOLD;
  const cardClassName = mode === 'single'
    ? cn('w-full', !compact && (isPortraitSingle ? 'max-w-md' : 'max-w-4xl'))
    : undefined;

  return { mediaClassName, mediaStyle, placeholderClassName, placeholderStyle, cardClassName, maxHeightClass };
}

/** Each image (including a newly opened dialog) must finish decoding its own source. */
export function useMediaLoad(src?: string) {
  const [result, setResult] = useState<{ src: string; dimensions?: [number, number] }>();
  const current = src && result?.src === src ? result : undefined;
  function onError() {
    if (src) setResult({ src });
  }
  async function onLoad({ currentTarget }: SyntheticEvent<HTMLImageElement | HTMLVideoElement>) {
    if (!src) return;
    if (currentTarget instanceof HTMLVideoElement) {
      setResult({ src, dimensions: [currentTarget.videoWidth, currentTarget.videoHeight] });
      return;
    }
    // A new source can replace this image while decode is pending.
    const isCurrent = () => currentTarget.isConnected && currentTarget.getAttribute('src') === src;
    try {
      await currentTarget.decode();
    } catch {
      if (isCurrent()) onError();
      return;
    }
    if (isCurrent()) setResult({ src, dimensions: [currentTarget.naturalWidth, currentTarget.naturalHeight] });
  }
  return { dimensions: current?.dimensions, failed: !!current && !current.dimensions, onLoad, onError };
}

export function usePreviewMedia(source?: string, width?: 320 | 1080, options?: VerifiedMediaOptions) {
  const deferred = options?.enabled === false && Boolean(source);
  const { src, crossOrigin, originalPath, localUrl, loading, failed, offline, requiresClick } = useVerifiedMedia(source, width, options);
  const media = useMediaLoad(src);
  const unavailable = !deferred && !requiresClick && !loading && (failed || !src || media.failed);
  const error = offline ? DEVICE_OFFLINE_NOTICE : unavailable ? '无法加载预览' : undefined;
  return { ...media, src, crossOrigin, originalPath, localUrl, error, requiresClick, loading: !error && !requiresClick && (deferred || loading || !media.dimensions) };
}

export function MediaLoading({ className, label, style }: { className: string; label?: string; style?: CSSProperties }) {
  return <span role="status" style={style} className={cn('pointer-events-none relative flex items-center justify-center gap-2 overflow-hidden text-xs text-muted-foreground', className)}>
    <span aria-hidden="true" data-slot="skeleton" className="absolute inset-0 animate-pulse bg-muted motion-reduce:animate-none" />
    <Spinner aria-hidden="true" className="relative motion-reduce:animate-none" />
    <span className={label ? 'relative' : 'sr-only'}>{label ?? '正在加载预览…'}</span>
  </span>;
}
