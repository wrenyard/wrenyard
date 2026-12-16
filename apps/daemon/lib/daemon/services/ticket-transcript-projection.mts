type Event = Record<string, unknown>

export interface TranscriptEntry { offset: number; event: Event }

const textLimit = 32 * 1024
// Leave room for page metadata and JSON framing.
export const transcriptPageBytes = 2 * 1024 * 1024 - 512

function record(value: unknown): Event | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Event
}

function clip(value: string): string {
  if (value.length <= textLimit / 3) return value
  const bytes = Buffer.from(value)
  if (bytes.length <= textLimit) return value
  let end = textLimit
  while ((bytes[end] & 0xc0) === 0x80) end--
  return `${bytes.toString('utf8', 0, end)}\n…[已截断 ${Math.ceil((bytes.length - end) / 1024)} KiB]`
}

function compact(value: unknown): unknown {
  if (typeof value === 'string') return clip(value)
  if (Array.isArray(value)) return value.map(compact)
  const data = record(value)
  if (!data) return value
  if (data.type === 'image') return { type: 'image' }
  return Object.fromEntries(Object.entries(data).map(([key, field]) => [key, compact(field)]))
}

function project(event: Event): Event {
  if (event.type === 'turn_end') return { type: event.type }
  if (event.type === 'agent_end') return { type: event.type, ...(typeof event.aborted === 'boolean' && { aborted: event.aborted }) }
  if (event.type === 'message_update') {
    const delta = record(event.assistantMessageEvent)
    const snapshot = record(event.message) ?? record(delta?.partial)
    if (snapshot) {
      const { assistantMessageEvent: _delta, ...rest } = event
      return compact({ ...rest, message: snapshot }) as Event
    }
  }
  return compact(event) as Event
}

function isBoundary(event: Event): boolean {
  if (event.provisional) return false
  if (event.type !== 'message_end') return event.type === 'agent_start' || event.type === 'turn_start' ||
    event.type === 'message_start' || event.type === 'tool_execution_start'
  // Native files have no message_start. Include the assistant call above the first result in a backward page.
  const message = record(event.message)
  return message?.role === 'user' || (message?.role === 'assistant' && Array.isArray(message.content) &&
    message.content.some(block => record(block)?.type === 'toolCall'))
}

/** Incrementally reduce a scan so delta-heavy messages and repeated envelopes do not accumulate in memory. */
export class TranscriptProjection {
  private readonly entries = new Map<number, { event: Event; size: number }>()
  private readonly toolUpdates = new Map<string, number>()
  private readonly endedTools = new Set<string>()
  private readonly provisional = new Set<number>()
  private messageStart?: number
  private messageUpdate?: number
  private messageEnd?: number
  private bytes = 0
  atBoundary = false

  private tailOpen: boolean
  constructor(private readonly backward: boolean, liveTail = true) { this.tailOpen = liveTail }

  get length() { return this.entries.size }
  get overBudget() { return this.bytes > transcriptPageBytes }
  get hasProvisional() { return this.provisional.size > 0 }

  private remove(offset: number | undefined) {
    if (offset === undefined) return
    const entry = this.entries.get(offset)
    if (entry) this.bytes -= entry.size
    this.entries.delete(offset)
    this.provisional.delete(offset)
  }

  private keep(offset: number, event: Event, provisional = false) {
    let projected = project(provisional ? { ...event, provisional } : event)
    let size = Buffer.byteLength(JSON.stringify(projected)) + String(offset).length + 2
    if (size > transcriptPageBytes) {
      // A record with many individually clipped fields can still exceed a whole page.
      const message = record(projected.message)
      const notice = `…[已截断 ${Math.ceil(size / 1024)} KiB]`
      projected = { type: projected.type, toolCallId: projected.toolCallId, toolName: projected.toolName,
        timestamp: projected.timestamp, isError: projected.isError, provisional: projected.provisional,
        message: message && { role: message.role, timestamp: message.timestamp, content: notice, toolCallId: message.toolCallId },
        output: notice }
      size = Buffer.byteLength(JSON.stringify(projected)) + String(offset).length + 2
    }
    this.entries.set(offset, { event: projected, size })
    this.bytes += size
    if (provisional || projected.provisional === true) this.provisional.add(offset)
  }

  add(offset: number, event: Event) {
    this.atBoundary = isBoundary(event)
    const type = event.type
    if (type === 'agent_start' || type === 'turn_start' || type === 'turn_end' || type === 'agent_end') {
      if (this.backward) this.tailOpen = false
      else for (const pending of this.provisional) this.remove(pending)
      this.messageStart = this.messageUpdate = this.messageEnd = undefined
      this.toolUpdates.clear()
      this.endedTools.clear()
    }
    const message = record(event.message)
    if (type === 'message_start' && message?.role === 'toolResult') return
    if ((type === 'message_start' || type === 'message_end') && message?.role !== 'toolResult') {
      if (this.backward) {
        if (type === 'message_end') this.messageEnd = offset
        else {
          const end = this.messageEnd === undefined ? undefined : this.entries.get(this.messageEnd)
          this.messageEnd = this.messageUpdate = undefined
          if (end) {
            end.event.messageOffset = offset
            const added = Buffer.byteLength(`,"messageOffset":${offset}`)
            end.size += added
            this.bytes += added
            return
          }
        }
      } else if (type === 'message_start') {
        this.messageStart = offset
        this.messageUpdate = undefined
      } else {
        this.remove(this.messageUpdate)
        this.remove(this.messageStart)
        if (this.messageStart !== undefined) event = { ...event, messageOffset: this.messageStart }
        this.messageStart = this.messageUpdate = undefined
      }
    }
    if (type === 'message_update' || type === 'thinking_delta' || type === 'text_delta') {
      if (this.backward && (!this.tailOpen || this.messageEnd !== undefined || this.messageUpdate !== undefined)) return
      this.remove(this.messageUpdate)
      this.messageUpdate = offset
      this.keep(offset, event, true)
      return
    }
    const result = type === 'message_end' && message?.role === 'toolResult'
    const toolCallId = result ? message.toolCallId : event.toolCallId
    const id = typeof toolCallId === 'string' ? toolCallId : ''
    if (type === 'tool_execution_update') {
      const previous = this.toolUpdates.get(id)
      if (this.endedTools.has(id) || (this.backward && (!this.tailOpen || previous !== undefined))) return
      this.remove(previous)
      this.toolUpdates.set(id, offset)
      this.keep(offset, event, true)
      return
    }
    if (type === 'tool_execution_end' || result) {
      if (id) this.endedTools.add(id)
      this.remove(this.toolUpdates.get(id))
      this.toolUpdates.delete(id)
    }
    this.keep(offset, event)
  }

  page() {
    const entries: TranscriptEntry[] = []
    let bytes = 0
    let omitted: number | undefined
    for (const [offset, { event, size }] of this.entries) {
      if (entries.length && bytes + size > transcriptPageBytes) { omitted = offset; break }
      bytes += size
      entries.push({ offset, event })
    }
    if (this.backward) entries.reverse()
    return { entries, omitted }
  }
}
