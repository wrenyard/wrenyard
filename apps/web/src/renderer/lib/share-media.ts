import { webEvidenceUrl } from '../../ticket-evidence';
import { cachedMediaBlob } from './use-evidence-source';
import { apiFetch } from './web-transport';

const VERIFIED_MEDIA_PATH = /^\/api\/(?:evidence|channel-media)\//;

const EXTENSIONS: Record<string, string[]> = {
  'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg'], 'image/webp': ['webp'], 'image/gif': ['gif'], 'image/svg+xml': ['svg'],
  'video/mp4': ['mp4', 'm4v'], 'video/webm': ['webm'], 'video/quicktime': ['mov'],
};

const MOBILE_UA = /\b(?:Android|iPhone|iPad|iPod|IEMobile|Opera Mini|Mobile)\b/i;
const DESKTOP_UA = /\b(?:Windows NT|Win64|WOW64|Macintosh|Mac OS X|X11|CrOS)\b/i;

/** Whether the current browser is a mobile touch environment where the native Share Sheet saves media. */
export function isMobileTouchDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent ?? '';
  const uaMobile = (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData?.mobile;
  if (uaMobile === true) return true;
  if (MOBILE_UA.test(ua)) return true;
  // iPadOS Safari reports a desktop Macintosh UA while exposing multi-touch capability.
  if (/Macintosh/i.test(ua) && (navigator.maxTouchPoints ?? 0) > 1) return true;
  if (DESKTOP_UA.test(ua) || (/\bLinux\b/i.test(ua) && !/\bAndroid\b/i.test(ua))) return false;
  const coarse = globalThis.matchMedia?.('(pointer: coarse)')?.matches === true;
  const noHover = globalThis.matchMedia?.('(hover: none)')?.matches === true;
  return coarse && noHover;
}

function canNativeShareFile(file: File): boolean {
  if (!isMobileTouchDevice()) return false;
  if (typeof navigator.canShare !== 'function' || typeof navigator.share !== 'function') return false;
  try {
    return navigator.canShare({ files: [file] });
  } catch {
    return false;
  }
}

/** Whether the current mobile touch browser can invoke the native Share Sheet with media files. */
export function canShareMedia(mediaType?: 'image' | 'video'): boolean {
  if (!isMobileTouchDevice() || typeof File !== 'function') return false;
  const probe = mediaType === 'video'
    ? new File([], 'probe.mp4', { type: 'video/mp4' })
    : new File([], 'probe.png', { type: 'image/png' });
  return canNativeShareFile(probe);
}

function decodeDataUrl(src: string): Blob | undefined {
  const match = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(src);
  if (!match) return undefined;
  const [, mime = '', isBase64, payload] = match;
  if (isBase64) {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  return new Blob([decodeURIComponent(payload)], { type: mime });
}

/** Read displayed or remote verified media into a file whose name and type agree, so the system can save it to the photo library. */
export async function readMediaFile(src: string, name: string, signal: AbortSignal, credentials?: RequestCredentials): Promise<File> {
  let blob = cachedMediaBlob(src) ?? (src.startsWith('data:') ? decodeDataUrl(src) : undefined);
  let headerType = '';
  if (!blob) {
    const verifiedPath = webEvidenceUrl(src);
    const response = VERIFIED_MEDIA_PATH.test(verifiedPath)
      ? await apiFetch(verifiedPath, { signal })
      : await fetch(src, credentials ? { signal, credentials } : { signal });
    if (!response.ok) throw new Error(`读取媒体失败（HTTP ${response.status}）`);
    headerType = response.headers.get('content-type') ?? '';
    blob = await response.blob();
  }
  const base = name.replace(/[\\/:*?"<>|]/g, '_').trim() || 'media';
  const extension = /\.([a-z0-9]+)$/i.exec(base)?.[1].toLowerCase() ?? '';
  const declared = (blob.type || headerType).split(';')[0].trim().toLowerCase();
  const type = EXTENSIONS[declared] ? declared
    : Object.keys(EXTENSIONS).find(mime => EXTENSIONS[mime].includes(extension)) ?? declared;
  const expected = EXTENSIONS[type];
  return new File([blob], !expected || expected.includes(extension) ? base : `${base}.${expected[0]}`, { type });
}

/** Open the system share sheet on mobile touch devices, or trigger a direct file download on desktop / unsupported browsers. */
export async function shareFile(file: File, title: string): Promise<void> {
  if (canNativeShareFile(file)) {
    await navigator.share({ files: [file], title });
    return;
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  document.body.append(link);
  link.click();
  link.remove();
  // Mobile browsers can still be reading the URL after the click returns.
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}
