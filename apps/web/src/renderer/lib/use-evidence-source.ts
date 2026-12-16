import { webEvidenceUrl } from '../../ticket-evidence';
import { useEffect, useState } from 'react';
import { pageOrigin } from './connection-profiles';
import { transport, type Target } from './node-transport';
import { apiFetch } from './web-transport';

const isDirect = (target: Target | undefined) => !!target && target.base === pageOrigin && !target.token;

/** Show media from the node that owns the ticket or channel; a node on another origin is fetched and shown as a blob. */
export function useVerifiedMedia(source?: string) {
  const path = source && webEvidenceUrl(source);
  const mediaPath = path && (path.startsWith('/api/evidence/') || path.startsWith('/api/channel-media/')) ? path : undefined;
  const [media, setMedia] = useState<{ path: string; url?: string; failed?: boolean; offline?: boolean }>();
  useEffect(() => {
    const requested = mediaPath;
    if (!requested) return;
    const controller = new AbortController();
    let url: string | undefined;
    let settled = false;
    const show = (target: Target | undefined, offline = false) => {
      if (controller.signal.aborted || settled) return;
      settled = true;
      // The owning node is offline: the caller shows the device-offline notice instead of a broken image.
      if (!target) { setMedia({ path: requested, failed: true, offline }); return; }
      if (isDirect(target)) { setMedia({ path: requested, url: requested }); return; }
      void apiFetch(requested, { signal: controller.signal }).then(async response => {
        if (!response.ok) throw new Error('无法读取验收附件');
        const blob = await response.blob();
        if (!controller.signal.aborted) {
          url = URL.createObjectURL(blob);
          setMedia({ path: requested, url });
        }
      }).catch(() => { if (!controller.signal.aborted) setMedia({ path: requested, failed: true }); });
    }
    const { target, pending, offline } = transport.mediaTarget(requested);
    // A settled pending path without a target was refused because the owning node is offline.
    if (pending) void transport.resolveMedia(requested).then(found => show(found, !found)); else show(target, offline);
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [mediaPath]);
  const current = mediaPath && media?.path === mediaPath ? media : undefined;
  // Before the effect settles, a path the page's own daemon serves renders directly.
  const direct = mediaPath && !current && isDirect(transport.mediaTarget(mediaPath).target);
  return { src: mediaPath ? current?.url ?? (direct ? mediaPath : undefined) : path, failed: !!current && !current.url, offline: current?.offline === true };
}

export function useEvidenceSource(source?: string) {
  return useVerifiedMedia(source).src;
}
