import { MAX_TICKET_ATTACHMENTS_PER_UPLOAD } from '@wrenyard/protocol/common'

export type { TicketMessageAttachments, TicketUploadRefs } from '@wrenyard/protocol/workspace'

export const uploadRefs = { uploads: { type: 'array', items: { type: 'string', pattern: '^[a-f0-9-]{36}$' }, maxItems: MAX_TICKET_ATTACHMENTS_PER_UPLOAD } }
export const messageAttachments = { ...uploadRefs, attachments: { type: 'array', items: { type: 'string', pattern: '\\S' }, maxItems: 20 } }
