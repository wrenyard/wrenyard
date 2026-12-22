import type { ToolSpec } from '@wrenyard/ai/transport'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { TicketAttachment } from '@wrenyard/protocol/common'
import { ticketAttachmentPath } from '@wrenyard/paths/evidence'
import type { AcceptanceArtifactMeta } from '../ticket/types.mts'
import { evidenceFileId } from '../ticket/e2e.mts'
import { describeEvidence, evidenceImage, uploadedEvidenceImage, uploadedEvidenceVideo, type UploadedVideoEvidence } from './evidence-derivatives.mts'

export const evidenceViewTool: ToolSpec = {
  name: 'evidence_view',
  description: 'View verified ticket evidence by its evidence URI or ev: file id. Returns metadata and the Worker description. Image-capable models also receive the normalized image or video contact sheet. Set frame to view a numbered video frame.',
  parameters: { type: 'object', additionalProperties: false, required: ['id'], properties: {
    id: { type: 'string' }, frame: { type: 'integer', minimum: 1, maximum: 8 },
  } },
}

export async function viewEvidenceUpload(attachment: TicketAttachment, workspace: string, key: string, args: unknown, acceptsImages: boolean, signal: AbortSignal) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(name => name !== 'id' && name !== 'frame') ||
      (args as { id?: unknown }).id !== attachment.id) {
    throw new Error('Select an attachment id verified for this ticket.')
  }
  if ((args as { frame?: unknown }).frame !== undefined) throw new Error('Frame selection requires captured video evidence.')
  const { id, name, mime, bytes: size, sha256, width, height } = attachment
  const video = mime.startsWith('video/')
  const source = acceptsImages && (video || mime.startsWith('image/')) && ticketAttachmentPath(workspace, key, attachment.path)
  const bytes = source ? await readFile(source, { signal }).catch(() => undefined) : undefined
  signal.throwIfAborted()
  const verified = bytes?.length === size && createHash('sha256').update(bytes).digest('hex') === sha256 ? bytes : undefined
  let preview: UploadedVideoEvidence = {}
  if (verified) preview = video ? await uploadedEvidenceVideo(verified, signal) : { image: await uploadedEvidenceImage(verified, signal) }
  const { image, ...details } = preview
  const text = { type: 'text' as const, text: JSON.stringify({ id, name, mime, bytes: size, width, height, ...details,
    imageStatus: image ? 'available' : acceptsImages ? 'unavailable' : 'text-only' }) }
  return { status: 'done' as const, result: image ? [text, image] : [text] }
}

export async function viewEvidence(key: string, artifacts: AcceptanceArtifactMeta[], args: unknown, acceptsImages: boolean) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(name => name !== 'id' && name !== 'frame')) {
    throw new Error('Supply an evidence id and optionally a video frame number.')
  }
  const { id, frame } = args as { id?: unknown; frame?: unknown }
  const artifact = artifacts.find(item => item.uri === id && item.uri.startsWith(`state://evidence/${key}/`)) ??
    artifacts.find(item => evidenceFileId(item.uri) === id && item.uri.startsWith(`state://evidence/${key}/`))
  if (!artifact) {
    const available = [...new Set(artifacts.map(item => evidenceFileId(item.uri)))]
    throw new Error(available.length
      ? `Select an evidence id verified for this ticket. Available evidence ids: ${available.join(', ')}`
      : 'Select an evidence id verified for this ticket. This ticket has no verified evidence.')
  }
  if (frame !== undefined && (artifact.kind !== 'video' || typeof frame !== 'number' || !Number.isInteger(frame) || frame < 1 || frame > 8)) {
    throw new Error('Select a video frame number from 1 to 8.')
  }
  const manifest = await describeEvidence(key, artifact)
  const image = acceptsImages ? await evidenceImage(key, manifest, frame) : undefined
  const imageStatus = image ? 'available' : acceptsImages ? 'unavailable' : 'text-only'
  const text = { type: 'text' as const, text: JSON.stringify({ ...manifest, description: manifest.description ?? null, imageStatus }) }
  return { status: 'done' as const, result: image ? [text, image] : [text] }
}
