import { hasUnpassedE2E } from '../ticket/e2e.mts'
import { workerContext, workerDeliveryPolicy, workerMediaDir } from './worker-context.mts'
import { projectEnv } from '../project/env.mts'
import { ensureWorkerTemp, workerTempEnv } from '../project/worker-temp.mts'
import { writeWorkerEvidenceExtension } from './worker-evidence-extension.mts'
import { repairWorktreeStatus, shortSha, worktreeConflictNotes, worktreeRebaseSummary, type WorktreeRebaseOutcome } from '../project/worktree-driver.mts'
import { runGit } from '../vcs/git.mts'
import { launchOfflineWorker } from './offline-worker.mts'
import { createReadStream } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { readOptionalText } from '../workspace/file-io.mts'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { isReasoningEffort } from '@wrenyard/models'
import { writeManagedBashExtension } from '../resources/managed-bash/extension.mts'
import type { PiCancelReason, PiLaunchOptions, PiLaunchSpec, PiRuntimeService } from '../../daemon/execution/pi-runtime-service.mts'
import { savedUpstreamPause } from '../../daemon/execution/upstream-pause.mts'
import { RunRegistry, type RunRecord } from '../../daemon/execution/run-registry.mts'
import { answerFromRecord, assistantText, piSessionMessages } from '../../daemon/execution/pi-answer.mts'
import { workerRunSessionFiles } from '../../daemon/execution/pi-session-transcript.mts'
import { TicketError, type Ticket } from '../ticket/types.mts'
import { TicketBoard } from '../ticket/store.mts'
import { ticketThreadBrief } from '../ticket/thread-brief.mts'
import { pidIsAlive, workerEventsCopy, workerFiles } from './state-store.mts'
import type { RuntimeTodoRecord } from './types.mts'
import { resolveWorkspaceSpecPath } from '../workspace/doc-paths.mts'
import { cleanupWorktreeProcesses } from '../resources/worktree-processes.mts'

export function workerEvidenceDir(todo: RuntimeTodoRecord): string {
  return dirname(todo.worker.result_file)
}

const workerProtocol = [
  workerDeliveryPolicy, '',
  '## Verification before committing',
  'Check the actual results of targeted verification. Do not use stubs, placeholders or hard-coded success output to satisfy a check.',
  'Address every item under Latest instructions. In your final report, state how each item was addressed or why it could not be.', '',
  '## Boundaries', 'Work only in this worktree and your temporary directory. Channel communication belongs to the channel Owner Bot.',
  'Do not merge or push. Do not change the daemon or installed app.',
  'Commit all work and leave the worktree clean.',
].join('\n')

async function workerPrompt(workspace: string, ticket: Ticket, taskContext: string, followUp?: string): Promise<string> {
  const specs = await Promise.all(ticket.spec_paths.map(path => resolveWorkspaceSpecPath(workspace, path)))
  const acceptance = ticket.acceptance
  return [
    `# ${ticket.key} ${ticket.title}`, ticket.human_input && `## Original request\n${ticket.human_input}`,
    ticket.description.trim(), taskContext, ticketThreadBrief(ticket),
    specs.length && ['## Spec paths', ...specs.map(spec => spec.path)].join('\n'),
    ticket.spec_tests.length && ['## Spec tests', ...ticket.spec_tests.map(test =>
      [test.id, test.feature, test.rule, test.rule_description, test.example, test.spec_path].filter(Boolean).join(' | '))].join('\n'),
    ticket.e2e?.length && ['## E2E acceptance', ...ticket.e2e.map(item =>
      [item.id, item.title, item.description].filter(Boolean).join(' | '))].join('\n'),
    acceptance && ['## Acceptance', `Mode: ${acceptance.mode}`,
      ...acceptance.expect_output.map(text => `Expected output: ${text}`)].filter(Boolean).join('\n'),
    followUp && `## Worker follow-up\n${followUp}`,
  ].filter(Boolean).join('\n\n')
}

