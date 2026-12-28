/**
 * Canonical event log (`events.jsonl`) writer, normalizer, paginated reader,
 * tool-call counter, and final-text extractor.
 *
 * All new runs (regardless of underlying driver) persist canonical `AgentEvent`
 * lines via `CanonicalEventLog`. Read helpers support forward/backward byte-cursor
 * pagination, resilient skipping of corrupted lines, tool-call counting, and final
 * assistant text extraction.
 *
 * A restricted read-only fallback for closed legacy sessions stored in `piDir/*.jsonl`
 * is kept strictly private to this module; no legacy entry parser is exported.
 */
import { appendFile, mkdir, open, opendir, readFile, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  extractLatestPlanSteps,
  normalizePlanSteps,
  summarizePlanSteps,
  type SessionPlanSummary,
} from '@wrenyard/protocol/common'
import {
  AGENT_EVENT_SCHEMA_VERSION,
  isAgentEvent,
  type AgentEvent,
  type AgentUsage,
} from './contract.mts'
import { ifSessionFile, sessionFileExists, sessionFileLines } from './session-io.mts'

type RawRecord = Record<string, unknown>

function asRecord(value: unknown): RawRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RawRecord : undefined
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const item of content) {
    const block = asRecord(item)
    if (block?.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text
}

function extractToolOutputText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  const rec = asRecord(value)
  if (!rec) return undefined
  if (Array.isArray(rec.content)) {
    const text = extractTextFromContent(rec.content)
    if (text) return text
  }
  if (typeof rec.text === 'string') return rec.text
  if (typeof rec.output === 'string') return rec.output
  return undefined
}

function extractContentBlocks(value: unknown): readonly Readonly<RawRecord>[] | undefined {
  const rec = asRecord(value)
  const content = Array.isArray(value) ? value : Array.isArray(rec?.content) ? rec.content : undefined
  if (!content) return undefined
  const blocks: RawRecord[] = []
  for (const item of content) {
    const block = asRecord(item)
    if (block) blocks.push(block)
  }
  return blocks.length ? blocks : undefined
}

function extractUsage(value: unknown): AgentUsage | undefined {
  const rec = asRecord(value)
  if (!rec) return undefined
  const num = (key: string) => typeof rec[key] === 'number' && Number.isFinite(rec[key]) ? rec[key] as number : undefined
  const inputTokens = num('inputTokens') ?? num('input') ?? num('input_tokens')
  const outputTokens = num('outputTokens') ?? num('output') ?? num('output_tokens')
  const cacheReadTokens = num('cacheReadTokens') ?? num('cacheRead') ?? num('cache_read_input_tokens')
  const cacheWriteTokens = num('cacheWriteTokens') ?? num('cacheWrite') ?? num('cache_creation_input_tokens')
  const totalTokens = num('totalTokens') ?? num('total') ?? num('total_tokens')
  const costObj = asRecord(rec.cost)
  const costUsd = num('costUsd') ?? (typeof costObj?.total === 'number' && Number.isFinite(costObj.total) ? costObj.total : undefined)
  if (inputTokens === undefined && outputTokens === undefined && cacheReadTokens === undefined
    && cacheWriteTokens === undefined && totalTokens === undefined && costUsd === undefined) {
    return undefined
  }
  return {
    ...(inputTokens !== undefined && { inputTokens }),
    ...(outputTokens !== undefined && { outputTokens }),
    ...(cacheReadTokens !== undefined && { cacheReadTokens }),
    ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
    ...(totalTokens !== undefined && { totalTokens }),
    ...(costUsd !== undefined && { costUsd }),
  }
}

/**
 * Serialized append-only writer for canonical `events.jsonl` logs.
 * Guarantees FIFO ordering on disk even when callers enqueue writes synchronously.
 */
export class CanonicalEventLog {
  private created = false
  private chain: Promise<void> = Promise.resolve()

  constructor(readonly path: string | undefined) {}

  append(event: AgentEvent): Promise<void> {
    if (!this.path) return Promise.resolve()
    const payload: AgentEvent = event.v === AGENT_EVENT_SCHEMA_VERSION ? event : { v: AGENT_EVENT_SCHEMA_VERSION, ...event }
    const line = `${JSON.stringify(payload)}\n`
    const target = this.path
    const task = this.chain.then(async () => {
      if (!this.created) {
        await mkdir(dirname(target), { recursive: true })
        this.created = true
      }
      await appendFile(target, line, { encoding: 'utf8', mode: 0o600 })
    })
    this.chain = task.catch(() => {})
    return task
  }

  flush(): Promise<void> {
    return this.chain
  }
}

/** Append one canonical `AgentEvent` line to `path`, creating parent directories as needed. */
export async function appendCanonicalEvent(path: string, event: AgentEvent): Promise<void> {
  const log = new CanonicalEventLog(path)
  await log.append(event)
}

/** Append multiple canonical `AgentEvent` lines in order to `path`. */
export async function appendCanonicalEvents(path: string, events: readonly AgentEvent[]): Promise<void> {
  if (!events.length) return
  await mkdir(dirname(path), { recursive: true })
  const lines = events
    .map(event => JSON.stringify(event.v === AGENT_EVENT_SCHEMA_VERSION ? event : { v: AGENT_EVENT_SCHEMA_VERSION, ...event }))
    .join('\n') + '\n'
  await appendFile(path, lines, { encoding: 'utf8', mode: 0o600 })
}

export interface CanonicalNormalizerOptions {
  readonly runId: string
  readonly attempt?: number
  readonly now?: () => number
  /** Optional initial user prompt attached to the first `turn.started` when the stream omits a user message. */
  readonly initialPrompt?: string
}

/**
 * Stateful normalizer turning runtime stream records (from either Pi or ACP
 * execution paths) into canonical `AgentEvent` sequences without duplicating
 * deltas or tool-finish events.
 */
export class CanonicalEventNormalizer {
  private readonly runId: string
  private readonly attempt: number
  private readonly now: () => number
  private readonly initialPrompt?: string
  private initialPromptUsed = false
  private turnOpen = false
  private turnPromptEmitted = false
  private readonly streamedText = new Map<number, string>()
  private readonly streamedThinking = new Map<number, string>()
  private readonly finishedToolIds = new Set<string>()
  private lastAssistantText = ''
  private lastStopReason?: string
  private lastError?: string
  private lastUsage?: AgentUsage
  private sessionHandle?: string

  constructor(options: CanonicalNormalizerOptions) {
    this.runId = options.runId
    this.attempt = options.attempt ?? 0
    this.now = options.now ?? (() => Date.now())
    this.initialPrompt = options.initialPrompt?.trim() ? options.initialPrompt : undefined
  }

