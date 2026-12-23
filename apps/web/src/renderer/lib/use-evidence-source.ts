import { webEvidenceUrl } from '../../ticket-evidence';
import { useEffect, useState } from 'react';
import { pageOrigin } from './connection-profiles';
import { transport, type Target } from './node-transport';
import { isNodeOffline } from './offline-owner';
import { apiFetch } from './web-transport';

const isDirect = (target: Target | undefined) => !!target && target.base === pageOrigin && !target.token;

const maxEntries = 64;
const maxBytes = 128 * 1024 * 1024;
const contentAddressed = /^[^?#]*\/[a-f0-9]{64}(?:[?#]|$)/;
type MediaBlob = { url: string; bytes: number };
type MediaRequest = { result: Promise<MediaBlob>; users: number; controller: AbortController; blob?: MediaBlob };
const active = new Map<string, MediaRequest>();
// Only idle URLs are evictable. A mounted image or video still owns its URL.
const idle = new Map<string, MediaBlob>();
const blobsByUrl = new Map<string, Blob>();
let idleBytes = 0;

/** Return the in-memory Blob backing an active object URL, avoiding a CSP-gated fetch on `blob:`. */
export function cachedMediaBlob(url: string): Blob | undefined {
  return blobsByUrl.get(url);
}

function revokeMediaBlob(url: string): void {
  blobsByUrl.delete(url);
  URL.revokeObjectURL(url);
}

function mediaKey(path: string, target: Target | undefined) {
  return JSON.stringify([transport.workspaceGeneration(), target?.name, target?.base, target?.route, target?.token, path]);
}

async function fetchBlob(path: string, key: string, signal: AbortSignal, priority?: RequestPriority): Promise<MediaBlob> {
  const response = await apiFetch(path, { signal, priority });
  if (!response.ok) throw new Error('无法读取验收附件');
  const blob = await response.blob();
  signal.throwIfAborted();
  if (key !== mediaKey(path, transport.mediaTarget(path).target)) throw new Error('工作区或设备线路已切换');
  const url = URL.createObjectURL(blob);
  blobsByUrl.set(url, blob);
  return { url, bytes: blob.size };
}

function acquireBlob(path: string, key: string, priority?: RequestPriority) {
  const existing = active.get(key);
  if (existing) {
    existing.users++;
    return existing;
  }
  const cached = idle.get(key);
  if (cached) {
    idle.delete(key);
    idleBytes -= cached.bytes;
  }
  const controller = new AbortController();
  const result = cached ? Promise.resolve(cached) : fetchBlob(path, key, controller.signal, priority);
  const request: MediaRequest = { result, users: 1, controller, blob: cached };
  active.set(key, request);
  // A cancelled request can settle after another preview has started a retry.
  const forget = () => { if (active.get(key) === request) active.delete(key); };
  if (!cached) void result.then(blob => {
    if (!request.users) { revokeMediaBlob(blob.url); return; }
    request.blob = blob;
    if (!contentAddressed.test(path)) forget();
  }, forget);
  return request;
}

function releaseBlob(path: string, key: string, request: MediaRequest) {
  if (--request.users) return;
  const { blob } = request;
  if (active.get(key) === request) {
    active.delete(key);
    if (!blob) request.controller.abort();
  }
  if (!blob) return;
  if (blob.bytes > maxBytes || !contentAddressed.test(path) || key !== mediaKey(path, transport.mediaTarget(path).target)) {
    revokeMediaBlob(blob.url);
    return;
  }
  idle.set(key, blob);
  idleBytes += blob.bytes;
  while (idle.size > maxEntries || idleBytes > maxBytes) {
    const [oldest, removed] = idle.entries().next().value!;
    idle.delete(oldest);
    idleBytes -= removed.bytes;
    revokeMediaBlob(removed.url);
  }
}

/** Warm the same URL a thumbnail will use, without looking up an unknown owner. */
export function prefetchEvidenceImage(path: string) {
  if (!path.startsWith('/api/evidence/') || !contentAddressed.test(path)) return;
  const { target, pending, offline } = transport.mediaTarget(path);
  if (!target || pending || offline) return;
  if (isDirect(target)) {
    const image = new Image();
    image.fetchPriority = 'low';
    image.src = path;
    return;
  }
  const key = mediaKey(path, target);
  if (active.has(key) || idle.has(key)) return;
  const request = acquireBlob(path, key, 'low');
  const release = () => releaseBlob(path, key, request);
  void request.result.then(release, release);
}

/** Only a resolved loopback route can be opened without the transport's credentials. */
export function localMediaUrl(path: string) {
  const { target, pending, offline } = transport.mediaTarget(path);
  if (pending || offline || target?.route !== 'local' || target.token) return undefined;
  return target.base === pageOrigin ? path : target.base + path;
}

/** Show media from the node that owns the ticket or channel; a node on another origin is fetched and shown as a blob. */
export function useVerifiedMedia(source?: string, width?: 320 | 1080) {
  const path = source && webEvidenceUrl(source);
  const original = path && (path.startsWith('/api/evidence/') || path.startsWith('/api/channel-media/')) ? path : undefined;
  const mediaPath = width && original && /\/[a-f0-9]{64}$/.test(original) ? `${original}?w=${width}` : original;
  const route = mediaPath ? transport.mediaTarget(mediaPath) : undefined;
  const scope = mediaPath && mediaKey(mediaPath, route?.target);
  const [media, setMedia] = useState<{ key: string; url?: string; failed?: boolean; offline?: boolean }>();
  useEffect(() => {
    const requested = mediaPath;
    if (!requested || !scope) return;
    let disposed = false;
    let release: (() => void) | undefined;
    const fail = (error: unknown) => {
      if (!disposed) setMedia({ key: scope, failed: true, offline: isNodeOffline(error) });
    };
    const show = (target: Target | undefined, offline = false) => {
      if (disposed) return;
      const key = mediaKey(requested, target);
      // The owning node is offline: the caller shows the device-offline notice instead of a broken image.
      if (!target) { setMedia({ key, failed: true, offline }); return; }
      if (isDirect(target)) { setMedia({ key, url: requested }); return; }
      const request = acquireBlob(requested, key);
      release = () => releaseBlob(requested, key, request);
      void request.result.then(blob => {
        if (!disposed) setMedia({ key, url: blob.url });
      }, fail);
    };
    const { target, pending, offline } = transport.mediaTarget(requested);
    // A settled pending path without a target was refused because the owning node is offline.
    if (pending) void transport.resolveMedia(requested).then(found => show(found, !found), fail); else show(target, offline);
    return () => { disposed = true; release?.(); };
  }, [mediaPath, scope]);
  const current = scope && media?.key === scope ? media : undefined;
  // A same-origin fallback can render immediately, but it is provisional until the owner resolves.
  const src = mediaPath ? current?.url ?? (!current && isDirect(route?.target) ? mediaPath : undefined) : path;
  const offline = current?.offline ?? route?.offline ?? false;
  return {
    src,
    originalPath: mediaPath !== original ? original : undefined,
    localUrl: current?.url && original ? localMediaUrl(original) : undefined,
    loading: !!mediaPath && !current && !offline && (!src || !!route?.pending),
    failed: current?.failed === true,
    offline,
  };
}

export function useEvidenceSource(source?: string) {
  return useVerifiedMedia(source).src;
}