/** How a paused worker continues: on its pi session, or in a fresh session over the same worktree. */
export interface WorkerResume {
  readonly sessionId?: string
  readonly notes?: string[]
  readonly message?: string
  readonly sessionDir?: string
}

const PAUSED_NOTE = 'Your run was paused.'
const INSPECT_FIRST = 'Check `git status` and `git log` first.'

/** The one line a resumed session hears about the rebase that preceded it. */
export function rebaseNotice(rebase: WorktreeRebaseOutcome): string | undefined {
  if (rebase.status === 'current') return undefined
  const target = `${rebase.branch}@${shortSha(rebase.target)}`
  if (rebase.status === 'rebased') {
    const kept = rebase.preserved ? `; ${rebase.preserved} uncommitted path${rebase.preserved === 1 ? '' : 's'} preserved` : ''
    return `[System: auto-rebased onto ${target} (${rebase.behind} new commit${rebase.behind === 1 ? '' : 's'}${kept})${worktreeConflictNotes(rebase)}.]`
  }
  const why = rebase.conflicts.length ? ` with conflicts in ${rebase.conflicts.join(', ')}` : rebase.detail ? ` (${rebase.detail})` : ''
  return `[System: automatic rebase stopped: target ${target} advanced by ${rebase.behind} commit${rebase.behind === 1 ? '' : 's'}${why}. ` +
    `The branch stays at ${shortSha(rebase.base)} with every uncommitted change intact; merge the target and resolve the conflicts in this round.]`
}

function resumePrompt(notes?: string[]): string {
  // Pi print mode needs input even with --session. Tool receipts are already on the repaired branch.
  return ['Continue.', ...(notes ?? [])].join('\n')
}

const DEGRADED_NOTE = `## Resumed run\n${PAUSED_NOTE} The worktree already holds partial work from the earlier run. ${INSPECT_FIRST} Continue from that work; do not redo or discard it.`

/** The rounds of one attempt a new session is told about. */
type RoundContext = Pick<RuntimeTodoRecord, 'id' | 'attempt' | 'worker_round'> & { worker: Pick<RuntimeTodoRecord['worker'], 'resume_count'> }

/** How the previous Worker run of this attempt ended, from its result file. */
async function previousRunEnding(key: string, todo: Pick<RoundContext, 'id' | 'attempt'>, resumeIndex: number): Promise<string | undefined> {
  if (resumeIndex <= 0) return undefined
  let result: Record<string, unknown>
  try { result = JSON.parse(await readFile(workerFiles(key, todo.id, todo.attempt, resumeIndex - 1).result_file, 'utf8')) } catch { return undefined }
  if (result.timed_out === true) return 'timed out'
  if (result.cancelled === true) return `stopped by the daemon (${String(result.cancel_reason ?? 'cancelled')})`
  if (typeof result.error === 'string' && result.error) return `failed: ${result.error.slice(0, 300)}`
  return Number.isInteger(result.exit_code) ? `exit code ${result.exit_code}` : undefined
}

/** Reopening instructions stay in the ticket thread brief, separate from the runtime history. */
async function roundHistory(ticket: Ticket, todo: RoundContext): Promise<string[]> {
  const lines = [`Worker round ${todo.worker_round ?? 0} of attempt ${todo.attempt}.`]
  const ending = await previousRunEnding(ticket.key, todo, todo.worker.resume_count ?? 0)
  if (ending) lines.push(`Previous run ended: ${ending}.`)
  const failures = ticket.history.filter(entry => entry.field === 'last_failure').slice(-3)
  if (failures.length) lines.push(`Gate failures so far: ${failures.map(entry => entry.summary).join(', ')}.`)
  const failure = ticket.meta?.last_failure
  if (failure) {
    const detail = Array.from(failure.detail).slice(0, 300).join('')
    lines.push(`Open gate failure: ${failure.code}${detail ? ` — ${detail}` : ''}${failure.conflicts?.length ? ` (conflicts: ${failure.conflicts.join(', ')})` : ''}`)
  }
  return lines
}

