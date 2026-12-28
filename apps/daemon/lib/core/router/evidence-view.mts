import type { ToolSpec } from '@wrenyard/ai/transport'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { TicketAttachment } from '@wrenyard/protocol/common'
import { ticketAttachmentPath } from '@wrenyard/paths/evidence'
import type { AcceptanceArtifactMeta, TicketView } from '../ticket/types.mts'
import { readTicketFile, ticketEvidenceSources } from '../ticket/files.mts'
import { evidenceFileId } from '../ticket/ac.mts'
import { clampVideoTimestamp, describeEvidence, evidenceImage, evidenceVideoFrame, uploadedEvidenceImage, uploadedEvidenceVideo,
  type UploadedVideoEvidence, type VideoFrameEvidence } from './evidence-derivatives.mts'

export const evidenceViewTool: ToolSpec = {
  name: 'ticket_attachments_view',
  description: 'View verified ticket evidence by its evidence URI or ev: file id. Returns metadata and the Worker description. Image-capable models also receive the normalized image or video contact sheet. For a video, set frame (1-8) for a pre-sliced frame or atSeconds (>= 0) to extract a frame at that timestamp (mutually exclusive).',
  parameters: { type: 'object', additionalProperties: false, required: ['id'], properties: {
    id: { type: 'string' }, frame: { type: 'integer', minimum: 1, maximum: 8 },
    atSeconds: { type: 'number', minimum: 0 },
  } },
}

export async function viewTicketAttachment(workspace: string, ticket: TicketView, artifacts: AcceptanceArtifactMeta[],
  args: { id: string; frame?: number; atSeconds?: number }, acceptsImages = true, signal = new AbortController().signal) {
  const upload = ticket.attachments?.find(item => item.id === args.id)
  if (upload?.mime.startsWith('text/')) {
    parseVideoSelection(args, false)
    const file = await readTicketFile(workspace, ticket, upload.id)
    return { status: 'done' as const, result: [{ type: 'text' as const, text: JSON.stringify(file) }] }
  }
  if (upload) return viewEvidenceUpload(upload, workspace, ticket.key, args, acceptsImages, signal)
  const sources = ticketEvidenceSources(ticket, artifacts)
  const source = sources.find(({ artifact }) => artifact.uri === args.id || evidenceFileId(artifact.uri) === args.id)
  return viewEvidence(source?.key ?? ticket.key, source ? [source.artifact] : artifacts, args, acceptsImages, signal)
}

function parseVideoSelection(args: { frame?: unknown; atSeconds?: unknown }, isVideo: boolean) {
  const { frame, atSeconds } = args
  if (frame !== undefined && atSeconds !== undefined) {
    throw new Error('Specify either frame or atSeconds, not both.')
  }
  if (frame !== undefined && (!isVideo || typeof frame !== 'number' || !Number.isInteger(frame) || frame < 1 || frame > 8)) {
    throw new Error('Select a video frame number from 1 to 8.')
  }
  if (atSeconds !== undefined && (!isVideo || typeof atSeconds !== 'number' || !Number.isFinite(atSeconds) || atSeconds < 0)) {
    throw new Error(isVideo
      ? 'Select a finite non-negative atSeconds timestamp.'
      : 'Timestamp frame extraction (atSeconds) requires video evidence.')
  }
  return { frame: frame as number | undefined, atSeconds: atSeconds as number | undefined }
}

export async function viewEvidenceUpload(attachment: TicketAttachment, workspace: string, key: string, args: unknown, acceptsImages: boolean, signal: AbortSignal) {
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(name => name !== 'id' && name !== 'frame' && name !== 'atSeconds') ||
      (args as { id?: unknown }).id !== attachment.id) {
    throw new Error('Select an attachment id verified for this ticket.')
  }
  const { id, name, mime, bytes: size, sha256, width, height } = attachment
  const video = mime.startsWith('video/')
  const { frame, atSeconds } = parseVideoSelection(args as { frame?: unknown; atSeconds?: unknown }, video)
  const source = acceptsImages && (video || mime.startsWith('image/')) && ticketAttachmentPath(workspace, key, attachment.path)
  const bytes = source ? await readFile(source, { signal }).catch(() => undefined) : undefined
  signal.throwIfAborted()
  const verified = bytes?.length === size && createHash('sha256').update(bytes).digest('hex') === sha256 ? bytes : undefined
  let preview: UploadedVideoEvidence = {}
  if (verified) preview = video ? await uploadedEvidenceVideo(verified, signal, frame, atSeconds) : { image: await uploadedEvidenceImage(verified, signal) }
  else if (atSeconds !== undefined && !acceptsImages) preview = { atSeconds: Number(atSeconds.toFixed(3)) }
  const { image, ...details } = preview
  const text = { type: 'text' as const, text: JSON.stringify({ id, name, mime, bytes: size, width, height, ...details,
    imageStatus: image ? 'available' : acceptsImages ? 'unavailable' : 'text-only' }) }
  return { status: 'done' as const, result: image ? [text, image] : [text] }
}

export async function viewEvidence(key: string, artifacts: AcceptanceArtifactMeta[], args: unknown, acceptsImages: boolean, signal?: AbortSignal) {
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(name => name !== 'id' && name !== 'frame' && name !== 'atSeconds')) {
    throw new Error('Supply an evidence id and optionally a video frame number or atSeconds timestamp.')
  }
  const { id } = args as { id?: unknown }
  const artifact = artifacts.find(item => item.uri === id && item.uri.startsWith(`state://evidence/${key}/`)) ??
    artifacts.find(item => evidenceFileId(item.uri) === id && item.uri.startsWith(`state://evidence/${key}/`))
  if (!artifact) {
    const available = [...new Set(artifacts.map(item => evidenceFileId(item.uri)))]
    throw new Error(available.length
      ? `Select an evidence id verified for this ticket. Available evidence ids: ${available.join(', ')}`
      : 'Select an evidence id verified for this ticket. This ticket has no verified evidence.')
  }
  const { frame, atSeconds } = parseVideoSelection(args as { frame?: unknown; atSeconds?: unknown }, artifact.kind === 'video')
  const manifest = await describeEvidence(key, artifact)
  let preview: VideoFrameEvidence = {}
  if (acceptsImages) {
    preview = atSeconds === undefined
      ? { image: await evidenceImage(key, manifest, frame) }
      : await evidenceVideoFrame(key, manifest, atSeconds, signal)
  } else if (atSeconds !== undefined) {
    const clamped = clampVideoTimestamp(atSeconds, manifest.durationMs)
    preview = { atSeconds: clamped.atSeconds, ...(clamped.clamped && { clamped: true }) }
  }
  const { image, ...details } = preview
  const imageStatus = image ? 'available' : acceptsImages ? 'unavailable' : 'text-only'
  const text = { type: 'text' as const, text: JSON.stringify({ ...manifest, ...details, description: manifest.description ?? null, imageStatus }) }
  return { status: 'done' as const, result: image ? [text, image] : [text] }
}
