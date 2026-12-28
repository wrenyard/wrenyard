// L1/L2 shared dual-driver contract suite: drives BOTH in-process Fake PiDriver
// and in-process Fake AcpDriver through AgentExecutor using Fake Clock and zero
// real child processes.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const childProcessSpies = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
  exec: vi.fn(),
  fork: vi.fn(),
}))

vi.mock('node:child_process', async original => {
  const mod = await original<typeof import('node:child_process')>()
  return {
    ...mod,
    spawn: childProcessSpies.spawn.mockImplementation((...args: Parameters<typeof mod.spawn>) => mod.spawn(...args)),
    execFile: childProcessSpies.execFile.mockImplementation((...args: Parameters<typeof mod.execFile>) => mod.execFile(...args)),
    exec: childProcessSpies.exec.mockImplementation((...args: Parameters<typeof mod.exec>) => mod.exec(...args)),
    fork: childProcessSpies.fork.mockImplementation((...args: Parameters<typeof mod.fork>) => mod.fork(...args)),
  }
})
import {
  fakeAgent,
  messageChunk,
  outputText,
  thoughtChunk,
  toolCall,
  toolUpdate,
  type FakeAgent,
  type FakeAgentScript,
  type PromptStep,
} from '@wrenyard/client-acp/testing'
import {
  AGENT_EVENT_SCHEMA_VERSION,
  AgentExecutor,
  countCanonicalToolCalls,
  DEFAULT_AGENT_TIMEOUT_MS,
  extractFinalTextFromEvents,
  isAgentEvent,
  LiveTurns,
  readCanonicalEvents,
  readCanonicalFinalText,
  summarizeCanonicalLog,
  type AcpTransportFactory,
  type AgentEvent,
  type AgentRunSpec,
  type PiTransport,
  type PiTransportFactory,
  type PiTransportLaunch,
} from '../lib/daemon/execution/index.mts'

interface TurnScript {
  readonly sessionId: string
  readonly loadableSessionId?: string
  readonly thinking?: string
  readonly preambleText?: string
  readonly tool?: {
    readonly id: string
    readonly name: string
    readonly args: Record<string, unknown>
    readonly partialOutput: string
    readonly output: string
  }
  readonly finalChunks?: readonly string[]
  /** Keep the turn open until the test triggers finishTurn(), drain(), or timeout/cancel. */
  readonly hold?: boolean
  /** Ignore graceful cancel/drain so the grace timer forces termination. */
  readonly ignoreGracefulDrain?: boolean
}

interface ActiveTurnControl {
  /** Emit a clean turn boundary (for Pi graceful pause) or finish the open prompt. */
  completeTurnBoundary(): void
  /** Resolve the turn normally. */
  finish(): void
  /** Assert that this launch resumed `expectedHandle` instead of opening a fresh session. */
  expectResumedFrom(expectedHandle: string): void
}

interface DriverHarness {
  readonly name: string
  readonly driverId: 'pi' | 'acp'
  readonly model: string
  createExecutor(root: string, scripts: readonly TurnScript[]): {
    executor: AgentExecutor
    turns: ActiveTurnControl[]
  }
}

const FAKE_PROCESS_IDENTITY = { pid: process.pid, started_at: 'fake-clock-boot' }

