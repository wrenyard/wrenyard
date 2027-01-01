import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TicketError } from '../../core/ticket/types.mts'
import {
  AgentExecutorError,
  ifSessionFile,
  isSessionRefusedError,
  ownerAlive,
  runUpstreamPause,
  savedUpstreamPause,
  type AgentExecutor,
  type AgentRunSpec,
} from '../execution/index.mts'

export function stageInterrupted(): TicketError {
  return new TicketError('interrupted', 'The ticket stage was interrupted and can resume.')
}

export function isStageInterrupted(error: unknown): boolean {
  return error instanceof TicketError && error.code === 'interrupted'
    || error instanceof AgentExecutorError
      && ['run_interrupted', 'runtime_closed', 'run_active'].includes(error.code)
}

export type StageSpec = Omit<AgentRunSpec, 'prompt' | 'session' | 'sessionHandle' | 'upstreamPauses' | 'meta'> & {
  readonly meta: Omit<AgentRunSpec['meta'], 'resultFilePath' | 'eventsLog'> & {
    readonly workspace: string
  }
}

export type StageSession = { dir: string; id?: string; seeded: boolean }

/**
 * Resume a logical ticket-bot turn from its journaled result or the active
 * execution session via the domain-agnostic `AgentExecutor` surface.
 */
