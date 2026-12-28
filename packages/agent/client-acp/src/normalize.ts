/**
 * Normalizes ACP `session/update` notifications into the record stream the
 * daemon already persists and projects: the `message_*`, `text_delta`,
 * `thinking_delta`, `tool_execution_*`, `turn_*` and `agent_*` records that
 * `LiveTurns` and `TranscriptProjection` consume for pi runs.
 *
 * Mapping (spec §3.4):
 * - `agent_message_chunk`  → `message_update` { `text_delta` }  → `message_end` (assistant `text`)
 * - `agent_thought_chunk`  → `message_update` { `thinking_delta` } → `message_end` (assistant `thinking`)
 * - `tool_call`            → `message_end` (assistant `toolCall` block) + `tool_execution_start`
 * - `tool_call_update`     → `tool_execution_update` / `tool_execution_end` + `message_end` (`toolResult`)
 *
 * The normalizer is a pure state machine: feed it updates, read records.
 */

/** `write_file`, `write-file`, `WriteFile` and `writefile` all compare equal. */
export function canonicalToolName(name: string | null | undefined): string {
  return (name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
}

type Record_ = Record<string, unknown>

export interface ContentChunk {
  readonly type: 'text'
  readonly text: string
}

export interface ToolCallContentLike {
  readonly type?: string
  readonly text?: string
  readonly path?: string
  readonly oldText?: string | null
  readonly newText?: string
  readonly content?: { readonly type?: string; readonly text?: string; readonly data?: string; readonly mimeType?: string }
}

export interface ToolCallLocationLike {
  readonly path?: string
  readonly line?: number | null
}

export interface ToolCallLike {
  readonly toolCallId?: string
  readonly title?: string | null
  readonly name?: string | null
  readonly kind?: string | null
  readonly status?: string | null
  readonly content?: readonly ToolCallContentLike[] | null
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly locations?: readonly ToolCallLocationLike[] | null
}

export interface PlanEntryLike {
  readonly content?: string | null
  readonly title?: string | null
  readonly step?: string | null
  readonly status?: string | null
  readonly priority?: string | null
}

export interface SessionUpdateLike {
  readonly sessionUpdate: string
  /** `ContentChunk` for message chunks; `ToolCallContent[]` for tool calls. */
  readonly content?: unknown
  /** Plan entries for ACP `plan` updates. */
  readonly entries?: readonly PlanEntryLike[] | null
  readonly toolCallId?: string
  readonly title?: string | null
  readonly name?: string | null
  readonly kind?: string | null
  readonly status?: string | null
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly locations?: readonly ToolCallLocationLike[] | null
}

/** Emits records for the run's `events.jsonl` and live tail. */
export interface RecordSink {
  (record: Readonly<Record_>): void
}

export interface NormalizerOptions {
  readonly now?: () => number
}

const READ_TOOL_NAMES = new Set([
  'read', 'read_file', 'readfile', 'read_text_file', 'fs_read_text_file', 'filesystem_read',
  'view', 'view_file', 'view_file_outline', 'view_code_item', 'cat', 'open_file', 'get_file', 'read_notebook',
])
const WRITE_TOOL_NAMES = new Set([
  'write', 'write_file', 'writefile', 'write_text_file', 'write_to_file', 'fs_write', 'fs_write_text_file',
  'filesystem_write', 'create_file', 'create', 'save_file',
])
const EDIT_TOOL_NAMES = new Set([
  'edit', 'edit_file', 'editfile', 'multiedit', 'multi_edit', 'replace_file_content', 'multi_replace_file_content',
  'str_replace', 'str_replace_editor', 'str_replace_based_edit_tool', 'apply_patch', 'applypatch', 'apply_diff',
  'applydiff', 'patch', 'patch_file', 'insert_edit_into_file', 'inserteditintofile', 'notebookedit', 'notebook_edit',
  'filesystem_edit',
])
const BASH_TOOL_NAMES = new Set([
  'bash', 'shell', 'sh', 'exec', 'execute', 'run', 'run_command', 'runcommand', 'run_shell_command', 'shell_command',
  'shellcommand', 'command', 'cmd', 'powershell', 'terminal', 'bash_tool', 'execute_command', 'executecommand',
  'local_shell', 'localshell', 'run_in_terminal',
])
const GREP_TOOL_NAMES = new Set([
  'grep', 'grep_search', 'grep_files', 'ripgrep', 'rg', 'search', 'search_files', 'codebase_search', 'codesearch',
  'text_search', 'content_search', 'search_content', 'search_web', 'web_search', 'websearch',
])
const FIND_TOOL_NAMES = new Set([
  'find', 'find_by_name', 'glob', 'glob_files', 'file_search', 'filesearch', 'find_files',
])
const LS_TOOL_NAMES = new Set([
  'ls', 'list', 'list_dir', 'listdir', 'list_files', 'listfiles', 'list_directory', 'lsdir', 'directory_tree',
])

const PATH_KEYS = [
  'path', 'file_path', 'filePath', 'FilePath', 'Path', 'AbsolutePath', 'TargetFile', 'target_file', 'TargetPath', 'target_path',
  'filename', 'file', 'DirectoryPath', 'directory_path', 'SearchPath', 'search_path', 'SearchDirectory', 'search_directory', 'dir', 'directory',
] as const
const COMMAND_KEYS = ['command', 'CommandLine', 'commandLine', 'cmd', 'Command', 'script', 'commands'] as const
const SUMMARY_KEYS = ['summary', 'toolSummary', 'description', 'Description'] as const
const PATTERN_KEYS = ['pattern', 'Pattern', 'query', 'Query', 'regex', 'search_term', 'glob', 'text', 'keyword', 'name'] as const
const CONTENT_KEYS = ['content', 'Content', 'CodeContent', 'text', 'file_text', 'data'] as const
const OLD_TEXT_KEYS = ['oldText', 'old_string', 'Target', 'TargetContent', 'old_str', 'old', 'search', 'original'] as const
const NEW_TEXT_KEYS = ['newText', 'new_string', 'Replacement', 'ReplacementContent', 'new_str', 'new', 'replace', 'modified'] as const
const EDIT_LIST_KEYS = ['edits', 'Edits', 'ReplacementChunks'] as const

function asRecord(value: unknown): Record_ | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record_ : undefined
}

