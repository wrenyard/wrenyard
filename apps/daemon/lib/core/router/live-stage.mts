import type { RuntimeTodoRecord, SlotLease, TicketCiView, TicketLiveStage, TicketRunState, TicketSessionKind, TicketView } from '@wrenyard/protocol/workspace'
import { canPlanTicket } from '@wrenyard/protocol/common'
import { logicalSessionId } from '../ticket/types.mts'
import { portableTicketText } from '../ticket/portable-text.mts'
import { isAdvancing, nextStep, ownsAttempt } from './progression.mts'
import { currentRouterRetry } from './router-failure.mts'

const sessionStages: Partial<Record<TicketSessionKind, Pick<TicketLiveStage, 'kind' | 'label'>>> = {
  'router-worker': { kind: 'worker', label: 'Worker 正在执行' },
  worker: { kind: 'worker', label: 'Worker 正在执行' },
  reviewer: { kind: 'reviewer', label: 'Reviewer 正在复核' },
  planner: { kind: 'planner', label: '规划员正在拆解任务' },
  'story-bot': { kind: 'ticket_bot', label: 'Story Bot 正在处理' },
}

interface LiveRuntime {
  todo?: RuntimeTodoRecord
  slot?: SlotLease
  stage?: TicketLiveStage
  typingSince?: string
  ci: TicketCiView
  now: number
}

/** Work that runs now, or a scheduled retry that is not due yet. */
function observedStage(ticket: TicketView, runtime: LiveRuntime): TicketLiveStage | undefined {
  const { ci, stage, typingSince, now } = runtime
  const { status, upstream_paused: pause } = ticket
  const discussion = { kind: 'discussion' } as const
  const index = ci.items.findIndex(item => item.state === 'running')
  if (index >= 0) {
    const item = ci.items[index]
    const project = item.source === 'project'
    const label = stage?.kind === 'project_ci' ? stage.label : project ? '正在运行项目 CI' : '正在运行自动化测试'
    return { kind: project ? 'project_ci' : 'spec_tests', label,
      detail: portableTicketText(item.command), started_at: item.started_at ?? ci.last?.started_at,
      inspect: { kind: 'ci', index, log_uri: item.log_uri } }
  }
  if (stage) return { ...stage, detail: stage.detail && portableTicketText(stage.detail) }
  if (pause && Date.parse(pause.resume_after) > now) return { kind: 'waiting_backoff', label: '等待上游恢复', detail: pause.pause_detail,
    started_at: pause.paused_at, retry_at: pause.resume_after, attempts: pause.count, inspect: discussion }
  const todo = ownedTodo(ticket, runtime)
  const working = status === 'in_progress'
  if (working && todo) {
    const infra = todo.infra_retry
    if (infra && infra.retry_at > now) return { kind: 'waiting_backoff', label: '基础设施退避等待', detail: portableTicketText(infra.detail),
      started_at: new Date(infra.since).toISOString(), retry_at: new Date(infra.retry_at).toISOString(), attempts: infra.attempts, inspect: discussion }
    const gate = todo.transient_gate_retry
    if (gate?.pending && Date.parse(gate.retry_at) > now) return { kind: 'waiting_backoff', label: '等待门禁重试',
      detail: gate.reason === 'timeout' ? '命令超时' : '看板锁被占用', retry_at: gate.retry_at, attempts: gate.attempts, inspect: discussion }
    const retry = currentRouterRetry(todo, ticket)
    if (retry && Date.parse(retry.retry_at) > now) return { kind: 'waiting_backoff', label: '等待交付重试', detail: ticket.delivery_target?.branch,
      retry_at: retry.retry_at, attempts: retry.attempts, inspect: discussion }
    const probe = todo.delivery_intent?.probe_retry_at
    if (probe && probe > now) return { kind: 'waiting_backoff', label: '等待重查 Git 进程', retry_at: new Date(probe).toISOString(), inspect: discussion }
  }
  const session = ticket.sessions?.findLast(ref => ref.status === 'running' && sessionStages[ref.kind])
  if (session) {
    const started_at = session.kind === 'router-worker' ? todo?.worker.started_at : session.continuations?.at(-1)?.createdAt
    return { ...sessionStages[session.kind]!, detail: session.model, started_at: started_at ?? session.createdAt,
      inspect: { kind: 'session', sessionId: session.sessionId } }
  }
  if (typingSince) return { kind: 'ticket_bot', label: '单据助手正在处理', started_at: typingSince, inspect: discussion }
}

function ownedTodo(ticket: TicketView, { todo }: LiveRuntime): RuntimeTodoRecord | undefined {
  return todo && ownsAttempt(ticket, todo) ? todo : undefined
}

function isLeased(ticket: TicketView, runtime: LiveRuntime): boolean {
  const todo = ownedTodo(ticket, runtime)
  const slot = runtime.slot
  return !!todo && !!slot && !slot.paused && slot.ticket_key === ticket.key && slot.todo_id === todo.id &&
    (slot.attempt === undefined || slot.attempt === todo.attempt)
}

/** Work that holds an execution slot between two observed stages. */
function leasedStage(ticket: TicketView, runtime: LiveRuntime): TicketLiveStage | undefined {
  const todo = ownedTodo(ticket, runtime)
  if (!todo || !isLeased(ticket, runtime)) return
  if (todo.status === 'verifying') return { kind: 'acceptance', label: '正在验收', started_at: todo.updated_at,
    detail: ticket.delivery_target?.branch, inspect: { kind: 'discussion' } }
  if (todo.worker.started_at && !todo.worker.finished_at && todo.worker.run_id) return { kind: 'worker', label: 'Worker 正在执行',
    started_at: todo.worker.started_at, inspect: { kind: 'session', sessionId: logicalSessionId(todo.worker.run_id) } }
}

