import { execBatchFile } from '@wrenyard/execution'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdtemp, open, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { resolveWrenyardStateRoot } from '@wrenyard/paths'
import { evidencePath } from '@wrenyard/paths/evidence'
import { readImageHeader } from '@wrenyard/paths/image'
import { hasImagePayload } from '../ticket/attachments.mts'
import { persistAsync } from '../ticket/persistence.mts'
import type { AcceptanceArtifactMeta } from '../ticket/types.mts'
import { checkEvidencePrograms, evidencePrograms, type EvidencePrograms } from './evidence-programs.mts'
import { ensureEvidenceDirectory } from './worker-context.mts'

const maxImageBytes = 1_500_000
const maxImageEdge = 1568
const maxOriginalBytes = 4 * 1024 * 1024
const maxSourceBytes = 64 * 1024 * 1024
const maxSourcePixels = 36_000_000
const evidencePrefix = 'state://evidence/'
export const derivedDirectory = 'derived'

interface Derivative {
  file: string
  kind: 'image' | 'uniform' | 'scene' | 'contact-sheet'
  sha256: string
}

interface MediaManifest {
  width?: number
  height?: number
  durationMs?: number
  codec?: string
  derivatives: Derivative[]
  derivativeStatus: 'available' | 'tools-unavailable' | 'processing-failed' | 'not-generated'
  unavailableTools?: (keyof EvidencePrograms)[]
  sceneScan?: 'unavailable'
}

function sha256(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex')
}

function derivativeLocation({ uri, sha256: digest }: AcceptanceArtifactMeta) {
  const run = uri.slice(evidencePrefix.length).split('/').slice(0, 2).join('/')
  return `${evidencePrefix}${run}/${derivedDirectory}/${sha256(`${uri}\n${digest}`)}`
}

async function readAsset(path: string, maxBytes: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat({ bigint: true })
    const current = await stat(path, { bigint: true })
    if (!info.isFile() || info.size > maxBytes || info.ino !== current.ino || info.dev !== current.dev || await realpath(path) !== path) {
      throw new Error('Invalid evidence file.')
    }
    const buffer = Buffer.alloc(Number(info.size))
    const { bytesRead } = await file.read({ buffer })
    if (bytesRead !== buffer.length || (await file.stat({ bigint: true })).ctimeNs !== info.ctimeNs) throw new Error('Evidence changed during read.')
    return buffer
  } finally { await file.close() }
}

async function readEvidenceAsset(key: string, uri: string, maxBytes: number) {
  try {
    const path = await evidencePath(resolveWrenyardStateRoot(), key, uri)
    if (path) return await readAsset(path, maxBytes)
  } catch { /* The asset may be missing, expired, or invalid. */ }
}

async function readManifest(key: string, uri: string): Promise<MediaManifest | undefined> {
  const data = await readEvidenceAsset(key, uri, 16_384)
  if (!data) return
  try {
    const entry = JSON.parse(data.toString()) as MediaManifest
    if (!Array.isArray(entry?.derivatives)) return
    const { width, height, durationMs, codec, derivativeStatus, unavailableTools, sceneScan } = entry
    const derivatives = entry.derivatives.filter(item => item && typeof item.file === 'string' && /^[a-f0-9]{64}$/.test(item.sha256))
    return { width, height, ...(durationMs !== undefined && { durationMs }), codec, derivativeStatus, unavailableTools, sceneScan, derivatives }
  } catch { /* An unreadable manifest falls back to original metadata. */ }
}

