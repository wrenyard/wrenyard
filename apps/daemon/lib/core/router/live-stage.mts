import type { RuntimeTodoRecord, SlotLease, TicketCiView, TicketLiveStage, TicketSessionKind, TicketView } from '@wrenyard/protocol/workspace'
import { logicalSessionId } from '../ticket/types.mts'
import { portableTicketText } from '../ticket/portable-text.mts'
import { nextStep, ownsAttempt } from './progression.mts'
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

/** Prefer observed work over the next scheduled action. Never expose a previous attempt's checkpoint. */
export function ticketLiveStage(ticket: TicketView, runtime: LiveRuntime): TicketLiveStage | undefined {
  const { ci, stage, typingSince, now } = runtime
  const { meta, status, upstream_paused: pause } = ticket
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
  const todo = runtime.todo && ownsAttempt(ticket, runtime.todo) ? runtime.todo : undefined
  const working = status === 'in_progress' || status === 'in_review'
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
  const step = nextStep(ticket, todo, { assigned: true, dependencies: ticket.blocked_by, bot: false, now })
  const action = step.kind === 'run' ? step.action : undefined
  const slot = runtime.slot
  const leased = todo && slot && !slot.paused && slot.ticket_key === ticket.key && slot.todo_id === todo.id &&
    (slot.attempt === undefined || slot.attempt === todo.attempt)
  const started_at = todo?.updated_at ?? ticket.updated_at
  const detail = ticket.delivery_target?.branch
  if (action === 'cleanup') return { kind: 'cleanup', label: '等待清理工作树', started_at, detail, inspect: discussion }
  if (action === 'planner') {
    const queued = ticket.sessions?.find(ref => ref.kind === 'planner' && ref.status === 'queued')
    if (queued) return { kind: 'planner', label: '等待规划员拆解', started_at: queued.createdAt, inspect: { kind: 'session', sessionId: queued.sessionId } }
  }
  if (!working) return
  if (leased && todo.status === 'verifying') return { kind: 'acceptance', label: '正在验收', started_at, detail, inspect: discussion }
  if (leased && todo.worker.started_at && !todo.worker.finished_at && todo.worker.run_id) return { kind: 'worker', label: 'Worker 正在执行',
    started_at: todo.worker.started_at, inspect: { kind: 'session', sessionId: logicalSessionId(todo.worker.run_id) } }
  if (action === 'delivery' && todo?.delivery_intent) {
    const rebase = todo.delivery_intent.step === 'rebasing'
    return { kind: rebase ? 'rebase' : 'merge', label: rebase ? '等待恢复变基' : '等待恢复交付', started_at, detail, inspect: discussion }
  }
  if (action === 'instruction' || action === 'failure' || todo?.status === 'awaiting_bot') {
    return { kind: 'ticket_bot', label: '等待单据助手处理', started_at, detail: meta?.last_failure?.code, inspect: discussion }
  }
  if (leased || status === 'in_progress' && meta?.todo_id) {
    const label = step.kind === 'wait' && step.owner === 'project' ? '等待项目确认' : action === 'review' ? '等待复核' : '等待调度预检'
    return { kind: 'preflight', label, detail, started_at: leased ? slot.started_at : started_at, inspect: discussion }
  }
}
