import type { BigIntStats } from 'node:fs'
import { constants } from 'node:fs'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { extname, isAbsolute, relative, sep } from 'node:path'
import { readImageHeader } from '@wrenyard/paths/image'
import { TicketError, type AcceptanceArtifactMeta } from '../ticket/types.mts'

export type VerifiedArtifact = Omit<AcceptanceArtifactMeta, 'uri'>
type MediaFormat = Pick<VerifiedArtifact, 'kind' | 'width' | 'height'>

export function invalidEvidence(message: string): never {
  throw new TicketError('invalid_acceptance_evidence', message)
}

// Keep the fingerprint format used by existing capture checkpoints.
export function evidenceFingerprint(stat: BigIntStats): string {
  return `${stat.ino}/${stat.size}/${stat.ctimeNs}`
}

function sameIdentity(first: BigIntStats, second: BigIntStats): boolean {
  return first.dev === second.dev && first.ino === second.ino
}

function sameFile(first: BigIntStats, second: BigIntStats): boolean {
  return sameIdentity(first, second) && first.size === second.size && first.ctimeNs === second.ctimeNs && first.mtimeNs === second.mtimeNs
}

function inside(root: string, path: string): boolean {
  const name = relative(root, path)
  return !!name && name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name)
}

export async function verifyEvidenceSourcePath(file: string, allowedRoots: readonly string[]): Promise<string> {
  try {
    const path = await realpath(file)
    const roots = await Promise.all(allowedRoots.map(root => realpath(root)))
    if (!roots.some(root => inside(root, path))) {
      invalidEvidence('证据源文件必须位于 Worker 工作树或单据 evidence 目录内。')
    }
    return path
  } catch (error) {
    if (error instanceof TicketError) throw error
    return invalidEvidence('无法规范化证据源文件路径。')
  }
}

// Traverse top-level boxes so a marker embedded in a payload cannot identify a video.
async function isIsoVideo(file: FileHandle, bytes: number, signal?: AbortSignal): Promise<boolean> {
  const header = Buffer.alloc(16)
  let fileType = false
  let media = false
  for (let offset = 0; offset < bytes;) {
    signal?.throwIfAborted()
    if ((await file.read(header, 0, 8, offset)).bytesRead !== 8) return false
    const type = header.toString('latin1', 4, 8)
    let size = header.readUInt32BE()
    let headerSize = 8
    if (size === 1) {
      if ((await file.read(header, 8, 8, offset + 8)).bytesRead !== 8) return false
      size = Number(header.readBigUInt64BE(8))
      headerSize = 16
    } else if (size === 0) size = bytes - offset
    if (size < headerSize || size > bytes - offset) return false
    if (type === 'ftyp' && size >= headerSize + 8) fileType = true
    if (type === 'moov' || type === 'mdat') media = true
    offset += size
  }
  return fileType && media
}

async function mediaFormat(header: Buffer, file: FileHandle, bytes: number, signal?: AbortSignal): Promise<MediaFormat> {
  if (header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    const width = header.readUInt32BE(16)
    const height = header.readUInt32BE(20)
    if (header.readUInt32BE(8) !== 13 || header.toString('latin1', 12, 16) !== 'IHDR' || width < 200 || height < 80) {
      invalidEvidence('PNG evidence requires an IHDR of at least 200 by 80 pixels.')
    }
    return { kind: 'screenshot', width, height }
  }
  if (header.readUIntBE(0, 3) === 0xffd8ff || (header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8, 12) === 'WEBP')) {
    return { kind: 'screenshot' }
  }
  if (header.readUInt32BE() === 0x1a45dfa3 && header.includes(Buffer.from('webm')) && header.includes(Buffer.from('18538067', 'hex'))) return { kind: 'video' }
  if (await isIsoVideo(file, bytes, signal)) return { kind: 'video' }
  return invalidEvidence('Unrecognized acceptance media format.')
}

