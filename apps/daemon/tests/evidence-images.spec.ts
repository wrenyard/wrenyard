import { PhotonImage } from '@cf-wasm/photon/node'
import { execBatchFile } from '@wrenyard/execution'
import { readImageHeader } from '@wrenyard/paths/image'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { deriveEvidence, describeEvidence, uploadedEvidenceImage } from '../lib/core/router/evidence-derivatives.mts'
import { viewEvidence } from '../lib/core/router/evidence-view.mts'

// Self-contained image evidence: no external video tools on this node.
vi.mock('@wrenyard/execution', async importOriginal => ({
  ...await importOriginal<typeof import('@wrenyard/execution')>(),
  execBatchFile: vi.fn().mockRejectedValue(Object.assign(new Error('Tool unavailable'), { code: 'ENOENT' })),
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllEnvs()
})

const key = 'APP-1'
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

function archive() {
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'image-evidence-')))
  onTestFinished(() => rmSync(state, { recursive: true, force: true }))
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  const root = join(state, 'evidence', key, '1234abcd')
  mkdirSync(root, { recursive: true })
  function save(name: string, data: Buffer, kind: 'screenshot' | 'video' = 'screenshot') {
    writeFileSync(join(root, name), data)
    return { uri: `state://evidence/${key}/1234abcd/${name}`, kind, bytes: data.length, sha256: hash(data) }
  }
  return { root, save }
}

function screenshot(format: 'png' | 'jpeg' | 'webp') {
  using image = new PhotonImage(Buffer.alloc(1960 * 1360 * 4, 255), 1960, 1360)
  return Buffer.from(format === 'png' ? image.get_bytes() : format === 'jpeg' ? image.get_bytes_jpeg(90) : image.get_bytes_webp())
}

function expectPreview(block: unknown) {
  expect(block).toMatchObject({ type: 'image', mimeType: 'image/jpeg' })
  const bytes = Buffer.from((block as { data: string }).data, 'base64')
  expect(bytes.length).toBeLessThanOrEqual(1_500_000)
  expect(readImageHeader(bytes)).toMatchObject({ format: 'jpeg', width: 1568, height: 1088 })
  using decoded = PhotonImage.new_from_byteslice(bytes)
  expect(decoded.get_width()).toBe(1568)
}

it.each(['png', 'jpeg', 'webp'] as const)('normalizes 1960 by 1360 %s screenshots and uploads without invoking video tools', async format => {
  const { root, save } = archive()
  const bytes = screenshot(format)
  const artifact = save(`preview.${format}`, bytes)
  await deriveEvidence(key, root, [artifact])
  expect(await describeEvidence(key, artifact)).toMatchObject({ derivativeStatus: 'available', derivatives: [{ file: 'image.jpg' }] })
  expectPreview((await viewEvidence(key, [artifact], { id: artifact.uri }, true)).result[1])
  expectPreview(await uploadedEvidenceImage(bytes, new AbortController().signal))
  expect(execBatchFile).not.toHaveBeenCalled()
})

it('opens a legacy tools-unavailable screenshot only while the archived original still matches', async () => {
  const { root, save } = archive()
  const bytes = screenshot('png')
  const artifact = save('old.png', bytes)
  const name = hash(`${artifact.uri}\n${artifact.sha256}`)
  mkdirSync(join(root, 'derived'))
  writeFileSync(join(root, 'derived', `${name}.json`), JSON.stringify({ derivativeStatus: 'tools-unavailable', derivatives: [] }))
  const view = () => viewEvidence(key, [artifact], { id: artifact.uri }, true)
  const { result } = await view()
  expect(result[0]).toMatchObject({ text: expect.stringContaining('"imageStatus":"available"') })
  expectPreview(result[1])
  bytes[bytes.length - 1] ^= 1
  save('old.png', bytes)
  expect((await view()).result).toHaveLength(1)
})

it('falls back to a complete PNG within 4 MiB if JPEG encoding fails', async () => {
  const bytes = screenshot('png')
  using noisy = new PhotonImage(randomBytes(1100 * 1100 * 4), 1100, 1100)
  const large = Buffer.from(noisy.get_bytes())
  expect(large.length).toBeGreaterThan(4 * 1024 * 1024)
  vi.spyOn(PhotonImage.prototype, 'get_bytes_jpeg').mockImplementation(() => { throw new Error('Encoding failed') })
  expect(await uploadedEvidenceImage(bytes)).toEqual({ type: 'image', mimeType: 'image/png', data: bytes.toString('base64') })
  expect(await uploadedEvidenceImage(large)).toBeUndefined()
  expect(await uploadedEvidenceImage(bytes.subarray(0, 40))).toBeUndefined()
})

it('lists verified evidence ids when ticket_attachments_view misses an artifact', async () => {
  const { save } = archive()
  const artifact = save('preview.png', screenshot('png'))
  await expect(viewEvidence(key, [artifact], { id: 'ev:missing' }, false)).rejects.toThrow(`Available evidence ids: ${artifact.uri && hash(artifact.uri).slice(0, 8).replace(/^/, 'ev:')}`)
  await expect(viewEvidence(key, [], { id: 'ev:missing' }, false)).rejects.toThrow('This ticket has no verified evidence.')
})

it('degrades only video in a mixed batch when both video tools are missing', async () => {
  const { root, save } = archive()
  const video = save('clip.webm', Buffer.from('video without a decoder'), 'video')
  const image = save('preview.png', screenshot('png'))
  await deriveEvidence(key, root, [video, image])
  expect(await describeEvidence(key, video)).toMatchObject({ derivativeStatus: 'tools-unavailable',
    unavailableTools: ['ffmpeg', 'ffprobe'], derivatives: [] })
  expect((await viewEvidence(key, [video], { id: video.uri }, true)).result).toHaveLength(1)
  expect((await describeEvidence(key, image)).derivativeStatus).toBe('available')
})
