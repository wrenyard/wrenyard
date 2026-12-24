import { canPlanTicket, deliveryTargetLabel, shownTransition } from '@wrenyard/protocol/common'
import { TICKET_STATUSES, type SpecTestItem, type TicketSessionRef, type TicketSummary, type TicketView } from './types.mts'

const specCount = (ticket: TicketSummary | TicketView) => `${ticket.spec_summary.passed}/${ticket.spec_summary.total}`
const joined = (values: string[]) => values.join(', ') || 'None'
const worktree = (ticket: TicketSummary | TicketView) => ticket.meta?.worktree_id ?? null

export function formatList(tickets: TicketSummary[]): string {
  const rows = [
    ['KEY', 'TYPE', 'STATUS', 'PRIORITY', 'PROJECT', 'WORKTREE', 'PARENT', 'ASSIGNEE', 'SPEC', 'TITLE'],
    ...tickets.map(t => [t.key, t.type, t.status, t.priority, t.project ?? '-', worktree(t) ?? '-', t.parent ?? '-', t.assignee ?? '-', specCount(t), t.title]),
  ]
  const widths = rows[0].map((_, i) => rows.reduce((max, row) => Math.max(max, row[i].length), 0))
  return rows.map(row => row.map((cell, i) => i === row.length - 1 ? cell : cell.padEnd(widths[i])).join('  ')).join('\n')
}

export function boardColumns(tickets: TicketSummary[]) {
  return TICKET_STATUSES.map(status => {
    const cards = tickets.filter(ticket => ticket.status === status)
    return { status, count: cards.length, tickets: cards }
  })
}

export function formatBoard(columns: ReturnType<typeof boardColumns>): string {
  return columns.map(column => [
    `${column.status.toUpperCase()} (${column.count})`,
    ...column.tickets.map(t => {
      const blocked = [t.blocked_reason, ...t.blocked_by].filter(Boolean).join(', ')
      const place = [t.project ?? 'No project', worktree(t) && `worktree ${worktree(t)}`].filter(Boolean).join(', ')
      return `  ${t.key} [${t.type}] ${t.title}  |  ${t.priority}  |  ${t.assignee ?? 'Unassigned'}  |  ${place}  |  [spec ${specCount(t)}]${blocked ? `  |  Blocked by: ${blocked}` : ''}`
    }),
  ].join('\n')).join('\n\n')
}

export function formatSpecs(items: SpecTestItem[]): string {
  const marks = { passed: 'PASS', failed: 'FAIL', skipped: 'SKIP', pending: 'PEND' }
  return items.map(item => [
    `[${marks[item.status]}] ${item.id} (${item.kind}) ${item.feature} / ${item.rule} / ${item.example}`,
    item.rule_description && `  Rule: ${item.rule_description}`, item.command && `  Command: ${item.command}`,
    item.spec_path && `  Spec: ${item.spec_path}`, item.evidence && `  Evidence: ${item.evidence}`, `  Updated: ${item.updated_at}`,
  ].filter(Boolean).join('\n')).join('\n') || 'None'
}

export function formatSessions(sessions: TicketSessionRef[]): string {
  return sessions.map(s => `${s.updatedAt}  ${s.sessionId}  ${s.kind}  ${s.status}  ${s.model}${s.piSessionId ? `  pi ${s.piSessionId}` : ''}`).join('\n') || 'None'
}

export function formatDetail(t: TicketView): string {
  const history = t.history.flatMap(entry => {
    // A recorded move between in_progress and the retired review status is no change today.
    const retired = entry.from_status === 'in_review' || entry.to_status === 'in_review'
    const transition = shownTransition(entry)
    if (retired && !transition) return []
    const summary = retired && transition ? `${transition.from} -> ${transition.to}` : entry.summary
    const change = entry.from !== undefined || entry.to !== undefined ? ` (${JSON.stringify(entry.from)} -> ${JSON.stringify(entry.to)})` : ''
    const details = [entry.resolution, entry.reason].filter(Boolean).join(', ')
    return `${entry.timestamp}  ${entry.id}  ${entry.actor.replace(/^bot:/, '')}  ${summary}${change}${details ? ` (${details})` : ''}`
  })
  return [
    `${t.key}  ${t.title}`, `Type: ${t.type}    Status: ${t.status}    Priority: ${t.priority}    Project: ${t.project ?? 'None'}`,
    ...(t.type === 'story' && t.status !== 'backlog' ? ['Story 状态：已锁定，仅未启动状态可编辑；如需变更请新建 Story 并使用 supersedes 取代。'] : []),
    ...(t.status === 'cancelled' ? [`Cancelled reason: ${t.cancelled_reason ?? 'None'}`] : []),
    ...(t.progress ? [`Progress: ${t.progress.completed}/${t.progress.total}`] : []),
    `Assignee: ${t.assignee ?? 'Unassigned'}    Reporter: ${t.reporter}    Labels: ${joined(t.labels)}`,
    ...(!canPlanTicket(t.type) ? [`交付到 ${deliveryTargetLabel(t.delivery_target)}`] : []),
    `Worktree: ${worktree(t) ?? 'None'}${t.meta?.branch ? `    Branch: ${t.meta.branch}` : ''}`,
    ...(t.sourceChannelId || t.sourceThreadId ? [`Source channel: ${t.sourceChannelId ?? 'None'}    Thread: ${t.sourceThreadId ?? 'None'}`] : []),
    `Created: ${t.created_at}    Updated: ${t.updated_at}`, `Resolution: ${t.resolution ?? 'None'}    Blocked reason: ${t.blocked_reason ?? 'None'}`,
    ...(t.status === 'done' && t.meta ? [
      t.meta.commit && `Delivered commit: ${t.meta.commit}`,
      t.meta.merged_branch ? `Merged branch: ${t.meta.merged_branch}` : t.meta.branch && `Candidate branch: ${t.meta.branch}`,
      t.meta.pushed && t.meta.remote_ref && `Pushed to: ${t.meta.remote_ref}`,
    ].filter(Boolean) : []),
    `Parent: ${t.parent ?? 'None'}`, ...(t.supersedes ? [`Supersedes: ${t.supersedes}`] : []),
    ...(t.superseded_by?.length ? [`Superseded by: ${t.superseded_by.join(', ')}`] : []), `Children: ${joined(t.children.map(child => `${child.key} ${child.title}`))}`,
    `Blocks: ${joined(t.blocks)}    Blocked by: ${joined(t.blocked_by)}`,
    '', 'Description', t.description || 'None',
    ...(t.attachments?.length ? ['', 'Images', ...t.attachments.map(item => `attachment:${item.id}  ${item.name}`)] : []),
    '', 'Spec paths', t.spec_paths.join('\n') || 'None',
    '', `Spec tests (${specCount(t)} passed)`, formatSpecs(t.spec_tests), '', 'Sessions', formatSessions(t.sessions ?? []), '', 'Comments',
    t.comments.map(c => `${c.created_at}  ${c.id}  ${c.author}: ${c.body}`).join('\n') || 'None', '', 'History', ...history,
  ].join('\n')
}

export function formatMutation(verb: string, ticket: TicketView): string {
  return `${verb} ${ticket.key}  ${ticket.title}  [${ticket.status}${ticket.resolution ? `, ${ticket.resolution}` : ''}]`
}
