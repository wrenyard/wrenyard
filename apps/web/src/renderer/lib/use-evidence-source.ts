import { webEvidenceUrl } from '../../ticket-evidence';
import { useEffect, useState } from 'react';
import { createRangeChunkStream, registerSwMediaStream } from './authenticated-stream';
import { isLoopback, pageOrigin } from './connection-profiles';
import { transport, type Target } from './node-transport';
import { isNodeOffline } from './offline-owner';
import { apiFetch } from './web-transport';

export interface VerifiedMediaOptions {
  /** Stream media directly over HTTP Range requests when possible, or via authenticated Range streaming for Bearer nodes. Never buffers full videos via `response.blob()`. */
  stream?: boolean;
  /** Defer fetching while false (e.g. off-screen or hidden in `<Activity mode="hidden">`). Defaults to true. */
  enabled?: boolean;
  /** True only after an explicit user play click; required before authenticated/proxied video streaming may start. */
  userInitiated?: boolean;
}

const isDirect = (target: Target | undefined) => !!target && target.base === pageOrigin && !target.token;

function isLoopbackBase(base: string): boolean {
  try {
    const parsed = new URL(base);
    return parsed.protocol === 'http:' && isLoopback(parsed.hostname);
  } catch {
    return false;
  }
}

/** Whether `<video src>` can stream directly under the web CSP without a Service Worker / Range-chunk proxy. */
function canStreamDirectly(target: Target | undefined): boolean {
  if (!target || target.token) return false;
  return target.base === pageOrigin || isLoopbackBase(target.base) || target.base.startsWith('https://');
}

function credentialsForTarget(target: Target): RequestCredentials {
  return target.route === 'local' || target.route === 'lan' ? 'omit' : 'include';
}

function streamUrlFor(path: string, target: Target): { url: string; crossOrigin?: 'anonymous' | 'use-credentials' } {
  if (target.base === pageOrigin) return { url: path };
  const crossOrigin = target.route === 'local' || target.route === 'lan' ? 'anonymous' : 'use-credentials';
  return { url: target.base + path, crossOrigin };
}

/** True when a video target requires authenticated / proxied streaming (no direct `<video src>`) so mount must wait for an explicit play click. */
export function needsClickToStream(source?: string): boolean {
  const path = source && webEvidenceUrl(source);
  if (!path || !(path.startsWith('/api/evidence/') || path.startsWith('/api/channel-media/'))) return false;
  const { target, offline } = transport.mediaTarget(path);
  if (offline) return false;
  return !canStreamDirectly(target);
}

export const MAX_IDLE_ENTRIES = 64;
export const MAX_IDLE_BLOB_BYTES = 64 * 1024 * 1024;
export const MAX_ACTIVE_BLOB_BYTES = 64 * 1024 * 1024;
export const MAX_TOTAL_BLOB_BYTES = 96 * 1024 * 1024;
export const MAX_CONCURRENT_BLOB_FETCHES = 6;

const contentAddressed = /^[^?#]*\/[a-f0-9]{64}(?:[?#]|$)/;
type MediaBlob = { url: string; bytes: number };
type MediaRequest = {
  result: Promise<MediaBlob>;
  users: number;
  controller: AbortController;
  blob?: MediaBlob;
  evictListeners: Set<() => void>;
};
const active = new Map<string, MediaRequest>();
const idle = new Map<string, MediaBlob>();
const blobsByUrl = new Map<string, Blob>();
let activeBytes = 0;
let idleBytes = 0;

// Concurrency queue bounding simultaneous in-flight cross-origin image fetches.
let inflightFetches = 0;
type QueuedFetch = { signal: AbortSignal; run: () => void };
const fetchQueue: QueuedFetch[] = [];

function drainFetchQueue() {
  while (inflightFetches < MAX_CONCURRENT_BLOB_FETCHES && fetchQueue.length > 0) {
    const next = fetchQueue.shift()!;
    if (next.signal.aborted) continue;
    next.run();
  }
}

function scheduleBlobFetch<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      if (signal.aborted) {
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      inflightFetches++;
      void task().then(resolve, reject).finally(() => {
        inflightFetches--;
        drainFetchQueue();
      });
    };
    if (inflightFetches < MAX_CONCURRENT_BLOB_FETCHES) {
      start();
      return;
    }
    const entry: QueuedFetch = { signal, run: start };
    const onAbort = () => {
      const index = fetchQueue.indexOf(entry);
      if (index !== -1) fetchQueue.splice(index, 1);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.run = () => {
      signal.removeEventListener('abort', onAbort);
      start();
    };
    fetchQueue.push(entry);
  });
}

