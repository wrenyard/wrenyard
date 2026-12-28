import { channelAttachmentUrl, type ChannelMessage } from '@wrenyard/protocol/channel'
import { createVerifiedEvidenceHandler } from '@wrenyard/paths/evidence'
import { uploadedEvidenceImage } from '../../../core/router/evidence-derivatives.mts'
import { parseChannelAttachmentUrl } from '../channel-attachments.mts'
import type { ChannelStore } from '../channel-store.mts'

export const channelEvidenceTool = {
  name: 'evidence_view',
  description: 'View an image attached to a message in this conversation. Use the attachment id from the channel context. Image-capable models also receive the verified image.',
  parameters: { type: 'object', required: ['id'], additionalProperties: false, properties: { id: { type: 'string' } } },
}

export function channelImageContext(message: ChannelMessage) {
  return message.attachments?.map(image => ({ ...image, id: channelAttachmentUrl(message.channelId, message.id, image.sha256) }))
}

type EvidenceScope = { channelId: string; threadRootId?: string } | { privateTarget: string; messageIds: readonly string[] }

export function channelEvidenceViewer(channels: ChannelStore, scope: EvidenceScope) {
  return async (args: string, acceptsImages: boolean, signal: AbortSignal) => {
    try {
      const { id, frame, atSeconds } = JSON.parse(args) as { id?: unknown; frame?: unknown; atSeconds?: unknown }
      if (frame !== undefined || atSeconds !== undefined) throw new Error('Frame selection requires captured video evidence.')
      const target = typeof id === 'string' ? parseChannelAttachmentUrl(id) : null
      if (!target) throw new Error('Unknown attachment')
      let message: ChannelMessage | undefined
      if ('privateTarget' in scope) {
        if (!scope.messageIds.includes(target.messageId)) throw new Error('Unknown attachment')
        message = await channels.getPrivateMessage(scope.privateTarget, target.messageId)
        if (message?.channelId !== target.channelId) throw new Error('Unknown attachment')
      } else {
        if (scope.channelId !== target.channelId) throw new Error('Unknown attachment')
        message = await channels.getMessage(target.channelId, target.messageId)
        if (message.threadRootId !== scope.threadRootId && message.id !== scope.threadRootId) throw new Error('Unknown attachment')
      }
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