function pickString(obj: Record_ | undefined, keys: readonly string[]): string | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return undefined
}

function pickRawString(obj: Record_ | undefined, keys: readonly string[]): string | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'string') return value
  }
  return undefined
}

function pickNumber(obj: Record_ | undefined, keys: readonly string[]): number | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

function lookupToolAlias(name: string | null | undefined): string | undefined {
  const canonical = canonicalToolName(name)
  if (!canonical) return undefined
  if (canonical === 'evidence_view') return 'evidence_view'
  if (canonical === 'update_steps' || canonical === 'updatesteps') return 'update_steps'
  if (canonical === 'todowrite' || canonical === 'todo_write') return 'TodoWrite'
  if (canonical === 'update_plan' || canonical === 'updateplan') return 'update_plan'
  if (READ_TOOL_NAMES.has(canonical)) return 'read'
  if (WRITE_TOOL_NAMES.has(canonical)) return 'write'
  if (EDIT_TOOL_NAMES.has(canonical)) return 'edit'
  if (BASH_TOOL_NAMES.has(canonical)) return 'bash'
  if (GREP_TOOL_NAMES.has(canonical)) return 'grep'
  if (FIND_TOOL_NAMES.has(canonical)) return 'find'
  if (LS_TOOL_NAMES.has(canonical)) return 'ls'
  return undefined
}