export async function describeEvidence(key: string, artifact: AcceptanceArtifactMeta) {
  const { uri, kind, bytes, sha256, width, height } = artifact
  const location = derivativeLocation(artifact)
  const [ready, sidecar] = await Promise.all([
    readManifest(key, `${location}/manifest.json`),
    readEvidenceAsset(key, uri.slice(0, -extname(uri).length) + '.md', 64 * 1024),
  ])
  const manifest = ready ?? await readManifest(key, `${location}.json`)
  const description = sidecar?.toString('utf8').trim()
  return { id: uri, kind, bytes, sha256, width: manifest?.width ?? width, height: manifest?.height ?? height,
    ...(kind === 'video' && { durationMs: manifest?.durationMs ?? null, codec: manifest?.codec }),
    derivatives: manifest?.derivatives ?? [], derivativeStatus: manifest?.derivativeStatus ?? 'not-generated',
    ...(manifest?.unavailableTools?.length && { unavailableTools: manifest.unavailableTools }),
    ...(manifest?.sceneScan && { sceneScan: manifest.sceneScan }), ...(ready && { derivativeDirectory: location }),
    description: description || undefined }
}

export type EvidenceDescription = Awaited<ReturnType<typeof describeEvidence>>

export async function evidenceImage(key: string, evidence: EvidenceDescription, frame?: number) {
  const derivative = frame === undefined
    ? evidence.derivatives.find(image => image.kind === (evidence.kind === 'video' ? 'contact-sheet' : 'image'))
    : evidence.derivatives.find(image => image.file === `frame-${frame}.jpg`)
  if (evidence.derivativeDirectory && derivative && /^(?:image|contact-sheet|frame-[1-8])\.jpg$/.test(derivative.file)) {
    const buffer = await readEvidenceAsset(key, `${evidence.derivativeDirectory}/${derivative.file}`, maxImageBytes)
    if (buffer && sha256(buffer) === derivative.sha256 && readImageHeader(buffer)?.format === 'jpeg') {
      return evidenceImageBlock(buffer, 'image/jpeg')
    }
  }
  if (evidence.kind !== 'screenshot' || frame !== undefined) return
  const original = await readEvidenceAsset(key, evidence.id, Math.min(evidence.bytes, maxSourceBytes))
  if (original?.length === evidence.bytes && sha256(original) === evidence.sha256) return uploadedEvidenceImage(original)
}

function evidenceImageBlock(buffer: Buffer, mimeType: 'image/png' | 'image/jpeg') {
  return { type: 'image', data: buffer.toString('base64'), mimeType } as const
}

async function previewJpeg(buffer: Buffer, header = readImageHeader(buffer)) {
  // Bound decoded pixel memory before handing compressed input to the inline WASM codec.
  if (!header?.width || !header.height || header.width * header.height > maxSourcePixels || buffer.length > maxSourceBytes) return
  const { PhotonImage, resize, SamplingFilter } = await import('@cf-wasm/photon/node')
  using source = PhotonImage.new_from_byteslice(buffer)
  for (const edge of [maxImageEdge, 768]) {
    const ratio = edge / Math.max(header.width, header.height)
    using scaled = ratio < 1 ? resize(source, Math.max(1, Math.round(header.width * ratio)),
      Math.max(1, Math.round(header.height * ratio)), SamplingFilter.Triangle) : undefined
    const jpeg = (scaled ?? source).get_bytes_jpeg(85)
    if (jpeg.length <= maxImageBytes) return Buffer.from(jpeg)
  }
}

/** Normalize verified uploads and archived originals without requiring video tools. */
export async function uploadedEvidenceImage(buffer: Buffer, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const header = readImageHeader(buffer)
  if (!header?.width || !header.height) return
  const original = (header.format === 'png' || header.format === 'jpeg') && buffer.length <= maxOriginalBytes &&
    hasImagePayload(buffer, header.format) ? `image/${header.format}` as const : undefined
  if (original && buffer.length <= maxImageBytes && Math.max(header.width, header.height) <= maxImageEdge) {
    return evidenceImageBlock(buffer, original)
  }
  const jpeg = await previewJpeg(buffer, header).catch(() => undefined)
  signal?.throwIfAborted()
  if (jpeg) return evidenceImageBlock(jpeg, 'image/jpeg')
  if (original) return evidenceImageBlock(buffer, original)
}

