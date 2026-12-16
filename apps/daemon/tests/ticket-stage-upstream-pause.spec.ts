import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runTicketStage } from '../lib/daemon/execution/ticket-stage.mts'
import type { PiLaunchSpec, PiRunResult, PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'

// Source: upstream quota pause and auto-resume spec. Pi is the only double: it ends its first run with a quota error.

const quota = (count: number, now: number) => ({ reason: 'upstream_paused' as const, pause_kind: 'upstream_quota' as const, pause_detail: 'HTTP 429',
  paused_at: new Date(now).toISOString(), resume_after: new Date(now + 60_000 * count).toISOString(), count })
let root: string
let dir: string

/** The launcher records each run, writes its result file like the runtime does and answers with the scripted outcome. */
function runtime(outcomes: PiRunResult[], results: Record<string, string> = {}) {
  const service = {
    launches: [] as PiLaunchSpec[],
    runRecord: (_workspace: string, runId: string) => runId in results ? { state: 'finished', started_at: new Date().toISOString(),
      session: { id: 'pi-session', dir: join(dir, 'pi') }, result_file: results[runId] } : undefined,
    repairSession: () => ({ notes: [], canTruncate: false }),
    launch: async (spec: PiLaunchSpec) => {
      service.launches.push(spec)
      const outcome = outcomes[service.launches.length - 1]!
      mkdirSync(dirname(spec.resultFilePath), { recursive: true })
      // Like pi, the run keeps its session file in the directory it was told to.
      if (spec.bot?.sessionDir && outcome.piSessionId) {
        mkdirSync(spec.bot.sessionDir, { recursive: true })
        writeFileSync(join(spec.bot.sessionDir, `2026-01-01T00-00-00-000Z_${outcome.piSessionId}.jsonl`),
          JSON.stringify({ type: 'session', version: 3, id: outcome.piSessionId }) + '\n')
      }
      writeFileSync(spec.resultFilePath, JSON.stringify({ run_id: spec.runId, exit_code: outcome.exitCode, cancelled: outcome.cancelled ?? false,
        timed_out: false, output_started: outcome.outputStarted, pi_session_id: outcome.piSessionId ?? null, error: outcome.error ?? null,
        upstream_paused: outcome.upstreamPause ?? null, finished_at: new Date().toISOString() }))
      return { runId: spec.runId, pid: 1, model: 'fixture/model', wait: async () => outcome, kill: async () => {}, subscribe: () => () => {} }
    },
  }
  return service as unknown as PiRuntimeService & { launches: PiLaunchSpec[] }
}
const runIds = (service: { launches: PiLaunchSpec[] }) => service.launches.map(spec => spec.runId)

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

const bot = () => ({ extension: join(root, 'ext.mjs'), tools: ['read'], system: 'You are the ticket bot.', sessionDir: join(dir, 'pi') })
const signal = () => new AbortController().signal
const failed: PiRunResult = { exitCode: 1, piSessionId: 'pi-session', model: 'fixture/model', reasoningEffort: 'low',
  outputStarted: true, timedOut: false, cancelled: false, error: 'HTTP 429 quota exceeded', upstreamPause: quota(1, Date.now()) }
const passed: PiRunResult = { ...failed, exitCode: 0, error: undefined, upstreamPause: undefined }

it('keeps the ticket Bot turn open on a quota error and resumes it on the same session once the wait is over', async () => {
  const start = Date.now()
  const service = runtime([failed])
  const spec = { runId: 'turn-1', workspace: root, role: 'bots' as const, cwd: root, prompt: 'unused',
    owner: { kind: 'ticket-bot' as const, ref: 'APP-1' }, bot: bot() }
  const session = { dir: bot().sessionDir, seeded: false }
  const rotate = () => { throw new Error('A paused turn keeps its session') }
  expect(await runTicketStage(service, spec, dir, session, () => 'Review the candidate', rotate, signal())).toMatchObject({ pause: { count: 1 } })
  expect(runIds(service)).toEqual(['turn-1'])
  // Before the deadline the saved pause answers without a launch, also after a daemon restart that reads the result file again.
  vi.setSystemTime(start + 59_000)
  const restarted = runtime([passed], { 'turn-1': join(dir, 'result.json') })
  expect(await runTicketStage(restarted, spec, dir, session, () => 'Review the candidate', rotate, signal())).toMatchObject({ pause: { count: 1 }, id: 'pi-session' })
  expect(runIds(restarted)).toEqual([])
  vi.setSystemTime(start + 60_000)
  expect(await runTicketStage(restarted, spec, dir, session, () => 'Review the candidate', rotate, signal()))
    .toMatchObject({ answer: '', id: 'pi-session', error: undefined })
  expect(restarted.launches[0]).toMatchObject({ runId: 'turn-1', resumeSessionId: 'pi-session', upstreamPauses: 1, resultFilePath: join(dir, 'result-r1.json') })
})