/** Flush pending microtasks and I/O callbacks without advancing fake timers. */
async function flushAsync(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

function createFakePiTransport(scripts: readonly TurnScript[], turns: ActiveTurnControl[]): PiTransportFactory {
  let index = 0
  return (launch: PiTransportLaunch): PiTransport => {
    const script = scripts[Math.min(index++, scripts.length - 1)]!
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let settled = false
    let resolveClosed!: (value: [number | null, NodeJS.Signals | null]) => void
    const closed = new Promise<[number | null, NodeJS.Signals | null]>(resolve => { resolveClosed = resolve })

    const emit = (record: Record<string, unknown>) => {
      if (settled) return
      stdout.write(`${JSON.stringify(record)}\n`)
    }

    const close = (code: number | null, signal: NodeJS.Signals | null, immediate = false) => {
      if (settled) return
      settled = true
      if (immediate) {
        stdout.destroy()
        stderr.destroy()
        resolveClosed([code, signal])
        return
      }
      stdout.once('end', () => resolveClosed([code, signal]))
      stdout.end()
      stderr.end()
    }

    const emitBody = () => {
      const resumedIdx = launch.args.indexOf('--session')
      const resumedId = resumedIdx >= 0 ? launch.args[resumedIdx + 1] : undefined
      const effectiveSessionId = resumedId ?? script.sessionId
      emit({ type: 'session', id: effectiveSessionId, version: 3 })
      emit({ type: 'turn_start' })
      emit({ type: 'message_start', message: { role: 'assistant', content: [] } })
      if (script.thinking) {
        emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: script.thinking } })
      }
      if (script.preambleText) {
        emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: script.preambleText } })
      }
      if (script.tool) {
        emit({ type: 'tool_execution_start', toolCallId: script.tool.id, toolName: script.tool.name, args: script.tool.args })
        emit({
          type: 'tool_execution_update',
          toolCallId: script.tool.id,
          toolName: script.tool.name,
          status: 'in_progress',
          partialResult: { content: [{ type: 'text', text: script.tool.partialOutput }] },
        })
        emit({
          type: 'tool_execution_end',
          toolCallId: script.tool.id,
          toolName: script.tool.name,
          args: script.tool.args,
          result: { content: [{ type: 'text', text: script.tool.output }] },
          isError: false,
        })
      }
      if (script.finalChunks?.length) {
        emit({ type: 'message_start', message: { role: 'assistant', content: [] } })
        for (const chunk of script.finalChunks) {
          emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: chunk } })
        }
        emit({
          type: 'message_end',
          message: { role: 'assistant', content: [{ type: 'text', text: script.finalChunks.join('') }], stopReason: 'stop' },
        })
      }
    }

    const control: ActiveTurnControl = {
      completeTurnBoundary() {
        emit({ type: 'turn_end', stopReason: 'stop' })
      },
      finish() {
        emit({ type: 'turn_end', stopReason: 'stop' })
        emit({ type: 'agent_end' })
        close(0, null)
      },
      expectResumedFrom(expectedHandle: string) {
        const flagIdx = launch.args.indexOf('--session')
        expect(flagIdx).toBeGreaterThanOrEqual(0)
        expect(launch.args[flagIdx + 1]).toBe(expectedHandle)
      },
    }
    turns.push(control)

    return {
      stdout,
      stderr,
      closed,
      start() {
        queueMicrotask(() => {
          emitBody()
          if (!script.hold) {
            emit({ type: 'turn_end', stopReason: 'stop' })
            emit({ type: 'agent_end' })
            close(0, null)
          }
        })
      },
      kill(signal: NodeJS.Signals = 'SIGKILL') {
        close(null, signal, true)
      },
    }
  }
}

function createFakeAcpTransport(scripts: readonly TurnScript[], turns: ActiveTurnControl[]): AcpTransportFactory {
  let index = 0
  return () => {
    const script = scripts[Math.min(index++, scripts.length - 1)]!
    const steps: PromptStep[] = []
    if (script.thinking) steps.push({ update: thoughtChunk(script.thinking) })
    if (script.preambleText) steps.push({ update: messageChunk(script.preambleText) })
    if (script.tool) {
      steps.push({ update: toolCall(script.tool.id, script.tool.name, script.tool.name, script.tool.args) })
      steps.push({ update: toolUpdate(script.tool.id, 'in_progress', { content: [outputText(script.tool.partialOutput)] }) })
      steps.push({ update: toolUpdate(script.tool.id, 'completed', { content: [outputText(script.tool.output)] }) })
    }
    for (const chunk of script.finalChunks ?? []) {
      steps.push({ update: messageChunk(chunk) })
    }

    const acpScript: FakeAgentScript = {
      sessionId: script.sessionId,
      ...(script.loadableSessionId ? { loadableSessionId: script.loadableSessionId } : {}),
      prompt: steps,
      holdPrompt: Boolean(script.hold),
    }
    const fake = fakeAgent(acpScript)
    const rawTransport = fake.transport()

    // When testing forced drain timeout, drop `session/cancel` notifications so the
    // fake ACP agent stays open past `graceMs` until AcpRun terminates the transport.
    const transport = script.ignoreGracefulDrain
      ? (() => {
          const encoder = new TextEncoder()
          const decoder = new TextDecoder()
          let buffer = ''
          const filter = new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              buffer += decoder.decode(chunk, { stream: true })
              let nl: number
              while ((nl = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, nl)
                buffer = buffer.slice(nl + 1)
                if (line.includes('"session/cancel"')) continue
                controller.enqueue(encoder.encode(`${line}\n`))
              }
            },
          })
          const pipePromise = filter.readable.pipeTo(rawTransport.writable).catch(() => {})
          return {
            readable: rawTransport.readable,
            writable: filter.writable,
            close: () => {
              rawTransport.close()
              void pipePromise
            },
          }
        })()
      : rawTransport

    const agent: FakeAgent = fake.agent
    turns.push({
      completeTurnBoundary() {
        // ACP graceful pause resolves on `session/cancel` automatically inside fakeAgent.
      },
      finish() {
        agent.finishPrompt()
      },
      expectResumedFrom(expectedHandle: string) {
        expect(agent.received['session/new']).toBeUndefined()
        expect(agent.received['session/load']).toEqual([
          expect.objectContaining({ sessionId: expectedHandle }),
        ])
      },
    })

    return transport
  }
}

