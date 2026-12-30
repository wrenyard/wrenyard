import { createHash, randomUUID } from 'node:crypto'
import { mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { CHANNEL_ATTACHMENT_TYPES, MAX_CHANNEL_ATTACHMENT_BYTES, MAX_CHANNEL_VIDEO_BYTES, type ChannelAttachment } from '@wrenyard/protocol/channel'
import { MAX_TICKET_ATTACHMENTS_PER_UPLOAD, TICKET_IMAGE_TYPES } from '@wrenyard/protocol/common'
import { detectAttachmentMedia, textPayload } from '../../core/ticket/attachments.mts'
import { TicketError } from '../../core/ticket/types.mts'

export const channelPathId = /^[A-Za-z0-9_-]{1,64}$/
export const attachmentDigest = /^[a-f0-9]{64}$/
const imageTypes = new Set<string>(TICKET_IMAGE_TYPES)
const textTypes = new Map<string, ChannelAttachment['mime']>([
  ['.json', 'application/json'], ['.csv', 'text/csv'], ['.log', 'text/plain'],
  ['.svg', 'image/svg+xml'],
])

export function parseChannelAttachmentUrl(path: string) {
  const match = /^\/api\/channel-media\/([A-Za-z0-9_-]{1,64})\/([^/]+)\/([a-f0-9]{64})$/.exec(path)
  if (!match) return null
  try { return { channelId: match[1], messageId: decodeURIComponent(match[2]), sha256: match[3] } }
  catch { return null }
}

function safeName(name: unknown): name is string {
  return typeof name === 'string' && /^[^/\\:<>"|?*\p{Cc}\p{Cs}\p{Bidi_Control}]{1,100}$/u.test(name) &&
    !name.startsWith('.') && !name.endsWith('.') && name === name.trim()
}

export function checkChannelFileSize(name: string, bytes: number) {
  const limit = /\.(mp4|webm)$/i.test(name) ? MAX_CHANNEL_VIDEO_BYTES : MAX_CHANNEL_ATTACHMENT_BYTES
  if (bytes > limit) throw new TicketError('attachment_too_large', `Channel attachment ${name} exceeds ${limit / 1024 / 1024} MiB.`)
  if (!bytes) throw new TicketError('invalid_attachment', `Channel attachment ${name} is empty.`)
}

function fileMedia(name: string, data: Buffer): Pick<ChannelAttachment, 'mime' | 'width' | 'height'> {
  const media = detectAttachmentMedia(name, data)
  if (media) return media
  const extension = extname(name).toLowerCase()
  const mime = textTypes.get(extension)
  if (mime && textPayload(data)) return { mime }
  if (extension === '.zip' && data.length >= 22 && (data.readUInt32BE() === 0x504b0304 || data.readUInt32BE() === 0x504b0506) &&
      data.subarray(-65557).includes(Buffer.from('504b0506', 'hex'))) return { mime: 'application/zip' }
  throw new TicketError('invalid_attachment', `Unsupported or invalid channel attachment: ${name}`)
}

export type ChannelUpload = ChannelAttachment & { data: Buffer }

/** Local uploads already have bytes. Decode RPC data and hash in bounded slices between event loop turns. */
export async function prepareChannelUpload(name: string, input: string | Buffer): Promise<ChannelUpload> {
  if (!safeName(name)) throw new TicketError('invalid_attachment', 'Invalid channel attachment filename.')
  const encoded = typeof input === 'string'
  const bytes = encoded ? Buffer.byteLength(input, 'base64') : input.length
  checkChannelFileSize(name, bytes)
  const data = encoded ? Buffer.allocUnsafe(bytes) : input
  const hash = createHash('sha256')
  const step = 768 * 1024
  for (let offset = 0; offset < bytes; offset += step) {
    if (offset) await setImmediate()
    const chunk = data.subarray(offset, offset + step)
    if (encoded) {
      const part = input.slice(offset / 3 * 4, (offset + step) / 3 * 4)
      if (chunk.write(part, 'base64') !== chunk.length || chunk.toString('base64') !== part) {
        throw new TicketError('invalid_attachment', 'Invalid base64 channel attachment.')
      }
    }
    hash.update(chunk)
  }
  const { mime, width, height } = fileMedia(name, data)
  if (!mime.startsWith('video/') && bytes > MAX_CHANNEL_ATTACHMENT_BYTES) throw new TicketError('attachment_too_large', 'Channel files must be 20 MiB or smaller.')
  return { name, mime, ...(width && height ? { width, height } : {}), bytes, sha256: hash.digest('hex'), data }
}

export function restoreChannelAttachments(value: unknown): ChannelAttachment[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_TICKET_ATTACHMENTS_PER_UPLOAD) return
  const files: ChannelAttachment[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') return
    const { name, mime, width, height, bytes, sha256 } = item
    if (!safeName(name) || !CHANNEL_ATTACHMENT_TYPES.includes(mime) || !Number.isSafeInteger(bytes) || bytes <= 0 ||
        bytes > (mime.startsWith('video/') ? MAX_CHANNEL_VIDEO_BYTES : MAX_CHANNEL_ATTACHMENT_BYTES) ||
        typeof sha256 !== 'string' || !attachmentDigest.test(sha256)) return
    const image = imageTypes.has(mime)
    if (image && ![width, height].every(n => Number.isSafeInteger(n) && n > 0)) return
    files.push({ name, mime, ...(image && { width, height }), bytes, sha256 })
  }
  return files
}

export class ChannelAttachmentFiles {
  constructor(private readonly stateRoot: string, private readonly workspaceHash: string) {}

  async #directory(channelId: string, create = false) {
    if (!channelPathId.test(channelId)) throw new Error('Invalid channel ID')
    if (create) await mkdir(this.stateRoot, { recursive: true, mode: 0o700 })
    let directory = await realpath(this.stateRoot)
    for (const part of ['channels', this.workspaceHash, 'images', channelId]) {
      directory = join(directory, part)
      if (create) await mkdir(directory, { recursive: true, mode: 0o700 })
      if (await realpath(directory) !== directory) throw new Error('Invalid attachment directory')
    }
    return directory
  }

  async write(channelId: string, uploads: ChannelUpload[]): Promise<ChannelAttachment[]> {
    if (!uploads.length) return []
    const directory = await this.#directory(channelId, true)
    const files: ChannelAttachment[] = []
    for (const { data, ...file } of new Map(uploads.map(upload => [upload.sha256, upload])).values()) {
      const temp = join(directory, `.${randomUUID()}.tmp`)
      try {
        await writeFile(temp, data, { flag: 'wx', mode: 0o600 })
        await rename(temp, join(directory, file.sha256))
      } finally { await rm(temp, { force: true }) }
      files.push(file)
    }
    return files
  }

  async resolve(channelId: string, file: ChannelAttachment) {
    if (!attachmentDigest.test(file.sha256)) return null
    const path = join(await this.#directory(channelId), file.sha256)
    const inline = imageTypes.has(file.mime) || file.mime.startsWith('video/')
    return {
      path,
      mime: file.mime,
      digest: file.sha256,
      bytes: file.bytes,
      ...(inline ? { inlineName: file.name } : { downloadName: file.name }),
    }
  }
}
