export const PLAN_STEP_STATUSES = ['pending', 'in_progress', 'done', 'failed', 'skipped'] as const
export type PlanStepStatus = (typeof PLAN_STEP_STATUSES)[number]

export interface PlanStep {
  readonly title: string
  readonly status: PlanStepStatus
}

export interface SessionPlanSummary {
  readonly completed: number
  readonly total: number
  readonly current?: string
  readonly steps?: readonly PlanStep[]
}

const PLAN_TOOL_NAMES = new Set([
  'update_steps',
  'updatesteps',
  'todowrite',
  'todo_write',
  'update_plan',
  'updateplan',
])

const TITLE_KEYS = ['title', 'content', 'step', 'text', 'description', 'subject', 'activeForm'] as const

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function canonicalName(name: string | null | undefined): string {
  return (name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
}

/** True for step/checklist progress tools (`update_steps`, `TodoWrite`, `update_plan`). */
export function isPlanToolName(name: string | null | undefined): boolean {
  const key = canonicalName(name)
  return key.length > 0 && PLAN_TOOL_NAMES.has(key)
}

/** Normalize client-specific step status strings into the five canonical states. */
export function normalizePlanStepStatus(raw: unknown): PlanStepStatus {
  const normalized = typeof raw === 'string'
    ? raw.trim().toLowerCase().replace(/[\s-]+/g, '_')
    : ''
  switch (normalized) {
    case 'done':
    case 'completed':
    case 'complete':
    case 'finished':
    case 'passed':
    case 'success':
      return 'done'
    case 'in_progress':
    case 'running':
    case 'active':
    case 'working':
    case 'started':
      return 'in_progress'
    case 'failed':
    case 'error':
    case 'errored':
      return 'failed'
    case 'skipped':
    case 'cancelled':
    case 'canceled':
    case 'ignored':
      return 'skipped'
    default:
      return 'pending'
  }
}

function parseIfJson(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return value
  try { return JSON.parse(trimmed) } catch { return value }
}

function extractStepList(raw: unknown): readonly unknown[] | undefined {
  const parsed = parseIfJson(raw)
  if (Array.isArray(parsed)) return parsed
  const obj = asRecord(parsed)
  if (!obj) return undefined
  for (const key of ['steps', 'todos', 'plan', 'entries'] as const) {
    if (Array.isArray(obj[key])) return obj[key]
  }
  return undefined
}

/**
 * Normalize a plan payload from ACP `plan` entries, `update_steps`, `TodoWrite`, or `update_plan`.
 * Returns `undefined` when the payload does not contain a valid step list so callers keep the prior snapshot.
 */
export function normalizePlanSteps(input: unknown): PlanStep[] | undefined {
  const rawList = extractStepList(input)
  if (!rawList) return undefined
  const steps: PlanStep[] = []
  for (const item of rawList) {
    const entry = asRecord(item)
    if (!entry) continue
    let title = ''
    for (const key of TITLE_KEYS) {
      const candidate = entry[key]
      if (typeof candidate === 'string' && candidate.trim()) {
        title = candidate.trim()
        break
      }
    }
    if (!title) continue
    steps.push({ title, status: normalizePlanStepStatus(entry.status) })
  }
  if (rawList.length > 0 && steps.length === 0) return undefined
  return steps
}

/** Extract a normalized full-override plan snapshot from a single canonical, projected, or legacy event. */
export function extractPlanStepsFromEvent(event: Record<string, unknown>): PlanStep[] | undefined {
  const type = typeof event.type === 'string' ? event.type : ''
  if (type === 'plan_update' || type === 'plan.updated') {
    return normalizePlanSteps(event.steps ?? event.entries ?? event.plan)
  }
  if (
    type === 'tool.started'
    || type === 'tool.updated'
    || type === 'tool.finished'
    || type === 'tool_execution_start'
    || type === 'tool_execution_update'
    || type === 'tool_execution_end'
  ) {
    const toolName = typeof event.toolName === 'string'
      ? event.toolName
      : typeof event.name === 'string'
        ? event.name
        : undefined
    if (!isPlanToolName(toolName)) return undefined
    return normalizePlanSteps(event.args ?? event.arguments ?? event.input)
  }
  if (type === 'message_end' || type === 'message_update' || type === 'turn_end' || type === 'message') {
    const delta = asRecord(event.assistantMessageEvent)
    const message = asRecord(event.message) ?? asRecord(delta?.partial)
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) return undefined
    let latest: PlanStep[] | undefined
    for (const part of message.content) {
      const block = asRecord(part)
      if (!block || (block.type !== 'toolCall' && block.type !== 'tool_use')) continue
      if (!isPlanToolName(typeof block.name === 'string' ? block.name : undefined)) continue
      const parsed = normalizePlanSteps(block.arguments ?? block.input)
      if (parsed !== undefined) latest = parsed
    }
    return latest
  }
  return undefined
}

/** Apply full-override semantics over an event stream and return the latest step snapshot. */
export function extractLatestPlanSteps(events: Iterable<Record<string, unknown>>): PlanStep[] {
  let latest: PlanStep[] = []
  for (const event of events) {
    const snapshot = extractPlanStepsFromEvent(event)
    if (snapshot !== undefined) latest = snapshot
  }
  return latest
}

/** Collapse a normalized step list into the compact session/live-stage summary. */
export function summarizePlanSteps(steps: readonly PlanStep[] | undefined): SessionPlanSummary | undefined {
  if (!steps || steps.length === 0) return undefined
  let completed = 0
  let current: string | undefined
  for (const step of steps) {
    if (step.status === 'done') completed++
    else if (current === undefined && step.status === 'in_progress') current = step.title
  }
  return {
    completed,
    total: steps.length,
    ...(current !== undefined ? { current } : {}),
    steps: steps.map(step => ({ title: step.title, status: step.status })),
  }
}
