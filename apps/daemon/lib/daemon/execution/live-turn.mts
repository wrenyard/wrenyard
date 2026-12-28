import type { LiveRunCardPayload, LiveRunStatus } from '@wrenyard/protocol/channel'
import { extractPlanStepsFromEvent, summarizePlanSteps, type SessionPlanSummary } from '@wrenyard/protocol/common'
import type { AgentEvent } from './contract.mts'

type Event = Record<string, unknown>

const TICKET_KEY_PATTERN = /^[A-Z][A-Z0-9]+-\d+$/

function fields(value: unknown): Event | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Event : undefined
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** When a message was stamped with its start time. */
export function messageTimestamp(message: Event): number | undefined {
  if (typeof message.timestamp === 'number') return Number.isFinite(message.timestamp) ? message.timestamp : undefined
  if (typeof message.timestamp !== 'string') return undefined
  const parsed = Date.parse(message.timestamp)
  return Number.isFinite(parsed) ? parsed : undefined
}

export interface StoredTail {
  timestamp: number
  keys: Set<string>
}

/** Parallel tools and the next assistant reply can share a millisecond with the stored message. */
export function messageKey(message: Event): string {
  if (message.role === 'toolResult') return `result:${message.toolCallId}`
  if (message.role === 'assistant' && Array.isArray(message.content)) {
    const call = message.content.find(block => fields(block)?.type === 'toolCall')
    if (call?.id) return `call:${call.id}`
  }
  return text(message.role)
}

function follows(message: Event, stored?: StoredTail): boolean {
  if (!stored) return true
  const timestamp = messageTimestamp(message)
  if (timestamp !== undefined && timestamp < stored.timestamp) return false
  if (message.role !== 'toolResult' && timestamp !== stored.timestamp) return true
  return !stored.keys.has(messageKey(message))
}

function sameCanonicalEvent(a: AgentEvent, b: AgentEvent): boolean {
  if (a.type !== b.type || a.runId !== b.runId || a.attempt !== b.attempt || a.ts !== b.ts) return false
  switch (a.type) {
    case 'text.delta':
      return b.type === 'text.delta' && a.delta === b.delta && a.contentIndex === b.contentIndex && a.final === b.final
    case 'thinking.delta':
      return b.type === 'thinking.delta' && a.delta === b.delta && a.contentIndex === b.contentIndex && a.final === b.final
    case 'tool.started':
      return b.type === 'tool.started' && a.toolCallId === b.toolCallId && a.toolName === b.toolName
    case 'tool.updated':
      return b.type === 'tool.updated' && a.toolCallId === b.toolCallId && a.status === b.status && a.partialOutput === b.partialOutput
    case 'tool.finished':
      return b.type === 'tool.finished' && a.toolCallId === b.toolCallId && a.isError === b.isError && a.output === b.output
    case 'plan.updated':
      return b.type === 'plan.updated' && JSON.stringify(a.steps) === JSON.stringify(b.steps)
    case 'turn.started':
      return b.type === 'turn.started' && a.turnId === b.turnId && a.prompt === b.prompt
    case 'turn.finished':
      return b.type === 'turn.finished' && a.turnId === b.turnId && a.stopReason === b.stopReason && a.finalText === b.finalText
    case 'run.started':
      return b.type === 'run.started' && a.model === b.model && a.driver === b.driver
    case 'run.ended':
      return b.type === 'run.ended' && a.status === b.status && a.exitCode === b.exitCode
  }
}

interface ContentSlot {
  type: 'thinking' | 'text'
  value: string
}

interface LiveRun {
  readonly attempt: number
  readonly rawEvents: AgentEvent[]
  /** Latest completed messages in this run, kept for provisional transcript tails. */
  completed: Event[]
  /** Streaming text/thinking blocks indexed by contentIndex. */
  readonly blocks: Map<number, ContentSlot>
  /** Tool calls declared on the current assistant message. */
  readonly toolCalls: Event[]
  /** Timestamp of the current assistant message being built. */
  currentTimestamp?: number
  /** Active tool executions until their corresponding `tool.finished` arrives. */
  readonly tools: Map<string, Event>
  /** Tool call IDs that already emitted `tool.finished` in this run. */
  readonly finishedTools: Set<string>
}

