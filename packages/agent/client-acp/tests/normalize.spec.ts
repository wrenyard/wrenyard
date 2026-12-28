import { describe, expect, it } from 'vitest'
import { SessionUpdateNormalizer, mergeToolCall, normalizeToolArguments, normalizeToolName, toolOutputText, type SessionUpdateLike } from '../src/normalize.ts'

type Events = Record<string, unknown>[]
function setup() {
  const events: Events = []
  let clock = 1_000
  const normalizer = new SessionUpdateNormalizer(record => { events.push(record) }, { now: () => (clock += 1) })
  return { events, normalizer }
}

const call: SessionUpdateLike = { sessionUpdate: 'tool_call', toolCallId: 't1', name: 'bash', title: 'Run tests', status: 'pending', rawInput: { command: 'pnpm test' } }

describe('SessionUpdateNormalizer', () => {
  it('maps agent_message_chunk to message_start / text_delta updates / message_end with an assistant text block', () => {
    const { events, normalizer } = setup()
    normalizer.beginTurn()
    normalizer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } })
    normalizer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ', world' } })
    normalizer.endTurn('end_turn')
    expect(events.map(event => event.type)).toEqual(['turn_start', 'message_start', 'message_update', 'message_update', 'message_end', 'turn_end', 'agent_end'])
    expect(events[1]).toMatchObject({ message: { role: 'assistant', content: [] } })
    // Emitted records are snapshots: the message_start is not mutated by later chunks.
    expect((events[1]!.message as { content: unknown[] }).content).toEqual([])
    expect(events[2]).toMatchObject({ assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hello' }, message: { content: [{ type: 'text', text: 'Hello' }] } })
    expect(events[3]).toMatchObject({ assistantMessageEvent: { type: 'text_delta', delta: ', world' }, message: { content: [{ type: 'text', text: 'Hello, world' }] } })
    expect(events[4]).toMatchObject({ message: { role: 'assistant', content: [{ type: 'text', text: 'Hello, world' }] } })
    expect(events[6]).toMatchObject({ type: 'agent_end', aborted: false })
  })

  it('maps agent_thought_chunk to thinking_delta and keeps thinking separate from text', () => {
    const { events, normalizer } = setup()
    normalizer.beginTurn()
    normalizer.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Let me ' } })
    normalizer.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'check.' } })
    normalizer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } })
    normalizer.endTurn('end_turn')
    const updates = events.filter(event => event.type === 'message_update').map(event => event.assistantMessageEvent)
    expect(updates).toEqual([
      { type: 'thinking_delta', contentIndex: 0, delta: 'Let me ' },
      { type: 'thinking_delta', contentIndex: 0, delta: 'check.' },
      { type: 'text_delta', contentIndex: 1, delta: 'Done.' },
    ])
    expect(events[5]).toMatchObject({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Let me check.' }, { type: 'text', text: 'Done.' }] } })
  })

  it('ignores empty text and thought chunks so they never emit empty message_start or split continuous blocks', () => {
    const { events, normalizer } = setup()
    normalizer.beginTurn()
    normalizer.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '' } })
    normalizer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } })
    expect(events.map(event => event.type)).toEqual(['turn_start'])
    normalizer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } })
    normalizer.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '' } })
    normalizer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' world' } })
    normalizer.endTurn('end_turn')
    const ends = events.filter(event => event.type === 'message_end')
    expect(ends).toHaveLength(1)
    expect(ends[0]).toMatchObject({ message: { role: 'assistant', content: [{ type: 'text', text: 'Hello world' }] } })
  })

  it('maps tool_call to an assistant toolCall block and tool_execution_start without premature message_end', () => {
    const { events, normalizer } = setup()
    normalizer.beginTurn()
    normalizer.update(call)
    expect(events.map(event => event.type)).toEqual(['turn_start', 'message_start', 'message_update', 'tool_execution_start'])
    expect(events[2]).toMatchObject({ message: { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'pnpm test' } }] } })
    expect(events[3]).toEqual({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'pnpm test' }, timestamp: expect.any(Number) })
    expect(normalizer.toolCallCount).toBe(1)
  })

  it('maps tool_call_update to tool_execution_update while running and flushes assistant message + toolResult once terminal', () => {
    const { events, normalizer } = setup()
    normalizer.beginTurn()
    normalizer.update(call)
    normalizer.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress' })
    normalizer.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'partial' } }] })
    normalizer.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '3 passed' } }] })
    // A late duplicate update for a finished call produces nothing.
    normalizer.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' })
    expect(events.map(event => event.type)).toEqual([
      'turn_start', 'message_start', 'message_update', 'tool_execution_start',
      'tool_execution_update', 'tool_execution_update', 'message_end', 'tool_execution_end', 'message_end',
    ])
    expect(events[4]).toMatchObject({ toolCallId: 't1', toolName: 'bash', status: 'in_progress' })
    expect(events[4]!.partialResult).toBeUndefined()
    expect(events[5]).toMatchObject({ toolCallId: 't1', status: 'in_progress', partialResult: { content: [{ type: 'text', text: 'partial' }] } })
    expect(events[6]).toMatchObject({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'pnpm test' } }] } })
    // The terminal update closes the call directly; no extra in-progress update is emitted.
    expect(events[7]).toEqual({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash', args: { command: 'pnpm test' },
      result: { content: [{ type: 'text', text: '3 passed' }], isError: false }, isError: false })
    expect(events[8]).toMatchObject({ message: { role: 'toolResult', toolCallId: 't1', toolName: 'bash', isError: false, content: [{ type: 'text', text: '3 passed' }] } })
  })

  it('marks a failed tool call as an error result', () => {
    const { events, normalizer } = setup()
    normalizer.beginTurn()
    normalizer.update({ sessionUpdate: 'tool_call', toolCallId: 't2', name: 'edit', title: 'Edit file', status: 'failed', rawInput: { path: '/w/a.ts' } })
    const end = events.find(event => event.type === 'tool_execution_end')
    expect(end).toMatchObject({ toolCallId: 't2', isError: true, result: { isError: true, content: [{ type: 'text', text: 'Edit file' }] } })
    expect(events.at(-1)).toMatchObject({ message: { role: 'toolResult', toolCallId: 't2', isError: true } })
  })

  it('aggregates thinking, progress text, and parallel tool calls into one assistant message and starts a new message after tools', () => {
    const { events, normalizer } = setup()
    normalizer.beginTurn()
    normalizer.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Inspecting files.' } })
    normalizer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Running.' } })
    normalizer.update({ sessionUpdate: 'tool_call', toolCallId: 't1', name: 'read_file', title: 'Read a.ts', kind: 'read', status: 'pending', rawInput: { Path: '/w/src/a.ts', StartLine: 10, EndLine: 25 } })
    normalizer.update({ sessionUpdate: 'tool_call', toolCallId: 't2', name: 'run_command', title: 'Run git status', kind: 'execute', status: 'pending', rawInput: { CommandLine: 'git status', toolSummary: 'Check git status' } })
    normalizer.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'contents' } }] })
    normalizer.update({ sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'clean' } }] })
    normalizer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All done.' } })
    normalizer.endTurn('end_turn')

    const assistantEnds = events
      .filter(event => event.type === 'message_end' && (event.message as { role?: string })?.role === 'assistant')
      .map(event => event.message)
    expect(assistantEnds).toHaveLength(2)
    expect(assistantEnds[0]).toMatchObject({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Inspecting files.' },
        { type: 'text', text: 'Running.' },
        { type: 'toolCall', id: 't1', name: 'read', arguments: { Path: '/w/src/a.ts', StartLine: 10, EndLine: 25, path: '/w/src/a.ts', offset: 10, limit: 16 } },
        { type: 'toolCall', id: 't2', name: 'bash', arguments: { CommandLine: 'git status', toolSummary: 'Check git status', command: 'git status', summary: 'Check git status' } },
      ],
    })
    expect(assistantEnds[1]).toMatchObject({
      role: 'assistant',
      content: [{ type: 'text', text: 'All done.' }],
    })
  })

  it('updates toolCall arguments inside the open assistant message when rawInput or diff arrives on tool_call_update', () => {
    const { events, normalizer } = setup()
    normalizer.beginTurn()
    normalizer.update({ sessionUpdate: 'tool_call', toolCallId: 'e1', name: 'edit_file', title: 'Edit a.ts', kind: 'edit', status: 'pending' })
    normalizer.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'e1',
      status: 'completed',
      locations: [{ path: '/w/src/a.ts' }],
      content: [{ type: 'diff', path: '/w/src/a.ts', oldText: 'old line', newText: 'new line\nextra' }],
    })
    const assistantEnd = events.find(event => event.type === 'message_end' && (event.message as { role?: string })?.role === 'assistant')
    expect(assistantEnd).toMatchObject({
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'e1', name: 'edit', arguments: { path: '/w/src/a.ts', oldText: 'old line', newText: 'new line\nextra' } }],
      },
    })
    const toolEnd = events.find(event => event.type === 'tool_execution_end')
    expect(toolEnd).toMatchObject({
      toolCallId: 'e1',
      toolName: 'edit',
      args: { path: '/w/src/a.ts', oldText: 'old line', newText: 'new line\nextra' },
    })
  })

  it('normalizes ACP plan session updates into plan_update records without counting them as tool calls', () => {
    const { events, normalizer } = setup()
    normalizer.beginTurn()
    normalizer.update({
      sessionUpdate: 'plan',
      entries: [
        { content: 'Inspect files', status: 'completed', priority: 'high' },
        { content: 'Implement checklist', status: 'in_progress', priority: 'medium' },
        { content: 'Verify build', status: 'pending', priority: 'low' },
      ],
    })
    expect(normalizer.toolCallCount).toBe(0)
    expect(events).toEqual([
      { type: 'turn_start', timestamp: expect.any(Number) },
      {
        type: 'plan_update',
        timestamp: expect.any(Number),
        steps: [
          { title: 'Inspect files', status: 'done' },
          { title: 'Implement checklist', status: 'in_progress' },
          { title: 'Verify build', status: 'pending' },
        ],
      },
    ])
  })

  it('ignores non-text chunks and unknown updates', () => {
    const { events, normalizer } = setup()
    normalizer.beginTurn()
    normalizer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: '...', mimeType: 'image/png' } })
    const unknown = { sessionUpdate: 'available_commands_update', availableCommands: [] } as unknown as SessionUpdateLike
    normalizer.update(unknown)
    expect(events.map(event => event.type)).toEqual(['turn_start'])
  })

  it('counts started tool calls without imposing an upper cap', () => {
    const { events, normalizer } = setup()
    normalizer.beginTurn()
    for (let i = 1; i <= 205; i++) normalizer.update({ ...call, toolCallId: `t${i}` })
    expect(normalizer.toolCallCount).toBe(205)
    expect(events.filter(event => event.type === 'tool_execution_start')).toHaveLength(205)
  })
})

