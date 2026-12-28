import { webEvidenceUrl } from '../../ticket-evidence';
import { cachedMediaBlob } from './use-evidence-source';
import { apiFetch } from './web-transport';

const VERIFIED_MEDIA_PATH = /^\/api\/(?:evidence|channel-media)\//;

const EXTENSIONS: Record<string, string[]> = {
  'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg'], 'image/webp': ['webp'], 'image/gif': ['gif'], 'image/svg+xml': ['svg'],
  'video/mp4': ['mp4', 'm4v'], 'video/webm': ['webm'], 'video/quicktime': ['mov'],
};

/** Whether the current browser can invoke the native Share Sheet with media files. */
export function canShareMedia(mediaType?: 'image' | 'video'): boolean {
  if (typeof navigator === 'undefined' || typeof File !== 'function') return false;
  if (typeof navigator.canShare !== 'function' || typeof navigator.share !== 'function') return false;
  try {
    const probe = mediaType === 'video'
      ? new File([], 'probe.mp4', { type: 'video/mp4' })
      : new File([], 'probe.png', { type: 'image/png' });
    return navigator.canShare({ files: [probe] });
  } catch {
    return false;
  }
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

/** Open the system share sheet, or download where the browser cannot share this file. */
export async function shareFile(file: File, title: string): Promise<void> {
  if (navigator.canShare?.({ files: [file] })) {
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
