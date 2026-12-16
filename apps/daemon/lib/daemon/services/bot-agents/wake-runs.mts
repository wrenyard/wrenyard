import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assistantText, launchForAnswer, piSessionMessages } from '../../execution/pi-answer.mts'
import type { PiLaunchSpec, PiRuntimeService } from '../../execution/pi-runtime-service.mts'
import { runFileName, type RunRecord } from '../../execution/run-registry.mts'
import { findPiSession } from '../../execution/session-repair.mts'

export type WakeRuntime = Pick<PiRuntimeService, 'launch' | 'cancel' | 'interrupt' | 'runRecord' | 'repairSession' | 'toolEffects' | 'acknowledge' | 'recoverOrphans'>

export interface WakeFlight {
  run_id: string
  started_at: string
  attempt: number
  prompt?: string
  finished?: true
}

export function wakeRunId(wakeId: string, attempt: number): string {
  return attempt === 0 ? wakeId : `${wakeId}-r${attempt}`
}

function files(dir: string, runId: string) {
  return { resultFilePath: join(dir, runFileName(runId), 'result.json') }
}

export async function readRunFile(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export interface SavedResult {
  exit_code: number
  pi_session_id?: string | null
  started_at?: string
  finished_at?: string
  timed_out: boolean
  cancelled: boolean
  cancel_reason: string | null
  error: string | null
  model?: string
  output_started: boolean
}

/** The last assistant message Pi saved for a run that started at `startedAt`. The turn is finished when it ended without an error. */
export async function savedTurn(cwd: string, session: RunRecord['session'], startedAt: string) {
  const since = Date.parse(startedAt)
  let last
  let lastMessageAt: number | undefined
  for await (const message of piSessionMessages(await findPiSession(cwd, session))) {
    lastMessageAt = message.timestamp
    if (message.role === 'assistant' && (message.timestamp ?? 0) >= since) last = message
  }
  return { answer: assistantText(last)?.trim() ?? '', model: last?.model, lastMessageAt,
    finished: !!last && !last.errorMessage && (last.stopReason === 'stop' || last.stopReason === 'length') }
}

/** Resume the Pi session while keeping the wake's original tool effect keys. */
export async function runChannelTurn(runtime: WakeRuntime, spec: PiLaunchSpec & { workspace: string; bot: NonNullable<PiLaunchSpec['bot']> },
  runsDir: string, previous: WakeFlight | undefined, checkpoint: (flight: WakeFlight) => Promise<void>,
  onLaunch: (runId: string, model: string) => Promise<void>, stopped: () => boolean) {
  const wakeId = spec.runId
  const { workspace, cwd } = spec
  let attempt = previous?.attempt ?? -1
  let prior = previous && await runtime.runRecord(workspace, previous.run_id)
  // Reuse the last checkpoint's run ID if the daemon stopped before registration.
  if (previous && !prior) attempt--
  for (let index = attempt; !prior && index >= 0; index--) prior = await runtime.runRecord(workspace, wakeRunId(wakeId, index))
  const saved = prior && await readRunFile(prior.result_file)
  const result: SavedResult | undefined = saved ? JSON.parse(saved) : undefined
  let rejected = !!(prior?.repair_mode && result?.output_started === false && result.error && !result.cancelled && !result.timed_out)
  if (prior && result && result.cancel_reason !== 'shutdown' && !rejected) {
    return { exitCode: result.exit_code, timedOut: result.timed_out, cancelled: result.cancelled, error: result.error, model: result.model,
      answer: result.exit_code === 0 && !result.cancelled && !result.error ? (await savedTurn(cwd, prior.session, prior.started_at)).answer : '' }
  }
  if (prior && !rejected) {
    // Pi may have finished before Wrenyard wrote the result file or sent the reply.
    const { answer, finished, model } = await savedTurn(cwd, prior.session, prior.started_at)
    if (finished) return { exitCode: 0, timedOut: false, cancelled: false, answer, model }
  }

  while (!stopped()) {
    let mode: PiLaunchSpec['repairMode']
    let canTruncate = false
    let notes: string[] = []
    if (previous && prior && (!rejected || prior.repair_mode === 'session' && prior.can_truncate)) {
      const session = prior.session
      try {
        const repair = await runtime.repairSession(workspace, wakeId, cwd, session, rejected)
        if (repair) {
          mode = rejected ? 'session-truncated' : 'session'
          canTruncate = repair.canTruncate
          notes = repair.notes
        }
      } catch { /* Start a fresh session if the interrupted one cannot be read. */ }
    }
    const runId = wakeRunId(wakeId, ++attempt)
    await checkpoint({ run_id: runId, started_at: new Date().toISOString(), attempt, prompt: spec.prompt })
    if (stopped()) break
    const recovery = previous && [
      'Wrenyard stopped while you were handling this Bot wake. Continue processing it. Completed tools are recorded in the conversation when available. Check the current state before repeating actions with side effects.',
      ...notes,
    ].join('\n')
    const session = mode ? prior?.session : undefined
    const { handle, answerText } = await launchForAnswer(runtime, { ...spec, ...files(runsDir, runId), runId,
      prompt: recovery ? `${recovery}\n\n${spec.prompt}` : spec.prompt,
      bot: { ...spec.bot, sessionDir: session?.dir ?? spec.bot.sessionDir, freshSession: !mode },
      resumeSessionId: session?.id, repairMode: mode, canTruncate,
    })
    await onLaunch(runId, handle.model)
    if (stopped()) await runtime.interrupt(runId)
    const outcome = await handle.wait()
    rejected = !!(mode && !outcome.outputStarted && outcome.error && !outcome.cancelled && !outcome.timedOut)
    if (!rejected) return { ...outcome, answer: answerText() }
    prior = await runtime.runRecord(workspace, runId)
    previous = { run_id: runId, started_at: new Date().toISOString(), attempt }
  }
  throw new Error('Bot turn interrupted by Wrenyard shutdown')
}