/** Return the in-memory Blob backing an active object URL, avoiding a CSP-gated fetch on `blob:`. */
export function cachedMediaBlob(url: string): Blob | undefined {
  return blobsByUrl.get(url);
}

function revokeMediaBlob(url: string): void {
  blobsByUrl.delete(url);
  URL.revokeObjectURL(url);
}

function trimIdle() {
  while (idle.size > MAX_IDLE_ENTRIES || idleBytes > MAX_IDLE_BLOB_BYTES || (idle.size > 0 && activeBytes + idleBytes > MAX_TOTAL_BLOB_BYTES)) {
    const [oldest, removed] = idle.entries().next().value!;
    idle.delete(oldest);
    idleBytes -= removed.bytes;
    revokeMediaBlob(removed.url);
  }
}

function trimActive(protectKey: string) {
  if (activeBytes <= MAX_ACTIVE_BLOB_BYTES) return;
  for (const [key, entry] of active) {
    if (activeBytes <= MAX_ACTIVE_BLOB_BYTES) break;
    if (key === protectKey || !entry.blob) continue;
    active.delete(key);
    activeBytes -= entry.blob.bytes;
    const { url } = entry.blob;
    entry.blob = undefined;
    revokeMediaBlob(url);
    for (const listener of entry.evictListeners) listener();
    entry.evictListeners.clear();
  }
}

function mediaKey(path: string, target: Target | undefined) {
  return JSON.stringify([transport.workspaceGeneration(), target?.name, target?.base, target?.route, target?.token, path]);
}

async function fetchBlob(path: string, key: string, signal: AbortSignal, priority?: RequestPriority): Promise<MediaBlob> {
  return scheduleBlobFetch(signal, async () => {
    const response = await apiFetch(path, { signal, priority });
    if (!response.ok) throw new Error('无法读取验收附件');
    const blob = await response.blob();
    signal.throwIfAborted();
    if (key !== mediaKey(path, transport.mediaTarget(path).target)) throw new Error('工作区或设备线路已切换');
    const url = URL.createObjectURL(blob);
    blobsByUrl.set(url, blob);
    return { url, bytes: blob.size };
  });
}

function acquireBlob(path: string, key: string, priority?: RequestPriority, onEvict?: () => void) {
  const existing = active.get(key);
  if (existing) {
    existing.users++;
    if (onEvict) existing.evictListeners.add(onEvict);
    // Refresh LRU position among active entries.
    active.delete(key);
    active.set(key, existing);
    return existing;
  }
  const cached = idle.get(key);
  if (cached) {
    idle.delete(key);
    idleBytes -= cached.bytes;
    activeBytes += cached.bytes;
  }
  const controller = new AbortController();
  const result = cached ? Promise.resolve(cached) : fetchBlob(path, key, controller.signal, priority);
  const evictListeners = new Set<() => void>();
  if (onEvict) evictListeners.add(onEvict);
  const request: MediaRequest = { result, users: 1, controller, blob: cached, evictListeners };
  active.set(key, request);
  if (cached) {
    trimIdle();
    trimActive(key);
  }
  // A cancelled request can settle after another preview has started a retry.
  const forget = () => {
    if (active.get(key) === request) {
      if (request.blob) {
        activeBytes -= request.blob.bytes;
        request.blob = undefined;
      }
      active.delete(key);
    }
  };
  if (!cached) void result.then(blob => {
    if (!request.users) { revokeMediaBlob(blob.url); return; }
    request.blob = blob;
    if (active.get(key) === request) {
      activeBytes += blob.bytes;
      trimIdle();
      trimActive(key);
    }
    if (!contentAddressed.test(path)) {
      if (active.get(key) === request) {
        activeBytes -= blob.bytes;
        active.delete(key);
      }
    }
  }, forget);
  return request;
}

