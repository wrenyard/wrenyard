import { useEffect, useRef, useState } from 'react';
import { Download, Share } from 'lucide-react';
import { cn } from 'cn';
import { toast } from '@/renderer/lib/notify';
import { canShareMedia, readMediaFile, shareFile } from '@/renderer/lib/share-media';
import { Spinner } from './ui/spinner';

export interface ShareMediaButtonProps {
  src: string;
  name: string;
  mediaType?: 'image' | 'video';
  credentials?: RequestCredentials;
  /** Appends a subject to the accessible label (e.g. "保存 · clip.mp4") for disambiguation inside galleries. */
  subject?: string;
  size?: 'icon-xs' | 'icon-sm' | 'icon';
  className?: string;
}

const SIZE_CLASSES: Record<NonNullable<ShareMediaButtonProps['size']>, string> = {
  'icon-xs': 'size-6 [&_svg:not([class*="size-"])]:size-[13px]',
  'icon-sm': 'size-7 [&_svg:not([class*="size-"])]:size-3.5',
  icon: 'size-8 [&_svg:not([class*="size-"])]:size-4',
};

/** Shares or saves one media source using the platform-native action (Share Sheet where supported, direct download otherwise). */
export function ShareMediaButton({
  src,
  name,
  mediaType,
  credentials,
  subject,
  size = 'icon-sm',
  className,
}: ShareMediaButtonProps) {
  const [busy, setBusy] = useState(false);
  const prepared = useRef<File>(undefined);
  const request = useRef<AbortController>(undefined);
  const nativeShare = canShareMedia(mediaType);
  const actionLabel = nativeShare ? '分享' : '保存';
  const ariaLabel = subject ? `${actionLabel} · ${subject}` : actionLabel;

  useEffect(() => () => {
    request.current?.abort();
    prepared.current = undefined;
  }, [src, name, credentials]);

  const share = async (): Promise<void> => {
    const controller = new AbortController();
    request.current = controller;
    const retry = prepared.current !== undefined;
    setBusy(true);
    try {
      prepared.current ??= await readMediaFile(src, name, controller.signal, credentials);
      controller.signal.throwIfAborted();
      await shareFile(prepared.current, name);
    } catch (error) {
      const reason = error instanceof Error ? error.name : '';
      if (controller.signal.aborted || reason === 'AbortError') return;
      // A long download outlives the tap that allows sharing; the prepared file is shared by the next tap.
      if (reason === 'NotAllowedError' && !retry && prepared.current) toast('文件已准备好，请再次点击分享');
      else toast(`${actionLabel}失败：${error instanceof Error ? error.message : String(error)}`, { level: 'error' });
    } finally {
      if (request.current === controller) setBusy(false);
    }
  };

  return (
    <button
      type="button"
      className={cn(
        'inline-flex shrink-0 cursor-pointer items-center justify-center rounded-md text-sm font-medium transition-colors outline-none select-none hover:bg-surface-container/80 hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/30 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0',
        SIZE_CLASSES[size],
        className,
      )}
      aria-label={ariaLabel}
      title={actionLabel}
      aria-busy={busy}
      disabled={busy}
      data-media-save-action={nativeShare ? 'share' : 'download'}
      onClick={() => void share()}
    >
      {busy ? <Spinner /> : nativeShare ? <Share aria-hidden="true" /> : <Download aria-hidden="true" />}
    </button>
  );
}
