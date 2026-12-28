/**
 * Full-window image lightbox over the images registered in `lightbox-store`:
 * ← and → move through the images of one turn as they are shown. The image
 * loads at original resolution when a session file backs it, with the
 * thumbnail's preview shown until then.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { ChevronLeft, ChevronRight, Copy, ExternalLink, FolderOpen, X } from 'lucide-react';
import { cn } from 'cn';
import { ImageViewer } from '@/renderer/components/image-viewer';
import { Button } from '@/renderer/components/ui/button';
import { Spinner } from '@/renderer/components/ui/spinner';
import { toast } from '@/renderer/lib/notify';
import { DEVICE_OFFLINE_NOTICE } from '@/renderer/lib/offline-owner';
import { getSessionBridge } from '@/renderer/lib/session';
import { cachedMediaBlob, useVerifiedMedia } from '@/renderer/lib/use-evidence-source';
import { LocalMediaLink } from './local-media-link';
import { ShareMediaButton } from './share-media-button';
import { lightboxState, setLightboxState, subscribeLightbox, type LightboxItem, type LightboxState } from './lightbox-store';

const REVEAL_LABEL = navigator.userAgent.includes('Mac') ? '在访达中显示' : '在文件管理器中显示';

/** Keep the preview visible while fetching the selected original; videos stream directly without Blob buffering. */
function useOriginal(item: LightboxItem): {
  src: string;
  crossOrigin?: 'anonymous' | 'use-credentials';
  localUrl?: string;
  loading: boolean;
  failed: boolean;
  offline: boolean;
} {
  const verified = useVerifiedMedia(item.originalPath, undefined, { stream: item.mediaType === 'video', userInitiated: true });
  const [original, setOriginal] = useState<{ key: string; src?: string }>({ key: '' });
  const key = item.media === undefined ? '' : `${item.media.sessionId}\u0000${item.media.path}`;
  useEffect(() => {
    if (item.media === undefined) return;
    let cancelled = false;
    void getSessionBridge().readOriginalMedia(item.media).then(
      (src) => { if (!cancelled) setOriginal({ key, ...(src === undefined ? {} : { src }) }); },
      () => { if (!cancelled) setOriginal({ key }); },
    );
    return () => { cancelled = true; };
  }, [key]);
  if (item.media === undefined) {
    const src = verified.src ?? (item.originalPath && item.mediaType === 'video' ? '' : item.src);
    return {
      src,
      crossOrigin: verified.crossOrigin,
      localUrl: verified.localUrl ?? item.localUrl,
      loading: verified.loading,
      failed: verified.failed,
      offline: verified.offline,
    };
  }
  if (original.key !== key) return { src: item.src, loading: true, failed: false, offline: false };
  return { src: original.src ?? item.src, loading: false, failed: original.src === undefined, offline: false };
}

