export interface TicketDeliveryTarget {
  branch: string
  isDefault: boolean
}

export function isNonLocalBranch(branch: string): boolean {
  return branch.startsWith('origin/') || branch.startsWith('refs/')
}

export function deliveryTargetLabel(target: TicketDeliveryTarget | null): string {
  if (!target) return '无'
  return target.isDefault ? `${target.branch}（默认）` : target.branch
}

/** These requests can wait for a project's delivery lock and spec tests. */
export function isTicketDeliveryRequest(method: string, params: unknown): boolean {
  if (method === 'ticket.deliver' || method === 'ticket.close') return true
  if (!params || typeof params !== 'object') return false
  return (method === 'ticket.transition' && 'to' in params && params.to === 'done') ||
    (method === 'channel.card.action' && 'action' in params && params.action === 'resolve_decision')
}
