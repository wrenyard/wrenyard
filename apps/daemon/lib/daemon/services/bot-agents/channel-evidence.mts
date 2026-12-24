import { channelAttachmentUrl, type ChannelMessage } from '@wrenyard/protocol/channel'
import { createVerifiedEvidenceHandler } from '@wrenyard/paths/evidence'
import type { RpcRouter } from '../../../server/rpc-router.mts'
import { readTicketFile } from '../../../core/ticket/files.mts'
import { viewEvidence, viewEvidenceUpload, evidenceViewTool } from '../../../core/router/evidence-view.mts'
import { uploadedEvidenceImage } from '../../../core/router/evidence-derivatives.mts'
import { parseChannelAttachmentUrl } from '../channel-attachments.mts'
import type { TicketView } from '../../../core/ticket/types.mts'
import type { ChannelStore } from '../channel-store.mts'

export const channelEvidenceTool = {
  ...evidenceViewTool,
  description: 'View an image attached to a message in this conversation. Use the attachment id from the channel context. Image-capable models also receive the verified image.',
  parameters: { type: 'object', required: ['id'], additionalProperties: false, properties: { id: { type: 'string' } } },
}

export function channelImageContext(message: ChannelMessage) {
  return message.attachments?.map(image => ({ ...image, id: channelAttachmentUrl(message.channelId, message.id, image.sha256) }))
}

export function channelEvidenceViewer(channels: ChannelStore, scope: { channelId: string; threadRootId?: string }) {
  return async (args: string, acceptsImages: boolean, signal: AbortSignal) => {
    try {
      const { id, frame, atSeconds } = JSON.parse(args) as { id?: unknown; frame?: unknown; atSeconds?: unknown }
      if (frame !== undefined || atSeconds !== undefined) throw new Error('Frame selection requires captured video evidence.')
      const target = typeof id === 'string' ? parseChannelAttachmentUrl(id) : null
      if (!target || scope.channelId !== target.channelId) throw new Error('Unknown attachment')
      const message = await channels.getMessage(target.channelId, target.messageId)
      if (message.threadRootId !== scope.threadRootId && message.id !== scope.threadRootId) throw new Error('Unknown attachment')
      const attachment = channelImageContext(message)?.find(image => image.id === id)
      if (!attachment?.width || !attachment.height) throw new Error('Unknown image attachment')
      const media = await channels.resolveAttachment(target.channelId, target.messageId, target.sha256)
      if (!media) throw new Error('Unknown attachment')
      const serve = createVerifiedEvidenceHandler(async () => ({ ...media, isCurrent: () => true }))
      const response = await serve(new Request(`http://localhost${attachment.id}`, { method: acceptsImages ? 'GET' : 'HEAD', signal }))
      if (!response.ok) throw new Error('Image unavailable')
      const image = acceptsImages ? await uploadedEvidenceImage(Buffer.from(await response.arrayBuffer()), signal) : undefined
      const imageStatus = image ? 'available' : acceptsImages ? 'unavailable' : 'text-only'
      const text = { type: 'text' as const, text: JSON.stringify({ ...attachment, imageStatus }) }
      return { status: 'done' as const, result: image ? [text, image] : [text] }
    } catch {
      return { status: 'failed' as const, result: 'Select an available image attachment id from this conversation.' }
    }
  }
}

function projectInScope(scope: '*' | ReadonlySet<string>, project: unknown): boolean {
  if (scope === '*') return true
  if (typeof project !== 'string' || project === '') return false
  if (project.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) return false
  return [...scope].some(grant => project === grant || project.startsWith(`${grant}/`))
}

export function unifiedEvidenceViewer(options: {
  channels: ChannelStore
  rpc: Pick<RpcRouter, 'invoke'>
  workspace: string
  scope?: { channelId: string; threadRootId?: string }
  projects: '*' | ReadonlySet<string>
}) {
  return async (raw: string, acceptsImages: boolean, signal: AbortSignal) => {
    const args = JSON.parse(raw) as { id?: unknown; ticketKey?: unknown; frame?: unknown; atSeconds?: unknown }
    const id = typeof args.id === 'string' ? args.id : undefined
    if (!id) throw new Error('Supply an evidence id.')
    if (parseChannelAttachmentUrl(id)) {
      if (!options.scope) throw new Error('Select an available image attachment id from this conversation.')
      return channelEvidenceViewer(options.channels, options.scope)(raw, acceptsImages, signal)
    }
    const uriKey = /^state:\/\/evidence\/([^/]+)\//.exec(id)?.[1]
    const ticketKey = typeof args.ticketKey === 'string' && args.ticketKey.trim() ? args.ticketKey.trim() : uriKey
    if (!ticketKey) throw new Error('Provide ticketKey for this ticket evidence id.')
    let ticket: TicketView
    try {
      ticket = await options.rpc.invoke('ticket.get', { key: ticketKey }) as TicketView
    } catch {
      throw new Error(`Ticket ${ticketKey} does not exist.`)
    }
    if (!projectInScope(options.projects, ticket.project)) throw new Error(`Ticket ${ticketKey} does not exist.`)
    const attachment = ticket.attachments?.find(item => item.id === id || `att:${item.id}` === id)
    if (attachment) {
      const normalized = { id: attachment.id, ...(args.frame !== undefined && { frame: args.frame }), ...(args.atSeconds !== undefined && { atSeconds: args.atSeconds }) }
      if (attachment.mime.startsWith('text/')) {
        if (args.frame !== undefined) throw new Error('Select a video frame number from 1 to 8.')
        if (args.atSeconds !== undefined) throw new Error('Timestamp frame extraction (atSeconds) requires video evidence.')
        return { status: 'done' as const, result: JSON.stringify(await readTicketFile(options.workspace, ticket, attachment.id)) }
      }
      return viewEvidenceUpload(attachment, options.workspace, ticket.key, normalized, acceptsImages, signal)
    }
    const evidence = await options.rpc.invoke('ticket.evidence', { key: ticket.key }) as { meta?: { acceptance_evidence?: import('@wrenyard/protocol/workspace').AcceptanceArtifactMeta[] } | null }
    return viewEvidence(ticket.key, evidence.meta?.acceptance_evidence ?? [],
      { id, ...(args.frame !== undefined && { frame: args.frame }), ...(args.atSeconds !== undefined && { atSeconds: args.atSeconds }) }, acceptsImages, signal)
  }
}
