import type { TicketDeliveryTarget } from '@wrenyard/protocol/common'
import { reviewIntentHash } from './intent-tree.mts'
import type { DeliveryIntent } from '../router/types.mts'
import type { Ticket, TicketApproval } from './types.mts'

export function currentTicketLabels(labels: string[]): string[] {
  return labels.filter(label => !label.startsWith('delivery:'))
}

/** Normalize in memory for reads. TicketBoard persists the same conversion under its write lock. */
export function normalizeLegacyDelivery(ticket: Ticket & { delivery?: unknown }, target: () => TicketDeliveryTarget | null): void {
  const approval: (TicketApproval & { delivery?: unknown }) | undefined = ticket.meta?.human_approval
  const legacyApproval = approval && Object.hasOwn(approval, 'delivery') && approval
  const labels = currentTicketLabels(ticket.labels)
  const oldHash = legacyApproval && reviewIntentHash(ticket)
  if (ticket.deliver_to?.startsWith('origin/')) ticket.deliver_to = ticket.deliver_to.slice('origin/'.length)
  delete ticket.delivery
  ticket.labels = labels
  if (legacyApproval) {
    const current = target()
    const equivalent = !current || legacyApproval.delivery === 'push' || legacyApproval.delivery === 'merge-local'
    if (equivalent && legacyApproval.intent_hash === oldHash) {
      const hash = reviewIntentHash(ticket)
      legacyApproval.intent_hash = hash
      const instruction = ticket.meta?.pending_instruction
      if (instruction?.id === legacyApproval.instruction_id && instruction.intent_hash === oldHash) instruction.intent_hash = hash
    } else legacyApproval.invalidated = true
    legacyApproval.delivery_target = current
    delete legacyApproval.delivery
  } else if (approval?.delivery_target?.push) {
    const current = target()
    if (current?.branch !== approval.delivery_target.branch) approval.invalidated = true
    approval.delivery_target = current
  }
}

/** Interrupted deliveries from older versions also resume locally. */
export function normalizeDeliveryIntent(intent: DeliveryIntent & { mode?: unknown }): DeliveryIntent {
  intent.push = false
  delete intent.mode
  return intent
}