interface TrackedLiveCard {
  readonly runId: string
  readonly attempt: number
  readonly ticketKey?: string
  readonly actor: string
  readonly model: string
  readonly startedAt: number
  endedAt?: number
  status: LiveRunStatus
  summary: string
  toolCalls: number
}

/** Bounded retention for provisional tail messages and raw events. */
const keptMessages = 64
const keptRawEvents = 2048
const keptSettledCards = 128

function clipSummary(value: string): string {
  const cleaned = value.replace(/\s+/g, ' ').trim()
  return cleaned.length <= 120 ? cleaned : `${cleaned.slice(0, 119)}…`
}

function buildCurrentAssistant(run: LiveRun): Event | undefined {
  const content: Event[] = []
  for (const [, slot] of [...run.blocks.entries()].sort(([a], [b]) => a - b)) {
    if (slot.type === 'thinking') content.push({ type: 'thinking', thinking: slot.value })
    else content.push({ type: 'text', text: slot.value })
  }
  for (const call of run.toolCalls) content.push(call)
  if (!content.length) return undefined
  return {
    role: 'assistant',
    content,
    ...(run.currentTimestamp !== undefined ? { timestamp: run.currentTimestamp } : {}),
  }
}

function pushCompleted(run: LiveRun, message: Event): void {
  run.completed.push(message)
  if (run.completed.length > keptMessages) run.completed.splice(0, run.completed.length - keptMessages)
}

function flushCurrent(run: LiveRun, extra?: Event): void {
  const current = buildCurrentAssistant(run)
  run.blocks.clear()
  run.toolCalls.length = 0
  run.currentTimestamp = undefined
  if (current) pushCompleted(run, extra ? { ...current, ...extra } : current)
}

function lastAssistantText(run: LiveRun): string {
  for (let i = run.completed.length - 1; i >= 0; i--) {
    const message = run.completed[i]!
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
    const combined = message.content
      .map(block => fields(block)?.type === 'text' ? text(fields(block)?.text) : '')
      .join('')
      .trim()
    if (combined) return combined
  }
  return ''
}

/**
 * In-memory live tail and `live-run` card state driven exclusively by canonical
 * `AgentEvent` broadcasts from any execution driver (Pi or ACP).
 */
export class LiveTurns {
  private readonly runs = new Map<string, LiveRun>()
  private readonly cards = new Map<string, TrackedLiveCard>()
  private readonly plans = new Map<string, SessionPlanSummary | undefined>()

