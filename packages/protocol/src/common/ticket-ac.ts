export const TICKET_AC_DECISIONS = ['passed', 'failed', 'skipped'] as const;
export const TICKET_AC_STATUSES = ['pending', ...TICKET_AC_DECISIONS] as const;
export type TicketAcStatus = typeof TICKET_AC_STATUSES[number];
export type TicketAcDecision = typeof TICKET_AC_DECISIONS[number];
export const ticketAcStatusText = { pending: '待验收', passed: '已通过', failed: '未通过', skipped: '已跳过' } as const;
export function isUnpassedAc({ status }: { status: TicketAcStatus }): boolean {
  return status === 'pending' || status === 'failed';
}
export interface TicketACInput { title: string; description?: string; story_ac_id?: string }
export interface TicketACItem extends TicketACInput {
  id: string;
  status: TicketAcStatus;
  evidence: string[];
  note?: string;
  checked_by?: string;
  updated_at: string;
}