const FAKE_PI_HARNESS: DriverHarness = {
  name: 'Fake PiDriver (in-process PiTransport)',
  driverId: 'pi',
  model: 'pi:fake-provider/model-1',
  createExecutor(root, scripts) {
    const turns: ActiveTurnControl[] = []
    const executor = new AgentExecutor({
      env: { ...process.env, WRENYARD_STATE_HOME: join(root, 'state') },
      processIdentity: FAKE_PROCESS_IDENTITY,
      piTransport: createFakePiTransport(scripts, turns),
    })
    return { executor, turns }
  },
}

const FAKE_ACP_HARNESS: DriverHarness = {
  name: 'Fake AcpDriver (in-process fakeAgent transport)',
  driverId: 'acp',
  model: 'fake-acp:model-1',
  createExecutor(root, scripts) {
    const turns: ActiveTurnControl[] = []
    const executor = new AgentExecutor({
      env: { ...process.env, WRENYARD_STATE_HOME: join(root, 'state') },
      processIdentity: FAKE_PROCESS_IDENTITY,
      resolveAcpClient: async client =>
        client === 'fake-acp'
          ? { id: 'fake-acp', command: 'fake-acp-agent', args: ['acp'], displayName: 'Fake ACP', source: 'custom' }
          : undefined,
      acpTransport: createFakeAcpTransport(scripts, turns),
    })
    return { executor, turns }
  },
}

let root: string
const executors: AgentExecutor[] = []

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'driver-contract-'))
  childProcessSpies.spawn.mockClear()
  childProcessSpies.execFile.mockClear()
  childProcessSpies.exec.mockClear()
  childProcessSpies.fork.mockClear()
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  vi.stubEnv('WRENYARD_EVIDENCE_HOME', join(root, 'evidence'))
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  })
  vi.setSystemTime(new Date('2026-12-25T12:00:00.000Z'))
})