function firstTitleWord(title: string | null | undefined): string {
  return (title ?? '').split(/[\s:：(（]/).find(word => /^[a-z_\-./]+$/i.test(word)) ?? ''
}

function diffBlocksOf(content: unknown): { path?: string; oldText?: string | null; newText: string }[] {
  if (!Array.isArray(content)) return []
  const diffs: { path?: string; oldText?: string | null; newText: string }[] = []
  for (const item of content) {
    const block = asRecord(item)
    if (block?.type === 'diff' && typeof block.newText === 'string') {
      diffs.push({
        path: typeof block.path === 'string' ? block.path : undefined,
        oldText: typeof block.oldText === 'string' ? block.oldText : block.oldText === null ? null : undefined,
        newText: block.newText,
      })
    }
  }
  return diffs
}

function hasEditFields(input: Record_ | undefined): boolean {
  if (!input) return false
  if (EDIT_LIST_KEYS.some(key => Array.isArray(input[key]))) return true
  if (typeof input.patch === 'string' || typeof input.diff === 'string') return true
  return OLD_TEXT_KEYS.some(key => typeof input[key] === 'string') && NEW_TEXT_KEYS.some(key => typeof input[key] === 'string')
}

function isWriteLikeEdit(call: ToolCallLike, input: Record_ | undefined): boolean {
  if (hasEditFields(input)) return false
  const diffs = diffBlocksOf(call.content)
  if (diffs.length > 0) return diffs.every(diff => diff.oldText == null)
  return CONTENT_KEYS.some(key => typeof input?.[key] === 'string')
}

/** Map an ACP tool call's client-specific name, kind, title and input onto the canonical Pi tool name the transcript UI understands. */
export function normalizeToolName(call: ToolCallLike): string {
  const fromName = lookupToolAlias(call.name)
  if (fromName) return fromName
  const input = asRecord(call.rawInput)
  switch (call.kind) {
    case 'execute': return 'bash'
    case 'read': return 'read'
    case 'edit': return isWriteLikeEdit(call, input) ? 'write' : 'edit'
    case 'search': {
      const titleWord = canonicalToolName(firstTitleWord(call.title))
      if (input && 'glob' in input || titleWord === 'find' || titleWord === 'glob') return 'find'
      return 'grep'
    }
    default: break
  }
  if (typeof call.name === 'string' && call.name.trim()) return call.name.trim()
  const fromTitle = lookupToolAlias(firstTitleWord(call.title))
  if (fromTitle) return fromTitle
  if (input) {
    if (COMMAND_KEYS.some(key => key in input)) return 'bash'
    if (hasEditFields(input)) return 'edit'
    if (CONTENT_KEYS.some(key => typeof input[key] === 'string') && PATH_KEYS.some(key => typeof input[key] === 'string')) return 'write'
  }
  return call.title ?? ''
}

function unwrapCommand(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() ? value : undefined
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) {
    if (value.length === 3 && /^(?:.*[/\\])?(?:ba|z|da|a)?sh$/i.test(value[0]!) && /^-[a-z]*c$/i.test(value[1]!)) {
      return value[2]!.trim() ? value[2] : undefined
    }
    const joined = value.join(' ').trim()
    return joined || undefined
  }
  return undefined
}

function pathFromTitle(title: string | null | undefined): string | undefined {
  const trimmed = (title ?? '').trim()
  if (!trimmed) return undefined
  const stripped = trimmed.replace(/^(?:read|view|open|edit|write|create|update|list|inspect|查看|编辑|新建|列出)\s+/i, '').trim()
  if (!stripped || /\s/.test(stripped)) return undefined
  if (stripped.includes('/') || stripped.includes('\\') || /\.[a-z0-9]{1,10}$/i.test(stripped)) return stripped
  return undefined
}

function normalizeEditList(value: unknown): { oldText: string; newText: string }[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const out: { oldText: string; newText: string }[] = []
  for (const item of value) {
    const fields = asRecord(item)
    const oldText = pickRawString(fields, OLD_TEXT_KEYS)
    const newText = pickRawString(fields, NEW_TEXT_KEYS)
    if (oldText === undefined || newText === undefined) return undefined
    out.push({ oldText, newText })
  }
  return out
}

/** Argument shape of an assistant `toolCall` block, kept compatible with the web transcript model. */
export function toolArguments(rawInput: unknown): Record_ {
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) return rawInput as Record_
  if (typeof rawInput === 'string') {
    const parsed = parseArguments(rawInput)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record_
  }
  return {}
}