describe('normalizeToolName & normalizeToolArguments', () => {
  it.each([
    [{ name: 'read_file', rawInput: { Path: '/w/a.ts' } }, 'read'],
    [{ name: 'view_file', rawInput: { FilePath: '/w/a.ts' } }, 'read'],
    [{ name: 'run_command', rawInput: { CommandLine: 'pnpm test' } }, 'bash'],
    [{ name: 'execute', rawInput: { cmd: 'ls' } }, 'bash'],
    [{ name: 'edit_file', rawInput: { Path: '/w/a.ts', Target: 'a', Replacement: 'b' } }, 'edit'],
    [{ name: 'replace_file_content', rawInput: { TargetFile: '/w/a.ts', TargetContent: 'a', ReplacementContent: 'b' } }, 'edit'],
    [{ name: 'write_file', rawInput: { Path: '/w/b.ts', Content: 'hello' } }, 'write'],
    [{ name: 'write_to_file', rawInput: { TargetFile: '/w/b.ts', CodeContent: 'hello' } }, 'write'],
    [{ name: 'grep_search', rawInput: { Query: 'foo' } }, 'grep'],
    [{ name: 'rg', rawInput: { pattern: 'foo' } }, 'grep'],
    [{ name: 'find_by_name', rawInput: { Pattern: '*.ts' } }, 'find'],
    [{ name: 'glob', rawInput: { pattern: '*.ts' } }, 'find'],
    [{ name: 'list_dir', rawInput: { DirectoryPath: '/w/src' } }, 'ls'],
    [{ title: 'Read notes/README.md', kind: 'read' }, 'read'],
    [{ title: 'Run tests', kind: 'execute' }, 'bash'],
    [{ title: 'Create note', kind: 'edit', rawInput: { path: 'a.md', Content: 'hi' } }, 'write'],
    [{ title: 'Update note', kind: 'edit', rawInput: { path: 'a.md', old_string: 'a', new_string: 'b' } }, 'edit'],
    [{ title: 'Search code', kind: 'search', rawInput: { query: 'needle' } }, 'grep'],
    [{ title: 'Read docs/guide.md' }, 'read'],
    [{ name: 'update_steps', kind: 'edit' }, 'update_steps'],
    [{ name: 'TodoWrite', kind: 'edit' }, 'TodoWrite'],
    [{ name: 'update_plan', kind: 'edit' }, 'update_plan'],
    [{ name: 'custom_mcp_tool', kind: 'other' }, 'custom_mcp_tool'],
  ])('maps %j to canonical tool name %s', (input, expected) => {
    expect(normalizeToolName(input)).toBe(expected)
  })

  it('normalizes Antigravity, Claude, Codex and ACP location/title/diff parameters to canonical Pi keys', () => {
    expect(normalizeToolArguments('read', { rawInput: { FilePath: '/w/a.ts', StartLine: 5, EndLine: 20 } }))
      .toMatchObject({ path: '/w/a.ts', offset: 5, limit: 16 })
    expect(normalizeToolArguments('read', { title: 'Read notes/README.md', locations: [{ path: '/w/notes/README.md', line: 12 }] }))
      .toMatchObject({ path: '/w/notes/README.md', offset: 12 })
    expect(normalizeToolArguments('read', { title: 'Read notes/README.md' }))
      .toMatchObject({ path: 'notes/README.md' })
    expect(normalizeToolArguments('bash', { rawInput: { CommandLine: 'git diff', toolSummary: 'Check diff' } }))
      .toMatchObject({ command: 'git diff', summary: 'Check diff' })
    expect(normalizeToolArguments('bash', { rawInput: { command: ['bash', '-lc', 'pnpm test'] } }))
      .toMatchObject({ command: 'pnpm test' })
    expect(normalizeToolArguments('edit', { rawInput: { Path: '/w/a.ts', Target: 'old', Replacement: 'new' } }))
      .toMatchObject({ path: '/w/a.ts', oldText: 'old', newText: 'new' })
    expect(normalizeToolArguments('edit', { rawInput: { Path: '/w/a.ts', Edits: [{ Target: 'a', Replacement: 'b' }, { Target: 'c', Replacement: 'd' }] } }))
      .toMatchObject({ path: '/w/a.ts', edits: [{ oldText: 'a', newText: 'b' }, { oldText: 'c', newText: 'd' }] })
    expect(normalizeToolArguments('write', { rawInput: { Path: '/w/new.ts', Content: 'export const x = 1\n' } }))
      .toMatchObject({ path: '/w/new.ts', content: 'export const x = 1\n' })
    expect(normalizeToolArguments('grep', { rawInput: { Query: 'normalize', SearchPath: '/w/src' } }))
      .toMatchObject({ pattern: 'normalize', path: '/w/src' })
    expect(normalizeToolArguments('ls', { rawInput: { DirectoryPath: '/w/src' } }))
      .toMatchObject({ path: '/w/src' })
  })
})