// JPEG frame headers can follow multiple large metadata segments. Skip those
// segments by offset so checking dimensions never requires a whole-image read.
async function jpegDimensions(file: FileHandle, bytes: number, signal?: AbortSignal) {
  const segment = Buffer.alloc(9)
  for (let offset = 2; offset + 4 <= bytes;) {
    signal?.throwIfAborted()
    const { bytesRead } = await file.read(segment, 0, segment.length, offset)
    if (bytesRead < 4 || segment[0] !== 0xff) return
    const marker = segment[1]
    if (marker === 0xff) { offset++; continue }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) { offset += 2; continue }
    const length = segment.readUInt16BE(2)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc && bytesRead === segment.length) {
      return { format: 'jpeg', width: segment.readUInt16BE(7), height: segment.readUInt16BE(5) }
    }
    offset += 2 + length
  }
}

async function checkCaptureFormat(format: MediaFormat, header: Buffer, handle: FileHandle, size: number, path: string, signal?: AbortSignal) {
  const extension = extname(path).slice(1).toLowerCase()
  if (extension === 'png' || extension === 'jpg' || extension === 'jpeg' || extension === 'webp') {
    const expected = extension === 'jpg' ? 'jpeg' : extension
    const image = readImageHeader(header) ?? (expected === 'jpeg' && header.readUIntBE(0, 3) === 0xffd8ff
      ? await jpegDimensions(handle, size, signal) : undefined)
    if (image?.format !== expected || image.width < 200 || image.height < 80) {
      invalidEvidence('Screenshot type or dimensions do not match the expected media.')
    }
    return { kind: 'screenshot' as const, width: image.width, height: image.height }
  }
  if (format.kind !== 'video') invalidEvidence('Video evidence requires a recognized video container.')
  return format
}

interface VerificationOptions {
  directory?: string
  path?: string
  captureFingerprint?: string
  allowedRoots?: readonly string[]
  signal?: AbortSignal
}

export async function verifyAcceptanceArtifact(file: string, evidenceDir: string, options: VerificationOptions = {}): Promise<VerifiedArtifact> {
  const { path: expectedPath, captureFingerprint, signal } = options
  try {
    signal?.throwIfAborted()
    const directory = await realpath(evidenceDir)
    if (options.directory !== undefined && directory !== options.directory) invalidEvidence('Evidence directory resolves outside its designated location.')
    const root = await lstat(directory, { bigint: true })
    const path = options.allowedRoots === undefined ? await realpath(file) : await verifyEvidenceSourcePath(file, options.allowedRoots)
    const name = relative(directory, path)
    if (!name || name === '..' || name.startsWith(`..${sep}`) || isAbsolute(name)) invalidEvidence('Evidence must be inside the ticket evidence directory.')
    if (expectedPath !== undefined && path !== expectedPath) invalidEvidence('Media must be a file in this capture directory.')
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await handle.stat({ bigint: true })
      if (!info.isFile() || info.size < 1024n) invalidEvidence('Evidence must be a regular file of at least 1024 bytes.')
      if (!sameFile(info, await lstat(path, { bigint: true })) || (captureFingerprint !== undefined && captureFingerprint !== evidenceFingerprint(info))) {
        invalidEvidence('Evidence changed during verification.')
      }
      const size = Number(info.size)
      const buffer = Buffer.alloc(64 * 1024)
      const hash = createHash('sha256')
      const first = (await handle.read(buffer, 0, buffer.length, null)).bytesRead
      if (first < 24) invalidEvidence('Incomplete evidence header.')
      const header = buffer.subarray(0, first)
      let format = await mediaFormat(header, handle, size, signal)
      if (captureFingerprint !== undefined) format = await checkCaptureFormat(format, header, handle, size, path, signal)
      hash.update(header)
      let bytes = first
      while (bytes <= size) {
        signal?.throwIfAborted()
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
        if (!bytesRead) break
        hash.update(buffer.subarray(0, bytesRead))
        bytes += bytesRead
      }
      if (bytes !== size || await realpath(evidenceDir) !== directory || !sameIdentity(root, await lstat(directory, { bigint: true })) ||
          await realpath(file) !== path || !sameFile(info, await handle.stat({ bigint: true })) || !sameFile(info, await lstat(path, { bigint: true }))) {
        invalidEvidence('Evidence changed during verification.')
      }
      signal?.throwIfAborted()
      return { ...format, sha256: hash.digest('hex'), bytes }
    } finally { await handle.close() }
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof TicketError) throw error
    return invalidEvidence('Cannot read the acceptance evidence file or directory.')
  }
}