/** Enrich raw ACP tool inputs with canonical Pi parameter names so summaries, line ranges and diffs render consistently. */
export function normalizeToolArguments(toolName: string, call: ToolCallLike): Record_ {
  const raw = toolArguments(call.rawInput)
  const out: Record_ = { ...raw }
  const diffs = diffBlocksOf(call.content)
  const location = call.locations?.find(item => typeof item?.path === 'string' && item.path.trim())
  const resolvedPath = pickString(raw, PATH_KEYS)
    ?? diffs.find(diff => diff.path?.trim())?.path
    ?? location?.path
    ?? (toolName === 'read' || toolName === 'edit' || toolName === 'write' || toolName === 'ls' ? pathFromTitle(call.title) : undefined)

  if (toolName === 'read') {
    if (out.path === undefined && resolvedPath) out.path = resolvedPath
    const viewRange = Array.isArray(raw.view_range) ? raw.view_range : undefined
    const rangeStart = viewRange && typeof viewRange[0] === 'number' && Number.isFinite(viewRange[0]) ? viewRange[0] : undefined
    const rangeEnd = viewRange && typeof viewRange[1] === 'number' && Number.isFinite(viewRange[1]) ? viewRange[1] : undefined
    let offset = pickNumber(raw, ['offset', 'StartLine', 'startLine', 'start_line', 'line_start', 'line']) ?? rangeStart
      ?? (typeof location?.line === 'number' && Number.isFinite(location.line) && location.line > 0 ? location.line : undefined)
    let limit = pickNumber(raw, ['limit', 'Limit', 'max_lines', 'num_lines'])
    if (limit === undefined) {
      const endLine = pickNumber(raw, ['EndLine', 'endLine', 'end_line', 'line_end']) ?? rangeEnd
      if (endLine !== undefined && endLine > 0) {
        const start = offset !== undefined && offset > 0 ? offset : 1
        if (endLine >= start) {
          offset = start
          limit = endLine - start + 1
        }
      }
    }
    if (out.offset === undefined && offset !== undefined && offset > 0) out.offset = offset
    if (out.limit === undefined && limit !== undefined && limit > 0) out.limit = limit
  } else if (toolName === 'write') {
    if (out.path === undefined && resolvedPath) out.path = resolvedPath
    if (out.content === undefined) {
      const text = pickRawString(raw, CONTENT_KEYS)
        ?? (diffs.length === 1 && diffs[0]!.oldText == null ? diffs[0]!.newText : undefined)
      if (text !== undefined) out.content = text
    }
  } else if (toolName === 'edit') {
    if (out.path === undefined && resolvedPath) out.path = resolvedPath
    if (out.oldText === undefined && out.newText === undefined && !Array.isArray(out.edits)) {
      let edits: { oldText: string; newText: string }[] | undefined
      for (const key of EDIT_LIST_KEYS) {
        edits = normalizeEditList(raw[key])
        if (edits) break
      }
      if (edits) {
        out.edits = edits
      } else {
        const oldText = pickRawString(raw, OLD_TEXT_KEYS)
        const newText = pickRawString(raw, NEW_TEXT_KEYS)
        if (oldText !== undefined && newText !== undefined) {
          out.oldText = oldText
          out.newText = newText
        } else if (diffs.length === 1) {
          out.oldText = diffs[0]!.oldText ?? ''
          out.newText = diffs[0]!.newText
        } else if (diffs.length > 1) {
          out.edits = diffs.map(diff => ({ oldText: diff.oldText ?? '', newText: diff.newText }))
        }
      }
    } else if (Array.isArray(out.edits)) {
      const normalized = normalizeEditList(out.edits)
      if (normalized) out.edits = normalized
    }
    if (out.patch === undefined && typeof raw.diff === 'string' && raw.diff.trim()) out.patch = raw.diff
  } else if (toolName === 'bash') {
    if (out.command === undefined) {
      for (const key of COMMAND_KEYS) {
        const command = unwrapCommand(raw[key])
        if (command !== undefined) { out.command = command; break }
      }
    } else if (Array.isArray(out.command)) {
      const command = unwrapCommand(out.command)
      if (command !== undefined) out.command = command
    }
    if (out.summary === undefined) {
      const summary = pickString(raw, SUMMARY_KEYS)
      if (summary && canonicalToolName(summary) !== canonicalToolName(call.name)) {
        out.summary = summary
      } else if (out.command === undefined) {
        const title = call.title?.trim()
        if (title && canonicalToolName(title) !== canonicalToolName(call.name) && canonicalToolName(title) !== toolName) {
          out.summary = title
        }
      }
    }
  } else if (toolName === 'grep' || toolName === 'find') {
    if (out.pattern === undefined) {
      const pattern = pickString(raw, PATTERN_KEYS)
      if (pattern) out.pattern = pattern
    }
    if (out.path === undefined && resolvedPath) out.path = resolvedPath
  } else if (toolName === 'ls') {
    if (out.path === undefined && resolvedPath) out.path = resolvedPath
  }

  return out
}