  private currentStreamedText(): string {
    if (this.streamedText.size === 0) return ''
    return [...this.streamedText.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, value]) => value)
      .join('')
  }

  /** Latest non-empty assistant text observed so far (trimmed). */
  get finalText(): string {
    const active = this.currentStreamedText().trim()
    return active || this.lastAssistantText.trim()
  }

  /** Latest session handle observed in the stream, if any. */
  get observedSessionHandle(): string | undefined {
    return this.sessionHandle
  }

  /** Latest usage counters observed in the stream, if any. */
  get observedUsage(): AgentUsage | undefined {
    return this.lastUsage
  }

  private stamp(record?: RawRecord, fallback?: number): number {
    return asTimestamp(record?.timestamp) ?? fallback ?? this.now()
  }

  private base(ts: number) {
    return { v: AGENT_EVENT_SCHEMA_VERSION, runId: this.runId, attempt: this.attempt, ts }
  }

  private ensureTurnStarted(out: AgentEvent[], ts: number, prompt?: string): void {
    if (this.turnOpen) return
    this.turnOpen = true
    this.finishedToolIds.clear()
    const effectivePrompt = prompt ?? (!this.initialPromptUsed ? this.initialPrompt : undefined)
    if (effectivePrompt) {
      this.initialPromptUsed = true
      this.turnPromptEmitted = true
    } else {
      this.turnPromptEmitted = false
    }
    out.push({
      ...this.base(ts),
      type: 'turn.started',
      ...(effectivePrompt ? { prompt: effectivePrompt } : {}),
    })
  }

  private resetStreamingMessage(): void {
    this.streamedText.clear()
    this.streamedThinking.clear()
  }

  private emitTextDiff(out: AgentEvent[], ts: number, index: number, full: string, final = false): void {
    const prev = this.streamedText.get(index) ?? ''
    if (full === prev) return
    const delta = full.startsWith(prev) ? full.slice(prev.length) : full
    this.streamedText.set(index, full)
    if (!delta && !final) return
    out.push({
      ...this.base(ts),
      type: 'text.delta',
      delta,
      text: full,
      contentIndex: index,
      ...(final ? { final: true } : {}),
    })
  }

  private emitThinkingDiff(out: AgentEvent[], ts: number, index: number, full: string, final = false): void {
    const prev = this.streamedThinking.get(index) ?? ''
    if (full === prev) return
    const delta = full.startsWith(prev) ? full.slice(prev.length) : full
    this.streamedThinking.set(index, full)
    if (!delta && !final) return
    out.push({
      ...this.base(ts),
      type: 'thinking.delta',
      delta,
      thinking: full,
      contentIndex: index,
      ...(final ? { final: true } : {}),
    })
  }

  /** Feed one raw runtime record and collect zero or more canonical `AgentEvent`s. */
  feed(record: Readonly<RawRecord>): AgentEvent[] {
    const out: AgentEvent[] = []
    const type = asString(record.type)
    const message = asRecord(record.message)
    const ts = this.stamp(record, asTimestamp(message?.timestamp))

    switch (type) {
      case 'session': {
        const id = asString(record.id)
        if (id) this.sessionHandle = id
        return out
      }
      case 'turn_start': {
        this.ensureTurnStarted(out, ts)
        return out
      }
      case 'message_start': {
        if (asString(message?.role) === 'assistant') {
          this.ensureTurnStarted(out, ts)
          this.resetStreamingMessage()
        }
        return out
      }
      case 'message_update': {
        this.ensureTurnStarted(out, ts)
        const deltaEvent = asRecord(record.assistantMessageEvent)
        if (deltaEvent) {
          const deltaType = asString(deltaEvent.type)
          const index = typeof deltaEvent.contentIndex === 'number' ? deltaEvent.contentIndex : 0
          if (deltaType === 'text_delta') {
            const delta = asString(deltaEvent.delta)
            if (delta) {
              const next = (this.streamedText.get(index) ?? '') + delta
              this.streamedText.set(index, next)
              out.push({ ...this.base(ts), type: 'text.delta', delta, contentIndex: index })
            }
            return out
          }
          if (deltaType === 'thinking_delta') {
            const delta = asString(deltaEvent.delta)
            if (delta) {
              const next = (this.streamedThinking.get(index) ?? '') + delta
              this.streamedThinking.set(index, next)
              out.push({ ...this.base(ts), type: 'thinking.delta', delta, contentIndex: index })
            }
            return out
          }
          if (deltaType === 'text_end') {
            const content = asString(deltaEvent.content)
            if (content) this.emitTextDiff(out, ts, index, content, true)
            return out
          }
          if (deltaType === 'thinking_end') {
            const content = asString(deltaEvent.content)
            if (content) this.emitThinkingDiff(out, ts, index, content, true)
            return out
          }
          // Other assistantMessageEvent types (text_start, thinking_start, toolcall_*) do not emit text/thinking deltas.
          return out
        }
        // Snapshot-only message_update (without assistantMessageEvent): diff text/thinking blocks against streamed state.
        if (message && asString(message.role) === 'assistant') {
          this.diffAssistantContent(out, ts, message.content, false)
        }
        return out
      }
      case 'message_end': {
        if (!message) return out
        const role = asString(message.role)
        if (role === 'user') {
          const prompt = extractTextFromContent(message.content)
          if (!this.turnOpen) {
            this.ensureTurnStarted(out, ts, prompt || undefined)
          } else if (prompt && !this.turnPromptEmitted) {
            this.turnPromptEmitted = true
            this.initialPromptUsed = true
            out.push({ ...this.base(ts), type: 'turn.started', prompt })
          }
          return out
        }
        if (role === 'assistant') {
          this.ensureTurnStarted(out, ts)
          this.diffAssistantContent(out, ts, message.content, true)
          const text = extractTextFromContent(message.content)
          if (text.trim()) this.lastAssistantText = text
          const stopReason = asString(record.stopReason) || asString(message.stopReason)
          if (stopReason) this.lastStopReason = stopReason
          const errorMessage = asString(record.errorMessage) || asString(message.errorMessage)
          if (errorMessage) this.lastError = errorMessage
          const usage = extractUsage(message.usage ?? record.usage)
          if (usage) this.lastUsage = usage
          this.resetStreamingMessage()
          return out
        }
        if (role === 'toolResult') {
          const toolCallId = asString(message.toolCallId)
          if (toolCallId && !this.finishedToolIds.has(toolCallId)) {
            this.ensureTurnStarted(out, ts)
            this.finishedToolIds.add(toolCallId)
            const toolName = asString(message.toolName)
            const output = extractToolOutputText(message)
            const content = extractContentBlocks(message.content)
            const details = asRecord(message.details)
            out.push({
              ...this.base(ts),
              type: 'tool.finished',
              toolCallId,
              ...(toolName ? { toolName } : {}),
              ...(output !== undefined ? { output } : {}),
              ...(typeof message.isError === 'boolean' ? { isError: message.isError } : {}),
              ...(content ? { content } : {}),
              ...(details ? { details } : {}),
            })
          }
          return out
        }
        return out
      }
      case 'tool_execution_start': {
        const toolCallId = asString(record.toolCallId) || asString(record.toolName)
        if (!toolCallId) return out
        this.ensureTurnStarted(out, ts)
        const toolName = asString(record.toolName)
        const args = asRecord(record.args)
        out.push({
          ...this.base(ts),
          type: 'tool.started',
          toolCallId,
          toolName,
          ...(args ? { args } : {}),
        })
        return out
      }
      case 'tool_execution_update': {
        const rawToolCallId = asString(record.toolCallId)
        const toolCallId = rawToolCallId || asString(record.toolName)
        if (!toolCallId || (rawToolCallId && this.finishedToolIds.has(rawToolCallId))) return out
        this.ensureTurnStarted(out, ts)
        const toolName = asString(record.toolName)
        const status = asString(record.status)
        const args = asRecord(record.args)
        const partialOutput = extractToolOutputText(record.partialResult ?? record.output)
        out.push({
          ...this.base(ts),
          type: 'tool.updated',
          toolCallId,
          ...(toolName ? { toolName } : {}),
          ...(status ? { status } : {}),
          ...(args ? { args } : {}),
          ...(partialOutput !== undefined ? { partialOutput } : {}),
        })
        return out
      }
      case 'tool_execution_end': {
        const rawToolCallId = asString(record.toolCallId)
        const toolCallId = rawToolCallId || asString(record.toolName)
        if (!toolCallId) return out
        this.ensureTurnStarted(out, ts)
        if (rawToolCallId) this.finishedToolIds.add(rawToolCallId)
        const toolName = asString(record.toolName)
        const args = asRecord(record.args)
        const resultObj = asRecord(record.result)
        const output = extractToolOutputText(record.result ?? record.output)
        const content = extractContentBlocks(resultObj?.content ?? record.content)
        const isError = typeof record.isError === 'boolean' ? record.isError
          : typeof resultObj?.isError === 'boolean' ? resultObj.isError : undefined
        const details = asRecord(resultObj?.details ?? record.details)
        out.push({
          ...this.base(ts),
          type: 'tool.finished',
          toolCallId,
          ...(toolName ? { toolName } : {}),
          ...(args ? { args } : {}),
          ...(output !== undefined ? { output } : {}),
          ...(isError !== undefined ? { isError } : {}),
          ...(content ? { content } : {}),
          ...(details ? { details } : {}),
        })
        return out
      }
      case 'plan_update': {
        const steps = normalizePlanSteps(record.steps ?? record.entries ?? record.plan)
        if (!steps) return out
        this.ensureTurnStarted(out, ts)
        out.push({
          ...this.base(ts),
          type: 'plan.updated',
          steps,
        })
        return out
      }
      case 'error': {
        const errorMessage = asString(record.errorMessage) || asString(record.message) || 'agent reported an error'
        this.lastError = errorMessage
        return out
      }
      case 'turn_end': {
        if (this.turnOpen) {
          this.turnOpen = false
          this.turnPromptEmitted = false
          const stopReason = asString(record.stopReason) || this.lastStopReason
          const finalText = this.finalText
          if (finalText) this.lastAssistantText = finalText
          out.push({
            ...this.base(ts),
            type: 'turn.finished',
            ...(finalText ? { finalText } : {}),
            ...(stopReason ? { stopReason } : {}),
            ...(this.lastError ? { error: this.lastError } : {}),
            ...(this.lastUsage ? { usage: this.lastUsage } : {}),
          })
          this.resetStreamingMessage()
          this.finishedToolIds.clear()
        }
        return out
      }
      case 'agent_end':
      case 'agent_settled': {
        if (record.aborted === true) {
          this.lastStopReason ??= 'aborted'
          this.lastError ??= 'agent aborted the run'
        }
        if (this.turnOpen) {
          this.turnOpen = false
          this.turnPromptEmitted = false
          const finalText = this.finalText
          if (finalText) this.lastAssistantText = finalText
          out.push({
            ...this.base(ts),
            type: 'turn.finished',
            ...(finalText ? { finalText } : {}),
            ...(this.lastStopReason ? { stopReason: this.lastStopReason } : {}),
            ...(this.lastError ? { error: this.lastError } : {}),
            ...(this.lastUsage ? { usage: this.lastUsage } : {}),
          })
          this.resetStreamingMessage()
          this.finishedToolIds.clear()
        }
        return out
      }
      default:
        return out
    }
  }

  /** Close an open turn when a run terminates without emitting `turn_end` / `agent_end`. */
  flushTurn(error?: string): AgentEvent[] {
    if (!this.turnOpen) return []
    this.turnOpen = false
    this.turnPromptEmitted = false
    const ts = this.now()
    const effectiveError = error ?? this.lastError
    const finalText = this.finalText
    if (finalText) this.lastAssistantText = finalText
    const event: AgentEvent = {
      ...this.base(ts),
      type: 'turn.finished',
      ...(finalText ? { finalText } : {}),
      ...(this.lastStopReason ? { stopReason: this.lastStopReason } : {}),
      ...(effectiveError ? { error: effectiveError } : {}),
      ...(this.lastUsage ? { usage: this.lastUsage } : {}),
    }
    this.resetStreamingMessage()
    this.finishedToolIds.clear()
    return [event]
  }

  private diffAssistantContent(out: AgentEvent[], ts: number, content: unknown, final: boolean): void {
    if (typeof content === 'string') {
      if (content) this.emitTextDiff(out, ts, 0, content, final)
      return
    }
    if (!Array.isArray(content)) return
    for (let i = 0; i < content.length; i++) {
      const block = asRecord(content[i])
      if (!block) continue
      const blockType = asString(block.type)
      if (blockType === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        this.emitTextDiff(out, ts, i, block.text, final)
      } else if (blockType === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > 0) {
        this.emitThinkingDiff(out, ts, i, block.thinking, final)
      }
    }
  }
}