/**
 * `## Workspace & Worktree Live State`: what a new coding session is told about the worktree it
 * starts in. The dirty state, the branch's own commits, the earlier rounds and the rebase that
 * just ran, so it continues on the existing work instead of starting over.
 */
export async function worktreeLiveState(worktree: string, ticket: Ticket, todo: RoundContext, rebase?: WorktreeRebaseOutcome): Promise<string> {
  const git = async (...args: string[]) => (await runGit(worktree, args)).stdout.trim()
  const target = rebase && `refs/heads/${rebase.branch}`
  const [branch, currentStatus, commits, incoming, rounds] = await Promise.all([
    git('branch', '--show-current'), repairWorktreeStatus(worktree),
    git('log', '--oneline', '--no-color', '-30', ...(target ? [`${target}..HEAD`] : [])),
    // After a stopped rebase the target's own commits are still ahead of the branch.
    target && rebase?.status !== 'rebased' ? git('log', '--oneline', '--no-color', '-15', `HEAD..${target}`) : '',
    roundHistory(ticket, todo),
  ])
  // The branch header repeats the Worktree line; only paths count.
  const status = (currentStatus ?? '(git status unavailable)').split('\n').filter(line => line && !line.startsWith('##')).join('\n')
  const paths = status ? status.split('\n').length : 0
  return [
    '## Workspace & Worktree Live State',
    `Worktree: ${worktree} on branch ${branch}.`,
    ...(rebase ? [`Target: ${rebase.branch}@${shortSha(rebase.target)}.`] : []),
    paths
      ? `Dirty worktree: yes, ${paths} uncommitted path${paths === 1 ? '' : 's'}. They are earlier work on this ticket: inspect them with git status and git diff, keep them and continue on top of them. Do not discard, reset or redo them.`
      : 'Dirty worktree: no. The worktree is clean.',
    'Current git status:', status || '(clean)',
    `Current git log: ${rebase ? `branch commits not on ${rebase.branch}` : 'latest commits'}`, commits || '(none)',
    ...(incoming ? ['Target commits not in this branch:', incoming] : []),
    ...rounds,
    `Auto-rebase before this run: ${rebase ? worktreeRebaseSummary(rebase) : 'not run'}.`,
  ].join('\n')
}

/** Run id of the current worker run: `router-<todo>-<attempt>`, plus `-r<n>` after a resume. */
export function workerRunId(todo: RuntimeTodoRecord): string {
  const resume = todo.worker.resume_count ?? 0
  return `router-${todo.id}-${todo.attempt}${resume ? `-r${resume}` : ''}`
}

