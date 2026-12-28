import { apiFetch } from './web-transport';

const MEDIA_STREAM_PREFIX = '/__wy_media_stream/';
const SW_REGISTER_TIMEOUT_MS = 500;
export const RANGE_STREAM_CHUNK_BYTES = 1024 * 1024;
const EVIDENCE_MEDIA_PATH = /^\/api\/evidence\/[A-Z][A-Z0-9]+-\d+\/[a-f0-9]{64}$/;
const CHANNEL_MEDIA_PATH = /^\/api\/channel-media\/[A-Za-z0-9_-]{1,64}\/[^/]+\/[a-f0-9]{64}$/;
const MESH_NODE_PREFIX = /^\/n\/([^/]+)(\/api\/(?:evidence|channel-media)\/.+)$/;

export interface AuthenticatedStreamHandle {
  url: string;
  release: () => void;
}

const activeSwStreams = new Map<string, ServiceWorker>();
let pageHideInstalled = false;

function postRevoke(controller: ServiceWorker | null | undefined, id: string): void {
  const target = (typeof navigator !== 'undefined' ? navigator.serviceWorker?.controller : undefined) ?? controller;
  try {
    target?.postMessage({ type: 'wy.media.revoke', id });
  } catch { /* ignore */ }
}

function ensurePageHideRevoke(): void {
  if (pageHideInstalled || typeof window === 'undefined') return;
  pageHideInstalled = true;
  window.addEventListener('pagehide', () => {
    for (const [id, controller] of activeSwStreams) postRevoke(controller, id);
    activeSwStreams.clear();
  });
}

function randomStreamId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** Validate that a proxy target is strictly an evidence or channel media URL (optionally behind a `/n/<node>` mesh prefix). */
export function isVerifiedMediaStreamUrl(rawUrl: string): boolean {
  if (!rawUrl || rawUrl.length > 2048 || /[\r\n\0\\]/.test(rawUrl)) return false;
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { return false; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  const rawPathStart = rawUrl.indexOf('/', rawUrl.indexOf('://') + 3);
  const rawPath = rawPathStart === -1 ? '' : rawUrl.slice(rawPathStart);
  if (rawPath !== parsed.pathname) return false;
  for (const segment of parsed.pathname.split('/').slice(1)) {
    let decoded: string;
    try { decoded = decodeURIComponent(segment); } catch { return false; }
    if (!decoded || decoded === '.' || decoded === '..' || /[/\\\0]/.test(decoded)) return false;
  }
  let mediaPath = parsed.pathname;
  const mesh = MESH_NODE_PREFIX.exec(mediaPath);
  if (mesh) {
    if (decodeURIComponent(mesh[1]!).includes(':')) return false;
    mediaPath = mesh[2]!;
  }
  return EVIDENCE_MEDIA_PATH.test(mediaPath) || CHANNEL_MEDIA_PATH.test(mediaPath);
}

/**
 * Register a verified authenticated media endpoint with the active Service Worker so `<video>`
 * streams directly from `/__wy_media_stream/<id>` using native HTTP Range requests.
 */
export async function registerSwMediaStream(
  targetUrl: string,
  token: string,
  credentials: RequestCredentials,
  signal: AbortSignal,
): Promise<AuthenticatedStreamHandle | undefined> {
  if (typeof navigator === 'undefined') return undefined;
  const controller = navigator.serviceWorker?.controller;
  if (!controller || typeof MessageChannel === 'undefined') return undefined;
  if (!isVerifiedMediaStreamUrl(targetUrl)) return undefined;
  signal.throwIfAborted();
  ensurePageHideRevoke();
  const id = randomStreamId();
  let posted = false;
  activeSwStreams.set(id, controller);
  const registered = await new Promise<boolean>(resolve => {
    const channel = new MessageChannel();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      channel.port1.onmessage = null;
      resolve(ok);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), SW_REGISTER_TIMEOUT_MS);
    signal.addEventListener('abort', onAbort, { once: true });
    channel.port1.onmessage = event => finish(Boolean((event.data as { ok?: unknown } | undefined)?.ok));
    try {
      controller.postMessage({ type: 'wy.media.register', id, url: targetUrl, token, credentials }, [channel.port2]);
      posted = true;
    } catch {
      finish(false);
    }
  });
  if (!registered || signal.aborted) {
    activeSwStreams.delete(id);
    // Always revoke when a register message was sent, even on timeout or unmount before confirmation,
    // so a delayed registration cannot linger in the Service Worker.
    if (posted) postRevoke(controller, id);
    return undefined;
  }
  return {
    url: `${MEDIA_STREAM_PREFIX}${id}`,
    release: () => {
      activeSwStreams.delete(id);
      postRevoke(controller, id);
    },
  };
}

function parseContentRange(header: string | null): { start: number; end: number; total: number } | undefined {
  if (!header) return undefined;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim());
  if (!match) return undefined;
  return { start: Number(match[1]), end: Number(match[2]), total: Number(match[3]) };
}

async function readBoundedBytes(response: Response, maxBytes: number, signal: AbortSignal): Promise<Uint8Array | undefined> {
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    return buffer.byteLength <= maxBytes ? new Uint8Array(buffer) : undefined;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Fallback authenticated video loader when the Service Worker proxy is unavailable.
 * Only plays small clips that fit completely inside a single bounded Range request; larger videos
 * fail explicitly rather than feeding raw MP4 slices to MediaSource or buffering full files into RAM.
 */
export async function createRangeChunkStream(
  path: string,
  signal: AbortSignal,
  chunkBytes = RANGE_STREAM_CHUNK_BYTES,
): Promise<AuthenticatedStreamHandle> {
  const firstResponse = await apiFetch(path, { signal, headers: { Range: `bytes=0-${chunkBytes - 1}` } });
  if (!firstResponse.ok) throw new Error('无法读取验收附件');
  const contentType = firstResponse.headers.get('content-type') || 'video/mp4';
  const range = parseContentRange(firstResponse.headers.get('content-range'));
  const contentLength = Number(firstResponse.headers.get('content-length'));
  const totalBytes = range?.total ?? (Number.isFinite(contentLength) && contentLength > 0 ? contentLength : undefined);

  // Larger videos require Service Worker Range proxying; fail fast without reading the body or falling back to full-file Blob.
  const exceedsBound = (range !== undefined && range.end + 1 < range.total)
    || (totalBytes !== undefined && totalBytes > chunkBytes);
  if (exceedsBound) {
    await firstResponse.body?.cancel().catch(() => {});
    throw new Error('当前浏览器环境不支持带令牌节点的流式视频播放');
  }

  const firstBytes = await readBoundedBytes(firstResponse, chunkBytes, signal);
  signal.throwIfAborted();
  if (!firstBytes) throw new Error('当前浏览器环境不支持带令牌节点的流式视频播放');

  const completeInFirstChunk = range !== undefined
    ? range.end + 1 >= range.total
    : firstResponse.status === 200;
  if (!completeInFirstChunk) {
    throw new Error('当前浏览器环境不支持带令牌节点的流式视频播放');
  }

  const url = URL.createObjectURL(new Blob([firstBytes as BlobPart], { type: contentType }));
  return { url, release: () => URL.revokeObjectURL(url) };
}