export interface CanonicalEventPage {
  readonly events: readonly AgentEvent[]
  readonly offsets: readonly number[]
  readonly startCursor: number
  readonly nextCursor: number
  readonly atStart: boolean
  readonly hasMore: boolean
  readonly source: 'canonical' | 'legacy-fallback'
}

export interface ReadCanonicalEventsOptions {
  readonly path?: string
  readonly paths?: readonly string[]
  /** Optional logical session root directory; privately resolves closed legacy session files when canonical logs are absent. */
  readonly sessionRootDir?: string
  /** Optional historical result JSON paths; privately resolves legacy session file pointers when canonical logs are absent. */
  readonly resultFiles?: readonly string[]
  /** Restricted read-only fallback directory for closed legacy sessions (`piDir/*.jsonl`). */
  readonly legacyPiDir?: string
  /** Restricted read-only fallback file paths for closed legacy sessions recorded in historical results. */
  readonly legacyPiFiles?: readonly string[]
  /** Optional session ID filter applied to `legacyPiDir` / `sessionRootDir` fallback files. */
  readonly legacySessionId?: string
  readonly cursor?: number
  readonly limit?: number
  readonly direction?: 'forward' | 'backward'
  readonly livePath?: string
}

export interface CanonicalLogSummary {
  readonly source: 'canonical' | 'legacy-fallback' | 'empty'
  readonly eventCount: number
  readonly toolCalls: number
  readonly finalText: string
}