export async function startWorker(workspace: string, ticket: Ticket, todo: RuntimeTodoRecord, runtime?: PiRuntimeService, timeoutMs?: number, modelOverride?: string, resume?: WorkerResume, onEvent?: PiLaunchOptions['onEvent'],
  rebase?: WorktreeRebaseOutcome, beforeSpawn?: PiLaunchOptions['beforeSpawn'], reservation?: PiLaunchOptions['reservation']): Promise<number> {
  // Epics and Stories carry intent only. Coding workers run on tasks, subtasks and bugs.
  if (ticket.type === 'epic' || ticket.type === 'story') throw new TicketError('invalid_execution_target', `${ticket.key} is a ${ticket.type}; only tasks, subtasks and bugs run workers.`)
  const worktree = todo.worktree_path
  if (!worktree) throw new TicketError('missing_worktree', 'Starting a Worker requires a worktree.')
  const dir = workerEvidenceDir(todo)
  const evidence = await workerMediaDir(ticket.key, todo.id)
  const attachments = await TicketBoard.readLatest(workspace, board => board.attachmentSources(ticket.key))
  const tempDir = await ensureWorkerTemp(todo.worktree_id)
  const context = await workerContext(workspace, ticket, evidence, attachments, tempDir)
  const followUp = resume?.message
  const systemPrompt = [
    workerProtocol, context.systemPrompt,
    Boolean(todo.worker_round) && (hasUnpassedE2E(ticket) || ticket.spec_tests.some(test => test.command?.trim())) && 'An unchanged implementation can keep its existing commit.',
    !resume?.sessionId && await worktreeLiveState(worktree, ticket, todo, rebase),
    resume && !resume.sessionId && !followUp && DEGRADED_NOTE,
  ].filter(Boolean).join('\n\n')
  // A resumed session keeps its own history and only needs the rebase notice and this round's instructions.
  const prompt = resume?.sessionId
    ? [rebase && rebaseNotice(rebase), followUp || resumePrompt(resume.notes), followUp && context.taskContext].filter(Boolean).join('\n')
    : await workerPrompt(workspace, ticket, context.taskContext, followUp)
  const resumeIndex = todo.worker.resume_count ?? 0
  const promptPath = join(dir, resumeIndex ? `worker-prompt-r${resumeIndex}.md` : 'worker-prompt.md')
  await writeFile(promptPath, prompt)
  const { result_file } = todo.worker
  const effort = todo.worker.reasoning_effort
  if (!isReasoningEffort(effort)) throw new TicketError('invalid_argument', 'Unknown reasoning effort.')
  const runId = workerRunId(todo)
  todo.worker.run_id = runId
  let managedBash: PiLaunchSpec['managedBash']
  if (runtime?.managesBash) {
    const extension = join(dir, 'managed-bash.mjs')
    writeManagedBashExtension(extension)
    managedBash = { extension, owner: { ticketKey: ticket.key, todoId: todo.id } }
  }
  const evidenceExtension = join(dir, 'evidence.mjs')
  writeWorkerEvidenceExtension(evidenceExtension, evidence, (ticket.e2e ?? []).map(item => item.id), worktree)
  const spec: PiLaunchSpec = { runId, workspace, priority: ticket.priority, owner: { kind: 'worker', ref: todo.id }, role: 'worker', cwd: worktree,
    env: { ...await projectEnv(workspace, ticket.project, worktree), ...workerTempEnv(tempDir), ...context.env },
    worktreePath: worktree, systemPrompt, prompt, workerPromptPath: resume?.sessionId ? undefined : promptPath, instructions: context.skills, upstreamPauses: todo.worker.upstream_pauses,
    ...(managedBash ? { managedBash } : {}),
    workerEvidence: { extension: evidenceExtension },
    ...(resume?.sessionId ? { resumeSessionId: resume.sessionId, sessionDirectory: resume.sessionDir } : {}),
    modelOverride: runtime ? modelOverride : todo.worker.model, reasoningEffortOverride: effort, timeoutMs: runtime ? timeoutMs : undefined,
    resultFilePath: result_file }
  if (runtime) return (await runtime.launch(spec, { onEvent, beforeSpawn, reservation })).pid
  await beforeSpawn?.()
  const worker = await launchOfflineWorker(spec)
  todo.worker.host_pid = worker.hostPid
  return worker.pid
}

async function recordWorkerExit(todo: RuntimeTodoRecord) {
  const { worker } = todo
  worker.finished_at = new Date().toISOString()
  worker.exit_code = null
  try {
    const result = JSON.parse(await readFile(worker.result_file, 'utf8'))
    if (worker.run_id && result.run_id === worker.run_id) {
      worker.pi_session_id = result.pi_session_id ?? undefined
      worker.interrupted = !!result.cancelled
      worker.model = result.model
      worker.reasoning_effort = result.reasoning_effort
    }
    if (Number.isInteger(result.exit_code)) worker.exit_code = result.exit_code
    if (typeof result.finished_at === 'string' && Number.isFinite(Date.parse(result.finished_at))) worker.finished_at = result.finished_at
    return result
  } catch { /* A missing or unreadable result has no observed exit code. */ }
}

