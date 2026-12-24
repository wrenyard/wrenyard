import { canPlanTicket, isAwaitingDecision } from '@wrenyard/protocol/common'
import { isRequestedTicketReview } from '@wrenyard/protocol/channel'
import type { TicketSummary } from '../ticket/types.mts'
import type { RuntimeTodoRecord } from './types.mts'

type Issue = Pick<TicketSummary, 'key' | 'project' | 'meta' | 'status' | 'type' | 'sessions' | 'blocked_by'>
export function ownsAttempt(ticket: Pick<Issue, 'key' | 'project' | 'meta'>, todo: RuntimeTodoRecord): boolean {
  return ticket.key === todo.ticket_key && ticket.meta?.todo_id === todo.id && ticket.meta.attempts === todo.attempt &&
    ticket.meta.worktree_id === todo.worktree_id && ticket.project === todo.project
}

/** Whether the Router may continue the ticket: started, and not held for a decision. */
export function isAdvancing(ticket: Pick<Issue, 'status' | 'meta'>): boolean {
  return ticket.status === 'in_progress' && !isAwaitingDecision(ticket)
}

export function sameExecution(a: RuntimeTodoRecord, b: RuntimeTodoRecord) {
  return a.id === b.id && a.ticket_key === b.ticket_key && a.project === b.project && a.worktree_id === b.worktree_id &&
    a.attempt === b.attempt && a.worker.run_id === b.worker.run_id && a.worker_round_id === b.worker_round_id
}

export type Step =
  | { kind: 'run'; action: 'dispatch' | 'worker' | 'reverify' | 'review' | 'delivery' | 'cleanup' | 'instruction' | 'failure' | 'planner' }
  | { kind: 'running'; owner: string }
  | { kind: 'wait'; owner: 'user' | 'project' | 'router' | 'device'; reason: string }
  | { kind: 'terminal'; receipt: string }

/** One decision per snapshot. The Router lock serializes its application. A timer only requests another observation. */
export function nextStep(ticket: Issue & Pick<TicketSummary, 'spec_summary'>, todo: RuntimeTodoRecord | undefined, observed: {
  assigned: boolean; run?: string; bot: boolean; dependencies: string[]; now: number
}): Step {
  const { meta, status } = ticket
  const run = (action: Extract<Step, { kind: 'run' }>['action']): Step => ({ kind: 'run', action })
  const wait = (reason: string, owner: Extract<Step, { kind: 'wait' }>['owner']): Step => ({ kind: 'wait', reason, owner })
  if (status === 'done' || status === 'cancelled') return meta?.close_cleanup_requested && observed.assigned
    ? run('cleanup') : { kind: 'terminal', receipt: meta?.commit ?? status }
  if (!observed.assigned) return wait('assignment', 'device')
  if (observed.run) return { kind: 'running', owner: observed.run }
  if (todo?.infra_retry && ownsAttempt(ticket, todo) && todo.infra_retry.retry_at > observed.now && status !== 'blocked') return wait('infrastructure_backoff', 'router')
  if (meta?.pending_cleanup) return run('cleanup')
  if (meta?.pending_instruction) return run('instruction')
  if (meta?.escalation || isRequestedTicketReview(ticket)) return wait('decision', 'project')
  if (status === 'blocked') return wait(observed.dependencies.join(',') || 'blocked', 'project')
  if (canPlanTicket(ticket.type)) return ticket.sessions?.some(ref => ref.kind === 'planner' && ['queued', 'running'].includes(ref.status))
    ? run('planner') : wait('planning', 'project')
  if (status === 'todo') {
    if (meta?.enrichment?.status === 'pending') return wait('enrichment', 'project')
    if (observed.dependencies.length) return wait(observed.dependencies.join(','), 'router')
    return ticket.project && !meta?.awaiting_rework_details ? run('dispatch') : wait('scope', 'user')
  }
  if (status === 'backlog') return wait('backlog', 'user')
  if (meta?.todo_id && (!todo || !ownsAttempt(ticket, todo))) return wait('execution_binding', 'router')
  if (todo?.delivery_intent && !isAwaitingDecision(ticket)) return run('delivery')
  if (observed.bot) return { kind: 'running', owner: 'ticket-bot' }
  if (todo?.spec_retry) return run('reverify')
  // The failure or candidate was already handed over. Nothing runs again until the decision clears the hold.
  if (isAwaitingDecision(ticket) && !meta?.review_required) return wait('decision', 'project')
  if (meta?.last_failure) return run('failure')
  if (meta?.worker_request && meta.worker_request.id !== todo?.worker_round_id) return run('worker')
  if (todo?.transient_gate_retry?.pending && Date.parse(todo.transient_gate_retry.retry_at) > observed.now) return wait('gate_backoff', 'router')
  if (meta?.candidate_commit) return run('review')
  if (!todo) return wait('manual', 'user')
  if (todo.status === 'ready' || todo.status === 'awaiting_bot' || todo.status === 'blocked' || todo.status === 'done') return wait('recovery_required', 'router')
  return run(todo.status === 'queued' ? 'dispatch' : 'worker')
}
