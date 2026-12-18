import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, realpath } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { atomicWriteAsync } from './persistence.mts'
import { canPlanTicket, MAX_TICKET_ATTACHMENT_BYTES, TICKET_ATTACHMENT_TYPES, TICKET_IMAGE_TYPES, type TicketAttachment, type TicketType } from '@wrenyard/protocol/common'
import { readImageHeader, type ImageFormat } from '@wrenyard/paths/image'
import { ticketAttachmentPath } from '@wrenyard/paths/evidence'
import { TicketError, type Ticket } from './types.mts'

const digest = /^[a-f0-9]{64}$/
const safeName = /^[^/\\:<>"|?*\p{Cc}]{1,100}$/u
export const htmlFile = /\.html?$/i
const mimeTypes = new Set<string>(TICKET_ATTACHMENT_TYPES)
const imageTypes = new Set<string>(TICKET_IMAGE_TYPES)

export interface PreparedTicketUpload {
  data: Buffer
  name: string
  mime: TicketAttachment['mime']
  width?: number
  height?: number
  sha256: string
}

export function hasImagePayload(data: Buffer, format: ImageFormat): boolean {
  if (format === 'jpeg') {
    const scan = data.indexOf(Buffer.from([0xff, 0xda]), 2)
    return scan >= 0 && data.indexOf(Buffer.from([0xff, 0xd9]), scan + 2) > scan
  }
  if (format === 'gif') {
    const signature = data.toString('ascii', 0, 6)
    return (signature === 'GIF87a' || signature === 'GIF89a') && data.indexOf(0x2c, 13) !== -1 && data.at(-1) === 0x3b
  }
  if (format === 'png') {
    let imageData = false
    if (data.length < 24 || data.readUInt32BE(8) !== 13) return false
    for (let offset = 8; offset + 12 <= data.length;) {
      const length = data.readUInt32BE(offset)
      const chunk = data.toString('ascii', offset + 4, offset + 8)
      offset += length + 12
      if (offset > data.length) return false
      if (chunk === 'IDAT' && length > 0) imageData = true
      if (chunk === 'IEND') return imageData && length === 0
    }
    return false
  }
  if (data.length < 20) return false
  const end = data.readUInt32LE(4) + 8
  if (end > data.length) return false
  let imageData = false
  let offset = 12
  for (; offset + 8 <= end;) {
    const length = data.readUInt32LE(offset + 4)
    const chunk = data.toString('ascii', offset, offset + 4)
    if (['VP8 ', 'VP8L', 'ANMF'].includes(chunk) && length > 0) imageData = true
    offset += 8 + length + (length % 2)
  }
  return imageData && offset === end
}

function hasMp4Payload(data: Buffer): boolean {
  let fileType = false
  let media = false
  let offset = 0
  for (; offset + 8 <= data.length;) {
    const type = data.toString('latin1', offset + 4, offset + 8)
    let size = data.readUInt32BE(offset)
    let header = 8
    if (size === 1) {
      if (offset + 16 > data.length) return false
      const wide = data.readBigUInt64BE(offset + 8)
      if (wide > BigInt(Number.MAX_SAFE_INTEGER)) return false
      size = Number(wide)
      header = 16
    } else if (size === 0) size = data.length - offset
    if (size < header || size > data.length - offset) return false
    if (type === 'ftyp' && size >= header + 8) fileType = true
    if (type === 'moov' || type === 'mdat') media = true
    offset += size
  }
  return fileType && media && offset === data.length
}

function hasWebMPayload(data: Buffer): boolean {
  return data.length >= 16 && data.readUInt32BE(0) === 0x1a45dfa3 && data.includes(Buffer.from('webm')) && data.includes(Buffer.from('18538067', 'hex'))
}

export function textPayload(data: Buffer): boolean {
  if (data.includes(0)) return false
  try { new TextDecoder('utf-8', { fatal: true }).decode(data); return true } catch { return false }
}

function invalid(): never {
  throw new TicketError('invalid_attachment', 'Attach an image, Markdown, HTML, text, PDF, MP4 or WebM file.')
}

export function prepareTicketUpload(input: { name: string; data: string }): PreparedTicketUpload {
  if (input.data.length > 4 * Math.ceil(MAX_TICKET_ATTACHMENT_BYTES / 3)) {
    throw new TicketError('attachment_too_large', 'Ticket attachments must be 10 MB or smaller.')
  }
  const data = Buffer.from(input.data, 'base64')
  if (data.length > MAX_TICKET_ATTACHMENT_BYTES) throw new TicketError('attachment_too_large', 'Ticket attachments must be 10 MB or smaller.')
  if (!data.length) throw new TicketError('invalid_attachment', 'Ticket attachments must not be empty.')
  if (data.toString('base64') !== input.data) invalid()
  const media = detectAttachmentMedia(input.name, data)
  if (!media) invalid()
  const clean = input.name.split(/[/\\]/).at(-1)!.replace(/[:<>"|?*\p{Cc}]/gu, '_').trim().replace(/^\.+|[. ]+$/g, '') || 'attachment'
  const suffix = media.mime === 'text/html' ? extname(clean) : ''
  const stem = suffix ? clean.slice(0, -suffix.length) : clean
  const name = Array.from(stem).slice(0, 55 - suffix.length).join('') + suffix
  return { data, name, ...media, sha256: createHash('sha256').update(data).digest('hex') }
}

export function detectAttachmentMedia(name: string, data: Buffer): Pick<PreparedTicketUpload, 'mime' | 'width' | 'height'> | undefined {
  if (htmlFile.test(name)) return textPayload(data) ? { mime: 'text/html' } : undefined
  const image = readImageHeader(data)
  let mime: TicketAttachment['mime']
  let width: number | undefined
  let height: number | undefined
  if (image) {
    if (!image.width || !image.height || !hasImagePayload(data, image.format)) invalid()
    mime = `image/${image.format}`
    width = image.width
    height = image.height
  } else {
    const extension = extname(name).toLowerCase()
    if (['.md', '.markdown'].includes(extension) && textPayload(data)) mime = 'text/markdown'
    else if (extension === '.txt' && textPayload(data)) mime = 'text/plain'
    else if (extension === '.pdf' && data.subarray(0, 5).toString() === '%PDF-' && data.subarray(-1024).includes(Buffer.from('%%EOF'))) mime = 'application/pdf'
    else if (extension === '.mp4' && hasMp4Payload(data)) mime = 'video/mp4'
    else if (extension === '.webm' && hasWebMPayload(data)) mime = 'video/webm'
    else return undefined
  }
  return { mime, width, height }
}

function attachmentPath(key: string, sha: string, name: string, mime: TicketAttachment['mime']) {
  const format = mime === 'text/markdown' ? 'md' : mime === 'text/plain' ? 'txt' : mime === 'application/pdf' ? 'pdf' : mime.split('/')[1]
  const extension = format === 'html' ? htmlFile : format === 'jpeg' ? /\.jpe?g$/i : format === 'md' ? /\.(?:md|markdown)$/i : new RegExp(`\\.${format}$`, 'i')
  return `attachments/${key}/${sha.slice(0, 8)}-${name}${extension.test(name) ? '' : `.${format}`}`
}

export function validTicketAttachment(key: string, item: TicketAttachment | null): boolean {
  const dimensions = !imageTypes.has(item?.mime ?? '') || [item?.width, item?.height].every(n => typeof n === 'number' && Number.isSafeInteger(n) && n > 0)
  return !!item && typeof item.name === 'string' && safeName.test(item.name) && !item.name.startsWith('.') &&
    typeof item.sha256 === 'string' && digest.test(item.sha256) && item.id === item.sha256 && mimeTypes.has(item.mime) &&
    item.path === attachmentPath(key, item.sha256, item.name, item.mime) && dimensions &&
    Number.isSafeInteger(item.bytes) && item.bytes > 0 && item.bytes <= MAX_TICKET_ATTACHMENT_BYTES &&
    typeof item.added_at === 'string' && typeof item.added_by === 'string'
}

export function ticketAttachmentFor(key: string, upload: PreparedTicketUpload, actor: string, at: string): TicketAttachment {
  const { data, name, mime, width, height, sha256 } = upload
  return { id: sha256, path: attachmentPath(key, sha256, name, mime), name, mime, ...(width !== undefined && { width }), ...(height !== undefined && { height }),
    bytes: data.length, sha256, added_by: actor, added_at: at }
}

/** Days an attachment outlives its ticket's cleanup: execution tickets keep seven, Stories and Epics thirty. */
export function ticketAttachmentRetentionDays(type: TicketType): number {
  return canPlanTicket(type) ? 30 : 7
}

/** Writes `<KEY>/<file>` below a workspace attachment root, creating every directory (0700) and refusing symbolic links. */
export function writeTicketAttachment(root: string, path: string, data: Buffer): void {
  // Create and resolve the workspace attachment root itself once, then require every ticket directory to be real.
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const parts = path.split('/')
  let parent = realpathSync(root)
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part)
    if (!existsSync(parent)) mkdirSync(parent, { mode: 0o700 })
    if (!lstatSync(parent).isDirectory()) throw new TicketError('invalid_attachment', 'Ticket attachment directories must be real directories.')
  }
  const file = join(parent, parts.at(-1)!)
  const tmp = join(parent, `.${randomUUID()}.tmp`)
  try {
    writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 })
    renameSync(tmp, file)
  } finally { rmSync(tmp, { force: true }) }
}

export async function writeTicketAttachmentAsync(root: string, path: string, data: Buffer): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const parts = path.split('/')
  let parent = await realpath(root)
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part)
    try { await mkdir(parent, { mode: 0o700 }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    if (!(await lstat(parent)).isDirectory()) throw new TicketError('invalid_attachment', 'Ticket attachment directories must be real directories.')
  }
  await atomicWriteAsync(join(parent, parts.at(-1)!), data, 0o600)
}

export type AttachmentSource = Pick<Ticket, 'key' | 'attachments'>

export function attachmentPrompt(workspace: string, ...tickets: AttachmentSource[]): string[] {
  const entries = tickets.flatMap(ticket => (ticket.attachments ?? []).flatMap(item => {
    const path = ticketAttachmentPath(workspace, ticket.key, item.path)
    if (!path) return []
    const type = item.mime === 'text/html' ? 'html' : item.mime === 'application/pdf' ? 'pdf' : item.mime.split('/')[0]
    return [`${type}: ${path}`]
  }))
  return entries.length ? ['## Ticket attachments', ...entries] : []
}