async function generateScreenshot(source: string, artifact: AcceptanceArtifactMeta, dir: string, signal?: AbortSignal) {
  const buffer = await readAsset(source, maxSourceBytes)
  if (sha256(buffer) !== artifact.sha256) throw new Error('Screenshot changed during capture.')
  const jpeg = await previewJpeg(buffer)
  if (!jpeg) throw new Error('Could not normalize screenshot.')
  await writeFile(join(dir, 'image.jpg'), jpeg, { mode: 0o600, signal })
  return { derivatives: [await inspectImage(dir, 'image.jpg', 'image')] }
}

export interface UploadedVideoEvidence {
  image?: { type: 'image'; data: string; mimeType: string }
  width?: number
  height?: number
  durationMs?: number
  codec?: string
}

/** Derive the same contact sheet for an uploaded video as for captured evidence. */
export async function uploadedEvidenceVideo(buffer: Buffer, signal: AbortSignal): Promise<UploadedVideoEvidence> {
  const available = await checkEvidencePrograms(evidencePrograms)
  if (!available.ffmpeg || !available.ffprobe) return {}
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'wrenyard-upload-video-'))
  try {
    const source = join(dir, buffer.readUInt32BE(0) === 0x1a45dfa3 ? 'source.webm' : 'source.mp4')
    await writeFile(source, buffer, { mode: 0o600, signal })
    const { duration, ...metadata } = await probeVideo(source, evidencePrograms, signal)
    if (metadata.durationMs === undefined) return metadata
    const { derivatives } = await generateVideoImages(source, duration, dir, evidencePrograms, signal)
    const sheet = derivatives.find(image => image.kind === 'contact-sheet')
    if (!sheet) return {}
    const image = await readAsset(join(dir, sheet.file), maxImageBytes)
    if (sha256(image) !== sheet.sha256 || readImageHeader(image)?.format !== 'jpeg') return {}
    return { ...metadata, image: evidenceImageBlock(image, 'image/jpeg') }
  } catch { signal.throwIfAborted(); return {} }
  finally { await rm(dir, { recursive: true, force: true }) }
}

async function inspectImage(dir: string, file: string, kind: Derivative['kind']): Promise<Derivative> {
  const buffer = await readAsset(join(dir, file), maxImageBytes)
  const header = readImageHeader(buffer)
  if (header?.format !== 'jpeg' || Math.max(header.width, header.height) > maxImageEdge) throw new Error('Invalid evidence derivative.')
  return { file, kind, sha256: sha256(buffer) }
}

const scale = (edge: number) => `scale=w='min(${edge},iw)':h='min(${edge},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`

async function generateVideoImages(source: string, duration: number, dir: string,
  programs: EvidencePrograms, signal?: AbortSignal) {
  const ffmpeg = async (input: string[], output: string[]) => {
    await execBatchFile(programs.ffmpeg, ['-nostdin', '-hide_banner', '-v', 'error', '-y', '-filter_threads', '1',
      '-protocol_whitelist', 'file', '-threads', '2', ...input, '-map', '0:v:0', '-threads', '2', '-q:v', '5', ...output],
    { signal, timeout: 45_000, killSignal: 'SIGKILL' }, 'evidence')
  }
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Video duration unavailable.')
  const frames = join(dir, 'frame-%d.jpg')
  // Sampling starts at zero. Padding lets even sub-six-frame clips fill all six slots.
  await ffmpeg(['-i', source], ['-vf', `${scale(1024)},tpad=stop_mode=clone:stop_duration=${duration},fps=6/${duration}:start_time=0`,
    '-frames:v', '6', frames])
  const derivatives = await Promise.all(Array.from({ length: 6 }, (_, index) => inspectImage(dir, `frame-${index + 1}.jpg`, 'uniform')))
  let sceneScan: MediaManifest['sceneScan']
  try {
    await ffmpeg(['-i', source], ['-vf', `${scale(1024)},select='gt(scene,0.3)'`, '-fps_mode', 'vfr',
      '-frames:v', '2', '-start_number', '7', frames])
  } catch {
    signal?.throwIfAborted()
    sceneScan = 'unavailable'
  }
  for (const number of [7, 8]) {
    const file = `frame-${number}.jpg`
    try { derivatives.push(await inspectImage(dir, file, 'scene')) } catch {
      await rm(join(dir, file), { force: true })
    }
  }
  const sheet = 'contact-sheet.jpg'
  await ffmpeg(['-framerate', '1', '-i', frames], ['-vf', 'scale=512:288:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=512:288:(ow-iw)/2:(oh-ih)/2,setsar=1,tile=3x3',
    '-frames:v', '1', join(dir, sheet)])
  derivatives.push(await inspectImage(dir, sheet, 'contact-sheet'))
  return { derivatives, ...(sceneScan && { sceneScan }) }
}

