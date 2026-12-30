import type { RuntimeTodoRecord, SlotLease, TicketCiView, TicketLiveStage, TicketRunPhase, TicketRunState, TicketSessionKind, TicketView } from '@wrenyard/protocol/workspace'
import { canPlanTicket } from '@wrenyard/protocol/common'
import { logicalSessionId } from '../ticket/types.mts'
import { portableTicketText } from '../ticket/portable-text.mts'
import { isAdvancing, nextStep, ownsAttempt } from './progression.mts'
import { currentRouterRetry } from './router-failure.mts'

const sessionStages: Partial<Record<TicketSessionKind, Pick<TicketLiveStage, 'kind' | 'phase' | 'label'>>> = {
  'router-worker': { kind: 'worker', phase: 'cooking', label: '执行员正在执行' },
  worker: { kind: 'worker', phase: 'cooking', label: '执行员正在执行' },
  reviewer: { kind: 'reviewer', phase: 'reviewing', label: '评审员正在复核' },
  planner: { kind: 'planner', phase: 'reviewing', label: '规划员正在拆解任务' },
  'story-bot': { kind: 'ticket_bot', phase: 'reviewing', label: '单据助手正在处理' },
}

interface LiveRuntime {
  todo?: RuntimeTodoRecord
  slot?: SlotLease
  stage?: TicketLiveStage
  typingSince?: string
  queued?: boolean
  draining?: boolean
  ci: TicketCiView
  now: number
}

/** Internal short retries stay inside the active working phase and never surface as external backoff or jargon. */
function internalRetryPhase(ticket: TicketView, todo: RuntimeTodoRecord | undefined, now: number): TicketRunPhase | undefined {
  if (ticket.status !== 'in_progress' || !todo) return undefined
  const infraPending = Boolean(todo.infra_retry && todo.infra_retry.retry_at > now)
  const gatePending = Boolean(todo.transient_gate_retry?.pending && Date.parse(todo.transient_gate_retry.retry_at) > now)
  const routerRetry = currentRouterRetry(todo, ticket)
  const routerPending = Boolean(routerRetry && Date.parse(routerRetry.retry_at) > now)
  const probePending = Boolean(todo.delivery_intent?.probe_retry_at && todo.delivery_intent.probe_retry_at > now)
  if (!infraPending && !gatePending && !routerPending && !probePending) return undefined
  const merging = Boolean(
    todo.delivery_intent ||
    routerPending ||
    todo.transient_gate_retry?.gate_stage === 'integration_ci_failed' ||
    todo.status === 'ready' ||
    todo.spec_retry,
  )
  return merging ? 'merging' : 'cooking'
}

/** Work that runs now, or an upstream cooldown that is not due yet. Internal transient retries are never exposed here. */
function observedStage(ticket: TicketView, runtime: LiveRuntime): TicketLiveStage | undefined {
  const { ci, stage, typingSince, now } = runtime
  const { upstream_paused: pause } = ticket
  const discussion = { kind: 'discussion' } as const
  const todo = ownedTodo(ticket, runtime)
  const index = ci.items.findIndex(item => item.state === 'running')
  if (index >= 0) {
    const item = ci.items[index]
    const project = item.source === 'project'
    const inDelivery = project || item.phase === 'integration' || ci.last?.phase === 'integration' || stage?.phase === 'merging' || Boolean(todo?.delivery_intent)
    const phase: TicketRunPhase = inDelivery ? 'merging' : 'cooking'
    const label = stage?.kind === 'project_ci' ? stage.label : project ? '正在运行项目 CI' : '正在运行自动化测试'
    return { kind: project ? 'project_ci' : 'spec_tests', phase, label,
      detail: portableTicketText(item.command), started_at: item.started_at ?? ci.last?.started_at,
      inspect: { kind: 'ci', index, log_uri: item.log_uri } }
  }
  if (stage) return { ...stage, detail: stage.detail && portableTicketText(stage.detail) }
  if (pause && Date.parse(pause.resume_after) > now) return {
    kind: 'waiting_backoff',
    phase: 'waiting',
    label: pause.pause_kind === 'upstream_quota' ? '模型限流' : '模型暂不可用',
    detail: pause.pause_detail,
    started_at: pause.paused_at,
    retry_at: pause.resume_after,
    attempts: pause.count,
    inspect: discussion,
  }
  const session = ticket.sessions?.findLast(ref => ref.status === 'running' && sessionStages[ref.kind])
  if (session) {
    const started_at = session.kind === 'router-worker' ? todo?.worker.started_at : session.continuations?.at(-1)?.createdAt
    return { ...sessionStages[session.kind]!, detail: session.model, started_at: started_at ?? session.createdAt,
      inspect: { kind: 'session', sessionId: session.sessionId } }
  }
  if (typingSince) return { kind: 'ticket_bot', phase: 'reviewing', label: '单据助手正在处理', started_at: typingSince, inspect: discussion }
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
  if (todo.status === 'verifying') return { kind: 'acceptance', phase: 'cooking', label: '正在验收', started_at: todo.updated_at,
    detail: ticket.delivery_target?.branch, inspect: { kind: 'discussion' } }
  if (todo.worker.started_at && !todo.worker.finished_at && todo.worker.run_id) return { kind: 'worker', phase: 'cooking', label: '执行员正在执行',
    started_at: todo.worker.started_at, inspect: { kind: 'session', sessionId: logicalSessionId(todo.worker.run_id) } }
}