/** Text of a tool call's output: ACP content blocks (`{ type: 'content', content: { type: 'text' } }`) flattened, else `rawOutput`. */
export function toolOutputText(content: unknown, rawOutput: unknown): string {
  if (Array.isArray(content)) {
    const text = content.map(block => toolContentText(block)).join('')
    if (text) return text
    if (content.every(block => asRecord(block)?.type !== 'diff')) return ''
  }
  if (typeof rawOutput === 'string') return rawOutput
  if (rawOutput && typeof rawOutput === 'object') return JSON.stringify(rawOutput)
  return ''
}

function toolContentBlocks(content: unknown, fallbackText: string): Record_[] {
  const out: Record_[] = []
  if (Array.isArray(content)) {
    for (const item of content) {
      const block = asRecord(item)
      const inner = asRecord(block?.content)
      if (inner?.type === 'image' && typeof inner.data === 'string' && typeof inner.mimeType === 'string') {
        out.push({ type: 'image', data: inner.data, mimeType: inner.mimeType })
      }
    }
  }
  if (fallbackText) out.unshift({ type: 'text', text: fallbackText })
  return out
}

function toolContentText(block: unknown): string {
  if (!block || typeof block !== 'object') return ''
  const data = block as { type?: string; text?: unknown; content?: unknown }
  if (typeof data.text === 'string') return data.text
  const inner = data.content
  return inner && typeof inner === 'object' && typeof (inner as { text?: unknown }).text === 'string' ? (inner as { text: string }).text : ''
}

function parseArguments(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return {}
  try { return JSON.parse(trimmed) } catch { return trimmed }
}

/** Merge a `tool_call_update` into the tool call it updates, per the ACP field semantics. */
export function mergeToolCall(previous: ToolCallLike | undefined, update: SessionUpdateLike): ToolCallLike {
  const base = previous ?? { toolCallId: update.toolCallId }
  // Cleared (`null`) fields are dropped from the merged call rather than carried as `undefined`.
  const keep = <T>(value: T | null | undefined, fallback: T | null | undefined): T | undefined =>
    value === null ? undefined : value !== undefined ? value : fallback ?? undefined
  const merged: { -readonly [K in keyof ToolCallLike]: ToolCallLike[K] } = {
    toolCallId: update.toolCallId ?? base.toolCallId,
    title: update.title ?? base.title ?? '',
    name: keep(update.name, base.name),
    kind: keep(update.kind, base.kind),
    status: keep(update.status, base.status),
    content: update.content === null ? undefined : Array.isArray(update.content) ? update.content as readonly ToolCallContentLike[] : base.content ?? undefined,
    rawInput: update.rawInput !== undefined ? update.rawInput : base.rawInput,
    rawOutput: update.rawOutput !== undefined ? update.rawOutput : base.rawOutput,
    locations: update.locations === null ? undefined : update.locations ?? base.locations ?? undefined,
  }
  for (const key of ['kind', 'name', 'status', 'locations', 'content'] as const) if (merged[key] === undefined) delete merged[key]
  return merged
}

const FAILED_STATUSES = new Set(['failed'])

/**
 * Stateful mapper from one ACP session's updates to pi-style records.
 *
 * Text, thought and toolCall blocks accumulate into one assistant message
 * per model step (just like pi), flushing when a tool reaches a terminal
 * status, when new text or thought arrives after tool calls, or when the turn
 * ends.
 */
export class SessionUpdateNormalizer {
  private readonly sink: RecordSink
  private readonly now: () => number
  private toolCalls = 0
  private turnOpen = false

  /** Assistant message under construction: `{ role, content: [...] }`. */
  private current?: { role: 'assistant'; content: Record_[]; timestamp: number }
  /** Index of the current text / thinking block inside `current.content`, so consecutive chunks join one block. */
  private textIndex = -1
  private thinkingIndex = -1
  /** Tool calls currently declared inside `current.content`, indexed by toolCallId. */
  private readonly currentTools = new Map<string, number>()
  /** Tool calls by id, merged across `tool_call` and `tool_call_update`. */
  private readonly tools = new Map<string, ToolCallLike>()
  /** Tool calls that reached a terminal status this turn; late updates for them are ignored. */
  private readonly finished = new Set<string>()

  constructor(sink: RecordSink, options: NormalizerOptions = {}) {
    this.sink = sink
    this.now = options.now ?? (() => Date.now())
  }

