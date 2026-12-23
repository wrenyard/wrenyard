import { useEffect, useRef, useState } from 'react';
import { Share2 } from 'lucide-react';
import { toast } from '@/renderer/lib/notify';
import { readMediaFile, shareFile } from '@/renderer/lib/share-media';
import { Button } from './ui/button';
import { Spinner } from './ui/spinner';

/** Shares one media source; mount it with a key per source so leaving the media cancels its download. */
export function ShareMediaButton({ src, name }: { src: string; name: string }) {
  const [busy, setBusy] = useState(false);
  const prepared = useRef<File>(undefined);
  const request = useRef<AbortController>(undefined);
  useEffect(() => () => request.current?.abort(), []);

  const share = async (): Promise<void> => {
    const controller = new AbortController();
    request.current = controller;
    const retry = prepared.current !== undefined;
    setBusy(true);
    try {
      prepared.current ??= await readMediaFile(src, name, controller.signal);
      controller.signal.throwIfAborted();
      await shareFile(prepared.current, name);
    } catch (error) {
      const reason = error instanceof Error ? error.name : '';
      if (controller.signal.aborted || reason === 'AbortError') return;
      // A long download outlives the tap that allows sharing; the prepared file is shared by the next tap.
      if (reason === 'NotAllowedError' && !retry && prepared.current) toast('文件已准备好，请再次点击分享');
      else toast(`分享失败：${error instanceof Error ? error.message : String(error)}`, { level: 'error' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Button variant="ghost" size="icon-sm" className="size-11" aria-label="分享" title="分享" aria-busy={busy} disabled={busy}
      onClick={() => void share()}>
      {busy ? <Spinner /> : <Share2 />}
    </Button>
  );
}