  observe(event: AgentEvent): void {
    this.observeCard(event)
    this.observePlan(event)

    if (event.type === 'run.started') {
      if (event.streamLive === true) {
        this.runs.set(event.runId, {
          attempt: event.attempt,
          rawEvents: [event],
          completed: [],
          blocks: new Map(),
          toolCalls: [],
          tools: new Map(),
          finishedTools: new Set(),
        })
      } else {
        this.runs.delete(event.runId)
      }
      return
    }

    if (event.type === 'run.ended') {
      this.runs.delete(event.runId)
      return
    }

    const run = this.runs.get(event.runId)
    if (!run || run.attempt !== event.attempt) return

    run.rawEvents.push(event)
    if (run.rawEvents.length > keptRawEvents) run.rawEvents.splice(0, run.rawEvents.length - keptRawEvents)

    switch (event.type) {
      case 'turn.started': {
        flushCurrent(run)
        run.tools.clear()
        if (event.prompt) {
          pushCompleted(run, {
            role: 'user',
            content: [{ type: 'text', text: event.prompt }],
            timestamp: event.ts,
          })
        }
        return
      }
      case 'thinking.delta': {
        if (run.toolCalls.length > 0) flushCurrent(run)
        const index = event.contentIndex ?? 0
        run.currentTimestamp ??= event.ts
        const prev = run.blocks.get(index)
        const value = event.final && typeof event.thinking === 'string'
          ? event.thinking
          : (prev?.type === 'thinking' ? prev.value : '') + event.delta
        run.blocks.set(index, { type: 'thinking', value })
        return
      }
      case 'text.delta': {
        if (run.toolCalls.length > 0) flushCurrent(run)
        const index = event.contentIndex ?? 0
        run.currentTimestamp ??= event.ts
        const prev = run.blocks.get(index)
        const value = event.final && typeof event.text === 'string'
          ? event.text
          : (prev?.type === 'text' ? prev.value : '') + event.delta
        run.blocks.set(index, { type: 'text', value })
        return
      }
      case 'tool.started': {
        run.currentTimestamp ??= event.ts
        const args = event.args ? { ...event.args } : {}
        run.toolCalls.push({ type: 'toolCall', id: event.toolCallId, name: event.toolName, arguments: args })
        if (!run.finishedTools.has(event.toolCallId)) {
          run.tools.set(event.toolCallId, {
            type: 'tool_execution_start',
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            ...(event.args ? { args } : {}),
            timestamp: event.ts,
          })
        }
        return
      }
      case 'tool.updated': {
        if (run.finishedTools.has(event.toolCallId)) return
        const previous = run.tools.get(event.toolCallId)
        const toolName = event.toolName ?? (typeof previous?.toolName === 'string' ? previous.toolName : undefined)
        const prevArgs = fields(previous?.args)
        const nextArgs = fields(event.args)
        const args = prevArgs && nextArgs
          ? { ...prevArgs, ...nextArgs }
          : Object.keys(prevArgs ?? {}).length ? prevArgs : nextArgs
        run.tools.set(event.toolCallId, {
          type: 'tool_execution_update',
          toolCallId: event.toolCallId,
          ...(toolName ? { toolName } : {}),
          ...(args ? { args } : {}),
          ...(event.status ? { status: event.status } : {}),
          ...(event.partialOutput !== undefined ? { partialResult: { content: event.partialOutput } } : {}),
          timestamp: event.ts,
        })
        return
      }
      case 'tool.finished': {
        flushCurrent(run)
        const previous = run.tools.get(event.toolCallId)
        run.tools.delete(event.toolCallId)
        run.finishedTools.add(event.toolCallId)
        const toolName = event.toolName ?? (typeof previous?.toolName === 'string' ? previous.toolName : undefined)
        const content = event.content
          ? [...event.content]
          : event.output !== undefined
            ? [{ type: 'text', text: event.output }]
            : []
        pushCompleted(run, {
          role: 'toolResult',
          toolCallId: event.toolCallId,
          ...(toolName ? { toolName } : {}),
          ...(event.isError !== undefined ? { isError: event.isError } : {}),
          ...(event.details ? { details: event.details } : {}),
          content,
          timestamp: event.ts,
        })
        return
      }
      case 'turn.finished': {
        const hadCurrent = run.blocks.size > 0 || run.toolCalls.length > 0
        const extra: Event = {
          ...(event.stopReason ? { stopReason: event.stopReason } : {}),
          ...(event.error ? { errorMessage: event.error } : {}),
        }
        if (hadCurrent) {
          flushCurrent(run, Object.keys(extra).length ? extra : undefined)
        } else if (event.error || event.stopReason === 'aborted' || (event.finalText && event.finalText.trim() !== lastAssistantText(run))) {
          pushCompleted(run, {
            role: 'assistant',
            content: event.finalText ? [{ type: 'text', text: event.finalText }] : [],
            timestamp: event.ts,
            ...extra,
          })
        }
        run.tools.clear()
        return
      }
    }
  }

  private observeCard(event: AgentEvent): void {
    if (event.type === 'run.started') {
      const ref = event.owner?.ref
      const ticketKey = ref && TICKET_KEY_PATTERN.test(ref) ? ref : undefined
      this.cards.set(event.runId, {
        runId: event.runId,
        attempt: event.attempt,
        ...(ticketKey ? { ticketKey } : {}),
        actor: event.owner?.kind ?? 'agent',
        model: event.model ?? 'unknown',
        startedAt: event.ts,
        status: 'running',
        summary: '正在执行…',
        toolCalls: 0,
      })
      return
    }
    const card = this.cards.get(event.runId)
    if (!card || card.attempt !== event.attempt) return
    switch (event.type) {
      case 'tool.started':
        card.toolCalls += 1
        card.summary = clipSummary(`正在调用 ${event.toolName}`)
        return
      case 'text.delta':
        if (event.text?.trim()) card.summary = clipSummary(event.text)
        else if (event.delta.trim() && card.summary === '正在执行…') card.summary = clipSummary(event.delta)
        return
      case 'turn.finished':
        if (event.finalText?.trim()) card.summary = clipSummary(event.finalText)
        else if (event.error?.trim()) card.summary = clipSummary(event.error)
        return
      case 'run.ended':
        card.endedAt = event.ts
        card.status = event.status === 'completed' ? 'done' : 'failed'
        if (event.error?.trim()) card.summary = clipSummary(event.error)
        else if (event.finalText?.trim()) card.summary = clipSummary(event.finalText)
        else card.summary = card.status === 'done' ? '已完成' : '执行失败'
        this.trimSettledCards()
        return
      default:
        return
    }
  }

