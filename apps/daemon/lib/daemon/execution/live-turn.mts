import type { PiRuntimeEvent } from './pi-runtime-service.mts'
import type { RunOwner } from './run-registry.mts'

type Event = Record<string, unknown>

function fields(value: unknown): Event | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Event : undefined
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** When pi stamped a message, which it does as the message starts. */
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

interface LiveRun {
  readonly attempt: number
  /** The latest messages the run completed. Pi stores each one as it completes, so only the newest can still be missing. */
  completed: Event[]
  /** The assistant message pi is generating, as far as the stream has built it. */
  current?: Event
  /** The JSON text of the tool arguments still streaming in, by content block. */
  readonly pendingArguments: Map<number, string>
  /** The latest execution event until the corresponding toolResult arrives. */
  readonly tools: Map<string, Event>
}

/** The runs whose transcript a person follows in a ticket: coding Workers and the external sessions of a ticket. */
const transcriptOwners = new Set<RunOwner['kind']>(['worker', 'session', 'reviewer'])
/** By the time this many later messages completed, pi has stored the ones before them, or never will. */
const keptMessages = 64

/**
 * What each running pi has said since its last stored message. Pi stores a message only once it is complete, so the
 * turn in progress exists in memory alone: the messages completed since, the assistant message being generated and
 * the partial output of the tools being executed. Each streaming delta costs a string append; nothing is serialized
 * until a transcript asks for the tail.
 */
export class LiveTurns {
  private readonly runs = new Map<string, LiveRun>()

  observe(event: PiRuntimeEvent): void {
    if (event.type === 'attempt.started') {
      // Each attempt holds a conversation of its own: nothing of the attempt it replaces is still in flight.
      if (transcriptOwners.has(event.owner.kind)) {
        this.runs.set(event.runId, { attempt: event.attempt, completed: [], pendingArguments: new Map(), tools: new Map() })
      } else this.runs.delete(event.runId)
      return
    }
    if (event.type === 'finished') this.runs.delete(event.runId)
    else if (event.type === 'record') {
      const run = this.runs.get(event.runId)
      if (run && run.attempt === event.attempt) this.record(run, event.record)
    }
  }

  private record(run: LiveRun, record: Event): void {
    const message = fields(record.message)
    switch (record.type) {
      case 'turn_start':
      case 'turn_end':
        run.tools.clear()
        return
      case 'message_start':
        if (message?.role === 'assistant') {
          run.tools.clear()
          run.pendingArguments.clear()
          run.current = { ...message, content: [] }
        }
        return
      case 'message_update':
        this.update(run, record)
        return
      case 'message_end': {
        // The transcript shows a prompt, a reply and a tool result; the system prompt and extension messages stay out.
        if (!message || (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'toolResult')) return
        if (message.role === 'assistant') { run.current = undefined; run.pendingArguments.clear() }
        if (message.role === 'toolResult' && typeof message.toolCallId === 'string') run.tools.delete(message.toolCallId)
        run.completed.push(message)
        if (run.completed.length > keptMessages) run.completed.splice(0, run.completed.length - keptMessages)
        return
      }
      case 'tool_execution_start':
      case 'tool_execution_update':
      case 'tool_execution_end': {
        const id = record.toolCallId
        if (typeof id !== 'string') return
        const previous = run.tools.get(id)
        if (previous?.type === 'tool_execution_end' || (!previous && run.completed.some(item => item.toolCallId === id))) return
        const toolName = record.toolName ?? previous?.toolName
        const args = Object.keys(fields(previous?.args) ?? {}).length ? previous?.args : record.args ?? previous?.args
        run.tools.set(id, { ...record, toolName, args })
        return
      }
    }
  }

  /** Folds one streaming event into the assistant message being generated. */
  private update(run: LiveRun, event: Event): void {
    // A stream that repeats the whole message so far needs no accumulation.
    const delta = fields(event.assistantMessageEvent)
    const repeated = fields(event.message) ?? fields(delta?.partial)
    if (repeated?.role === 'assistant') {
      run.pendingArguments.clear()
      run.current = { ...run.current, ...repeated }
      return
    }
    if (typeof delta?.type !== 'string') return
    const current = run.current ?? { role: 'assistant', content: [] }
    const index = typeof delta.contentIndex === 'number' ? delta.contentIndex : 0
    const content: Event[] = Array.isArray(current.content) ? [...current.content] : []
    while (content.length < index) content.push({})
    const block = content[index] ?? {}
    switch (delta.type) {
      case 'thinking_start': content[index] = { type: 'thinking', thinking: '' }; break
      case 'thinking_delta': content[index] = { ...block, type: 'thinking', thinking: text(block.thinking) + text(delta.delta) }; break
      case 'thinking_end': content[index] = { ...block, type: 'thinking', thinking: text(delta.content) }; break
      case 'text_start': content[index] = { type: 'text', text: '' }; break
      case 'text_delta': content[index] = { ...block, type: 'text', text: text(block.text) + text(delta.delta) }; break
      case 'text_end': content[index] = { ...block, type: 'text', text: text(delta.content) }; break
      case 'toolcall_start':
        content[index] = { ...block, type: 'toolCall', id: delta.id, name: delta.toolName, arguments: {} }
        run.pendingArguments.set(index, '')
        break
      case 'toolcall_delta':
        run.pendingArguments.set(index, (run.pendingArguments.get(index) ?? '') + text(delta.delta))
        break
      case 'toolcall_end':
        content[index] = { ...block, ...fields(delta.toolCall), type: 'toolCall' }
        run.pendingArguments.delete(index)
        break
      default: return
    }
    run.current = { ...current, content }
  }

  /** The message being generated, with each tool call's arguments parsed as far as they are complete JSON. */
  private snapshot(run: LiveRun): Event {
    const current = run.current!
    if (!run.pendingArguments.size) return current
    return { ...current, content: (current.content as Event[]).map((block, index) => {
      const raw = run.pendingArguments.get(index)
      if (raw === undefined) return block
      let args: unknown = raw
      try { args = JSON.parse(raw) } catch { /* Still streaming in: the text so far is what there is to show. */ }
      return { ...block, arguments: args }
    }) }
  }

  /**
   * The events that follow the last message stored for a run, oldest first. All of them are provisional: the next
   * read finds the same turn as the records pi stored since.
   */
  tail(runId: string, stored?: StoredTail): Event[] {
    const run = this.runs.get(runId)
    if (!run) return []
    const events: Event[] = run.completed.filter(message => follows(message, stored)).map(message => ({ type: 'message_end', message, provisional: true }))
    if (run.current && follows(run.current, stored)) events.push({ type: 'message_update', message: this.snapshot(run), provisional: true })
    for (const [id, tool] of run.tools) {
      if (!stored?.keys.has(`result:${id}`)) events.push({ ...tool, provisional: true })
    }
    return events
  }
}
