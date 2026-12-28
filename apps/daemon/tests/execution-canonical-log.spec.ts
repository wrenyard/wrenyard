// Covers neutral execution contract, canonical AgentEvent persistence for Pi & ACP,
// restricted read-only legacy piDir fallback without exporting parsePiEntry) and ST-2
// (forward/backward pagination order, boundary, tool-call statistics & corrupted-line resilience).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeAgent, messageChunk, outputText, thoughtChunk, toolCall, toolUpdate, type FakeAgentScript } from '@wrenyard/client-acp/testing'
import type { WrenyardServiceConfig } from '../lib/config/types.mts'
import * as canonicalLog from '../lib/daemon/execution/canonical-log.mts'
import {
  appendCanonicalEvent,
  appendCanonicalEvents,
  CanonicalEventLog,
  CanonicalEventNormalizer,
  countCanonicalToolCalls,
  countToolCallsFromEvents,
  extractFinalTextFromEvents,
  readCanonicalEvents,
  readCanonicalFinalText,
  summarizeCanonicalLog,
} from '../lib/daemon/execution/canonical-log.mts'
import {
  AGENT_EVENT_SCHEMA_VERSION,
  AGENT_EVENT_TYPES,
  DEFAULT_AGENT_TIMEOUT_MS,
  isAgentEvent,
  modelSpecString,
  resolveAgentTimeoutMs,
  validateAgentRunSpec,
  type AgentEvent,
  type AgentRunSpec,
} from '../lib/daemon/execution/contract.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"

let dir: string
const services: AgentExecutor[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'canonical-exec-'))
  vi.stubEnv('WRENYARD_STATE_HOME', join(dir, 'state'))
})

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.shutdown()))
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

