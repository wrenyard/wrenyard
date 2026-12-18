import { webEvidenceUrl } from '../../ticket-evidence';
import { useEffect, useState } from 'react';
import { pageOrigin } from './connection-profiles';
import { transport, type Target } from './node-transport';
import { isNodeOffline } from './offline-owner';
import { apiFetch } from './web-transport';

const isDirect = (target: Target | undefined) => !!target && target.base === pageOrigin && !target.token;

/** Only a resolved loopback route can be opened without the transport's credentials. */
export function localMediaUrl(path: string) {
  const { target, pending, offline } = transport.mediaTarget(path);
  if (pending || offline || target?.route !== 'local' || target.token) return undefined;
  return target.base === pageOrigin ? path : target.base + path;
}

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
    const fail = (error: unknown) => {
      if (!controller.signal.aborted) setMedia({ path: requested, failed: true, offline: isNodeOffline(error) });
    };
    const show = (target: Target | undefined, offline = false) => {
      if (controller.signal.aborted) return;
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
      }).catch(fail);
    }
    const { target, pending, offline } = transport.mediaTarget(requested);
    // A settled pending path without a target was refused because the owning node is offline.
    if (pending) void transport.resolveMedia(requested).then(found => show(found, !found), fail); else show(target, offline);
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [mediaPath]);
  const current = mediaPath && media?.path === mediaPath ? media : undefined;
  // A same-origin fallback can render immediately, but it is provisional until the owner resolves.
  const route = mediaPath && !current ? transport.mediaTarget(mediaPath) : undefined;
  const src = mediaPath ? current?.url ?? (isDirect(route?.target) ? mediaPath : undefined) : path;
  const offline = current?.offline ?? route?.offline ?? false;
  return {
    src,
    localUrl: current?.url ? localMediaUrl(current.path) : undefined,
    loading: !!mediaPath && !current && !offline && (!src || !!route?.pending),
    failed: current?.failed === true,
    offline,
  };
}

export function useEvidenceSource(source?: string) {
  return useVerifiedMedia(source).src;
}
