import { createHash } from 'node:crypto'
import { canPlanTicket } from '@wrenyard/protocol/common'
import { portableTicketText } from './portable-text.mts'
import { TicketError, type AcceptanceArtifactMeta, type Ticket, type TicketE2EInput, type TicketE2EItem } from './types.mts'

/** Visual acceptance evidence is opt-in: a ticket asks for it by declaring E2E items. */
export function declaresE2E(ticket: Pick<Ticket, 'e2e'>): boolean {
  return !!ticket.e2e?.length
}

/** Whether any declared E2E item is not yet marked passed. */
export function hasUnpassedE2E(ticket: Pick<Ticket, 'e2e'>): boolean {
  return Boolean(ticket.e2e?.some(item => item.status !== 'passed'))
}

/** Whether declared E2E items require fresh captured media (failed items, or pending items with no bound evidence). */
export function needsE2EMedia(ticket: Pick<Ticket, 'e2e'>): boolean {
  return Boolean(ticket.e2e?.some(item => item.status === 'failed' || (item.status === 'pending' && item.evidence.length === 0)))
}

function clipped(value: string, limit: number): string {
  return Array.from(value.trim()).slice(0, limit).join('')
}

export function ticketE2EItems(input: TicketE2EInput[] | undefined, type: Ticket['type'], now: string): TicketE2EItem[] {
  if (!input) return []
  if (canPlanTicket(type) && input.length) throw new TicketError('invalid_e2e', 'E2E items are available only on Task, Bug and Subtask tickets.')
  return input.map((item, index) => {
    const title = typeof item.title === 'string' ? item.title.trim() : ''
    const description = typeof item.description === 'string' ? item.description.trim() : ''
    if (!title || Array.from(title).length > 40 || description && Array.from(description).length > 200) {
      throw new TicketError('invalid_e2e', 'Each E2E item needs a title of at most 40 characters and a description of at most 200 characters.')
    }
    return { id: `e${index + 1}`, title: clipped(title, 40), ...(description ? { description: clipped(description, 200) } : {}),
      ...(typeof item.story_ac_id === 'string' && item.story_ac_id.trim() ? { story_ac_id: item.story_ac_id.trim() } : {}),
      status: 'pending', evidence: [], updated_at: now }
  })
}

export function validTicketE2E(item: TicketE2EItem | null): boolean {
  return !!item && typeof item.id === 'string' && /^e[1-9]\d*$/.test(item.id) &&
    typeof item.title === 'string' && !!item.title.trim() && Array.from(item.title).length <= 40 &&
    (item.description === undefined || typeof item.description === 'string' && Array.from(item.description).length <= 200) &&
    ['pending', 'passed', 'failed'].includes(item.status) && Array.isArray(item.evidence) &&
    item.evidence.every(id => typeof id === 'string' && /^ev:[a-f0-9]{8}$/.test(id)) &&
    (item.note === undefined || typeof item.note === 'string') &&
    (item.checked_by === undefined || typeof item.checked_by === 'string') && typeof item.updated_at === 'string'
}

export function evidenceFileId(uri: string): string {
  return `ev:${createHash('sha256').update(uri).digest('hex').slice(0, 8)}`
}

export function retainBoundEvidence(ticket: Ticket, artifacts: AcceptanceArtifactMeta[]): AcceptanceArtifactMeta[] {
  const bound = new Set((ticket.e2e ?? []).flatMap(item => item.evidence))
  const retained = (ticket.meta?.acceptance_evidence ?? []).filter(item => bound.has(evidenceFileId(item.uri)))
  return [...new Map([...retained, ...artifacts].map(item => [item.uri, item])).values()]
}

/** Drop bound evidence ids whose artifact is no longer listed in the ticket meta. */
export function pruneDanglingEvidence(ticket: Ticket, now: string): boolean {
  const available = new Set((ticket.meta?.acceptance_evidence ?? []).map(item => evidenceFileId(item.uri)))
  let changed = false
  for (const item of ticket.e2e ?? []) {
    const retained = item.evidence.filter(id => available.has(id))
    if (retained.length === item.evidence.length) continue
    item.evidence = retained
    item.updated_at = now
    changed = true
  }
  return changed
}

/** Bind captured media without judging whether it satisfies the acceptance item. */
export function bindTicketE2EEvidence(ticket: Ticket, artifacts: AcceptanceArtifactMeta[], now = new Date().toISOString()): boolean {
  let changed = false
  for (const item of ticket.e2e ?? []) {
    for (const artifact of artifacts) {
      const parts = artifact.uri.split('/')
      const parent = parts.lastIndexOf('e2e')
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

export function resetTicketE2E(ticket: Ticket, now: string, clearEvidence: boolean): void {
  for (const item of ticket.e2e ?? []) {
    if (item.status === 'pending' && item.note === undefined && item.checked_by === undefined && !(clearEvidence && item.evidence.length)) continue
    item.status = 'pending'
    if (clearEvidence) item.evidence = []
    delete item.note
    delete item.checked_by
    item.updated_at = now
  }
}

/** Convert only historical command-less execution gates during the startup migration. */
export function migrateTicketE2E(ticket: Ticket, now: string): number {
  if (canPlanTicket(ticket.type)) return 0
  const items = [...(ticket.e2e ?? [])]
  const previousCount = items.length
  // Only completed history keeps a recorded verdict; in-flight work must be judged again with bound evidence.
  const completed = ticket.status === 'done'
  const reserved = new Set(items.map(item => item.id))
  let next = 1
  const retained = ticket.spec_tests.filter(spec => {
    if (spec.command?.trim() || !spec.rule.trim()) return true
    while (reserved.has(`e${next}`)) next++
    const status = completed && (spec.status === 'passed' || spec.status === 'failed') ? spec.status : 'pending'
    items.push({ id: `e${next++}`, title: clipped(spec.rule, 40), ...(spec.example ? { description: clipped(spec.example, 200) } : {}),
      status, evidence: [], updated_at: spec.updated_at || now })
    return false
  })
  const count = items.length - previousCount
  if (count) {
    ticket.spec_tests = retained
    ticket.e2e = items
  }
  return count
}

export function portableE2ENote(note: string): string {
  const text = portableTicketText(note.trim())
  if (!text) throw new TicketError('invalid_e2e', 'Supply an E2E decision note.')
  return text
}
