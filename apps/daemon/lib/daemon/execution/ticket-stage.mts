import { mkdir, readFile } from 'node:fs/promises'
import { ifSessionFile, sessionLines } from './session-io.mts'
import { join } from 'node:path'
import { TicketError } from '../../core/ticket/types.mts'
import { runUpstreamPause, savedUpstreamPause } from './upstream-pause.mts'
import { assistantText, launchForAnswer, piSessionMessages } from './pi-answer.mts'
import { PiRuntimeError, type PiLaunchSpec, type PiRuntimeService } from './pi-runtime-service.mts'
import { ownerAlive, type RunRecord } from './run-registry.mts'
import { findPiSession, piSessionContainsUserPrompt } from './session-repair.mts'

export function stageInterrupted(): TicketError {
  return new TicketError('interrupted', 'The ticket stage was interrupted and can resume.')
}

export function isStageInterrupted(error: unknown): boolean {
  return error instanceof TicketError && error.code === 'interrupted' || error instanceof PiRuntimeError &&
    ['pi_run_interrupted', 'pi_runtime_closed', 'pi_run_active'].includes(error.code)
}

async function turnState(path: string | undefined, marker: string) {
  let id: string | undefined
  let injected = false
  let lastMessage
  if (path) for await (const { data } of sessionLines(path)) {
    let entry
    try { entry = JSON.parse(data.toString('utf8')) } catch { continue }
    if (!id && entry?.type === 'session') id = entry.id
    if (entry?.type !== 'message') continue
    const message = entry.message
    if (message?.role === 'user' && JSON.stringify(message.content)?.includes(marker)) injected = true
    lastMessage = message
  }
  return { id, injected, lastMessage }
}

/** The last assistant text after the user message that opened this turn, or '' when the session does not hold the turn. */
async function lastAnswer(cwd: string, session: RunRecord['session'], marker: string): Promise<string> {
  let opened = false
  let answer = ''
  for await (const message of piSessionMessages(await findPiSession(cwd, session))) {
    if (message.role === 'user' && JSON.stringify(message.content)?.includes(marker)) { opened = true; answer = '' }
    if (opened && message.role === 'assistant') answer = assistantText(message)?.trim() ?? ''
  }
  return answer
}

type StageSpec = Omit<PiLaunchSpec, 'prompt' | 'bot' | 'resultFilePath'> & {
  workspace: string
  bot: Omit<NonNullable<PiLaunchSpec['bot']>, 'sessionDir'>
}

type Session = { dir: string; id?: string; seeded: boolean }

function sessionRefused(error: string | undefined): boolean {
  return /(?:invalid pi session|corrupt(?:ed)? session|session (?:file )?(?:not found|could not be loaded)|cannot open resumed session)/i.test(error ?? '')
}