/** Deterministic PRNG (Mulberry32) so property checks are 100% reproducible. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function generateEventSequence(seed: number, length: number): AgentEvent[] {
  const rand = mulberry32(seed)
  const runId = `run-${seed}`
  const events: AgentEvent[] = []
  let ts = 1_700_000_000_000
  let toolSeq = 0
  const openTools: { id: string; name: string }[] = []
  const sampleTexts = ['hello ', '世界 🌍 ', 'line-1\nline-2 ', 'done.', '检查完毕 ✅ ', 'chunk']
  const toolNames = ['read', 'bash', 'edit', 'write', 'grep', 'find']

  for (let i = 0; i < length; i++) {
    ts += 1 + Math.floor(rand() * 50)
    const base = { v: AGENT_EVENT_SCHEMA_VERSION, runId, attempt: 0, ts }
    const pick = rand()
    if (i === 0 && pick < 0.6) {
      events.push({ ...base, type: 'run.started', model: 'pi:provider/model', driver: 'pi' })
    } else if (pick < 0.12) {
      events.push({ ...base, type: 'turn.started', prompt: `Prompt ${i}` })
    } else if (pick < 0.35) {
      const delta = sampleTexts[Math.floor(rand() * sampleTexts.length)]!
      events.push({ ...base, type: 'text.delta', delta, contentIndex: 0 })
    } else if (pick < 0.5) {
      const delta = sampleTexts[Math.floor(rand() * sampleTexts.length)]!
      events.push({ ...base, type: 'thinking.delta', delta, contentIndex: 0 })
    } else if (pick < 0.68) {
      const id = `call-${seed}-${++toolSeq}`
      const name = toolNames[Math.floor(rand() * toolNames.length)]!
      openTools.push({ id, name })
      events.push({ ...base, type: 'tool.started', toolCallId: id, toolName: name, args: { index: toolSeq, label: '中文参数' } })
    } else if (pick < 0.78 && openTools.length > 0) {
      const tool = openTools[Math.floor(rand() * openTools.length)]!
      events.push({ ...base, type: 'tool.updated', toolCallId: tool.id, toolName: tool.name, status: 'in_progress', partialOutput: 'running...' })
    } else if (pick < 0.9 && openTools.length > 0) {
      const tool = openTools.shift()!
      events.push({ ...base, type: 'tool.finished', toolCallId: tool.id, toolName: tool.name, output: `ok-${tool.id}`, isError: rand() < 0.2 })
    } else if (pick < 0.96) {
      events.push({ ...base, type: 'turn.finished', stopReason: 'stop' })
    } else {
      events.push({ ...base, type: 'run.ended', status: 'completed', exitCode: 0 })
    }
  }
  return events
}

async function collectForward(path: string, limit: number, livePath?: string) {
  const allEvents: AgentEvent[] = []
  const allOffsets: number[] = []
  const pages = []
  let cursor = 0
  for (let guard = 0; guard < 10_000; guard++) {
    const page = await readCanonicalEvents({ path, cursor, limit, direction: 'forward', livePath })
    pages.push(page)
    allEvents.push(...page.events)
    allOffsets.push(...page.offsets)
    if (!page.hasMore) break
    expect(page.nextCursor).toBeGreaterThan(cursor)
    cursor = page.nextCursor
  }
  return { events: allEvents, offsets: allOffsets, pages }
}

async function collectBackward(path: string, limit: number, livePath?: string) {
  const chunks: { events: readonly AgentEvent[]; offsets: readonly number[] }[] = []
  const pages = []
  let cursor: number | undefined
  for (let guard = 0; guard < 10_000; guard++) {
    const page = await readCanonicalEvents({ path, cursor, limit, direction: 'backward', livePath })
    pages.push(page)
    chunks.unshift({ events: page.events, offsets: page.offsets })
    if (page.atStart) break
    expect(cursor === undefined || page.startCursor < cursor).toBe(true)
    cursor = page.startCursor
  }
  return {
    events: chunks.flatMap(chunk => [...chunk.events]),
    offsets: chunks.flatMap(chunk => [...chunk.offsets]),
    pages,
  }
}

describe('neutral execution contract (contract.mts)', () => {
  it('defines a pure Custom Agent AgentRunSpec with 2h default timeout and rejects business role fields', () => {
    expect(DEFAULT_AGENT_TIMEOUT_MS).toBe(7_200_000)

    const spec: AgentRunSpec = {
      modelChain: ['pi:openai-codex/gpt-6.3:high', { model: 'acp:mock/default', reasoningEffort: 'medium' }],
      cwd: dir,
      env: { CUSTOM_FLAG: '1' },
      systemPrompt: 'Follow repository guidelines.',
      prompt: 'Analyze the log format.',
      tools: {
        builtinTools: ['read', 'grep', 'find', 'ls'],
        customTools: [{ name: 'submit_evidence', description: 'Submit artifacts' }],
        disableMcp: true,
      },
      sessionHandle: 'opaque-session-handle-123',
      concurrency: { pool: 'interactive', priority: 'high' },
      retention: 'keep',
      streamLive: true,
      meta: {
        runId: 'run-neutral-1',
        workspace: dir,
        owner: { kind: 'custom-agent', ref: 'item-1' },
        eventsLog: join(dir, 'events.jsonl'),
      },
    }

    expect(resolveAgentTimeoutMs(spec)).toBe(DEFAULT_AGENT_TIMEOUT_MS)
    expect(resolveAgentTimeoutMs({ timeoutMs: 45_000 })).toBe(45_000)
    expect(spec.modelChain.map(modelSpecString)).toEqual(['pi:openai-codex/gpt-6.3:high', 'acp:mock/default'])
    expect(() => validateAgentRunSpec(spec)).not.toThrow()

    // A business `role` property must be rejected even if cast past TypeScript.
    const withRole = { ...spec, role: 'custom-role' } as unknown as AgentRunSpec
    expect(() => validateAgentRunSpec(withRole)).toThrow(/role/i)
    expect(() => validateAgentRunSpec({ ...spec, modelChain: [] })).toThrow(/modelChain/)
    expect(() => validateAgentRunSpec({ ...spec, timeoutMs: 0 })).toThrow(/timeoutMs/)
  })

  it('validates all canonical AgentEvent types and rejects non-canonical records', () => {
    expect(AGENT_EVENT_TYPES).toEqual([
      'run.started',
      'turn.started',
      'text.delta',
      'thinking.delta',
      'tool.started',
      'tool.updated',
      'tool.finished',
      'plan.updated',
      'turn.finished',
      'run.ended',
    ])

    const validSamples: AgentEvent[] = [
      { v: 1, type: 'run.started', runId: 'r1', attempt: 0, ts: 1 },
      { v: 1, type: 'turn.started', runId: 'r1', attempt: 0, ts: 2, prompt: 'hi' },
      { v: 1, type: 'thinking.delta', runId: 'r1', attempt: 0, ts: 3, delta: 'plan' },
      { v: 1, type: 'text.delta', runId: 'r1', attempt: 0, ts: 4, delta: 'answer' },
      { v: 1, type: 'tool.started', runId: 'r1', attempt: 0, ts: 5, toolCallId: 't1', toolName: 'read' },
      { v: 1, type: 'tool.updated', runId: 'r1', attempt: 0, ts: 6, toolCallId: 't1', status: 'in_progress' },
      { v: 1, type: 'tool.finished', runId: 'r1', attempt: 0, ts: 7, toolCallId: 't1', output: 'ok', isError: false },
      { v: 1, type: 'plan.updated', runId: 'r1', attempt: 0, ts: 8, steps: [{ title: 'Check files', status: 'in_progress' }] },
      { v: 1, type: 'turn.finished', runId: 'r1', attempt: 0, ts: 9, finalText: 'answer' },
      { v: 1, type: 'run.ended', runId: 'r1', attempt: 0, ts: 10, status: 'completed', finalText: 'answer' },
    ]
    for (const sample of validSamples) expect(isAgentEvent(sample)).toBe(true)

    expect(isAgentEvent(null)).toBe(false)
    expect(isAgentEvent({ type: 'tool_execution_start', toolCallId: 't1' })).toBe(false)
    expect(isAgentEvent({ type: 'message_end', message: { role: 'assistant', content: 'hi' } })).toBe(false)
    expect(isAgentEvent({ type: 'text.delta', runId: 'r1', attempt: 0, ts: 1 })).toBe(false)
    expect(isAgentEvent({ type: 'tool.started', runId: 'r1', attempt: 0, ts: 1, toolCallId: '', toolName: 'read' })).toBe(false)
    expect(isAgentEvent({ type: 'run.ended', runId: 'r1', attempt: 0, ts: 1, status: 'unknown' })).toBe(false)
  })
})

describe('ST-1: canonical AgentEvent persistence and legacy read-only fallback', () => {
  it('never exports parsePiEntry from canonical-log.mts', () => {
    expect('parsePiEntry' in canonicalLog).toBe(false)
    expect(Object.keys(canonicalLog)).not.toContain('parsePiEntry')
  })

  it('persists canonical AgentEvents from the ACP execution path to events.jsonl with pagination, tool counting, and final text', async () => {
    const script: FakeAgentScript = {
      sessionId: 'acp-sess-st1',
      prompt: [
        { update: thoughtChunk('Inspecting repository state.') },
        { update: messageChunk('Running check...') },
        { update: toolCall('t1', 'read', 'Read README', { path: 'README.md' }) },
        { update: toolUpdate('t1', 'in_progress', { content: [outputText('reading...')] }) },
        { update: toolUpdate('t1', 'completed', { content: [outputText('# Wrenyard')] }) },
        { update: toolCall('t2', 'bash', 'Run tests', { command: 'pnpm test' }) },
        { update: toolUpdate('t2', 'completed', { content: [outputText('all green')] }) },
        { update: messageChunk('Final ') },
        { update: messageChunk('answer.') },
      ],
    }
    const fake = fakeAgent({ ...script, holdPrompt: false })
    const runtime = new AgentExecutor({
      readConfig: () => ({ models: { worker: { model: 'acp:fake/default' }, default: { model: 'ok/default' } } }) as WrenyardServiceConfig,
      resolveAcpClient: async client => client === 'fake'
        ? { id: 'fake', command: 'fake-agent', args: ['acp'], displayName: 'Fake', source: 'custom' }
        : undefined,
      acpTransport: () => fake.transport(),
    })
    services.push(runtime)

    const eventsLog = join(dir, 'acp', 'events.jsonl')
    const liveEvents: AgentEvent[] = []
    const broadcastEvents: AgentEvent[] = []
    const unsubscribe = runtime.subscribeAgentEvents(event => broadcastEvents.push(event))

    const handle = await runtime.run({
      modelChain: ['acp:fake/default'],
      cwd: dir,
      prompt: 'Check the repo',
      concurrency: { pool: 'compute', processWork: 'worker', budgetClass: 'worker' },
      retention: 'keep',
      meta: {
        runId: 'acp-st1',
        owner: { kind: 'worker', ref: 'todo-st1' },
        eventsLog,
        resultFilePath: join(dir, 'acp', 'result.json'),
      },
    }, { onEvent: event => liveEvents.push(event) })
    const outcome = await handle.result
    unsubscribe()

    expect(outcome).toMatchObject({ exitCode: 0, sessionHandle: 'acp-sess-st1', finalText: 'Final answer.' })
    expect(broadcastEvents).toEqual(liveEvents)
    expect(liveEvents.every(isAgentEvent)).toBe(true)

    const forward = await collectForward(eventsLog, 3)
    const backward = await collectBackward(eventsLog, 3)
    expect(forward.events).toEqual(liveEvents)
    expect(backward.events).toEqual(forward.events)
    expect(backward.offsets).toEqual(forward.offsets)

    expect(forward.events.map(event => event.type)).toEqual([
      'run.started',
      'turn.started',
      'thinking.delta',
      'text.delta',
      'tool.started',
      'tool.updated',
      'tool.finished',
      'tool.started',
      'tool.finished',
      'text.delta',
      'text.delta',
      'turn.finished',
      'run.ended',
    ])
    expect(await countCanonicalToolCalls({ path: eventsLog })).toBe(2)
    expect(await readCanonicalFinalText({ path: eventsLog })).toBe('Final answer.')
  })

  it('normalizes Pi JSONL records into canonical AgentEvents, persists to events.jsonl, and avoids duplicate tool finishes', async () => {
    const eventsLog = join(dir, 'pi', 'events.jsonl')
    const writer = new CanonicalEventLog(eventsLog)
    const normalizer = new CanonicalEventNormalizer({ runId: 'pi-st1', attempt: 0, now: () => 1_700_000_001_000 })

    const piRecords: Record<string, unknown>[] = [
      { type: 'session', id: 'pi-sess-1', version: 3 },
      { type: 'agent_start' },
      { type: 'turn_start', timestamp: 1_700_000_001_001 },
      { type: 'message_start', message: { role: 'assistant', content: [], timestamp: 1_700_000_001_002 } },
      { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Checking code.' }, timestamp: 1_700_000_001_003 },
      { type: 'message_update', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Checking code.' }, { type: 'text', text: 'Let ' }] }, timestamp: 1_700_000_001_004 },
      { type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Checking code.' }, { type: 'text', text: 'Let me read.' }, { type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'a.ts' } }], timestamp: 1_700_000_001_005 } },
      { type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'read', args: { path: 'a.ts' }, timestamp: 1_700_000_001_006 },
      { type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'read', result: { content: [{ type: 'text', text: 'export const x = 1' }] }, isError: false, timestamp: 1_700_000_001_007 },
      // Pi also emits toolResult message_end right after tool_execution_end; must not double-emit tool.finished.
      { type: 'message_end', message: { role: 'toolResult', toolCallId: 'call-1', toolName: 'read', content: [{ type: 'text', text: 'export const x = 1' }], isError: false, timestamp: 1_700_000_001_008 } },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'All set.' }, timestamp: 1_700_000_001_009 },
      { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'All set.' }], stopReason: 'stop', usage: { input: 100, output: 20, total: 120 }, timestamp: 1_700_000_001_010 } },
      { type: 'turn_end', timestamp: 1_700_000_001_011 },
      { type: 'agent_end', timestamp: 1_700_000_001_012 },
    ]

    const emitted: AgentEvent[] = []
    const runStarted: AgentEvent = { v: 1, type: 'run.started', runId: 'pi-st1', attempt: 0, ts: 1_700_000_001_000, driver: 'pi', model: 'pi:ok/model' }
    emitted.push(runStarted)
    await writer.append(runStarted)
    for (const record of piRecords) {
      for (const event of normalizer.feed(record)) {
        emitted.push(event)
        await writer.append(event)
      }
    }
    const runEnded: AgentEvent = {
      v: 1,
      type: 'run.ended',
      runId: 'pi-st1',
      attempt: 0,
      ts: 1_700_000_001_013,
      status: 'completed',
      sessionHandle: normalizer.observedSessionHandle,
      finalText: normalizer.finalText,
      usage: normalizer.observedUsage,
      exitCode: 0,
    }
    emitted.push(runEnded)
    await writer.append(runEnded)
    await writer.flush()

    expect(normalizer.observedSessionHandle).toBe('pi-sess-1')
    expect(normalizer.observedUsage).toEqual({ inputTokens: 100, outputTokens: 20, totalTokens: 120 })
    expect(emitted.filter(event => event.type === 'tool.finished')).toHaveLength(1)

    const summary = await summarizeCanonicalLog({ path: eventsLog })
    expect(summary).toEqual({
      source: 'canonical',
      eventCount: emitted.length,
      toolCalls: 1,
      finalText: 'All set.',
    })
    const forward = await collectForward(eventsLog, 4)
    const backward = await collectBackward(eventsLog, 4)
    expect(forward.events).toEqual(emitted)
    expect(backward.events).toEqual(emitted)
    expect(backward.offsets).toEqual(forward.offsets)
  })

  it('falls back read-only to legacy piDir/*.jsonl when canonical events.jsonl is absent, and prefers canonical when present', async () => {
    const piDir = join(dir, 'legacy-pi')
    mkdirSync(piDir, { recursive: true })
    const legacyFile = join(piDir, '2026-12-01T00-00-00-000Z_legacy-sess.jsonl')
    const legacyContent = [
      JSON.stringify({ type: 'session', version: 3, id: 'legacy-sess', timestamp: '2026-12-01T00:00:00.000Z' }),
      'corrupt-line-should-be-skipped',
      JSON.stringify({ type: 'message', timestamp: '2026-12-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'Fix bug' }], timestamp: 1001 } }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-01T00:00:02.000Z',
        message: {
          role: 'assistant',
          timestamp: 1002,
          content: [
            { type: 'thinking', thinking: 'Private reasoning' },
            { type: 'text', text: 'Reading file...' },
            { type: 'toolCall', id: 'tc-1', name: 'read', arguments: { path: 'src/index.ts' } },
            { type: 'toolCall', id: 'tc-2', name: 'edit', arguments: { path: 'src/index.ts' } },
          ],
        },
      }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-01T00:00:03.000Z', message: { role: 'toolResult', toolCallId: 'tc-1', toolName: 'read', content: [{ type: 'text', text: 'code' }], isError: false, timestamp: 1003 } }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-01T00:00:04.000Z', message: { role: 'toolResult', toolCallId: 'tc-2', toolName: 'edit', content: [{ type: 'text', text: 'edited' }], isError: false, timestamp: 1004 } }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-01T00:00:05.000Z', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Bug fixed cleanly.' }], timestamp: 1005 } }),
    ].join('\n') + '\n'
    writeFileSync(legacyFile, legacyContent)
    // Pre-repair backup files must be ignored by the fallback.
    writeFileSync(join(piDir, '2026-12-01T00-00-00-000Z_legacy-sess.pre-repair.jsonl'), JSON.stringify({
      type: 'message',
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'ignored', name: 'bash', arguments: {} }] },
    }) + '\n')

    const missingEvents = join(dir, 'no-canonical', 'events.jsonl')
    const forwardPages = []
    let cursor = 0
    for (;;) {
      const page = await readCanonicalEvents({ path: missingEvents, legacyPiDir: piDir, cursor, limit: 3, direction: 'forward' })
      expect(page.source).toBe('legacy-fallback')
      forwardPages.push(page)
      if (!page.hasMore) break
      cursor = page.nextCursor
    }
    const backwardPages = []
    let bCursor: number | undefined
    for (;;) {
      const page = await readCanonicalEvents({ path: missingEvents, legacyPiDir: piDir, cursor: bCursor, limit: 3, direction: 'backward' })
      expect(page.source).toBe('legacy-fallback')
      backwardPages.unshift(page)
      if (page.atStart) break
      bCursor = page.startCursor
    }

    const forwardEvents = forwardPages.flatMap(page => [...page.events])
    const backwardEvents = backwardPages.flatMap(page => [...page.events])
    expect(backwardEvents).toEqual(forwardEvents)
    expect(backwardPages.flatMap(page => [...page.offsets])).toEqual(forwardPages.flatMap(page => [...page.offsets]))
    expect(forwardEvents.every(isAgentEvent)).toBe(true)
    expect(await countCanonicalToolCalls({ path: missingEvents, legacyPiDir: piDir })).toBe(2)
    expect(await readCanonicalFinalText({ path: missingEvents, legacyPiDir: piDir })).toBe('Bug fixed cleanly.')
    // Strictly read-only: fallback never creates events.jsonl or mutates legacy files.
    expect(existsSync(missingEvents)).toBe(false)
    expect(readFileSync(legacyFile, 'utf8')).toBe(legacyContent)

    // Once canonical events.jsonl exists, canonical takes full precedence over legacyPiDir.
    await appendCanonicalEvent(missingEvents, {
      v: 1,
      type: 'text.delta',
      runId: 'new-run',
      attempt: 0,
      ts: 2000,
      delta: 'Canonical wins.',
    })
    const canonicalPage = await readCanonicalEvents({ path: missingEvents, legacyPiDir: piDir })
    expect(canonicalPage.source).toBe('canonical')
    expect(canonicalPage.events).toHaveLength(1)
    expect(await countCanonicalToolCalls({ path: missingEvents, legacyPiDir: piDir })).toBe(0)
    expect(await readCanonicalFinalText({ path: missingEvents, legacyPiDir: piDir })).toBe('Canonical wins.')
  })
})

describe('ST-2: pagination replay, boundary consistency, tool-call stats, and corrupted-line resilience', () => {
  it('maintains identical order, offsets, boundaries, and tool-call counts across forward/backward pagination for arbitrary valid AgentEvent sequences with corrupted lines', async () => {
    const corruptedSnippets = [
      '',
      '   ',
      '{not-json',
      '{"type":"tool.started","runId":"r","attempt":0,"ts":1', // truncated JSON
      '12345',
      '["array"]',
      JSON.stringify({ type: 'tool_execution_start', toolCallId: 'legacy-noise' }),
      JSON.stringify({ type: 'unknown.event', runId: 'r', attempt: 0, ts: 1 }),
    ]

    const scenarios = [
      { seed: 1, length: 0, limits: [1, 5] },
      { seed: 2, length: 1, limits: [1, 2] },
      { seed: 3, length: 6, limits: [1, 2, 3, 6, 10] },
      { seed: 4, length: 17, limits: [1, 3, 5, 17, 25] },
      { seed: 5, length: 40, limits: [4, 7, 13] },
      { seed: 6, length: 75, limits: [10, 25] },
    ]

    for (const { seed, length, limits } of scenarios) {
      const expected = generateEventSequence(seed, length)
      const rand = mulberry32(seed * 997)
      const logPath = join(dir, `fuzz-${seed}.jsonl`)

      // Write valid events with corrupted lines interspersed at start, middle, and end.
      const rawLines: string[] = []
      if (rand() < 0.8) rawLines.push(corruptedSnippets[Math.floor(rand() * corruptedSnippets.length)]!)
      for (const event of expected) {
        if (rand() < 0.35) rawLines.push(corruptedSnippets[Math.floor(rand() * corruptedSnippets.length)]!)
        rawLines.push(JSON.stringify(event))
        if (rand() < 0.25) rawLines.push(corruptedSnippets[Math.floor(rand() * corruptedSnippets.length)]!)
      }
      if (rand() < 0.8) rawLines.push(corruptedSnippets[Math.floor(rand() * corruptedSnippets.length)]!)
      writeFileSync(logPath, rawLines.join('\n') + (rawLines.length ? '\n' : ''), 'utf8')

      const expectedToolCalls = countToolCallsFromEvents(expected)
      const expectedFinalText = extractFinalTextFromEvents(expected)

      const summary = await summarizeCanonicalLog({ path: logPath })
      expect(summary.source).toBe('canonical')
      expect(summary.eventCount).toBe(expected.length)
      expect(summary.toolCalls).toBe(expectedToolCalls)
      expect(summary.finalText).toBe(expectedFinalText)
      expect(await countCanonicalToolCalls({ path: logPath })).toBe(expectedToolCalls)

      for (const limit of limits) {
        const forward = await collectForward(logPath, limit)
        const backward = await collectBackward(logPath, limit)

        expect(forward.events).toEqual(expected)
        expect(backward.events).toEqual(expected)
        expect(backward.offsets).toEqual(forward.offsets)

        // Strictly increasing byte offsets and exact boundary flags.
        for (let i = 1; i < forward.offsets.length; i++) {
          expect(forward.offsets[i]!).toBeGreaterThan(forward.offsets[i - 1]!)
        }
        expect(forward.pages[0]!.atStart).toBe(true)
        expect(forward.pages.at(-1)!.hasMore).toBe(false)
        expect(backward.pages.at(-1)!.atStart).toBe(true)
        expect(backward.pages.at(-1)!.hasMore).toBe(false)
        for (const page of forward.pages.slice(0, -1)) {
          expect(page.events).toHaveLength(limit)
          expect(page.hasMore).toBe(true)
        }
        for (const page of backward.pages.slice(0, -1)) {
          expect(page.events).toHaveLength(limit)
          expect(page.hasMore).toBe(true)
          expect(page.atStart).toBe(false)
        }
        expect(countToolCallsFromEvents(forward.events)).toBe(expectedToolCalls)
        expect(countToolCallsFromEvents(backward.events)).toBe(expectedToolCalls)
      }
    }
  })

  it('paginates consistently across multiple chained canonical files and holds back unterminated live lines', async () => {
    const file1 = join(dir, 'part-1.jsonl')
    const file2 = join(dir, 'part-2.jsonl')
    const part1 = generateEventSequence(101, 5)
    const part2 = generateEventSequence(102, 5)
    await appendCanonicalEvents(file1, part1)
    await appendCanonicalEvents(file2, part2)

    // Append an unterminated partial line to the live file2.
    const partialLine = JSON.stringify({ v: 1, type: 'text.delta', runId: 'run-102', attempt: 0, ts: 9_999_999, delta: 'in-flight' })
    writeFileSync(file2, readFileSync(file2, 'utf8') + partialLine, 'utf8')

    const expectedBeforeNewline = [...part1, ...part2]
    // Forward with livePath holds back the unterminated trailing line.
    const fwdLive: AgentEvent[] = []
    const fwdOffsets: number[] = []
    let cursor = 0
    for (;;) {
      const page = await readCanonicalEvents({ paths: [file1, file2], cursor, limit: 3, direction: 'forward', livePath: file2 })
      fwdLive.push(...page.events)
      fwdOffsets.push(...page.offsets)
      if (!page.hasMore) break
      cursor = page.nextCursor
    }
    expect(fwdLive).toEqual(expectedBeforeNewline)

    // Backward with livePath matches forward exactly.
    const bwdChunks: { events: readonly AgentEvent[]; offsets: readonly number[] }[] = []
    let bCursor: number | undefined
    for (;;) {
      const page = await readCanonicalEvents({ paths: [file1, file2], cursor: bCursor, limit: 3, direction: 'backward', livePath: file2 })
      bwdChunks.unshift({ events: page.events, offsets: page.offsets })
      if (page.atStart) break
      bCursor = page.startCursor
    }
    expect(bwdChunks.flatMap(c => [...c.events])).toEqual(expectedBeforeNewline)
    expect(bwdChunks.flatMap(c => [...c.offsets])).toEqual(fwdOffsets)

    // Once the newline arrives, resuming from the held-back cursor delivers the completed event.
    const heldBackCursor = (await readCanonicalEvents({ paths: [file1, file2], cursor: 0, limit: 100, direction: 'forward', livePath: file2 })).nextCursor
    writeFileSync(file2, readFileSync(file2, 'utf8') + '\n', 'utf8')
    const resumed = await readCanonicalEvents({ paths: [file1, file2], cursor: heldBackCursor, limit: 10, direction: 'forward', livePath: file2 })
    expect(resumed.events).toHaveLength(1)
    expect(resumed.events[0]).toMatchObject({ type: 'text.delta', delta: 'in-flight' })
  })

  it('returns undefined tool call count and empty summary when no log or fallback exists', async () => {
    const absent = join(dir, 'does-not-exist.jsonl')
    expect(await countCanonicalToolCalls({ path: absent })).toBeUndefined()
    expect(await readCanonicalFinalText({ path: absent })).toBe('')
    expect(await summarizeCanonicalLog({ path: absent })).toEqual({
      source: 'empty',
      eventCount: 0,
      toolCalls: 0,
      finalText: '',
    })
  })
})