/** A run's result file, when it exists and belongs to that run. */
export async function runResult(resultFile: string, runId: string): Promise<Record<string, unknown> | undefined> {
  try {
    const result = JSON.parse(await readFile(resultFile, 'utf8')) as Record<string, unknown>
    return result.run_id === runId ? result : undefined
  } catch { return undefined }
}

/** The current run's result file, when it belongs to that run. */
export async function workerRunResult(todo: RuntimeTodoRecord): Promise<Record<string, unknown> | undefined> {
  return todo.worker.run_id ? runResult(todo.worker.result_file, todo.worker.run_id) : undefined
}

/** Pause and clean shutdown both leave a pi session that a later run can continue. */
export function isPauseResult(result: Record<string, unknown> | undefined): boolean {
  return !!savedUpstreamPause(result) || result?.cancelled === true && (result.cancel_reason === 'pause' || result.cancel_reason === 'shutdown')
}

/** Run time recorded in a result file. */
export function resultRunMs(result: Record<string, unknown>): number {
  const ms = Date.parse(String(result.finished_at)) - Date.parse(String(result.started_at))
  if (!Number.isFinite(ms) || ms <= 0) return 0
  const queued = result.bash_queued_ms
  return typeof queued === 'number' && Number.isFinite(queued) && queued > 0 ? Math.max(0, ms - queued) : ms
}

/** The runs of the current attempt of a Worker, oldest first: its first run and each resumed run. */
function attemptRuns(todo: RuntimeTodoRecord): { runId: string; resultFile: string; eventsCopy: string }[] {
  const first = `router-${todo.id}-${todo.attempt}`
  return Array.from({ length: (todo.worker.resume_count ?? 0) + 1 }, (_, resume) => ({
    runId: resume ? `${first}-r${resume}` : first,
    resultFile: workerFiles(todo.ticket_key, todo.id, todo.attempt, resume).result_file,
    eventsCopy: workerEventsCopy(todo.ticket_key, todo.id, todo.attempt, resume),
  }))
}

/**
 * What the Worker of an attempt did, as the sessions pi stored for its runs say: one turn per assistant message,
 * one tool call per call block of theirs, and the last reply. An attempt pi stored no session for, such as one
 * from before transcripts read the session, is counted from the event copies its runs kept.
 */
export async function workerFacts(todo: RuntimeTodoRecord) {
  const { worker } = todo
  const resumes = worker.resume_count ?? 0
  const runs = attemptRuns(todo)
  const stored = []
  for (const run of runs) stored.push(await workerRunSessionFiles(run, undefined, todo.worktree_path ?? undefined))
  let answer: string | null = null
  let turns = 0
  const toolCalls = new Map<string, number>()
  const countTool = (name: unknown) => {
    const tool = typeof name === 'string' ? name : 'unknown'
    toolCalls.set(tool, (toolCalls.get(tool) ?? 0) + 1)
  }
  if (stored.every((files): files is string[] => files !== undefined)) {
    // Runs that resumed one session read it once.
    for (const path of new Set(stored.flat())) {
      for await (const message of piSessionMessages(path)) {
        if (message.role !== 'assistant') continue
        turns++
        const text = assistantText(message)
        if (text?.trim()) answer = text
        for (const block of Array.isArray(message.content) ? message.content : []) if (block?.type === 'toolCall') countTool(block.name)
      }
    }
  } else {
    for (const path of runs.map(run => run.eventsCopy)) {
      const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity })
      try {
        for await (const line of lines) {
          let event: Record<string, unknown>
          try { event = JSON.parse(line) } catch { continue }
          if (!event || typeof event !== 'object') continue
          const text = answerFromRecord(event)
          if (text?.trim()) answer = text
          if (event.type === 'turn_start') turns++
          if (event.type === 'tool_execution_start') countTool(event.toolName)
        }
      } catch { /* Older runs may have lost their retained event copy. */ }
      finally { lines.close() }
    }
  }
  const result = await workerRunResult(todo)
  const elapsedMs = (worker.elapsed_ms ?? 0) + resultRunMs(result ?? { started_at: worker.started_at, finished_at: worker.finished_at })
  return { attempt: todo.attempt, resumes, turns, exitCode: worker.exit_code, elapsedMs, toolCalls: Object.fromEntries(toolCalls), answer }
}