  /** Number of tool calls started so far. */
  get toolCallCount(): number { return this.toolCalls }

  /** Open a prompt turn. Emits `turn_start` and resets per-turn state. */
  beginTurn(): void {
    this.flushCurrent()
    this.tools.clear()
    this.finished.clear()
    this.textIndex = this.thinkingIndex = -1
    this.currentTools.clear()
    this.turnOpen = true
    this.emit({ type: 'turn_start', timestamp: this.now() })
  }

  /** Close a prompt turn. Emits `turn_end` and `agent_end`. */
  endTurn(stopReason: string): void {
    this.flushCurrent()
    this.emit({ type: 'turn_end', timestamp: this.now() })
    this.emit({ type: 'agent_end', timestamp: this.now(), aborted: stopReason === 'cancelled' })
    this.turnOpen = false
  }

  /** Feed one `session/update`. */
  update(update: SessionUpdateLike): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': this.appendText(update.content); return
      case 'agent_thought_chunk': this.appendThinking(update.content); return
      case 'tool_call': this.startTool(update); return
      case 'tool_call_update': this.updateTool(update); return
      case 'plan': this.emitPlan(update.entries); return
      default: return
    }
  }

  /** Emit an error record the daemon's observation layer understands. */
  error(message: string, extra: Record_ = {}): void {
    this.emit({ type: 'error', timestamp: this.now(), message, ...extra })
  }

  private emitPlan(entries: readonly PlanEntryLike[] | null | undefined): void {
    if (!Array.isArray(entries)) return
    const steps: { title: string; status: 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped' }[] = []
    for (const entry of entries) {
      const record = asRecord(entry)
      if (!record) continue
      const title = pickString(record, ['content', 'title', 'step'])?.trim()
      if (!title) continue
      steps.push({ title, status: normalizePlanStatus(record.status) })
    }
    if (entries.length > 0 && steps.length === 0) return
    this.emit({ type: 'plan_update', steps, timestamp: this.now() })
  }

  private appendText(content: unknown): void {
    const text = chunkText(content)
    if (text === undefined) return
    // Post-tool text starts a fresh assistant message so it is never attached before the calls it follows.
    if (this.currentTools.size > 0) this.flushCurrent()
    this.ensureCurrent()
    if (this.textIndex < 0 || this.current!.content[this.textIndex]!.type !== 'text') {
      this.textIndex = this.current!.content.length
      this.current!.content.push({ type: 'text', text: '' })
    }
    this.thinkingIndex = -1
    const block = this.current!.content[this.textIndex] as { text: string }
    block.text += text
    this.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: this.textIndex, delta: text },
      message: this.snapshot(this.current!) })
  }

  private appendThinking(content: unknown): void {
    const text = chunkText(content)
    if (text === undefined) return
    if (this.currentTools.size > 0) this.flushCurrent()
    this.ensureCurrent()
    if (this.thinkingIndex < 0 || this.current!.content[this.thinkingIndex]!.type !== 'thinking') {
      this.thinkingIndex = this.current!.content.length
      this.current!.content.push({ type: 'thinking', thinking: '' })
    }
    this.textIndex = -1
    const block = this.current!.content[this.thinkingIndex] as { thinking: string }
    block.thinking += text
    this.emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: this.thinkingIndex, delta: text },
      message: this.snapshot(this.current!) })
  }

  /** Complete the assistant message under construction, if any. */
  private flushCurrent(): void {
    const message = this.current
    if (!message) return
    this.current = undefined
    this.textIndex = this.thinkingIndex = -1
    this.currentTools.clear()
    if (message.content.length === 0) return
    this.emit({ type: 'message_end', message: this.snapshot(message) })
  }

  private ensureCurrent(): void {
    if (this.current) return
    const timestamp = this.now()
    // Records leave as immutable snapshots: later chunks must not mutate a message already emitted.
    const message: NonNullable<SessionUpdateNormalizer['current']> = { role: 'assistant', content: [], timestamp }
    this.current = message
    this.emit({ type: 'message_start', message: { ...message, content: [] } })
  }

  private snapshot(message: NonNullable<SessionUpdateNormalizer['current']>): Record_ {
    return { role: 'assistant', content: message.content.map(block => ({ ...block })), timestamp: message.timestamp }
  }

  private syncCurrentTool(toolCallId: string, toolName: string, args: Record_): boolean {
    const index = this.currentTools.get(toolCallId)
    if (index === undefined || !this.current) return false
    const block = this.current.content[index]!
    const changed = block.name !== toolName || JSON.stringify(block.arguments) !== JSON.stringify(args)
    if (changed) this.current.content[index] = { ...block, name: toolName, arguments: args }
    return changed
  }

  private startTool(update: SessionUpdateLike): void {
    const toolCallId = update.toolCallId
    if (typeof toolCallId !== 'string' || !toolCallId) return
    this.toolCalls += 1
    const call = mergeToolCall(undefined, update)
    this.tools.set(toolCallId, call)
    const toolName = normalizeToolName(call)
    const args = normalizeToolArguments(toolName, call)
    const timestamp = this.now()
    this.ensureCurrent()
    this.textIndex = this.thinkingIndex = -1
    this.currentTools.set(toolCallId, this.current!.content.length)
    this.current!.content.push({ type: 'toolCall', id: toolCallId, name: toolName, arguments: args })
    this.emit({ type: 'message_update', message: this.snapshot(this.current!) })
    this.emit({ type: 'tool_execution_start', toolCallId, toolName, args, timestamp })
    // The agent may announce a call already in a terminal state.
    if (update.status === 'completed' || update.status === 'failed') this.finishTool(toolCallId, update.status)
  }

  private updateTool(update: SessionUpdateLike): void {
    const toolCallId = update.toolCallId
    if (typeof toolCallId !== 'string' || !toolCallId) return
    if (this.finished.has(toolCallId)) return
    const merged = mergeToolCall(this.tools.get(toolCallId), update)
    this.tools.set(toolCallId, merged)
    const toolName = normalizeToolName(merged)
    const args = normalizeToolArguments(toolName, merged)
    const status = update.status ?? undefined
    if (status === 'completed' || status === 'failed') {
      this.finishTool(toolCallId, status)
      return
    }
    if (this.syncCurrentTool(toolCallId, toolName, args) && this.current) {
      this.emit({ type: 'message_update', message: this.snapshot(this.current) })
    }
    const output = toolOutputText(merged.content, merged.rawOutput)
    this.emit({ type: 'tool_execution_update', toolCallId, toolName, status: status ?? 'in_progress',
      ...(Object.keys(args).length ? { args } : {}),
      ...(output ? { partialResult: { content: [{ type: 'text', text: output }] } } : {}) })
  }

  private finishTool(toolCallId: string, status: string): void {
    const call = this.tools.get(toolCallId)
    if (!call) return
    this.tools.delete(toolCallId)
    this.finished.add(toolCallId)
    const toolName = normalizeToolName(call)
    const args = normalizeToolArguments(toolName, call)
    this.syncCurrentTool(toolCallId, toolName, args)
    if (this.currentTools.has(toolCallId)) this.flushCurrent()
    const isError = FAILED_STATUSES.has(status)
    const output = toolOutputText(call.content, call.rawOutput)
    const text = output || (isError ? call.title || 'tool call failed' : '')
    const content = toolContentBlocks(call.content, text)
    this.emit({ type: 'tool_execution_end', toolCallId, toolName, args,
      result: { content, isError }, isError })
    const timestamp = this.now()
    this.emit({ type: 'message_end', message: { role: 'toolResult', toolCallId, toolName, timestamp,
      isError, content } })
  }

  private emit(record: Record_): void {
    this.sink(record)
  }
}

/** Text of an `agent_message_chunk` / `agent_thought_chunk`; non-text or empty chunks yield no record. */
function chunkText(content: unknown): string | undefined {
  if (!content || typeof content !== 'object') return undefined
  const block = content as { type?: string; text?: unknown }
  if (block.type && block.type !== 'text') return undefined
  return typeof block.text === 'string' && block.text.length > 0 ? block.text : undefined
}

function normalizePlanStatus(raw: unknown): 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped' {
  const status = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/[\s-]+/g, '_') : ''
  switch (status) {
    case 'completed':
    case 'complete':
    case 'done':
    case 'finished':
      return 'done'
    case 'in_progress':
    case 'running':
    case 'active':
      return 'in_progress'
    case 'failed':
    case 'error':
      return 'failed'
    case 'skipped':
    case 'cancelled':
    case 'canceled':
      return 'skipped'
    default:
      return 'pending'
  }
}

export { parseArguments }