  private observePlan(event: AgentEvent): void {
    if (event.type === 'run.started') {
      this.plans.delete(event.runId)
      return
    }
    if (event.type === 'run.ended') {
      this.plans.delete(event.runId)
      return
    }
    const steps = extractPlanStepsFromEvent(event as unknown as Record<string, unknown>)
    if (steps !== undefined) {
      const summary = summarizePlanSteps(steps)
      if (summary) this.plans.set(event.runId, summary)
      else this.plans.delete(event.runId)
    }
  }

  /** Latest in-memory step summary observed for an active run, if any. */
  latestPlan(runId: string): SessionPlanSummary | undefined {
    return this.plans.get(runId)
  }

  private trimSettledCards(): void {
    const settled = [...this.cards.values()].filter(card => card.status !== 'running')
    if (settled.length <= keptSettledCards) return
    for (const stale of settled.slice(0, settled.length - keptSettledCards)) {
      this.cards.delete(stale.runId)
    }
  }

  /**
   * Canonical `AgentEvent`s observed in memory for `runId` after `lastStored`.
   * Used by Transcript replay to stitch unpersisted in-flight deltas seamlessly
   * behind the latest line read from `canonical-log.mts`.
   */
  unpersistedEvents(runId: string, lastStored?: AgentEvent): AgentEvent[] {
    const run = this.runs.get(runId)
    if (!run || !run.rawEvents.length) return []
    if (!lastStored) return [...run.rawEvents]
    for (let i = run.rawEvents.length - 1; i >= 0; i--) {
      if (sameCanonicalEvent(run.rawEvents[i]!, lastStored)) {
        return run.rawEvents.slice(i + 1)
      }
    }
    if (lastStored.runId === runId && lastStored.attempt === run.attempt) {
      return run.rawEvents.filter(event => event.ts > lastStored.ts)
    }
    return [...run.rawEvents]
  }

  /**
   * Provisional transcript events for the live turn in progress, oldest first.
   * Identical shape regardless of whether the underlying driver is Pi or ACP.
   */
  tail(runId: string, stored?: StoredTail): Event[] {
    const run = this.runs.get(runId)
    if (!run) return []
    const events: Event[] = run.completed
      .filter(message => follows(message, stored))
      .map(message => ({ type: 'message_end', message, provisional: true }))
    const current = buildCurrentAssistant(run)
    if (current && follows(current, stored)) {
      events.push({ type: 'message_update', message: current, provisional: true })
    }
    for (const [id, tool] of run.tools) {
      if (!stored?.keys.has(`result:${id}`)) events.push({ ...tool, provisional: true })
    }
    return events
  }

  /** Current `live-run` card snapshot for `runId`, driven solely by canonical `AgentEvent`s. */
  liveRunCard(runId: string, now = Date.now()): LiveRunCardPayload | undefined {
    const card = this.cards.get(runId)
    if (!card) return undefined
    const end = card.endedAt ?? now
    return {
      kind: 'live-run',
      runId: card.runId,
      ...(card.ticketKey ? { ticketKey: card.ticketKey } : {}),
      actor: card.actor,
      model: card.model,
      status: card.status,
      summary: card.summary,
      elapsedMs: Math.max(0, end - card.startedAt),
    }
  }

  /** All tracked `live-run` card snapshots associated with a ticket key. */
  liveRunsForTicket(ticketKey: string, now = Date.now()): LiveRunCardPayload[] {
    const out: LiveRunCardPayload[] = []
    for (const card of this.cards.values()) {
      if (card.ticketKey !== ticketKey) continue
      const payload = this.liveRunCard(card.runId, now)
      if (payload) out.push(payload)
    }
    return out
  }
}