/** Resume a logical turn from its journaled result or the active pi transcript. */
export async function runTicketStage(runtime: PiRuntimeService, spec: StageSpec, dir: string, session: Session,
  promptFor: (resuming: boolean) => string | Promise<string>, rotate: () => Session | Promise<Session>, signal: AbortSignal) {
  const { workspace, runId, cwd, bot } = spec
  const marker = `[ticket-trigger-batch ${runId}]`
  const hasInput = async (dir: string, id?: string) => {
    const path = await findPiSession(cwd, { dir, id })
    try { return !!path && await piSessionContainsUserPrompt(path, marker) } catch { return false }
  }
  signal.throwIfAborted()
  let previous = await runtime.runRecord(workspace, runId)
  if (previous?.state === 'starting' || previous?.state === 'running') {
    if (await ownerAlive(previous)) throw stageInterrupted()
    await runtime.recoverOrphans()
    previous = await runtime.runRecord(workspace, runId)
    if (previous?.state === 'starting' || previous?.state === 'running') throw stageInterrupted()
  }
  let version = previous ? Number(/-r(\d+)\.json$/.exec(previous.result_file)?.[1] ?? 0) + 1 : 0
  let truncate = false
  let upstreamPauses = 0
  const rawResult = previous?.session.dir === session.dir ? await ifSessionFile(() => readFile(previous!.result_file, 'utf8')) : undefined
  if (previous && rawResult !== undefined) {
    const result = JSON.parse(rawResult)
    const pause = savedUpstreamPause(result)
    if (pause) {
      if (Date.now() < Date.parse(pause.resume_after)) return { pause, id: result.pi_session_id }
      upstreamPauses = pause.count
    } else if (!result.cancelled && !result.output_started && sessionRefused(result.error)) {
      if (previous.repair_mode === 'session' && previous.can_truncate) truncate = true
      else if (previous.repair_mode) session = await rotate()
    } else if (!result.cancelled) {
      const id = result.pi_session_id ?? session.id
      const error = result.error || (result.timed_out ? 'The ticket bot timed out.' : result.exit_code !== 0 ? 'The ticket bot failed.' : undefined)
      return { answer: await lastAnswer(cwd, { dir: session.dir, id }, marker), id, error, injected: !error || await hasInput(session.dir, id) }
    }
  }
  const interrupt = () => { void runtime.interrupt(runId).catch(console.warn) }
  signal.addEventListener('abort', interrupt, { once: true })
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      signal.throwIfAborted()
      const interrupted = previous?.session.dir === session.dir
      const id = session.id ?? (interrupted ? previous?.session.id : undefined)
      const path = await findPiSession(cwd, { dir: session.dir, id })
      let tail: Awaited<ReturnType<PiRuntimeService['repairSession']>>
      if (path || (session.seeded && id)) {
        try { tail = await runtime.repairSession(workspace, runId, cwd, { dir: session.dir, id }, truncate) }
        catch (error) { console.warn('Could not repair the ticket bot session tail', error) }
        if (!tail) {
          session = await rotate()
          truncate = false
          continue
        }
      }
      const { id: storedId, injected, lastMessage } = await turnState(path, marker)
      signal.throwIfAborted()
      if (injected && lastMessage?.role === 'assistant' && lastMessage.stopReason === 'stop') {
        return { answer: assistantText(lastMessage)?.trim() ?? '', id: storedId ?? id, injected: true }
      }
      const suffix = version ? `-r${version}` : ''
      const prompt = await promptFor(injected)
      await mkdir(session.dir, { recursive: true, mode: 0o700 })
      signal.throwIfAborted()
      const { handle, answerText } = await launchForAnswer(runtime, { ...spec, prompt, upstreamPauses,
        bot: { ...bot, sessionDir: session.dir }, resumeSessionId: storedId ?? (path && id),
        env: { ...spec.env, WRENYARD_TICKET_BOT_CONTEXT: join(session.dir, 'context.json') },
        repairMode: tail ? (truncate ? 'session-truncated' : 'session') : undefined, canTruncate: tail?.canTruncate,
        resultFilePath: join(dir, `result${suffix}.json`),
      })
      if (signal.aborted) await runtime.interrupt(runId)
      const run = await handle.wait()
      signal.throwIfAborted()
      if (run.cancelReason === 'shutdown' || run.cancelReason === 'pause') throw stageInterrupted()
      const pause = runUpstreamPause(run, upstreamPauses)
      if (pause) return { pause, id: run.piSessionId ?? id }
      // A rejection of the session itself must survive tail repair to rotate it.
      if (path && !run.outputStarted && sessionRefused(run.error)) {
        if (!truncate && tail?.canTruncate) truncate = true
        else { session = await rotate(); truncate = false }
        previous = await runtime.runRecord(workspace, runId)
        version++
        continue
      }
      const sessionId = run.piSessionId ?? storedId ?? id
      const error = run.error || (run.cancelled || run.timedOut || run.exitCode ? 'The ticket bot did not complete its turn.' : undefined)
      return { answer: answerText(), id: sessionId, error, injected: !error || await hasInput(session.dir, sessionId) }
    }
    throw new Error('Could not open the ticket bot session after repair.')
  } finally { signal.removeEventListener('abort', interrupt) }
}