export interface CanonicalSessionStats extends CanonicalLogSummary {
  readonly startedAt?: number
  readonly endedAt?: number
  readonly elapsedMs?: number
  readonly plan?: SessionPlanSummary
}

function parseCanonicalLine(line: string): AgentEvent | undefined {
  const trimmed = line.trim()
  if (!trimmed) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(trimmed) } catch { return undefined }
  return isAgentEvent(parsed) ? parsed : undefined
}

function normalizedPaths(options: Pick<ReadCanonicalEventsOptions, 'path' | 'paths'>): string[] {
  const list: string[] = []
  if (options.path) list.push(options.path)
  if (options.paths) {
    for (const candidate of options.paths) {
      if (candidate && !list.includes(candidate)) list.push(candidate)
    }
  }
  return list
}

async function existingPaths(paths: readonly string[]): Promise<string[]> {
  const present: string[] = []
  for (const path of paths) {
    if (await sessionFileExists(path)) present.push(path)
  }
  return present
}

async function* forwardLines(paths: readonly string[], cursor: number, livePath?: string) {
  let base = 0
  for (const path of paths) {
    const file = await ifSessionFile(() => open(path, 'r'))
    if (!file) continue
    try {
      const size = (await file.stat()).size
      const localStart = Math.max(0, cursor - base)
      if (localStart < size) {
        for await (const { data, offset, end, terminated } of sessionFileLines(file, localStart, size)) {
          if (!terminated && path === livePath) return
          yield { line: data.toString('utf8'), offset: base + offset, end: base + end, terminated }
        }
      }
      base += size
    } finally { await file.close() }
  }
}

async function* backwardLines(path: string, end: number) {
  const file = await ifSessionFile(() => open(path, 'r'))
  if (!file) return
  try {
    const chunks: Buffer[] = []
    let terminated = false
    let right = end
    for (let position = end; position > 0;) {
      const length = Math.min(position, 64 * 1024)
      position -= length
      const buffer = Buffer.allocUnsafe(length)
      let filled = 0
      while (filled < length) {
        const { bytesRead } = await file.read(buffer, filled, length - filled, position + filled)
        if (!bytesRead) break
        filled += bytesRead
      }
      if (filled < length) {
        // File shrunk concurrently; stop reading the partial tail safely.
        break
      }
      let high = length
      while (high > 0) {
        const newline = buffer.lastIndexOf(0x0a, high - 1)
        if (newline < 0) {
          chunks.push(buffer.subarray(0, high))
          break
        }
        const offset = position + newline + 1
        if (offset < right) {
          chunks.push(buffer.subarray(newline + 1, high))
          yield { offset, terminated, data: Buffer.concat(chunks.reverse()) }
          chunks.length = 0
        }
        right = offset
        terminated = true
        high = newline
      }
    }
    if (right > 0) yield { offset: 0, terminated, data: Buffer.concat(chunks.reverse()) }
  } finally { await file.close() }
}

async function completeFileLength(path: string, size: number): Promise<number> {
  for await (const line of backwardLines(path, size)) {
    return line.terminated ? size : line.offset
  }
  return size
}

async function readCanonicalForward(
  paths: readonly string[],
  cursor: number,
  limit: number,
  livePath: string | undefined,
): Promise<CanonicalEventPage> {
  const events: AgentEvent[] = []
  const offsets: number[] = []
  let nextCursor = cursor
  let hasMore = false
  let lastAcceptedEnd = cursor

  for await (const { line, offset, end } of forwardLines(paths, cursor, livePath)) {
    const event = parseCanonicalLine(line)
    if (!event) {
      if (events.length < limit) nextCursor = end
      continue
    }
    if (events.length < limit) {
      events.push(event)
      offsets.push(offset)
      lastAcceptedEnd = end
      nextCursor = end
    } else {
      hasMore = true
      nextCursor = lastAcceptedEnd
      break
    }
  }

  let atStart = cursor === 0
  if (!atStart) {
    // Check if there are any valid events strictly before `cursor`.
    atStart = !(await hasValidEventBefore(paths, cursor, livePath))
  }

  const startCursor = events.length > 0 ? offsets[0]! : cursor
  return { events, offsets, startCursor, nextCursor, atStart, hasMore, source: 'canonical' }
}

async function hasValidEventBefore(paths: readonly string[], boundary: number, livePath: string | undefined): Promise<boolean> {
  if (boundary <= 0) return false
  let base = 0
  for (const path of paths) {
    const file = await ifSessionFile(() => open(path, 'r'))
    if (!file) continue
    try {
      const size = (await file.stat()).size
      const localEnd = Math.min(size, boundary - base)
      if (localEnd > 0) {
        for await (const { data, terminated } of sessionFileLines(file, 0, localEnd)) {
          if (!terminated && (path === livePath || localEnd < size)) break
          if (parseCanonicalLine(data.toString('utf8'))) return true
        }
      }
      base += size
      if (base >= boundary) break
    } finally { await file.close() }
  }
  return false
}

async function readCanonicalBackward(
  paths: readonly string[],
  cursor: number | undefined,
  limit: number,
  livePath: string | undefined,
): Promise<CanonicalEventPage> {
  const files: { path: string; size: number; base: number }[] = []
  let total = 0
  for (const path of paths) {
    const size = (await ifSessionFile(() => stat(path)))?.size ?? 0
    files.push({ path, size, base: total })
    total += size
  }
  const last = files.at(-1)
  const complete = last && last.path === livePath && last.size > 0
    ? last.base + await completeFileLength(last.path, last.size)
    : total
  let right = Math.min(cursor ?? complete, complete)

  const reversedEvents: AgentEvent[] = []
  const reversedOffsets: number[] = []
  let hasMore = false

  for (let i = files.length - 1; i >= 0; i--) {
    const { path, base, size } = files[i]!
    const boundary = Math.min(size, right - base)
    if (boundary <= 0) continue
    for await (const line of backwardLines(path, boundary)) {
      const offset = base + line.offset
      if (!line.terminated && (path === livePath || boundary < size)) {
        right = offset
        continue
      }
      const event = parseCanonicalLine(line.data.toString('utf8'))
      if (!event) continue
      if (reversedEvents.length < limit) {
        reversedEvents.push(event)
        reversedOffsets.push(offset)
      } else {
        hasMore = true
        break
      }
    }
    if (hasMore) break
  }

  reversedEvents.reverse()
  reversedOffsets.reverse()
  const atStart = !hasMore
  const startCursor = hasMore && reversedOffsets.length > 0 ? reversedOffsets[0]! : 0
  return {
    events: reversedEvents,
    offsets: reversedOffsets,
    startCursor,
    nextCursor: right,
    atStart,
    hasMore,
    source: 'canonical',
  }
}

