import { TICKET_STATUS_LABELS, type TicketType } from '../common/index.ts'
import type { TicketQueueRow } from './ticket-types.ts'

export const TICKET_TYPE_LABELS = { epic: 'Epic', story: 'Story', task: '任务', bug: '缺陷', subtask: '子任务' } as const satisfies Record<TicketType, string>

export const ticketSearchDimension = /^(project|p|项目|status|s|状态|type|类型):(.*)$/

type SearchableTicket = Pick<TicketQueueRow, 'key' | 'title' | 'project' | 'status' | 'type' | 'labels'>

export function matchesTicketSearch(ticket: SearchableTicket, tokens: readonly string[]) {
  const key = ticket.key.toLowerCase()
  const compact = key.replace('-', '')
  const project = (ticket.project ?? '无项目').toLowerCase()
  const status: string[] = [ticket.status, TICKET_STATUS_LABELS[ticket.status]]
  if (ticket.status === 'todo') status.push('未启动')
  const type = [ticket.type, TICKET_TYPE_LABELS[ticket.type].toLowerCase()]
  if (ticket.type === 'epic') type.push('史诗')
  if (ticket.type === 'story') type.push('故事')
  const fields = [key, compact, `#${key}`, `#${compact}`, ticket.title.toLowerCase(), project, ...status, ...type, ...ticket.labels.map(label => label.toLowerCase())]
  return tokens.every(token => {
    const filter = ticketSearchDimension.exec(token)
    if (!filter) return fields.some(field => field.includes(token)) || (token.startsWith('#') && key.split('-')[1]?.startsWith(token.slice(1)))
    const [, dimension, value] = filter
    if (!value) return false
    switch (dimension) {
      case 'project': case 'p': case '项目':
        return ['none', '无', '无项目'].includes(value) ? ticket.project === null : project.includes(value)
      case 'status': case 's': case '状态':
        return status.includes(value)
      default:
        return type.includes(value)
    }
  })
}
