import { entersReview } from './state-machine.mts'
import type { Ticket } from './types.mts'

const MAX_COMMENTS = 5
const MAX_COMMENT_LENGTH = 2000
const MAX_BRIEF_LENGTH = 8000
const HEADING = '## Latest instructions (take precedence over earlier description text)'

export function ticketThreadBrief(ticket: Pick<Ticket, 'history' | 'comments'>, untrimmed = false): string | undefined {
  // A review round starts when the ticket awaits a decision, or when a verified candidate reaches the ticket Bot.
  const review = ticket.history.findLast(entry => entersReview(entry) ||
    entry.action === 'updated' && entry.field === 'candidate_commit')
  const reopen = ticket.history.findLast(entry => entry.actor !== 'router' && entry.reason?.trim() &&
    (entry.action === 'transition' && (entry.to_status === 'todo' || entry.to_status === 'in_progress') || entry.field === 'awaiting_decision' && !entry.to))
  const latestRework = ticket.history.findLast(entry => entry.to_status === 'todo' || entry.to_status === 'done' || entry.field === 'awaiting_rework_details')
  // The channel Owner Bot can release a waiting ticket with a history update alone.
  const clarification = latestRework?.action === 'updated' && latestRework.field === 'awaiting_rework_details'
    && !latestRework.comment_id && latestRework.reason?.trim() ? latestRework : undefined
  if (!reopen && !clarification && !ticket.comments.length) return undefined

  const marker = (timestamp: string) => !review || Date.parse(timestamp) > Date.parse(review.timestamp) ? 'NEW ' : ''
  const perInstruction = untrimmed ? Infinity : MAX_COMMENT_LENGTH
  const details = clarification ? Array.from(`\n- ${marker(clarification.timestamp)}Rework details at ${clarification.timestamp} by ${clarification.actor}: ${clarification.reason}`).slice(0, perInstruction) : []
  const comments = ticket.comments
    .toSorted((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
    .slice(-MAX_COMMENTS)
    .map(({ id, author, created_at, body }) => {
      const excerpt = Array.from(body).slice(0, perInstruction).join('')
      return Array.from(`\n- ${marker(created_at)}Comment ${id} by ${author} at ${created_at}: ${excerpt}`)
    })
  const budget = (untrimmed ? Infinity : MAX_BRIEF_LENGTH) - HEADING.length - details.length
  const reason = reopen ? Array.from(`\n- ${marker(reopen.timestamp)}Reopened ${reopen.timestamp} by ${reopen.actor}: ${reopen.reason}`) : []
  let commentLength = comments.reduce((length, line) => length + line.length, 0)
  while (reason.length + commentLength > budget && comments.length > 1) commentLength -= comments.shift()!.length

  // Drop older comments first, then trim an oversized reason around the latest comment.
  const commentText = comments.flat().slice(0, budget - Math.min(reason.length, perInstruction))
  const reasonBudget = budget - commentText.length
  const reasonText = reason.length > reasonBudget ? reason.slice(0, reasonBudget - 1).join('') + '…' : reason.join('')
  return HEADING + reasonText + details.join('') + commentText.join('')
}
