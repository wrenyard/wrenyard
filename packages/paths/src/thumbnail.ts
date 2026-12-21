import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, realpath, rename, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { readImageHeader } from './image.ts';
import { resolveWrenyardStateRoot } from './paths.ts';

const maxBytes = 64 * 1024 * 1024;
const maxPixels = 36_000_000;
type Width = '320' | '1080';

function validWebp(bytes: Buffer, width: number) {
  const header = readImageHeader(bytes);
  return header?.format === 'webp' && header.width === width && header.height > 0 && bytes.readUInt32LE(4) + 8 === bytes.length;
}

async function cachedThumbnail(path: string, width: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxBytes || await realpath(path) !== path) return;
    const bytes = Buffer.alloc(info.size);
    if ((await file.read(bytes)).bytesRead === bytes.length && validWebp(bytes, width)) return bytes;
  } finally { await file.close(); }
}

async function generate(file: FileHandle, size: number, ctimeNs: bigint, width: number, path: string) {
  const bytes = Buffer.alloc(size);
  if ((await file.read(bytes, 0, size, 0)).bytesRead !== size || (await file.stat({ bigint: true })).ctimeNs !== ctimeNs) return;
  const header = readImageHeader(bytes);
  if (!header || header.format === 'gif' || header.width <= width || !header.height || header.width * header.height > maxPixels) return;
  const height = Math.max(1, Math.round(header.height * width / header.width));
  if (height > 16383) return; // WebP dimension limit.
  const { PhotonImage, resize, SamplingFilter } = await import('@cf-wasm/photon/node');
  using source = PhotonImage.new_from_byteslice(bytes);
  using scaled = resize(source, width, height, SamplingFilter.Triangle);
  const result = Buffer.from(scaled.get_bytes_webp());
  if (!validWebp(result, width)) return;
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, result, { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
  return result;
}

// Only one cold image occupies the decoder and its input buffer at a time.
let ready = Promise.resolve();
const pending = new Map<string, Promise<Buffer<ArrayBuffer> | undefined>>();

async function loadThumbnail(file: FileHandle, size: number, ctimeNs: bigint, width: number, path: string) {
  const cached = await cachedThumbnail(path, width).catch(() => undefined);
  if (cached) return cached;
  const work = ready.then(() => generate(file, size, ctimeNs, width, path));
  ready = work.then(() => {}, () => {});
  return work;
}

export async function thumbnail(file: FileHandle, size: number, ctimeNs: bigint, digest: string, width: Width) {
  if (size > maxBytes || !/^[a-f0-9]{64}$/.test(digest)) return;
  const dir = join(await realpath(resolveWrenyardStateRoot()), 'thumbs');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (await realpath(dir) !== dir) return;
  const path = join(dir, `${digest}-${width}.webp`);
  const existing = pending.get(path);
  if (existing) return existing;
  const work = loadThumbnail(file, size, ctimeNs, Number(width), path).finally(() => pending.delete(path));
  pending.set(path, work);
  return work;
}