function LightboxView({ current }: { current: LightboxState }) {
  const item = current.items[current.index]!;
  const { src, crossOrigin, localUrl, loading, failed, offline } = useOriginal(item);
  const [videoError, setVideoError] = useState<string>();
  const [loaded, setLoaded] = useState<string>();
  const count = current.items.length;
  const close = useCallback((): void => {
    setLightboxState(null);
    current.trigger.focus();
  }, [current.trigger]);
  const go = useCallback((delta: number): void => {
    const index = current.index + delta;
    if (index < 0 || index >= count) return;
    setLightboxState({ ...current, index });
  }, [current, count]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close();
      else if (event.key === 'ArrowLeft') go(-1);
      else if (event.key === 'ArrowRight') go(1);
      else return;
      // The lightbox owns these keys while open.
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [close, go]);

  const media = item.media;
  const shareSource = item.originalPath && !cachedMediaBlob(src) ? item.originalPath : src;
  const run = (action: (request: { sessionId: string; path: string }) => Promise<void>, done?: string): void => {
    if (media === undefined) return;
    void action(media).then(
      () => { if (done !== undefined) toast(done); },
      (error: unknown) => toast(error instanceof Error ? error.message : String(error), { level: 'error' }),
    );
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={item.name}
      data-open=""
      className="group/lightbox fixed inset-0 z-50 flex flex-col bg-background/95 pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]"
    >
      <div className="flex shrink-0 items-center gap-3 px-4 py-2">
        <span className="min-w-0 truncate text-sm font-medium">{item.name}</span>
        {count > 1 && <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{current.index + 1} / {count}</span>}
        {loading && <Spinner className="size-3.5 text-muted-foreground" />}
        <span className="flex-1" />
        {media !== undefined && (
          <>
            <Button variant="ghost" size="icon-sm" aria-label="复制图片" title="复制图片"
              onClick={() => run((request) => getSessionBridge().copyMedia(request), '已复制图片')}>
              <Copy />
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label={REVEAL_LABEL} title={REVEAL_LABEL}
              onClick={() => run((request) => getSessionBridge().revealMedia(request))}>
              <FolderOpen />
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label="用默认应用打开" title="用默认应用打开"
              onClick={() => run((request) => getSessionBridge().openMedia(request))}>
              <ExternalLink />
            </Button>
          </>
        )}
        {!media && localUrl && loaded === src && <LocalMediaLink href={localUrl} />}
        {!loading && !failed && loaded === src && (
          <ShareMediaButton
            key={`${current.index}-${shareSource}`}
            src={shareSource}
            name={item.name}
            mediaType={item.mediaType ?? 'image'}
            credentials={crossOrigin === 'use-credentials' ? 'include' : undefined}
            className="size-11"
          />
        )}
        <Button variant="ghost" size="icon-sm" className="size-11" aria-label="关闭" title="关闭" onClick={close}>
          <X />
        </Button>
      </div>
      <div className="relative flex min-h-0 flex-1 p-6 pt-0" onClick={event => { if (event.target === event.currentTarget) close(); }}
        onLoadCapture={() => setLoaded(src)} onErrorCapture={() => setLoaded(undefined)}>
        {item.mediaType === 'video'
          ? failed || (src && videoError === src)
            ? <p role="alert" className="grid size-full place-items-center text-sm text-muted-foreground">{offline ? DEVICE_OFFLINE_NOTICE : '视频无法加载'}</p>
            : src
              ? <video key={`${current.index}-${src}`} src={src} crossOrigin={crossOrigin} aria-label={item.name} controls autoPlay playsInline className="m-auto max-h-full max-w-full" onLoadedMetadata={() => setLoaded(src)} onError={() => { setVideoError(src); setLoaded(undefined); }} />
              : <div className="grid size-full place-items-center"><Spinner className="size-5 text-muted-foreground" /></div>
          : <ImageViewer key={`${current.index}`} src={src} alt={item.name} onBackdropClick={close} />}
        {[-1, 1].map((delta) => {
          const target = current.index + delta;
          if (target < 0 || target >= count) return null;
          const Icon = delta < 0 ? ChevronLeft : ChevronRight;
          return (
            <Button
              key={delta}
              variant="secondary"
              size="icon"
              aria-label={delta < 0 ? '上一张' : '下一张'}
              title={delta < 0 ? '上一张' : '下一张'}
              className={cn(
                'absolute top-1/2 size-11 -translate-y-1/2 rounded-md border-border bg-popover shadow-(--shadow-popover) transition-opacity sm:opacity-0 sm:group-hover/lightbox:opacity-100 focus-visible:opacity-100',
                delta < 0 ? 'left-4' : 'right-4',
              )}
              onClick={() => go(delta)}
            >
              <Icon />
            </Button>
          );
        })}
      </div>
    </div>
  );
}

/** Mounted once per window; renders the open lightbox. */
export function LightboxHost() {
  const current = useSyncExternalStore(subscribeLightbox, lightboxState);
  return current === null ? null : <LightboxView current={current} />;
}
