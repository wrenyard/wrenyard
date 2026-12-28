import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runTicketStage } from '../lib/daemon/services/ticket-stage.mts'
import type { AgentExecutor, AgentRunOutcome, AgentRunSpec } from '../lib/daemon/execution/index.mts'

// Source: upstream quota pause and auto-resume spec.

const quota = (count: number, now: number) => ({
  reason: 'upstream_paused' as const,
  pause_kind: 'upstream_quota' as const,
  pause_detail: 'HTTP 429',
  paused_at: new Date(now).toISOString(),
  resume_after: new Date(now + 60_000 * count).toISOString(),
  count,
})
let root: string
let dir: string

function runtime(outcomes: AgentRunOutcome[], results: Record<string, string> = {}) {
  let savedSessionHandle: string | undefined = Object.keys(results).length > 0 ? 'pi-session' : undefined
  const service = {
    launches: [] as AgentRunSpec[],
    runRecord: (_workspace: string, runId: string) => runId in results ? {
      state: 'finished',
      started_at: new Date().toISOString(),
      session: { id: 'pi-session', dir: join(dir, 'pi') },
      result_file: results[runId],
    } : undefined,
    prepareResume: async () => ({ sessionHandle: savedSessionHandle, notes: [], canTruncate: false }),
    inspectSessionTurn: async () => ({
      ...(savedSessionHandle ? { sessionHandle: savedSessionHandle } : {}),
      promptInjected: false,
      completed: false,
      finalText: '',
    }),
    interrupt: async () => {},
    recoverOrphans: async () => {},
    run: async (spec: AgentRunSpec) => {
      service.launches.push(spec)
      const outcome = outcomes[service.launches.length - 1]!
      if (outcome.sessionHandle) savedSessionHandle = outcome.sessionHandle
      const resultFilePath = spec.meta.resultFilePath!
      mkdirSync(dirname(resultFilePath), { recursive: true })
      writeFileSync(resultFilePath, JSON.stringify({
        run_id: spec.meta.runId,
        exit_code: outcome.exitCode,
        cancelled: outcome.cancelled ?? false,
        timed_out: false,
        output_started: outcome.outputStarted,
        session_handle: outcome.sessionHandle ?? null,
        error: outcome.error ?? null,
        upstream_paused: outcome.upstreamPause ?? null,
        finished_at: new Date().toISOString(),
      }))
      return { runId: spec.meta.runId, pid: 1, model: 'fixture/model', result: Promise.resolve(outcome), cancel: async () => {}, subscribe: () => () => {} }
    },
  }
  return service as unknown as AgentExecutor & { launches: AgentRunSpec[] }
}
const runIds = (service: { launches: AgentRunSpec[] }) => service.launches.map(spec => spec.meta.runId)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  root = mkdtempSync(join(tmpdir(), 'upstream-pause-'))
  dir = join(root, 'stage')
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi-agent'))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

const signal = () => new AbortController().signal
const failed: AgentRunOutcome = {
  status: 'failed',
  finalText: '',
  exitCode: 1,
  sessionHandle: 'pi-session',
  model: 'fixture/model',
  reasoningEffort: 'low',
  outputStarted: true,
  timedOut: false,
  cancelled: false,
  error: 'HTTP 429 quota exceeded',
  upstreamPause: quota(1, Date.now()),
}
const passed: AgentRunOutcome = { ...failed, status: 'completed', exitCode: 0, error: undefined, upstreamPause: undefined }

it('keeps the ticket Bot turn open on a quota error and resumes it on the same session once the wait is over', async () => {
  const start = Date.now()
  const service = runtime([failed])
  const spec = {
    modelChain: ['fixture/model'],
    cwd: root,
    systemPrompt: 'You are the ticket bot.',
    systemPromptMode: 'replace' as const,
    tools: { customTools: [{ name: 'read' }] },
    retention: 'keep' as const,
    meta: { runId: 'turn-1', workspace: root, owner: { kind: 'ticket-bot' as const, ref: 'APP-1' } },
  }
  const session = { dir: join(dir, 'pi'), seeded: false }
  const rotate = () => { throw new Error('A paused turn keeps its session') }
  expect(await runTicketStage(service, spec, dir, session, () => 'Review the candidate', rotate, signal())).toMatchObject({ pause: { count: 1 } })
  expect(runIds(service)).toEqual(['turn-1'])
  vi.setSystemTime(start + 59_000)
  const restarted = runtime([passed], { 'turn-1': join(dir, 'result.json') })
  expect(await runTicketStage(restarted, spec, dir, session, () => 'Review the candidate', rotate, signal())).toMatchObject({ pause: { count: 1 }, id: 'pi-session' })
  expect(runIds(restarted)).toEqual([])
  vi.setSystemTime(start + 60_000)
  expect(await runTicketStage(restarted, spec, dir, session, () => 'Review the candidate', rotate, signal()))
    .toMatchObject({ answer: '', id: 'pi-session', error: undefined })
  expect(restarted.launches[0]).toMatchObject({
    sessionHandle: 'pi-session',
    upstreamPauses: 1,
    meta: { runId: 'turn-1', resultFilePath: join(dir, 'result-r1.json') },
  })
})
