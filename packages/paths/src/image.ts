/**
 * Image header reading and preview preparation.
 *
 * Headers are parsed in pure JS (PNG, JPEG, WebP, GIF). Resizing and
 * re-encoding use the operating system's image tool (`sips` on macOS); other
 * platforms keep small PNG/JPEG files as-is and otherwise report dimensions
 * without a preview.
 */
import { execBatchFile } from '@wrenyard/execution';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type ImageFormat = 'png' | 'jpeg' | 'webp' | 'gif';

export interface ImageHeader {
  readonly format: ImageFormat;
  readonly width: number;
  readonly height: number;
  readonly hasAlpha: boolean;
}

const be16 = (b: Uint8Array, o: number) => (b[o]! << 8) | b[o + 1]!;
const be32 = (b: Uint8Array, o: number) => ((b[o]! << 24) >>> 0) + ((b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!);
const le16 = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const le24 = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16);
const ascii = (b: Uint8Array, o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n));

function pngHeader(b: Uint8Array): ImageHeader | undefined {
  if (b.length < 33 || ascii(b, 12, 4) !== 'IHDR') return undefined;
  const colorType = b[25]!;
  let hasAlpha = colorType === 4 || colorType === 6;
  for (let o = 8; !hasAlpha && o + 8 <= b.length;) {
    const type = ascii(b, o + 4, 4);
    if (type === 'tRNS') hasAlpha = true;
    if (type === 'IDAT' || type === 'IEND') break;
    o += 12 + be32(b, o);
  }
  return { format: 'png', width: be32(b, 16), height: be32(b, 20), hasAlpha };
}

function jpegHeader(b: Uint8Array): ImageHeader | undefined {
  let o = 2;
  while (o + 4 <= b.length) {
    if (b[o] !== 0xff) return undefined;
    const marker = b[o + 1]!;
    if (marker === 0xff) { o += 1; continue; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) { o += 2; continue; }
    const length = be16(b, o + 2);
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame && o + 9 <= b.length) return { format: 'jpeg', width: be16(b, o + 7), height: be16(b, o + 5), hasAlpha: false };
    o += 2 + length;
  }
  return undefined;
}

function webpHeader(b: Uint8Array): ImageHeader | undefined {
  if (b.length < 30) return undefined;
  const chunk = ascii(b, 12, 4);
  if (chunk === 'VP8 ') return { format: 'webp', width: le16(b, 26) & 0x3fff, height: le16(b, 28) & 0x3fff, hasAlpha: false };
  if (chunk === 'VP8L') {
    const bits = (b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)) >>> 0;
    return { format: 'webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, hasAlpha: ((bits >>> 28) & 1) === 1 };
  }
  if (chunk === 'VP8X') return { format: 'webp', width: le24(b, 24) + 1, height: le24(b, 27) + 1, hasAlpha: (b[20]! & 0x10) !== 0 };
  return undefined;
}

/** Format, dimensions and alpha of a PNG, JPEG, WebP or GIF image; undefined for anything else. */
export function readImageHeader(bytes: Uint8Array): ImageHeader | undefined {
  if (bytes.length >= 24 && be32(bytes, 0) === 0x89504e47 && be32(bytes, 4) === 0x0d0a1a0a) return pngHeader(bytes);
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) return jpegHeader(bytes);
  if (bytes.length >= 16 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return webpHeader(bytes);
  if (bytes.length >= 10 && ascii(bytes, 0, 4) === 'GIF8') return { format: 'gif', width: le16(bytes, 6), height: le16(bytes, 8), hasAlpha: false };
  return undefined;
}

export interface ImagePreviewOptions {
  /** Longest edge of the preview in pixels; larger images are scaled down. */
  readonly maxLongEdge: number;
  /** Largest acceptable preview size in bytes. */
  readonly maxBytes: number;
  /** Keep a lossless PNG preview (pixel art); otherwise opaque images become JPEG. */
  readonly lossless: boolean;
}

export interface ImagePreview {
  readonly header: ImageHeader;
  /** Preview bytes, absent when no preview within the limits could be produced. */
  readonly data?: Buffer;
  readonly mime?: 'image/png' | 'image/jpeg';
  readonly width: number;
  readonly height: number;
}

async function transcode(bytes: Uint8Array, format: 'png' | 'jpeg', quality: number, width: number, height: number, resize: boolean): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'wrenyard-image-'));
  try {
    const input = join(dir, 'input');
    const output = join(dir, `output.${format === 'png' ? 'png' : 'jpg'}`);
    await writeFile(input, bytes);
    const args = ['-s', 'format', format];
    if (format === 'jpeg') args.push('-s', 'formatOptions', String(quality));
    if (resize) args.push('-z', String(height), String(width));
    await execBatchFile('/usr/bin/sips', [...args, input, '--out', output], { timeout: 30_000 }, 'evidence');
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Scale an image to fit `maxLongEdge` and encode it as PNG (alpha or lossless)
 * or JPEG within `maxBytes`. Throws when the bytes are not a supported image.
 */
export async function prepareImagePreview(bytes: Uint8Array, options: ImagePreviewOptions): Promise<ImagePreview> {
  const header = readImageHeader(bytes);
  if (!header || header.width <= 0 || header.height <= 0) throw new Error('unsupported or corrupt image');
  const longEdge = Math.max(header.width, header.height);
  const scale = longEdge > options.maxLongEdge ? options.maxLongEdge / longEdge : 1;
  const width = Math.max(1, Math.round(header.width * scale));
  const height = Math.max(1, Math.round(header.height * scale));
  const base = { header, width, height };
  const lossless = options.lossless || header.hasAlpha;
  if (scale === 1 && bytes.length <= options.maxBytes
    && (header.format === 'png' || (header.format === 'jpeg' && !lossless))) {
    return { ...base, data: Buffer.from(bytes), mime: header.format === 'png' ? 'image/png' : 'image/jpeg' };
  }
  if (process.platform !== 'darwin') return base;
  try {
    let data = await transcode(bytes, lossless ? 'png' : 'jpeg', 80, width, height, scale !== 1);
    let mime: 'image/png' | 'image/jpeg' = lossless ? 'image/png' : 'image/jpeg';
    if (data.length > options.maxBytes) {
      data = await transcode(bytes, 'jpeg', 60, width, height, scale !== 1);
      mime = 'image/jpeg';
    }
    return data.length > options.maxBytes ? base : { ...base, data, mime };
  } catch {
    return base;
  }
}
