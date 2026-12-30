import { createHash } from 'node:crypto';
import { constants, realpathSync, statSync } from 'node:fs';
import { open, realpath, stat, type FileHandle } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { extname, join } from 'node:path';
import { resolveWrenyardAttachmentsDir } from './paths.ts';
import { thumbnail } from './thumbnail.ts';

/** A regular file whose real path is exactly `file`: no symbolic link sits on it or on the segments below the resolved `root`. */
function realFileBelow(root: string, ...parts: string[]): string | null {
  try {
    const file = join(realpathSync(root), ...parts);
    return realpathSync(file) === file && statSync(file).isFile() ? file : null;
  } catch { return null; }
}

// New attachments live below the state root; one that is missing there is read
// from the workspace tickets directory, which is no longer written to.
export function ticketAttachmentPath(workspace: string, key: string, relativePath: string) {
  const parts = relativePath.split('/');
  if (!/^[A-Z][A-Z0-9]{1,9}-[1-9]\d*$/.test(key) || parts.length !== 3 || parts[0] !== 'attachments' || parts[1] !== key ||
      !/^[a-f0-9]{8}-[^/\\:\p{Cc}]+$/u.test(parts[2]!)) return null;
  try {
    return realFileBelow(resolveWrenyardAttachmentsDir(workspace), key, parts[2]!) ?? realFileBelow(workspace, 'tickets', ...parts);
  } catch { return null; }
}

function evidenceParts(key: string, uri: string) {
  const prefix = `state://evidence/${key}/`;
  if (!uri.startsWith(prefix) || !/^[A-Z][A-Z0-9]+-\d+$/.test(key)) return null;
  const parts = uri.slice(prefix.length).split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[\\:\0]/.test(part))) return null;
  return parts;
}

export function evidencePathSync(root: string, key: string, uri: string) {
  const parts = evidenceParts(key, uri);
  return parts && realFileBelow(root, 'evidence', key, ...parts);
}

export async function evidencePath(root: string, key: string, uri: string) {
  const parts = evidenceParts(key, uri);
  if (!parts) return null;
  const path = join(await realpath(root), 'evidence', key, ...parts);
  if (await realpath(path) !== path || !(await stat(path)).isFile()) return null;
  return path;
}

export function evidenceMime(path: string, kind: string) {
  const types: Record<string, string> = { '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.png': 'image/png', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mp4': 'video/mp4', '.txt': 'text/plain' };
  const mime = types[extname(path).toLowerCase()];
  return mime?.startsWith(kind === 'video' ? 'video/' : kind === 'text' ? 'text/' : 'image/') ? mime : undefined;
}

type VerifiedMedia = { path: string; isCurrent(): boolean } & (
  | { mime: string; digest: string; bytes?: number; downloadName?: string; inlineName?: string }
  // A linked prototype is a live workspace file, without a stored content digest.
  | { mime: 'text/html'; digest: null; bytes: number; downloadName: string }
);

function contentDisposition(disposition: 'attachment' | 'inline', rawName: string) {
  const sanitized = rawName.replace(/[/\\\p{Cc}]/gu, '_').trim();
  if (!sanitized) return disposition;
  const ascii = sanitized.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(sanitized).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

// Chromium requests single byte ranges when probing metadata and seeking.
function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2]) || !size) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { start, end } : null;
}

const verifiedLimit = 1024;

export function createVerifiedEvidenceHandler(resolveMedia: (url: string) => Promise<VerifiedMedia | null>) {
  // A seek can reuse the digest only while the opened file has the same identity and change time.
  const verified = new Map<string, string>();
  return async (request: Request): Promise<Response> => {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
    let file: FileHandle | undefined;
    try {
      const widths = new URL(request.url).searchParams.getAll('w');
      const width = widths[0];
      if (widths.length > 1 || (width !== undefined && width !== '320' && width !== '1080')) {
        return new Response(null, { status: 400 });
      }
      const media = await resolveMedia(request.url);
      if (!media) return new Response(null, { status: 404 });
      file = await open(media.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = await file.stat({ bigint: true });
      const current = await stat(media.path, { bigint: true });
      if (!info.isFile() || (media.bytes !== undefined && info.size !== BigInt(media.bytes)) ||
          info.dev !== current.dev || info.ino !== current.ino || await realpath(media.path) !== media.path) {
        return new Response(null, { status: 404 });
      }
      if (media.digest !== null) {
        const identity = `${info.dev}/${info.ino}/${info.size}/${info.ctimeNs}`;
        if (verified.get(identity) !== media.digest) {
          const hash = createHash('sha256');
          request.signal.throwIfAborted();
          for await (const chunk of file.createReadStream({ autoClose: false, start: 0, signal: request.signal })) hash.update(chunk);
          if (hash.digest('hex') !== media.digest || (await file.stat({ bigint: true })).ctimeNs !== info.ctimeNs) {
            return new Response(null, { status: 404 });
          }
        }
        // Map iteration follows insertion order. Refresh the entry on every verified access.
        verified.delete(identity);
        verified.set(identity, media.digest);
        if (verified.size > verifiedLimit) verified.delete(verified.keys().next().value!);
      }
      if (!media.isCurrent()) return new Response(null, { status: 404 });
      const preview = width && media.digest && /^image\/(png|jpeg|webp)$/.test(media.mime)
        ? await thumbnail(file, Number(info.size), info.ctimeNs, media.digest, width).catch(() => undefined) : undefined;
      if (width && ((await file.stat({ bigint: true })).ctimeNs !== info.ctimeNs || !media.isCurrent())) {
        return new Response(null, { status: 404 });
      }
      const size = preview?.length ?? Number(info.size);
      const headers = new Headers({ 'Content-Type': preview ? 'image/webp' : media.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "sandbox; default-src 'none'", 'X-Content-Type-Options': 'nosniff' });
      if (media.downloadName) {
        headers.set('Content-Disposition', contentDisposition('attachment', media.downloadName));
      } else if (media.mime === 'text/html') {
        const htmlName = 'inlineName' in media ? media.inlineName : undefined;
        headers.set('Content-Disposition', htmlName ? contentDisposition('attachment', htmlName) : 'attachment');
      } else if ('inlineName' in media && media.inlineName) {
        headers.set('Content-Disposition', contentDisposition('inline', media.inlineName));
      }
      const requested = request.method === 'GET' ? request.headers.get('range') : null;
      const range = requested === null ? undefined : byteRange(requested, size);
      if (range === null) {
        headers.set('Content-Range', `bytes */${size}`);
        return new Response(null, { status: 416, headers });
      }
      if (media.digest !== null) headers.set('Cache-Control', 'private, max-age=31536000, immutable');
      if (range) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
      headers.set('Content-Length', String(range ? range.end - range.start + 1 : size));
      const init = { status: range ? 206 : 200, headers };
      if (request.method === 'HEAD' || !size) return new Response(null, init);
      if (preview) return new Response(range ? preview.subarray(range.start, range.end + 1) : preview, init);
      // An already-aborted signal destroys the Node stream before toWeb can observe its error.
      request.signal.throwIfAborted();
      const stream = file.createReadStream({ start: 0, ...range, signal: request.signal, autoClose: true });
      file = undefined; // The response stream owns the descriptor, including on cancellation.
      const body = Readable.toWeb(stream, { strategy: { highWaterMark: stream.readableHighWaterMark, size: chunk => chunk.byteLength } });
      return new Response(body as ReadableStream<Uint8Array>, init);
    } catch {
      return new Response(null, { status: 404 });
    } finally {
      await file?.close();
    }
  };
}
