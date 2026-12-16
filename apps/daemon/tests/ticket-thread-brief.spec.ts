import { describe, expect, it } from 'vitest'
import { ticketThreadBrief } from '../lib/core/ticket/thread-brief.mts'
import type { TicketComment, TicketHistoryEntry } from '../lib/core/ticket/types.mts'

// Source: V2 comment-trigger and worker-context spec, section B (TTB_1a–TTB_1d).
const heading = '## Latest instructions (take precedence over earlier description text)'
const reopenReason = 'The character faces away from the door in the review screenshot.'
const time = (minute: number) => new Date(Date.UTC(2025, 0, 1, 12, minute)).toISOString()

function comment(id: number, body = `Comment text ${id}`): TicketComment {
  return { id: `c${id}`, author: 'local', created_at: time(id), body }
}

function transition(id: number, to_status: TicketHistoryEntry['to_status'], reason?: string, actor = 'local'): TicketHistoryEntry {
  return { id: `h${id}`, action: 'transition', timestamp: time(id), actor, to_status, reason, summary: 'Status changed' }
}

describe('Thread instruction limits and timestamps', () => {
  it('TTB_1c keeps at most five comments in chronological order and marks them all NEW before the first review', () => {
    const comments = [6, 2, 1, 3, 5, 4].map(id => comment(id))
    const brief = ticketThreadBrief({ history: [], comments })
    expect(brief?.split('\n')).toEqual([heading, ...[2, 3, 4, 5, 6].map(id => `- NEW Comment c${id} by local at ${time(id)}: Comment text ${id}`)])
  })

  it('TTB_1c truncates individual comments and drops the oldest comments to fit the brief', () => {
    const body = '修'.repeat(2000)
    const comments = [1, 2, 3, 4, 5].map(id => comment(id, body + 'trim this tail'))
    const brief = ticketThreadBrief({ history: [transition(6, 'todo', reopenReason)], comments })!
    expect(brief.length).toBeLessThanOrEqual(8000)
    expect(brief.split('\n')).toEqual([heading, `- NEW Reopened ${time(6)} by local: ${reopenReason}`,
      ...[3, 4, 5].map(id => `- NEW Comment c${id} by local at ${time(id)}: ${body}`)])
  })

  it('TTB_1c keeps the latest comment and a reason when the reason alone exceeds the budget', () => {
    const newest = comment(2)
    const brief = ticketThreadBrief({ history: [transition(3, 'todo', '返工'.repeat(5000))], comments: [comment(1), newest] })!
    expect(brief.length).toBe(8000)
    expect(brief).toContain(`- NEW Reopened ${time(3)} by local: 返工`)
    expect(brief).not.toContain('Comment c1')
    expect(brief).toMatch(/Comment c2 by local at \S+: Comment text 2$/)
  })

  it('TTB_1c omits the whole section when comments and qualifying reasons are absent', () => {
    expect(ticketThreadBrief({ history: [], comments: [] })).toBeUndefined()
    expect(ticketThreadBrief({ history: [transition(1, 'todo', '  '), transition(2, 'in_review', 'Ready to review')], comments: [] })).toBeUndefined()
  })

  it('TTB_1d ignores Router and non-transition entries and marks only entries strictly after the last review NEW', () => {
    const history = [transition(1, 'in_review'), transition(2, 'todo', 'Earlier reason'), transition(3, 'in_review'),
      transition(4, 'in_progress', 'Current reason'), transition(5, 'in_progress', 'Assigned by Router', 'router'),
      { ...transition(6, 'todo', 'Metadata update'), action: 'updated' as const }]
    expect(ticketThreadBrief({ history, comments: [comment(3), comment(4)] })?.split('\n')).toEqual([
      heading,
      `- NEW Reopened ${time(4)} by local: Current reason`,
      `- Comment c3 by local at ${time(3)}: Comment text 3`,
      `- NEW Comment c4 by local at ${time(4)}: Comment text 4`,
    ])
    expect(ticketThreadBrief({ history: [history[4]], comments: [] })).toBeUndefined()
  })
})