/* -------------------------------------------------------------------------- */
/* Private read-only fallback for closed legacy sessions (`piDir/*.jsonl`).   */
/* Intentionally NOT exported (`parsePiEntry` must never leave this module).  */
/* -------------------------------------------------------------------------- */

function parseLegacyJsonLine(line: string): RawRecord | undefined {
  const trimmed = line.trim()
  if (!trimmed) return undefined
  try { return asRecord(JSON.parse(trimmed)) } catch { return undefined }
}

async function listLegacySessionFiles(dir: string): Promise<string[]> {
  const names: string[] = []
  try {
    for await (const entry of await opendir(dir)) {
      if (entry.name.endsWith('.jsonl') && entry.name !== 'events.jsonl' && !entry.name.endsWith('.pre-repair.jsonl')) {
        names.push(entry.name)
      }
    }
  } catch {
    return []
  }
  return names.sort().map(name => join(dir, name))
}

function legacyEntryToAgentEvents(entry: RawRecord, runId: string): AgentEvent[] {
  if (entry.type !== 'message') return []
  const message = asRecord(entry.message)
  if (!message) return []
  const role = asString(message.role)
  const ts = asTimestamp(message.timestamp) ?? asTimestamp(entry.timestamp) ?? 0
  const base = { v: AGENT_EVENT_SCHEMA_VERSION, runId, attempt: 0, ts }

  if (role === 'user') {
    const prompt = extractTextFromContent(message.content)
    return [{ ...base, type: 'turn.started', ...(prompt ? { prompt } : {}) }]
  }

  if (role === 'assistant') {
    const out: AgentEvent[] = []
    let hasToolCall = false
    let assistantText = ''
    if (typeof message.content === 'string') {
      if (message.content) {
        assistantText = message.content
        out.push({ ...base, type: 'text.delta', delta: message.content, text: message.content, contentIndex: 0, final: true })
      }
    } else if (Array.isArray(message.content)) {
      for (let i = 0; i < message.content.length; i++) {
        const block = asRecord(message.content[i])
        if (!block) continue
        const blockType = asString(block.type)
        if (blockType === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > 0) {
          out.push({ ...base, type: 'thinking.delta', delta: block.thinking, thinking: block.thinking, contentIndex: i, final: true })
        } else if (blockType === 'text' && typeof block.text === 'string' && block.text.length > 0) {
          assistantText += block.text
          out.push({ ...base, type: 'text.delta', delta: block.text, text: block.text, contentIndex: i, final: true })
        } else if (blockType === 'toolCall' || blockType === 'tool_use') {
          hasToolCall = true
          const toolCallId = asString(block.id) || `legacy-tool-${ts}-${i}`
          const toolName = asString(block.name)
          const args = asRecord(block.arguments ?? block.input)
          out.push({ ...base, type: 'tool.started', toolCallId, toolName, ...(args ? { args } : {}) })
        }
      }
    }
    const stopReason = asString(message.stopReason)
    const errorMessage = asString(message.errorMessage)
    const usage = extractUsage(message.usage)
    if (!hasToolCall && (stopReason || errorMessage || assistantText.trim())) {
      out.push({
        ...base,
        type: 'turn.finished',
        ...(assistantText.trim() ? { finalText: assistantText.trim() } : {}),
        ...(stopReason ? { stopReason } : {}),
        ...(errorMessage ? { error: errorMessage } : {}),
        ...(usage ? { usage } : {}),
      })
    }
    return out
  }

  if (role === 'toolResult') {
    const toolCallId = asString(message.toolCallId)
    if (!toolCallId) return []
    const toolName = asString(message.toolName)
    const output = extractToolOutputText(message)
    const content = extractContentBlocks(message.content)
    const details = asRecord(message.details)
    return [{
      ...base,
      type: 'tool.finished',
      toolCallId,
      ...(toolName ? { toolName } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(typeof message.isError === 'boolean' ? { isError: message.isError } : {}),
      ...(content ? { content } : {}),
      ...(details ? { details } : {}),
    }]
  }

  return []
}

function hasLegacyFallbackOptions(
  options: Pick<ReadCanonicalEventsOptions, 'legacyPiDir' | 'legacyPiFiles' | 'sessionRootDir' | 'resultFiles'>,
): boolean {
  return Boolean(options.legacyPiDir || options.legacyPiFiles?.length || options.sessionRootDir || options.resultFiles?.length)
}

async function resolveLegacyFiles(
  options: Pick<ReadCanonicalEventsOptions, 'legacyPiDir' | 'legacyPiFiles' | 'sessionRootDir' | 'resultFiles' | 'legacySessionId'>,
): Promise<string[]> {
  const ordered: string[] = []
  const seen = new Set<string>()
  const add = (candidate: string, filterBySession = false) => {
    if (!candidate || candidate.endsWith('.pre-repair.jsonl') || seen.has(candidate)) return
    if (filterBySession && options.legacySessionId && !basename(candidate).endsWith(`_${options.legacySessionId}.jsonl`)) return
    seen.add(candidate)
    ordered.push(candidate)
  }
  if (options.legacyPiFiles) {
    for (const filePath of options.legacyPiFiles) {
      if (await sessionFileExists(filePath)) add(filePath)
    }
  }
  if (options.resultFiles) {
    for (const resultFile of options.resultFiles) {
      const raw = await ifSessionFile(() => readFile(resultFile, 'utf8'))
      if (!raw) continue
      let parsed: RawRecord | undefined
      try { parsed = asRecord(JSON.parse(raw)) } catch { continue }
      if (!parsed) continue
      const attempts = Array.isArray(parsed.attempts) ? parsed.attempts : []
      for (const item of attempts) {
        const filePath = asRecord(item)?.pi_session_file
        if (typeof filePath === 'string' && await sessionFileExists(filePath)) add(filePath)
      }
      if (typeof parsed.pi_session_file === 'string' && await sessionFileExists(parsed.pi_session_file)) {
        add(parsed.pi_session_file)
      }
    }
  }
  if (options.legacyPiDir) {
    for (const filePath of await listLegacySessionFiles(options.legacyPiDir)) {
      add(filePath, true)
    }
  }
  if (options.sessionRootDir) {
    for (const filePath of await listLegacySessionFiles(join(options.sessionRootDir, 'pi'))) {
      add(filePath, true)
    }
    for (const filePath of await listLegacySessionFiles(options.sessionRootDir)) {
      add(filePath, true)
    }
  }
  return ordered
}

async function readLegacyPiEvents(
  options: Pick<ReadCanonicalEventsOptions, 'legacyPiDir' | 'legacyPiFiles' | 'sessionRootDir' | 'resultFiles' | 'legacySessionId'>,
): Promise<{ files: string[]; events: AgentEvent[]; assistantTurns: number }> {
  const files = await resolveLegacyFiles(options)
  const events: AgentEvent[] = []
  let assistantTurns = 0
  for (const filePath of files) {
    let runId = basename(filePath, '.jsonl')
    for await (const { data } of (async function* () {
      const handle = await ifSessionFile(() => open(filePath, 'r'))
      if (!handle) return
      try { yield* sessionFileLines(handle, 0, (await handle.stat()).size) }
      finally { await handle.close() }
    })()) {
      const entry = parseLegacyJsonLine(data.toString('utf8'))
      if (!entry) continue
      if (entry.type === 'session' && typeof entry.id === 'string' && entry.id) {
        runId = entry.id
        continue
      }
      if (entry.type === 'message' && asString(asRecord(entry.message)?.role) === 'assistant') {
        assistantTurns++
      }
      events.push(...legacyEntryToAgentEvents(entry, runId))
    }
  }
  return { files, events, assistantTurns }
}

function paginateLegacyEvents(
  allEvents: readonly AgentEvent[],
  cursor: number | undefined,
  limit: number,
  direction: 'forward' | 'backward',
): CanonicalEventPage {
  const total = allEvents.length
  if (direction === 'backward') {
    const end = Math.max(0, Math.min(cursor ?? total, total))
    const start = Math.max(0, end - limit)
    const slice = allEvents.slice(start, end)
    const offsets = slice.map((_, idx) => start + idx)
    const hasMore = start > 0
    return {
      events: slice,
      offsets,
      startCursor: start,
      nextCursor: end,
      atStart: !hasMore,
      hasMore,
      source: 'legacy-fallback',
    }
  }
  const start = Math.max(0, Math.min(cursor ?? 0, total))
  const end = Math.min(total, start + limit)
  const slice = allEvents.slice(start, end)
  const offsets = slice.map((_, idx) => start + idx)
  const hasMore = end < total
  return {
    events: slice,
    offsets,
    startCursor: slice.length > 0 ? offsets[0]! : start,
    nextCursor: end,
    atStart: start === 0,
    hasMore,
    source: 'legacy-fallback',
  }
}

/* -------------------------------------------------------------------------- */
/* Public read, replay, tool-call counting, and final-text extraction APIs.   */
/* -------------------------------------------------------------------------- */

/**
 * Paginated forward or backward replay over canonical `events.jsonl` files,
 * with restricted internal read-only fallback to `legacyPiDir/*.jsonl` when
 * no canonical event log exists.
 */
export async function readCanonicalEvents(options: ReadCanonicalEventsOptions): Promise<CanonicalEventPage> {
  const limit = Math.max(1, Math.floor(options.limit ?? 100))
  const direction = options.direction ?? 'forward'
  const canonical = await existingPaths(normalizedPaths(options))

  if (canonical.length > 0) {
    if (direction === 'backward') {
      return readCanonicalBackward(canonical, options.cursor, limit, options.livePath)
    }
    return readCanonicalForward(canonical, Math.max(0, options.cursor ?? 0), limit, options.livePath)
  }

  if (hasLegacyFallbackOptions(options)) {
    const legacy = await readLegacyPiEvents(options)
    if (legacy.files.length > 0) {
      return paginateLegacyEvents(legacy.events, options.cursor, limit, direction)
    }
  }

  return {
    events: [],
    offsets: [],
    startCursor: options.cursor ?? 0,
    nextCursor: options.cursor ?? 0,
    atStart: true,
    hasMore: false,
    source: 'canonical',
  }
}

/** Extract the final assistant reply text from a sequence of canonical `AgentEvent`s (excluding thinking and tool outputs). */
export function extractFinalTextFromEvents(events: Iterable<AgentEvent>): string {
  let activeBlocks = new Map<number, string>()
  let lastNonEmptyText = ''
  let explicitFinalText = ''
  let sawTextAfterExplicit = false

  const flushActive = () => {
    if (activeBlocks.size === 0) return
    const combined = [...activeBlocks.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, value]) => value)
      .join('')
    if (combined.trim()) lastNonEmptyText = combined
    activeBlocks = new Map()
  }

  for (const event of events) {
    switch (event.type) {
      case 'turn.started':
        flushActive()
        break
      case 'text.delta': {
        const index = event.contentIndex ?? 0
        if (event.final && typeof event.text === 'string') {
          activeBlocks.set(index, event.text)
        } else {
          activeBlocks.set(index, (activeBlocks.get(index) ?? '') + event.delta)
        }
        sawTextAfterExplicit = true
        break
      }
      case 'tool.started':
        // Post-tool text starts a fresh assistant segment so pre-tool narration does not bleed into the final answer.
        flushActive()
        break
      case 'turn.finished':
        flushActive()
        if (typeof event.finalText === 'string' && event.finalText.trim()) {
          explicitFinalText = event.finalText
          lastNonEmptyText = event.finalText
          sawTextAfterExplicit = false
        }
        break
      case 'run.ended':
        flushActive()
        if (typeof event.finalText === 'string' && event.finalText.trim()) {
          explicitFinalText = event.finalText
          lastNonEmptyText = event.finalText
          sawTextAfterExplicit = false
        }
        break
      default:
        break
    }
  }

  flushActive()
  if (!sawTextAfterExplicit && explicitFinalText.trim()) return explicitFinalText.trim()
  return lastNonEmptyText.trim()
}

