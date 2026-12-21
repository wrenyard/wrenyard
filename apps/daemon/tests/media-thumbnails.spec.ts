import { PhotonImage } from '@cf-wasm/photon/node'
import { createVerifiedEvidenceHandler } from '@wrenyard/paths/evidence'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'

function png(width: number, height: number) {
  using image = new PhotonImage(Buffer.alloc(width * height * 4, 255), width, height)
  return Buffer.from(image.get_bytes())
}

async function fixture(bytes: Buffer, mime = 'image/png') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'media-thumbs-')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  vi.stubEnv('WRENYARD_STATE_HOME', root)
  const path = join(root, 'original')
  await writeFile(path, bytes)
  const digest = createHash('sha256').update(bytes).digest('hex')
  const serve = createVerifiedEvidenceHandler(async () => ({ path, digest, mime, isCurrent: () => true }))
  function request(query: string, init?: RequestInit, route = 'evidence/APP-1') {
    return serve(new Request(`http://localhost/api/${route}/${digest}${query}`, init))
  }
  return { request, path, cache: (width: number) => join(root, 'thumbs', `${digest}-${width}.webp`) }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

it('stores two width variants and reuses them across verified evidence and channel requests', async () => {
  const original = png(1600, 400)
  const { request, path, cache } = await fixture(original)
  const encode = vi.spyOn(PhotonImage.prototype, 'get_bytes_webp')
  for (const width of [320, 1080]) {
    const query = `?w=${width}`
    const [response, head] = await Promise.all([
      request(query), request(query, { method: 'HEAD' }, 'channel-media/design/message'),
    ])
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
    expect(response.headers.get('content-type')).toBe('image/webp')
    const bytes = Buffer.from(await response.arrayBuffer())
    expect(bytes).toEqual(await readFile(cache(width)))
    using decoded = PhotonImage.new_from_byteslice(bytes)
    expect([decoded.get_width(), decoded.get_height()]).toEqual([width, width / 4])
    expect(head.body).toBeNull()
    expect(head.headers.get('content-length')).toBe(String(bytes.length))
    const range = await request(query, { headers: { range: 'bytes=8-11' } }, 'channel-media/design/message')
    expect(range.status).toBe(206)
    expect(range.headers.get('content-range')).toBe(`bytes 8-11/${bytes.length}`)
    expect(await range.text()).toBe('WEBP')
  }
  expect(encode).toHaveBeenCalledTimes(2)
  expect(Buffer.from(await (await request('')).arrayBuffer())).toEqual(original)
  await writeFile(path, 'changed')
  expect((await request('?w=320')).status).toBe(404)
})

it.each(['', '0', '0320', '320.0', '320px', '640', '1080&w=320', '320&w=320'])('rejects w=%s before resolving any file', async value => {
  const resolve = vi.fn(async () => null)
  const serve = createVerifiedEvidenceHandler(resolve)
  const response = await serve(new Request(`http://localhost/api/evidence/APP-1/${'a'.repeat(64)}?w=${value}`))
  expect(response.status).toBe(400)
  expect(resolve).not.toHaveBeenCalled()
})

it('bypasses decoding for small images, unsupported data, excessive pixel counts and videos', async () => {
  const oversized = png(640, 40)
  oversized.writeUInt32BE(100_000, 20)
  const decode = vi.spyOn(PhotonImage, 'new_from_byteslice')
  for (const [data, mime] of [[png(319, 20), 'image/png'], [oversized, 'image/png'],
    [Buffer.from('unsupported'), 'image/webp'], [Buffer.from('recording'), 'video/mp4']] as const) {
    const { request } = await fixture(data, mime)
    const response = await request('?w=320')
    expect(response.headers.get('content-type')).toBe(mime)
    expect(Buffer.from(await response.arrayBuffer())).toEqual(data)
  }
  expect(decode).not.toHaveBeenCalled()
})

it('returns original metadata without decoding a file beyond the byte limit', async () => {
  const data = Buffer.alloc(64 * 1024 * 1024 + 1)
  png(640, 40).copy(data)
  const { request } = await fixture(data)
  const decode = vi.spyOn(PhotonImage, 'new_from_byteslice')
  const response = await request('?w=320', { method: 'HEAD' })
  expect(response.headers.get('content-length')).toBe(String(data.length))
  expect(response.headers.get('content-type')).toBe('image/png')
  expect(decode).not.toHaveBeenCalled()
})

it('streams the original after an encoder failure and allows a later retry', async () => {
  const original = png(640, 120)
  const { request } = await fixture(original)
  vi.spyOn(PhotonImage.prototype, 'get_bytes_webp').mockImplementationOnce(() => { throw new Error('encoding failed') })
  const fallback = await request('?w=320')
  expect(fallback.headers.get('content-type')).toBe('image/png')
  expect(Buffer.from(await fallback.arrayBuffer())).toEqual(original)
  const retry = await request('?w=320')
  expect(retry.headers.get('content-type')).toBe('image/webp')
})
