import { createHash } from 'node:crypto'
import { canPlanTicket, isUnpassedAc, TICKET_AC_STATUSES } from '@wrenyard/protocol/common'
import { portableTicketText } from './portable-text.mts'
import { TicketError, type AcceptanceArtifactMeta, type Ticket, type TicketACInput, type TicketACItem } from './types.mts'

/** Visual acceptance evidence is opt-in: a ticket asks for it by declaring AC items. */
export function declaresAC(ticket: Pick<Ticket, 'ac'>): boolean {
  return !!ticket.ac?.length
}

/** Pending and failed items still need a decision. */
export function hasUnpassedAC(ticket: Pick<Ticket, 'ac'>): boolean {
  return Boolean(ticket.ac?.some(isUnpassedAc))
}

/** Whether declared AC items require fresh captured media (failed items, or pending items with no bound evidence). */
export function needsACMedia(ticket: Pick<Ticket, 'ac'>): boolean {
  return Boolean(ticket.ac?.some(item => item.status === 'failed' || (item.status === 'pending' && item.evidence.length === 0)))
}

function clipped(value: string, limit: number): string {
  return Array.from(value.trim()).slice(0, limit).join('')
}

export function ticketACItems(input: TicketACInput[] | undefined, type: Ticket['type'], now: string): TicketACItem[] {
  if (!input) return []
  if (canPlanTicket(type) && input.length) throw new TicketError('invalid_ac', 'AC items are available only on Task, Bug and Subtask tickets.')
  return input.map((item, index) => {
    const title = typeof item.title === 'string' ? item.title.trim() : ''
    const description = typeof item.description === 'string' ? item.description.trim() : ''
    if (!title || Array.from(title).length > 40 || description && Array.from(description).length > 200) {
      throw new TicketError('invalid_ac', 'Each AC item needs a title of at most 40 characters and a description of at most 200 characters.')
    }
    return { id: `ac${index + 1}`, title: clipped(title, 40), ...(description ? { description: clipped(description, 200) } : {}),
      ...(typeof item.story_ac_id === 'string' && item.story_ac_id.trim() ? { story_ac_id: item.story_ac_id.trim() } : {}),
      status: 'pending', evidence: [], updated_at: now }
  })
}

/** Accepts both unified `ac<n>` IDs and legacy `e<n>` IDs from historical ticket records. */
export function validTicketAC(item: TicketACItem | null): boolean {
  return !!item && typeof item.id === 'string' && /^(?:ac|e)[1-9]\d*$/.test(item.id) &&
    typeof item.title === 'string' && !!item.title.trim() && Array.from(item.title).length <= 40 &&
    (item.description === undefined || typeof item.description === 'string' && Array.from(item.description).length <= 200) &&
    TICKET_AC_STATUSES.includes(item.status) && Array.isArray(item.evidence) &&
    item.evidence.every(id => typeof id === 'string' && /^ev:[a-f0-9]{8}$/.test(id)) &&
    (item.note === undefined || typeof item.note === 'string') &&
    (item.checked_by === undefined || typeof item.checked_by === 'string') && typeof item.updated_at === 'string'
}

export function evidenceFileId(uri: string): string {
  return `ev:${createHash('sha256').update(uri).digest('hex').slice(0, 8)}`
}

export function retainBoundEvidence(ticket: Ticket, artifacts: AcceptanceArtifactMeta[]): AcceptanceArtifactMeta[] {
  const bound = new Set((ticket.ac ?? []).flatMap(item => item.evidence))
  const retained = (ticket.meta?.acceptance_evidence ?? []).filter(item => bound.has(evidenceFileId(item.uri)))
  return [...new Map([...retained, ...artifacts].map(item => [item.uri, item])).values()]
}

/** Drop bound evidence ids whose artifact is no longer listed in the ticket meta. */
export function pruneDanglingEvidence(ticket: Ticket, now: string): boolean {
  const available = new Set((ticket.meta?.acceptance_evidence ?? []).map(item => evidenceFileId(item.uri)))
  let changed = false
  for (const item of ticket.ac ?? []) {
    const retained = item.evidence.filter(id => available.has(id))
    if (retained.length === item.evidence.length) continue
    item.evidence = retained
    item.updated_at = now
    changed = true
  }
  return changed
}

/** Bind captured media without judging whether it satisfies the acceptance item. Compatible with both `ac/<id>/` and legacy `e2e/<id>/`. */
export function bindTicketACEvidence(ticket: Ticket, artifacts: AcceptanceArtifactMeta[], now = new Date().toISOString()): boolean {
  let changed = false
  for (const item of ticket.ac ?? []) {
    for (const artifact of artifacts) {
      const parts = artifact.uri.split('/')
      const parent = Math.max(parts.lastIndexOf('ac'), parts.lastIndexOf('e2e'))
      if (parent < 0 || parts[parent + 1] !== item.id) continue
      const id = evidenceFileId(artifact.uri)
      if (!item.evidence.includes(id)) {
        item.evidence.push(id)
        item.updated_at = now
        changed = true
      }
    }
  }
  return changed
}

/** Convert only historical command-less execution gates during the startup migration. */
export function migrateTicketAC(ticket: Ticket, now: string): number {
  if (canPlanTicket(ticket.type)) return 0
  const items = [...(ticket.ac ?? [])]
  const previousCount = items.length
  // Only completed history keeps a recorded verdict; in-flight work must be judged again with bound evidence.
  const completed = ticket.status === 'done'
  const reserved = new Set(items.map(item => item.id))
  let next = 1
  const retained = ticket.spec_tests.filter(spec => {
    if (spec.command?.trim() || !spec.rule.trim()) return true
    while (reserved.has(`ac${next}`)) next++
    const status = completed && (spec.status === 'passed' || spec.status === 'failed') ? spec.status : 'pending'
    items.push({ id: `ac${next++}`, title: clipped(spec.rule, 40), ...(spec.example ? { description: clipped(spec.example, 200) } : {}),
      status, evidence: [], updated_at: spec.updated_at || now })
    return false
  })
  const count = items.length - previousCount
  if (count) {
    ticket.spec_tests = retained
    ticket.ac = items
  }
  return count
}

export function portableACNote(note: string): string {
  const text = portableTicketText(note.trim())
  if (!text) throw new TicketError('invalid_ac', 'Supply an AC decision note.')
  return text
}