function releaseBlob(path: string, key: string, request: MediaRequest, onEvict?: () => void) {
  if (onEvict) request.evictListeners.delete(onEvict);
  if (--request.users) return;
  const { blob } = request;
  if (active.get(key) === request) {
    active.delete(key);
    if (blob) activeBytes -= blob.bytes;
    if (!blob) request.controller.abort();
  }
  if (!blob) return;
  if (blob.bytes > MAX_IDLE_BLOB_BYTES || !contentAddressed.test(path) || key !== mediaKey(path, transport.mediaTarget(path).target)) {
    revokeMediaBlob(blob.url);
    return;
  }
  idle.set(key, blob);
  idleBytes += blob.bytes;
  trimIdle();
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

/** Check whether a media source will require cross-origin loading (not inline `data:` and not same-origin direct). */
export function isCrossOriginMedia(source?: string): boolean {
  const path = source && webEvidenceUrl(source);
  if (!path || !(path.startsWith('/api/evidence/') || path.startsWith('/api/channel-media/'))) return false;
  const { target } = transport.mediaTarget(path);
  return !isDirect(target);
}

/** Check whether the owning node for a verified media path is currently known to be offline, without fetching. */
export function mediaRouteOffline(source?: string): boolean {
  const path = source && webEvidenceUrl(source);
  if (!path || !(path.startsWith('/api/evidence/') || path.startsWith('/api/channel-media/'))) return false;
  return transport.mediaTarget(path).offline === true;
}

/**
 * Show media from the node that owns the ticket or channel.
 * - Cross-origin images use bounded, concurrency-limited Blob caching and defer loading when `enabled` is false.
 * - Streaming media (`stream: true`) verifies target/workspace via `resolveMedia` before exposing a cross-origin
 *   URL, and routes Bearer/non-loopback-HTTP nodes through SW Range proxy or Range-chunked MSE (never full `response.blob()`).
 */
export function useVerifiedMedia(source?: string, width?: 320 | 1080, options?: VerifiedMediaOptions) {
  const stream = options?.stream === true;
  const enabled = options?.enabled !== false;
  const userInitiated = options?.userInitiated === true;
  const path = source && webEvidenceUrl(source);
  const original = path && (path.startsWith('/api/evidence/') || path.startsWith('/api/channel-media/')) ? path : undefined;
  const mediaPath = width && original && /\/[a-f0-9]{64}$/.test(original) ? `${original}?w=${width}` : original;
  const route = mediaPath ? transport.mediaTarget(mediaPath) : undefined;
  const scope = mediaPath && mediaKey(mediaPath, route?.target);
  const [media, setMedia] = useState<{ key: string; url?: string; crossOrigin?: 'anonymous' | 'use-credentials'; failed?: boolean; offline?: boolean; requiresClick?: boolean }>();

  useEffect(() => {
    const requested = mediaPath;
    if (!enabled || !requested || !scope) return;
    let disposed = false;
    const controller = new AbortController();
    let release: (() => void) | undefined;
    const fail = (error: unknown) => {
      if (!disposed) setMedia({ key: scope, failed: true, offline: isNodeOffline(error) });
    };
    const showBlob = (target: Target | undefined, offline = false) => {
      if (disposed) return;
      const key = mediaKey(requested, target);
      if (!target) { setMedia({ key, failed: true, offline }); return; }
      if (isDirect(target)) { setMedia({ key, url: requested }); return; }
      const onEvict = () => {
        if (!disposed) setMedia(current => (current?.key === key ? undefined : current));
      };
      const request = acquireBlob(requested, key, undefined, onEvict);
      release = () => releaseBlob(requested, key, request, onEvict);
      void request.result.then(blob => {
        if (!disposed && request.blob === blob) setMedia({ key, url: blob.url });
      }, fail);
    };
    const showStream = async () => {
      try {
        const initial = transport.mediaTarget(requested);
        // Same-origin non-pending routes stay same-origin; cross-origin or pending routes always verify workspace & generation first.
        const target = (!initial.pending && !initial.offline && isDirect(initial.target))
          ? initial.target
          : await transport.resolveMedia(requested);
        if (disposed) return;
        const currentTarget = transport.mediaTarget(requested).target;
        if (!target) { setMedia({ key: scope, failed: true, offline: true }); return; }
        const key = mediaKey(requested, target);
        if (currentTarget && key !== mediaKey(requested, currentTarget)) {
          setMedia({ key: scope, failed: true, offline: false });
          return;
        }
        if (canStreamDirectly(target)) {
          const direct = streamUrlFor(requested, target);
          setMedia({ key, url: direct.url, crossOrigin: direct.crossOrigin });
          return;
        }
        // Authenticated / non-loopback-HTTP videos must wait for an explicit user play click before registering SW proxies or starting JS Range downloads.
        if (!userInitiated) {
          setMedia({ key, requiresClick: true });
          return;
        }
        // Authenticated / non-loopback-HTTP node: stream via SW Range proxy, falling back only for bounded small clips (never full `response.blob()`).
        const swHandle = await registerSwMediaStream(
          target.base + requested,
          target.token,
          credentialsForTarget(target),
          controller.signal,
        );
        if (disposed) { swHandle?.release(); return; }
        if (swHandle) {
          release = swHandle.release;
          setMedia({ key, url: swHandle.url });
          return;
        }
        const chunkHandle = await createRangeChunkStream(requested, controller.signal);
        if (disposed) { chunkHandle.release(); return; }
        release = chunkHandle.release;
        setMedia({ key, url: chunkHandle.url });
      } catch (error) {
        fail(error);
      }
    };

    if (stream) {
      void showStream();
    } else {
      const { target, pending, offline } = transport.mediaTarget(requested);
      // A settled pending path without a target was refused because the owning node is offline.
      if (pending) void transport.resolveMedia(requested).then(found => showBlob(found, !found), fail);
      else showBlob(target, offline);
    }
    return () => {
      disposed = true;
      controller.abort();
      release?.();
    };
  }, [mediaPath, scope, stream, enabled, userInitiated]);

  const current = enabled && scope && media?.key === scope ? media : undefined;
  // Only same-origin routes render provisionally before effect settlement; cross-origin streaming URLs always await `resolveMedia` verification.
  const direct = enabled && !current && mediaPath && isDirect(route?.target) ? { url: mediaPath } : undefined;
  const src = !enabled ? undefined : mediaPath ? current?.url ?? direct?.url : path;
  const crossOrigin = !enabled ? undefined : mediaPath ? current?.crossOrigin : undefined;
  const offline = current?.offline ?? route?.offline ?? false;
  return {
    src,
    crossOrigin,
    originalPath: mediaPath !== original ? original : undefined,
    localUrl: enabled && (current?.url || direct?.url) && original ? localMediaUrl(original) : undefined,
    loading: enabled && !!mediaPath && !current && !offline && (!src || !!route?.pending),
    failed: enabled && current?.failed === true,
    offline,
    requiresClick: enabled && current?.requiresClick === true,
  };
}

export function useEvidenceSource(source?: string) {
  return useVerifiedMedia(source).src;
}
