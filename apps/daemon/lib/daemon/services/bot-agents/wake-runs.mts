import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runFileName, type AgentExecutor, type AgentRunSpec } from '../../execution/index.mts'

export type WakeRuntime = Pick<
  AgentExecutor,
  'run' | 'cancel' | 'interrupt' | 'runRecord' | 'prepareResume' | 'inspectSessionTurn' | 'toolEffects' | 'acknowledge' | 'recoverOrphans'
> & {
  pause?: AgentExecutor['pause']
  subscribe?: AgentExecutor['subscribe']
  subscribeAgentEvents?: AgentExecutor['subscribeAgentEvents']
}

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
  const runDir = join(dir, runFileName(runId))
  return { resultFilePath: join(runDir, 'result.json'), eventsLog: join(runDir, 'events.jsonl') }
}

export async function readRunFile(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export interface SavedResult {
  exit_code: number
  session_handle?: string | null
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

export type ChannelTurnSpec = AgentRunSpec & {
  readonly meta: AgentRunSpec['meta'] & { readonly workspace: string }
  readonly session: NonNullable<AgentRunSpec['session']> & { readonly storageDir: string }
}

/** Resume a durable channel bot turn through the domain-agnostic `AgentExecutor` facade. */
export async function runChannelTurn(
  runtime: WakeRuntime,
  spec: ChannelTurnSpec,
  runsDir: string,
  previous: WakeFlight | undefined,
  checkpoint: (flight: WakeFlight) => Promise<void>,
  onLaunch: (runId: string, model: string) => Promise<void>,
  stopped: () => boolean,
) {
  const wakeId = spec.meta.runId
  const { workspace } = spec.meta
  const { cwd } = spec
  let attempt = previous?.attempt ?? -1
  let prior = previous && await runtime.runRecord(workspace, previous.run_id)
  // Reuse the last checkpoint's run ID if the daemon stopped before registration.
  if (previous && !prior) attempt--
  for (let index = attempt; !prior && index >= 0; index--) prior = await runtime.runRecord(workspace, wakeRunId(wakeId, index))
  const saved = prior && await readRunFile(prior.result_file)
  const result: SavedResult | undefined = saved ? JSON.parse(saved) : undefined
  let rejected = !!(prior?.repair_mode && result?.output_started === false && result.error && !result.cancelled && !result.timed_out)
  if (prior && result && result.cancel_reason !== 'shutdown' && !rejected) {
    const inspected = result.exit_code === 0 && !result.cancelled && !result.error
      ? await runtime.inspectSessionTurn({
          workspace,
          runId: prior.run_id,
          cwd,
          sessionHandle: prior.session.id,
          storageDir: prior.session.dir ?? spec.session.storageDir,
          storageMode: 'direct',
          since: prior.started_at,
          resultFile: prior.result_file,
          eventsLog: prior.events_log,
          model: result.model,
        })
      : undefined
    return {
      exitCode: result.exit_code,
      timedOut: result.timed_out,
      cancelled: result.cancelled,
      cancelReason: result.cancel_reason ?? undefined,
      error: result.error,
      model: result.model,
      answer: inspected?.finalText ?? '',
    }
  }
  if (prior && !rejected) {
    // The agent may have finished before Wrenyard wrote the result file or sent the reply.
    const inspected = await runtime.inspectSessionTurn({
      workspace,
      runId: prior.run_id,
      cwd,
      sessionHandle: prior.session.id,
      storageDir: prior.session.dir ?? spec.session.storageDir,
      storageMode: 'direct',
      since: prior.started_at,
      resultFile: prior.result_file,
      eventsLog: prior.events_log,
      model: result?.model,
    })
    if (inspected.completed) {
      return { exitCode: 0, timedOut: false, cancelled: false, answer: inspected.finalText, model: inspected.model }
    }
  }

  while (!stopped()) {
    let mode: 'session' | 'session-truncated' | undefined
    let canTruncate = false
    let notes: readonly string[] = []
    if (previous && prior && !spec.session.fresh && (!rejected || prior.repair_mode === 'session' && prior.can_truncate)) {
      try {
        const repair = await runtime.prepareResume({
          workspace,
          runId: wakeId,
          cwd,
          sessionHandle: prior.session.id,
          storageDir: prior.session.dir ?? spec.session.storageDir,
          storageMode: 'direct',
          truncate: rejected,
          resultFile: prior.result_file,
          eventsLog: prior.events_log,
          model: result?.model,
        })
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
    const sessionHandle = mode ? prior?.session.id : undefined
    const storageDir = (mode ? prior?.session.dir : undefined) ?? spec.session.storageDir
    const runFiles = files(runsDir, runId)
    const handle = await runtime.run({
      ...spec,
      prompt: recovery ? `${recovery}\n\n${spec.prompt}` : spec.prompt,
      ...(sessionHandle ? { sessionHandle } : {}),
      session: {
        ...spec.session,
        storageDir,
        storageMode: 'direct',
        continueLatest: true,
        fresh: !mode,
        ...(sessionHandle ? { handle: sessionHandle } : {}),
        repairMode: mode,
        canTruncate,
      },
      meta: {
        ...spec.meta,
        runId,
        eventsLog: runFiles.eventsLog,
        resultFilePath: runFiles.resultFilePath,
      },
    })
    await onLaunch(runId, handle.model)
    if (stopped()) await runtime.interrupt(runId)
    const outcome = await handle.result
    rejected = !!(mode && !outcome.outputStarted && outcome.error && !outcome.cancelled && !outcome.timedOut)
    if (!rejected) return { ...outcome, answer: outcome.finalText }
    prior = await runtime.runRecord(workspace, runId)
    previous = { run_id: runId, started_at: new Date().toISOString(), attempt }
  }
  throw new Error('Bot turn interrupted by Wrenyard shutdown')
}
