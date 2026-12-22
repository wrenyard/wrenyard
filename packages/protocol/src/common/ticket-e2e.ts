export const TICKET_E2E_STATUSES = ['pending', 'passed', 'failed'] as const;
export type TicketE2EStatus = typeof TICKET_E2E_STATUSES[number];
export interface TicketE2EInput { title: string; description?: string; story_ac_id?: string }
export interface TicketE2EItem extends TicketE2EInput {
  id: string;
  status: TicketE2EStatus;
  evidence: string[];
  note?: string;
  checked_by?: string;
  updated_at: string;
}
