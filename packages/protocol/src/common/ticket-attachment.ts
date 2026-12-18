export const MAX_TICKET_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_TICKET_ATTACHMENTS_PER_UPLOAD = 20;
export const TICKET_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export const TICKET_ATTACHMENT_TYPES = [
  ...TICKET_IMAGE_TYPES,
  'text/markdown',
  'text/plain',
  'text/html',
  'application/pdf',
  'video/mp4',
  'video/webm',
] as const;

export interface TicketAttachment {
  id: string;
  path: string;
  name: string;
  mime: typeof TICKET_ATTACHMENT_TYPES[number];
  width?: number;
  height?: number;
  bytes: number;
  sha256: string;
  added_by: string;
  added_at: string;
}