export async function runTicketStage(
  executor: Pick<AgentExecutor, 'run' | 'interrupt' | 'runRecord' | 'recoverOrphans' | 'prepareResume' | 'inspectSessionTurn'>,
  spec: StageSpec,
  dir: string,
  session: StageSession,
  promptFor: (resuming: boolean) => string | Promise<string>,
  rotate: () => StageSession | Promise<StageSession>,
  signal: AbortSignal,
) {
  const { workspace, runId } = spec.meta
  const { cwd } = spec
  const marker = `[ticket-trigger-batch ${runId}]`
  const inspect = (storageDir: string, sessionHandle?: string, resultFile?: string, eventsLog?: string) =>
    executor.inspectSessionTurn({
      workspace,
      runId,
      cwd,
      sessionHandle,
      storageDir,
      storageMode: 'direct',
      promptMarker: marker,
      ...(resultFile ? { resultFile } : {}),
      ...(eventsLog ? { eventsLog } : {}),
    })

  signal.throwIfAborted()
  let previous = await executor.runRecord(workspace, runId)
  if (previous?.state === 'starting' || previous?.state === 'running') {
    if (await ownerAlive(previous)) throw stageInterrupted()
    await executor.recoverOrphans()
    previous = await executor.runRecord(workspace, runId)
    if (previous?.state === 'starting' || previous?.state === 'running') throw stageInterrupted()
  }
  let version = previous ? Number(/-r(\d+)\.json$/.exec(previous.result_file)?.[1] ?? 0) + 1 : 0
  let truncate = false
  let upstreamPauses = 0
  const rawResult = previous?.session.dir === session.dir ? await ifSessionFile(() => readFile(previous!.result_file, 'utf8')) : undefined
  if (previous && rawResult !== undefined) {
    const result = JSON.parse(rawResult)
    const savedHandle: string | undefined = result.session_handle ?? result.pi_session_id ?? undefined
    const pause = savedUpstreamPause(result)
    if (pause) {
      if (Date.now() < Date.parse(pause.resume_after)) return { pause, id: savedHandle }
      upstreamPauses = pause.count
    } else if (!result.cancelled && !result.output_started && isSessionRefusedError(result.error)) {
      if (previous.repair_mode === 'session' && previous.can_truncate) truncate = true
      else if (previous.repair_mode) session = await rotate()
    } else if (!result.cancelled) {
      const id = savedHandle ?? session.id
      const error = result.error || (result.timed_out ? 'The ticket bot timed out.' : result.exit_code !== 0 ? 'The ticket bot failed.' : undefined)
      const inspected = await inspect(session.dir, id, previous.result_file, previous.events_log)
      return { answer: inspected.finalText, id, error, injected: !error || inspected.promptInjected }
    }
  }
  const interrupt = () => { void executor.interrupt(runId).catch(console.warn) }
  signal.addEventListener('abort', interrupt, { once: true })
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      signal.throwIfAborted()
      const interrupted = previous?.session.dir === session.dir
      const id = session.id ?? (interrupted ? previous?.session.id : undefined)
      const inspectedBefore = await inspect(session.dir, id, previous?.result_file, previous?.events_log)
      const hasExistingSession = Boolean(inspectedBefore.sessionHandle || (session.seeded && id))
      let tail: Awaited<ReturnType<AgentExecutor['prepareResume']>>
      if (hasExistingSession) {
        try {
          tail = await executor.prepareResume({
            workspace,
            runId,
            cwd,
            sessionHandle: inspectedBefore.sessionHandle ?? id,
            storageDir: session.dir,
            storageMode: 'direct',
            truncate,
            ...(previous?.result_file ? { resultFile: previous.result_file } : {}),
            ...(previous?.events_log ? { eventsLog: previous.events_log } : {}),
          })
        } catch (error) {
          console.warn('Could not repair the ticket bot session tail', error)
        }
        if (!tail) {
          session = await rotate()
          truncate = false
          continue
        }
      }
      const { sessionHandle: storedId, promptInjected: injected, completed, finalText } = await inspect(
        session.dir,
        tail?.sessionHandle ?? id,
        previous?.result_file,
        previous?.events_log,
      )
      signal.throwIfAborted()
      if (injected && completed) {
        return { answer: finalText, id: storedId ?? id, injected: true }
      }
      const suffix = version ? `-r${version}` : ''
      const prompt = await promptFor(injected)
      await mkdir(session.dir, { recursive: true, mode: 0o700 })
      signal.throwIfAborted()
      const resumeHandle = storedId ?? (hasExistingSession ? id : undefined)
      const handle = await executor.run({
        ...spec,
        prompt,
        overflowPromptPrefix: marker,
        upstreamPauses,
        sessionHandle: resumeHandle,
        session: {
          handle: resumeHandle,
          storageDir: session.dir,
          storageMode: 'direct',
          continueLatest: true,
          repairMode: tail ? (truncate ? 'session-truncated' : 'session') : undefined,
          canTruncate: tail?.canTruncate,
        },
        tools: {
          ...spec.tools,
          contextUsageFile: join(session.dir, 'context.json'),
        },
        env: { ...spec.env, WRENYARD_TICKET_BOT_CONTEXT: join(session.dir, 'context.json') },
        meta: {
          ...spec.meta,
          resultFilePath: join(dir, `result${suffix}.json`),
        },
      })
      if (signal.aborted) await executor.interrupt(runId)
      const outcome = await handle.result
      signal.throwIfAborted()
      if (outcome.cancelReason === 'shutdown' || outcome.cancelReason === 'pause') throw stageInterrupted()
      const pause = runUpstreamPause(outcome, upstreamPauses)
      if (pause) return { pause, id: outcome.sessionHandle ?? id }
      // A rejection of the session itself must survive tail repair to rotate it.
      if (hasExistingSession && !outcome.outputStarted && isSessionRefusedError(outcome.error)) {
        if (!truncate && tail?.canTruncate) truncate = true
        else { session = await rotate(); truncate = false }
        previous = await executor.runRecord(workspace, runId)
        version++
        continue
      }
      const sessionHandle = outcome.sessionHandle ?? storedId ?? id
      const error = outcome.error || (outcome.cancelled || outcome.timedOut || outcome.exitCode ? 'The ticket bot did not complete its turn.' : undefined)
      const injectedAfter = !error || (await inspect(session.dir, sessionHandle)).promptInjected
      return { answer: outcome.finalText, id: sessionHandle, error, injected: injectedAfter }
    }
    throw new Error('Could not open the ticket bot session after repair.')
  } finally { signal.removeEventListener('abort', interrupt) }
}
