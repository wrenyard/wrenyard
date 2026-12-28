import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { AgentExecutor, AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { upstreamPause } from '../lib/daemon/execution/upstream-pause.mts'
import { PlannerSessions } from '../lib/daemon/services/planner-session.mts'

// Source: upstream quota pause and auto-resume spec. A paused planner keeps its session handle and remaining time budget.
const start = Date.UTC(2026, 0, 1, 12)
const minute = 60_000
let root: string

beforeEach(() => {
  vi.useFakeTimers({ now: start, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  root = mkdtempSync(join(tmpdir(), '.planner-pause-'))
  vi.stubEnv('WRENYARD_STATE_HOME', root)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function harness(failures = 1) {
  const sessionId = randomUUID()
  const key = TicketBoard.run(root, false, board => {
    const { key } = board.create({ type: 'story', title: 'Export report', project: 'reports', status: 'backlog', labels: [],
      description: 'Users export the report.\n\nAcceptance criteria: a CSV file downloads.' })
    board.sync(key, 'local', undefined, 30_000, { sessionId, model: 'fixture/planner', entry: 'ui' })
    return key
  })
  const story = () => TicketBoard.readLatest(root, board => board.view(key))
  const session = async () => (await story()).sessions!.find(ref => ref.sessionId === sessionId)!
  const result = join(root, 'result.json')
  const launches: AgentRunSpec[] = []
  let done = Promise.resolve()
  const runtime = {
    runRecord: () => undefined,
    prepareResume: async () => ({ sessionHandle: 'pi-1', notes: [], canTruncate: false }),
    trackSettlement: (pending: Promise<void>) => { done = pending },
    cancel: () => {},
    run: async (spec: AgentRunSpec) => {
      launches.push(spec)
      const error = launches.length <= failures ? 'HTTP 503 overloaded' : undefined
      const pause = upstreamPause(error, spec.upstreamPauses)
      if (!error) await TicketBoard.mutateAsync(root, board => board.syncPlanned(key, 'Plan accepted', `planner:${key}`, [], sessionId))
      const exitCode = error ? 1 : 0
      writeFileSync(spec.meta.resultFilePath!, JSON.stringify({
        exit_code: exitCode,
        session_handle: 'pi-1',
        error,
        upstream_paused: pause,
        finished_at: new Date().toISOString(),
      }))
      return {
        runId: spec.meta.runId,
        model: 'fixture/planner',
        cancel: async () => {},
        subscribe: () => () => {},
        result: Promise.resolve({
          status: error ? 'failed' as const : 'completed' as const,
          finalText: '',
          exitCode,
          sessionHandle: 'pi-1',
          model: 'fixture/planner',
          outputStarted: true,
          error,
          upstreamPause: pause,
          timedOut: false,
          cancelled: false,
        }),
      }
    },
  }
  function schedule() {
    const planners = new PlannerSessions(root, new ProjectManager({ workspaceRoot: root }), runtime as unknown as AgentExecutor,
      () => ({ dir: root, runId: `planner-${sessionId}`, result }), hostname)
    planners.bind({ invoke: async () => { throw new Error('Unexpected RPC') } })
    planners.schedule(key, sessionId)
    return planners
  }
  async function waitForPause(count: number) {
    for (let i = 0; i < 500; i++) {
      const ref = await session()
      if (ref.planner?.pause?.count === count) return ref.planner
      expect(['queued', 'running']).toContain(ref.status)
      await new Promise(resolve => setImmediate(resolve))
    }
    throw new Error(`Planner did not reach pause ${count}`)
  }
  return { key, sessionId, story, session, result, launches, schedule, waitForPause, settled: () => done }
}

it('keeps both deadlines open across repeated waits longer than the entire Story budget', async () => {
  const { story, session, launches, schedule, waitForPause, settled } = harness(2)
  schedule()
  for (const [count, elapsed, delay] of [[1, 0, minute], [2, minute, 2 * minute]] as const) {
    const paused = await waitForPause(count)
    const resume = start + elapsed + delay
    expect(paused.pause).toMatchObject({ reason: 'upstream_paused', count, resume_after: new Date(resume).toISOString() })
    expect(Date.parse(paused.deadline)).toBe(resume + 30_000)
    expect((await story()).sync_round!.deadline_at).toBe(paused.deadline)
    await vi.advanceTimersByTimeAsync(delay - 1)
    expect((await session()).status).toBe('running')
    expect((await story()).syncState).toBe('syncing')
    expect(launches).toHaveLength(count)
    await vi.advanceTimersByTimeAsync(1)
  }
  await settled()
  expect(launches.map(run => run.sessionHandle)).toEqual([undefined, 'pi-1', 'pi-1'])
  expect(launches.map(run => run.timeoutMs)).toEqual([30_000, 30_000, 30_000])
  expect((await session()).status).toBe('completed')
  const done = await story()
  expect(done.syncState).toBeUndefined()
  expect(done.history).toContainEqual(expect.objectContaining({ summary: 'Sync round completed', reason: 'Plan accepted' }))
})

it.each(['result', 'checkpoint'])('recovers the %s after restart and extends the deadlines only once', async source => {
  const { key, sessionId, story, session, result, launches, schedule, waitForPause, settled } = harness(source === 'result' ? 0 : 1)
  if (source === 'result') {
    TicketBoard.run(root, false, board => board.updateSession(key, { sessionId, status: 'running' }, 'session'))
    writeFileSync(result, JSON.stringify({ exit_code: 1, error: 'HTTP 503', session_handle: 'pi-1', finished_at: new Date().toISOString() }))
  } else {
    const first = schedule()
    await waitForPause(1)
    await first.pause()
  }
  vi.setSystemTime(start + minute)
  schedule()
  await settled()
  expect(launches.at(-1)).toMatchObject({ sessionHandle: 'pi-1', timeoutMs: 30_000, upstreamPauses: 1 })
  const completed = await session()
  expect(completed.status).toBe('completed')
  expect(completed.planner!.pause).toBeUndefined()
  expect((await story()).syncState).toBeUndefined()
})