function plannedStep(ticket: TicketView, runtime: LiveRuntime) {
  return nextStep(ticket, ownedTodo(ticket, runtime), { assigned: true, dependencies: ticket.blocked_by, bot: false, now: runtime.now })
}

/** Prefer observed work over the next scheduled action. Never expose a previous attempt's checkpoint. */
export function ticketLiveStage(ticket: TicketView, runtime: LiveRuntime): TicketLiveStage | undefined {
  const todo = ownedTodo(ticket, runtime)
  let observed = observedStage(ticket, runtime)
  // The session of a paused Worker stays open on the board until its resumed run settles it.
  if (todo?.paused && observed?.kind === 'worker') observed = undefined
  if (observed) return observed
  const { meta, status } = ticket
  const discussion = { kind: 'discussion' } as const
  const working = status === 'in_progress'
  const step = plannedStep(ticket, runtime)
  const action = step.kind === 'run' ? step.action : undefined
  const started_at = todo?.updated_at ?? ticket.updated_at
  const detail = ticket.delivery_target?.branch
  if (action === 'cleanup') return { kind: 'cleanup', phase: 'merging', label: '等待清理工作树', started_at, detail, inspect: discussion }
  if (action === 'planner') {
    const queued = ticket.sessions?.find(ref => ref.kind === 'planner' && ref.status === 'queued')
    if (queued) return { kind: 'planner', phase: 'reviewing', label: '等待规划员拆解', started_at: queued.createdAt, inspect: { kind: 'session', sessionId: queued.sessionId } }
  }
  if (!working) return
  const held = leasedStage(ticket, runtime)
  if (held) return held
  if (action === 'failure' || todo?.status === 'awaiting_bot') {
    return { kind: 'ticket_bot', phase: 'reviewing', label: '等待单据助手处理', started_at, detail: meta?.last_failure?.code, inspect: discussion }
  }
  const cutover = !!todo && (todo.paused ? todo.paused.reason === 'cutover_paused' : !!runtime.slot?.paused || !!runtime.draining && isAdvancing(ticket))
  const queued = !!runtime.queued && step.kind === 'run' && queueableActions.includes(step.action)
  if (cutover || queued) {
    return {
      kind: 'waiting_backoff',
      phase: 'waiting',
      label: '等待设备计算资源',
      started_at: todo?.paused?.paused_at ?? started_at,
      inspect: discussion,
    }
  }
  if (action === 'delivery' && todo?.delivery_intent) {
    const rebase = todo.delivery_intent.step === 'rebasing'
    return { kind: rebase ? 'rebase' : 'merge', phase: 'merging', label: rebase ? '等待同步分支' : '等待继续交付', started_at, detail, inspect: discussion }
  }
  const leased = isLeased(ticket, runtime)
  if (leased || isAdvancing(ticket) && meta?.todo_id) {
    const inDelivery = action === 'delivery' || Boolean(todo?.delivery_intent || todo?.spec_retry)
    const label = step.kind === 'wait' && step.owner === 'project' ? '等待项目确认' : action === 'review' ? '等待复核' : inDelivery ? '等待交付' : '准备执行'
    return { kind: 'preflight', phase: inDelivery ? 'merging' : 'cooking', label, detail, started_at: leased ? runtime.slot!.started_at : started_at, inspect: discussion }
  }
}

const runPhases: Record<TicketLiveStage['kind'], TicketRunPhase> = {
  worker: 'cooking',
  preflight: 'cooking',
  acceptance: 'cooking',
  reviewer: 'reviewing',
  ticket_bot: 'reviewing',
  planner: 'reviewing',
  spec_tests: 'merging',
  project_ci: 'merging',
  rebase: 'merging',
  merge: 'merging',
  cleanup: 'merging',
  waiting_lock: 'merging',
  waiting_backoff: 'waiting',
}

/** Router steps that can wait for machine capacity or for an earlier delivery of the project. */
const queueableActions: readonly string[] = ['dispatch', 'worker', 'review', 'delivery', 'cleanup']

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
  const internalPhase = !stage ? internalRetryPhase(ticket, todo, runtime.now) : undefined
  const phase: TicketRunPhase | undefined = stage
    ? (stage.phase ?? runPhases[stage.kind])
    : internalPhase
      ? internalPhase
      : signals.botActive || session
        ? 'reviewing'
        : cutover || queued
          ? 'waiting'
          : undefined
  // A subtask follows its parent ticket, and an open question already waits for a person.
  const idle = (!phase || cooldown && !signals.botActive) && !ticket.decisionCard && !(ticket.type === 'subtask' && ticket.parent)
  const since = Math.max(...[Date.parse(ticket.updated_at), Date.parse(stage?.retry_at ?? ''), Date.parse(ticket.upstream_paused?.resume_after ?? ''),
    ...signals.ended].map(at => at || 0))
  return { ...(phase && { phase }), ...(idle && { idle_since: new Date(since).toISOString() }), ...(signals.topic && { topic: signals.topic }) }
}