/** Count `tool.started` events in an in-memory sequence of canonical `AgentEvent`s. */
export function countToolCallsFromEvents(events: Iterable<AgentEvent>): number {
  let count = 0
  for (const event of events) {
    if (event.type === 'tool.started') count++
  }
  return count
}

/** Compute startedAt, endedAt, and elapsedMs from canonical `AgentEvent` timestamps. */
export function elapsedBoundsFromEvents(events: Iterable<AgentEvent>): {
  readonly startedAt?: number
  readonly endedAt?: number
  readonly elapsedMs?: number
} {
  let startedAt: number | undefined
  let endedAt: number | undefined
  for (const event of events) {
    if (typeof event.ts !== 'number' || !Number.isFinite(event.ts) || event.ts <= 0) continue
    if (startedAt === undefined || event.ts < startedAt) startedAt = event.ts
    if (endedAt === undefined || event.ts > endedAt) endedAt = event.ts
  }
  if (startedAt === undefined || endedAt === undefined) return {}
  return { startedAt, endedAt, elapsedMs: Math.max(0, endedAt - startedAt) }
}

/**
 * Compute a metadata fingerprint (`path@size:mtimeMs`) for the active canonical
 * event logs (or private legacy fallback files) so upper-layer summary caches
 * can avoid re-scanning unchanged files without directly inspecting `piDir`.
 */