interface VideoProbe { duration: number; width?: number; height?: number; codec?: string; durationMs?: number }

async function probeVideo(source: string, programs: EvidencePrograms, signal?: AbortSignal): Promise<VideoProbe> {
  const { stdout } = await execBatchFile(programs.ffprobe, ['-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,codec_name,duration:format=duration', '-of', 'json', source],
  { signal, timeout: 15_000, killSignal: 'SIGKILL' }, 'evidence')
  const { streams, format } = JSON.parse(stdout)
  const video = streams?.[0]
  if (!video) return { duration: NaN }
  let duration = Number(video.duration)
  if (!Number.isFinite(duration) || duration <= 0) duration = Number(format?.duration)
  return { duration, width: video.width, height: video.height, codec: video.codec_name,
    ...(Number.isFinite(duration) && duration > 0 && { durationMs: Math.round(duration * 1000) }) }
}

export async function deriveEvidence(key: string, evidenceRoot: string, artifacts: AcceptanceArtifactMeta[], programs = evidencePrograms, signal?: AbortSignal) {
  if (!artifacts.length) return
  let videoTools: Record<keyof EvidencePrograms, boolean> | undefined
  for (const artifact of artifacts) {
    signal?.throwIfAborted()
    const location = derivativeLocation(artifact)
    if (await readManifest(key, `${location}/manifest.json`)) continue
    const available = artifact.kind === 'video' ? (videoTools ??= await checkEvidencePrograms(programs)) : undefined
    const missing = available ? (Object.keys(available) as (keyof EvidencePrograms)[]).filter(name => !available[name]) : []
    const manifest: MediaManifest = { derivatives: [], derivativeStatus: missing.length ? 'tools-unavailable' : 'processing-failed',
      ...(missing.length && { unavailableTools: missing }) }
    const root = join(evidenceRoot, derivedDirectory)
    let staging: string | undefined
    try {
      await ensureEvidenceDirectory(root)
      const source = await evidencePath(resolveWrenyardStateRoot(), key, artifact.uri)
      if (!source) continue
      const original = await stat(source, { bigint: true })
      if (original.size !== BigInt(artifact.bytes)) continue
      let duration = NaN
      if (available?.ffprobe) {
        try {
          const { duration: probed, ...metadata } = await probeVideo(source, programs, signal)
          duration = probed
          Object.assign(manifest, metadata)
        } catch { signal?.throwIfAborted() }
      }
      const name = location.slice(location.lastIndexOf('/') + 1)
      if (!missing.length) {
        try {
          staging = await mkdtemp(join(await realpath(root), '.capture-'))
          const images = artifact.kind === 'screenshot'
            ? await generateScreenshot(source, artifact, staging, signal)
            : await generateVideoImages(source, duration, staging, programs, signal)
          signal?.throwIfAborted()
          const current = await stat(source, { bigint: true })
          if (current.ino !== original.ino || current.dev !== original.dev || current.ctimeNs !== original.ctimeNs) continue
          await persistAsync(staging, { 'manifest.json': { ...manifest, ...images, derivativeStatus: 'available' } })
          await rename(staging, join(root, name))
          continue
        } catch { signal?.throwIfAborted() }
      }
      await persistAsync(root, { [`${name}.json`]: manifest })
    } catch {
      // Derivation is optional. The original has already passed acceptance verification.
      signal?.throwIfAborted()
    } finally {
      if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {})
    }
  }
}