/**
 * How long a run worked that left no result, such as one a daemon stop cut off: the span of the messages pi
 * stored for it since it began. pi stores a message only once it is complete, so the one in progress at the stop
 * stays out of the span, which keeps the budget lenient.
 */
export async function interruptedRunMs(resultFile: string, record: RunRecord | undefined, worktree: string | undefined, startedAt: string | null): Promise<number> {
  const files = await workerRunSessionFiles({ resultFile }, record, worktree)
  if (!files) return 0
  const started = startedAt ? Date.parse(startedAt) : NaN
  const since = Number.isFinite(started) ? started : -Infinity
  let first: number | undefined
  let last: number | undefined
  for (const path of files) {
    for await (const message of piSessionMessages(path)) {
      // The earlier runs of a resumed session share its file: only what pi stored since this run began is its work.
      if (message.timestamp === undefined || message.timestamp < since) continue
      first ??= message.timestamp
      last = message.timestamp
    }
  }
  return first !== undefined && last !== undefined ? Math.max(0, last - Math.max(first, since)) : 0
}

/** Stop a worker the Router no longer needs, such as one whose ticket left in progress or one that timed out. */
export async function stopWorker(workspace: string, todo: RuntimeTodoRecord, runtime: PiRuntimeService | undefined, reason: PiCancelReason): Promise<void> {
  if (todo.worker.run_id && runtime?.get(todo.worker.run_id)) {
    await runtime.cancel(todo.worker.run_id, reason)
    await recordWorkerExit(todo)
    return
  }
  const { pid, run_id, result_file } = todo.worker
  const result = await readOptionalText(result_file)
  if (result !== null || (pid && run_id && await new RunRegistry().stop(workspace, run_id, pid))) await recordWorkerExit(todo)
  if (todo.worktree_path) await cleanupWorktreeProcesses(todo.worktree_path)
}

export async function workerFinished(workspace: string, todo: RuntimeTodoRecord, timeoutMs: number, runtime?: PiRuntimeService): Promise<boolean> {
  if (todo.worker.run_id && runtime?.get(todo.worker.run_id)) return false
  const { pid, started_at, result_file } = todo.worker
  const observed = await readOptionalText(result_file)
  if (observed === null && pid && pidIsAlive(pid)) {
    // The budget covers the whole attempt, including runs before a pause.
    if (started_at && Date.now() - Date.parse(started_at) + (todo.worker.elapsed_ms ?? 0) >= timeoutMs) {
      await stopWorker(workspace, todo, runtime, 'system')
      throw new TicketError('worker_timeout', 'Worker exceeded its time limit.')
    }
    return false
  }
  if (observed === null && todo.worker.host_pid && pidIsAlive(todo.worker.host_pid)) return false
  // A detached host can publish its result between the file and process checks.
  const result = await recordWorkerExit(todo)
  const code = todo.worker.exit_code
  if (!runtime && todo.worktree_path) await cleanupWorktreeProcesses(todo.worktree_path)
  if (code === null) {
    throw new TicketError('worker_crashed', result || observed !== null ? 'Worker result has no valid exit code.' : 'Worker exited without a result.')
  }
  if (todo.worker.run_id && result) {
    if (result.run_id !== todo.worker.run_id) throw new TicketError('worker_crashed', 'Worker result belongs to a different run.')
    // The result may have appeared after the Router checked for a pause. Let its next tick checkpoint it.
    if (isPauseResult(result)) return false
    if (result.timed_out) throw new TicketError('worker_timeout', 'Worker exceeded its time limit.')
    if (result.cancelled || result.error) throw new TicketError('worker_failed', 'Pi reported an interrupted or failed run.')
  }
  if (code !== 0) throw new TicketError('worker_failed', `Worker exited with code ${code}.`)
  return true
}