export async function canonicalLogFingerprint(
  options: Pick<ReadCanonicalEventsOptions, 'path' | 'paths' | 'legacyPiDir' | 'legacyPiFiles' | 'sessionRootDir' | 'resultFiles'>,
): Promise<string | undefined> {
  const canonical = await existingPaths(normalizedPaths(options))
  const targets = canonical.length > 0
    ? { kind: 'canonical' as const, files: canonical }
    : hasLegacyFallbackOptions(options)
      ? { kind: 'legacy' as const, files: await resolveLegacyFiles(options) }
      : { kind: 'canonical' as const, files: [] }
  if (targets.files.length === 0) return undefined
  const parts: string[] = []
  for (const filePath of targets.files) {
    const info = await ifSessionFile(() => stat(filePath))
    if (!info) continue
    parts.push(`${filePath}@${info.size}:${info.mtimeMs}`)
  }
  return parts.length > 0 ? `${targets.kind}|${parts.join('|')}` : undefined
}

/**
 * Compute full session metrics (event count, tool call count, final assistant
 * text, and timestamp bounds/elapsed duration) from canonical `events.jsonl`
 * files or private read-only legacy fallback.
 */
export async function readCanonicalSessionStats(
  options: Pick<ReadCanonicalEventsOptions, 'path' | 'paths' | 'legacyPiDir' | 'legacyPiFiles' | 'sessionRootDir' | 'resultFiles' | 'livePath'>,
): Promise<CanonicalSessionStats> {
  const canonical = await existingPaths(normalizedPaths(options))
  if (canonical.length > 0) {
    const events: AgentEvent[] = []
    for await (const { line } of forwardLines(canonical, 0, options.livePath)) {
      const event = parseCanonicalLine(line)
      if (event) events.push(event)
    }
    const bounds = elapsedBoundsFromEvents(events)
    const plan = summarizePlanSteps(extractLatestPlanSteps(events as unknown as Record<string, unknown>[]))
    return {
      source: 'canonical',
      eventCount: events.length,
      toolCalls: countToolCallsFromEvents(events),
      finalText: extractFinalTextFromEvents(events),
      ...bounds,
      ...(plan ? { plan } : {}),
    }
  }

  if (hasLegacyFallbackOptions(options)) {
    const legacy = await readLegacyPiEvents(options)
    if (legacy.files.length > 0) {
      const bounds = elapsedBoundsFromEvents(legacy.events)
      const plan = summarizePlanSteps(extractLatestPlanSteps(legacy.events as unknown as Record<string, unknown>[]))
      return {
        source: 'legacy-fallback',
        eventCount: legacy.events.length,
        toolCalls: countToolCallsFromEvents(legacy.events),
        finalText: extractFinalTextFromEvents(legacy.events),
        ...bounds,
        ...(plan ? { plan } : {}),
      }
    }
  }

  return { source: 'empty', eventCount: 0, toolCalls: 0, finalText: '' }
}

/**
 * Return the first canonical event timestamp strictly greater than `sinceMs`
 * (or the first positive timestamp when `sinceMs` is omitted).
 */
export async function firstCanonicalEventTimestampAfter(
  options: Pick<ReadCanonicalEventsOptions, 'path' | 'paths' | 'legacyPiDir' | 'legacyPiFiles' | 'sessionRootDir' | 'resultFiles' | 'livePath'>,
  sinceMs?: number,
): Promise<number | undefined> {
  const canonical = await existingPaths(normalizedPaths(options))
  if (canonical.length > 0) {
    for await (const { line } of forwardLines(canonical, 0, options.livePath)) {
      const event = parseCanonicalLine(line)
      if (event && event.ts > 0 && (sinceMs === undefined || event.ts > sinceMs)) return event.ts
    }
    return undefined
  }
  if (hasLegacyFallbackOptions(options)) {
    const legacy = await readLegacyPiEvents(options)
    for (const event of legacy.events) {
      if (event.ts > 0 && (sinceMs === undefined || event.ts > sinceMs)) return event.ts
    }
  }
  return undefined
}

/**
 * Summarize canonical `events.jsonl` files (or internal read-only `legacyPiDir`
 * fallback when no canonical log exists): total valid events, tool call count,
 * and final assistant text.
 */
export async function summarizeCanonicalLog(
  options: Pick<ReadCanonicalEventsOptions, 'path' | 'paths' | 'legacyPiDir' | 'legacyPiFiles' | 'sessionRootDir' | 'resultFiles' | 'livePath'>,
): Promise<CanonicalLogSummary> {
  const stats = await readCanonicalSessionStats(options)
  return {
    source: stats.source,
    eventCount: stats.eventCount,
    toolCalls: stats.toolCalls,
    finalText: stats.finalText,
  }
}

/**
 * Count tool calls from canonical `events.jsonl` (or internal `legacyPiDir`
 * read-only fallback). Returns `undefined` when no readable log file exists.
 */
export async function countCanonicalToolCalls(
  options: Pick<ReadCanonicalEventsOptions, 'path' | 'paths' | 'legacyPiDir' | 'legacyPiFiles' | 'sessionRootDir' | 'resultFiles' | 'livePath'>,
): Promise<number | undefined> {
  const summary = await summarizeCanonicalLog(options)
  return summary.source === 'empty' ? undefined : summary.toolCalls
}

/**
 * Extract the final assistant reply text from canonical `events.jsonl` (or
 * internal `legacyPiDir` read-only fallback).
 */
export async function readCanonicalFinalText(
  options: Pick<ReadCanonicalEventsOptions, 'path' | 'paths' | 'legacyPiDir' | 'legacyPiFiles' | 'sessionRootDir' | 'resultFiles' | 'livePath'>,
): Promise<string> {
  const summary = await summarizeCanonicalLog(options)
  return summary.finalText
}

/**
 * Compute per-tool call counts, turn count, final assistant text, and
 * timestamp span from canonical `events.jsonl` logs (or private legacy fallback).
 */
