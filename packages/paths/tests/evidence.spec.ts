import { createHash } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { createVerifiedEvidenceHandler } from '../src/evidence.ts';

// HEAD only reads file contents to verify the digest. Count those reads across distinct inodes.
const { readContents } = vi.hoisted(() => ({ readContents: vi.fn(() => [Buffer.from('image')]) }));
vi.mock('node:fs/promises', () => {
  const stat = async (path: string) => ({ dev: 1n, ino: BigInt(path), size: 5n, ctimeNs: 1n, isFile: () => true });
  return {
    stat, realpath: async (path: string) => path,
    open: async (path: string) => ({ stat: () => stat(path), createReadStream: readContents, close: async () => {} }),
  };
});

const digest = createHash('sha256').update('image').digest('hex');
beforeEach(() => { readContents.mockClear(); });

function preview() {
  const serve = createVerifiedEvidenceHandler(async url => {
    const { pathname, searchParams } = new URL(url);
    return { path: pathname.slice(1), mime: 'image/png', digest: searchParams.get('digest')!, isCurrent: () => true };
  });
  return async (path: string | number, sha = digest) => {
    const response = await serve(new Request(`http://localhost/${path}?digest=${sha}`, { method: 'HEAD' }));
    return response.status;
  };
}

it('reuses the same inode across paths only for the verified digest', async () => {
  const head = preview();
  expect(await head('1')).toBe(200);
  expect(await head('01')).toBe(200);
  expect(readContents).toHaveBeenCalledTimes(1);
  expect(await head('1', '0'.repeat(64))).toBe(404);
});

it('retains 1024 verified fingerprints and evicts the least recently accessed file', async () => {
  const head = preview();
  for (let ino = 1; ino <= 1024; ino++) expect(await head(ino)).toBe(200);
  expect(await head(1)).toBe(200);
  expect(readContents).toHaveBeenCalledTimes(1024);
  expect(await head(1025)).toBe(200);
  expect(await head(1)).toBe(200);
  expect(readContents).toHaveBeenCalledTimes(1025);
  expect(await head(2)).toBe(200);
  expect(readContents).toHaveBeenCalledTimes(1026);
});

it('sets inline and attachment Content-Disposition filenames and forces attachment for HTML', async () => {
  const serve = createVerifiedEvidenceHandler(async url => {
    const { searchParams } = new URL(url);
    const mode = searchParams.get('mode');
    if (mode === 'inline') {
      return { path: '1', mime: 'video/mp4', digest, inlineName: '演示 demo.mp4', isCurrent: () => true };
    }
    if (mode === 'html-inline') {
      return { path: '2', mime: 'text/html', digest, inlineName: 'page.html', isCurrent: () => true };
    }
    return { path: '3', mime: 'text/markdown', digest, downloadName: 'notes.md', isCurrent: () => true };
  });

  const inlineRes = await serve(new Request('http://localhost/media?mode=inline', { method: 'HEAD' }));
  expect(inlineRes.status).toBe(200);
  expect(inlineRes.headers.get('content-disposition')).toBe('inline; filename="__ demo.mp4"; filename*=UTF-8\'\'%E6%BC%94%E7%A4%BA%20demo.mp4');

  const htmlRes = await serve(new Request('http://localhost/media?mode=html-inline', { method: 'HEAD' }));
  expect(htmlRes.status).toBe(200);
  expect(htmlRes.headers.get('content-disposition')).toBe('attachment; filename="page.html"; filename*=UTF-8\'\'page.html');

  const downloadRes = await serve(new Request('http://localhost/media?mode=download', { method: 'HEAD' }));
  expect(downloadRes.status).toBe(200);
  expect(downloadRes.headers.get('content-disposition')).toBe('attachment; filename="notes.md"; filename*=UTF-8\'\'notes.md');
});
