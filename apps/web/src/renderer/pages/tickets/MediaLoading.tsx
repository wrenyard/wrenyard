import { useState, type SyntheticEvent } from 'react';
import { cn } from 'cn';
import { Spinner } from '../../components/ui/spinner';
import { DEVICE_OFFLINE_NOTICE } from '../../lib/offline-owner';
import { useVerifiedMedia } from '../../lib/use-evidence-source';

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

export function usePreviewMedia(source?: string, width?: 320 | 1080) {
  const { src, originalPath, localUrl, loading, failed, offline } = useVerifiedMedia(source, width);
  const media = useMediaLoad(src);
  const unavailable = !loading && (failed || !src || media.failed);
  const error = offline ? DEVICE_OFFLINE_NOTICE : unavailable ? '无法加载预览' : undefined;
  return { ...media, src, originalPath, localUrl, error, loading: !error && (loading || !media.dimensions) };
}

export function MediaLoading({ className, label }: { className: string; label?: string }) {
  return <span role="status" className={cn('pointer-events-none relative flex items-center justify-center gap-2 overflow-hidden text-xs text-muted-foreground', className)}>
    <span aria-hidden="true" data-slot="skeleton" className="absolute inset-0 animate-pulse bg-muted motion-reduce:animate-none" />
    <Spinner aria-hidden="true" className="relative motion-reduce:animate-none" />
    <span className={label ? 'relative' : 'sr-only'}>{label ?? '正在加载预览…'}</span>
  </span>;
}
