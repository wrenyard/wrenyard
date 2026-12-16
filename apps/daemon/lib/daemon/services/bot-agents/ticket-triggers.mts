import { TICKET_EVENT_NAMES, type TicketEvent, type TicketEventName } from '../../../core/ticket/event-bus.mts'

const filterFields = ['key', 'project', 'status', 'type', 'priority', 'sourceChannelId', 'labels', 'from', 'to'] as const
type Filter = Partial<Record<typeof filterFields[number], string | string[] | null>>

export interface TicketTrigger {
  id: string
  on: TicketEventName
  filter: Filter
  channelId: string
  prompt: string
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): value is string { return typeof value === 'string' && !!value.trim() }

export function parseTicketTriggers(value: unknown): TicketTrigger[] {
  if (!Array.isArray(value)) throw new Error('triggers must be an array')
  const ids = new Set<string>()
  return value.filter(raw => !object(raw) || raw.on !== 'todo').map((raw: unknown) => {
    if (!object(raw) || Object.keys(raw).some(k => !['id', 'on', 'filter', 'channelId', 'prompt'].includes(k)) ||
        !text(raw.id) || ids.has(raw.id) || !text(raw.channelId) || !text(raw.prompt)) throw new Error('Invalid or duplicate ticket trigger')
    const on = TICKET_EVENT_NAMES.find(name => name === raw.on)
    if (!on) throw new Error(`Unknown ticket event for trigger ${raw.id}`)
    ids.add(raw.id)
    const filter: Filter = {}
    if (raw.filter !== undefined) {
      if (!object(raw.filter)) throw new Error('trigger filter must be an object')
      for (const [key, expected] of Object.entries(raw.filter)) {
        const field = filterFields.find(name => name === key)
        if (!field || !(expected === null || text(expected) || (Array.isArray(expected) && expected.length && expected.every(text)))) {
          throw new Error(`Invalid trigger filter ${key}`)
        }
        filter[field] = expected
      }
    }
    return { id: raw.id, on, channelId: raw.channelId, prompt: raw.prompt, filter }
  })
}

export function matchesTrigger(trigger: TicketTrigger, event: TicketEvent) {
  if (trigger.on !== event.type) return false
  return filterFields.every(field => {
    const expected = trigger.filter[field]
    if (expected === undefined) return true
    const actual = field === 'from' || field === 'to' ? (event.type === 'ticket.status_changed' ? event[field] : undefined) : event.ticket[field]
    if (Array.isArray(actual)) return (Array.isArray(expected) ? expected : [expected]).every(v => v !== null && actual.includes(v))
    return Array.isArray(expected) ? actual != null && expected.includes(actual) : (actual ?? null) === expected
  })
}

export function triggerPrompt(trigger: TicketTrigger, event: TicketEvent) {
  const { key, title, status, project, labels, type, priority, sourceChannelId } = event.ticket
  const context = { ticketKey: key, key, title, status, project, labels, type, priority, sourceChannelId,
    ...(event.type === 'ticket.escalated' && { reason: event.reason, summary: event.summary, suggestedOptions: event.suggestedOptions }),
    ...(event.type === 'ticket.commented' && { commentId: event.commentId, author: event.author, body: event.body }),
    ...('report' in event && { report: event.report, messageId: event.messageId }), ...('from' in event && { from: event.from, to: event.to }) }
  const prompt = trigger.prompt.replace(/\{\{\s*(?:ticket\.)?(\w+)\s*\}\}/g, (token, field: string) =>
    Object.hasOwn(context, field) ? String(context[field as keyof typeof context] ?? '') : token)
  return `[${event.type}] ${prompt}\nTicket event data: ${JSON.stringify(context)}`
}
