import { isProjectBot } from './intent.mts'
import { TicketError, type Ticket, type UpdateInput } from './types.mts'

/** Passed only through the channel Bot's internal tool context. */
export interface EnrichmentRequest {
  key: string
  requestedAt: string
  deadline: number
}

export function pendingEnrichment(ticket: Ticket, request: EnrichmentRequest) {
  const round = ticket.meta?.enrichment
  return ticket.key === request.key && round?.status === 'pending' && round.requested_at === request.requestedAt
}

export function checkEnrichmentUpdate(ticket: Ticket, request: EnrichmentRequest, actor: string, input: UpdateInput) {
  if (!isProjectBot(ticket.project, actor) || !pendingEnrichment(ticket, request) || !(Date.now() < request.deadline)) {
    throw new TicketError('enrichment_expired', 'This ticket enrichment request is no longer active.')
  }
  if (ticket.type === 'story') {
    if (!input.title?.trim() || !input.story_fields ||
        Object.keys(input).some(field => !['key', 'title', 'story_fields', 'priority'].includes(field))) {
      throw new TicketError('invalid_argument', 'Supply title and complete story_fields together, with optional priority only.')
    }
    return
  }
  if (!input.title?.trim() || !input.description?.trim() ||
      Object.keys(input).some(field => !['key', 'title', 'description', 'priority', 'e2e'].includes(field))) {
    throw new TicketError('invalid_argument', 'Supply title and description together, with optional priority and execution E2E items only.')
  }
}