export async function readCanonicalRunFacts(
  options: Pick<ReadCanonicalEventsOptions, 'path' | 'paths' | 'legacyPiDir' | 'legacyPiFiles' | 'sessionRootDir' | 'resultFiles' | 'legacySessionId' | 'livePath'>,
): Promise<{
  readonly source: 'canonical' | 'legacy-fallback' | 'empty'
  readonly turns: number
  readonly toolCalls: Record<string, number>
  readonly answer: string | null
  readonly timestamps: readonly number[]
}> {
  const canonical = await existingPaths(normalizedPaths(options))
  let source: 'canonical' | 'legacy-fallback' | 'empty' = 'empty'
  let events: AgentEvent[] = []
  let legacyAssistantTurns = 0
  if (canonical.length > 0) {
    source = 'canonical'
    for await (const { line } of forwardLines(canonical, 0, options.livePath)) {
      const event = parseCanonicalLine(line)
      if (event) events.push(event)
    }
  } else if (hasLegacyFallbackOptions(options)) {
    const legacy = await readLegacyPiEvents(options)
    if (legacy.files.length > 0) {
      source = 'legacy-fallback'
      events = legacy.events
      legacyAssistantTurns = legacy.assistantTurns
    }
  }
  if (source === 'empty') {
    return { source, turns: 0, toolCalls: {}, answer: null, timestamps: [] }
  }
  let turns = 0
  const toolCalls = new Map<string, number>()
  const timestamps: number[] = []
  for (const event of events) {
    if (typeof event.ts === 'number' && Number.isFinite(event.ts) && event.ts > 0) {
      timestamps.push(event.ts)
    }
    if (event.type === 'turn.finished') turns++
    if (event.type === 'tool.started') {
      const name = event.toolName || 'unknown'
      toolCalls.set(name, (toolCalls.get(name) ?? 0) + 1)
    }
  }
  if (source === 'legacy-fallback' && legacyAssistantTurns > turns) {
    turns = legacyAssistantTurns
  }
  if (turns === 0 && events.some(event => event.type === 'turn.started' || event.type === 'text.delta')) {
    turns = Math.max(1, events.filter(event => event.type === 'turn.started').length)
  }
  const finalText = extractFinalTextFromEvents(events)
  return {
    source,
    turns,
    toolCalls: Object.fromEntries(toolCalls),
    answer: finalText || null,
    timestamps,
  }
}

/* -------------------------------------------------------------------------- */
/* Restricted read-only fallback for historical legacy `events.jsonl`.        */
/* Only used when existing `events.jsonl` files contain zero canonical        */
/* `AgentEvent` records. Never touches `piDir` and never exports a Pi parser. */
/* -------------------------------------------------------------------------- */

export interface LegacyEventRecordPage {
  readonly records: readonly Record<string, unknown>[]
  readonly offsets: readonly number[]
  readonly startCursor: number
  readonly nextCursor: number
  readonly atStart: boolean
  readonly hasMore: boolean
}

function parseLegacyObjectLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim()
  if (!trimmed) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(trimmed) } catch { return undefined }
  return asRecord(parsed)
}

/**
 * Returns true if any existing file in `paths` contains at least one valid
 * canonical `AgentEvent` line.
 */
export async function hasCanonicalEvents(
  options: Pick<ReadCanonicalEventsOptions, 'path' | 'paths' | 'livePath'>,
): Promise<boolean> {
  const canonical = await existingPaths(normalizedPaths(options))
  if (canonical.length === 0) return false
  for await (const { line } of forwardLines(canonical, 0, options.livePath)) {
    if (parseCanonicalLine(line)) return true
  }
  return false
}

/**
 * Paginated read-only replay over historical legacy `events.jsonl` files
 * whose lines predate the canonical `AgentEvent` envelope.
 */
export async function readLegacyEventLogPage(
  options: Pick<ReadCanonicalEventsOptions, 'path' | 'paths' | 'cursor' | 'limit' | 'direction' | 'livePath'>,
): Promise<LegacyEventRecordPage> {
  const limit = Math.max(1, Math.floor(options.limit ?? 100))
  const direction = options.direction ?? 'forward'
  const paths = await existingPaths(normalizedPaths(options))
  if (paths.length === 0) {
    const pos = options.cursor ?? 0
    return { records: [], offsets: [], startCursor: pos, nextCursor: pos, atStart: true, hasMore: false }
  }

  if (direction === 'forward') {
    const cursor = Math.max(0, options.cursor ?? 0)
    const records: Record<string, unknown>[] = []
    const offsets: number[] = []
    let nextCursor = cursor
    let lastAcceptedEnd = cursor
    let hasMore = false
    for await (const { line, offset, end } of forwardLines(paths, cursor, options.livePath)) {
      const rec = parseLegacyObjectLine(line)
      if (!rec) {
        if (records.length < limit) nextCursor = end
        continue
      }
      if (records.length < limit) {
        records.push(rec)
        offsets.push(offset)
        lastAcceptedEnd = end
        nextCursor = end
      } else {
        hasMore = true
        nextCursor = lastAcceptedEnd
        break
      }
    }
    const startCursor = records.length > 0 ? offsets[0]! : cursor
    return { records, offsets, startCursor, nextCursor, atStart: cursor === 0, hasMore }
  }

  const files: { path: string; size: number; base: number }[] = []
  let total = 0
  for (const filePath of paths) {
    const size = (await ifSessionFile(() => stat(filePath)))?.size ?? 0
    files.push({ path: filePath, size, base: total })
    total += size
  }
  const last = files.at(-1)
  const complete = last && last.path === options.livePath && last.size > 0
    ? last.base + await completeFileLength(last.path, last.size)
    : total
  let right = Math.min(options.cursor ?? complete, complete)

  const reversedRecords: Record<string, unknown>[] = []
  const reversedOffsets: number[] = []
  let hasMore = false

  for (let i = files.length - 1; i >= 0; i--) {
    const { path: filePath, base, size } = files[i]!
    const boundary = Math.min(size, right - base)
    if (boundary <= 0) continue
    for await (const line of backwardLines(filePath, boundary)) {
      const offset = base + line.offset
      if (!line.terminated && (filePath === options.livePath || boundary < size)) {
        right = offset
        continue
      }
      const rec = parseLegacyObjectLine(line.data.toString('utf8'))
      if (!rec) continue
      if (reversedRecords.length < limit) {
        reversedRecords.push(rec)
        reversedOffsets.push(offset)
      } else {
        hasMore = true
        break
      }
    }
    if (hasMore) break
  }

  reversedRecords.reverse()
  reversedOffsets.reverse()
  const atStart = !hasMore
  const startCursor = hasMore && reversedOffsets.length > 0 ? reversedOffsets[0]! : 0
  return {
    records: reversedRecords,
    offsets: reversedOffsets,
    startCursor,
    nextCursor: right,
    atStart,
    hasMore,
  }
}