afterEach(async () => {
  await Promise.all(executors.splice(0).map(executor => executor.shutdown()))
  vi.useRealTimers()
  vi.unstubAllEnvs()
  expect(childProcessSpies.spawn).not.toHaveBeenCalled()
  expect(childProcessSpies.execFile).not.toHaveBeenCalled()
  expect(childProcessSpies.exec).not.toHaveBeenCalled()
  expect(childProcessSpies.fork).not.toHaveBeenCalled()
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

describe.each([FAKE_PI_HARNESS, FAKE_ACP_HARNESS])('ST-3 dual-driver contract: $name', harness => {
  function setup(scripts: readonly TurnScript[]) {
    const created = harness.createExecutor(root, scripts)
    executors.push(created.executor)
    return created
  }

  function buildSpec(runId: string, overrides: Partial<AgentRunSpec> = {}): AgentRunSpec {
    return {
      modelChain: [harness.model],
      cwd: root,
      prompt: 'Inspect the repository and report status.',
      retention: 'keep',
      streamLive: true,
      meta: {
        runId,
        workspace: root,
        owner: { kind: 'custom-agent', ref: `ref-${runId}` },
        eventsLog: join(root, 'runs', runId, 'events.jsonl'),
        resultFilePath: join(root, 'runs', runId, 'result.json'),
      },
      ...overrides,
    }
  }

  it('launches zero-role specs in-process, streams canonical AgentEvents, persists events.jsonl, and drives LiveTurns identically', async () => {
    const { executor } = setup([{
      sessionId: `${harness.driverId}-sess-stream-1`,
      thinking: 'Checking repository files.',
      preambleText: 'Running read tool... ',
      tool: {
        id: 'tool-1',
        name: 'read',
        args: { path: 'README.md' },
        partialOutput: 'reading...',
        output: '# Wrenyard',
      },
      finalChunks: ['All checks ', 'passed.'],
    }])

    // Rejects any leaked business `role` property at the executor boundary.
    await expect(executor.run({
      ...buildSpec('reject-role'),
      role: 'worker',
    } as unknown as AgentRunSpec)).rejects.toMatchObject({ code: 'invalid_spec' })

    const live = new LiveTurns()
    const onEventLog: AgentEvent[] = []
    const broadcastLog: AgentEvent[] = []
    const unsubBroadcast = executor.subscribe(event => {
      broadcastLog.push(event)
      live.observe(event)
    })

    const spec = buildSpec('stream-run-1')
    const handle = await executor.run(spec, { onEvent: event => onEventLog.push(event) })
    const outcome = await handle.result
    unsubBroadcast()

    // Strictly L1/L2: zero real child processes spawned.
    expect(childProcessSpies.spawn).not.toHaveBeenCalled()
    expect(childProcessSpies.execFile).not.toHaveBeenCalled()
    expect(childProcessSpies.exec).not.toHaveBeenCalled()
    expect(childProcessSpies.fork).not.toHaveBeenCalled()

    expect(outcome).toMatchObject({
      status: 'completed',
      finalText: 'All checks passed.',
      sessionHandle: `${harness.driverId}-sess-stream-1`,
      model: harness.model,
      exitCode: 0,
      outputStarted: true,
      timedOut: false,
      cancelled: false,
    })

    // Live per-run and global broadcasts are 100% identical canonical AgentEvents.
    expect(broadcastLog).toEqual(onEventLog)
    expect(onEventLog.every(isAgentEvent)).toBe(true)
    expect(onEventLog.every(event => event.v === AGENT_EVENT_SCHEMA_VERSION)).toBe(true)
    expect(onEventLog.map(event => event.type)).toEqual([
      'run.started',
      'turn.started',
      'thinking.delta',
      'text.delta',
      'tool.started',
      'tool.updated',
      'tool.finished',
      'text.delta',
      'text.delta',
      'turn.finished',
      'run.ended',
    ])

    // events.jsonl matches live events in both forward and backward pagination.
    const eventsLog = spec.meta.eventsLog!
    const forward = await readCanonicalEvents({ path: eventsLog, limit: 100, direction: 'forward' })
    const backward = await readCanonicalEvents({ path: eventsLog, limit: 100, direction: 'backward' })
    expect(forward.source).toBe('canonical')
    expect(forward.events).toEqual(onEventLog)
    expect(backward.events).toEqual(forward.events)
    expect(backward.offsets).toEqual(forward.offsets)

    // Summary & tool-call extraction are identical across drivers.
    expect(await summarizeCanonicalLog({ path: eventsLog })).toEqual({
      source: 'canonical',
      eventCount: onEventLog.length,
      toolCalls: 1,
      finalText: 'All checks passed.',
    })
    expect(await countCanonicalToolCalls({ path: eventsLog })).toBe(1)
    expect(await readCanonicalFinalText({ path: eventsLog })).toBe('All checks passed.')
    expect(extractFinalTextFromEvents(onEventLog)).toBe('All checks passed.')

    // LiveTurns card settles cleanly from canonical AgentEvents alone.
    expect(live.liveRunCard('stream-run-1')).toMatchObject({
      kind: 'live-run',
      runId: 'stream-run-1',
      actor: 'custom-agent',
      model: harness.model,
      status: 'done',
      summary: 'All checks passed.',
    })
  })

  it('enforces the unified 2-hour default hard timeout under Fake Clock', async () => {
    expect(DEFAULT_AGENT_TIMEOUT_MS).toBe(2 * 60 * 60 * 1000)

    const { executor } = setup([{
      sessionId: `${harness.driverId}-sess-timeout`,
      preambleText: 'Still working...',
      hold: true,
    }])

    const spec = buildSpec('timeout-2h')
    // Omit timeoutMs to verify the unified 2h default timeout.
    expect(spec.timeoutMs).toBeUndefined()
    const handle = await executor.run(spec)
    await flushAsync()

    let settled = false
    void handle.result.then(() => { settled = true })

    // Advance fake clock to 1ms before the 2-hour hard timeout: run must still be alive.
    await vi.advanceTimersByTimeAsync(DEFAULT_AGENT_TIMEOUT_MS - 1)
    await flushAsync()
    expect(settled).toBe(false)
    expect(executor.has('timeout-2h')).toBe(true)

    // Advance the final 1ms to reach exactly 2 hours: run must hard-timeout.
    await vi.advanceTimersByTimeAsync(1)
    await flushAsync()

    const outcome = await handle.result
    expect(outcome).toMatchObject({
      status: 'timed_out',
      timedOut: true,
      cancelled: false,
      model: harness.model,
    })
    expect(outcome.exitCode).not.toBe(0)
    expect(outcome.cancelReason).toBeUndefined()
    expect(executor.has('timeout-2h')).toBe(false)

    const persisted = await readCanonicalEvents({ path: spec.meta.eventsLog!, limit: 100 })
    expect(persisted.events.at(-1)).toMatchObject({
      type: 'run.ended',
      status: 'timed_out',
      timedOut: true,
      cancelled: false,
    })
    const savedResult = JSON.parse(readFileSync(spec.meta.resultFilePath!, 'utf8')) as Record<string, unknown>
    expect(savedResult).toMatchObject({
      driver: harness.driverId,
      timed_out: true,
      cancelled: false,
    })
  })

  it('handles graceful drain (pause), forced drain timeout under Fake Clock, and user/shutdown cancel identically', async () => {
    // 1. Graceful drain via pause(graceMs)
    {
      const { executor, turns } = setup([{
        sessionId: `${harness.driverId}-sess-drain-graceful`,
        preambleText: 'Mid-turn progress.',
        hold: true,
      }])
      const spec = buildSpec('drain-graceful')
      const handle = await executor.run(spec)
      await flushAsync()

      expect(executor.pause('drain-graceful', 30_000)).toBe(true)
      await flushAsync()
      turns[0]!.completeTurnBoundary()
      await flushAsync()

      const outcome = await handle.result
      expect(outcome).toMatchObject({
        status: 'interrupted',
        cancelled: true,
        cancelReason: 'pause',
        pauseForced: false,
        timedOut: false,
        sessionHandle: `${harness.driverId}-sess-drain-graceful`,
      })
      expect(executor.has('drain-graceful')).toBe(false)
      expect((await executor.runRecord(root, 'drain-graceful'))?.state).toBe('interrupted')
    }

    // 2. Forced drain when turn does not stop within graceMs under Fake Clock
    {
      const { executor } = setup([{
        sessionId: `${harness.driverId}-sess-drain-forced`,
        preambleText: 'Busy work.',
        hold: true,
        ignoreGracefulDrain: true,
      }])
      const spec = buildSpec('drain-forced')
      const handle = await executor.run(spec)
      await flushAsync()

      let settled = false
      void handle.result.then(() => { settled = true })

      expect(executor.pause('drain-forced', 15_000)).toBe(true)
      await vi.advanceTimersByTimeAsync(14_999)
      await flushAsync()
      expect(settled).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      await flushAsync()
      const outcome = await handle.result
      expect(outcome).toMatchObject({
        status: 'interrupted',
        cancelled: true,
        cancelReason: 'pause',
        pauseForced: true,
        timedOut: false,
      })
      expect(executor.has('drain-forced')).toBe(false)
    }

    // 3. Immediate user cancel
    {
      const { executor } = setup([{
        sessionId: `${harness.driverId}-sess-cancel-user`,
        preambleText: 'Starting...',
        hold: true,
      }])
      const spec = buildSpec('cancel-user')
      const handle = await executor.run(spec)
      await flushAsync()

      await executor.cancel('cancel-user', 'user')
      const outcome = await handle.result
      expect(outcome).toMatchObject({
        status: 'cancelled',
        cancelled: true,
        cancelReason: 'user',
        timedOut: false,
      })
      expect(executor.has('cancel-user')).toBe(false)
    }

    // 4. Shutdown cancel preserves interrupted run record for recovery
    {
      const { executor } = setup([{
        sessionId: `${harness.driverId}-sess-cancel-shutdown`,
        preambleText: 'In progress...',
        hold: true,
      }])
      const spec = buildSpec('cancel-shutdown')
      const handle = await executor.run(spec)
      await flushAsync()

      await executor.cancel('cancel-shutdown', 'shutdown')
      const outcome = await handle.result
      expect(outcome).toMatchObject({
        status: 'interrupted',
        cancelled: true,
        cancelReason: 'shutdown',
        timedOut: false,
      })
      expect((await executor.runRecord(root, 'cancel-shutdown'))?.state).toBe('interrupted')
      expect(executor.has('cancel-shutdown')).toBe(false)
    }
  })

  it('resumes a prior session via opaque sessionHandle and extracts consistent summaries across turns', async () => {
    const sharedHandle = `${harness.driverId}-opaque-handle-99`
    const { executor, turns } = setup([
      {
        sessionId: sharedHandle,
        tool: {
          id: 'turn1-tool',
          name: 'grep',
          args: { pattern: 'AgentExecutor' },
          partialOutput: 'searching...',
          output: 'matched 3 files',
        },
        finalChunks: ['Turn 1 ', 'summary.'],
      },
      {
        sessionId: 'should-not-create-fresh',
        loadableSessionId: sharedHandle,
        tool: {
          id: 'turn2-tool',
          name: 'edit',
          args: { path: 'src/index.ts' },
          partialOutput: 'editing...',
          output: 'updated',
        },
        finalChunks: ['Turn 2 ', 'resumed summary.'],
      },
    ])

    // Turn 1: fresh launch emits opaque sessionHandle.
    const spec1 = buildSpec('resume-turn-1')
    const outcome1 = await (await executor.run(spec1)).result
    expect(outcome1).toMatchObject({
      status: 'completed',
      sessionHandle: sharedHandle,
      finalText: 'Turn 1 summary.',
      exitCode: 0,
    })

    // Turn 2: upper layer passes back only the opaque sessionHandle.
    const spec2 = buildSpec('resume-turn-2', {
      prompt: 'Continue from previous turn.',
      sessionHandle: outcome1.sessionHandle,
    })
    const outcome2 = await (await executor.run(spec2)).result
    expect(outcome2).toMatchObject({
      status: 'completed',
      sessionHandle: sharedHandle,
      finalText: 'Turn 2 resumed summary.',
      exitCode: 0,
    })

    // Driver-private verification that turn 2 actually resumed rather than creating a new session.
    turns[1]!.expectResumedFrom(sharedHandle)

    // Persisted result files carry only the opaque session_handle, never pi_session_file or role.
    const saved2 = JSON.parse(readFileSync(spec2.meta.resultFilePath!, 'utf8')) as Record<string, unknown>
    expect(saved2).toMatchObject({
      run_id: 'resume-turn-2',
      driver: harness.driverId,
      session_handle: sharedHandle,
      exit_code: 0,
    })
    expect(saved2).not.toHaveProperty('pi_session_file')
    expect(saved2).not.toHaveProperty('role')

    // Canonical log summary across both chained turn logs extracts total tool calls and latest final text.
    const chainedSummary = await summarizeCanonicalLog({
      paths: [spec1.meta.eventsLog!, spec2.meta.eventsLog!],
    })
    expect(chainedSummary).toEqual({
      source: 'canonical',
      eventCount: expect.any(Number),
      toolCalls: 2,
      finalText: 'Turn 2 resumed summary.',
    })
    expect(await readCanonicalFinalText({ paths: [spec1.meta.eventsLog!, spec2.meta.eventsLog!] }))
      .toBe('Turn 2 resumed summary.')
  })
})