describe('mergeToolCall', () => {
  it('applies ACP update semantics: null clears, omitted keeps, provided replaces', () => {
    const base = { toolCallId: 't', title: 'Old', name: 'bash', kind: 'execute', status: 'pending', content: [], rawInput: { command: 'ls' } }
    const merged = mergeToolCall(base, { sessionUpdate: 'tool_call_update', toolCallId: 't', title: 'New', kind: null })
    expect(merged).toMatchObject({ title: 'New', name: 'bash', status: 'pending', rawInput: { command: 'ls' } })
    expect(merged.kind).toBeUndefined()
    expect('kind' in merged).toBe(false)
    expect(mergeToolCall(undefined, { sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'completed' })).toMatchObject({ toolCallId: 'x', status: 'completed', title: '' })
  })
})

describe('toolOutputText', () => {
  it('flattens content blocks and falls back to rawOutput', () => {
    expect(toolOutputText([{ type: 'content', content: { type: 'text', text: 'a' } }, { type: 'content', content: { type: 'text', text: 'b' } }], undefined)).toBe('ab')
    expect(toolOutputText(undefined, 'raw')).toBe('raw')
    expect(toolOutputText(undefined, { ok: true })).toBe('{"ok":true}')
    expect(toolOutputText(undefined, undefined)).toBe('')
  })
})