function plannedStep(ticket: TicketView, runtime: LiveRuntime) {
  return nextStep(ticket, ownedTodo(ticket, runtime), { assigned: true, dependencies: ticket.blocked_by, bot: false, now: runtime.now })
}

/** Prefer observed work over the next scheduled action. Never expose a previous attempt's checkpoint. */
export function ticketLiveStage(ticket: TicketView, runtime: LiveRuntime): TicketLiveStage | undefined {
  const observed = observedStage(ticket, runtime)
  if (observed) return observed
  const { meta, status } = ticket
  const discussion = { kind: 'discussion' } as const
  const working = status === 'in_progress'
  const todo = ownedTodo(ticket, runtime)
  const step = plannedStep(ticket, runtime)
  const action = step.kind === 'run' ? step.action : undefined
  const started_at = todo?.updated_at ?? ticket.updated_at
  const detail = ticket.delivery_target?.branch
  if (action === 'cleanup') return { kind: 'cleanup', label: '等待清理工作树', started_at, detail, inspect: discussion }
  if (action === 'planner') {
    const queued = ticket.sessions?.find(ref => ref.kind === 'planner' && ref.status === 'queued')
    if (queued) return { kind: 'planner', label: '等待规划员拆解', started_at: queued.createdAt, inspect: { kind: 'session', sessionId: queued.sessionId } }
  }
  if (!working) return
  const held = leasedStage(ticket, runtime)
  if (held) return held
  if (action === 'delivery' && todo?.delivery_intent) {
    const rebase = todo.delivery_intent.step === 'rebasing'
    return { kind: rebase ? 'rebase' : 'merge', label: rebase ? '等待恢复变基' : '等待恢复交付', started_at, detail, inspect: discussion }
  }
  if (action === 'instruction' || action === 'failure' || todo?.status === 'awaiting_bot') {
    return { kind: 'ticket_bot', label: '等待单据助手处理', started_at, detail: meta?.last_failure?.code, inspect: discussion }
  }
  const leased = isLeased(ticket, runtime)
  if (leased || isAdvancing(ticket) && meta?.todo_id) {
    const label = step.kind === 'wait' && step.owner === 'project' ? '等待项目确认' : action === 'review' ? '等待复核' : '等待调度预检'
    return { kind: 'preflight', label, detail, started_at: leased ? runtime.slot!.started_at : started_at, inspect: discussion }
  }
}

const runPhases: Record<TicketLiveStage['kind'], TicketRunState['phase']> = {
  worker: 'coding', preflight: 'coding',
  spec_tests: 'verifying', project_ci: 'verifying', acceptance: 'verifying',
  rebase: 'delivering', merge: 'delivering', cleanup: 'delivering', waiting_lock: 'delivering',
  reviewer: 'reviewing', ticket_bot: 'bot_working', planner: 'bot_working',
  waiting_backoff: 'paused_recoverable',
}

/** Router steps that can wait for machine capacity or for an earlier delivery of the project. */
const queueableActions: readonly string[] = ['dispatch', 'worker', 'reverify', 'review', 'delivery', 'cleanup', 'instruction']

export interface RunSignals {
  /** The project Bot handles the ticket, has a wake for it queued or waits for its background task. */
  botActive?: boolean
  /** The Router holds its next step back until capacity or the project delivery lane is free. */
  queued?: boolean
  draining?: boolean
  /** When earlier activity ended, as epoch milliseconds. */
  ended: readonly (number | undefined)[]
  topic?: TicketRunState['topic']
}

/** What this device knows about a ticket in progress that it owns. A stage inferred from the next step is not activity. */
export function ticketRunState(ticket: TicketView, runtime: LiveRuntime, signals: RunSignals): TicketRunState | undefined {
  if (ticket.status !== 'in_progress' || canPlanTicket(ticket.type)) return
  const todo = ownedTodo(ticket, runtime)
  let stage = observedStage(ticket, runtime) ?? leasedStage(ticket, runtime)
  // The session of a paused Worker stays open on the board until its resumed run settles it.
  if (todo?.paused && stage?.kind === 'worker') stage = undefined
  const cooldown = stage?.kind === 'waiting_backoff'
  const cutover = !!todo && (todo.paused ? todo.paused.reason === 'cutover_paused' : !!runtime.slot?.paused || !!signals.draining && isAdvancing(ticket))
  const step = plannedStep(ticket, runtime)
  const queued = !!signals.queued && step.kind === 'run' && queueableActions.includes(step.action)
  const session = ticket.sessions?.some(ref => ref.status === 'queued' || ref.status === 'running' && ref.kind === 'manual')
  const phase = stage ? runPhases[stage.kind] : signals.botActive || session ? 'bot_working' : cutover || queued ? 'paused_recoverable' : undefined
  // A subtask follows its parent ticket, and an open question already waits for a person.
  const idle = (!phase || cooldown && !signals.botActive) && !ticket.decisionCard && !(ticket.type === 'subtask' && ticket.parent)
  const since = Math.max(...[Date.parse(ticket.updated_at), Date.parse(stage?.retry_at ?? ''), Date.parse(ticket.upstream_paused?.resume_after ?? ''),
    ...signals.ended].map(at => at || 0))
  return { ...(phase && { phase }), ...(idle && { idle_since: new Date(since).toISOString() }), ...(signals.topic && { topic: signals.topic }) }
}
